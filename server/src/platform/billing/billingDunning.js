/**
 * A subscription's standing (docs/SUBSCRIPTION_BILLING.md §4.5):
 *
 *   - an open invoice past its due date      → subscription past_due; none → active
 *   - allowSuspend and autoSuspend on, an open invoice more than graceDays
 *     past due, company active, subscription live
 *                                            → suspend the company through
 *                                               tenantAdmin.setTenantStatus (actor
 *                                               system:billing, reason listing the
 *                                               invoices), then mark the
 *                                               subscription suspendedForNonPayment
 *   - nothing past grace and the mark is set  → reactivate the company, but only
 *                                               if it is still suspended
 *
 * Only the billing job suspends (allowSuspend: true). A payment, reversal or
 * void refreshes the standing without it, so it can reactivate but never
 * suspend; the next job run does that.
 *
 * Every status change made through setTenantStatus clears the mark (staff's,
 * and billing's own before it sets the mark again), so billing never
 * reactivates a company that staff suspended or touched since.
 */
const logger = require('../../utils/logger');
const platformModels = require('../models');
// Called as tenantAdmin.setTenantStatus (not destructured) so tests can stub it.
const tenantAdmin = require('../services/tenantAdmin.service');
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

/** setTenantStatus refused because the company moved meanwhile: not an error here. */
const isStatusRace = (err) => ['TENANT_STATUS', 'TENANT_CHANGED'].includes(err?.code);

/**
 * @param {object|string} subscriptionOrId  subscription (only _id is used) or its _id
 * @param {{ now?: Date, settings?: object, allowSuspend?: boolean }} [options]
 * @returns {Promise<null | { tenantKey, status, suspended: boolean, reactivated: boolean }>}
 */
const refreshStanding = async (subscriptionOrId, { now = new Date(), settings, allowSuspend = false } = {}) => {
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

  if (pastGrace.length) {
    if (allowSuspend && rules.autoSuspend && LIVE_SUBSCRIPTION_STATUSES.includes(sub.status)) {
      const tenant = await Tenant.findOne({ key: sub.tenantKey }).lean();
      // Only an active company: one staff suspended or archived is never touched.
      if (tenant?.status === 'active') {
        const invoiceNos = pastGrace.map((i) => i.invoiceNo).join(', ');
        let suspended = null;
        try {
          suspended = await tenantAdmin.setTenantStatus({
            key: tenant.key,
            to: 'suspended',
            reason: `Billing: unpaid invoice(s) more than ${rules.graceDays} days past due: ${invoiceNos}`,
            actor: BILLING_ACTOR,
          });
        } catch (err) {
          if (!isStatusRace(err)) throw err;
        }
        if (suspended) {
          // setTenantStatus cleared the mark, as for any status change; set it now it is billing's doing.
          await TenantSubscription.updateOne({ _id: sub._id }, { $set: { suspendedForNonPayment: true } });
          result.suspended = true;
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
      }
    }
  } else if (sub.suspendedForNonPayment) {
    const tenant = await Tenant.findOne({ key: sub.tenantKey }).lean();
    let reactivated = null;
    if (tenant?.status === 'suspended') {
      try {
        // Clears the mark too (setTenantStatus).
        reactivated = await tenantAdmin.setTenantStatus({
          key: tenant.key, to: 'active', reason: 'Billing: overdue invoices paid', actor: BILLING_ACTOR,
        });
      } catch (err) {
        if (!isStatusRace(err)) throw err;
      }
    }
    if (!reactivated) {
      // Archived, already active, or changed meanwhile: not billing's to undo; drop the mark.
      await TenantSubscription.updateOne(
        { _id: sub._id, suspendedForNonPayment: true },
        { $set: { suspendedForNonPayment: false } }
      );
    }
    result.reactivated = Boolean(reactivated);
  }
  return result;
};

module.exports = {
  BILLING_ACTOR, isOverdue, isPastGrace, refreshStanding,
};
