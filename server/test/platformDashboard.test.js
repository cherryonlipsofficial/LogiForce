/**
 * The platform dashboard (/api/platform/dashboard/*).  npm test
 *
 *   access     each section answers 200 or 403 by the caller's platform role, exactly as
 *              the matrix says; 401 without a token or with a company token; editing a
 *              role changes what the API returns, with no code change
 *   fields     Companies and Usage hold no money key at any depth; Usage holds no name or
 *              email from a company database
 *   usage      only active companies' databases are opened; one that fails or hangs is
 *              "couldn't read" and the rest still come back; flags; the cache
 *   finance    per currency; void invoices and reversed payments left out; aging edges;
 *              MRR equal to billingSummary's
 *   activity   no before / after; billing entries only with platform.billing.view
 *
 * No MongoDB: platform models from test/helpers/billingFixture.js (fakeDb), company
 * databases are in-memory fakes here.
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
const { makeModel, clone } = require('./helpers/fakeDb');
const { systemRoleDocs, platformUserDoc } = require('./helpers/platformRoles');

const connectionManager = require('../src/config/connectionManager');
const logger = require('../src/utils/logger');
const { signPlatformToken } = require('../src/platform/services/platformAuth.service');
const { TENANT_TOKEN_AUDIENCE } = require('../src/modules/shared/auth.service');
const { SYSTEM_PLATFORM_ROLES, PLATFORM_PERMISSIONS, platformRolePermissions } = require('../src/config/platformPermissions');
const dashboard = require('../src/platform/services/platformDashboard.service');
const {
  financeDashboard, daysPastDue, agingBucket,
} = require('../src/platform/billing/billingDashboard.service');
const { billingSummary } = require('../src/platform/billing/billingSubscriptions.service');
const { addDays, startOfUtcDay } = require('../src/platform/billing/billingMath');

const { platform } = fx;
const { ObjectId } = mongoose.Types;

const NOW = new Date('2026-12-04T10:00:00.000Z');
const TODAY = startOfUtcDay(NOW);
const daysAgo = (n) => addDays(TODAY, -n);

// ── Company databases ──

const companyDbs = new Map(); // dbName → { User, Role, Client, Supplier, Driver }
const behaviour = new Map(); // dbName → 'fail' | 'hang'
const opened = [];
connectionManager.getConnectionForTenant = async (tenantConfig) => {
  opened.push(tenantConfig.dbName);
  const how = behaviour.get(tenantConfig.dbName);
  if (how === 'fail') throw new Error('connect ECONNREFUSED mongodb://admin:s3cret@db.internal:27017/x');
  if (how === 'hang') return new Promise(() => {});
  if (!companyDbs.has(tenantConfig.dbName)) throw new Error(`no database ${tenantConfig.dbName}`);
  return { models: companyDbs.get(tenantConfig.dbName) };
};

const SECRET_NAMES = ['Zayd Secret', 'secret.driver@corp.ae', 'Hidden Client LLC', 'Quiet Supplier FZE', 'admin.person@acme.ae'];

/** A company with its own database of users, drivers, clients and suppliers. */
const addCompany = (key, {
  status = 'active', maxUsers = null, users = 3, admins = [{ lastLogin: daysAgo(2) }], lastLogin = daysAgo(1),
  drivers = 4, clients = 2, suppliers = 1, createdAt = daysAgo(40), modules = ['Drivers'], extra = {},
} = {}) => {
  const dbName = `logiforce_${key.replace(/-/g, '_')}`;
  platform.Tenant.docs.push({
    _id: new ObjectId(),
    key,
    name: `${key[0].toUpperCase()}${key.slice(1)} Co`,
    dbName,
    status,
    enabledModules: modules,
    roleTemplateKeys: [],
    limits: { maxUsers },
    contact: { name: '', email: `contact@${key}.ae`, phone: '' },
    adminEmail: `admin@${key}.ae`,
    createdAt,
    updatedAt: createdAt,
    provisioning: { startedAt: null },
    provisioningError: null,
    ...extra,
  });
  const adminRole = { _id: new ObjectId(), templateKey: 'tenant_admin', name: 'Admin' };
  const userRole = { _id: new ObjectId(), templateKey: 'manager', name: 'Manager' };
  const userDocs = [
    ...admins.map((a, i) => ({
      _id: new ObjectId(), name: SECRET_NAMES[4], email: `a${i}.${SECRET_NAMES[4]}`, roleId: adminRole._id, isActive: true, ...a,
    })),
    ...Array.from({ length: users }, (_, i) => ({
      _id: new ObjectId(), name: SECRET_NAMES[0], email: `u${i}@${key}.ae`, roleId: userRole._id, isActive: true, lastLogin: i === 0 ? lastLogin : null,
    })),
    { _id: new ObjectId(), name: 'Gone', email: `gone@${key}.ae`, roleId: userRole._id, isActive: false, lastLogin: daysAgo(400) },
  ];
  companyDbs.set(dbName, {
    User: makeModel(userDocs),
    Role: makeModel([adminRole, userRole]),
    Driver: makeModel([
      ...Array.from({ length: drivers }, () => ({ _id: new ObjectId(), name: SECRET_NAMES[1], status: 'active' })),
      { _id: new ObjectId(), name: 'Left', status: 'resigned' },
    ]),
    Client: makeModel([
      ...Array.from({ length: clients }, () => ({ _id: new ObjectId(), name: SECRET_NAMES[2], isActive: true })),
      { _id: new ObjectId(), name: 'Old client', isActive: false },
    ]),
    Supplier: makeModel([
      ...Array.from({ length: suppliers }, () => ({ _id: new ObjectId(), name: SECRET_NAMES[3], isActive: true })),
      { _id: new ObjectId(), name: 'Old supplier', isActive: false },
    ]),
  });
  return dbName;
};

