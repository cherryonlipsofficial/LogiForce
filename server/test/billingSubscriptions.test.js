/**
 * Billing engine, staff side: settings, plans, starting / changing /
 * cancelling subscriptions. No MongoDB (test/helpers/billingFixture.js).
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');

const settingsService = require('../src/platform/billing/billingSettings.service');
const plans = require('../src/platform/billing/billingPlans.service');
const subs = require('../src/platform/billing/billingSubscriptions.service');
const { recordPayment } = require('../src/platform/billing/billingPayments.service');

const {
  platform, STAFF, at, iso, audits, addTenant, setSettings, addPlan, subOf, invoicesOf, companyDb, companyDbOpens,
} = fx;

const NOW = at('2026-12-04T09:30:00Z');

const start = (overrides = {}) => subs.startSubscription({
  tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF, now: NOW, ...overrides,
});

const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code, `${err.code}: ${err.message}`);
  return true;
});

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

beforeEach(() => {
  fx.resetPlatform();
  setSettings();
  addPlan();
  addPlan({ key: 'pro', name: 'Pro', prices: { monthly: 900, quarterly: null, yearly: 9000 }, perDriver: { price: 8, included: 50 } });
  addTenant('acme', { drivers: 25 });
});

describe('billing settings', () => {
  test('defaults apply until saved; invoices need the seller name and TRN', async () => {
    platform.BillingSettings.docs = [];
    const s = await settingsService.getBillingSettings();
    assert.deepEqual(
      [s.invoicePrefix, s.currency, s.vatRate, s.paymentTermsDays, s.graceDays, s.autoSuspend, s.emailInvoices],
      ['LF', 'AED', 5, 7, 14, false, true]
    );
    assert.throws(() => settingsService.assertCanIssue(s), (e) => e.code === 'BILLING_NOT_CONFIGURED');
  });

  test('update merges seller fields, validates, audits only what changed', async () => {
    platform.BillingSettings.docs = [];
    const { settings, changed } = await settingsService.updateBillingSettings({
      body: { seller: { name: 'LogiForce FZ-LLC', trn: '100123456700003' }, paymentTermsDays: 10 }, actor: STAFF,
    });
    assert.deepEqual(changed.sort(), ['paymentTermsDays', 'seller']);
    assert.equal(settings.seller.name, 'LogiForce FZ-LLC');
    assert.equal(settings.seller.email, '');
    assert.equal(settings.vatRate, 5);
    assert.doesNotThrow(() => settingsService.assertCanIssue(settings));

    const [entry] = audits('billingSettings.update');
    assert.equal(entry.targetType, 'BillingSettings');
    assert.deepEqual(Object.keys(entry.after).sort(), ['paymentTermsDays', 'seller']);

    const again = await settingsService.updateBillingSettings({ body: { paymentTermsDays: 10 }, actor: STAFF });
    assert.deepEqual(again.changed, []);
    assert.equal(audits('billingSettings.update').length, 1);
  });

  test('bad values and unknown fields are refused', async () => {
    await rejectsWith(settingsService.updateBillingSettings({ body: { invoicePrefix: 'l-f' } }), 'VALIDATION_ERROR');
    await rejectsWith(settingsService.updateBillingSettings({ body: { vatRate: 120 } }), 'VALIDATION_ERROR');
    await rejectsWith(settingsService.updateBillingSettings({ body: { notifyEmail: 'nope' } }), 'VALIDATION_ERROR');
    await rejectsWith(settingsService.updateBillingSettings({ body: { colour: 'red' } }), 'VALIDATION_ERROR');
    await rejectsWith(settingsService.updateBillingSettings({ body: { seller: { iban: 'x' } } }), 'VALIDATION_ERROR');
  });
});

describe('plans', () => {
  test('create casts and audits; duplicate key refused', async () => {
    const { plan } = await plans.createPlan({
      body: { key: 'Starter', name: 'Starter', prices: { monthly: 199 }, modules: ['Drivers'] }, actor: STAFF,
    });
    assert.equal(plan.key, 'starter');
    assert.deepEqual(plan.offeredCycles, ['monthly']);
    assert.equal(plan.isActive, true);
    assert.equal(audits('plan.create').length, 1);
    await rejectsWith(plans.createPlan({ body: { key: 'starter', name: 'Again', prices: { monthly: 1 } } }), 'PLAN_KEY_TAKEN');
  });

  test('create refuses a plan with no price, a bad price or an unknown module', async () => {
    await rejectsWith(plans.createPlan({ body: { key: 'none', name: 'None' } }), 'VALIDATION_ERROR');
    await rejectsWith(plans.createPlan({ body: { key: 'odd', name: 'Odd', prices: { monthly: 9.999 } } }), 'VALIDATION_ERROR');
    await rejectsWith(plans.createPlan({ body: { key: 'mod', name: 'M', prices: { monthly: 1 }, modules: ['Rockets'] } }), 'VALIDATION_ERROR');
  });

  test('update merges nested groups; the key can\'t change', async () => {
    const { plan, changed } = await plans.updatePlan({ key: 'growth', body: { prices: { yearly: null }, perDriver: { price: 12 } }, actor: STAFF });
    assert.deepEqual(changed.sort(), ['perDriver', 'prices']);
    assert.deepEqual(plan.prices, { monthly: 500, quarterly: 1350, yearly: null });
    assert.deepEqual(plan.perDriver, { price: 12, included: 20 });
    assert.deepEqual(audits('plan.update')[0].before.perDriver, { price: 10, included: 20 });
    await rejectsWith(plans.updatePlan({ key: 'growth', body: { key: 'other' } }), 'VALIDATION_ERROR');
    await rejectsWith(plans.updatePlan({ key: 'growth', body: { prices: { monthly: null, quarterly: null } } }), 'VALIDATION_ERROR');
    await rejectsWith(plans.updatePlan({ key: 'nope', body: {} }), 'NOT_FOUND');
  });

  test('deactivate; the website sees active public plans with offered cycles only', async () => {
    addPlan({ key: 'secret', name: 'Secret', isPublic: false });
    await plans.setPlanActive({ key: 'pro', active: false, actor: STAFF });
    assert.equal(audits('plan.deactivate').length, 1);
    const { plans: list } = await plans.listPublicPlans();
    assert.deepEqual(list.map((p) => p.key), ['growth']);
    assert.deepEqual(list[0].prices, { monthly: 500, quarterly: 1350, yearly: 5000 });
    for (const internal of ['_id', 'isActive', 'isPublic', 'sortOrder', 'limits', 'createdAt', 'updatedAt']) {
      assert.equal(internal in list[0], false, `${internal} is not shown to the website`);
    }
  });

  test('a plan can be retired (isActive false) through update, never deleted', async () => {
    const { plan, changed } = await plans.updatePlan({ key: 'pro', body: { isActive: false }, actor: STAFF });
    assert.deepEqual([plan.isActive, changed], [false, ['isActive']]);
    assert.equal(audits('plan.update').length, 1);
    assert.equal(platform.SubscriptionPlan.docs.length, 2, 'still stored');
    assert.equal(typeof plans.deletePlan, 'undefined');
  });

  test('listPlans counts the companies on each plan now; cancelled ones don\'t count', async () => {
    addTenant('beta');
    addTenant('gamma');
    await start();
    await start({ tenantKey: 'beta', trialDays: 14 });
    await start({ tenantKey: 'gamma', planKey: 'pro' });
    await subs.cancelSubscription({ tenantKey: 'gamma', when: 'now', actor: STAFF, now: NOW });
    const { plans: list } = await plans.listPlans();
    assert.deepEqual(Object.fromEntries(list.map((p) => [p.key, p.subscriberCount])), { growth: 2, pro: 0 });
    subOf('acme').status = 'past_due';
    const again = await plans.listPlans();
    assert.equal(again.plans.find((p) => p.key === 'growth').subscriberCount, 2, 'past due still counts');
  });

  test('findSubscribablePlan: active and offering the cycle', async () => {
    assert.equal((await plans.findSubscribablePlan('Growth', 'yearly')).key, 'growth');
    await rejectsWith(plans.findSubscribablePlan('pro', 'quarterly'), 'PLAN_CYCLE_NOT_OFFERED');
    await rejectsWith(plans.findSubscribablePlan('pro', 'weekly'), 'VALIDATION_ERROR');
    await rejectsWith(plans.findSubscribablePlan('nope', 'monthly'), 'NOT_FOUND');
    await plans.updatePlan({ key: 'pro', body: { isActive: false }, actor: STAFF });
    await rejectsWith(plans.findSubscribablePlan('pro', 'monthly'), 'PLAN_INACTIVE');
    assert.equal(subs.usablePlan, plans.findSubscribablePlan, 'one rule for staff, sign-ups and plan changes');
  });
});

describe('startSubscription', () => {
  test('without a trial: active today, first invoice issued with drivers counted now', async () => {
    const { subscription: s, invoice, invoiceError } = await start();
    assert.equal(invoiceError, null);
    assert.equal(s.status, 'active');
    assert.deepEqual([iso(s.currentPeriodStart), iso(s.currentPeriodEnd), s.anchorDay], ['2026-12-04', '2027-01-04', 4]);
    assert.equal(iso(s.nextBillingAt), '2027-01-04', 'next action is the renewal');
    assert.deepEqual(s.pricing, { currency: 'AED', basePrice: 500, perDriverPrice: 10, includedDrivers: 20 });
    assert.equal(s.billingContact.email, 'accounts@acme.ae');
    assert.equal(s.lock, null, 'lock released');

    assert.equal(invoice.invoiceNo, 'LF-2026-00001');
    assert.equal(invoice.reason, 'start');
    assert.equal(invoice.period.label, '04 Dec 2026 – 03 Jan 2027');
    assert.equal(invoice.activeDrivers, 25);
    assert.deepEqual(invoice.lines.map((l) => l.amount), [500, 50]);
    assert.deepEqual([invoice.subtotal, invoice.vatAmount, invoice.total, invoice.status], [550, 27.5, 577.5, 'open']);
    assert.deepEqual([iso(invoice.issueDate), iso(invoice.dueDate)], ['2026-12-04', '2026-12-11']);
    assert.equal(invoice.seller.trn, '100123456700003');
    assert.deepEqual([invoice.billTo.companyName, invoice.billTo.email], ['Acme LLC', 'accounts@acme.ae']);
    assert.ok(audits('subscription.start').length === 1 && audits('invoice.issue').length === 1);
  });

  test('with a trial: trialing, no invoice, company database never opened', async () => {
    platform.SubscriptionPlan.docs[0].trialDays = 14;
    const { subscription: s, invoice } = await start();
    assert.equal(s.status, 'trialing');
    assert.deepEqual([iso(s.currentPeriodStart), iso(s.currentPeriodEnd), iso(s.trialEndsAt), s.anchorDay],
      ['2026-12-04', '2026-12-18', '2026-12-18', 18]);
    assert.equal(iso(s.nextBillingAt), '2026-12-18');
    assert.equal(invoice, null);
    assert.equal(platform.SubscriptionInvoice.docs.length, 0);
    assert.equal(companyDbOpens(), 0);
  });

  test('trialDays 0 overrides the plan\'s trial; a trial needs no seller details', async () => {
    platform.SubscriptionPlan.docs[0].trialDays = 14;
    assert.equal((await start({ trialDays: 0 })).subscription.status, 'active');

    fx.resetPlatform();
    addPlan();
    addTenant('acme');
    assert.equal((await start({ trialDays: 30 })).subscription.status, 'trialing');
  });

  test('refusals: company not active, plan inactive or cycle not offered, already subscribed, seller not set', async () => {
    addTenant('sleepy', { status: 'suspended' });
    await rejectsWith(start({ tenantKey: 'sleepy' }), 'TENANT_NOT_ACTIVE');
    await rejectsWith(start({ tenantKey: 'ghost' }), 'NOT_FOUND');
    await rejectsWith(start({ planKey: 'pro', billingCycle: 'quarterly' }), 'PLAN_CYCLE_NOT_OFFERED');
    await rejectsWith(start({ billingCycle: 'weekly' }), 'VALIDATION_ERROR');
    platform.SubscriptionPlan.docs[1].isActive = false;
    await rejectsWith(start({ planKey: 'pro' }), 'PLAN_INACTIVE');
    await rejectsWith(start({ discountPercent: 120 }), 'VALIDATION_ERROR');
    await rejectsWith(start({ billingContact: { email: 'nope' } }), 'VALIDATION_ERROR');
    assert.equal(platform.TenantSubscription.docs.length, 0);

    await start();
    await rejectsWith(start(), 'SUBSCRIPTION_EXISTS');

    fx.resetPlatform();
    addPlan();
    addTenant('acme');
    await rejectsWith(start(), 'BILLING_NOT_CONFIGURED');
    assert.equal(platform.TenantSubscription.docs.length, 0, 'nothing written');
  });

  test('if the first invoice fails, the subscription stays due for the job', async () => {
    companyDb('acme').Driver.countDocuments = async () => { throw new Error('company DB unreachable'); };
    const { subscription: s, invoice, invoiceError } = await start();
    assert.equal(invoice, null);
    assert.match(invoiceError, /unreachable/);
    assert.equal(s.status, 'active');
    assert.ok(s.nextBillingAt <= NOW, 'job picks it up');
    assert.equal(s.lock, null);
  });

  test('a cancelled subscription is started again in the same document', async () => {
    const first = (await start()).subscription;
    await subs.cancelSubscription({ tenantKey: 'acme', when: 'now', actor: STAFF, now: NOW });
    const later = at('2027-02-10T08:00:00Z');
    const { subscription: again, invoice } = await start({ planKey: 'pro', now: later });
    assert.equal(String(again._id), String(first._id));
    assert.deepEqual([again.status, again.planKey, iso(again.currentPeriodStart), again.cancelledAt], ['active', 'pro', '2027-02-10', null]);
    assert.equal(invoice.invoiceNo, 'LF-2027-00001', 'numbering restarts each year');
    assert.equal(audits('subscription.start')[1].after.restarted, true);
  });
});

describe('updateSubscription', () => {
  test('discount applies from the next invoice; contact merged; nothing changed → no audit', async () => {
    await start();
    const { subscription: s, changed } = await subs.updateSubscription({
      tenantKey: 'acme', body: { discountPercent: 10, billingContact: { trn: '100999888700003' } }, actor: STAFF,
    });
    assert.deepEqual(changed.sort(), ['billingContact', 'discountPercent']);
    assert.deepEqual([s.discountPercent, s.billingContact.trn, s.billingContact.email], [10, '100999888700003', 'accounts@acme.ae']);
    assert.equal(invoicesOf('acme')[0].discountAmount, 0, 'issued invoice untouched');
    assert.deepEqual((await subs.updateSubscription({ tenantKey: 'acme', body: { discountPercent: 10 } })).changed, []);
    assert.equal(audits('subscription.update').length, 1);
    await rejectsWith(subs.updateSubscription({ tenantKey: 'acme', body: { status: 'active' } }), 'VALIDATION_ERROR');
  });
});

describe('changePlan', () => {
  test('at renewal: stored as pendingChange, nothing billed now', async () => {
    await start();
    const { subscription: s } = await subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'yearly', when: 'renewal', actor: STAFF, now: NOW,
    });
    assert.deepEqual({ ...s.pendingChange, requestedAt: undefined }, { planKey: 'pro', billingCycle: 'yearly', requestedAt: undefined });
    assert.equal(s.planKey, 'growth');
    assert.equal(invoicesOf('acme').length, 1);
    assert.equal(audits('subscription.schedulePlanChange').length, 1);

    const cleared = await subs.clearPendingChange({ tenantKey: 'acme', actor: STAFF });
    assert.equal(cleared.subscription.pendingChange, null);
  });

  test('now while trialing: new prices, no invoice', async () => {
    await start({ trialDays: 14 });
    const { subscription: s, invoice } = await subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'now', actor: STAFF, now: NOW,
    });
    assert.deepEqual([s.status, s.planKey, s.pricing.basePrice, invoice], ['trialing', 'pro', 900, null]);
    assert.equal(platform.SubscriptionInvoice.docs.length, 0);
  });

  test('now: the unpaid invoice is voided and the same period re-billed at the new price', async () => {
    const { invoice: old } = await start();
    const later = at('2026-12-06T10:00:00Z');
    const { subscription: s, invoice } = await subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'now', actor: STAFF, now: later,
    });
    const voided = platform.SubscriptionInvoice.docs.find((i) => i.invoiceNo === old.invoiceNo);
    assert.equal(voided.status, 'void');
    assert.equal(voided.periodKey, undefined, 'period freed');
    assert.match(voided.voidReason, /plan change/);

    assert.equal(invoice.invoiceNo, 'LF-2026-00002');
    assert.equal(invoice.reason, 'plan_change');
    assert.equal(String(invoice.supersedes), String(old._id));
    assert.equal(invoice.period.label, old.period.label, 'same period');
    assert.deepEqual(invoice.lines.map((l) => l.amount), [900], '25 drivers are within Pro\'s 50');
    assert.equal(iso(invoice.issueDate), '2026-12-06');

    assert.deepEqual([s.planKey, s.pricing.basePrice, s.rebillInvoiceId, iso(s.nextBillingAt), s.lock], ['pro', 900, null, '2027-01-04', null]);
    assert.equal(audits('subscription.changePlan').length, 1);
  });

  test('now with a new cycle: the period end follows the new cycle', async () => {
    await start();
    const { subscription: s, invoice } = await subs.changePlan({
      tenantKey: 'acme', planKey: 'growth', billingCycle: 'yearly', when: 'now', actor: STAFF, now: NOW,
    });
    assert.deepEqual([s.billingCycle, iso(s.currentPeriodEnd), iso(s.nextBillingAt)], ['yearly', '2027-12-04', '2027-12-04']);
    assert.equal(invoice.period.label, '04 Dec 2026 – 03 Dec 2027');
    assert.deepEqual(invoice.lines.map((l) => l.amount), [5000, 600], '5 extra drivers × 10 × 12 months');
  });

  test('now is refused once something is paid, or when the new cycle would already be over', async () => {
    const { invoice } = await start();
    await recordPayment({ invoiceId: invoice._id, amount: 100, method: 'cash', receivedAt: NOW, actor: STAFF, now: NOW });
    await rejectsWith(subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'now', now: NOW,
    }), 'INVOICE_HAS_PAYMENT');
    assert.equal(subOf('acme').planKey, 'growth');
    assert.equal(subOf('acme').lock, null, 'lock released after the refusal');

    fx.resetPlatform();
    setSettings();
    addPlan();
    addTenant('acme');
    await start({ billingCycle: 'yearly' });
    await rejectsWith(subs.changePlan({
      tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', when: 'now', now: at('2027-01-20T00:00:00Z'),
    }), 'CHANGE_AT_RENEWAL');
  });

  test('a locked subscription answers SUBSCRIPTION_BUSY; an expired lock is taken over', async () => {
    await start();
    subOf('acme').lock = { token: 'other-server', until: at('2026-12-04T09:33:00Z') };
    await rejectsWith(subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'now', now: NOW,
    }), 'SUBSCRIPTION_BUSY');
    const { subscription: s } = await subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'now', now: at('2026-12-04T09:40:00Z'),
    });
    assert.equal(s.planKey, 'pro');
  });
});

describe('cancel', () => {
  test('at period end, and undo', async () => {
    await start();
    const { subscription: s } = await subs.cancelSubscription({
      tenantKey: 'acme', when: 'period_end', reason: 'Moving to another tool', actor: STAFF, now: NOW,
    });
    assert.deepEqual([s.status, s.cancelAtPeriodEnd, s.cancelReason], ['active', true, 'Moving to another tool']);
    const undone = await subs.undoCancel({ tenantKey: 'acme', actor: STAFF });
    assert.deepEqual([undone.subscription.cancelAtPeriodEnd, undone.changed], [false, true]);
    assert.deepEqual(audits().map((e) => e.action).filter((a) => a.startsWith('subscription.')),
      ['subscription.start', 'subscription.scheduleCancel', 'subscription.undoCancel']);
  });

  test('now, voiding the current invoice; a cancelled subscription can\'t be changed', async () => {
    const { invoice } = await start();
    const { subscription: s, voidedInvoice } = await subs.cancelSubscription({
      tenantKey: 'acme', when: 'now', voidCurrentInvoice: true, reason: 'Closed', actor: STAFF, now: NOW,
    });
    assert.deepEqual([s.status, s.nextBillingAt, s.lock], ['cancelled', null, null]);
    assert.equal(voidedInvoice.invoiceNo, invoice.invoiceNo);
    assert.equal(invoicesOf('acme')[0].status, 'void');
    assert.equal(fx.tenantStatus('acme'), 'active', 'the company is not suspended');
    await rejectsWith(subs.changePlan({ tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'renewal' }), 'SUBSCRIPTION_NOT_LIVE');
    await rejectsWith(subs.cancelSubscription({ tenantKey: 'acme', when: 'now' }), 'SUBSCRIPTION_NOT_LIVE');
  });

  test('now without voiding leaves the invoice owed; voiding is refused once something is paid', async () => {
    const { invoice } = await start();
    await recordPayment({ invoiceId: invoice._id, amount: 50, method: 'card', receivedAt: NOW, now: NOW });
    await rejectsWith(subs.cancelSubscription({ tenantKey: 'acme', when: 'now', voidCurrentInvoice: true, now: NOW }), 'INVOICE_HAS_PAYMENT');
    assert.equal(subOf('acme').status, 'active');
    const { subscription: s } = await subs.cancelSubscription({ tenantKey: 'acme', when: 'now', now: NOW });
    assert.equal(s.status, 'cancelled');
    assert.equal(invoicesOf('acme')[0].status, 'open');
  });
});

