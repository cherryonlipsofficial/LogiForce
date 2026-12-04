/**
 * Billing models: registration, collection names, indexes and validation.
 * No MongoDB (an unopened connection validates fine).
 */
process.env.NODE_ENV = 'test';
process.env.APP_DOMAIN = 'logiforce.test';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { PLATFORM_MODELS } = require('../src/platform/models');
const { TARGET_TYPES } = require('../src/platform/models/PlatformAuditLog');
const { DEFAULT_BILLING_SETTINGS } = require('../src/platform/models/BillingSettings');
const { PLATFORM_PERMISSIONS, SYSTEM_PLATFORM_ROLES } = require('../src/config/platformPermissions');

const conn = mongoose.createConnection(); // never opened
const model = (name) => {
  const entry = PLATFORM_MODELS.find((m) => m.name === name);
  return conn.models[name] || conn.model(name, entry.schema, entry.collection);
};
const Plan = model('SubscriptionPlan');
const Subscription = model('TenantSubscription');
const Invoice = model('SubscriptionInvoice');
const Signup = model('SignupRequest');
const Settings = model('BillingSettings');
const Counter = model('PlatformCounter');

const errorsOf = (doc) => Object.keys(doc.validateSync()?.errors || {});
const day = (iso) => new Date(`${iso}T00:00:00.000Z`);

describe('registry, permissions, audit', () => {
  test('billing models are platform models with pinned collections', () => {
    const byName = Object.fromEntries(PLATFORM_MODELS.map((m) => [m.name, m.collection]));
    assert.deepEqual(
      ['SubscriptionPlan', 'TenantSubscription', 'SubscriptionInvoice', 'SignupRequest', 'BillingSettings', 'PlatformCounter']
        .map((n) => byName[n]),
      ['subscription_plans', 'tenant_subscriptions', 'subscription_invoices', 'signup_requests',
        'platform_billing_settings', 'platform_counters']
    );
    for (const name of Object.keys(byName)) assert.equal(mongoose.models[name], undefined, `${name} not on the default connection`);
  });

  test('billing permissions exist in the Billing group; Owner gets them, Support does not', () => {
    const keys = [
      'platform.billing.view', 'platform.billing.manage_plans', 'platform.billing.manage_subscriptions',
      'platform.billing.record_payments', 'platform.billing.settings', 'platform.signups.review',
    ];
    for (const key of keys) {
      assert.equal(PLATFORM_PERMISSIONS[key]?.group, 'Billing', key);
      assert.ok(SYSTEM_PLATFORM_ROLES.platform_owner.permissions.includes(key), key);
      assert.ok(!SYSTEM_PLATFORM_ROLES.platform_support.permissions.includes(key), key);
    }
  });

  test('audit log accepts billing targets', () => {
    for (const t of ['SubscriptionPlan', 'Subscription', 'SubscriptionInvoice', 'SignupRequest', 'BillingSettings']) {
      assert.ok(TARGET_TYPES.includes(t), t);
    }
  });
});

describe('SubscriptionPlan', () => {
  const valid = { key: 'growth', name: 'Growth', prices: { monthly: 500 } };

  test('defaults: AED, other cycles not offered, no driver charge, active, private', () => {
    const p = new Plan(valid);
    assert.deepEqual(errorsOf(p), []);
    assert.equal(p.currency, 'AED');
    assert.deepEqual([p.prices.quarterly, p.prices.yearly], [null, null]);
    assert.deepEqual([p.perDriver.price, p.perDriver.included], [0, 0]);
    assert.deepEqual([p.isActive, p.isPublic, p.trialDays, p.limits.maxUsers], [true, false, 0, null]);
    assert.deepEqual(p.offeredCycles(), ['monthly']);
  });

  test('at least one cycle must be offered', async () => {
    await assert.rejects(new Plan({ key: 'none', name: 'None' }).validate(), /at least one billing cycle/);
    await assert.doesNotReject(new Plan({ key: 'yr', name: 'Y', prices: { yearly: 0 } }).validate());
  });

  test('prices: at least 0, at most 2 decimals', () => {
    assert.ok(errorsOf(new Plan({ ...valid, prices: { monthly: -1 } })).includes('prices.monthly'));
    assert.ok(errorsOf(new Plan({ ...valid, prices: { monthly: 9.999 } })).includes('prices.monthly'));
    assert.ok(errorsOf(new Plan({ ...valid, perDriver: { price: 1.234 } })).includes('perDriver.price'));
    assert.ok(errorsOf(new Plan({ ...valid, perDriver: { included: 2.5 } })).includes('perDriver.included'));
  });

  test('key pattern and modules checked', () => {
    assert.ok(errorsOf(new Plan({ ...valid, key: '1bad' })).includes('key'));
    assert.ok(errorsOf(new Plan({ ...valid, modules: ['Drivers', 'Spaceships'] })).includes('modules'));
    assert.deepEqual(errorsOf(new Plan({ ...valid, modules: ['Drivers'] })), []);
  });
});