// ── Billing documents ──

const addSub = (tenantKey, fields = {}) => {
  const doc = {
    _id: new ObjectId(),
    tenantKey,
    planKey: 'growth',
    planName: 'Growth',
    billingCycle: 'monthly',
    pricing: { currency: 'AED', basePrice: 500, perDriverPrice: 0, includedDrivers: 0 },
    discountPercent: 0,
    status: 'active',
    startedAt: daysAgo(100),
    trialEndsAt: null,
    currentPeriodStart: daysAgo(3),
    currentPeriodEnd: addDays(TODAY, 28),
    nextBillingAt: addDays(TODAY, 28),
    cancelAtPeriodEnd: false,
    cancelledAt: null,
    pendingChange: null,
    billingContact: { name: `${tenantKey} billing`, email: `billing@${tenantKey}.ae` },
    suspendedForNonPayment: false,
    ...fields,
  };
  platform.TenantSubscription.docs.push(doc);
  return doc;
};

let invoiceSeq = 0;
const addInvoice = (tenantKey, fields = {}) => {
  invoiceSeq += 1;
  const doc = {
    _id: new ObjectId(),
    invoiceNo: `LF-2026-${String(invoiceSeq).padStart(5, '0')}`,
    tenantKey,
    subscriptionId: new ObjectId(),
    currency: 'AED',
    billTo: { companyName: `${tenantKey.toUpperCase()} Trading LLC`, email: `billing@${tenantKey}.ae` },
    activeDrivers: null,
    subtotal: 100,
    vatAmount: 5,
    total: 105,
    amountPaid: 0,
    status: 'open',
    issueDate: TODAY,
    dueDate: addDays(TODAY, 7),
    paidAt: null,
    payments: [],
    emailError: null,
    ...fields,
  };
  platform.SubscriptionInvoice.docs.push(doc);
  return doc;
};

const payment = (amount, receivedAt, fields = {}) => ({
  _id: new ObjectId(), amount, method: 'bank_transfer', receivedAt, reversedAt: null, ...fields,
});

// ── Platform users ──

let owner;
let finance;
let support;
const reset = () => {
  fx.resetPlatform();
  dashboard.clearUsageCache();
  companyDbs.clear();
  behaviour.clear();
  opened.length = 0;
  invoiceSeq = 0;
  owner = platformUserDoc('platform_owner', { email: 'owner@platform.test', passwordHash: 'x' });
  finance = platformUserDoc('platform_finance', { email: 'finance@platform.test', passwordHash: 'x' });
  support = platformUserDoc('platform_support', { email: 'support@platform.test', passwordHash: 'x' });
  platform.PlatformRole = makeModel(systemRoleDocs(), { unique: ['key'] });
  platform.PlatformUser = makeModel([
    owner, finance, support,
    platformUserDoc('platform_support', { email: 'invited@platform.test', passwordHash: null, createdAt: daysAgo(1) }),
    platformUserDoc('platform_support', { email: 'left@platform.test', passwordHash: 'x', isActive: false }),
  ], { unique: ['email'] });
  platform.PlatformAuditLog = makeModel([]);
  platform.PlatformAuditLog.record = async ({ req, ...entry }) => {
    platform.PlatformAuditLog.docs.push({ _id: new ObjectId(), createdAt: new Date(), ...clone(entry) });
  };
};

// ── Server ──

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform', require('../src/platform/platform.routes'));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/platform/dashboard`;
});
after(() => new Promise((resolve) => server.close(resolve)));

const warnings = [];
let restoreLogs;
before(() => {
  restoreLogs = fx.quietLogs();
  logger.warn = (msg) => warnings.push(String(msg));
});
after(() => restoreLogs());
beforeEach(() => {
  reset();
  warnings.length = 0;
});

