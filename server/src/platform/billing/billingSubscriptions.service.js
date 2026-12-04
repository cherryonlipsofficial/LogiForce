/**
 * Company subscriptions (docs/SUBSCRIPTION_BILLING.md §3.3, §4).
 *
 *   startSubscription   POST   /api/platform/billing/subscriptions
 *   updateSubscription  PATCH  /api/platform/billing/subscriptions/:tenantKey
 *   changePlan          POST   /api/platform/billing/subscriptions/:tenantKey/change-plan
 *   clearPendingChange  DELETE /api/platform/billing/subscriptions/:tenantKey/pending-change
 *   cancelSubscription  POST   /api/platform/billing/subscriptions/:tenantKey/cancel
 *   undoCancel          POST   /api/platform/billing/subscriptions/:tenantKey/undo-cancel
 *   issueCurrentInvoice POST   /api/platform/billing/subscriptions/:tenantKey/issue-invoice
 *   billingSummary      GET    /api/platform/billing/summary
 *   syncSubscription    the billing job's step for one subscription (renew, invoice)
 *   listSubscriptions, getSubscriptionDetail   GET /api/platform/billing/subscriptions[/:tenantKey]
 *   companySubscription GET    /api/subscription (the company app)
 *
 * Anything that issues or voids invoices runs under the subscription's lock
 * (withSubscriptionLock), so two servers, or a server and a staff action,
 * never bill the same subscription at once.
 */
const crypto = require('crypto');
const logger = require('../../utils/logger');
const platformModels = require('../models');
const { LIVE_SUBSCRIPTION_STATUSES, SUBSCRIPTION_STATUSES } = require('../models/billingShared');
const {
  round2, startOfUtcDay, addDays, periodEndFor, periodLabel, nextPeriod, pricingSnapshot, monthlyValue,
} = require('./billingMath');
const { getBillingSettings, assertCanIssue } = require('./billingSettings.service');
const { findSubscribablePlan } = require('./billingPlans.service');
const { BILLING_ACTOR, refreshStanding, isOverdue } = require('./billingDunning');
const {
  issueInvoice, voidInvoice, currentPeriodInvoice, invoiceReasonFor,
} = require('./billingInvoices.service');
const { checkDoc, assertKnownFields, pick } = require('./schemaCheck');
// Called as tenantAdmin.updateTenant (not destructured) so tests can stub it.
const tenantAdmin = require('../services/tenantAdmin.service');
const { notFound, badRequest, conflict } = require('../errors');

const LOCK_MS = 5 * 60 * 1000;

const normaliseKey = (key) => String(key || '').trim().toLowerCase();
const isLive = (sub) => LIVE_SUBSCRIPTION_STATUSES.includes(sub.status);
const time = (d) => (d ? new Date(d).getTime() : NaN);
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

// Fields every write of a subscription keeps in shape (passed through checkDoc).
const SUBSCRIPTION_FIELDS = Object.freeze([
  'tenantKey', 'planKey', 'planName', 'billingCycle', 'pricing', 'discountPercent', 'status', 'startedAt',
  'trialEndsAt', 'anchorDay', 'currentPeriodStart', 'currentPeriodEnd', 'nextBillingAt', 'cancelAtPeriodEnd',
  'cancelledAt', 'cancelReason', 'pendingChange', 'billingContact', 'suspendedForNonPayment', 'notes',
  'lock', 'rebillInvoiceId',
]);

const snapshotOf = (sub) => pick(sub, ['planKey', 'planName', 'billingCycle', 'pricing']);

const audit = (sub, action, { actor = BILLING_ACTOR, before, after, req } = {}) => {
  const { PlatformAuditLog } = platformModels.getPlatformModels();
  return PlatformAuditLog.record({
    actor,
    action,
    targetType: 'Subscription',
    targetId: sub._id,
    targetKey: sub.tenantKey,
    tenantKey: sub.tenantKey,
    before,
    after,
    req,
  });
};

// ── Lock ──

/**
 * Take the subscription's lock, run `fn(lockedSubscription)`, release it.
 * @param {*} subscriptionId
 * @param {Date} now
 * @param {(sub: object) => Promise<*>} fn
 * @param {{ ifBusy?: 'throw' | 'skip' }} [options]  'skip' returns null when locked
 */
const withSubscriptionLock = async (subscriptionId, now, fn, { ifBusy = 'throw' } = {}) => {
  const { TenantSubscription } = platformModels.getPlatformModels();
  const token = crypto.randomUUID();
  const sub = await TenantSubscription.findOneAndUpdate(
    { _id: subscriptionId, $or: [{ lock: null }, { 'lock.until': { $lt: now } }] },
    { $set: { lock: { token, until: new Date(now.getTime() + LOCK_MS) } } },
    { new: true }
  ).lean();
  if (!sub) {
    if (ifBusy === 'skip') return null;
    throw conflict('SUBSCRIPTION_BUSY', 'This subscription is being billed right now; try again in a moment.');
  }
  try {
    return await fn(sub);
  } finally {
    await TenantSubscription.updateOne({ _id: subscriptionId, 'lock.token': token }, { $set: { lock: null } });
  }
};

// ── Lookups and checks ──

const findSubscriptionOr404 = async (tenantKey) => {
  const { TenantSubscription } = platformModels.getPlatformModels();
  const key = normaliseKey(tenantKey);
  const sub = await TenantSubscription.findOne({ tenantKey: key }).lean();
  if (!sub) throw notFound(`"${key}" has no subscription`);
  return sub;
};

