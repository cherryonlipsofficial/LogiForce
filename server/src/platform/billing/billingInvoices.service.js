/**
 * Subscription invoices: issue, void, email.
 *
 *   issueInvoice       the current period's invoice of a subscription (idempotent)
 *   voidInvoice        POST /api/platform/billing/invoices/:id/void
 *   emailInvoice       POST /api/platform/billing/invoices/:id/email
 *   invoicePdf         GET  /api/platform/billing/invoices/:id/pdf
 *   listInvoices       GET  /api/platform/billing/invoices
 *   getInvoice         GET  /api/platform/billing/invoices/:id
 *   companyInvoicePdf  GET  /api/billing/invoices/:id/pdf  (the company's own only)
 *
 * An invoice is a snapshot: seller, bill-to, plan, lines and totals are copied
 * in at issue and never change. One live invoice per subscription period
 * (unique periodKey, unset when voided). See docs/SUBSCRIPTION_BILLING.md §4.2.
 */
const mongoose = require('mongoose');
const logger = require('../../utils/logger');
const connectionManager = require('../../config/connectionManager');
const { getModelForConnection } = require('../../config/modelRegistry');
const { mapTenantRecord } = require('../../config/tenants');
const platformModels = require('../models');
const { invoiceCounterId } = require('../models/PlatformCounter');
const {
  startOfUtcDay, addDays, periodLabel, periodKeyFor, computeInvoice, formatInvoiceNo,
} = require('./billingMath');
const { getBillingSettings, assertCanIssue } = require('./billingSettings.service');
const { BILLING_ACTOR, refreshDunning, isOverdue } = require('./billingDunning');
const { INVOICE_STATUSES } = require('../models/billingShared');
const { renderInvoicePdf } = require('./billingInvoicePdf');
const billingEmails = require('./billingEmails');
const { checkDoc, toPlain } = require('./schemaCheck');
const { notFound, badRequest, conflict } = require('../errors');

const actorRef = (actor) => ({ userId: actor?.userId ?? null, email: actor?.email || '' });
const sameDay = (a, b) => Boolean(a && b) && startOfUtcDay(a).getTime() === startOfUtcDay(b).getTime();

/** Active drivers in the company's own database. Opens it only for an active company. */
const countActiveDrivers = async (tenant) => {
  if (tenant?.status !== 'active') {
    throw conflict('TENANT_NOT_ACTIVE', `"${tenant?.key}" is ${tenant?.status || 'missing'}; only an active company is billed.`);
  }
  const conn = await connectionManager.getConnectionForTenant(mapTenantRecord(tenant));
  const Driver = getModelForConnection(conn, 'Driver');
  return Driver.countDocuments({ status: 'active' });
};

/** Next invoice number for `prefix` in `year`, from an atomic counter. */
const allocateInvoiceNo = async (prefix, year) => {
  const { PlatformCounter } = platformModels.getPlatformModels();
  const counter = await PlatformCounter.findOneAndUpdate(
    { _id: invoiceCounterId(prefix, year) },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  ).lean();
  return formatInvoiceNo(prefix, year, counter.seq);
};

/** Why the current period of `sub` is billed. */
const invoiceReasonFor = (sub) => {
  if (sub.rebillInvoiceId) return 'plan_change';
  if (sameDay(sub.currentPeriodStart, sub.startedAt)) return 'start';
  if (sameDay(sub.currentPeriodStart, sub.trialEndsAt)) return 'trial_end';
  return 'renewal';
};

const billToFor = (tenant, sub) => {
  const c = sub.billingContact || {};
  return {
    companyName: tenant.name || '',
    name: c.name || tenant.name || '',
    email: c.email || tenant.contact?.email || tenant.adminEmail || '',
    phone: c.phone || tenant.contact?.phone || '',
    address: c.address || '',
    trn: c.trn || '',
  };
};

const findInvoiceOr404 = async (id) => {
  const { SubscriptionInvoice } = platformModels.getPlatformModels();
  const invoice = mongoose.isValidObjectId(id) ? await SubscriptionInvoice.findById(id).lean() : null;
  if (!invoice) throw notFound('No such invoice');
  return invoice;
};

/**
 * Email an invoice with its PDF and record the outcome on it. Never throws:
 * a failure is stored in emailError and returned.
 * @returns {Promise<{ invoice: object, emailed: boolean, error: string|null }>}
 */
const deliverInvoice = async (invoice, now = new Date()) => {
  const { SubscriptionInvoice } = platformModels.getPlatformModels();
  let set;
  let error = null;
  try {
    const pdf = await renderInvoicePdf(invoice);
    await billingEmails.sendInvoiceEmail({ invoice, pdf });
    set = { emailedAt: now, emailError: null };
  } catch (err) {
    error = String(err?.message || err).slice(0, 500);
    set = { emailError: error };
    logger.warn(`[Billing] Invoice ${invoice.invoiceNo} not emailed: ${error}`);
  }
  const saved = await SubscriptionInvoice.findOneAndUpdate({ _id: invoice._id }, { $set: set }, { new: true }).lean();
  return { invoice: saved || { ...invoice, ...set }, emailed: !error, error };
};

