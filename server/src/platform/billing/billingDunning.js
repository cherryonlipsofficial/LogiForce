/**
 * Overdue handling for one subscription (docs/SUBSCRIPTION_BILLING.md §4.5):
 *
 *   - an open invoice past its due date      → subscription past_due; none → active
 *   - autoSuspend on, an open invoice more than graceDays past due, company
 *     active, subscription live              → suspend the company, mark the
 *                                               subscription suspendedForNonPayment
 *   - nothing past grace and the mark is set  → reactivate the company, but only
 *                                               if it is still suspended
 *
 * A staff status change clears the mark (tenantAdmin.setTenantStatus), so
 * billing never reactivates a company that staff suspended or touched.
 *
 * Run by the billing job and after every payment, reversal and void.
 */
const logger = require('../../utils/logger');
const platformModels = require('../models');
const { invalidateTenantCache } = require('../../config/tenants');
const { LIVE_SUBSCRIPTION_STATUSES } = require('../models/billingShared');
const { startOfUtcDay, addDays } = require('./billingMath');
const { getBillingSettings } = require('./billingSettings.service');
const billingEmails = require('./billingEmails');

/** Actor of everything billing does by itself. */
const BILLING_ACTOR = Object.freeze({ userId: null, email: 'system:billing' });

/** Open and today is after its due date (paying on the due date is on time). */
const isOverdue = (invoice, now) => invoice.status === 'open'
  && startOfUtcDay(now) > startOfUtcDay(invoice.dueDate);

/** Open and today is more than `graceDays` after its due date. */
const isPastGrace = (invoice, now, graceDays) => invoice.status === 'open'
  && startOfUtcDay(now) > addDays(startOfUtcDay(invoice.dueDate), graceDays);

/**
 * @param {object|string} subscriptionOrId  subscription (only _id is used) or its _id
 * @param {{ now?: Date, settings?: object }} [options]
 * @returns {Promise<null | { tenantKey, status, suspended: boolean, reactivated: boolean }>}
 */
const refreshDunning = async (subscriptionOrId, { now = new Date(), settings } = {}) => {
  const { TenantSubscription, SubscriptionInvoice, Tenant, PlatformAuditLog } = platformModels.getPlatformModels();
  const id = subscriptionOrId?._id ?? subscriptionOrId;
  const sub = await TenantSubscription.findById(id).lean();
  if (!sub) return null;
  const rules = settings || await getBillingSettings();

  const open = await SubscriptionInvoice.find({ subscriptionId: sub._id, status: 'open' }).lean();
  const overdue = open.filter((i) => isOverdue(i, now));
  const pastGrace = open.filter((i) => isPastGrace(i, now, rules.graceDays));
  const result = { tenantKey: sub.tenantKey, status: sub.status, suspended: false, reactivated: false };

  // past_due ↔ active (a trial has no invoices; a cancelled subscription keeps its status)
  if (sub.status === 'active' || sub.status === 'past_due') {
    const wanted = overdue.length ? 'past_due' : 'active';
    if (wanted !== sub.status) {
      const saved = await TenantSubscription.findOneAndUpdate(
        { _id: sub._id, status: sub.status },
        { $set: { status: wanted } },
        { new: true }
      ).lean();
      if (saved) {
        result.status = wanted;
        await PlatformAuditLog.record({
          actor: BILLING_ACTOR,
          action: 'subscription.status',
          targetType: 'Subscription',
          targetId: sub._id,
          targetKey: sub.tenantKey,
          tenantKey: sub.tenantKey,
          before: { status: sub.status },
          after: { status: wanted, overdueInvoices: overdue.map((i) => i.invoiceNo) },
        });
      }
    }
  }

  if (rules.autoSuspend && pastGrace.length && LIVE_SUBSCRIPTION_STATUSES.includes(sub.status)) {
    const tenant = await Tenant.findOneAndUpdate(
      { key: sub.tenantKey, status: 'active' },
      { $set: { status: 'suspended' } },
      { new: true }
    ).lean();
    if (tenant) {
      invalidateTenantCache(tenant.key);
      await TenantSubscription.updateOne({ _id: sub._id }, { $set: { suspendedForNonPayment: true } });
      result.suspended = true;
      await PlatformAuditLog.record({
        actor: BILLING_ACTOR,
        action: 'tenant.suspend',
        targetType: 'Tenant',
        targetId: tenant._id,
        targetKey: tenant.key,
        before: { status: 'active' },
        after: {
          status: 'suspended',
          reason: `Unpaid invoice(s) more than ${rules.graceDays} days past due: ${pastGrace.map((i) => i.invoiceNo).join(', ')}`,
        },
      });
      if (rules.notifyEmail) {
        try {
          await billingEmails.sendSuspensionNotice({
            to: rules.notifyEmail, tenantKey: tenant.key, tenantName: tenant.name, invoices: pastGrace, graceDays: rules.graceDays,
          });
        } catch (err) {
          logger.error(`[Billing] Suspension notice for ${tenant.key} not sent: ${err?.message}`);
        }
      }
    }
  } else if (!pastGrace.length && sub.suspendedForNonPayment) {
    const tenant = await Tenant.findOneAndUpdate(
      { key: sub.tenantKey, status: 'suspended' },
      { $set: { status: 'active' } },
      { new: true }
    ).lean();
    await TenantSubscription.updateOne(
      { _id: sub._id, suspendedForNonPayment: true },
      { $set: { suspendedForNonPayment: false } }
    );
    if (tenant) {
      invalidateTenantCache(tenant.key);
      result.reactivated = true;
      await PlatformAuditLog.record({
        actor: BILLING_ACTOR,
        action: 'tenant.reactivate',
        targetType: 'Tenant',
        targetId: tenant._id,
        targetKey: tenant.key,
        before: { status: 'suspended' },
        after: { status: 'active', reason: 'Overdue invoices paid' },
      });
    }
  }
  return result;
};

module.exports = {
  BILLING_ACTOR, isOverdue, isPastGrace, refreshDunning,
};
