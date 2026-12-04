/**
 * Payments, voids, invoice numbering and the overdue rules (past_due,
 * auto-suspend, billing-only reactivation). No MongoDB
 * (test/helpers/billingFixture.js).
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { recordPayment, reversePayment } = require('../src/platform/billing/billingPayments.service');
const { voidInvoice } = require('../src/platform/billing/billingInvoices.service');
const { nextInvoiceNumber } = require('../src/platform/billing/billingSettings.service');
const { runBillingCycle } = require('../src/platform/billing/billingJobs');
const subs = require('../src/platform/billing/billingSubscriptions.service');
const { setTenantStatus } = require('../src/platform/services/tenantAdmin.service');

const {
  platform, mail, STAFF, at, iso, audits, addTenant, setSettings, addPlan, subOf, invoicesOf, tenantStatus,
} = fx;

const NOW = at('2026-12-04T09:30:00Z');
const start = (overrides = {}) => subs.startSubscription({
  tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF, now: NOW, ...overrides,
});
const pay = (invoice, amount, extra = {}) => recordPayment({
  invoiceId: invoice._id, amount, method: 'bank_transfer', receivedAt: NOW, reference: 'TT-1', actor: STAFF, now: NOW, ...extra,
});
const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code, `${err.code}: ${err.message}`);
  return true;
});
const invoice = () => invoicesOf('acme')[0];

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

beforeEach(() => {
  fx.resetPlatform();
  setSettings();
  addPlan();
  addTenant('acme', { drivers: 25 }); // first invoice: 577.50, due 11 Dec 2026
});

describe('payments', () => {
  test('partial, then the rest: paid on the date the money arrived', async () => {
    const { invoice: inv } = await start();
    const first = await pay(inv, 300);
    assert.deepEqual([first.invoice.status, first.invoice.amountPaid], ['open', 300]);
    assert.deepEqual([first.payment.amount, first.payment.method, first.payment.reference, first.payment.recordedBy.email],
      [300, 'bank_transfer', 'TT-1', STAFF.email]);

    const second = await pay(inv, '277.50', { receivedAt: '2026-12-09', method: 'cheque', now: at('2026-12-09T12:00:00Z') });
    assert.deepEqual([second.invoice.status, second.invoice.amountPaid, iso(second.invoice.paidAt)], ['paid', 577.5, '2026-12-09']);
    assert.equal(second.invoice.payments.length, 2);
    assert.equal(audits('payment.record').length, 2);
  });

  test('no overpaying, no paying a paid or void invoice', async () => {
    const { invoice: inv } = await start();
    await assert.rejects(pay(inv, 600), (err) => err.code === 'OVERPAYMENT' && err.extra.balance === 577.5);
    await pay(inv, 577.5);
    await rejectsWith(pay(inv, 1), 'INVOICE_NOT_OPEN');
  });

  test('amount, method and date are checked', async () => {
    const { invoice: inv } = await start();
    for (const amount of [0, -5, 1.234, 'abc', null]) await rejectsWith(pay(inv, amount), 'VALIDATION_ERROR');
    await rejectsWith(pay(inv, 10, { method: 'bitcoin' }), 'VALIDATION_ERROR');
    await rejectsWith(pay(inv, 10, { receivedAt: undefined }), 'VALIDATION_ERROR');
    await rejectsWith(pay(inv, 10, { receivedAt: '2027-03-01' }), 'VALIDATION_ERROR');
    assert.equal(invoice().payments.length, 0);
  });

  test('reversal: kept on record, no longer counted, a paid invoice reopens', async () => {
    const { invoice: inv } = await start();
    await pay(inv, 300);
    const { payment } = await pay(inv, 277.5);
    const { invoice: after } = await reversePayment({ invoiceId: inv._id, paymentId: payment._id, reason: 'Cheque bounced', actor: STAFF, now: NOW });
    assert.deepEqual([after.status, after.amountPaid, after.paidAt, after.payments.length], ['open', 300, null, 2]);
    const reversed = after.payments.find((p) => String(p._id) === String(payment._id));
    assert.deepEqual([reversed.reverseReason, reversed.reversedBy.email], ['Cheque bounced', STAFF.email]);

    await rejectsWith(reversePayment({ invoiceId: inv._id, paymentId: payment._id, reason: 'again' }), 'PAYMENT_REVERSED');
    await rejectsWith(reversePayment({ invoiceId: inv._id, paymentId: inv._id, reason: 'x' }), 'NOT_FOUND');
    await rejectsWith(reversePayment({ invoiceId: inv._id, paymentId: payment._id }), 'VALIDATION_ERROR');
    assert.equal(audits('payment.reverse').length, 1);
  });
});

describe('void', () => {
  test('only with nothing paid: refused with a payment, allowed once it is reversed', async () => {
    const { invoice: inv } = await start();
    const { payment } = await pay(inv, 100);
    await rejectsWith(voidInvoice({ invoiceId: inv._id, reason: 'Wrong plan', actor: STAFF }), 'INVOICE_HAS_PAYMENT');
    await reversePayment({ invoiceId: inv._id, paymentId: payment._id, reason: 'Recorded on the wrong invoice' });
    await rejectsWith(voidInvoice({ invoiceId: inv._id }), 'VALIDATION_ERROR');

    const { invoice: voided } = await voidInvoice({ invoiceId: inv._id, reason: 'Wrong plan', actor: STAFF, now: NOW });
    assert.deepEqual([voided.status, voided.periodKey, voided.voidReason, voided.voidedBy.email], ['void', undefined, 'Wrong plan', STAFF.email]);
    assert.equal(voided.invoiceNo, inv.invoiceNo, 'number kept, never reused');
    await rejectsWith(voidInvoice({ invoiceId: inv._id, reason: 'again' }), 'INVOICE_NOT_OPEN');
    await rejectsWith(pay(inv, 10), 'INVOICE_NOT_OPEN');
  });

  test('a voided period is waived: the job doesn\'t re-issue it', async () => {
    const { invoice: inv } = await start();
    await voidInvoice({ invoiceId: inv._id, reason: 'Goodwill', now: NOW });
    await runBillingCycle(at('2026-12-20T00:15:00Z'));
    assert.equal(invoicesOf('acme').length, 1);
  });
});

describe('numbering', () => {
  test('sequential per prefix and year, across companies', async () => {
    addTenant('beta');
    addTenant('gamma');
    await start();
    await start({ tenantKey: 'beta' });
    platform.BillingSettings.docs[0].invoicePrefix = 'LFX';
    await start({ tenantKey: 'gamma' });
    assert.deepEqual(platform.SubscriptionInvoice.docs.map((i) => i.invoiceNo), ['LF-2026-00001', 'LF-2026-00002', 'LFX-2026-00001']);
    await runBillingCycle(at('2027-01-04T00:15:00Z'));
    assert.deepEqual(platform.SubscriptionInvoice.docs.slice(3).map((i) => i.invoiceNo).sort(),
      ['LFX-2027-00001', 'LFX-2027-00002', 'LFX-2027-00003']);
  });

  test('nextInvoiceNumber: one counter per prefix and year, each year starts at 1', async () => {
    assert.equal(await nextInvoiceNumber('LF', 2026), 'LF-2026-00001');
    assert.equal(await nextInvoiceNumber('LF', 2026), 'LF-2026-00002');
    assert.equal(await nextInvoiceNumber('LF', 2027), 'LF-2027-00001');
    assert.equal(await nextInvoiceNumber('LF', 2026), 'LF-2026-00003');
    assert.equal(await nextInvoiceNumber('ABC', 2026), 'ABC-2026-00001');
    const counters = Object.fromEntries(platform.PlatformCounter.docs.map((c) => [c._id, c.seq]));
    assert.deepEqual(counters, { 'invoice:LF:2026': 3, 'invoice:LF:2027': 1, 'invoice:ABC:2026': 1 });
  });

  test('nextInvoiceNumber: a bad prefix or year is refused before the counter moves', async () => {
    await assert.rejects(nextInvoiceNumber('lf', 2026), RangeError);
    await assert.rejects(nextInvoiceNumber('LF', 26), RangeError);
    await assert.rejects(nextInvoiceNumber('LF', '2026'), RangeError);
    assert.equal(platform.PlatformCounter.docs.length, 0);
  });

  test('a zero total (100% discount) is issued paid and never falls overdue', async () => {
    await start({ discountPercent: 100 });
    assert.deepEqual([invoice().total, invoice().status, iso(invoice().paidAt)], [0, 'paid', '2026-12-04']);
    await runBillingCycle(at('2026-12-30T00:15:00Z'));
    assert.equal(subOf('acme').status, 'active');
  });
});

describe('overdue', () => {
  test('past_due the day after the due date; back to active when paid', async () => {
    const { invoice: inv } = await start();
    await runBillingCycle(at('2026-12-11T00:15:00Z'));
    assert.equal(subOf('acme').status, 'active', 'paying on the due date is on time');
    const summary = await runBillingCycle(at('2026-12-12T00:15:00Z'));
    assert.equal(summary.dunning.checked, 1);
    assert.equal(subOf('acme').status, 'past_due');
    assert.deepEqual(audits('subscription.status').map((e) => e.after.status), ['past_due']);

    await pay(inv, 300, { now: at('2026-12-13T10:00:00Z'), receivedAt: '2026-12-13' });
    assert.equal(subOf('acme').status, 'past_due', 'still owed');
    await pay(inv, 277.5, { now: at('2026-12-13T10:00:00Z'), receivedAt: '2026-12-13' });
    assert.equal(subOf('acme').status, 'active');
  });

  test('auto-suspend is off by default: never suspends', async () => {
    await start();
    await runBillingCycle(at('2027-02-01T00:15:00Z'));
    assert.equal(tenantStatus('acme'), 'active');
    assert.equal(subOf('acme').suspendedForNonPayment, false);
    assert.equal(audits('tenant.suspend').length, 0);
  });

  test('auto-suspend on: suspended after the grace days, reactivated by payment', async () => {
    platform.BillingSettings.docs[0].autoSuspend = true;
    platform.BillingSettings.docs[0].notifyEmail = 'billing-team@logiforce.com';
    const { invoice: inv } = await start();

    await runBillingCycle(at('2026-12-25T00:15:00Z')); // 11 Dec + 14 days
    assert.equal(tenantStatus('acme'), 'active', 'not before the grace days are over');
    const summary = await runBillingCycle(at('2026-12-26T00:15:00Z'));
    assert.deepEqual(summary.dunning.suspended, ['acme']);
    assert.equal(tenantStatus('acme'), 'suspended');
    assert.equal(subOf('acme').suspendedForNonPayment, true);
    const [suspend] = audits('tenant.suspend');
    assert.equal(suspend.actor.email, 'system:billing');
    assert.match(suspend.after.reason, /LF-2026-00001/);
    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0].to, 'billing-team@logiforce.com');

    // Suspended: no renewal invoice while it lasts.
    await runBillingCycle(at('2027-01-04T00:15:00Z'));
    assert.equal(invoicesOf('acme').length, 1);

    await pay(inv, 577.5, { now: at('2027-01-06T10:00:00Z'), receivedAt: '2027-01-06' });
    assert.equal(tenantStatus('acme'), 'active');
    assert.equal(subOf('acme').suspendedForNonPayment, false);
    assert.equal(subOf('acme').status, 'active');
    assert.equal(audits('tenant.reactivate')[0].actor.email, 'system:billing');

    // Reactivated inside the new period: that period is billed, nothing older.
    await runBillingCycle(at('2027-01-06T11:15:00Z'));
    assert.deepEqual(invoicesOf('acme').map((i) => i.period.label), ['04 Dec 2026 – 03 Jan 2027', '04 Jan 2027 – 03 Feb 2027']);
  });

  test('billing never reactivates a company staff suspended', async () => {
    const { invoice: inv } = await start();
    await setTenantStatus({ key: 'acme', to: 'suspended', reason: 'Contract dispute', actor: STAFF });
    await pay(inv, 577.5);
    await runBillingCycle(at('2026-12-20T00:15:00Z'));
    assert.equal(tenantStatus('acme'), 'suspended');
    assert.equal(audits('tenant.reactivate').length, 0);
  });

  test('a staff status change takes the company out of billing\'s hands', async () => {
    platform.BillingSettings.docs[0].autoSuspend = true;
    const { invoice: inv } = await start();
    await runBillingCycle(at('2026-12-26T00:15:00Z'));
    assert.equal(subOf('acme').suspendedForNonPayment, true);

    await setTenantStatus({ key: 'acme', to: 'active', actor: STAFF });
    assert.equal(subOf('acme').suspendedForNonPayment, false, 'staff reactivation clears the mark');
    await setTenantStatus({ key: 'acme', to: 'suspended', actor: STAFF });

    await pay(inv, 577.5, { now: at('2026-12-27T10:00:00Z'), receivedAt: '2026-12-27' });
    assert.equal(tenantStatus('acme'), 'suspended', 'staff suspension stands');
  });

  test('billing reactivates only a suspended company: never an archived one, even with the mark set', async () => {
    platform.BillingSettings.docs[0].autoSuspend = true;
    const { invoice: inv } = await start();
    await runBillingCycle(at('2026-12-26T00:15:00Z'));
    platform.Tenant.docs.find((t) => t.key === 'acme').status = 'archived'; // e.g. changed by a script, mark left set
    await pay(inv, 577.5, { now: at('2026-12-27T10:00:00Z'), receivedAt: '2026-12-27' });
    assert.equal(tenantStatus('acme'), 'archived');
    assert.equal(subOf('acme').suspendedForNonPayment, false, 'mark cleared all the same');
  });

  test('a partial payment leaves a company past grace suspended', async () => {
    platform.BillingSettings.docs[0].autoSuspend = true;
    const { invoice: inv } = await start();
    await runBillingCycle(at('2026-12-26T00:15:00Z'));
    await pay(inv, 100, { now: at('2026-12-27T10:00:00Z'), receivedAt: '2026-12-27' });
    assert.equal(tenantStatus('acme'), 'suspended');
    assert.equal(subOf('acme').status, 'past_due');
  });
});