const get = async (path, { as, token } = {}) => {
  const headers = {};
  const t = token ?? (as ? signPlatformToken(as) : null);
  if (t) headers.authorization = `Bearer ${t}`;
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: await res.json().catch(() => null) };
};

/** Every key at any depth of `value`. */
const allKeys = (value, out = []) => {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      allKeys(v, out);
    }
  }
  return out;
};
const MONEY_KEY = /^(amount|total|balance|price|mrr|arr|currency|currencies|discount|vat|tax|subtotal|revenue)$|amount|balance|price|pricing|currenc|discount|vat|subtotal|mrr|paid|invoice|revenue|outstanding|overdue|collected|monthlyrecurring/i;
const moneyKeys = (body) => allKeys(body).filter((k) => MONEY_KEY.test(k));

// ── Access ──

describe('access', () => {
  const MATRIX = {
    companies: { owner: 200, finance: 403, support: 200 },
    usage: { owner: 200, finance: 403, support: 200 },
    finance: { owner: 200, finance: 200, support: 403 },
    signups: { owner: 200, finance: 403, support: 403 },
    activity: { owner: 200, finance: 403, support: 200 },
    team: { owner: 200, finance: 403, support: 403 },
  };

  test('each role gets exactly what the matrix says', async () => {
    addCompany('acme');
    const users = { owner, finance, support };
    for (const [section, expected] of Object.entries(MATRIX)) {
      for (const [who, status] of Object.entries(expected)) {
        // eslint-disable-next-line no-await-in-loop
        const res = await get(`/${section}`, { as: users[who] });
        assert.equal(res.status, status, `${who} → /${section}`);
        if (status === 200) assert.equal(res.body.success, true);
        else assert.equal(res.body.code, 'PLATFORM_FORBIDDEN');
      }
    }
  });

  test('no token, or a company token, is 401 on every section', async () => {
    const companyToken = jwt.sign({ id: String(new ObjectId()), tid: 'acme' }, process.env.JWT_SECRET, { audience: TENANT_TOKEN_AUDIENCE });
    for (const section of Object.keys(MATRIX)) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await get(`/${section}`)).status, 401, `/${section} without a token`);
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await get(`/${section}`, { token: companyToken })).status, 401, `/${section} with a company token`);
    }
  });

  test('the Owner holds platform.tenants.usage with no other code change', () => {
    assert.ok(PLATFORM_PERMISSIONS['platform.tenants.usage']);
    assert.equal(PLATFORM_PERMISSIONS['platform.tenants.usage'].group, 'Companies');
    assert.ok(platformRolePermissions({ key: 'platform_owner', permissions: [] }).includes('platform.tenants.usage'));
    assert.ok(SYSTEM_PLATFORM_ROLES.platform_support.permissions.includes('platform.tenants.usage'));
    assert.ok(!SYSTEM_PLATFORM_ROLES.platform_finance.permissions.includes('platform.tenants.usage'));
    assert.ok(!SYSTEM_PLATFORM_ROLES.platform_finance.permissions.includes('platform.tenants.view'));
  });

  test('editing a role changes what the API returns, with no code change', async () => {
    const supportRole = platform.PlatformRole.docs.find((r) => r.key === 'platform_support');
    supportRole.permissions = supportRole.permissions.filter((k) => k !== 'platform.tenants.usage');
    assert.equal((await get('/usage', { as: support })).status, 403);
    supportRole.permissions.push('platform.billing.view');
    assert.equal((await get('/finance', { as: support })).status, 200);
    const financeRole = platform.PlatformRole.docs.find((r) => r.key === 'platform_finance');
    financeRole.permissions = [];
    assert.equal((await get('/finance', { as: finance })).status, 403);
  });
});

// ── Field level ──

describe('Companies and Usage hold no money and nothing from company databases', () => {
  const seed = () => {
    addCompany('acme', { maxUsers: 5 });
    addCompany('beta');
    addCompany('gamma', { status: 'suspended' });
    addSub('acme', { discountPercent: 10, pricing: { currency: 'AED', basePrice: 900, perDriverPrice: 5, includedDrivers: 2 } });
    addSub('gamma', { status: 'past_due', suspendedForNonPayment: true });
    addInvoice('acme', { total: 945, amountPaid: 100 });
  };

  test('Companies: no money key, standing as a label', async () => {
    seed();
    const res = await get('/companies', { as: support });
    assert.equal(res.status, 200);
    assert.deepEqual(moneyKeys(res.body), []);
    assert.deepEqual(res.body.counts, { provisioning: 0, active: 2, suspended: 1, archived: 0, all: 3 });
    const gamma = res.body.attention.suspended.find((t) => t.key === 'gamma');
    assert.deepEqual(gamma.subscription, { standing: 'past_due', suspendedForNonPayment: true });
    assert.equal(res.body.newest.find((t) => t.key === 'beta').subscription.standing, 'none');
    assert.equal(res.body.standing.suspendedForNonPayment, 1);
    assert.ok(!JSON.stringify(res.body).includes('945'));
  });

  test('Usage: no money key, no name or email from a company database', async () => {
    seed();
    const res = await get('/usage', { as: support });
    assert.equal(res.status, 200);
    assert.deepEqual(moneyKeys(res.body), []);
    const text = JSON.stringify(res.body);
    for (const secret of SECRET_NAMES) assert.ok(!text.includes(secret), secret);
    assert.ok(!text.includes('@'), 'no email at all');
    assert.deepEqual(res.body.rows.map((r) => r.key), ['acme', 'beta']);
  });
});