const assertLive = (sub) => {
  if (!isLive(sub)) throw conflict('SUBSCRIPTION_NOT_LIVE', `"${sub.tenantKey}"'s subscription is ${sub.status}.`);
};

const activeTenantOr409 = async (key) => {
  const { Tenant } = platformModels.getPlatformModels();
  const tenant = await Tenant.findOne({ key }).lean();
  if (!tenant) throw notFound(`No company with key "${key}"`);
  if (tenant.status !== 'active') {
    throw conflict('TENANT_NOT_ACTIVE', `"${key}" is ${tenant.status}; only an active company can be billed.`);
  }
  return tenant;
};

/** The plan, active and offering `cycle` (billingPlans.service#findSubscribablePlan). */
const usablePlan = findSubscribablePlan;

const billingContactFor = (tenant, input) => {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
    throw badRequest('billingContact must be an object');
  }
  if (input) assertKnownFields(input, ['name', 'email', 'phone', 'address', 'trn'], 'billingContact');
  return {
    name: tenant.name || '',
    email: tenant.contact?.email || tenant.adminEmail || '',
    phone: tenant.contact?.phone || '',
    address: '',
    trn: '',
    ...pick(input || {}, ['name', 'email', 'phone', 'address', 'trn']),
  };
};

/** Validate a whole subscription with its schema; returns the cast fields. */
const checkSubscription = async (data) => pick(await checkDoc('TenantSubscription', data), SUBSCRIPTION_FIELDS);

// ── Billing the current period ──

/**
 * Issue the current period's invoice if it is due (nextBillingAt <= now) and
 * the subscription isn't trialing, then move nextBillingAt to the period end.
 * The caller holds the lock. Replaces the invoice a plan change left behind.
 * @returns {Promise<null | { invoice: object, created: boolean }>}
 */
const billCurrentPeriod = async (sub, now) => {
  const { TenantSubscription } = platformModels.getPlatformModels();
  if (!['active', 'past_due'].includes(sub.status)) return null;
  if (!sub.nextBillingAt || time(sub.nextBillingAt) > now.getTime()) return null;

  let supersedes = null;
  if (sub.rebillInvoiceId) {
    // A plan change "now" was interrupted: finish voiding the old invoice.
    const { SubscriptionInvoice } = platformModels.getPlatformModels();
    const old = await SubscriptionInvoice.findById(sub.rebillInvoiceId).lean();
    if (old?.status === 'void') {
      supersedes = old._id;
    } else if (old && !(old.amountPaid > 0)) {
      await voidInvoice({
        invoiceId: old._id, reason: 'Replaced after a plan change', now, refresh: false,
      });
      supersedes = old._id;
    }
    // Paid meanwhile: it keeps the period (issueInvoice returns it) and only the next period uses the new prices.
  }

  const result = await issueInvoice(sub, { now, reason: invoiceReasonFor(sub), supersedes });
  await TenantSubscription.updateOne(
    { _id: sub._id, currentPeriodStart: sub.currentPeriodStart },
    { $set: { nextBillingAt: sub.currentPeriodEnd, rebillInvoiceId: null } }
  );
  return result;
};

/**
 * The period that follows the current one. Normally nextPeriod(); but if an
 * earlier run issued this renewal's invoice and then failed before advancing
 * the subscription, that invoice's period is kept, so a crash on one day and a
 * retry on the next (with "no backfill" restarting today) never bill twice.
 */
const renewalPeriod = async (sub, billingCycle, now) => {
  const { SubscriptionInvoice } = platformModels.getPlatformModels();
  const leftover = await SubscriptionInvoice.findOne({
    subscriptionId: sub._id,
    status: { $ne: 'void' },
    'period.start': { $gte: sub.currentPeriodEnd },
  }).sort({ 'period.start': -1 }).lean();
  if (leftover) {
    const start = startOfUtcDay(leftover.period.start);
    const kept = start.getTime() === startOfUtcDay(sub.currentPeriodEnd).getTime();
    return {
      start, end: startOfUtcDay(leftover.period.end), anchorDay: kept ? sub.anchorDay : start.getUTCDate(), skipped: !kept,
    };
  }
  return nextPeriod({ currentPeriodEnd: sub.currentPeriodEnd, billingCycle, anchorDay: sub.anchorDay }, now);
};

/**
 * Renew a subscription whose period is over (company active, not cancelling),
 * under the caller's lock. Invoice first, then advance:
 *   1. apply pendingChange at the plan's current prices (dropped if the plan
 *      is inactive or no longer offers the cycle);
 *   2. work out the next period (never backfilled);
 *   3. issue that period's invoice (a trial ending: its first invoice);
 *   4. advance the subscription with a conditional update on
 *      { _id, status, nextBillingAt }, nextBillingAt = the new period's end.
 * If issuing fails nothing has moved, and the next run tries again. If the
 * update finds the subscription changed, the invoice stands (the period key
 * keeps it unique) and the subscription is left as it is.
 * @returns {Promise<{ invoice, created, saved: object|null, fromTrial: boolean }>}
 */
