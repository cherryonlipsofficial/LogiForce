/**
 * The billing job (runBillingCycle) with a fake clock: renewals, trials,
 * month-end anchoring, no backfill, scheduled changes, concurrency, recovery.
 * No MongoDB (test/helpers/billingFixture.js).
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { runBillingCycle } = require('../src/platform/billing/billingJob');
const subs = require('../src/platform/billing/billingSubscriptions.service');
const { issueInvoice } = require('../src/platform/billing/billingInvoices.service');

const {
  platform, STAFF, at, iso, audits, addTenant, setDrivers, setSettings, addPlan, subOf, invoicesOf, companyDb, companyDbOpens,
} = fx;

const start = (overrides = {}) => subs.startSubscription({
  tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF, now: at('2026-12-04T09:30:00Z'), ...overrides,
});
const run = (iso8601) => runBillingCycle(at(iso8601));
const setTenantStatus = (key, status) => { platform.Tenant.docs.find((t) => t.key === key).status = status; };
const periods = (key) => invoicesOf(key).filter((i) => i.status !== 'void').map((i) => i.period.label);

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

beforeEach(() => {
  fx.resetPlatform();
  setSettings();
  addPlan();
  addPlan({ key: 'pro', name: 'Pro', prices: { monthly: 900, quarterly: null, yearly: 9000 }, perDriver: { price: 8, included: 50 } });
  addTenant('acme', { drivers: 25 });
  delete process.env.BILLING_JOB_DISABLED;
});

describe('nothing to do', () => {
  test('no subscriptions: no company database opened, nothing written', async () => {
    addTenant('other', { drivers: 3 });
    const summary = await run('2027-01-04T00:15:00Z');
    assert.equal(summary.due, 0);
    assert.equal(summary.dunning.checked, 0);
    assert.equal(companyDbOpens(), 0);
    assert.equal(platform.TenantSubscription.writes + platform.SubscriptionInvoice.writes + platform.Tenant.writes, 0);
  });

  test('BILLING_JOB_DISABLED=true stops it', async () => {
    await start();
    process.env.BILLING_JOB_DISABLED = 'true';
    const summary = await run('2027-01-04T00:15:00Z');
    assert.equal(summary.disabled, true);
    assert.equal(invoicesOf('acme').length, 1);
  });

  test('before the period ends nothing happens', async () => {
    await start();
    const summary = await run('2027-01-03T23:15:00Z');
    assert.equal(summary.due, 0);
    assert.equal(invoicesOf('acme').length, 1);
  });
});

describe('renewals', () => {
  test('on the first day of the new period: renewed and invoiced with today\'s driver count, once', async () => {
    await start();
    setDrivers('acme', 30);
    const summary = await run('2027-01-04T00:15:00Z');
    assert.deepEqual([summary.renewed, summary.invoiced, summary.failed], [['acme'], ['LF-2027-00001'], []]);

    const [, renewal] = invoicesOf('acme').sort((a, b) => a.issueDate - b.issueDate);
    assert.equal(renewal.reason, 'renewal');
    assert.equal(renewal.period.label, '04 Jan 2027 – 03 Feb 2027');
    assert.deepEqual([renewal.activeDrivers, renewal.subtotal, renewal.total], [30, 600, 630]);
    assert.deepEqual([iso(renewal.issueDate), iso(renewal.dueDate)], ['2027-01-04', '2027-01-11']);

    const s = subOf('acme');
    assert.deepEqual([iso(s.currentPeriodStart), iso(s.currentPeriodEnd), iso(s.nextBillingAt), s.lock], ['2027-01-04', '2027-02-04', '2027-02-04', null]);
    assert.equal(audits('subscription.renew').length, 1);

    const again = await run('2027-01-04T01:15:00Z');
    assert.equal(again.due, 0);
    assert.equal(invoicesOf('acme').length, 2);
  });

  test('month-end anchor: 31 Jan → 28 Feb → 31 Mar → 30 Apr', async () => {
    await start({ now: at('2027-01-31T12:00:00Z') });
    for (const when of ['2027-02-28T00:15:00Z', '2027-03-31T00:15:00Z', '2027-04-30T00:15:00Z']) await run(when);
    assert.deepEqual(periods('acme'), [
      '31 Jan 2027 – 27 Feb 2027',
      '28 Feb 2027 – 30 Mar 2027',
      '31 Mar 2027 – 29 Apr 2027',
      '30 Apr 2027 – 30 May 2027',
    ]);
    assert.equal(subOf('acme').anchorDay, 31);
  });

  test('trial end: the first invoice comes when the trial ends', async () => {
    await start({ trialDays: 14 });
    assert.equal((await run('2026-12-17T23:15:00Z')).due, 0);
    const summary = await run('2026-12-18T00:15:00Z');
    assert.deepEqual(summary.invoiced, ['LF-2026-00001']);
    const s = subOf('acme');
    assert.deepEqual([s.status, iso(s.currentPeriodStart), iso(s.currentPeriodEnd), s.anchorDay], ['active', '2026-12-18', '2027-01-18', 18]);
    assert.equal(invoicesOf('acme')[0].reason, 'trial_end');
  });

  test('quarterly bills three months of extra drivers in advance', async () => {
    await start({ billingCycle: 'quarterly' });
    await run('2027-03-04T00:15:00Z');
    const renewal = invoicesOf('acme')[1];
    assert.equal(renewal.period.label, '04 Mar 2027 – 03 Jun 2027');
    assert.deepEqual(renewal.lines.map((l) => [l.quantity, l.unitPrice, l.amount]), [[1, 1350, 1350], [5, 30, 150]]);
  });
});

describe('companies that are not active: skipped, then never backfilled', () => {
  test('suspended at renewal: skipped without opening its database; billed for the running period on reactivation', async () => {
    await start();
    setTenantStatus('acme', 'suspended');
    const opensBefore = companyDbOpens();
    const skipped = await run('2027-01-04T00:15:00Z');
    assert.deepEqual(skipped.skipped, ['acme: company is suspended']);
    assert.equal(companyDbOpens(), opensBefore, 'database not opened');
    assert.equal(invoicesOf('acme').length, 1);

    setTenantStatus('acme', 'active');
    await run('2027-01-20T00:15:00Z');
    assert.deepEqual(periods('acme'), ['04 Dec 2026 – 03 Jan 2027', '04 Jan 2027 – 03 Feb 2027']);
    assert.equal(iso(invoicesOf('acme')[1].issueDate), '2027-01-20');
  });

  test('after whole periods away, billing restarts today with a new anchor day', async () => {
    await start();
    setTenantStatus('acme', 'archived');
    await run('2027-01-04T00:15:00Z');
    await run('2027-02-04T00:15:00Z');
    setTenantStatus('acme', 'active');
    await run('2027-03-10T00:15:00Z');
    assert.deepEqual(periods('acme'), ['04 Dec 2026 – 03 Jan 2027', '10 Mar 2027 – 09 Apr 2027']);
    assert.equal(subOf('acme').anchorDay, 10);
    assert.equal(audits('subscription.renew')[0].after.restartedToday, true);
  });
});

describe('scheduled changes', () => {
  test('a pending plan change is applied at renewal with fresh prices', async () => {
    await start();
    await subs.changePlan({ tenantKey: 'acme', planKey: 'pro', billingCycle: 'yearly', when: 'renewal', now: at('2026-12-10T00:00:00Z') });
    platform.SubscriptionPlan.docs[1].prices.yearly = 9500; // edited after scheduling: renewal takes the current price
    await run('2027-01-04T00:15:00Z');
    const s = subOf('acme');
    assert.deepEqual([s.planKey, s.billingCycle, s.pricing.basePrice, s.pendingChange, iso(s.currentPeriodEnd)], ['pro', 'yearly', 9500, null, '2028-01-04']);
    assert.deepEqual(invoicesOf('acme')[1].lines.map((l) => l.amount), [9500]);
  });

  test('a pending change to a plan deactivated meanwhile is dropped; the old plan renews', async () => {
    await start();
    await subs.changePlan({ tenantKey: 'acme', planKey: 'pro', billingCycle: 'monthly', when: 'renewal', now: at('2026-12-10T00:00:00Z') });
    platform.SubscriptionPlan.docs[1].isActive = false;
    await run('2027-01-04T00:15:00Z');
    assert.deepEqual([subOf('acme').planKey, subOf('acme').pendingChange], ['growth', null]);
    assert.equal(audits('subscription.dropPendingChange').length, 1);
  });

  test('editing a plan never changes an existing subscriber\'s price', async () => {
    await start();
    platform.SubscriptionPlan.docs[0].prices.monthly = 750;
    await run('2027-01-04T00:15:00Z');
    assert.equal(invoicesOf('acme')[1].lines[0].amount, 500);
  });

  test('a scheduled cancellation ends the subscription at period end, whatever the company status', async () => {
    await start();
    await subs.cancelSubscription({ tenantKey: 'acme', when: 'period_end', now: at('2026-12-20T00:00:00Z') });
    setTenantStatus('acme', 'suspended');
    const summary = await run('2027-01-04T00:15:00Z');
    assert.deepEqual(summary.cancelled, ['acme']);
    assert.deepEqual([subOf('acme').status, subOf('acme').nextBillingAt], ['cancelled', null]);
    assert.equal(invoicesOf('acme').length, 1);
    assert.equal((await run('2027-02-04T00:15:00Z')).due, 0);
  });
});

describe('concurrency and recovery', () => {
  test('two servers running at once: one invoice, one number', async () => {
    await start();
    addTenant('beta', { drivers: 2 });
    await start({ tenantKey: 'beta' });
    // One process runs the job once at a time, so the second server is its per-subscription step, side by side.
    const now = at('2027-01-04T00:15:00Z');
    const ids = [subOf('acme')._id, subOf('beta')._id];
    const [job, ...other] = await Promise.all([runBillingCycle({ now }), ...ids.map((id) => subs.syncSubscription(id, now))]);
    const invoiced = [...job.invoiced, ...other.flatMap((r) => (r.invoices || []).map((i) => i.invoiceNo))].sort();
    assert.deepEqual(invoiced, ['LF-2027-00001', 'LF-2027-00002']);
    assert.deepEqual(periods('acme'), ['04 Dec 2026 – 03 Jan 2027', '04 Jan 2027 – 03 Feb 2027']);
    assert.equal(platform.PlatformCounter.docs.find((c) => c._id === 'invoice:LF:2027').seq, 2, 'no number wasted');
  });

  test('without the lock the unique periodKey still keeps one invoice per period', async () => {
    const { subscription: s } = await start({ trialDays: 0 });
    const sub = { ...s, nextBillingAt: s.currentPeriodStart };
    platform.SubscriptionInvoice.docs = [];
    const [a, b] = await Promise.all([issueInvoice(sub, { now: at('2026-12-04T10:00:00Z') }), issueInvoice(sub, { now: at('2026-12-04T10:00:00Z') })]);
    assert.equal(platform.SubscriptionInvoice.docs.length, 1);
    assert.deepEqual([a.created || b.created, a.created && b.created], [true, false]);
    assert.equal(String(a.invoice._id), String(b.invoice._id));
  });

  test('issuing again for an invoiced period returns that invoice and takes no number', async () => {
    const { subscription: s, invoice } = await start();
    const again = await issueInvoice({ ...s }, { now: at('2026-12-04T11:00:00Z') });
    assert.deepEqual([again.created, String(again.invoice._id)], [false, String(invoice._id)]);
    assert.equal(platform.PlatformCounter.docs.find((c) => c._id === 'invoice:LF:2026').seq, 1);
  });

  test('a subscription another server holds is left for the next run', async () => {
    await start();
    subOf('acme').lock = { token: 'other', until: at('2027-01-04T00:18:00Z') };
    const summary = await run('2027-01-04T00:15:00Z');
    assert.deepEqual(summary.busy, ['acme']);
    assert.equal(invoicesOf('acme').length, 1);
    assert.deepEqual((await run('2027-01-04T01:15:00Z')).invoiced, ['LF-2027-00001'], 'lock expired');
  });

  test('a failed renewal invoice is issued by the next run, for the same period', async () => {
    await start();
    const realCount = companyDb('acme').Driver.countDocuments;
    companyDb('acme').Driver.countDocuments = async () => { throw new Error('company DB unreachable'); };
    const failed = await run('2027-01-04T00:15:00Z');
    assert.deepEqual(failed.failed, ['acme']);
    assert.equal(subOf('acme').lock, null, 'lock released after the failure');
    assert.deepEqual([iso(subOf('acme').currentPeriodStart), iso(subOf('acme').nextBillingAt)], ['2026-12-04', '2027-01-04'],
      'invoice first: no invoice, so the subscription has not moved');

    companyDb('acme').Driver.countDocuments = realCount;
    const ok = await run('2027-01-04T01:15:00Z');
    assert.deepEqual(ok.invoiced, ['LF-2027-00001']);
    assert.deepEqual(periods('acme'), ['04 Dec 2026 – 03 Jan 2027', '04 Jan 2027 – 03 Feb 2027']);
    assert.equal(invoicesOf('acme')[1].reason, 'renewal');
  });

  test('a plan change interrupted after the new prices were saved is finished by the job', async () => {
    const { invoice: old } = await start();
    // State after step 1 of "change plan now": new prices saved, old invoice marked, then a crash.
    Object.assign(subOf('acme'), {
      planKey: 'pro', planName: 'Pro', pricing: { currency: 'AED', basePrice: 900, perDriverPrice: 8, includedDrivers: 50 },
      rebillInvoiceId: old._id, nextBillingAt: at('2026-12-05T10:00:00Z'),
    });
    await run('2026-12-05T10:15:00Z');
    const [first, second] = invoicesOf('acme');
    assert.deepEqual([first.status, first.periodKey], ['void', undefined]);
    assert.deepEqual([second.reason, String(second.supersedes), second.total, second.period.label],
      ['plan_change', String(old._id), 945, first.period.label]);
    assert.equal(subOf('acme').rebillInvoiceId, null);
  });

  test('the job never throws', async () => {
    platform.TenantSubscription.find = () => { throw new Error('platform DB down'); };
    const summary = await run('2027-01-04T00:15:00Z');
    assert.deepEqual(summary.failed, ['(job)']);
  });
});