describe('TenantSubscription', () => {
  const valid = () => ({
    tenantKey: 'acme', planKey: 'growth', planName: 'Growth', billingCycle: 'monthly',
    pricing: { basePrice: 500, perDriverPrice: 10, includedDrivers: 20 },
    startedAt: day('2026-12-04'), anchorDay: 4,
    currentPeriodStart: day('2026-12-04'), currentPeriodEnd: day('2027-01-04'),
  });

  test('valid with defaults; tenantKey unique', () => {
    const s = new Subscription(valid());
    assert.deepEqual(errorsOf(s), []);
    assert.deepEqual([s.status, s.discountPercent, s.cancelAtPeriodEnd, s.suspendedForNonPayment, s.pendingChange],
      ['active', 0, false, false, null]);
    assert.equal(s.pricing.currency, 'AED');
    assert.deepEqual([s.lock, s.rebillInvoiceId], [null, null]);
    assert.equal(Subscription.schema.path('tenantKey').options.unique, true);
  });

  test('statuses: trialing, active, past_due, cancelled', () => {
    assert.deepEqual(Subscription.schema.path('status').enumValues, ['trialing', 'active', 'past_due', 'cancelled']);
    assert.ok(errorsOf(new Subscription({ ...valid(), status: 'canceled' })).includes('status'));
  });

  test('period must move forward; trialing needs trialEndsAt; anchorDay 1–31', async () => {
    await assert.rejects(new Subscription({ ...valid(), currentPeriodEnd: day('2026-12-04') }).validate(), /after currentPeriodStart/);
    await assert.rejects(new Subscription({ ...valid(), status: 'trialing' }).validate(), /trialEndsAt/);
    assert.ok(errorsOf(new Subscription({ ...valid(), anchorDay: 32 })).includes('anchorDay'));
    assert.ok(errorsOf(new Subscription({ ...valid(), discountPercent: 120 })).includes('discountPercent'));
  });

  test('pendingChange and billingContact', () => {
    const s = new Subscription({
      ...valid(),
      pendingChange: { planKey: 'pro', billingCycle: 'yearly', requestedAt: new Date() },
      billingContact: { name: 'Acme Freight LLC', email: 'AP@Acme.ae', trn: '100000000000003' },
    });
    assert.deepEqual(errorsOf(s), []);
    assert.equal(s.billingContact.email, 'ap@acme.ae');
    assert.ok(errorsOf(new Subscription({ ...valid(), billingContact: { email: 'nope' } })).includes('billingContact.email'));
  });
});

