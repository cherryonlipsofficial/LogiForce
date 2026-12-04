/**
 * Billing engine additions: driver count only for per-driver pricing, plan
 * access on subscribe, issuing the current invoice by hand, the console
 * summary and the wider invoice filters. No MongoDB (test/helpers/billingFixture.js).
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const invoices = require('../src/platform/billing/billingInvoices.service');
const subs = require('../src/platform/billing/billingSubscriptions.service');
const { recordPayment } = require('../src/platform/billing/billingPayments.service');
const { renderInvoicePdf } = require('../src/platform/billing/billingInvoicePdf');
const tenantAdmin = require('../src/platform/services/tenantAdmin.service');
const { pdfText } = require('./helpers/pdfText');

const {
  platform, STAFF, at, day, iso, audits, addTenant, setSettings, addPlan, subOf, invoicesOf, setDrivers, companyDbOpens,
} = fx;

const NOW = at('2026-12-04T09:30:00Z');

const start = (overrides = {}) => subs.startSubscription({
  tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF, now: NOW, ...overrides,
});

const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code, `${err.code}: ${err.message}`);
  return true;
});

const counterSeq = () => platform.PlatformCounter.docs.reduce((n, c) => n + (c.seq || 0), 0);

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

const realCount = invoices.countActiveDrivers;
const realUpdateTenant = tenantAdmin.updateTenant;
beforeEach(() => {
  invoices.countActiveDrivers = realCount;
  tenantAdmin.updateTenant = realUpdateTenant;
  fx.resetPlatform();
  setSettings();
  addPlan();
  addTenant('acme', { drivers: 25 });
});

describe('active drivers', () => {
  test('counted through the module object, so it can be stubbed', async () => {
    const seen = [];
    invoices.countActiveDrivers = async (tenant) => { seen.push(tenant.key); return 42; };
    const { invoice } = await start();
    assert.deepEqual(seen, ['acme']);
    assert.equal(invoice.activeDrivers, 42);
    assert.deepEqual(invoice.lines.map((l) => l.amount), [500, 220]);
    assert.equal(companyDbOpens(), 0, 'the stub stood in for the company database');
  });

  test('a plan without a per-driver price never opens the company database', async () => {
    addPlan({ key: 'flat', name: 'Flat', perDriver: { price: 0, included: 0 } });
    const { invoice } = await start({ planKey: 'flat' });
    assert.equal(companyDbOpens(), 0);
    assert.equal(invoice.activeDrivers, null, 'not counted');
    assert.deepEqual([invoice.lines.length, invoice.total], [1, 525]);
    const text = pdfText(await renderInvoicePdf(invoice));
    assert.ok(text.includes('TAX INVOICE') && !text.includes('Active drivers'));
  });

  test('a company that isn\'t active is still refused without counting', async () => {
    addPlan({ key: 'flat', name: 'Flat', perDriver: { price: 0, included: 0 } });
    await start({ planKey: 'flat' });
    platform.SubscriptionInvoice.docs = [];
    platform.Tenant.docs[0].status = 'suspended';
    await rejectsWith(invoices.issueInvoice(subOf('acme'), { now: NOW }), 'TENANT_NOT_ACTIVE');
  });
});

describe('applyPlanAccess', () => {
  const stubUpdate = (result = { changed: ['enabledModules', 'limits.maxUsers'], roleSync: { ok: true } }) => {
    const calls = [];
    tenantAdmin.updateTenant = async (args) => { calls.push(args); return { tenant: {}, ...result }; };
    return calls;
  };

  test('gives the company the plan\'s modules and user limit through tenantAdmin.updateTenant', async () => {
    Object.assign(platform.SubscriptionPlan.docs[0], { modules: ['payroll', 'fleet'], limits: { maxUsers: 25 } });
    const calls = stubUpdate();
    const { subscription, invoice, access } = await start({ applyPlanAccess: true });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { enabledModules: ['payroll', 'fleet'], limits: { maxUsers: 25 } });
    assert.deepEqual([calls[0].key, calls[0].actor], ['acme', STAFF]);
    assert.deepEqual(access, { changed: ['enabledModules', 'limits.maxUsers'], roleSync: { ok: true } });
    assert.equal(subscription.status, 'active');
    assert.ok(invoice);
    assert.deepEqual(audits('subscription.start')[0].after.planAccessApplied, ['enabledModules', 'limits.maxUsers']);
  });

  test('off by default; must be a boolean; a refusal writes nothing', async () => {
    const calls = stubUpdate();
    assert.equal((await start()).access, null);
    assert.equal(calls.length, 0);

    fx.resetPlatform();
    setSettings();
    addPlan();
    addTenant('acme');
    await rejectsWith(start({ applyPlanAccess: 'yes' }), 'VALIDATION_ERROR');
    tenantAdmin.updateTenant = async () => {
      const err = new Error('Unknown module');
      err.code = 'VALIDATION_ERROR';
      throw err;
    };
    await rejectsWith(start({ applyPlanAccess: true }), 'VALIDATION_ERROR');
    assert.equal(platform.TenantSubscription.docs.length, 0);
    assert.equal(platform.SubscriptionInvoice.docs.length, 0);
  });

  test('the real updateTenant: a plan that matches the company changes nothing', async () => {
    const { access } = await start({ applyPlanAccess: true });
    assert.deepEqual(access, { changed: [], roleSync: null });
  });
});

describe('issueCurrentInvoice', () => {
  test('returns the period\'s live invoice without taking a number', async () => {
    const { invoice } = await start();
    const seq = counterSeq();
    const again = await subs.issueCurrentInvoice({ tenantKey: 'acme', actor: STAFF, now: NOW });
    assert.deepEqual([again.created, again.invoice.invoiceNo], [false, invoice.invoiceNo]);
    assert.equal(counterSeq(), seq);
    assert.equal(invoicesOf('acme').length, 1);
    assert.equal(again.subscription.lock, null);
  });

  test('re-bills a period whose invoice was voided by mistake, audited as staff', async () => {
    const { invoice } = await start();
    await invoices.voidInvoice({ invoiceId: invoice._id, reason: 'Wrong contact', actor: STAFF, now: NOW });
    const later = at('2026-12-05T10:00:00Z');
    const { invoice: fresh, created, subscription } = await subs.issueCurrentInvoice({ tenantKey: 'acme', actor: STAFF, now: later });
    assert.equal(created, true);
    assert.equal(fresh.invoiceNo, 'LF-2026-00002');
    assert.equal(fresh.period.label, invoice.period.label, 'same period');
    assert.equal(iso(fresh.issueDate), '2026-12-05');
    assert.equal(iso(subscription.nextBillingAt), '2027-01-04', 'next action stays the renewal');
    const issued = audits('invoice.issue').at(-1);
    assert.deepEqual([issued.actor.email, issued.tenantKey], [STAFF.email, 'acme']);
  });

  test('issues a first invoice that failed at start', async () => {
    platform.SubscriptionInvoice.failNext = { op: 'create', error: new Error('disk full') };
    const { invoice, invoiceError } = await start();
    assert.equal(invoice, null);
    assert.match(invoiceError, /disk full/);
    const { invoice: issued, created, subscription } = await subs.issueCurrentInvoice({ tenantKey: 'acme', actor: STAFF, now: NOW });
    assert.deepEqual([created, issued.reason, issued.total], [true, 'start', 577.5]);
    assert.equal(iso(subscription.nextBillingAt), '2027-01-04');
  });

  test('finishes a plan change interrupted after the new prices were saved', async () => {
    addPlan({ key: 'pro', name: 'Pro', prices: { monthly: 900, quarterly: null, yearly: 9000 }, perDriver: { price: 8, included: 50 } });
    const { invoice: old } = await start();
    Object.assign(subOf('acme'), {
      planKey: 'pro', planName: 'Pro', pricing: { currency: 'AED', basePrice: 900, perDriverPrice: 8, includedDrivers: 50 },
      rebillInvoiceId: old._id, nextBillingAt: NOW,
    });
    const { invoice, created, subscription } = await subs.issueCurrentInvoice({ tenantKey: 'acme', actor: STAFF, now: NOW });
    assert.equal(created, true);
    assert.deepEqual([invoice.reason, String(invoice.supersedes), invoice.total], ['plan_change', String(old._id), 945]);
    assert.equal(invoicesOf('acme')[0].status, 'void');
    assert.deepEqual([subscription.rebillInvoiceId, iso(subscription.nextBillingAt)], [null, '2027-01-04']);
  });

  test('refused while trialing, once cancelled, for a company that isn\'t active, or without a subscription', async () => {
    platform.SubscriptionPlan.docs[0].trialDays = 14;
    await start();
    await rejectsWith(subs.issueCurrentInvoice({ tenantKey: 'acme', actor: STAFF, now: NOW }), 'SUBSCRIPTION_TRIALING');

    await subs.cancelSubscription({ tenantKey: 'acme', when: 'now', actor: STAFF, now: NOW });
    await rejectsWith(subs.issueCurrentInvoice({ tenantKey: 'acme', actor: STAFF, now: NOW }), 'SUBSCRIPTION_NOT_LIVE');

    addTenant('beta', { drivers: 3 });
    const { invoice } = await start({ tenantKey: 'beta', trialDays: 0 });
    await invoices.voidInvoice({ invoiceId: invoice._id, reason: 'Waived', actor: STAFF, now: NOW });
    platform.Tenant.docs.find((t) => t.key === 'beta').status = 'suspended';
    await rejectsWith(subs.issueCurrentInvoice({ tenantKey: 'beta', actor: STAFF, now: NOW }), 'TENANT_NOT_ACTIVE');
    assert.equal(invoicesOf('beta').filter((i) => i.status !== 'void').length, 0);

    await rejectsWith(subs.issueCurrentInvoice({ tenantKey: 'nobody', actor: STAFF, now: NOW }), 'NOT_FOUND');
  });
});

describe('billingSummary', () => {
  test('counts, MRR, outstanding and overdue by currency, sign-ups waiting; no company database opened', async () => {
    addPlan({
      key: 'intl', name: 'Intl', currency: 'USD', prices: { monthly: 100, quarterly: null, yearly: null }, perDriver: { price: 0, included: 0 },
    });
    addTenant('beta');
    addTenant('gamma', { drivers: 10 });
    addTenant('delta');
    addTenant('eps');

    const { invoice: acmeInvoice } = await start(); // AED 577.50 open; 550 a month
    await start({ tenantKey: 'beta', trialDays: 30 }); // trialing: no MRR
    const { invoice: gammaInvoice } = await start({ tenantKey: 'gamma', billingCycle: 'quarterly', discountPercent: 10 });
    assert.equal(gammaInvoice.total, 1275.75);
    await recordPayment({
      invoiceId: gammaInvoice._id, amount: 275.75, method: 'bank_transfer', receivedAt: NOW, actor: STAFF, now: NOW,
    }); // AED 1000 still owed; 405 a month
    await start({ tenantKey: 'delta' });
    await subs.cancelSubscription({
      tenantKey: 'delta', when: 'now', voidCurrentInvoice: true, actor: STAFF, now: NOW,
    });
    await start({ tenantKey: 'eps', planKey: 'intl' }); // USD 105 open; 100 a month

    platform.SubscriptionInvoice.docs.find((i) => String(i._id) === String(acmeInvoice._id)).dueDate = day('2026-11-20');
    const signup = (status) => ({ _id: new mongoose.Types.ObjectId(), requestId: `web-${status}`, status });
    platform.SignupRequest.docs.push(signup('pending'), signup('approving'), signup('approved'), signup('rejected'));
    setDrivers('acme', 40); // the summary uses the count on the latest invoice

    const opens = companyDbOpens();
    const { summary } = await subs.billingSummary({ now: NOW });
    assert.equal(companyDbOpens(), opens);
    assert.deepEqual(summary.subscriptions, {
      trialing: 1, active: 3, past_due: 0, cancelled: 1, live: 4,
    });
    assert.deepEqual(summary.monthlyRecurring, { AED: { amount: 955, count: 2 }, USD: { amount: 100, count: 1 } });
    assert.deepEqual(summary.outstanding, { AED: { amount: 1577.5, count: 2 }, USD: { amount: 105, count: 1 } });
    assert.deepEqual(summary.overdue, { AED: { amount: 577.5, count: 1 } });
    assert.equal(summary.pendingSignups, 2);
  });

  test('nothing yet: zeros and empty maps', async () => {
    const { summary } = await subs.billingSummary({ now: NOW });
    assert.deepEqual(summary, {
      subscriptions: {
        trialing: 0, active: 0, past_due: 0, cancelled: 0, live: 0,
      },
      monthlyRecurring: {},
      outstanding: {},
      overdue: {},
      pendingSignups: 0,
    });
  });
});

describe('listInvoices filters', () => {
  beforeEach(async () => {
    addTenant('beta', { name: 'Beta Freight', drivers: 0 });
    await start(); // LF-2026-00001, acme, issued 4 Dec
    await start({ tenantKey: 'beta', now: at('2026-12-10T08:00:00Z') }); // LF-2026-00002, beta, issued 10 Dec
    await recordPayment({
      invoiceId: invoicesOf('beta')[0]._id, amount: 25, method: 'cash', receivedAt: NOW, actor: STAFF, now: at('2026-12-10T09:00:00Z'),
    });
  });
  const list = (args) => invoices.listInvoices({ now: at('2026-12-15T12:00:00Z'), ...args });
  const numbers = (res) => res.invoices.map((i) => i.invoiceNo);

  test('unpaid: open with nothing paid; overdue: open and past due', async () => {
    assert.deepEqual(numbers(await list({ status: 'unpaid' })), ['LF-2026-00001']);
    assert.deepEqual(numbers(await list({ status: 'overdue' })), ['LF-2026-00001'], 'due 11 Dec');
    assert.deepEqual(numbers(await list({ status: 'open' })), ['LF-2026-00002', 'LF-2026-00001']);
    assert.equal((await list({ status: 'paid', overdue: 'true' })).total, 0);
    await rejectsWith(list({ status: 'late' }), 'VALIDATION_ERROR');
  });

  test('search: invoice number, company key, bill-to name; literal text', async () => {
    assert.deepEqual(numbers(await list({ search: '00002' })), ['LF-2026-00002']);
    assert.deepEqual(numbers(await list({ search: 'beta freight' })), ['LF-2026-00002']);
    assert.deepEqual(numbers(await list({ search: 'ACME' })), ['LF-2026-00001']);
    assert.equal((await list({ search: '.*' })).total, 0);
  });

  test('from / to: issue date, whole days, both inclusive', async () => {
    assert.deepEqual(numbers(await list({ from: '2026-12-05' })), ['LF-2026-00002']);
    assert.deepEqual(numbers(await list({ to: '2026-12-04' })), ['LF-2026-00001']);
    assert.deepEqual(numbers(await list({ from: '2026-12-04', to: '2026-12-10' })), ['LF-2026-00002', 'LF-2026-00001']);
    await rejectsWith(list({ from: '2026-12-11', to: '2026-12-10' }), 'VALIDATION_ERROR');
    await rejectsWith(list({ to: 'next week' }), 'VALIDATION_ERROR');
  });
});