const renewSubscription = async (sub, now) => {
  const { TenantSubscription, SubscriptionPlan } = platformModels.getPlatformModels();

  let snapshot = {};
  let cycle = sub.billingCycle;
  let dropped = null;
  if (sub.pendingChange) {
    const { planKey, billingCycle } = sub.pendingChange;
    const plan = await SubscriptionPlan.findOne({ key: planKey }).lean();
    if (plan?.isActive && plan.prices?.[billingCycle] !== null && plan.prices?.[billingCycle] !== undefined) {
      snapshot = pricingSnapshot(plan, billingCycle);
      cycle = billingCycle;
    } else {
      dropped = plan ? 'plan inactive or cycle no longer offered' : 'plan not found';
    }
  }

  const next = await renewalPeriod(sub, cycle, now);
  const fromTrial = sub.status === 'trialing';
  const advanced = {
    ...snapshot,
    currentPeriodStart: next.start,
    currentPeriodEnd: next.end,
    anchorDay: next.anchorDay,
    nextBillingAt: next.end,
    pendingChange: null,
    rebillInvoiceId: null,
    ...(fromTrial ? { status: 'active' } : {}),
  };

  // 3. Invoice first: if this throws, the subscription hasn't moved.
  const { invoice, created } = await issueInvoice(
    { ...sub, ...advanced, billingCycle: cycle },
    { now, reason: fromTrial ? 'trial_end' : 'renewal' }
  );

  // 4. Then advance, only if nobody else did meanwhile.
  const saved = await TenantSubscription.findOneAndUpdate(
    { _id: sub._id, status: sub.status, nextBillingAt: sub.nextBillingAt },
    { $set: advanced },
    { new: true }
  ).lean();
  if (!saved) {
    logger.warn(`[Billing] ${sub.tenantKey}: changed while renewing; invoice ${invoice.invoiceNo} stands, subscription left as is`);
    return { invoice, created, saved: null, fromTrial };
  }

  if (dropped) {
    await audit(sub, 'subscription.dropPendingChange', {
      before: { pendingChange: sub.pendingChange }, after: { pendingChange: null, why: dropped },
    });
  }
  await audit(saved, fromTrial ? 'subscription.trialEnded' : 'subscription.renew', {
    before: { period: periodLabel(sub.currentPeriodStart, sub.currentPeriodEnd), status: sub.status, ...snapshotOf(sub) },
    after: {
      period: periodLabel(next.start, next.end),
      status: saved.status,
      ...snapshotOf(saved),
      invoiceNo: invoice.invoiceNo,
      ...(next.skipped ? { restartedToday: true } : {}),
    },
  });
  return { invoice, created, saved, fromTrial };
};

/**
 * The billing job's work on one due subscription, under its lock:
 *   - period over and cancelAtPeriodEnd → cancelled, whatever the company's
 *     status (§2.1); audit subscription.ended;
 *   - company not active → skipped (its database is never opened; billed on
 *     reactivation, never backfilled);
 *   - a plan change "now" interrupted → its replacement invoice is finished;
 *   - period over → renewSubscription (invoice first, then advance; a trial
 *     becomes active);
 *   - otherwise, the running period's invoice if it is still to be issued.
 * @returns {Promise<{ tenantKey, invoices: object[], renewed?, trialEnded?, cancelled?, skipped? } | { busy: true }>}
 */
const syncSubscription = async (subscriptionId, now = new Date()) => {
  const run = await withSubscriptionLock(subscriptionId, now, async (locked) => {
    const { TenantSubscription, Tenant } = platformModels.getPlatformModels();
    const result = { tenantKey: locked.tenantKey, invoices: [] };
    if (!isLive(locked)) return result;
    let sub = locked;
    const periodOver = () => time(sub.currentPeriodEnd) <= startOfUtcDay(now).getTime();

    if (periodOver() && sub.cancelAtPeriodEnd) {
      const saved = await TenantSubscription.findOneAndUpdate(
        // cancelAtPeriodEnd: true — an undo that landed meanwhile wins.
        {
          _id: sub._id, status: sub.status, currentPeriodStart: sub.currentPeriodStart, cancelAtPeriodEnd: true,
        },
        {
          $set: {
            status: 'cancelled', cancelledAt: now, cancelAtPeriodEnd: false, nextBillingAt: null, pendingChange: null,
          },
        },
        { new: true }
      ).lean();
      if (saved) {
        await audit(saved, 'subscription.ended', {
          before: { status: sub.status, period: periodLabel(sub.currentPeriodStart, sub.currentPeriodEnd) },
          after: { status: 'cancelled', when: 'period_end', reason: sub.cancelReason },
        });
        result.cancelled = true;
      }
      return result;
    }

    const tenant = await Tenant.findOne({ key: sub.tenantKey }).lean();
    if (tenant?.status !== 'active') {
      result.skipped = `company is ${tenant?.status || 'missing'}`;
      return result;
    }

    // A plan change "now" crashed part-way: replace that period's invoice before anything else.
    if (sub.rebillInvoiceId && ['active', 'past_due'].includes(sub.status)) {
      const billed = await billCurrentPeriod({ ...sub, nextBillingAt: sub.nextBillingAt || now }, now);
      if (billed?.created) result.invoices.push(billed.invoice);
      sub = await TenantSubscription.findById(sub._id).lean();
      if (!sub || !isLive(sub)) return result;
    }

    if (periodOver()) {
      const renewal = await renewSubscription(sub, now);
      if (renewal.created) result.invoices.push(renewal.invoice);
      if (!renewal.saved) {
        result.skipped = 'changed meanwhile';
      } else if (renewal.fromTrial) {
        result.trialEnded = true;
      } else {
        result.renewed = true;
      }
      return result;
    }

    const billed = await billCurrentPeriod(sub, now);
    if (billed?.created) result.invoices.push(billed.invoice);
    return result;
  }, { ifBusy: 'skip' });
  return run || { busy: true };
};

// ── Staff actions ──

/**
 * Start a company's subscription today (UTC). With a trial: trialing until
 * today + trialDays, no invoice. Without: active, first invoice issued now.
 * A cancelled subscription of the company is reused.
 *
 * applyPlanAccess: true also gives the company the plan's modules and user
 * limit (tenantAdmin.updateTenant: audited as tenant.update, roles re-synced),
 * after every check has passed and before the subscription is written. The
 * route asks for the tenant permissions this needs.
 *
 * @returns {Promise<{ subscription, invoice: object|null, invoiceError: string|null, access: object|null }>}
 */