/**
 * Issue the invoice for the subscription's current period, or return the one
 * that already exists for it.
 *
 * Callers hold the subscription's lock (billingSubscriptions.service) so two
 * servers don't both take a number; the unique periodKey is the final guard.
 *
 * @param {object} sub  TenantSubscription (lean)
 * @param {{ now?: Date, reason?: string, supersedes?: object }} [options]
 * @returns {Promise<{ invoice: object, created: boolean }>}
 */
const issueInvoice = async (sub, { now = new Date(), reason, supersedes = null } = {}) => {
  const { SubscriptionInvoice, Tenant, PlatformAuditLog } = platformModels.getPlatformModels();
  const periodKey = periodKeyFor(sub._id, sub.currentPeriodStart);
  const existing = await SubscriptionInvoice.findOne({ periodKey }).lean();
  if (existing) return { invoice: existing, created: false };

  const settings = await getBillingSettings();
  assertCanIssue(settings);
  const tenant = await Tenant.findOne({ key: sub.tenantKey }).lean();
  if (!tenant) throw notFound(`No company with key "${sub.tenantKey}"`);
  const activeDrivers = await countActiveDrivers(tenant);

  const figures = computeInvoice({
    planName: sub.planName,
    billingCycle: sub.billingCycle,
    pricing: sub.pricing,
    activeDrivers,
    discountPercent: sub.discountPercent || 0,
    vatRate: settings.vatRate,
    periodStart: sub.currentPeriodStart,
    periodEnd: sub.currentPeriodEnd,
  });
  const today = startOfUtcDay(now);
  const invoiceNo = await allocateInvoiceNo(settings.invoicePrefix, today.getUTCFullYear());
  const free = figures.total === 0;

  const doc = await checkDoc('SubscriptionInvoice', {
    invoiceNo,
    tenantKey: sub.tenantKey,
    subscriptionId: sub._id,
    periodKey,
    reason: reason || invoiceReasonFor(sub),
    supersedes,
    period: {
      start: sub.currentPeriodStart,
      end: sub.currentPeriodEnd,
      label: periodLabel(sub.currentPeriodStart, sub.currentPeriodEnd),
    },
    plan: { key: sub.planKey, name: sub.planName, billingCycle: sub.billingCycle },
    currency: sub.pricing?.currency || settings.currency,
    seller: { ...settings.seller, bank: { ...settings.bank } },
    billTo: billToFor(tenant, sub),
    footer: settings.invoiceFooter || '',
    lines: figures.lines,
    activeDrivers,
    subtotal: figures.subtotal,
    discountPercent: figures.discountPercent,
    discountAmount: figures.discountAmount,
    vatRate: figures.vatRate,
    vatAmount: figures.vatAmount,
    total: figures.total,
    amountPaid: 0,
    status: free ? 'paid' : 'open',
    paidAt: free ? today : null,
    issueDate: today,
    dueDate: addDays(today, settings.paymentTermsDays),
    payments: [],
  });

  let invoice;
  try {
    invoice = toPlain(await SubscriptionInvoice.create(doc));
  } catch (err) {
    if (err?.code === 11000 && /periodKey/.test(String(err.message))) {
      const winner = await SubscriptionInvoice.findOne({ periodKey }).lean();
      if (winner) {
        logger.warn(`[Billing] ${sub.tenantKey}: period already invoiced as ${winner.invoiceNo}; number ${invoiceNo} not used`);
        return { invoice: winner, created: false };
      }
    }
    throw err;
  }

  await PlatformAuditLog.record({
    actor: BILLING_ACTOR,
    action: 'invoice.issue',
    targetType: 'SubscriptionInvoice',
    targetId: invoice._id,
    targetKey: invoice.invoiceNo,
    tenantKey: invoice.tenantKey,
    after: {
      invoiceNo: invoice.invoiceNo,
      reason: invoice.reason,
      period: invoice.period.label,
      activeDrivers,
      total: invoice.total,
      currency: invoice.currency,
      ...(supersedes ? { supersedes } : {}),
    },
  });
  logger.info(`[Billing] Issued ${invoice.invoiceNo} to ${invoice.tenantKey}: ${invoice.currency} ${invoice.total}`);

  if (settings.emailInvoices) invoice = (await deliverInvoice(invoice, now)).invoice;
  return { invoice, created: true };
};

/**
 * Void an invoice nothing has been paid on (an open one, or a zero-total one).
 * Its periodKey is removed, so the period can be billed again.
 *
 * @param {{ invoiceId, reason: string, actor?, req?, now?: Date, refresh?: boolean }} args
 *        refresh: run the overdue check afterwards (default true)
 */
