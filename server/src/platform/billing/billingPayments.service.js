/**
 * Payments against subscription invoices, recorded by staff.
 *
 *   recordPayment   POST /api/platform/billing/invoices/:id/payments                      (step 3)
 *   reversePayment  POST /api/platform/billing/invoices/:id/payments/:paymentId/reverse   (step 3)
 *
 * Payments live inside their invoice, so each change is one conditional update
 * of one document ({ _id, status, amountPaid: <as read> }), retried a few times
 * if someone else changed the invoice in between. No transaction needed.
 * A reversed payment stays on record and stops counting towards amountPaid.
 * After each change the subscription's overdue state is refreshed (which can
 * reactivate a company billing suspended).
 */
const mongoose = require('mongoose');
const logger = require('../../utils/logger');
const platformModels = require('../models');
const { PAYMENT_METHODS, isMoney } = require('../models/billingShared');
const { round2, addDays } = require('./billingMath');
const { BILLING_ACTOR, refreshStanding } = require('./billingDunning');
const { findInvoiceOr404 } = require('./billingInvoices.service');
const { badRequest, conflict, notFound } = require('../errors');

const ATTEMPTS = 3;

const actorRef = (actor) => ({ userId: actor?.userId ?? null, email: actor?.email || '' });
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const refreshAfter = async (invoice, now) => {
  try {
    await refreshStanding(invoice.subscriptionId, { now });
  } catch (err) {
    // The payment is saved; the next billing job run repeats the check.
    logger.error(`[Billing] Overdue check after a payment on ${invoice.invoiceNo} failed: ${err?.message}`);
  }
};

const validatePayment = ({ amount, method, receivedAt }, now) => {
  const errors = {};
  const value = typeof amount === 'string' && amount.trim() !== '' ? Number(amount) : amount;
  if (!isMoney(value) || value === null || value === undefined || !(value > 0)) {
    errors.amount = 'amount must be more than 0 with at most 2 decimals';
  }
  if (!PAYMENT_METHODS.includes(method)) errors.method = `method must be one of ${PAYMENT_METHODS.join(', ')}`;
  const received = receivedAt === undefined || receivedAt === null || receivedAt === '' ? null : new Date(receivedAt);
  if (!received || Number.isNaN(received.getTime())) errors.receivedAt = 'receivedAt must be a date';
  else if (received > addDays(now, 1)) errors.receivedAt = 'receivedAt can\'t be in the future';
  if (Object.keys(errors).length) throw badRequest(Object.values(errors).join('; '), errors);
  return { amount: value, received };
};

/**
 * @param {{ invoiceId, amount: number|string, method: string, receivedAt: Date|string,
 *           reference?: string, note?: string, actor?, req?, now?: Date }} args
 * @returns {Promise<{ invoice: object, payment: object }>}
 */
const recordPayment = async ({
  invoiceId, amount, method, receivedAt, reference, note, actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  const { amount: value, received } = validatePayment({ amount, method, receivedAt }, now);
  const { SubscriptionInvoice, PlatformAuditLog } = platformModels.getPlatformModels();

  const payment = {
    _id: new mongoose.Types.ObjectId(),
    amount: value,
    method,
    reference: text(reference, 200),
    note: text(note, 500),
    receivedAt: received,
    recordedBy: actorRef(actor),
    recordedAt: now,
    reversedAt: null,
    reversedBy: null,
    reverseReason: '',
  };

  let invoice;
  let saved = null;
  for (let attempt = 0; attempt < ATTEMPTS && !saved; attempt += 1) {
    invoice = await findInvoiceOr404(invoiceId);
    if (invoice.status !== 'open') throw conflict('INVOICE_NOT_OPEN', `${invoice.invoiceNo} is ${invoice.status}.`);
    const balance = round2(invoice.total - invoice.amountPaid);
    if (value > balance) {
      throw conflict('OVERPAYMENT', `${invoice.invoiceNo} has ${invoice.currency} ${balance.toFixed(2)} left to pay.`, { balance });
    }
    const amountPaid = round2(invoice.amountPaid + value);
    const full = amountPaid >= invoice.total;
    saved = await SubscriptionInvoice.findOneAndUpdate(
      { _id: invoice._id, status: 'open', amountPaid: invoice.amountPaid },
      {
        $push: { payments: payment },
        $set: { amountPaid, ...(full ? { status: 'paid', paidAt: received } : {}) },
      },
      { new: true }
    ).lean();
  }
  if (!saved) throw conflict('INVOICE_CHANGED', `${invoice.invoiceNo} kept changing; reload and try again.`);

  await PlatformAuditLog.record({
    actor,
    action: 'payment.record',
    targetType: 'SubscriptionInvoice',
    targetId: saved._id,
    targetKey: saved.invoiceNo,
    tenantKey: saved.tenantKey,
    before: { amountPaid: invoice.amountPaid, status: invoice.status },
    after: {
      paymentId: payment._id,
      amount: value,
      method,
      reference: payment.reference,
      receivedAt: received,
      amountPaid: saved.amountPaid,
      status: saved.status,
    },
    req,
  });
  await refreshAfter(saved, now);
  return { invoice: saved, payment: saved.payments.find((p) => String(p._id) === String(payment._id)) || payment };
};

/**
 * Reverse a payment recorded by mistake (or a bounced cheque). A paid invoice
 * becomes open again.
 */
const reversePayment = async ({
  invoiceId, paymentId, reason, actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  const note = text(reason, 500);
  if (!note) throw badRequest('A reason is required to reverse a payment');
  const { SubscriptionInvoice, PlatformAuditLog } = platformModels.getPlatformModels();

  let invoice;
  let target;
  let saved = null;
  for (let attempt = 0; attempt < ATTEMPTS && !saved; attempt += 1) {
    invoice = await findInvoiceOr404(invoiceId);
    target = (invoice.payments || []).find((p) => String(p._id) === String(paymentId));
    if (!target) throw notFound('No such payment on this invoice');
    if (target.reversedAt) throw conflict('PAYMENT_REVERSED', 'This payment is already reversed.');
    if (invoice.status === 'void') throw conflict('INVOICE_NOT_OPEN', `${invoice.invoiceNo} is void.`);

    const payments = invoice.payments.map((p) => (String(p._id) === String(paymentId)
      ? {
        ...p, reversedAt: now, reversedBy: actorRef(actor), reverseReason: note,
      }
      : p));
    const amountPaid = round2(payments.filter((p) => !p.reversedAt).reduce((sum, p) => sum + p.amount, 0));
    const reopen = invoice.status === 'paid' && amountPaid < invoice.total;
    saved = await SubscriptionInvoice.findOneAndUpdate(
      { _id: invoice._id, status: invoice.status, amountPaid: invoice.amountPaid },
      { $set: { payments, amountPaid, ...(reopen ? { status: 'open', paidAt: null } : {}) } },
      { new: true }
    ).lean();
  }
  if (!saved) throw conflict('INVOICE_CHANGED', `${invoice.invoiceNo} kept changing; reload and try again.`);

  await PlatformAuditLog.record({
    actor,
    action: 'payment.reverse',
    targetType: 'SubscriptionInvoice',
    targetId: saved._id,
    targetKey: saved.invoiceNo,
    tenantKey: saved.tenantKey,
    before: { amountPaid: invoice.amountPaid, status: invoice.status },
    after: {
      paymentId: target._id, amount: target.amount, reason: note, amountPaid: saved.amountPaid, status: saved.status,
    },
    req,
  });
  await refreshAfter(saved, now);
  return { invoice: saved };
};

module.exports = { recordPayment, reversePayment };
