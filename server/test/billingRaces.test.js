/**
 * Staff actions racing the billing job, and the review fixes around them
 * (docs/SUBSCRIPTION_BILLING.md §3.6, §4.3, §4.4). No MongoDB
 * (test/helpers/billingFixture.js).
 *
 *   - scheduling / clearing a plan change and scheduling / undoing a
 *     cancellation take the subscription's lock (409 SUBSCRIPTION_BUSY while
 *     the job holds it), so a renewal never applies a cleared change or
 *     wipes a new one;
 *   - the job ends a subscription at period end only if cancelAtPeriodEnd is
 *     still set when it writes;
 *   - a plan change "now" is refused once the period is over;
 *   - cancel "now" voids the invoice first: a failed void changes nothing;
 *   - re-sending an invoice email is audited;
 *   - a failure clearing the billing mark never breaks a staff status change.
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');

const subs = require('../src/platform/billing/billingSubscriptions.service');
const invoiceService = require('../src/platform/billing/billingInvoices.service');
const { runBillingCycle } = require('../src/platform/billing/billingJob');
const tenantAdmin = require('../src/platform/services/tenantAdmin.service');

const {
  platform, STAFF, at, audits, addTenant, setSettings, addPlan, subOf, invoicesOf, tenantStatus,
} = fx;

const NOW = at('2026-12-04T09:30:00Z');

const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code, `${err.code}: ${err.message}`);
  return true;
});

const start = () => subs.startSubscription({
  tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF, now: NOW,
});

/** Hold the subscription's lock as another server's job would. */
const holdLock = (key) => {
  subOf(key).lock = { token: 'other-server', until: new Date(NOW.getTime() + 60 * 60 * 1000) };
};

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

beforeEach(() => {
  fx.resetPlatform();
  setSettings();
  addPlan();
  addPlan({ key: 'pro', name: 'Pro', prices: { monthly: 900, quarterly: null, yearly: 9000 }, perDriver: { price: 0, included: 0 } });
  addTenant('acme', { drivers: 25 });
});

describe('staff changes wait for the job', () => {
  test('schedule / clear a plan change and schedule / undo a cancel are refused while the job holds the lock', async () => {
    await start();
    holdLock('acme');
    const before = JSON.stringify(subOf('acme'));
    const auditCount = audits().length;

    await rejectsWith(subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'renewal', actor: STAFF, now: NOW,
    }), 'SUBSCRIPTION_BUSY');
    await rejectsWith(subs.cancelSubscription({ tenantKey: 'acme', when: 'period_end', actor: STAFF, now: NOW }), 'SUBSCRIPTION_BUSY');

    subOf('acme').pendingChange = { planKey: 'pro', billingCycle: 'monthly', requestedAt: NOW };
    subOf('acme').cancelAtPeriodEnd = true;
    const flagged = JSON.stringify(subOf('acme'));
    await rejectsWith(subs.clearPendingChange({ tenantKey: 'acme', actor: STAFF, now: NOW }), 'SUBSCRIPTION_BUSY');
    await rejectsWith(subs.undoCancel({ tenantKey: 'acme', actor: STAFF, now: NOW }), 'SUBSCRIPTION_BUSY');

    assert.notEqual(before, flagged);
    assert.equal(JSON.stringify(subOf('acme')), flagged, 'nothing written');
    assert.equal(audits().length, auditCount, 'nothing audited');
  });

  test('with the lock free they work, audit, and release it', async () => {
    await start();
    const r1 = await subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'renewal', actor: STAFF, now: NOW,
    });
    assert.equal(r1.subscription.pendingChange.planKey, 'pro');
    const r2 = await subs.clearPendingChange({ tenantKey: 'acme', actor: STAFF, now: NOW });
    assert.equal(r2.changed, true);
    assert.equal(r2.subscription.pendingChange, null);
    const r3 = await subs.cancelSubscription({ tenantKey: 'acme', when: 'period_end', actor: STAFF, now: NOW });
    assert.equal(r3.subscription.cancelAtPeriodEnd, true);
    const r4 = await subs.undoCancel({ tenantKey: 'acme', actor: STAFF, now: NOW });
    assert.equal(r4.changed, true);
    assert.equal(r4.subscription.cancelAtPeriodEnd, false);

    assert.equal(subOf('acme').lock, null);
    assert.deepEqual(
      audits().filter((e) => e.action.startsWith('subscription.') && e.action !== 'subscription.start').map((e) => e.action),
      ['subscription.schedulePlanChange', 'subscription.clearPendingChange', 'subscription.scheduleCancel', 'subscription.undoCancel']
    );
    assert.ok(audits('subscription.undoCancel')[0].actor.email === STAFF.email);
  });

  test('the job does not end a subscription whose cancellation was undone after it read it', async () => {
    await start();
    await subs.cancelSubscription({ tenantKey: 'acme', when: 'period_end', actor: STAFF, now: NOW });

    // Simulate an undo that lands between the job taking the lock and writing.
    const model = platform.TenantSubscription;
    const original = model.findOneAndUpdate;
    let undone = false;
    model.findOneAndUpdate = (filter, update, options) => {
      if (!undone && update?.$set?.status === 'cancelled') {
        undone = true;
        subOf('acme').cancelAtPeriodEnd = false;
      }
      return original(filter, update, options);
    };
    try {
      await runBillingCycle({ now: at('2027-01-04T01:00:00Z') });
    } finally {
      model.findOneAndUpdate = original;
    }

    assert.equal(undone, true);
    assert.notEqual(subOf('acme').status, 'cancelled');
    assert.equal(audits('subscription.ended').length, 0);
    // The next run renews it as usual.
    const summary = await runBillingCycle({ now: at('2027-01-04T02:00:00Z') });
    assert.deepEqual(summary.renewed, ['acme']);
    assert.equal(invoicesOf('acme').length, 2);
  });
});