// ── Companies ──

describe('Companies section', () => {
  test('counts, new per month, attention, adoption without core modules, newest', async () => {
    addCompany('acme', { createdAt: new Date('2026-12-02T08:00:00Z'), modules: ['Drivers', 'Users'] });
    addCompany('beta', { createdAt: new Date('2026-11-15T08:00:00Z'), modules: ['Drivers', 'Salary'] });
    addCompany('broken', {
      status: 'provisioning',
      createdAt: new Date('2026-11-20T08:00:00Z'),
      extra: { provisioning: { startedAt: daysAgo(1) }, provisioningError: { step: 'database', message: 'failed at mongodb://u:p@h/db', at: daysAgo(1) } },
    });
    addCompany('slow', {
      status: 'provisioning',
      createdAt: new Date('2025-10-01T08:00:00Z'),
      extra: { provisioning: { startedAt: new Date(NOW.getTime() - 2 * 3600 * 1000) } },
    });
    addCompany('fresh', { status: 'provisioning', createdAt: new Date('2026-12-03T09:00:00Z'), extra: { provisioning: { startedAt: new Date(NOW.getTime() - 10 * 60 * 1000) } } });
    const res = await dashboard.companiesDashboard({ now: NOW });
    assert.equal(res.newThisMonth, 2);
    assert.equal(res.newLastMonth, 2);
    assert.equal(res.newPerMonth.length, 12);
    assert.equal(res.newPerMonth.at(-1).month, '2026-12');
    assert.equal(res.newPerMonth.at(-1).count, 2);
    assert.equal(res.newPerMonth.find((m) => m.month === '2025-10'), undefined, 'older than 12 months');
    assert.deepEqual(res.attention.provisioningFailed.map((t) => t.key), ['broken']);
    assert.ok(!res.attention.provisioningFailed[0].error.message.includes('u:p@'), 'URI redacted');
    assert.deepEqual(res.attention.provisioningStuck.map((t) => t.key), ['slow']);
    assert.ok(!res.moduleAdoption.some((m) => m.module === 'Users'), 'core modules are left out');
    assert.equal(res.moduleAdoption.find((m) => m.module === 'Drivers').companies, 2);
    assert.equal(res.moduleAdoption.find((m) => m.module === 'Salary').companies, 1);
    assert.equal(res.newest[0].key, 'fresh');
    assert.equal(res.newest[0].url, 'https://fresh.logiforce.test');
    assert.equal(res.newest.length, 5);
  });
});

// ── Usage ──