const voidInvoice = async ({ invoiceId, reason, actor = BILLING_ACTOR, req, now = new Date(), refresh = true } = {}) => {
  const note = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
  if (!note) throw badRequest('A reason is required to void an invoice');
  const { SubscriptionInvoice, PlatformAuditLog } = platformModels.getPlatformModels();
  const invoice = await findInvoiceOr404(invoiceId);
  if (invoice.status === 'void') throw conflict('INVOICE_NOT_OPEN', `${invoice.invoiceNo} is already void.`);
  if (invoice.amountPaid > 0) {
    throw conflict('INVOICE_HAS_PAYMENT', `${invoice.invoiceNo} has payments; reverse them before voiding it.`);
  }

  const saved = await SubscriptionInvoice.findOneAndUpdate(
    { _id: invoice._id, status: invoice.status, amountPaid: 0 },
    {
      $set: {
        status: 'void', voidedAt: now, voidedBy: actorRef(actor), voidReason: note,
      },
      $unset: { periodKey: 1 },
    },
    { new: true }
  ).lean();
  if (!saved) throw conflict('INVOICE_CHANGED', `${invoice.invoiceNo} changed while voiding it; reload and try again.`);

  await PlatformAuditLog.record({
    actor,
    action: 'invoice.void',
    targetType: 'SubscriptionInvoice',
    targetId: saved._id,
    targetKey: saved.invoiceNo,
    tenantKey: saved.tenantKey,
    before: { status: invoice.status },
    after: { status: 'void', reason: note },
    req,
  });
  if (refresh) await refreshDunning(saved.subscriptionId, { now });
  return { invoice: saved };
};

/** Email an invoice again (staff). Never throws for a send failure: see `error`. */
const emailInvoice = async ({ invoiceId, now = new Date() } = {}) => {
  const invoice = await findInvoiceOr404(invoiceId);
  if (invoice.status === 'void') throw conflict('INVOICE_NOT_OPEN', `${invoice.invoiceNo} is void.`);
  return deliverInvoice(invoice, now);
};

/** The PDF of an invoice. */
const invoicePdf = async (invoiceId) => {
  const invoice = await findInvoiceOr404(invoiceId);
  return { invoice, pdf: await renderInvoicePdf(invoice), filename: `${invoice.invoiceNo}.pdf` };
};

/** The live (not void) invoice of the subscription's current period, or null. */
const currentPeriodInvoice = async (sub) => {
  const { SubscriptionInvoice } = platformModels.getPlatformModels();
  return SubscriptionInvoice.findOne({ periodKey: periodKeyFor(sub._id, sub.currentPeriodStart) }).lean();
};

// ── Reads ──

const PAGE_SIZE = 50;

/**
 * Invoices, newest first, 50 a page.
 * @param {{ tenantKey?, status?: 'open'|'paid'|'void', overdue?: boolean|'true', page?, now? }} args
 */
const listInvoices = async ({ tenantKey, status, overdue, page, now = new Date() } = {}) => {
  const { SubscriptionInvoice } = platformModels.getPlatformModels();
  const filter = {};
  if (typeof tenantKey === 'string' && tenantKey.trim()) filter.tenantKey = tenantKey.trim().toLowerCase();
  if (status !== undefined && status !== '') {
    if (!INVOICE_STATUSES.includes(status)) throw badRequest(`status must be one of ${INVOICE_STATUSES.join(', ')}`);
    filter.status = status;
  }
  if (overdue === true || overdue === 'true') {
    if (filter.status && filter.status !== 'open') return { invoices: [], page: 1, pageSize: PAGE_SIZE, total: 0 };
    filter.status = 'open';
    filter.dueDate = { $lt: startOfUtcDay(now) }; // isOverdue: today is after the due date
  }
  const pageNo = Number.isInteger(Number(page)) && Number(page) >= 1 ? Number(page) : 1;
  const [total, invoices] = await Promise.all([
    SubscriptionInvoice.countDocuments(filter),
    SubscriptionInvoice.find(filter).sort({ issueDate: -1, invoiceNo: -1 })
      .skip((pageNo - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
  ]);
  return {
    invoices: invoices.map((i) => ({ ...i, overdue: isOverdue(i, now) })), page: pageNo, pageSize: PAGE_SIZE, total,
  };
};

/** One invoice with everything on it, payments included (staff). */
const getInvoice = async (id, { now = new Date() } = {}) => {
  const invoice = await findInvoiceOr404(id);
  return { invoice: { ...invoice, overdue: isOverdue(invoice, now) } };
};

/** The PDF of one of `tenantKey`'s own invoices; any other invoice is "not found". */
const companyInvoicePdf = async (tenantKey, id) => {
  const { invoice, pdf, filename } = await invoicePdf(id);
  if (invoice.tenantKey !== String(tenantKey || '').trim().toLowerCase()) throw notFound('No such invoice');
  return { pdf, filename };
};

module.exports = {
  countActiveDrivers,
  allocateInvoiceNo,
  invoiceReasonFor,
  issueInvoice,
  voidInvoice,
  emailInvoice,
  invoicePdf,
  currentPeriodInvoice,
  findInvoiceOr404,
  listInvoices,
  getInvoice,
  companyInvoicePdf,
};