describe('plan change now and cancel now', () => {
  test('a plan change "now" is refused once the current period is over', async () => {
    await start();
    const sub = subOf('acme');
    const invoices = invoicesOf('acme').length;
    await rejectsWith(subs.changePlan({
      tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'now', actor: STAFF, now: at('2027-01-04T09:00:00Z'),
    }), 'CHANGE_AT_RENEWAL');
    assert.equal(subOf('acme').planKey, sub.planKey);
    assert.equal(invoicesOf('acme').length, invoices);
    assert.equal(subOf('acme').lock, null);
  });

  test('cancel "now" with a void that fails leaves the subscription live and unaudited', async () => {
    await start();
    const [invoice] = invoicesOf('acme');
    platform.SubscriptionInvoice.failNext = { op: 'findOneAndUpdate', error: new Error('write failed') };
    await assert.rejects(subs.cancelSubscription({
      tenantKey: 'acme', when: 'now', voidCurrentInvoice: true, actor: STAFF, now: NOW,
    }), /write failed/);
    assert.equal(subOf('acme').status, 'active');
    assert.equal(invoicesOf('acme')[0].status, invoice.status);
    assert.equal(audits('subscription.cancel').length, 0);
    assert.equal(subOf('acme').lock, null);

    // Retried, it does both.
    const { subscription, voidedInvoice } = await subs.cancelSubscription({
      tenantKey: 'acme', when: 'now', voidCurrentInvoice: true, actor: STAFF, now: NOW,
    });
    assert.equal(subscription.status, 'cancelled');
    assert.equal(voidedInvoice.status, 'void');
    assert.equal(audits('subscription.cancel').length, 1);
  });
});

describe('audit and status changes', () => {
  test('re-sending an invoice email is audited with the staff member and the outcome', async () => {
    await start();
    const [invoice] = invoicesOf('acme');
    const ok = await invoiceService.emailInvoice({ invoiceId: invoice._id, actor: STAFF, now: NOW });
    assert.equal(ok.emailed, true);
    fx.mail.failNext = new Error('Mailbox full');
    const failed = await invoiceService.emailInvoice({ invoiceId: invoice._id, actor: STAFF, now: NOW });
    assert.equal(failed.emailed, false);

    const entries = audits('invoice.email');
    assert.equal(entries.length, 2);
    assert.equal(entries[0].actor.email, STAFF.email);
    assert.equal(entries[0].targetKey, invoice.invoiceNo);
    assert.equal(entries[0].tenantKey, 'acme');
    assert.deepEqual(entries[0].after, { to: 'accounts@acme.ae', emailed: true });
    assert.equal(entries[1].after.emailed, false);
    assert.match(entries[1].after.error, /Mailbox full/);
  });

  test('a failure clearing the billing mark never breaks a staff status change or its audit entry', async () => {
    await start();
    subOf('acme').suspendedForNonPayment = true;
    platform.TenantSubscription.failNext = { op: 'updateOne', error: new Error('platform DB hiccup') };
    const result = await tenantAdmin.setTenantStatus({ key: 'acme', to: 'suspended', actor: STAFF });
    assert.ok(result);
    assert.equal(tenantStatus('acme'), 'suspended');
    assert.equal(audits('tenant.suspend').length, 1);
  });

  test('a company without a subscription: status changes behave as before', async () => {
    addTenant('plain');
    await tenantAdmin.setTenantStatus({ key: 'plain', to: 'suspended', actor: STAFF });
    await tenantAdmin.setTenantStatus({ key: 'plain', to: 'active', actor: STAFF });
    assert.equal(tenantStatus('plain'), 'active');
    assert.equal(platform.TenantSubscription.docs.length, 0);
    assert.deepEqual(audits().filter((e) => e.targetKey === 'plain').map((e) => e.action), ['tenant.suspend', 'tenant.reactivate']);
  });
});