describe('Usage section', () => {
  test('opens only active companies; counts; flags; totals', async () => {
    addCompany('acme', { maxUsers: 5, users: 3, admins: [{ lastLogin: daysAgo(2) }] }); // 4 active users of 5
    addCompany('beta', { users: 2, admins: [{ lastLogin: null }], lastLogin: daysAgo(45) });
    for (const status of ['provisioning', 'suspended', 'archived']) addCompany(`x-${status}`, { status });
    const res = await dashboard.usageDashboard({ now: NOW });
    assert.deepEqual([...new Set(opened)].sort(), ['logiforce_acme', 'logiforce_beta']);
    const acme = res.rows.find((r) => r.key === 'acme');
    assert.deepEqual(acme.users, { active: 4, limit: 5 });
    assert.equal(acme.drivers, 4);
    assert.equal(acme.clients, 2);
    assert.equal(acme.suppliers, 1);
    assert.equal(acme.lastSignInAt.getTime(), daysAgo(1).getTime());
    assert.deepEqual(acme.admins, { active: 1, neverSignedIn: 0, everSignedIn: true });
    assert.deepEqual(acme.flags, ['near_user_limit']);
    const beta = res.rows.find((r) => r.key === 'beta');
    assert.equal(beta.users.limit, null);
    assert.deepEqual(beta.admins, { active: 1, neverSignedIn: 1, everSignedIn: false });
    assert.deepEqual(beta.flags, ['no_recent_sign_in', 'admin_never_signed_in']);
    assert.deepEqual(res.totals, {
      companies: 2, unreadable: 0, users: 7, drivers: 8, clients: 4, suppliers: 2,
    });
  });

  test('a company that fails or hangs is "couldn\'t read"; the others still come back', async () => {
    addCompany('acme');
    behaviour.set(addCompany('down'), 'fail');
    behaviour.set(addCompany('slow'), 'hang');
    const res = await dashboard.usageDashboard({ now: NOW, timeoutMs: 30 });
    const by = Object.fromEntries(res.rows.map((r) => [r.key, r]));
    assert.equal(by.acme.readable, true);
    for (const key of ['down', 'slow']) {
      assert.equal(by[key].readable, false, key);
      assert.deepEqual(by[key].flags, ['unreadable']);
      assert.equal(by[key].drivers, null);
    }
    assert.equal(res.totals.unreadable, 2);
    assert.equal(res.totals.drivers, 4);
    assert.ok(warnings.length >= 2);
    assert.ok(warnings.every((w) => !w.includes('s3cret')), 'no URI in the log');
    assert.ok(!JSON.stringify(res).includes('mongodb'), 'no URI in the response');
  });

  test('reads at most 5 companies at a time', async () => {
    // Every company hangs: the first 5 are opened, the rest wait until those time out.
    for (let i = 0; i < 12; i += 1) behaviour.set(addCompany(`co-${i}`), 'hang');
    const pending = dashboard.usageDashboard({ now: NOW, timeoutMs: 60 });
    await new Promise((r) => { setTimeout(r, 25); });
    assert.equal(new Set(opened).size, 5);
    const res = await pending;
    assert.equal(new Set(opened).size, 12);
    assert.equal(res.rows.length, 12);
    assert.ok(res.rows.every((r) => !r.readable));
  });

  test('cached for every caller; ?refresh=1 reads again', async () => {
    addCompany('acme');
    const first = await get('/usage', { as: owner });
    assert.equal(first.body.cached, false);
    const opens = opened.length;
    const second = await get('/usage', { as: support });
    assert.equal(second.body.cached, true);
    assert.equal(second.body.generatedAt, first.body.generatedAt);
    assert.equal(opened.length, opens, 'no database opened from the cache');
    const fresh = await get('/usage?refresh=1', { as: support });
    assert.equal(fresh.body.cached, false);
    assert.ok(opened.length > opens);
  });
});

// ── Finance ──

