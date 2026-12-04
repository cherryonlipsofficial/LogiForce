/**
 * Revenue & billing section of the platform dashboard.
 *
 *   financeDashboard   GET /api/platform/dashboard/finance   (platform.billing.view)
 *
 * Platform collections only: no company database is opened, and no company
 * record is read. Company names come from the invoices' bill-to and the
 * subscriptions' billing contact, so a caller who can't see companies
 * (Finance) still sees who owes what.
 *
 * Money rules (as billing itself):
 *   - every amount is grouped per currency ({ AED: { amount, count } }) and
 *     different currencies are never added together;
 *   - sums are rounded with round2 at every step;
 *   - void invoices never count, nor do reversed payments (reversedAt set);
 *   - overdue and aging use whole UTC days (billingDunning#isOverdue);
 *   - MRR is billingMrr.js, the helper billingSummary uses.
 *
 * Months and quarters are UTC calendar months and quarters.
 */
const platformModels = require('../models');
const { LIVE_SUBSCRIPTION_STATUSES, SUBSCRIPTION_STATUSES } = require('../models/billingShared');
const { round2, startOfUtcDay, addDays } = require('./billingMath');
const { isOverdue } = require('./billingDunning');
const {
  PAYING_STATUSES, addAmount, subscriptionMonthlyValues, monthlyRecurringByCurrency,
} = require('./billingMrr');

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS_SHOWN = 12;
const QUARTERS_SHOWN = 5;          // the current quarter and the four before it
const TRIAL_WINDOW_DAYS = 14;
const UPCOMING_WINDOW_DAYS = 30;
const MOST_OVERDUE = 10;
const EMAIL_FAILURES_SHOWN = 10;

// ── Dates ──

