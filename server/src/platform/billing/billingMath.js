/**
 * Subscription billing maths. Pure functions: no database, no clock (callers
 * pass `now`), no I/O. Everything else in billing builds on these.
 *
 * Dates are whole UTC days. A period is [start, end): `end` is the first day
 * of the next period, so a monthly period started 04 Dec 2026 is
 * [04 Dec 2026, 04 Jan 2027) and reads "04 Dec 2026 – 03 Jan 2027".
 *
 * Money is a decimal number in the currency's major unit (AED 1250.5), rounded
 * half up to 2 decimals at every step, so stored figures always add up the way
 * they are printed on the invoice.
 */

const CYCLES = Object.freeze({ monthly: 1, quarterly: 3, yearly: 12 });
const BILLING_CYCLES = Object.freeze(Object.keys(CYCLES));
const CYCLE_LABELS = Object.freeze({ monthly: 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly' });

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_NAMES = Object.freeze([
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]);

// ── Numbers ──

/**
 * Round half up (away from zero) to 2 decimals.
 *
 * Binary floating point stores 1.005 as 1.00499999999999989…, and
 * 100.1 × 5 / 100 comes out as 5.004999…; a plain Math.round(x * 100) / 100
 * rounds both down. Cutting the value in cents to 15 significant digits first
 * removes that noise (it lives in the 16th–17th digit), so the figure is
 * rounded as a person would round it on paper.
 */
const round2 = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError(`Not a finite amount: ${value}`);
  const cents = Math.round(Number((Math.abs(n) * 100).toPrecision(15)));
  return cents === 0 ? 0 : (Math.sign(n) * cents) / 100; // never -0
};

const assertAmount = (value, name) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a number of at least 0`);
  }
};

const assertPercent = (value, name) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new RangeError(`${name} must be a number from 0 to 100`);
  }
};

const assertWholeNumber = (value, name) => {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a whole number of at least 0`);
};

/** Months in a billing cycle. Throws on an unknown cycle. */
const cycleMonths = (cycle) => {
  if (!Object.prototype.hasOwnProperty.call(CYCLES, cycle)) {
    throw new RangeError(`Unknown billing cycle "${cycle}" (expected ${BILLING_CYCLES.join(', ')})`);
  }
  return CYCLES[cycle];
};

// ── Dates ──

const toDate = (value, name = 'date') => {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new TypeError(`${name} is not a valid date`);
  return d;
};