describe('Revenue & billing section', () => {
  test('aging buckets at their edges (whole UTC days)', () => {
    const late = (n) => daysPastDue(daysAgo(n), NOW);
    assert.equal(late(0), 0);
    assert.equal(agingBucket(late(0)), 'notDue');
    assert.equal(agingBucket(daysPastDue(addDays(TODAY, 5), NOW)), 'notDue');
    assert.equal(agingBucket(late(1)), 'd1_30');
    assert.equal(agingBucket(late(30)), 'd1_30');
    assert.equal(agingBucket(late(31)), 'd31_60');
    assert.equal(agingBucket(late(60)), 'd31_60');
    assert.equal(agingBucket(late(61)), 'd61_90');
    assert.equal(agingBucket(late(90)), 'd61_90');
    assert.equal(agingBucket(late(91)), 'd90plus');
    // Late in the UTC day is still the same day.
    assert.equal(daysPastDue(TODAY, new Date('2026-12-04T23:59:59.999Z')), 0);
  });

  test('aging, overdue and most overdue from open invoices', async () => {
    for (const n of [0, 1, 30, 31, 90, 91]) addInvoice(`t${n}`, { total: 100, dueDate: daysAgo(n), issueDate: daysAgo(n + 7) });
    addInvoice('usd', { currency: 'USD', total: 40, amountPaid: 10, dueDate: daysAgo(5), issueDate: daysAgo(12) });
    addInvoice('void', { status: 'void', total: 999, dueDate: daysAgo(200), issueDate: daysAgo(207) });
    const res = await financeDashboard({ now: NOW });
    assert.deepEqual(res.aging, {
      notDue: { AED: { amount: 100, count: 1 } },
      d1_30: { AED: { amount: 200, count: 2 }, USD: { amount: 30, count: 1 } },
      d31_60: { AED: { amount: 100, count: 1 } },
      d61_90: { AED: { amount: 100, count: 1 } },
      d90plus: { AED: { amount: 100, count: 1 } },
    });
    assert.deepEqual(res.kpis.outstanding.thisMonth, { AED: { amount: 600, count: 6 }, USD: { amount: 30, count: 1 } });
    assert.deepEqual(res.kpis.overdue.thisMonth, { AED: { amount: 500, count: 5 }, USD: { amount: 30, count: 1 } });
    assert.deepEqual(res.mostOverdue.map((r) => [r.tenantKey, r.daysOverdue]), [
      ['t91', 91], ['t90', 90], ['t31', 31], ['t30', 30], ['usd', 5], ['t1', 1],
    ]);
    assert.equal(res.mostOverdue[0].companyName, 'T91 Trading LLC');
    assert.ok(!res.mostOverdue.some((r) => r.tenantKey === 'void'));
  });

  test('invoiced and collected per currency; void invoices and reversed payments left out', async () => {
    addInvoice('acme', {
      total: 577.5, vatAmount: 27.5, amountPaid: 200, issueDate: new Date('2026-12-01T00:00:00Z'), dueDate: new Date('2026-12-08T00:00:00Z'),
      payments: [payment(200, new Date('2026-12-02T00:00:00Z')), payment(100, new Date('2026-12-03T00:00:00Z'), { reversedAt: new Date('2026-12-03T12:00:00Z') })],
    });
    addInvoice('beta', {
      total: 315, vatAmount: 15, amountPaid: 315, status: 'paid', issueDate: new Date('2026-11-10T00:00:00Z'), dueDate: new Date('2026-11-17T00:00:00Z'),
      paidAt: new Date('2026-11-20T00:00:00Z'), payments: [payment(315, new Date('2026-11-20T00:00:00Z'))],
    });
    addInvoice('usd', {
      currency: 'USD', total: 105, vatAmount: 5, issueDate: new Date('2026-12-02T00:00:00Z'), dueDate: new Date('2026-12-09T00:00:00Z'),
    });
    addInvoice('gone', {
      status: 'void', total: 1050, vatAmount: 50, issueDate: new Date('2026-12-03T00:00:00Z'), dueDate: new Date('2026-12-10T00:00:00Z'), emailError: 'bounced',
    });
    addInvoice('mail', {
      total: 52.5, vatAmount: 2.5, issueDate: new Date('2026-07-01T00:00:00Z'), dueDate: new Date('2026-07-08T00:00:00Z'), emailError: 'Mailbox full',
    });
    const res = await financeDashboard({ now: NOW });
    assert.deepEqual(res.kpis.invoiced.thisMonth, { AED: { amount: 577.5, count: 1 }, USD: { amount: 105, count: 1 } });
    assert.deepEqual(res.kpis.invoiced.lastMonth, { AED: { amount: 315, count: 1 } });
    assert.deepEqual(res.kpis.collected.thisMonth, { AED: { amount: 200, count: 1 } });
    assert.deepEqual(res.kpis.collected.lastMonth, { AED: { amount: 315, count: 1 } });
    assert.equal(res.monthly.length, 12);
    assert.equal(res.monthly.at(-1).month, '2026-12');
    assert.deepEqual(res.monthly.find((m) => m.month === '2026-07').invoiced, { AED: { amount: 52.5, count: 1 } });
    assert.deepEqual(res.vatByQuarter.map((q) => q.quarter), ['2025-Q4', '2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']);
    assert.deepEqual(res.vatByQuarter.at(-1).vat, { AED: { amount: 42.5, count: 2 }, USD: { amount: 5, count: 1 } });
    assert.deepEqual(res.vatByQuarter.find((q) => q.quarter === '2026-Q3').vat, { AED: { amount: 2.5, count: 1 } });
    assert.deepEqual(res.emailFailures.rows.map((r) => r.tenantKey), ['mail']);
    assert.equal(res.emailFailures.count, 1);
    // At the end of November: beta was paid on 20 Nov, mail was open and overdue.
    assert.deepEqual(res.kpis.outstanding.lastMonth, { AED: { amount: 52.5, count: 1 } });
    assert.deepEqual(res.kpis.overdue.lastMonth, { AED: { amount: 52.5, count: 1 } });
  });

  test('a payment received this month counts towards last month\'s outstanding balance', async () => {
    addInvoice('acme', {
      total: 105, amountPaid: 105, status: 'paid', issueDate: new Date('2026-11-25T00:00:00Z'), dueDate: new Date('2026-12-02T00:00:00Z'),
      paidAt: new Date('2026-12-01T00:00:00Z'), payments: [payment(5, new Date('2026-11-28T00:00:00Z')), payment(100, new Date('2026-12-01T00:00:00Z'))],
    });
    const res = await financeDashboard({ now: NOW });
    assert.deepEqual(res.kpis.outstanding.lastMonth, { AED: { amount: 100, count: 1 } });
    assert.deepEqual(res.kpis.overdue.lastMonth, {}, 'due 2 Dec: not overdue on 30 Nov');
    assert.deepEqual(res.kpis.outstanding.thisMonth, {});
  });

  test('MRR equals billingSummary; ARR is 12 × MRR; subscriptions lists; plan mix', async () => {
    const acme = addSub('acme', {
      discountPercent: 10, pricing: { currency: 'AED', basePrice: 500, perDriverPrice: 10, includedDrivers: 20 },
    });
    addInvoice('acme', { subscriptionId: acme._id, activeDrivers: 25, issueDate: daysAgo(3) });
    addInvoice('acme', { subscriptionId: acme._id, activeDrivers: 40, issueDate: daysAgo(1), status: 'void' });
    addSub('beta', { billingCycle: 'yearly', planKey: 'pro', planName: 'Pro', pricing: { currency: 'USD', basePrice: 1200, perDriverPrice: 0, includedDrivers: 0 } });
    addSub('gamma', {
      status: 'trialing', startedAt: daysAgo(4), trialEndsAt: addDays(TODAY, 6), nextBillingAt: addDays(TODAY, 6), currentPeriodEnd: addDays(TODAY, 6),
    });
    addSub('delta', { status: 'cancelled', cancelledAt: daysAgo(50), nextBillingAt: null });
    addSub('eps', {
      status: 'past_due', pricing: { currency: 'AED', basePrice: 300, perDriverPrice: 0, includedDrivers: 0 },
      cancelAtPeriodEnd: true, suspendedForNonPayment: true, pendingChange: { planKey: 'pro', billingCycle: 'monthly', requestedAt: daysAgo(2) },
    });
    addSub('late', { trialEndsAt: addDays(TODAY, 20), status: 'trialing', startedAt: daysAgo(2), nextBillingAt: addDays(TODAY, 20) });

    const [res, { summary }] = await Promise.all([financeDashboard({ now: NOW }), billingSummary({ now: NOW })]);
    assert.deepEqual(res.kpis.mrr.thisMonth, summary.monthlyRecurring);
    assert.deepEqual(res.kpis.mrr.thisMonth, { AED: { amount: 795, count: 2 }, USD: { amount: 100, count: 1 } });
    assert.deepEqual(res.kpis.arr.thisMonth, { AED: { amount: 9540, count: 2 }, USD: { amount: 1200, count: 1 } });
    // Last month: the same subscriptions (none started or ended since), drivers from invoices issued before 1 Dec.
    assert.deepEqual(res.kpis.mrr.lastMonth, { AED: { amount: 750, count: 2 }, USD: { amount: 100, count: 1 } });
    assert.equal(res.kpis.mrr.lastMonthEstimated, true);

    assert.deepEqual(res.subscriptions.byStatus, {
      trialing: 2, active: 2, past_due: 1, cancelled: 1, live: 5,
    });
    assert.deepEqual(res.subscriptions.trialsEnding.map((s) => s.tenantKey), ['gamma']);
    assert.deepEqual(res.subscriptions.cancellingAtPeriodEnd.map((s) => s.tenantKey), ['eps']);
    assert.deepEqual(res.subscriptions.pendingChanges.map((s) => [s.tenantKey, s.to.planKey]), [['eps', 'pro']]);
    assert.deepEqual(res.subscriptions.suspendedForNonPayment.map((s) => s.tenantKey), ['eps']);
    assert.equal(res.subscriptions.trialsEnding[0].companyName, 'gamma billing', 'name from the billing contact');
    assert.equal(res.subscriptions.cancellingAtPeriodEnd[0].companyName, 'eps billing');
    // Upcoming: live, not cancelling at period end, next billing within 30 days. No amount.
    assert.deepEqual(res.upcomingInvoices.map((s) => s.tenantKey), ['gamma', 'late', 'acme', 'beta']);
    assert.deepEqual(allKeys(res.upcomingInvoices).filter((k) => MONEY_KEY.test(k)), []);
    assert.equal(res.upcomingInvoices.find((s) => s.tenantKey === 'acme').companyName, 'ACME Trading LLC', 'name from the invoices');

    const growth = res.planMix.find((p) => p.planKey === 'growth');
    assert.equal(growth.live, 4);
    assert.deepEqual(growth.mrr, { AED: { amount: 795, count: 2 } });
    assert.deepEqual(res.planMix.find((p) => p.planKey === 'pro').mrr, { USD: { amount: 100, count: 1 } });
  });

  test('Finance sees revenue without any company record', async () => {
    addCompany('acme');
    addSub('acme');
    const res = await get('/finance', { as: finance });
    assert.equal(res.status, 200);
    assert.ok(!JSON.stringify(res.body).includes('contact@acme.ae'));
    assert.equal(opened.length, 0, 'no company database opened');
  });
});