describe('SubscriptionInvoice', () => {
  const valid = () => ({
    invoiceNo: 'LF-2026-00001', tenantKey: 'acme', subscriptionId: new mongoose.Types.ObjectId(),
    periodKey: 'x:2026-12-04', reason: 'start', period: { start: day('2026-12-04'), end: day('2027-01-04') },
    lines: [{ description: 'Growth plan, monthly', quantity: 1, unitPrice: 500, amount: 500 }],
    subtotal: 500, vatRate: 5, vatAmount: 25, total: 525,
    issueDate: day('2026-12-04'), dueDate: day('2026-12-11'),
  });

  test('valid with defaults', () => {
    const inv = new Invoice(valid());
    assert.deepEqual(errorsOf(inv), []);
    assert.deepEqual([inv.status, inv.amountPaid, inv.currency, inv.payments.length], ['open', 0, 'AED', 0]);
    assert.deepEqual(Invoice.schema.path('status').enumValues, ['open', 'paid', 'void']);
  });

  test('periodKey has a unique index only where it is a string; invoiceNo is unique', () => {
    const idx = Invoice.schema.indexes().find(([fields]) => fields.periodKey === 1);
    assert.deepEqual(idx[1], { unique: true, partialFilterExpression: { periodKey: { $type: 'string' } }, background: true });
    assert.equal(Invoice.schema.path('invoiceNo').options.unique, true);
    // A voided invoice (periodKey unset) is still valid.
    const voided = new Invoice({ ...valid(), periodKey: undefined, status: 'void', voidReason: 'plan change' });
    assert.deepEqual(errorsOf(voided), []);
  });

  test('needs a line and a reason; cannot be overpaid; due date not before issue', async () => {
    assert.ok(errorsOf(new Invoice({ ...valid(), lines: [] })).includes('lines'));
    assert.ok(errorsOf(new Invoice({ ...valid(), reason: undefined })).includes('reason'));
    assert.ok(errorsOf(new Invoice({ ...valid(), reason: 'whim' })).includes('reason'));
    await assert.rejects(new Invoice({ ...valid(), amountPaid: 600 }).validate(), /more than the invoice total/);
    await assert.rejects(new Invoice({ ...valid(), dueDate: day('2026-12-01') }).validate(), /before issueDate/);
  });

  test('payments: positive amount, known method', () => {
    const inv = new Invoice({
      ...valid(),
      payments: [{ amount: 525, method: 'bank_transfer', receivedAt: day('2026-12-06'), reference: 'TT-1' }],
    });
    assert.deepEqual(errorsOf(inv), []);
    assert.ok(inv.payments[0]._id);
    assert.deepEqual([inv.payments[0].reversedAt, inv.payments[0].reversedBy, inv.payments[0].reverseReason], [null, null, '']);
    const bad = new Invoice({ ...valid(), payments: [{ amount: 0, method: 'bitcoin', receivedAt: new Date() }] });
    assert.deepEqual(errorsOf(bad).sort(), ['payments.0.amount', 'payments.0.method']);
  });
});

describe('SignupRequest, BillingSettings, PlatformCounter', () => {
  test('sign-up: requestId unique, pending by default, admin email required', () => {
    const s = new Signup({
      requestId: 'web-123', company: { name: 'Acme', desiredKey: 'Acme' },
      admin: { name: 'Ann', email: 'ann@acme.ae' }, planKey: 'growth', billingCycle: 'monthly',
    });
    assert.deepEqual(errorsOf(s), []);
    assert.deepEqual([s.status, s.company.desiredKey, s.approvalError], ['pending', 'acme', null]);
    assert.equal(Signup.schema.path('requestId').options.unique, true);
    assert.ok(errorsOf(new Signup({ requestId: 'r', company: { name: 'A' }, admin: { name: 'A' }, planKey: 'growth', billingCycle: 'monthly' }))
      .includes('admin.email'));
  });

  test('settings defaults: LF, AED, VAT 5, 7-day terms, 14 grace days, auto-suspend off, emails on', () => {
    const s = new Settings({});
    assert.deepEqual(errorsOf(s), []);
    const picked = (o) => ({
      invoicePrefix: o.invoicePrefix, currency: o.currency, vatRate: o.vatRate, paymentTermsDays: o.paymentTermsDays,
      graceDays: o.graceDays, autoSuspend: o.autoSuspend, emailInvoices: o.emailInvoices,
    });
    const expected = {
      invoicePrefix: 'LF', currency: 'AED', vatRate: 5, paymentTermsDays: 7, graceDays: 14, autoSuspend: false, emailInvoices: true,
    };
    assert.deepEqual(picked(s), expected);
    assert.deepEqual(picked(DEFAULT_BILLING_SETTINGS), expected);
    assert.equal(s.key, 'default');
    assert.ok(s._id instanceof mongoose.Types.ObjectId, 'an ObjectId, so audit entries can target it');
    assert.ok(errorsOf(new Settings({ invoicePrefix: 'L-F' })).includes('invoicePrefix'));
    assert.ok(errorsOf(new Settings({ key: 'other' })).includes('key'));
  });

  test('counter: string id, starts at 0', () => {
    const c = new Counter({ _id: 'invoice:LF:2026' });
    assert.deepEqual(errorsOf(c), []);
    assert.equal(c.seq, 0);
  });
});