const startSubscription = async ({
  tenantKey, planKey, billingCycle, trialDays, discountPercent = 0, billingContact, notes, applyPlanAccess = false,
  actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  if (typeof applyPlanAccess !== 'boolean') throw badRequest('applyPlanAccess must be true or false');
  const { TenantSubscription } = platformModels.getPlatformModels();
  const key = normaliseKey(tenantKey);
  if (!key) throw badRequest('tenantKey is required');
  const tenant = await activeTenantOr409(key);
  const plan = await usablePlan(planKey, billingCycle);

  const trial = trialDays === undefined || trialDays === null ? (plan.trialDays || 0) : Number(trialDays);
  if (!Number.isInteger(trial) || trial < 0 || trial > 365) throw badRequest('trialDays must be a whole number from 0 to 365');

  const existing = await TenantSubscription.findOne({ tenantKey: key }).lean();
  if (existing && existing.status !== 'cancelled') {
    throw conflict('SUBSCRIPTION_EXISTS', `"${key}" already has a ${existing.status} subscription.`);
  }
  if (trial === 0) assertCanIssue(await getBillingSettings());

  const today = startOfUtcDay(now);
  let period;
  if (trial > 0) {
    const end = addDays(today, trial);
    period = {
      status: 'trialing', trialEndsAt: end, anchorDay: end.getUTCDate(), currentPeriodStart: today, currentPeriodEnd: end, nextBillingAt: end,
    };
  } else {
    const anchorDay = today.getUTCDate();
    const end = periodEndFor(today, billingCycle, anchorDay);
    period = {
      status: 'active', trialEndsAt: null, anchorDay, currentPeriodStart: today, currentPeriodEnd: end, nextBillingAt: now,
    };
  }

  const data = await checkSubscription({
    tenantKey: key,
    ...pricingSnapshot(plan, billingCycle),
    discountPercent,
    ...period,
    startedAt: now,
    cancelAtPeriodEnd: false,
    cancelledAt: null,
    cancelReason: '',
    pendingChange: null,
    billingContact: billingContactFor(tenant, billingContact),
    suspendedForNonPayment: false,
    notes: text(notes, 2000),
    lock: null,
    rebillInvoiceId: null,
  });

  let access = null;
  if (applyPlanAccess) {
    const applied = await tenantAdmin.updateTenant({
      key,
      body: { enabledModules: [...(plan.modules || [])], limits: { maxUsers: plan.limits?.maxUsers ?? null } },
      actor,
      req,
    });
    access = { changed: applied.changed, roleSync: applied.roleSync ?? null };
  }

  let sub;
  if (existing) {
    sub = await TenantSubscription.findOneAndUpdate(
      { _id: existing._id, status: 'cancelled' },
      { $set: data },
      { new: true, runValidators: true }
    ).lean();
    if (!sub) throw conflict('SUBSCRIPTION_EXISTS', `"${key}"'s subscription changed meanwhile; reload and try again.`);
  } else {
    try {
      const created = await TenantSubscription.create(data);
      sub = typeof created.toObject === 'function' ? created.toObject() : created;
    } catch (err) {
      if (err?.code === 11000) throw conflict('SUBSCRIPTION_EXISTS', `"${key}" already has a subscription.`);
      throw err;
    }
  }

  await audit(sub, 'subscription.start', {
    actor,
    req,
    after: {
      planKey: sub.planKey,
      billingCycle: sub.billingCycle,
      pricing: sub.pricing,
      discountPercent: sub.discountPercent,
      status: sub.status,
      period: periodLabel(sub.currentPeriodStart, sub.currentPeriodEnd),
      ...(existing ? { restarted: true } : {}),
      ...(access ? { planAccessApplied: access.changed } : {}),
    },
  });

  let invoice = null;
  let invoiceError = null;
  if (trial === 0) {
    try {
      const billed = await withSubscriptionLock(sub._id, now, (locked) => billCurrentPeriod(locked, now));
      invoice = billed?.invoice || null;
    } catch (err) {
      // The subscription is saved with nextBillingAt = now: the job issues the invoice.
      invoiceError = err?.message || String(err);
      logger.error(`[Billing] First invoice for ${key} not issued yet: ${invoiceError}`);
    }
  }
  return {
    subscription: await TenantSubscription.findById(sub._id).lean(), invoice, invoiceError, access,
  };
};

/** Change the billing contact, discount (from the next invoice) or notes. */
const updateSubscription = async ({ tenantKey, body = {}, actor = BILLING_ACTOR, req } = {}) => {
  assertKnownFields(body, ['billingContact', 'discountPercent', 'notes'], 'subscription');
  const { TenantSubscription } = platformModels.getPlatformModels();
  const sub = await findSubscriptionOr404(tenantKey);
  if (body.billingContact !== undefined) {
    if (body.billingContact === null || typeof body.billingContact !== 'object') throw badRequest('billingContact must be an object');
    assertKnownFields(body.billingContact, ['name', 'email', 'phone', 'address', 'trn'], 'billingContact');
  }
  const next = await checkSubscription({
    ...pick(sub, SUBSCRIPTION_FIELDS),
    ...(body.billingContact ? { billingContact: { ...sub.billingContact, ...body.billingContact } } : {}),
    ...(body.discountPercent !== undefined ? { discountPercent: body.discountPercent } : {}),
    ...(body.notes !== undefined ? { notes: text(body.notes, 2000) } : {}),
  });
  const fields = ['billingContact', 'discountPercent', 'notes'];
  const changed = fields.filter((f) => JSON.stringify(sub[f] ?? null) !== JSON.stringify(next[f] ?? null));
  if (!changed.length) return { subscription: sub, changed };

  const saved = await TenantSubscription.findOneAndUpdate(
    { _id: sub._id },
    { $set: pick(next, changed) },
    { new: true, runValidators: true }
  ).lean();
  await audit(saved, 'subscription.update', {
    actor, req, before: pick(sub, changed), after: pick(next, changed),
  });
  return { subscription: saved, changed };
};

/**
 * Change plan and/or cycle.
 *   when 'renewal': stored as pendingChange, applied by the job at renewal.
 *   when 'now':     trialing → new snapshot only. Otherwise the current
 *                   period is re-billed: its invoice (nothing paid on it) is
 *                   voided and a new one issued with the new prices.
 */
const changePlan = async ({
  tenantKey, planKey, billingCycle, when, actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  if (!['renewal', 'now'].includes(when)) throw badRequest('when must be "renewal" or "now"');
  const { TenantSubscription } = platformModels.getPlatformModels();
  const sub = await findSubscriptionOr404(tenantKey);
  assertLive(sub);
  const plan = await usablePlan(planKey, billingCycle);

  if (when === 'renewal') {
    // Under the lock, so a renewal running right now can't apply the old
    // pending change or wipe this one after it was saved.
    const pendingChange = { planKey: plan.key, billingCycle, requestedAt: now };
    const saved = await withSubscriptionLock(sub._id, now, async (locked) => {
      assertLive(locked);
      const updated = await TenantSubscription.findOneAndUpdate(
        { _id: locked._id, status: { $in: LIVE_SUBSCRIPTION_STATUSES } },
        { $set: { pendingChange } },
        { new: true }
      ).lean();
      if (!updated) throw conflict('SUBSCRIPTION_NOT_LIVE', 'The subscription was cancelled meanwhile.');
      await audit(updated, 'subscription.schedulePlanChange', {
        actor, req, before: { pendingChange: locked.pendingChange ?? null }, after: { pendingChange },
      });
      return updated;
    });
    return { subscription: await TenantSubscription.findById(saved._id).lean(), invoice: null };
  }

  const done = await withSubscriptionLock(sub._id, now, async (locked) => {
    assertLive(locked);
    const snapshot = pricingSnapshot(plan, billingCycle);
    const before = snapshotOf(locked);

    if (locked.status === 'trialing') {
      const saved = await TenantSubscription.findOneAndUpdate(
        { _id: locked._id, status: 'trialing' },
        { $set: { ...snapshot, pendingChange: null } },
        { new: true }
      ).lean();
      await audit(saved, 'subscription.changePlan', { actor, req, before, after: { ...snapshotOf(saved), when: 'now' } });
      return { invoice: null };
    }

    const today = startOfUtcDay(now);
    if (time(locked.currentPeriodEnd) <= today.getTime()) {
      // The job renews it first; re-billing a period that is over would bill the past.
      throw conflict('CHANGE_AT_RENEWAL', 'The current period is over and waiting to be renewed; change the plan at renewal instead.');
    }
    let periodEnd = locked.currentPeriodEnd;
    if (billingCycle !== locked.billingCycle) {
      periodEnd = periodEndFor(locked.currentPeriodStart, billingCycle, locked.anchorDay);
      if (periodEnd.getTime() <= today.getTime()) {
        throw conflict('CHANGE_AT_RENEWAL', `On the ${billingCycle} cycle the current period would already be over; `
          + 'change the plan at renewal instead.');
      }
    }
    const current = await currentPeriodInvoice(locked);
    if (current && current.amountPaid > 0) {
      throw conflict('INVOICE_HAS_PAYMENT', `${current.invoiceNo} already has a payment; change the plan at renewal instead.`);
    }
    await activeTenantOr409(locked.tenantKey);
    assertCanIssue(await getBillingSettings());

    // 1. New prices; mark the old invoice for replacement (the job finishes this after a crash).
    const updated = await TenantSubscription.findOneAndUpdate(
      { _id: locked._id, currentPeriodStart: locked.currentPeriodStart },
      {
        $set: {
          ...snapshot, currentPeriodEnd: periodEnd, pendingChange: null, rebillInvoiceId: current?._id ?? null, nextBillingAt: now,
        },
      },
      { new: true }
    ).lean();
    if (!updated) throw conflict('SUBSCRIPTION_BUSY', 'The subscription changed meanwhile; reload and try again.');
    // 2 + 3. Void the old invoice, issue the new one; 4. clear the marker (billCurrentPeriod).
    const billed = await billCurrentPeriod(updated, now);

    const saved = await TenantSubscription.findById(locked._id).lean();
    await audit(saved, 'subscription.changePlan', {
      actor,
      req,
      before: { ...before, period: periodLabel(locked.currentPeriodStart, locked.currentPeriodEnd), invoiceNo: current?.invoiceNo },
      after: {
        ...snapshotOf(saved), when: 'now', period: periodLabel(saved.currentPeriodStart, saved.currentPeriodEnd), invoiceNo: billed?.invoice?.invoiceNo,
      },
    });
    await refreshStanding(saved._id, { now });
    return { invoice: billed?.invoice || null };
  });
  // Read again once the lock is released.
  return { subscription: await TenantSubscription.findById(sub._id).lean(), ...done };
};

const clearPendingChange = async ({
  tenantKey, actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  const { TenantSubscription } = platformModels.getPlatformModels();
  const sub = await findSubscriptionOr404(tenantKey);
  if (!sub.pendingChange) return { subscription: sub, changed: false };
  // Under the lock: a renewal running right now would otherwise still apply it.
  const changed = await withSubscriptionLock(sub._id, now, async (locked) => {
    if (!locked.pendingChange) return false;
    const saved = await TenantSubscription.findOneAndUpdate(
      { _id: locked._id }, { $set: { pendingChange: null } }, { new: true }
    ).lean();
    await audit(saved, 'subscription.clearPendingChange', {
      actor, req, before: { pendingChange: locked.pendingChange }, after: { pendingChange: null },
    });
    return true;
  });
  return { subscription: await TenantSubscription.findById(sub._id).lean(), changed };
};

/**
 * when 'period_end': stop at the end of the current period (undo with undoCancel).
 * when 'now': cancelled at once; optionally void the current period's invoice
 * (refused if anything is paid on it). Invoices stay owed; the company isn't suspended.
 */
const cancelSubscription = async ({
  tenantKey, when, reason, voidCurrentInvoice = false, actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  if (!['period_end', 'now'].includes(when)) throw badRequest('when must be "period_end" or "now"');
  const { TenantSubscription } = platformModels.getPlatformModels();
  const note = text(reason, 500);
  const sub = await findSubscriptionOr404(tenantKey);
  assertLive(sub);

  if (when === 'period_end') {
    // Under the lock, so the period it ends at (in the audit entry too) is
    // the one the job sees, not one a renewal is replacing right now.
    const saved = await withSubscriptionLock(sub._id, now, async (locked) => {
      assertLive(locked);
      const updated = await TenantSubscription.findOneAndUpdate(
        { _id: locked._id, status: { $in: LIVE_SUBSCRIPTION_STATUSES } },
        { $set: { cancelAtPeriodEnd: true, cancelReason: note } },
        { new: true }
      ).lean();
      if (!updated) throw conflict('SUBSCRIPTION_NOT_LIVE', 'The subscription was cancelled meanwhile.');
      await audit(updated, 'subscription.scheduleCancel', {
        actor,
        req,
        before: { cancelAtPeriodEnd: locked.cancelAtPeriodEnd },
        after: { cancelAtPeriodEnd: true, reason: note, at: updated.currentPeriodEnd },
      });
      return updated;
    });
    return { subscription: await TenantSubscription.findById(saved._id).lean(), voidedInvoice: null };
  }

  const done = await withSubscriptionLock(sub._id, now, async (locked) => {
    assertLive(locked);
    const current = voidCurrentInvoice ? await currentPeriodInvoice(locked) : null;
    if (current && current.amountPaid > 0) {
      throw conflict('INVOICE_HAS_PAYMENT', `${current.invoiceNo} has a payment, so it can't be voided.`);
    }
    // Void first: if that fails (a payment landed meanwhile) nothing has changed.
    let voided = null;
    if (current) {
      voided = (await voidInvoice({
        invoiceId: current._id, reason: `Subscription cancelled${note ? `: ${note}` : ''}`, actor, req, now, refresh: false,
      })).invoice;
    }
    const saved = await TenantSubscription.findOneAndUpdate(
      { _id: locked._id, status: { $in: LIVE_SUBSCRIPTION_STATUSES } },
      {
        $set: {
          status: 'cancelled', cancelledAt: now, cancelReason: note, cancelAtPeriodEnd: false, nextBillingAt: null, pendingChange: null,
        },
      },
      { new: true }
    ).lean();
    await audit(saved, 'subscription.cancel', {
      actor, req, before: { status: locked.status }, after: { status: 'cancelled', when: 'now', reason: note, voidedInvoice: voided?.invoiceNo },
    });
    await refreshStanding(saved._id, { now });
    return { voidedInvoice: voided };
  });
  return { subscription: await TenantSubscription.findById(sub._id).lean(), ...done };
};

const undoCancel = async ({
  tenantKey, actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  const { TenantSubscription } = platformModels.getPlatformModels();
  const sub = await findSubscriptionOr404(tenantKey);
  assertLive(sub);
  if (!sub.cancelAtPeriodEnd) return { subscription: sub, changed: false };
  // Under the lock: the job ending the subscription at this moment either
  // finishes first (then this is SUBSCRIPTION_NOT_LIVE) or sees the undo.
  const changed = await withSubscriptionLock(sub._id, now, async (locked) => {
    assertLive(locked);
    if (!locked.cancelAtPeriodEnd) return false;
    const saved = await TenantSubscription.findOneAndUpdate(
      { _id: locked._id, status: { $in: LIVE_SUBSCRIPTION_STATUSES } },
      { $set: { cancelAtPeriodEnd: false, cancelReason: '' } },
      { new: true }
    ).lean();
    if (!saved) throw conflict('SUBSCRIPTION_NOT_LIVE', 'The subscription was cancelled meanwhile.');
    await audit(saved, 'subscription.undoCancel', {
      actor, req, before: { cancelAtPeriodEnd: true }, after: { cancelAtPeriodEnd: false },
    });
    return true;
  });
  return { subscription: await TenantSubscription.findById(sub._id).lean(), changed };
};

/**
 * Issue the current period's invoice now (staff), or return the live one it
 * already has. For a period whose first invoice failed (e.g. seller details
 * were missing), or one that was voided by mistake: a voided period is
 * otherwise waived and never re-billed by the job.
 * Refused while trialing (nothing is billed until the trial ends) and for a
 * company that isn't active.
 *
 * @returns {Promise<{ subscription, invoice: object, created: boolean }>}
 */
const issueCurrentInvoice = async ({
  tenantKey, actor = BILLING_ACTOR, req, now = new Date(),
} = {}) => {
  const { TenantSubscription } = platformModels.getPlatformModels();
  const sub = await findSubscriptionOr404(tenantKey);
  assertLive(sub);
  if (sub.status === 'trialing') {
    throw conflict('SUBSCRIPTION_TRIALING', `"${sub.tenantKey}" is on trial until its first invoice; nothing to issue yet.`);
  }
  if (time(sub.currentPeriodEnd) <= startOfUtcDay(now).getTime()) {
    throw conflict('PERIOD_ENDED', `"${sub.tenantKey}"'s current period has ended; the billing job renews it first.`);
  }

  const done = await withSubscriptionLock(sub._id, now, async (locked) => {
    assertLive(locked);
    // An interrupted plan change still holds the period with the old prices: finish it rather than return that.
    const current = locked.rebillInvoiceId ? null : await currentPeriodInvoice(locked);
    if (current) return { invoice: current, created: false };
    await activeTenantOr409(locked.tenantKey);
    assertCanIssue(await getBillingSettings());

    const issued = locked.rebillInvoiceId
      ? await billCurrentPeriod({ ...locked, nextBillingAt: now }, now) // voids the old invoice, issues the new one
      : await issueInvoice(locked, {
        now, reason: invoiceReasonFor(locked), actor, req,
      });
    await TenantSubscription.updateOne(
      { _id: locked._id, currentPeriodStart: locked.currentPeriodStart },
      { $set: { nextBillingAt: locked.currentPeriodEnd, rebillInvoiceId: null } }
    );
    await refreshStanding(locked._id, { now });
    return issued;
  });
  return { subscription: await TenantSubscription.findById(sub._id).lean(), ...done };
};

// ── Reads ──

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A subscription as staff see it: everything except the job's lock. */
const subscriptionView = (sub) => {
  const { lock, ...rest } = sub;
  return rest;
};

const invoiceSummary = (invoice, now) => ({
  _id: invoice._id,
  invoiceNo: invoice.invoiceNo,
  reason: invoice.reason,
  period: invoice.period,
  currency: invoice.currency,
  total: invoice.total,
  amountPaid: invoice.amountPaid,
  balance: invoice.status === 'void' ? 0 : round2(invoice.total - invoice.amountPaid),
  status: invoice.status,
  overdue: isOverdue(invoice, now),
  issueDate: invoice.issueDate,
  dueDate: invoice.dueDate,
});

/**
 * Every subscription, newest first, with its company's name and status.
 * `search` matches the company key or name, the plan or the billing contact.
 */
const listSubscriptions = async ({ status, search } = {}) => {
  const { TenantSubscription, Tenant } = platformModels.getPlatformModels();
  const filter = {};
  if (status !== undefined && status !== '') {
    if (!SUBSCRIPTION_STATUSES.includes(status)) throw badRequest(`status must be one of ${SUBSCRIPTION_STATUSES.join(', ')}`);
    filter.status = status;
  }
  const term = typeof search === 'string' ? search.trim().slice(0, 100) : '';
  if (term) {
    const re = { $regex: escapeRegex(term), $options: 'i' };
    const named = await Tenant.find({ name: re }).select('key').lean();
    filter.$or = [
      { tenantKey: re }, { planKey: re }, { planName: re }, { 'billingContact.name': re }, { 'billingContact.email': re },
      { tenantKey: { $in: named.map((t) => t.key) } },
    ];
  }
  const subs = await TenantSubscription.find(filter).sort({ createdAt: -1 }).lean();
  const tenants = await Tenant.find({ key: { $in: subs.map((s) => s.tenantKey) } }).select('key name status').lean();
  const byKey = new Map(tenants.map((t) => [t.key, t]));
  return {
    subscriptions: subs.map((s) => ({
      ...subscriptionView(s),
      tenant: byKey.has(s.tenantKey)
        ? { key: s.tenantKey, name: byKey.get(s.tenantKey).name, status: byKey.get(s.tenantKey).status }
        : { key: s.tenantKey, name: '', status: null },
    })),
  };
};

/** One company's subscription with all its invoices (newest first) and what it owes. */
const getSubscriptionDetail = async (tenantKey, { now = new Date() } = {}) => {
  const { SubscriptionInvoice, Tenant } = platformModels.getPlatformModels();
  const sub = await findSubscriptionOr404(tenantKey);
  const [tenant, invoices] = await Promise.all([
    Tenant.findOne({ key: sub.tenantKey }).select('key name status').lean(),
    SubscriptionInvoice.find({ tenantKey: sub.tenantKey }).sort({ issueDate: -1, invoiceNo: -1 }).lean(),
  ]);
  const summaries = invoices.map((i) => invoiceSummary(i, now));
  return {
    subscription: subscriptionView(sub),
    tenant: tenant ? { key: tenant.key, name: tenant.name, status: tenant.status } : { key: sub.tenantKey, name: '', status: null },
    invoices: summaries,
    balance: round2(summaries.reduce((sum, i) => sum + (i.status === 'open' ? i.balance : 0), 0)),
  };
};

// The day the job issues the next invoice: the end of the trial or of the
// current period; none once cancelled or set to end at the period end.
const nextInvoiceDate = (sub) => {
  if (sub.status === 'cancelled' || sub.cancelAtPeriodEnd) return null;
  return (sub.status === 'trialing' ? sub.trialEndsAt : sub.currentPeriodEnd) || null;
};

/**
 * What a company sees of its own subscription (GET /api/subscription): plan,
 * cycle, status, period, next invoice date, pending change / cancellation, its
 * invoices (not the voided ones) and the seller's bank details to pay into.
 * No payments, staff notes or billing internals. Reads only; never writes.
 * `{ subscription: null }` for a company without one.
 */
const companySubscription = async (tenantKey, { now = new Date() } = {}) => {
  const { TenantSubscription, SubscriptionInvoice, SubscriptionPlan } = platformModels.getPlatformModels();
  const sub = await TenantSubscription.findOne({ tenantKey: normaliseKey(tenantKey) }).lean();
  if (!sub) return { subscription: null };
  const settings = await getBillingSettings();
  // A voided invoice was never owed: the company doesn't see it.
  const invoices = await SubscriptionInvoice.find({ tenantKey: sub.tenantKey, status: { $ne: 'void' } })
    .sort({ issueDate: -1, invoiceNo: -1 }).lean();
  let pendingChange = null;
  if (sub.pendingChange?.planKey) {
    const plan = await SubscriptionPlan.findOne({ key: sub.pendingChange.planKey }).select('name').lean();
    pendingChange = {
      planKey: sub.pendingChange.planKey,
      planName: plan?.name || sub.pendingChange.planKey,
      billingCycle: sub.pendingChange.billingCycle,
      from: sub.currentPeriodEnd,
    };
  }
  return {
    subscription: {
      planKey: sub.planKey,
      planName: sub.planName,
      billingCycle: sub.billingCycle,
      pricing: sub.pricing,
      discountPercent: sub.discountPercent,
      status: sub.status,
      startedAt: sub.startedAt,
      trialEndsAt: sub.trialEndsAt,
      currentPeriodStart: sub.currentPeriodStart,
      currentPeriodEnd: sub.currentPeriodEnd,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      cancelledAt: sub.cancelledAt,
      pendingChange,
      nextInvoiceDate: nextInvoiceDate(sub),
      billingContact: pick(sub.billingContact || {}, ['name', 'email', 'phone', 'address', 'trn']),
    },
    invoices: invoices.map((i) => invoiceSummary(i, now)),
    bank: pick(settings.bank || {}, ['accountName', 'bankName', 'accountNo', 'iban', 'swift']),
  };
};

const addTo = (map, currency, amount) => {
  const row = map[currency] || { amount: 0, count: 0 };
  map[currency] = { amount: round2(row.amount + amount), count: row.count + 1 };
  return map;
};

/**
 * Headline figures for the console (GET /billing/summary). Reads only the
 * platform collections: no company database is opened.
 *
 *   subscriptions      count per status, and `live` (trialing + active + past_due)
 *   monthlyRecurring   per currency: { amount, count } over active and past_due
 *                      subscriptions, per month after discount, before VAT;
 *                      extra drivers as counted on each one's latest invoice
 *   outstanding        per currency: { amount, count } of open invoices' balances
 *   overdue            the same for open invoices past their due date
 *   pendingSignups     website sign-ups waiting for a decision
 */
const billingSummary = async ({ now = new Date() } = {}) => {
  const {
    TenantSubscription, SubscriptionInvoice, SignupRequest,
  } = platformModels.getPlatformModels();
  const [subs, open, pendingSignups] = await Promise.all([
    TenantSubscription.find({}).select('status billingCycle pricing discountPercent').lean(),
    SubscriptionInvoice.find({ status: 'open' }).select('currency total amountPaid dueDate status').lean(),
    SignupRequest.countDocuments({ status: { $in: ['pending', 'approving'] } }),
  ]);

  const subscriptions = Object.fromEntries(SUBSCRIPTION_STATUSES.map((st) => [st, 0]));
  for (const sub of subs) subscriptions[sub.status] = (subscriptions[sub.status] || 0) + 1;
  subscriptions.live = LIVE_SUBSCRIPTION_STATUSES.reduce((n, st) => n + (subscriptions[st] || 0), 0);

  const paying = subs.filter((sub) => ['active', 'past_due'].includes(sub.status));
  const latest = paying.length
    ? await SubscriptionInvoice.find({ subscriptionId: { $in: paying.map((sub) => sub._id) }, status: { $ne: 'void' } })
      .select('subscriptionId activeDrivers issueDate invoiceNo').sort({ issueDate: -1, invoiceNo: -1 }).lean()
    : [];
  const driversOf = new Map();
  for (const inv of latest) {
    const id = String(inv.subscriptionId);
    if (!driversOf.has(id)) driversOf.set(id, inv.activeDrivers ?? 0);
  }
  const monthlyRecurring = {};
  for (const sub of paying) {
    if (!sub.pricing) continue;
    addTo(monthlyRecurring, sub.pricing.currency, monthlyValue(sub, driversOf.get(String(sub._id)) ?? 0));
  }

  const outstanding = {};
  const overdue = {};
  for (const inv of open) {
    const balance = round2(inv.total - inv.amountPaid);
    if (!(balance > 0)) continue;
    addTo(outstanding, inv.currency, balance);
    if (isOverdue(inv, now)) addTo(overdue, inv.currency, balance);
  }

  return {
    summary: {
      subscriptions, monthlyRecurring, outstanding, overdue, pendingSignups,
    },
  };
};

module.exports = {
  LOCK_MS,
  withSubscriptionLock,
  findSubscriptionOr404,
  syncSubscription,
  startSubscription,
  updateSubscription,
  changePlan,
  clearPendingChange,
  cancelSubscription,
  undoCancel,
  issueCurrentInvoice,
  billingSummary,
  usablePlan,
  invoiceSummary,
  listSubscriptions,
  getSubscriptionDetail,
  companySubscription,
};