// ── Activity ──

describe('Recent activity section', () => {
  const seed = () => {
    const entry = (fields, minutesAgo) => platform.PlatformAuditLog.docs.push({
      _id: new ObjectId(),
      actor: { userId: null, email: 'owner@platform.test' },
      before: { secret: 'before-value' },
      after: { secret: 'after-value', total: 1050 },
      createdAt: new Date(Date.now() - minutesAgo * 60000),
      ...fields,
    });
    entry({ action: 'tenant.suspend', targetType: 'Tenant', targetKey: 'acme', tenantKey: 'acme' }, 5);
    entry({ action: 'invoice.issue', targetType: 'SubscriptionInvoice', targetKey: 'LF-2026-00001', tenantKey: 'acme' }, 4);
    entry({ action: 'payment.record', targetType: 'SubscriptionInvoice', targetKey: 'LF-2026-00001' }, 3);
    entry({ action: 'plan.update', targetType: 'SubscriptionPlan', targetKey: 'growth' }, 3);
    entry({ action: 'subscription.start', targetType: 'Subscription', targetKey: 'acme' }, 2);
    entry({ action: 'billingSettings.update', targetType: 'BillingSettings', targetKey: 'default' }, 2);
    entry({ action: 'signup.approve', targetType: 'SignupRequest', targetKey: 'web-1' }, 2);
    entry({ action: 'platformUser.otp_locked', targetType: 'PlatformUser', targetKey: 'x@platform.test' }, 1);
    entry({ action: 'platformUser.otp_locked', targetType: 'PlatformUser', targetKey: 'old@platform.test' }, 60 * 24 * 8);
  };

  test('entries never carry before or after; billing only with platform.billing.view', async () => {
    seed();
    const bySupport = await get('/activity', { as: support });
    assert.equal(bySupport.status, 200);
    const text = JSON.stringify(bySupport.body);
    assert.ok(!text.includes('before-value') && !text.includes('after-value'));
    assert.ok(!allKeys(bySupport.body).some((k) => k === 'before' || k === 'after'));
    assert.deepEqual(
      bySupport.body.entries.map((e) => e.targetType).filter((t) => dashboard.BILLING_TARGET_TYPES.includes(t)),
      [],
    );
    assert.deepEqual(bySupport.body.entries.map((e) => e.action), [
      'platformUser.otp_locked', 'signup.approve', 'tenant.suspend', 'platformUser.otp_locked',
    ]);
    assert.equal(bySupport.body.billingHidden, true);
    assert.deepEqual(bySupport.body.lockouts.rows.map((r) => r.email), ['x@platform.test']);
    assert.equal(bySupport.body.lockouts.count, 1);

    const byOwner = await get('/activity', { as: owner });
    assert.equal(byOwner.body.entries.length, 9);
    assert.equal(byOwner.body.billingHidden, false);
    assert.ok(!JSON.stringify(byOwner.body).includes('after-value'));
  });
});

