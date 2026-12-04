/**
 * The scheduled billing job (runBillingCycle, docs/SUBSCRIPTION_BILLING.md
 * §4.3, §4.5): invoice first, then advance; trial end; scheduled cancellation;
 * pending changes; one run at a time per process; companies that aren't
 * active; auto-suspend through setTenantStatus and reactivation on payment.
 * No MongoDB (test/helpers/billingFixture.js).
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { runBillingCycle, isBillingCycleRunning } = require('../src/platform/billing/billingJob');
const subs = require('../src/platform/billing/billingSubscriptions.service');
const { recordPayment, reversePayment } = require('../src/platform/billing/billingPayments.service');
const tenantAdmin = require('../src/platform/services/tenantAdmin.service');

const {
  platform, mail, STAFF, at, iso, audits, addTenant, setSettings, addPlan, subOf, invoicesOf, tenantStatus, companyDbOpens,
} = fx;

const start = (overrides = {}) => subs.startSubscription({
  tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF, now: at('2026-12-04T09:30:00Z'), ...overrides,
});
const run = (iso8601) => runBillingCycle({ now: at(iso8601) });
const pay = (invoice, amount, when) => recordPayment({
  invoiceId: invoice._id, amount, method: 'bank_transfer', receivedAt: when.slice(0, 10), reference: 'TT-1', actor: STAFF, now: at(when),
});
const live = (key) => invoicesOf(key).filter((i) => i.status !== 'void');
const labels = (key) => live(key).map((i) => i.period.label);
const setStatus = (key, status) => { platform.Tenant.docs.find((t) => t.key === key).status = status; };

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

beforeEach(() => {
  fx.resetPlatform();
  setSettings();
  addPlan(); // growth: 500 a month + 10 per driver above 20
  addPlan({ key: 'pro', name: 'Pro', prices: { monthly: 900, quarterly: null, yearly: 9000 }, perDriver: { price: 8, included: 50 } });
  addTenant('acme', { drivers: 25 });
  delete process.env.BILLING_JOB_DISABLED;
});

describe('renewal', () => {
  test('across a month end: 31 Jan → 28 Feb → 31 Mar, invoiced then advanced to the period end', async () => {
    await start({ now: at('2027-01-31T10:00:00Z') });

    const feb = await run('2027-02-28T00:15:00Z');
    assert.deepEqual([feb.renewed, feb.invoiced, feb.failed], [['acme'], ['LF-2027-00002'], []]);
    let s = subOf('acme');
    assert.deepEqual([iso(s.currentPeriodStart), iso(s.currentPeriodEnd), iso(s.nextBillingAt), s.anchorDay],
      ['2027-02-28', '2027-03-31', '2027-03-31', 31]);

    await run('2027-03-31T00:15:00Z');
    s = subOf('acme');
    assert.deepEqual([iso(s.currentPeriodStart), iso(s.currentPeriodEnd)], ['2027-03-31', '2027-04-30']);
    assert.deepEqual(labels('acme'), ['31 Jan 2027 – 27 Feb 2027', '28 Feb 2027 – 30 Mar 2027', '31 Mar 2027 – 29 Apr 2027']);

    const renewals = audits('subscription.renew');
    assert.equal(renewals.length, 2);
    assert.deepEqual([renewals[0].actor.email, renewals[0].after.invoiceNo, renewals[0].after.period],
      ['system:billing', 'LF-2027-00002', '28 Feb 2027 – 30 Mar 2027']);
  });

  test('the invoice comes first: if it cannot be issued the subscription does not move', async () => {
    await start();
    platform.BillingSettings.docs[0].seller.trn = ''; // BILLING_NOT_CONFIGURED
    const failed = await run('2027-01-04T00:15:00Z');
    assert.deepEqual(failed.failed, ['acme']);
    const s = subOf('acme');
    assert.deepEqual([iso(s.currentPeriodStart), iso(s.nextBillingAt), s.lock], ['2026-12-04', '2027-01-04', null]);
    assert.equal(audits('subscription.renew').length, 0);

    setSettings();
    const ok = await run('2027-01-04T01:15:00Z');
    assert.deepEqual(ok.renewed, ['acme']);
    assert.deepEqual(labels('acme'), ['04 Dec 2026 – 03 Jan 2027', '04 Jan 2027 – 03 Feb 2027']);
  });

  test('a crash after the invoice, before the advance: the retry keeps that invoice\'s period, even a day later', async () => {
    await start();
    setStatus('acme', 'archived');
    await run('2027-02-10T00:15:00Z'); // skipped: whole periods go by
    setStatus('acme', 'active');

    const realUpdate = platform.TenantSubscription.findOneAndUpdate;
    platform.TenantSubscription.findOneAndUpdate = (filter, ...rest) => {
      if (filter && 'nextBillingAt' in filter) return { lean: async () => { throw new Error('platform DB went away'); } };
      return realUpdate.call(platform.TenantSubscription, filter, ...rest);
    };
    const crashed = await run('2027-03-10T00:15:00Z');
    platform.TenantSubscription.findOneAndUpdate = realUpdate;
    assert.deepEqual(crashed.failed, ['acme']);
    assert.equal(live('acme').length, 2, 'the restart-today invoice was issued');
    assert.equal(iso(subOf('acme').currentPeriodStart), '2026-12-04', 'but the subscription did not move');

    const retry = await run('2027-03-11T00:15:00Z');
    assert.deepEqual([retry.renewed, retry.invoiced], [['acme'], []], 'nothing new issued');
    assert.deepEqual(labels('acme'), ['04 Dec 2026 – 03 Jan 2027', '10 Mar 2027 – 09 Apr 2027']);
    const s = subOf('acme');
    assert.deepEqual([iso(s.currentPeriodStart), iso(s.nextBillingAt), s.anchorDay], ['2027-03-10', '2027-04-10', 10]);
  });
});

describe('trial, cancellation, pending change', () => {
  test('a trial ending becomes active with its first invoice; audited subscription.trialEnded', async () => {
    await start({ trialDays: 14 });
    assert.equal(invoicesOf('acme').length, 0);
    const summary = await run('2026-12-18T00:15:00Z');
    assert.deepEqual([summary.trialsEnded, summary.renewed, summary.invoiced], [['acme'], [], ['LF-2026-00001']]);
    const s = subOf('acme');
    assert.deepEqual([s.status, iso(s.currentPeriodStart), iso(s.nextBillingAt)], ['active', '2026-12-18', '2027-01-18']);
    assert.equal(invoicesOf('acme')[0].reason, 'trial_end');
    const [ended] = audits('subscription.trialEnded');
    assert.deepEqual([ended.before.status, ended.after.status, ended.after.invoiceNo], ['trialing', 'active', 'LF-2026-00001']);
    assert.equal(audits('subscription.renew').length, 0);
  });

  test('cancel at period end: cancelled, no invoice, audited subscription.ended; never due again', async () => {
    await start();
    await subs.cancelSubscription({ tenantKey: 'acme', when: 'period_end', reason: 'Moving on', actor: STAFF, now: at('2026-12-20T00:00:00Z') });
    const summary = await run('2027-01-04T00:15:00Z');
    assert.deepEqual([summary.cancelled, summary.invoiced], [['acme'], []]);
    const s = subOf('acme');
    assert.deepEqual([s.status, s.nextBillingAt, s.cancelAtPeriodEnd], ['cancelled', null, false]);
    assert.equal(invoicesOf('acme').length, 1);
    const [ended] = audits('subscription.ended');
    assert.deepEqual([ended.after.status, ended.after.reason], ['cancelled', 'Moving on']);
    assert.equal((await run('2027-02-04T00:15:00Z')).due, 0);
  });

  test('a pending change is applied at renewal, at the plan\'s current prices', async () => {
    await start();
    await subs.changePlan({ tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'renewal', actor: STAFF, now: at('2026-12-10T00:00:00Z') });
    platform.SubscriptionPlan.docs.find((p) => p.key === 'pro').prices.monthly = 950; // price edited after scheduling
    await run('2027-01-04T00:15:00Z');
    const s = subOf('acme');
    assert.deepEqual([s.planKey, s.pricing.basePrice, s.pendingChange], ['pro', 950, null]);
    const renewal = live('acme')[1];
    assert.deepEqual([renewal.plan.key, renewal.lines.map((l) => l.amount), renewal.total], ['pro', [950], 997.5]);
    assert.deepEqual([audits('subscription.renew')[0].before.planKey, audits('subscription.renew')[0].after.planKey], ['growth', 'pro']);
  });
});

describe('one invoice per period', () => {
  test('two runs produce one invoice', async () => {
    await start();
    const first = await run('2027-01-04T00:15:00Z');
    const second = await run('2027-01-04T00:20:00Z');
    assert.deepEqual([first.invoiced, second.due, second.invoiced], [['LF-2027-00001'], 0, []]);
    assert.equal(live('acme').length, 2);
  });

  test('one run at a time per process: a second call while one runs does nothing', async () => {
    await start();
    const [a, b] = await Promise.all([run('2027-01-04T00:15:00Z'), run('2027-01-04T00:15:00Z')]);
    assert.deepEqual([a.alreadyRunning, b.alreadyRunning], [false, true]);
    assert.deepEqual([a.invoiced, b.invoiced, b.due], [['LF-2027-00001'], [], 0]);
    assert.equal(isBillingCycleRunning(), false);
    assert.equal(live('acme').length, 2);
    assert.equal((await run('2027-01-04T01:15:00Z')).alreadyRunning, false, 'free again once done');
  });

  test('never throws, and the next run is not blocked by a failed one', async () => {
    const realFind = platform.TenantSubscription.find;
    platform.TenantSubscription.find = () => { throw new Error('platform DB down'); };
    const summary = await run('2027-01-04T00:15:00Z');
    platform.TenantSubscription.find = realFind;
    assert.deepEqual(summary.failed, ['(job)']);
    assert.equal((await run('2027-01-04T01:15:00Z')).failed.length, 0);
  });
});

describe('companies that are not active', () => {
  test('a suspended company is skipped: no invoice, not advanced, its database never opened', async () => {
    await start();
    setStatus('acme', 'suspended');
    const opens = companyDbOpens();
    const summary = await run('2027-01-04T00:15:00Z');
    assert.deepEqual([summary.skipped, summary.renewed, summary.invoiced], [['acme: company is suspended'], [], []]);
    assert.equal(companyDbOpens(), opens);
    assert.equal(iso(subOf('acme').currentPeriodStart), '2026-12-04');
    assert.equal(invoicesOf('acme').length, 1);
  });
});

describe('auto-suspend and reactivation', () => {
  const autoSuspend = () => {
    platform.BillingSettings.docs[0].autoSuspend = true;
    platform.BillingSettings.docs[0].notifyEmail = 'billing-team@logiforce.com';
  };

  test('after the grace days: suspended through setTenantStatus by system:billing, invoices named; paying reactivates', async () => {
    autoSuspend();
    const calls = [];
    const real = tenantAdmin.setTenantStatus;
    tenantAdmin.setTenantStatus = async (args) => { calls.push(args); return real(args); };
    try {
      const { invoice } = await start(); // due 11 Dec, grace 14 days
      await run('2026-12-25T00:15:00Z');
      assert.equal(tenantStatus('acme'), 'active', 'not before the grace days are over');

      const summary = await run('2026-12-26T00:15:00Z');
      assert.deepEqual(summary.dunning.suspended, ['acme']);
      assert.equal(tenantStatus('acme'), 'suspended');
      assert.equal(subOf('acme').suspendedForNonPayment, true);
      assert.equal(calls.length, 1);
      assert.deepEqual([calls[0].to, calls[0].actor.email], ['suspended', 'system:billing']);
      assert.match(calls[0].reason, /LF-2026-00001/);
      const [suspend] = audits('tenant.suspend');
      assert.equal(suspend.actor.email, 'system:billing');
      assert.match(suspend.after.reason, /14 days past due: LF-2026-00001/);
      assert.equal(mail.sent.at(-1).to, 'billing-team@logiforce.com');

      await pay(invoice, 577.5, '2026-12-28T10:00:00Z');
      assert.equal(tenantStatus('acme'), 'active');
      assert.equal(subOf('acme').suspendedForNonPayment, false);
      assert.deepEqual(calls.map((c) => c.to), ['suspended', 'active']);
      assert.equal(audits('tenant.reactivate')[0].actor.email, 'system:billing');
    } finally {
      tenantAdmin.setTenantStatus = real;
    }
  });

  test('a payment or reversal never suspends: only the job does', async () => {
    autoSuspend();
    const { invoice } = await start();
    const paid = await pay(invoice, 577.5, '2026-12-10T10:00:00Z');
    const paymentId = (paid.invoice || paid).payments[0]._id;
    await reversePayment({ invoiceId: invoice._id, paymentId, reason: 'Bounced', actor: STAFF, now: at('2026-12-27T10:00:00Z') });
    assert.equal(tenantStatus('acme'), 'active', 'past grace, but a reversal does not suspend');
    await run('2026-12-27T11:15:00Z');
    assert.equal(tenantStatus('acme'), 'suspended');
  });

  test('a company suspended by hand is never touched: not re-suspended, not reactivated on payment', async () => {
    autoSuspend();
    const { invoice } = await start();
    await tenantAdmin.setTenantStatus({ key: 'acme', to: 'suspended', reason: 'Contract dispute', actor: STAFF });
    await run('2026-12-26T00:15:00Z');
    assert.equal(subOf('acme').suspendedForNonPayment, false);
    assert.deepEqual(audits('tenant.suspend').map((e) => e.actor.email), ['owner@platform.test']);

    await pay(invoice, 577.5, '2026-12-27T10:00:00Z');
    await run('2026-12-27T11:15:00Z');
    assert.equal(tenantStatus('acme'), 'suspended');
    assert.equal(audits('tenant.reactivate').length, 0);
  });

  test('auto-suspend off (the default): past grace, never suspended', async () => {
    await start();
    await run('2027-02-01T00:15:00Z');
    assert.equal(tenantStatus('acme'), 'active');
    assert.equal(subOf('acme').status, 'past_due');
  });
});
