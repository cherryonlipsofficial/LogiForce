/**
 * The billing job (docs/SUBSCRIPTION_BILLING.md §4.3). Run once when the
 * server starts (Render instances sleep, so an hourly schedule alone can miss
 * whole days), then hourly at :15 UTC on every server, and on demand through
 * POST /api/platform/billing/run. Each subscription is worked under its own
 * lock, so servers don't step on each other; within one process only one run
 * happens at a time (a second call while one is running does nothing and says
 * so: `alreadyRunning: true`).
 *
 *   1. Due subscriptions (live, nextBillingAt <= now): cancel at period end /
 *      renew (the new period's invoice is issued first, then the subscription
 *      advances) / issue the running period's invoice
 *      (billingSubscriptions.syncSubscription).
 *   2. Standing check, with auto-suspend allowed, for every subscription with
 *      an open invoice past due, a past_due status, or a company billing
 *      suspended (billingDunning.refreshStanding).
 *
 * Never throws. One subscription's failure is logged and the next one carries
 * on. With no subscriptions it runs three empty queries and opens no company
 * database. BILLING_JOB_DISABLED=true turns it off on this server.
 */
const logger = require('../../utils/logger');
const { redactUris } = require('../../config/tenants');
const platformModels = require('../models');
const { LIVE_SUBSCRIPTION_STATUSES } = require('../models/billingShared');
const { startOfUtcDay } = require('./billingMath');
const { getBillingSettings } = require('./billingSettings.service');
const { refreshStanding } = require('./billingDunning');
const { syncSubscription } = require('./billingSubscriptions.service');

const isDisabled = () => String(process.env.BILLING_JOB_DISABLED || '').toLowerCase() === 'true';

const describe = (err) => redactUris(err?.message || String(err));

const emptySummary = () => ({
  disabled: false,
  alreadyRunning: false,
  startedAt: null,
  finishedAt: null,
  due: 0,
  renewed: [],
  trialsEnded: [],
  cancelled: [],
  invoiced: [],
  skipped: [],
  busy: [],
  failed: [],
  dunning: { checked: 0, suspended: [], reactivated: [], failed: [] },
});

// The run in progress in this process, if any.
let running = null;

const cycle = async (now) => {
  const summary = { ...emptySummary(), startedAt: new Date() };
  try {
    const { TenantSubscription, SubscriptionInvoice } = platformModels.getPlatformModels();

    // ── 1. Due subscriptions ──
    const due = await TenantSubscription.find({
      status: { $in: LIVE_SUBSCRIPTION_STATUSES },
      nextBillingAt: { $lte: now },
    }).sort({ nextBillingAt: 1 }).lean();
    summary.due = due.length;

    for (const sub of due) {
      try {
        const r = await syncSubscription(sub._id, now);
        if (r.busy) summary.busy.push(sub.tenantKey);
        if (r.renewed) summary.renewed.push(sub.tenantKey);
        if (r.trialEnded) summary.trialsEnded.push(sub.tenantKey);
        if (r.cancelled) summary.cancelled.push(sub.tenantKey);
        for (const invoice of r.invoices || []) summary.invoiced.push(invoice.invoiceNo);
        if (r.skipped) summary.skipped.push(`${sub.tenantKey}: ${r.skipped}`);
      } catch (err) {
        summary.failed.push(sub.tenantKey);
        logger.error(`[Billing] ${sub.tenantKey} failed: ${describe(err)}`, { stack: redactUris(err?.stack) });
      }
    }

    // ── 2. Standing (overdue, auto-suspend, reactivation) ──
    const overdueInvoices = await SubscriptionInvoice.find({ status: 'open', dueDate: { $lt: startOfUtcDay(now) } })
      .select('subscriptionId').lean();
    const flagged = await TenantSubscription.find({ $or: [{ status: 'past_due' }, { suspendedForNonPayment: true }] })
      .select('_id').lean();
    const ids = [...new Set([...overdueInvoices.map((i) => String(i.subscriptionId)), ...flagged.map((s) => String(s._id))])];

    if (ids.length) {
      const settings = await getBillingSettings();
      for (const id of ids) {
        try {
          const r = await refreshStanding(id, { now, settings, allowSuspend: true });
          if (!r) continue;
          summary.dunning.checked += 1;
          if (r.suspended) summary.dunning.suspended.push(r.tenantKey);
          if (r.reactivated) summary.dunning.reactivated.push(r.tenantKey);
        } catch (err) {
          summary.dunning.failed.push(id);
          logger.error(`[Billing] Standing check for subscription ${id} failed: ${describe(err)}`);
        }
      }
    }
  } catch (err) {
    summary.failed.push('(job)');
    logger.error(`[Billing] Billing job stopped: ${describe(err)}`, { stack: redactUris(err?.stack) });
  }

  summary.finishedAt = new Date();
  if (summary.due || summary.dunning.checked || summary.failed.length) {
    logger.info(`[Billing] Job: ${summary.due} due, ${summary.invoiced.length} invoiced, ${summary.renewed.length} renewed `
      + `(${summary.trialsEnded.length} trials ended), ${summary.cancelled.length} ended, ${summary.skipped.length} skipped, `
      + `${summary.failed.length} failed; ${summary.dunning.suspended.length} suspended, `
      + `${summary.dunning.reactivated.length} reactivated`);
  }
  return summary;
};

/**
 * @param {{ now?: Date } | Date} [options]  `{ now }`; a bare Date is accepted too
 * @returns {Promise<object>} summary; never rejects
 */
const runBillingCycle = async (options = {}) => {
  const now = options instanceof Date ? options : (options?.now || new Date());
  if (isDisabled()) return { ...emptySummary(), disabled: true };
  if (running) return { ...emptySummary(), alreadyRunning: true };

  running = cycle(now);
  try {
    return await running;
  } catch (err) {
    // cycle() catches everything; this is belt and braces for "never throws".
    logger.error(`[Billing] Billing job stopped: ${describe(err)}`);
    return { ...emptySummary(), failed: ['(job)'] };
  } finally {
    running = null;
  }
};

/** True while a run is in progress in this process. */
const isBillingCycleRunning = () => running !== null;

module.exports = { runBillingCycle, isBillingCycleRunning };
