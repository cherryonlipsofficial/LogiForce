/**
 * Monthly recurring revenue (MRR), the one place it is computed. Used by
 * billingSummary (GET /billing/summary) and the platform dashboard
 * (billingDashboard.service.js), so both always show the same figure.
 *
 * A subscription's MRR is billingMath.monthlyValue: per month, after its
 * discount, before VAT, with the active drivers counted on its latest
 * invoice that isn't void (0 when it has none). Only the platform database is
 * read; no company database is opened.
 */
const platformModels = require('../models');
const { round2, monthlyValue } = require('./billingMath');

/** Statuses that pay: a trial pays nothing yet and a cancelled subscription no longer does. */
const PAYING_STATUSES = Object.freeze(['active', 'past_due']);

/** Add `amount` to `map[currency]` = { amount, count }, rounding at every step. Returns `map`. */
const addAmount = (map, currency, amount) => {
  const row = map[currency] || { amount: 0, count: 0 };
  map[currency] = { amount: round2(row.amount + amount), count: row.count + 1 };
  return map;
};

/**
 * Each subscription's MRR.
 *
 * @param {object[]} subscriptions  lean subscriptions with _id, billingCycle, pricing, discountPercent
 *                                  (the caller chooses which ones pay)
 * @param {{ asOf?: Date }} [options]  count drivers from the latest invoice issued before `asOf`
 * @returns {Promise<Array<{ subscription: object, currency: string, value: number }>>}
 *          subscriptions without a price snapshot are left out
 */
const subscriptionMonthlyValues = async (subscriptions, { asOf = null } = {}) => {
  const priced = subscriptions.filter((sub) => sub.pricing);
  if (!priced.length) return [];
  const { SubscriptionInvoice } = platformModels.getPlatformModels();
  const filter = { subscriptionId: { $in: priced.map((sub) => sub._id) }, status: { $ne: 'void' } };
  if (asOf) filter.issueDate = { $lt: asOf };
  const latest = await SubscriptionInvoice.find(filter)
    .select('subscriptionId activeDrivers issueDate invoiceNo').sort({ issueDate: -1, invoiceNo: -1 }).lean();
  const driversOf = new Map();
  for (const inv of latest) {
    const id = String(inv.subscriptionId);
    if (!driversOf.has(id)) driversOf.set(id, inv.activeDrivers ?? 0);
  }
  return priced.map((sub) => ({
    subscription: sub,
    currency: sub.pricing.currency,
    value: monthlyValue(sub, driversOf.get(String(sub._id)) ?? 0),
  }));
};

/** MRR per currency: { AED: { amount, count } }. Currencies are never added together. */
const monthlyRecurringByCurrency = (values) => values.reduce((map, v) => addAmount(map, v.currency, v.value), {});

module.exports = {
  PAYING_STATUSES, addAmount, subscriptionMonthlyValues, monthlyRecurringByCurrency,
};
