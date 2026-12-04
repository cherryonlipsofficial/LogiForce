/**
 * Who can reach the billing routes (docs/SUBSCRIPTION_BILLING.md §6, §7).  npm test
 *
 *   /api/platform/billing/* (sign-ups included), /signup-requests/*  401 without a token, 403 for
 *       Client Support (defaults unchanged), 403 for a role without the route's
 *       permission, allowed with exactly that permission
 *   /api/platform/public/*  404 without SIGNUP_API_KEY, 401 with a wrong key
 *   /api/subscription/*     the company's own subscription only, settings.manage
 *
 * No MongoDB: test/helpers/billingFixture.js; the real routers, platform and
 * company auth middleware run on top.
 */
process.env.JWT_SECRET = 'tenant-secret-for-tests-only-000000000000';
process.env.PLATFORM_JWT_SECRET = 'platform-secret-for-tests-only-11111111111';
const fx = require('./helpers/billingFixture');

require('express-async-errors');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { makeModel } = require('./helpers/fakeDb');
const { systemRoleDocs, platformUserDoc } = require('./helpers/platformRoles');

const { signPlatformToken } = require('../src/platform/services/platformAuth.service');
const provisioning = require('../src/platform/services/tenantProvisioning.service');
const subs = require('../src/platform/billing/billingSubscriptions.service');
const payments = require('../src/platform/billing/billingPayments.service');
const invoiceService = require('../src/platform/billing/billingInvoices.service');
const { TENANT_TOKEN_AUDIENCE } = require('../src/modules/shared/auth.service');

const {
  platform, addTenant, addPlan, setSettings, invoicesOf, subOf, STAFF,
} = fx;
const { ObjectId } = mongoose.Types;

// Approving provisions a company: stand in for tenantProvisioning (its own tests cover it).
provisioning.provisionTenant = async ({ body }) => {
  addTenant(body.key, { adminEmail: body.adminEmail });
  platform.Tenant.docs.at(-1).createdAt = new Date();
  return { tenant: { key: body.key }, resumed: false, admin: { email: body.adminEmail, created: true, invite: { sent: true } } };
};

let owner;
let support;
const usersWith = new Map(); // permissions → platform user on a role with exactly those
const userWith = (...permissions) => {
  const id = permissions.join(',');
  if (!usersWith.has(id)) {
    const key = `custom_${usersWith.size}`;
    platform.PlatformRole.docs.push({
      _id: new ObjectId(), key, displayName: key, description: '', permissions, isSystem: false,
    });
    const user = platformUserDoc(key);
    platform.PlatformUser.docs.push(user);
    usersWith.set(id, user);
  }
  return usersWith.get(id);
};

let ctx;
const reset = async () => {
  fx.resetPlatform();
  owner = platformUserDoc('platform_owner', { email: 'owner@platform.test' });
  support = platformUserDoc('platform_support', { email: 'support@platform.test' });
  platform.PlatformRole = makeModel(systemRoleDocs(), { unique: ['key'] });
  platform.PlatformUser = makeModel([owner, support], { unique: ['email'] });
  platform.RoleTemplate = makeModel([{ _id: new ObjectId(), key: 'tenant_admin' }, { _id: new ObjectId(), key: 'manager' }]);
  platform.TenantRoleTemplate = makeModel([], { unique: [['tenantKey', 'key']] });
  usersWith.clear();
  setSettings();
  addPlan();
  addTenant('acme', { drivers: 25 });
  addTenant('beta');
  const { invoice } = await subs.startSubscription({
    tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF,
  });
  const signup = {
    _id: new ObjectId(),
    requestId: 'web-1',
    status: 'pending',
    company: { name: 'Gamma Logistics', desiredKey: 'gamma' },
    admin: { name: 'Gia', email: 'gia@gamma.ae' },
    contact: { phone: '' },
    planKey: 'growth',
    billingCycle: 'monthly',
    billingContact: {},
    approval: { startedAt: null, firstStartedAt: null, form: null },
    approvalError: null,
    provisionedAt: null,
    tenantKey: null,
    createdAt: new Date(),
  };
  platform.SignupRequest.docs.push(signup);
  ctx = { invoiceId: String(invoice._id), signupId: String(signup._id) };
};

