/**
 * Subscription billing maths (platform/billing/billingMath.js): pure, no DB,
 * no clock.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  CYCLES, round2, cycleMonths, startOfUtcDay, addDays, addMonths, periodEndFor, periodLabel,
  nextPeriod, periodKeyFor, pricingSnapshot, computeInvoice, formatInvoiceNo, monthlyValue,
} = require('../src/platform/billing/billingMath');

const day = (iso) => new Date(`${iso}T00:00:00.000Z`);
const iso = (d) => d.toISOString().slice(0, 10);

const plan = {
  key: 'growth',
  name: 'Growth',
  currency: 'AED',
  prices: { monthly: 500, quarterly: 1350, yearly: null },
  perDriver: { price: 10, included: 20 },
};

const invoiceFor = (cycle, activeDrivers, extra = {}) => {
  const snap = pricingSnapshot(plan, cycle);
  return computeInvoice({ ...snap, activeDrivers, vatRate: 5, ...extra });
};

describe('cycles and rounding', () => {
  test('monthly 1, quarterly 3, yearly 12; anything else refused', () => {
    assert.deepEqual({ ...CYCLES }, { monthly: 1, quarterly: 3, yearly: 12 });
    assert.equal(cycleMonths('quarterly'), 3);
    assert.throws(() => cycleMonths('weekly'), /Unknown billing cycle/);
    assert.throws(() => cycleMonths('toString'), /Unknown billing cycle/);
  });

  test('round2 rounds half up, as written, without floating point noise', () => {
    assert.equal(round2(1.005), 1.01);
    assert.equal(round2(1.004), 1);
    assert.equal(round2((100.1 * 5) / 100), 5.01);
    assert.equal(round2(0.125), 0.13);
    assert.equal(round2(2.675), 2.68);
    assert.equal(round2(-1.005), -1.01);
    assert.equal(round2(-0.001), 0);
    assert.ok(Object.is(round2(-0.001), 0), 'never -0');
    assert.equal(round2(1234567.891), 1234567.89);
    assert.throws(() => round2(NaN), TypeError);
  });
});

describe('dates', () => {
  test('startOfUtcDay uses the UTC day, whatever the input offset', () => {
    assert.equal(startOfUtcDay('2027-01-31T23:30:00+04:00').toISOString(), '2027-01-31T00:00:00.000Z');
    assert.equal(startOfUtcDay('2027-01-31T21:00:00-04:00').toISOString(), '2027-02-01T00:00:00.000Z');
    assert.throws(() => startOfUtcDay('not a date'), TypeError);
  });

  test('addDays moves whole days', () => {
    assert.equal(iso(addDays(day('2026-12-31'), 1)), '2027-01-01');
    assert.equal(iso(addDays(day('2027-03-01'), -1)), '2027-02-28');
    assert.equal(iso(addDays(day('2026-12-04'), 14)), '2026-12-18');
  });

  test('month-end anchor: 31 Jan → 28 Feb → 31 Mar → 30 Apr', () => {
    let start = day('2027-01-31');
    const ends = [];
    for (let i = 0; i < 3; i++) {
      start = periodEndFor(start, 'monthly', 31);
      ends.push(iso(start));
    }
    assert.deepEqual(ends, ['2027-02-28', '2027-03-31', '2027-04-30']);
  });

  test('without the anchor a month-end start would drift; addMonths defaults to the date\'s own day', () => {
    assert.equal(iso(addMonths(day('2027-02-28'), 1)), '2027-03-28');
    assert.equal(iso(addMonths(day('2027-02-28'), 1, 31)), '2027-03-31');
  });

  test('leap years: 31 Jan 2028 → 29 Feb 2028; yearly from 29 Feb lands on 28 Feb, then back on 29', () => {
    assert.equal(iso(periodEndFor(day('2028-01-31'), 'monthly', 31)), '2028-02-29');
    let d = day('2028-02-29');
    const ends = [];
    for (let i = 0; i < 4; i++) {
      d = periodEndFor(d, 'yearly', 29);
      ends.push(iso(d));
    }
    assert.deepEqual(ends, ['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
  });

  test('quarterly keeps the anchor across short months and year ends', () => {
    let d = day('2026-11-30');
    const ends = [];
    for (let i = 0; i < 3; i++) {
      d = periodEndFor(d, 'quarterly', 30);
      ends.push(iso(d));
    }
    assert.deepEqual(ends, ['2027-02-28', '2027-05-30', '2027-08-30']);
  });

  test('addMonths crosses years both ways and checks its input', () => {
    assert.equal(iso(addMonths(day('2026-12-15'), 1)), '2027-01-15');
    assert.equal(iso(addMonths(day('2027-03-31'), -1)), '2027-02-28');
    assert.equal(iso(addMonths(day('2027-01-10'), -13)), '2025-12-10');
    assert.throws(() => addMonths(day('2027-01-10'), 1.5), RangeError);
    assert.throws(() => addMonths(day('2027-01-10'), 1, 32), RangeError);
  });

  test('periodLabel shows the last day included', () => {
    const start = day('2026-12-04');
    assert.equal(periodLabel(start, periodEndFor(start, 'monthly')), '04 Dec 2026 – 03 Jan 2027');
    assert.equal(periodLabel(day('2027-01-31'), day('2027-02-28')), '31 Jan 2027 – 27 Feb 2027');
    assert.equal(periodLabel(day('2027-01-01'), day('2028-01-01')), '01 Jan 2027 – 31 Dec 2027');
    assert.throws(() => periodLabel(day('2027-01-01'), day('2027-01-01')), RangeError);
  });

  test('periodKeyFor is "<subscriptionId>:YYYY-MM-DD" of the UTC start day', () => {
    assert.equal(periodKeyFor('65f0c0ffee', new Date('2027-01-31T22:00:00Z')), '65f0c0ffee:2027-01-31');
    assert.throws(() => periodKeyFor(null, day('2027-01-01')), TypeError);
  });
});

describe('nextPeriod: never backfill', () => {
  const sub = { currentPeriodEnd: day('2027-01-04'), billingCycle: 'monthly', anchorDay: 4 };

  test('renewal on time follows on from the current period', () => {
    const next = nextPeriod(sub, new Date('2027-01-04T00:15:00Z'));
    assert.deepEqual([iso(next.start), iso(next.end), next.anchorDay, next.skipped], ['2027-01-04', '2027-02-04', 4, false]);
  });

  test('a late run inside the next period still bills that period', () => {
    const next = nextPeriod(sub, day('2027-01-20'));
    assert.deepEqual([iso(next.start), iso(next.end), next.anchorDay, next.skipped], ['2027-01-04', '2027-02-04', 4, false]);
  });

  test('once a whole period has gone by, the new period starts today with a new anchor', () => {
    const onBoundary = nextPeriod(sub, day('2027-02-04'));
    assert.deepEqual([iso(onBoundary.start), iso(onBoundary.end), onBoundary.anchorDay, onBoundary.skipped],
      ['2027-02-04', '2027-03-04', 4, true]);

    const later = nextPeriod(sub, new Date('2027-03-20T13:45:00Z'));
    assert.deepEqual([iso(later.start), iso(later.end), later.anchorDay, later.skipped],
      ['2027-03-20', '2027-04-20', 20, true]);
  });

  test('the month-end anchor survives a normal renewal from a clamped date', () => {
    const fromFeb = { currentPeriodEnd: day('2027-02-28'), billingCycle: 'monthly', anchorDay: 31 };
    const next = nextPeriod(fromFeb, day('2027-02-28'));
    assert.deepEqual([iso(next.start), iso(next.end), next.anchorDay], ['2027-02-28', '2027-03-31', 31]);
  });

  test('quarterly: a skipped quarter restarts today', () => {
    const q = { currentPeriodEnd: day('2027-03-31'), billingCycle: 'quarterly', anchorDay: 31 };
    const next = nextPeriod(q, day('2027-07-02'));
    assert.deepEqual([iso(next.start), iso(next.end), next.anchorDay, next.skipped], ['2027-07-02', '2027-10-02', 2, true]);
  });
});

describe('pricingSnapshot', () => {
  test('copies the cycle price and driver pricing into a subscription-shaped snapshot', () => {
    assert.deepEqual(pricingSnapshot(plan, 'quarterly'), {
      planKey: 'growth',
      planName: 'Growth',
      billingCycle: 'quarterly',
      pricing: { currency: 'AED', basePrice: 1350, perDriverPrice: 10, includedDrivers: 20 },
    });
  });

  test('a cycle the plan doesn\'t offer is refused', () => {
    assert.throws(() => pricingSnapshot(plan, 'yearly'), /not offered yearly/);
    assert.throws(() => pricingSnapshot(plan, 'weekly'), /Unknown billing cycle/);
  });

  test('no perDriver block means no driver charge', () => {
    const snap = pricingSnapshot({ key: 'basic', name: 'Basic', prices: { monthly: 99 } }, 'monthly');
    assert.deepEqual(snap.pricing, { currency: 'AED', basePrice: 99, perDriverPrice: 0, includedDrivers: 0 });
  });
});

describe('computeInvoice', () => {
  test('drivers at or below the included number: base line only', () => {
    for (const drivers of [0, 3, 20]) {
      const inv = invoiceFor('monthly', drivers);
      assert.equal(inv.lines.length, 1, `${drivers} drivers`);
      assert.equal(inv.extraDrivers, 0);
      assert.equal(inv.subtotal, 500);
    }
  });

  test('above the included number: one line per extra driver × price × months', () => {
    const monthly = invoiceFor('monthly', 25);
    assert.equal(monthly.lines.length, 2);
    assert.deepEqual(
      { quantity: monthly.lines[1].quantity, unitPrice: monthly.lines[1].unitPrice, amount: monthly.lines[1].amount },
      { quantity: 5, unitPrice: 10, amount: 50 }
    );
    assert.match(monthly.lines[1].description, /^Additional active drivers \(25 active, 20 included\), 1 month$/);
    assert.equal(monthly.subtotal, 550);

    const quarterly = invoiceFor('quarterly', 25);
    assert.deepEqual([quarterly.lines[1].quantity, quarterly.lines[1].unitPrice, quarterly.lines[1].amount], [5, 30, 150]);
    assert.match(quarterly.lines[1].description, /3 months$/);
    assert.equal(quarterly.subtotal, 1500);
    assert.equal(quarterly.vatAmount, 75);
    assert.equal(quarterly.total, 1575);
  });

  test('a free per-driver price adds no line however many drivers', () => {
    const inv = computeInvoice({
      planName: 'Flat', billingCycle: 'monthly', pricing: { basePrice: 100, perDriverPrice: 0, includedDrivers: 0 },
      activeDrivers: 400, vatRate: 5,
    });
    assert.equal(inv.lines.length, 1);
    assert.equal(inv.total, 105);
  });

  test('driver line amounts are rounded to 2 decimals', () => {
    const inv = computeInvoice({
      planName: 'P', billingCycle: 'quarterly', pricing: { basePrice: 0, perDriverPrice: 15.05, includedDrivers: 0 },
      activeDrivers: 3, vatRate: 0,
    });
    assert.deepEqual([inv.lines[1].unitPrice, inv.lines[1].amount], [45.15, 135.45]);
    assert.equal(inv.subtotal, 135.45);
  });

  test('base line names the plan, cycle and period', () => {
    const inv = invoiceFor('monthly', 0, { periodStart: day('2026-12-04'), periodEnd: day('2027-01-04') });
    assert.equal(inv.lines[0].description, 'Growth plan, monthly, 04 Dec 2026 – 03 Jan 2027');
    assert.deepEqual([inv.lines[0].quantity, inv.lines[0].unitPrice, inv.lines[0].amount], [1, 500, 500]);
  });

  test('VAT is on the amount after discount; each step is rounded', () => {
    const inv = computeInvoice({
      planName: 'P', billingCycle: 'monthly', pricing: { basePrice: 299.99 },
      activeDrivers: 0, discountPercent: 12.5, vatRate: 5,
    });
    // 299.99 × 12.5% = 37.49875 → 37.50; 262.49 × 5% = 13.1245 → 13.12
    assert.deepEqual(
      [inv.subtotal, inv.discountAmount, inv.taxableAmount, inv.vatAmount, inv.total],
      [299.99, 37.5, 262.49, 13.12, 275.61]
    );
    // Rounding only at the end would have given 275.62.
  });

  test('half a fil rounds up, for the discount and for VAT', () => {
    const discounted = computeInvoice({
      planName: 'P', billingCycle: 'monthly', pricing: { basePrice: 100.05 },
      activeDrivers: 0, discountPercent: 10, vatRate: 5,
    });
    // 100.05 × 10% = 10.005 → 10.01; 90.04 × 5% = 4.502 → 4.50
    assert.deepEqual([discounted.discountAmount, discounted.taxableAmount, discounted.vatAmount, discounted.total],
      [10.01, 90.04, 4.5, 94.54]);

    const vatHalf = computeInvoice({
      planName: 'P', billingCycle: 'monthly', pricing: { basePrice: 100.1 }, activeDrivers: 0, vatRate: 5,
    });
    // 100.10 × 5% = 5.005 → 5.01
    assert.deepEqual([vatHalf.discountAmount, vatHalf.vatAmount, vatHalf.total], [0, 5.01, 105.11]);
  });

  test('discount and drivers together', () => {
    const inv = invoiceFor('monthly', 33, { discountPercent: 15 });
    // 500 + 13 × 10 = 630; −94.50 = 535.50; VAT 26.775 → 26.78; total 562.28
    assert.deepEqual([inv.subtotal, inv.discountAmount, inv.taxableAmount, inv.vatAmount, inv.total],
      [630, 94.5, 535.5, 26.78, 562.28]);
  });

  test('100% discount → nothing to pay; 0% VAT → no VAT', () => {
    assert.equal(invoiceFor('monthly', 0, { discountPercent: 100 }).total, 0);
    assert.equal(invoiceFor('monthly', 0, { vatRate: 0 }).total, 500);
  });

  test('bad input is refused', () => {
    assert.throws(() => invoiceFor('monthly', -1), /activeDrivers/);
    assert.throws(() => invoiceFor('monthly', 2.5), /activeDrivers/);
    assert.throws(() => invoiceFor('monthly', 0, { discountPercent: 101 }), /discountPercent/);
    assert.throws(() => invoiceFor('monthly', 0, { vatRate: -5 }), /vatRate/);
    assert.throws(() => computeInvoice({ billingCycle: 'monthly', pricing: { basePrice: -1 }, activeDrivers: 0, vatRate: 5 }),
      /basePrice/);
  });
});

describe('formatInvoiceNo and monthlyValue', () => {
  test('PREFIX-YYYY-00001, longer sequences are not cut', () => {
    assert.equal(formatInvoiceNo('LF', 2026, 1), 'LF-2026-00001');
    assert.equal(formatInvoiceNo('LF', 2027, 42), 'LF-2027-00042');
    assert.equal(formatInvoiceNo('INV2', 2027, 123456), 'INV2-2027-123456');
    assert.throws(() => formatInvoiceNo('lf', 2026, 1), RangeError);
    assert.throws(() => formatInvoiceNo('LF', 2026, 0), RangeError);
  });

  test('monthlyValue spreads the cycle price over its months, adds drivers, applies the discount', () => {
    const quarterly = { billingCycle: 'quarterly', pricing: pricingSnapshot(plan, 'quarterly').pricing };
    assert.equal(monthlyValue(quarterly), 450);
    assert.equal(monthlyValue(quarterly, 25), 500);
    assert.equal(monthlyValue({ ...quarterly, discountPercent: 10 }, 25), 450);
    assert.equal(monthlyValue({ billingCycle: 'yearly', pricing: { basePrice: 1000 } }), 83.33);
  });
});