// ── Sign-ups and team ──

describe('Sign-ups and team sections', () => {
  test('sign-ups: counts, oldest pending, failed approvals', async () => {
    const signup = (status, createdAt, extra = {}) => platform.SignupRequest.docs.push({
      _id: new ObjectId(),
      requestId: `web-${platform.SignupRequest.docs.length}`,
      status,
      company: { name: `Co ${platform.SignupRequest.docs.length}`, desiredKey: `co${platform.SignupRequest.docs.length}` },
      admin: { name: 'A', email: 'a@co.ae' },
      planKey: 'growth',
      billingCycle: 'monthly',
      approvalError: null,
      createdAt,
      ...extra,
    });
    for (let i = 0; i < 7; i += 1) signup('pending', daysAgo(i + 1));
    signup('approving', daysAgo(1));
    signup('pending', daysAgo(20), { approvalError: { step: 'provision', message: 'Key taken', at: daysAgo(1) } });
    signup('rejected', daysAgo(30), { approvalError: { step: 'provision', message: 'old', at: daysAgo(30) } });
    const res = await dashboard.signupsDashboard({ now: NOW });
    assert.deepEqual(res.counts, { pending: 8, approving: 1 });
    assert.equal(res.oldestPending.length, 5);
    assert.equal(res.oldestPending[0].ageDays, 20);
    assert.deepEqual(res.failed.map((s) => s.approvalError.message), ['Key taken']);
    assert.ok(!JSON.stringify(res).includes('a@co.ae'));
  });

  test('team: users by role, deactivated, invites not accepted', async () => {
    const res = (await get('/team', { as: owner })).body;
    assert.equal(res.total, 5);
    assert.equal(res.deactivated, 1);
    assert.deepEqual(Object.fromEntries(res.byRole.map((r) => [r.roleKey, r.active])), {
      platform_owner: 1, platform_finance: 1, platform_support: 2,
    });
    assert.equal(res.byRole.find((r) => r.roleKey === 'platform_finance').roleName, 'Finance');
    assert.deepEqual(res.pendingInvites.rows.map((u) => u.email), ['invited@platform.test']);
  });
});