// ── Servers ──

let server;
let base;
const companyUsers = new Map(); // userId → user document in the fake company DB

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform', require('../src/platform/platform.routes'));
  // Stand-in for resolveTenant: the company comes from a header, its database holds only users.
  app.use('/api', (req, res, next) => {
    const tenant = platform.Tenant.docs.find((t) => t.key === req.get('x-tenant'));
    if (!tenant) return res.status(404).json({ success: false, message: 'Unknown company' });
    req.tenantKey = tenant.key;
    req.tenant = { ...tenant };
    req.dbConnection = {
      models: {
        User: {
          ROLE_ACCESS_FIELDS: 'permissions isActive',
          findById: (id) => ({ populate: async () => companyUsers.get(String(id)) || null }),
        },
      },
    };
    return next();
  });
  app.use('/api/subscription', require('../src/modules/shared/subscription.routes'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(500).json({ success: false, message: err.message }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => new Promise((resolve) => server.close(resolve)));

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());
beforeEach(reset);

const call = async (method, path, { body, as, headers = {} } = {}) => {
  const h = { 'content-type': 'application/json', ...headers };
  if (as) h.authorization = `Bearer ${signPlatformToken(as)}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get('content-type') || '';
  return {
    status: res.status,
    type,
    body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()),
  };
};

// ── Console routes ──

const today = () => new Date().toISOString();
const ROUTES = [
  {
    method: 'GET',
    path: () => '/platform/billing/summary',
    perms: ['platform.billing.view'],
    check: (res) => {
      assert.equal(res.body.summary.subscriptions.active, 1);
      assert.deepEqual(res.body.summary.outstanding, { AED: { amount: 577.5, count: 1 } });
      assert.equal(res.body.summary.pendingSignups, 1);
    },
  },
  {
    method: 'POST',
    path: () => '/platform/billing/run',
    perms: ['platform.billing.manage_subscriptions'],
    check: (res) => {
      assert.equal(res.body.summary.alreadyRunning, false);
      assert.deepEqual(res.body.summary.failed, []);
    },
  },
  {
    method: 'GET',
    path: () => '/platform/billing/plans',
    perms: ['platform.billing.view'],
    check: (res) => assert.equal(res.body.plans.find((p) => p.key === 'growth').subscriberCount, 1),
  },
  {
    method: 'POST',
    path: () => '/platform/billing/plans',
    perms: ['platform.billing.manage_plans'],
    body: () => ({ key: 'pro', name: 'Pro', currency: 'AED', prices: { monthly: 900, quarterly: null, yearly: null } }),
    ok: 201,
  },
  { method: 'PATCH', path: () => '/platform/billing/plans/growth', perms: ['platform.billing.manage_plans'], body: () => ({ description: 'For growing fleets' }) },
  { method: 'POST', path: () => '/platform/billing/plans/growth/deactivate', perms: ['platform.billing.manage_plans'] },
  { method: 'POST', path: () => '/platform/billing/plans/growth/activate', perms: ['platform.billing.manage_plans'] },
  { method: 'GET', path: () => '/platform/billing/subscriptions?status=active&search=acm', perms: ['platform.billing.view'] },
  { method: 'GET', path: () => '/platform/billing/subscriptions/acme', perms: ['platform.billing.view'] },
  {
    method: 'POST',
    path: () => '/platform/billing/subscriptions',
    perms: ['platform.billing.manage_subscriptions'],
    body: () => ({ tenantKey: 'beta', planKey: 'growth', billingCycle: 'monthly' }),
    ok: 201,
  },
  {
    method: 'POST',
    path: () => '/platform/billing/subscriptions',
    perms: ['platform.billing.manage_subscriptions', 'platform.tenants.manage_modules', 'platform.tenants.edit'],
    body: () => ({
      tenantKey: 'beta', planKey: 'growth', billingCycle: 'monthly', applyPlanAccess: true,
    }),
    ok: 201,
    check: (res) => assert.deepEqual(res.body.access, { changed: [], roleSync: null }),
  },
  {
    method: 'POST',
    path: () => '/platform/billing/subscriptions/acme/issue-invoice',
    perms: ['platform.billing.manage_subscriptions'],
    check: (res) => assert.deepEqual([res.body.created, res.body.invoice.invoiceNo], [false, 'LF-2026-00001']),
  },
  { method: 'PATCH', path: () => '/platform/billing/subscriptions/acme', perms: ['platform.billing.manage_subscriptions'], body: () => ({ notes: 'Key account' }) },
  {
    method: 'POST',
    path: () => '/platform/billing/subscriptions/acme/change-plan',
    perms: ['platform.billing.manage_subscriptions'],
    body: () => ({ planKey: 'growth', billingCycle: 'yearly', when: 'renewal' }),
  },
  {
    method: 'DELETE',
    path: () => '/platform/billing/subscriptions/acme/pending-change',
    perms: ['platform.billing.manage_subscriptions'],
    prepare: () => subs.changePlan({
      tenantKey: 'acme', planKey: 'growth', billingCycle: 'yearly', when: 'renewal', actor: STAFF,
    }),
    check: (res) => assert.equal(res.body.changed, true),
  },
  { method: 'POST', path: () => '/platform/billing/subscriptions/acme/cancel', perms: ['platform.billing.manage_subscriptions'], body: () => ({ when: 'period_end' }) },
  {
    method: 'POST',
    path: () => '/platform/billing/subscriptions/acme/undo-cancel',
    perms: ['platform.billing.manage_subscriptions'],
    prepare: () => subs.cancelSubscription({ tenantKey: 'acme', when: 'period_end', actor: STAFF }),
    check: (res) => assert.equal(res.body.changed, true),
  },
  { method: 'GET', path: () => '/platform/billing/invoices?tenantKey=acme&status=open&page=1', perms: ['platform.billing.view'] },
  { method: 'GET', path: () => `/platform/billing/invoices/${ctx.invoiceId}`, perms: ['platform.billing.view'] },
  { method: 'GET', path: () => `/platform/billing/invoices/${ctx.invoiceId}/pdf`, perms: ['platform.billing.view'], pdf: true },
  { method: 'POST', path: () => `/platform/billing/invoices/${ctx.invoiceId}/void`, perms: ['platform.billing.manage_subscriptions'], body: () => ({ reason: 'Issued in error' }) },
  { method: 'POST', path: () => `/platform/billing/invoices/${ctx.invoiceId}/email`, perms: ['platform.billing.manage_subscriptions'] },
  {
    method: 'POST',
    path: () => `/platform/billing/invoices/${ctx.invoiceId}/payments`,
    perms: ['platform.billing.record_payments'],
    body: () => ({ amount: 100, method: 'bank_transfer', receivedAt: today(), reference: 'TT-1' }),
    ok: 201,
  },
  {
    method: 'POST',
    path: () => `/platform/billing/invoices/${ctx.invoiceId}/payments/${ctx.paymentId}/reverse`,
    perms: ['platform.billing.record_payments'],
    body: () => ({ reason: 'Bounced' }),
    prepare: async () => {
      const { payment } = await payments.recordPayment({
        invoiceId: ctx.invoiceId, amount: 50, method: 'cash', receivedAt: new Date(), actor: STAFF,
      });
      ctx.paymentId = String(payment._id);
    },
  },
  { method: 'GET', path: () => '/platform/billing/settings', perms: ['platform.billing.view'] },
  { method: 'PATCH', path: () => '/platform/billing/settings', perms: ['platform.billing.settings'], body: () => ({ invoiceFooter: 'Thank you.' }) },
  {
    method: 'GET',
    path: () => '/platform/billing/signups?status=pending',
    perms: ['platform.signups.review'],
    check: (res) => assert.deepEqual(res.body.signups.map((s) => s.requestId), ['web-1']),
  },
  {
    method: 'POST',
    path: () => `/platform/billing/signups/${ctx.signupId}/approve`,
    perms: ['platform.signups.review', 'platform.tenants.create', 'platform.billing.manage_subscriptions'],
    body: () => ({ discountPercent: 5 }),
    check: (res) => {
      assert.equal(res.body.tenantKey, 'gamma');
      assert.equal(res.body.subscription.discountPercent, 5);
      assert.equal(res.body.subscription.lock, undefined);
    },
  },
  {
    method: 'POST',
    path: () => `/platform/billing/signups/${ctx.signupId}/reject`,
    perms: ['platform.signups.review'],
    body: () => ({ reason: 'Duplicate' }),
    check: (res) => assert.equal(res.body.request.status, 'rejected'),
  },
  { method: 'GET', path: () => '/platform/signup-requests?status=pending', perms: ['platform.signups.review'] },
  { method: 'GET', path: () => `/platform/signup-requests/${ctx.signupId}`, perms: ['platform.signups.review'] },
  { method: 'POST', path: () => `/platform/signup-requests/${ctx.signupId}/reject`, perms: ['platform.signups.review'], body: () => ({ reason: 'Duplicate' }) },
  {
    method: 'POST',
    path: () => `/platform/signup-requests/${ctx.signupId}/approve`,
    perms: ['platform.signups.review', 'platform.tenants.create', 'platform.billing.manage_subscriptions'],
    body: () => ({
      key: 'gamma',
      name: 'Gamma Logistics',
      adminName: 'Gia',
      adminEmail: 'gia@gamma.ae',
      enabledModules: [],
      roleTemplateKeys: ['tenant_admin'],
      planKey: 'growth',
      billingCycle: 'monthly',
    }),
  },
];

describe('console billing routes: 401 / 403 / allowed with the permission', () => {
  for (const route of ROUTES) {
    const name = `${route.method} ${route.path.toString().match(/`?['`](\/[^'`]*)['`]/)?.[1] || ''}`;
    test(name, async () => {
      if (route.prepare) await route.prepare();
      const path = route.path();
      const body = route.body?.();

      const anonymous = await call(route.method, path, { body });
      assert.equal(anonymous.status, 401);
      assert.equal(anonymous.body.code, 'PLATFORM_AUTH_REQUIRED');

      const bySupport = await call(route.method, path, { body, as: support });
      assert.equal(bySupport.status, 403, 'Client Support keeps its defaults: no billing access');
      assert.equal(bySupport.body.code, 'PLATFORM_FORBIDDEN');

      // Every permission but one: still refused.
      for (const missing of route.perms) {
        const others = route.perms.filter((p) => p !== missing);
        const lacking = await call(route.method, path, { body, as: userWith(...(others.length ? others : ['platform.tenants.view'])) });
        assert.equal(lacking.status, 403, `without ${missing}`);
        assert.equal(lacking.body.requiredPermission, missing);
      }

      const allowed = await call(route.method, path, { body, as: userWith(...route.perms) });
      assert.equal(allowed.status, route.ok || 200, JSON.stringify(allowed.body));
      if (route.pdf) {
        assert.equal(allowed.type, 'application/pdf');
        assert.equal(allowed.body.subarray(0, 5).toString(), '%PDF-');
      } else {
        assert.equal(allowed.body.success, true);
      }
      route.check?.(allowed);
    });
  }

  // Every write (anything but GET), done by the Platform Owner on a fresh state.
  for (const route of ROUTES.filter((r) => r.method !== 'GET' && r.path.toString().includes('/billing/'))) {
    const name = `${route.method} ${route.path.toString().match(/`?['`](\/[^'`]*)['`]/)?.[1] || ''}`;
    test(`the Owner is allowed: ${name}`, async () => {
      if (route.prepare) await route.prepare();
      const res = await call(route.method, route.path(), { body: route.body?.(), as: owner });
      assert.equal(res.status, route.ok || 200, JSON.stringify(res.body));
      assert.equal(res.body.success, true);
    });
  }

  test('the Owner reaches every billing route', async () => {
    const res = await call('GET', '/platform/billing/subscriptions/acme', { as: owner });
    assert.equal(res.status, 200);
    assert.equal(res.body.subscription.tenantKey, 'acme');
    assert.equal(res.body.subscription.lock, undefined, 'the job\'s lock is not shown');
    assert.equal(res.body.invoices.length, 1);
    assert.equal(res.body.balance, 577.5);
    assert.equal(res.body.tenant.name, 'Acme LLC');
  });

  test('POST /billing/run while a run is in progress here: 409 BILLING_JOB_RUNNING', async () => {
    const billingJob = require('../src/platform/billing/billingJob');
    const real = billingJob.runBillingCycle;
    billingJob.runBillingCycle = async () => ({ alreadyRunning: true });
    try {
      const res = await call('POST', '/platform/billing/run', { as: owner });
      assert.deepEqual([res.status, res.body.code], [409, 'BILLING_JOB_RUNNING']);
    } finally {
      billingJob.runBillingCycle = real;
    }
  });

  test('service errors keep their status and code', async () => {
    const dup = await call('POST', '/platform/billing/subscriptions', {
      as: owner, body: { tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly' },
    });
    assert.deepEqual([dup.status, dup.body.code], [409, 'SUBSCRIPTION_EXISTS']);
    const missing = await call('GET', '/platform/billing/invoices/not-an-id', { as: owner });
    assert.deepEqual([missing.status, missing.body.code], [404, 'NOT_FOUND']);
    const over = await call('POST', `/platform/billing/invoices/${ctx.invoiceId}/payments`, {
      as: owner, body: { amount: 1000, method: 'cash', receivedAt: today() },
    });
    assert.deepEqual([over.status, over.body.code, over.body.balance], [409, 'OVERPAYMENT', 577.5]);
    const unknown = await call('POST', '/platform/billing/subscriptions', { as: owner, body: { tenantKey: 'beta', price: 1 } });
    assert.equal(unknown.status, 400);
  });

  test('invoice list filters: status, overdue, company, paging', async () => {
    const all = await call('GET', '/platform/billing/invoices', { as: owner });
    assert.deepEqual([all.body.total, all.body.page, all.body.invoices[0].tenantKey], [1, 1, 'acme']);
    const overdue = await call('GET', '/platform/billing/invoices?overdue=true', { as: owner });
    assert.equal(overdue.body.total, 0, 'issued today: not overdue yet');
    invoicesOf('acme')[0].dueDate = new Date(Date.now() - 3 * 86400000);
    const late = await call('GET', '/platform/billing/invoices?overdue=true', { as: owner });
    assert.deepEqual([late.body.total, late.body.invoices[0].overdue], [1, true]);
    const paidOnly = await call('GET', '/platform/billing/invoices?status=paid', { as: owner });
    assert.equal(paidOnly.body.total, 0);
    const other = await call('GET', '/platform/billing/invoices?tenantKey=beta', { as: owner });
    assert.equal(other.body.total, 0);
    const bad = await call('GET', '/platform/billing/invoices?status=late', { as: owner });
    assert.equal(bad.status, 400);
    const asStatus = await call('GET', '/platform/billing/invoices?status=overdue', { as: owner });
    assert.equal(asStatus.body.total, 1);
    const unpaid = await call('GET', '/platform/billing/invoices?status=unpaid&search=acme%20llc', { as: owner });
    assert.equal(unpaid.body.total, 1);
    const day = new Date().toISOString().slice(0, 10);
    const sameDay = await call('GET', `/platform/billing/invoices?from=${day}&to=${day}`, { as: owner });
    assert.equal(sameDay.body.total, 1);
    const badDate = await call('GET', '/platform/billing/invoices?from=soon', { as: owner });
    assert.equal(badDate.status, 400);
  });

  test('subscription list: search by company name, status filter', async () => {
    const byName = await call('GET', '/platform/billing/subscriptions?search=acme%20llc', { as: owner });
    assert.deepEqual(byName.body.subscriptions.map((s) => s.tenantKey), ['acme']);
    assert.equal(byName.body.subscriptions[0].tenant.name, 'Acme LLC');
    const none = await call('GET', '/platform/billing/subscriptions?status=trialing', { as: owner });
    assert.equal(none.body.subscriptions.length, 0);
    const regexy = await call('GET', '/platform/billing/subscriptions?search=.*', { as: owner });
    assert.equal(regexy.body.subscriptions.length, 0, 'search is literal text');
  });
});

// ── Website routes ──

describe('public website routes (X-Signup-Key)', () => {
  const KEY = 'website-shared-secret-0123456789abcdef';
  const signupBody = {
    requestId: 'web-42',
    company: { name: 'Delta Couriers', desiredKey: 'delta' },
    admin: { name: 'Dana', email: 'Dana@Delta.ae' },
    planKey: 'growth',
    billingCycle: 'monthly',
  };
  const PUBLIC = [
    ['GET', '/platform/public/plans'],
    ['GET', '/platform/public/key-availability?key=delta'],
    ['POST', '/platform/public/signup-requests', signupBody],
  ];

  test('404 for every route while SIGNUP_API_KEY is unset, even with a key', async () => {
    delete process.env.SIGNUP_API_KEY;
    for (const [method, path, body] of PUBLIC) {
      const res = await call(method, path, { body, headers: { 'x-signup-key': KEY } });
      assert.equal(res.status, 404, path);
    }
    assert.equal(platform.SignupRequest.docs.length, 1, 'nothing stored');
  });

  test('401 without the key or with a wrong one (no platform token needed or accepted instead)', async () => {
    process.env.SIGNUP_API_KEY = KEY;
    try {
      for (const [method, path, body] of PUBLIC) {
        for (const headers of [{}, { 'x-signup-key': 'wrong' }, { 'x-signup-key': `${KEY}x` }]) {
          const res = await call(method, path, { body, headers });
          assert.equal(res.status, 401, `${path} ${JSON.stringify(headers)}`);
          assert.equal(res.body.code, 'SIGNUP_KEY_INVALID');
        }
        const withStaffToken = await call(method, path, { body, as: owner });
        assert.equal(withStaffToken.status, 401);
      }
      assert.equal(platform.SignupRequest.docs.length, 1, 'nothing stored');
    } finally {
      delete process.env.SIGNUP_API_KEY;
    }
  });

  test('with the key: plans, key availability, sign-up', async () => {
    process.env.SIGNUP_API_KEY = KEY;
    try {
      const headers = { 'x-signup-key': KEY };
      addPlan({ key: 'hidden', name: 'Hidden', isPublic: false });
      const plans = await call('GET', '/platform/public/plans', { headers });
      assert.equal(plans.status, 200);
      assert.deepEqual(plans.body.plans.map((p) => p.key), ['growth']);

      const free = await call('GET', '/platform/public/key-availability?key=Delta', { headers });
      assert.deepEqual(free.body, {
        success: true, key: 'delta', available: true, reason: null, message: '',
      });

      const created = await call('POST', '/platform/public/signup-requests', { headers, body: signupBody });
      assert.equal(created.status, 201);
      assert.deepEqual(Object.keys(created.body).sort(), ['id', 'status', 'success']);
      assert.equal(created.body.status, 'pending');

      const unknownPath = await call('GET', '/platform/public/nope', { headers });
      assert.equal(unknownPath.status, 404);
    } finally {
      delete process.env.SIGNUP_API_KEY;
    }
  });
});

// ── Company app ──

describe('company subscription routes (/api/subscription)', () => {
  const companyToken = (tenantKey, permissions) => {
    const id = new ObjectId();
    companyUsers.set(String(id), {
      _id: id,
      isActive: true,
      roleId: { _id: new ObjectId(), permissions, isActive: true },
      permissionOverrides: [],
      loadRole: async function loadRole() { return this; },
    });
    return jwt.sign({ id: String(id), tid: tenantKey }, process.env.JWT_SECRET, { audience: TENANT_TOKEN_AUDIENCE });
  };
  const get = (tenantKey, path, token) => call('GET', `/subscription${path}`, {
    headers: { 'x-tenant': tenantKey, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });

  test('needs a company token and settings.manage', async () => {
    assert.equal((await get('acme', '')).status, 401);
    const viewer = companyToken('acme', ['drivers.view']);
    const refused = await get('acme', '', viewer);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.requiredPermission, 'settings.manage');
    const otherCompany = companyToken('beta', ['settings.manage']);
    assert.equal((await get('acme', '', otherCompany)).status, 401, 'a token of another company');
    const staffToken = signPlatformToken(owner);
    assert.equal((await get('acme', '', staffToken)).status, 401, 'a platform token');
  });

  test('{ subscription: null } for a company without one', async () => {
    const res = await get('beta', '', companyToken('beta', ['settings.manage']));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { success: true, data: { subscription: null } });
  });

  test('its own subscription and invoices, without payment internals or staff notes', async () => {
    subOf('acme').notes = 'Owner is a friend of the CEO';
    subOf('acme').pendingChange = { planKey: 'growth', billingCycle: 'yearly', requestedAt: new Date() };
    await payments.recordPayment({
      invoiceId: ctx.invoiceId, amount: 77.5, method: 'cash', receivedAt: new Date(), reference: 'R-9', actor: STAFF,
    });
    const res = await get('acme', '', companyToken('acme', ['settings.manage']));
    assert.equal(res.status, 200);
    const { subscription, invoices } = res.body.data;
    assert.equal(subscription.planName, 'Growth');
    assert.equal(subscription.status, 'active');
    assert.deepEqual(subscription.pendingChange.billingCycle, 'yearly');
    for (const hidden of ['notes', 'lock', 'suspendedForNonPayment', 'tenantKey', '_id']) {
      assert.ok(!(hidden in subscription), `${hidden} is not shown`);
    }
    assert.equal(invoices.length, 1);
    assert.deepEqual(
      [invoices[0].invoiceNo, invoices[0].total, invoices[0].amountPaid, invoices[0].balance],
      [`LF-${new Date().getUTCFullYear()}-00001`, 577.5, 77.5, 500]
    );
    assert.ok(!('payments' in invoices[0]));
    assert.ok(!JSON.stringify(res.body).includes('R-9'), 'no payment references');
    assert.equal(subscription.nextInvoiceDate, subOf('acme').currentPeriodEnd.toISOString());
    assert.deepEqual(res.body.data.bank, {
      accountName: 'LogiForce Technologies FZ-LLC', bankName: 'Emirates NBD', accountNo: '1010101010', iban: 'AE070331234567890123456', swift: 'EBILAEAD',
    });
  });

  test('no next invoice date once set to end at the period end', async () => {
    subOf('acme').cancelAtPeriodEnd = true;
    const res = await get('acme', '', companyToken('acme', ['settings.manage']));
    assert.equal(res.body.data.subscription.nextInvoiceDate, null);
  });

  test('voided invoices are neither listed nor downloadable', async () => {
    await invoiceService.voidInvoice({ invoiceId: ctx.invoiceId, reason: 'Issued by mistake', actor: STAFF });
    const token = companyToken('acme', ['settings.manage']);
    const res = await get('acme', '', token);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.invoices, []);
    assert.ok(!JSON.stringify(res.body).includes('Issued by mistake'));
    const pdf = await get('acme', `/invoices/${ctx.invoiceId}/pdf`, token);
    assert.equal(pdf.status, 404);
  });

  test('reads only: nothing in the platform database changes', async () => {
    const before = JSON.stringify([platform.TenantSubscription.docs, platform.SubscriptionInvoice.docs, platform.BillingSettings.docs]);
    const token = companyToken('acme', ['settings.manage']);
    await get('acme', '', token);
    await get('acme', `/invoices/${ctx.invoiceId}/pdf`, token);
    assert.equal(JSON.stringify([platform.TenantSubscription.docs, platform.SubscriptionInvoice.docs, platform.BillingSettings.docs]), before);
  });

  test('its own invoice PDF; another company\'s invoice is 404', async () => {
    const pdf = await get('acme', `/invoices/${ctx.invoiceId}/pdf`, companyToken('acme', ['settings.manage']));
    assert.equal(pdf.status, 200);
    assert.equal(pdf.type, 'application/pdf');
    assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');

    const foreign = await get('beta', `/invoices/${ctx.invoiceId}/pdf`, companyToken('beta', ['settings.manage']));
    assert.equal(foreign.status, 404);
    assert.deepEqual(foreign.body, { success: false, message: 'Invoice not found' });
    const junk = await get('acme', '/invoices/not-an-id/pdf', companyToken('acme', ['settings.manage']));
    assert.equal(junk.status, 404);
    const refused = await get('acme', `/invoices/${ctx.invoiceId}/pdf`, companyToken('acme', ['drivers.view']));
    assert.equal(refused.status, 403);
  });
});