const monthStart = (date, offset = 0) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
const monthKey = (date) => date.toISOString().slice(0, 7);
const quarterStart = (date, offset = 0) => new Date(Date.UTC(
  date.getUTCFullYear(), Math.floor(date.getUTCMonth() / 3) * 3 + offset * 3, 1,
));
const quarterKey = (date) => `${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
const within = (date, from, to) => date != null && new Date(date) >= from && new Date(date) < to;

/** Whole UTC days from the due date to `now`: 0 on the due date, 1 the day after. */
const daysPastDue = (dueDate, now) => Math.round((startOfUtcDay(now) - startOfUtcDay(dueDate)) / DAY_MS);

/** Receivables aging buckets, by days past due. */
const AGING_BUCKETS = Object.freeze([
  { key: 'notDue', label: 'Not yet due', max: 0 },
  { key: 'd1_30', label: '1–30 days', max: 30 },
  { key: 'd31_60', label: '31–60 days', max: 60 },
  { key: 'd61_90', label: '61–90 days', max: 90 },
  { key: 'd90plus', label: '90+ days', max: Infinity },
]);
const agingBucket = (days) => AGING_BUCKETS.find((b) => days <= b.max).key;

// ── Money ──

/** Payments that count: not reversed. */
const livePayments = (inv) => (inv.payments || []).filter((p) => !p.reversedAt);

/** What was still owed on `inv` just before `asOf`, from the payments received before then. */
const balanceAsOf = (inv, asOf) => round2(inv.total - livePayments(inv)
  .filter((p) => new Date(p.receivedAt) < asOf)
  .reduce((sum, p) => round2(sum + p.amount), 0));

const times = (map, factor) => Object.fromEntries(Object.entries(map)
  .map(([currency, v]) => [currency, { amount: round2(v.amount * factor), count: v.count }]));

/**
 * A subscription that was paying at the end of the day before `at`: started
 * before, not cancelled before, and not in its trial then. An estimate for
 * "MRR last month": the platform keeps no history of a subscription's status
 * or prices, so today's price snapshot is used.
 */
const wasPayingBefore = (sub, at) => {
  if (!sub.startedAt || new Date(sub.startedAt) >= at) return false;
  if (sub.status === 'cancelled' && (!sub.cancelledAt || new Date(sub.cancelledAt) < at)) return false;
  if (sub.trialEndsAt && new Date(sub.trialEndsAt) >= at) return false;
  return true;
};

const SUBSCRIPTION_FIELDS = 'tenantKey status planKey planName billingCycle pricing discountPercent startedAt '
  + 'trialEndsAt currentPeriodStart currentPeriodEnd nextBillingAt cancelAtPeriodEnd cancelledAt pendingChange '
  + 'billingContact.name suspendedForNonPayment';
const PAYMENT_FIELDS = 'payments.amount payments.receivedAt payments.reversedAt';

/**
 * @param {{ now?: Date }} [options]
 */
const financeDashboard = async ({ now = new Date() } = {}) => {
  const { TenantSubscription, SubscriptionInvoice } = platformModels.getPlatformModels();
  const today = startOfUtcDay(now);
  const thisMonth = monthStart(now);
  const lastMonth = monthStart(now, -1);
  const firstMonth = monthStart(now, -(MONTHS_SHOWN - 1));
  const firstQuarter = quarterStart(now, -(QUARTERS_SHOWN - 1));
  const issuedFrom = firstQuarter < firstMonth ? firstQuarter : firstMonth;
  const lastMonthEnd = addDays(thisMonth, -1); // the last day of last month, as "now" then
  const notVoid = { status: { $ne: 'void' } };

  const [subs, open, issued, paid, owedLastMonth, emailRows, emailCount] = await Promise.all([
    TenantSubscription.find({}).select(SUBSCRIPTION_FIELDS).lean(),
    SubscriptionInvoice.find({ status: 'open' })
      .select('invoiceNo tenantKey billTo.companyName currency total amountPaid dueDate status').lean(),
    SubscriptionInvoice.find({ ...notVoid, issueDate: { $gte: issuedFrom } })
      .select('tenantKey billTo.companyName currency total vatAmount issueDate').lean(),
    SubscriptionInvoice.find({ ...notVoid, 'payments.receivedAt': { $gte: firstMonth } })
      .select(`currency ${PAYMENT_FIELDS}`).lean(),
    // Owed at the end of last month: issued before this month, and open now or
    // paid (in part) with money received this month.
    SubscriptionInvoice.find({
      ...notVoid,
      issueDate: { $lt: thisMonth },
      $or: [{ status: 'open' }, { 'payments.receivedAt': { $gte: thisMonth } }],
    }).select(`currency total dueDate ${PAYMENT_FIELDS}`).lean(),
    SubscriptionInvoice.find({ ...notVoid, emailError: { $ne: null } })
      .select('invoiceNo tenantKey billTo.companyName issueDate emailError')
      .sort({ issueDate: -1, invoiceNo: -1 }).limit(EMAIL_FAILURES_SHOWN).lean(),
    SubscriptionInvoice.countDocuments({ ...notVoid, emailError: { $ne: null } }),
  ]);

  // Company names, from the invoices themselves.
  const names = new Map();
  for (const inv of [...issued, ...open]) {
    if (inv.billTo?.companyName && !names.has(inv.tenantKey)) names.set(inv.tenantKey, inv.billTo.companyName);
  }
  const invoiceCompany = (inv) => inv.billTo?.companyName || inv.tenantKey;
  const subCompany = (sub) => names.get(sub.tenantKey) || sub.billingContact?.name || sub.tenantKey;

  // ── MRR / ARR ──
  const currentValues = await subscriptionMonthlyValues(subs.filter((s) => PAYING_STATUSES.includes(s.status)));
  const lastValues = await subscriptionMonthlyValues(subs.filter((s) => wasPayingBefore(s, thisMonth)), { asOf: thisMonth });
  const mrr = { thisMonth: monthlyRecurringByCurrency(currentValues), lastMonth: monthlyRecurringByCurrency(lastValues) };

  // ── Outstanding, overdue, aging, most overdue (open invoices, now) ──
  const outstanding = {};
  const overdue = {};
  const aging = Object.fromEntries(AGING_BUCKETS.map((b) => [b.key, {}]));
  const overdueRows = [];
  for (const inv of open) {
    const balance = round2(inv.total - inv.amountPaid);
    if (!(balance > 0)) continue;
    addAmount(outstanding, inv.currency, balance);
    const days = daysPastDue(inv.dueDate, now);
    addAmount(aging[agingBucket(days)], inv.currency, balance);
    if (isOverdue(inv, now)) {
      addAmount(overdue, inv.currency, balance);
      overdueRows.push({
        _id: inv._id,
        invoiceNo: inv.invoiceNo,
        tenantKey: inv.tenantKey,
        companyName: invoiceCompany(inv),
        currency: inv.currency,
        balance,
        dueDate: inv.dueDate,
        daysOverdue: days,
      });
    }
  }
  overdueRows.sort((a, b) => b.daysOverdue - a.daysOverdue || b.balance - a.balance);

  // ── The same at the end of last month ──
  const outstandingLast = {};
  const overdueLast = {};
  for (const inv of owedLastMonth) {
    const balance = balanceAsOf(inv, thisMonth);
    if (!(balance > 0)) continue;
    addAmount(outstandingLast, inv.currency, balance);
    if (isOverdue({ status: 'open', dueDate: inv.dueDate }, lastMonthEnd)) addAmount(overdueLast, inv.currency, balance);
  }

  // ── Invoiced and collected per month, VAT per quarter ──
  const months = Array.from({ length: MONTHS_SHOWN }, (_, i) => monthStart(now, i - (MONTHS_SHOWN - 1)));
  const monthly = new Map(months.map((m) => [monthKey(m), { month: monthKey(m), invoiced: {}, collected: {} }]));
  const quarters = Array.from({ length: QUARTERS_SHOWN }, (_, i) => quarterStart(now, i - (QUARTERS_SHOWN - 1)));
  const vat = new Map(quarters.map((q) => [quarterKey(q), { quarter: quarterKey(q), vat: {} }]));
  for (const inv of issued) {
    const issueDate = new Date(inv.issueDate);
    const row = monthly.get(monthKey(issueDate));
    if (row) addAmount(row.invoiced, inv.currency, inv.total);
    if (issueDate >= firstQuarter) addAmount(vat.get(quarterKey(issueDate)).vat, inv.currency, inv.vatAmount || 0);
  }
  for (const inv of paid) {
    for (const p of livePayments(inv)) {
      const row = monthly.get(monthKey(new Date(p.receivedAt)));
      if (row) addAmount(row.collected, inv.currency, p.amount);
    }
  }
  const month = (date) => monthly.get(monthKey(date));

  // ── Subscriptions ──
  const byStatus = Object.fromEntries(SUBSCRIPTION_STATUSES.map((st) => [st, 0]));
  for (const sub of subs) byStatus[sub.status] = (byStatus[sub.status] || 0) + 1;
  byStatus.live = LIVE_SUBSCRIPTION_STATUSES.reduce((n, st) => n + (byStatus[st] || 0), 0);
  const live = subs.filter((s) => LIVE_SUBSCRIPTION_STATUSES.includes(s.status));
  const byDate = (field) => (a, b) => new Date(a[field]) - new Date(b[field]);
  const company = (sub) => ({ tenantKey: sub.tenantKey, companyName: subCompany(sub) });

  const trialsEnding = live
    .filter((s) => s.status === 'trialing' && within(s.trialEndsAt, today, addDays(today, TRIAL_WINDOW_DAYS)))
    .sort(byDate('trialEndsAt'))
    .map((s) => ({ ...company(s), planName: s.planName, trialEndsAt: s.trialEndsAt }));
  const cancellingAtPeriodEnd = live.filter((s) => s.cancelAtPeriodEnd).sort(byDate('currentPeriodEnd'))
    .map((s) => ({ ...company(s), planName: s.planName, currentPeriodEnd: s.currentPeriodEnd }));
  const pendingChanges = live.filter((s) => s.pendingChange).sort(byDate('currentPeriodEnd'))
    .map((s) => ({
      ...company(s),
      from: { planKey: s.planKey, planName: s.planName, billingCycle: s.billingCycle },
      to: { planKey: s.pendingChange.planKey, billingCycle: s.pendingChange.billingCycle },
      at: s.currentPeriodEnd,
    }));
  const suspendedForNonPayment = subs.filter((s) => s.suspendedForNonPayment).map(company);

  // Invoices the job will issue: live, not ending at period end, due within the window. No amount.
  const upcomingInvoices = live
    .filter((s) => !s.cancelAtPeriodEnd && s.nextBillingAt && new Date(s.nextBillingAt) < addDays(today, UPCOMING_WINDOW_DAYS))
    .sort(byDate('nextBillingAt'))
    .map((s) => ({
      ...company(s),
      planName: s.planName,
      billingCycle: s.billingCycle,
      date: s.nextBillingAt,
      trialEnd: s.status === 'trialing',
      pendingChange: s.pendingChange ? { planKey: s.pendingChange.planKey, billingCycle: s.pendingChange.billingCycle } : null,
    }));

  // ── Plan mix: live subscribers and MRR per plan ──
  const plans = new Map();
  for (const sub of live) {
    if (!plans.has(sub.planKey)) plans.set(sub.planKey, { planKey: sub.planKey, planName: sub.planName, live: 0, mrr: {} });
    plans.get(sub.planKey).live += 1;
  }
  for (const v of currentValues) addAmount(plans.get(v.subscription.planKey).mrr, v.currency, v.value);
  const planMix = [...plans.values()].sort((a, b) => b.live - a.live || String(a.planName).localeCompare(String(b.planName)));

  const currencies = [...new Set([
    ...subs.map((s) => s.pricing?.currency), ...issued.map((i) => i.currency), ...open.map((i) => i.currency),
  ].filter(Boolean))].sort();

  return {
    generatedAt: now,
    currencies,
    kpis: {
      mrr: { ...mrr, lastMonthEstimated: true },
      arr: { thisMonth: times(mrr.thisMonth, 12), lastMonth: times(mrr.lastMonth, 12), lastMonthEstimated: true },
      outstanding: { thisMonth: outstanding, lastMonth: outstandingLast },
      overdue: { thisMonth: overdue, lastMonth: overdueLast },
      invoiced: { thisMonth: month(thisMonth).invoiced, lastMonth: month(lastMonth).invoiced },
      collected: { thisMonth: month(thisMonth).collected, lastMonth: month(lastMonth).collected },
    },
    subscriptions: {
      byStatus, trialsEnding, cancellingAtPeriodEnd, pendingChanges, suspendedForNonPayment,
    },
    aging,
    agingBuckets: AGING_BUCKETS.map(({ key, label }) => ({ key, label })),
    mostOverdue: overdueRows.slice(0, MOST_OVERDUE),
    monthly: [...monthly.values()],
    planMix,
    upcomingInvoices,
    emailFailures: {
      count: emailCount,
      rows: emailRows.map((inv) => ({
        _id: inv._id,
        invoiceNo: inv.invoiceNo,
        tenantKey: inv.tenantKey,
        companyName: invoiceCompany(inv),
        issueDate: inv.issueDate,
        emailError: inv.emailError,
      })),
    },
    vatByQuarter: [...vat.values()],
  };
};

module.exports = {
  financeDashboard, daysPastDue, agingBucket, AGING_BUCKETS, balanceAsOf, wasPayingBefore,
};