/** Midnight UTC of the day `date` falls on (in UTC). */
const startOfUtcDay = (date) => {
  const d = toDate(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/** `date` moved by `days` whole days (negative goes back). Keeps the time of day. */
const addDays = (date, days) => {
  if (!Number.isInteger(days)) throw new RangeError('days must be a whole number');
  return new Date(toDate(date).getTime() + days * DAY_MS);
};

const daysInUtcMonth = (year, monthIndex) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

/**
 * The UTC day `months` months after `date`, on `anchorDay` clamped to that
 * month's length. With anchor 31: 31 Jan → 28 Feb (29 in a leap year) → 31 Mar.
 * The anchor is what keeps 31 Jan → 28 Feb → 31 Mar from drifting to the 28th.
 *
 * @param {Date|string|number} date
 * @param {number} months      whole number, may be negative
 * @param {number} [anchorDay] 1–31; defaults to `date`'s own day of month
 * @returns {Date} midnight UTC
 */
const addMonths = (date, months, anchorDay) => {
  const d = toDate(date);
  if (!Number.isInteger(months)) throw new RangeError('months must be a whole number');
  const anchor = anchorDay ?? d.getUTCDate();
  if (!Number.isInteger(anchor) || anchor < 1 || anchor > 31) throw new RangeError('anchorDay must be 1–31');

  const target = d.getUTCMonth() + months;
  const year = d.getUTCFullYear() + Math.floor(target / 12);
  const month = ((target % 12) + 12) % 12;
  return new Date(Date.UTC(year, month, Math.min(anchor, daysInUtcMonth(year, month))));
};

/** End (exclusive) of the period that starts on `start`. */
const periodEndFor = (start, cycle, anchorDay) => addMonths(startOfUtcDay(start), cycleMonths(cycle), anchorDay);

/** "04 Dec 2026" (UTC). */
const formatDay = (date) => {
  const d = toDate(date);
  return `${String(d.getUTCDate()).padStart(2, '0')} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

/** "04 Dec 2026 – 03 Jan 2027" for [04 Dec 2026, 04 Jan 2027). */
const periodLabel = (start, end) => {
  const first = startOfUtcDay(start);
  const last = addDays(startOfUtcDay(end), -1);
  if (last < first) throw new RangeError('A period must end after it starts');
  return `${formatDay(first)} – ${formatDay(last)}`;
};

/**
 * The period after the current one, never backfilling: if a whole period
 * has already gone by (company suspended, job didn't run) the new period
 * starts today and today's day of month becomes the anchor.
 *
 * @param {{ currentPeriodEnd: Date, billingCycle: string, anchorDay: number }} subscription
 * @param {Date} now
 * @returns {{ start: Date, end: Date, anchorDay: number, skipped: boolean }}
 *          skipped: true when at least one whole period was not billed
 */
const nextPeriod = ({ currentPeriodEnd, billingCycle, anchorDay }, now) => {
  const today = startOfUtcDay(toDate(now, 'now'));
  const start = startOfUtcDay(toDate(currentPeriodEnd, 'currentPeriodEnd'));
  const end = periodEndFor(start, billingCycle, anchorDay);
  if (end > today) return { start, end, anchorDay, skipped: false };

  const freshAnchor = today.getUTCDate();
  return { start: today, end: periodEndFor(today, billingCycle, freshAnchor), anchorDay: freshAnchor, skipped: true };
};

/**
 * Key that makes one invoice per subscription period: "<subscriptionId>:YYYY-MM-DD".
 * Stored on the invoice under a partial unique index (unset when voided).
 */
const periodKeyFor = (subscriptionId, periodStart) => {
  if (!subscriptionId) throw new TypeError('subscriptionId is required');
  return `${String(subscriptionId)}:${startOfUtcDay(periodStart).toISOString().slice(0, 10)}`;
};

// ── Pricing ──

/**
 * What a subscription keeps of a plan: editing the plan later doesn't change
 * the price of existing subscribers.
 *
 * @param {{ key: string, name: string, currency?: string,
 *           prices: { monthly?: number|null, quarterly?: number|null, yearly?: number|null },
 *           perDriver?: { price?: number, included?: number } }} plan
 * @param {'monthly'|'quarterly'|'yearly'} cycle
 * @returns {{ planKey, planName, billingCycle, pricing: { currency, basePrice, perDriverPrice, includedDrivers } }}
 *          spreads straight into a TenantSubscription. Throws if the plan doesn't offer `cycle`.
 */
const pricingSnapshot = (plan, cycle) => {
  cycleMonths(cycle);
  const basePrice = plan?.prices?.[cycle];
  if (basePrice === null || basePrice === undefined) {
    throw new RangeError(`Plan "${plan?.key}" is not offered ${cycle}`);
  }
  assertAmount(basePrice, `prices.${cycle}`);
  const perDriverPrice = plan.perDriver?.price ?? 0;
  const includedDrivers = plan.perDriver?.included ?? 0;
  assertAmount(perDriverPrice, 'perDriver.price');
  assertWholeNumber(includedDrivers, 'perDriver.included');

  return {
    planKey: plan.key,
    planName: plan.name,
    billingCycle: cycle,
    pricing: {
      currency: plan.currency || 'AED',
      basePrice: round2(basePrice),
      perDriverPrice: round2(perDriverPrice),
      includedDrivers,
    },
  };
};

/**
 * Lines and totals of one invoice.
 *
 *   base line     = pricing.basePrice (the cycle's price)
 *   driver line   = max(0, activeDrivers − includedDrivers) × perDriverPrice × months
 *                   (only when there is something to charge)
 *   subtotal      = sum of lines
 *   discount      = subtotal × discountPercent / 100
 *   VAT           = (subtotal − discount) × vatRate / 100
 *   total         = subtotal − discount + VAT
 * Every figure is rounded to 2 decimals as it is produced.
 *
 * @param {object} input
 * @param {string} input.planName
 * @param {string} input.billingCycle
 * @param {{ basePrice: number, perDriverPrice?: number, includedDrivers?: number }} input.pricing
 * @param {number} input.activeDrivers     active drivers counted at issue
 * @param {number} [input.discountPercent] 0–100, default 0
 * @param {number} input.vatRate           percent, e.g. 5
 * @param {Date}   [input.periodStart]     with periodEnd, adds the period to the base line
 * @param {Date}   [input.periodEnd]
 */
const computeInvoice = ({
  planName, billingCycle, pricing, activeDrivers, discountPercent = 0, vatRate, periodStart, periodEnd,
}) => {
  const months = cycleMonths(billingCycle);
  if (!pricing) throw new TypeError('pricing is required');
  const { basePrice, perDriverPrice = 0, includedDrivers = 0 } = pricing;
  assertAmount(basePrice, 'pricing.basePrice');
  assertAmount(perDriverPrice, 'pricing.perDriverPrice');
  assertWholeNumber(includedDrivers, 'pricing.includedDrivers');
  assertWholeNumber(activeDrivers, 'activeDrivers');
  assertPercent(discountPercent, 'discountPercent');
  assertPercent(vatRate, 'vatRate');

  const period = periodStart && periodEnd ? `, ${periodLabel(periodStart, periodEnd)}` : '';
  const base = round2(basePrice);
  const lines = [{
    description: `${planName || 'Subscription'} plan, ${CYCLE_LABELS[billingCycle].toLowerCase()}${period}`,
    quantity: 1,
    unitPrice: base,
    amount: base,
  }];

  const extraDrivers = Math.max(0, activeDrivers - includedDrivers);
  if (extraDrivers > 0 && perDriverPrice > 0) {
    const unitPrice = round2(perDriverPrice * months);
    lines.push({
      description: `Additional active drivers (${activeDrivers} active, ${includedDrivers} included), `
        + `${months} month${months === 1 ? '' : 's'}`,
      quantity: extraDrivers,
      unitPrice,
      amount: round2(extraDrivers * unitPrice),
    });
  }

  const subtotal = round2(lines.reduce((sum, line) => sum + line.amount, 0));
  const discountAmount = round2(subtotal * discountPercent / 100);
  const taxableAmount = round2(subtotal - discountAmount);
  const vatAmount = round2(taxableAmount * vatRate / 100);
  const total = round2(taxableAmount + vatAmount);

  return {
    lines,
    activeDrivers,
    extraDrivers,
    subtotal,
    discountPercent,
    discountAmount,
    taxableAmount,
    vatRate,
    vatAmount,
    total,
  };
};

/** "12,345.60": 2 decimals, comma thousands; the same on every server whatever its locale. */
const formatAmount = (amount) => {
  const fixed = round2(amount).toFixed(2);
  const [whole, cents] = fixed.replace('-', '').split('.');
  return `${fixed.startsWith('-') ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${cents}`;
};

/** "LF-2026-00001". The sequence comes from an atomic counter per prefix and year. */
const formatInvoiceNo = (prefix, year, seq) => {
  if (typeof prefix !== 'string' || !/^[A-Z][A-Z0-9]{0,9}$/.test(prefix)) {
    throw new RangeError('Invoice prefix must be 1–10 capital letters or digits, starting with a letter');
  }
  if (!Number.isInteger(year) || year < 2000 || year > 9999) throw new RangeError('year must be a 4-digit year');
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError('seq must be a whole number of at least 1');
  return `${prefix}-${year}-${String(seq).padStart(5, '0')}`;
};

/**
 * What a subscription is worth per month, before VAT and after its discount:
 * the cycle price spread over its months plus the driver charge for
 * `activeDrivers` (default 0, i.e. the base price only). For MRR figures.
 *
 * @param {{ billingCycle: string, pricing: object, discountPercent?: number }} subscription
 * @param {number} [activeDrivers]
 */
const monthlyValue = ({ billingCycle, pricing, discountPercent = 0 }, activeDrivers = 0) => {
  const months = cycleMonths(billingCycle);
  const { basePrice, perDriverPrice = 0, includedDrivers = 0 } = pricing || {};
  assertAmount(basePrice, 'pricing.basePrice');
  assertWholeNumber(activeDrivers, 'activeDrivers');
  assertPercent(discountPercent, 'discountPercent');
  const gross = basePrice / months + Math.max(0, activeDrivers - includedDrivers) * perDriverPrice;
  return round2(gross * (100 - discountPercent) / 100);
};

module.exports = {
  CYCLES,
  BILLING_CYCLES,
  CYCLE_LABELS,
  round2,
  cycleMonths,
  startOfUtcDay,
  addDays,
  addMonths,
  periodEndFor,
  periodLabel,
  formatDay,
  formatAmount,
  nextPeriod,
  periodKeyFor,
  pricingSnapshot,
  computeInvoice,
  formatInvoiceNo,
  monthlyValue,
};
