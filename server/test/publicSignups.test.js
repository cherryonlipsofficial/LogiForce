/**
 * Logiforce.com's public API and sign-up approval from the Billing pages
 * (docs/SUBSCRIPTION_BILLING.md §4.8).  npm test
 *
 *   /api/public/*   the real app (createApp): plans, subdomain check, sign-up
 *                   form — validation, honeypot, one open sign-up per email,
 *                   rate limits, optional x-website-key, its own 404
 *   approveSignup   overrides and defaults, provisionTenant stubbed; failures
 *                   keep it pending with approvalError; retrying skips the
 *                   steps already done
 */
process.env.JWT_SECRET = 'tenant-secret-for-tests-only-000000000000';
process.env.PLATFORM_JWT_SECRET = 'platform-secret-for-tests-only-11111111111';
const fx = require('./helpers/billingFixture');

const { test, describe, beforeEach, afterEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { makeModel } = require('./helpers/fakeDb');

const provisioning = require('../src/platform/services/tenantProvisioning.service');
const subscriptions = require('../src/platform/billing/billingSubscriptions.service');
const signups = require('../src/platform/billing/signups.service');
const { createApp } = require('../src/app');

const {
  platform, mail, STAFF, at, addTenant, addPlan, setSettings, subOf, invoicesOf, audits,
} = fx;
const { ObjectId } = mongoose.Types;

const NOW = at('2026-12-04T09:30:00Z');

// ── Provisioning stand-in: records its calls, can fail once, creates an active company ──
const prov = { calls: [], failNext: null };
provisioning.provisionTenant = async ({ body, actor }) => {
  prov.calls.push({ body, actor });
  if (prov.failNext) {
    const error = prov.failNext;
    prov.failNext = null;
    throw error;
  }
  if (platform.Tenant.docs.some((t) => t.key === body.key)) {
    throw new provisioning.TenantProvisioningError(409, 'TENANT_KEY_TAKEN', `The key "${body.key}" is already taken`);
  }
  addTenant(body.key, { name: body.name, adminEmail: body.adminEmail });
  platform.Tenant.docs.at(-1).createdAt = NOW;
  return {
    tenant: { key: body.key }, resumed: false, roles: {}, admin: { email: body.adminEmail, created: true, invite: { sent: true } },
  };
};

const formBody = (overrides = {}) => ({
  companyName: 'Gamma Logistics',
  subdomain: 'Gamma',
  contactName: 'Gia Ray',
  email: 'Gia@Gamma.ae',
  phone: '+971 50 000 0000',
  planKey: 'growth',
  billingCycle: 'monthly',
  address: 'Office 12, Dubai',
  trn: '100555444300003',
  message: 'We run 40 bikes.',
  website: '',
  ...overrides,
});

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

beforeEach(() => {
  fx.resetPlatform();
  platform.RoleTemplate = makeModel([
    { _id: new ObjectId(), key: 'tenant_admin' },
    { _id: new ObjectId(), key: 'admin' }, // retired
    { _id: new ObjectId(), key: 'manager' },
  ]);
  platform.TenantRoleTemplate = makeModel([], { unique: [['tenantKey', 'key']] });
  setSettings({ notifyEmail: 'sales@logiforce.test' });
  addPlan({ modules: ['Drivers', 'Attendance'], limits: { maxUsers: 15 }, trialDays: 0 });
  prov.calls = [];
  prov.failNext = null;
  delete process.env.WEBSITE_API_KEY;
});

// ── HTTP: a fresh app (fresh rate-limit counters) for every test ──

let server;
let base;
beforeEach(async () => {
  await new Promise((resolve) => { server = createApp().listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
afterEach(() => new Promise((resolve) => server.close(resolve)));

const call = async (method, path, { body, headers = {}, ip = '198.51.100.1' } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const submit = (body = formBody(), options = {}) => call('POST', '/public/signups', { body, ...options });
const stored = () => platform.SignupRequest.docs;

describe('GET /api/public/plans', () => {
  test('active, public plans only, with the cycles they are offered in', async () => {
    addPlan({ key: 'hidden', name: 'Hidden', isPublic: false });
    addPlan({ key: 'old', name: 'Old', isActive: false });
    addPlan({ key: 'starter', name: 'Starter', prices: { monthly: 200, quarterly: null, yearly: null } });
    const res = await call('GET', '/public/plans');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.plans.map((p) => p.key).sort(), ['growth', 'starter']);
    assert.deepEqual(res.body.plans.find((p) => p.key === 'starter').prices, { monthly: 200 });
  });
});

describe('GET /api/public/signups/key-available', () => {
  test('pattern, reserved, taken by a company, held by a pending sign-up, free', async () => {
    addTenant('acme');
    const ask = async (key) => (await call('GET', `/public/signups/key-available?key=${encodeURIComponent(key)}`)).body;
    assert.deepEqual([(await ask('a')).available, (await ask('a')).reason], [false, 'invalid']);
    assert.equal((await ask('Bad Key!')).reason, 'invalid');
    assert.equal((await ask('www')).reason, 'reserved');
    assert.equal((await ask('admin')).reason, 'reserved');
    assert.equal((await ask('ACME')).reason, 'taken');
    assert.equal((await submit()).status, 201);
    assert.equal((await ask('gamma')).reason, 'requested');
    stored()[0].status = 'rejected';
    assert.deepEqual(await ask('gamma'), {
      success: true, key: 'gamma', available: true, reason: null, message: '',
    });
    const missing = await call('GET', '/public/signups/key-available');
    assert.deepEqual([missing.status, missing.body.reason], [200, 'invalid']);
  });
});

describe('POST /api/public/signups', () => {
  test('stored as pending with the billing details; staff notified; the website gets { id, status }', async () => {
    const res = await submit();
    assert.equal(res.status, 201);
    assert.deepEqual(Object.keys(res.body).sort(), ['id', 'status', 'success']);
    assert.equal(res.body.status, 'pending');

    assert.equal(stored().length, 1);
    const doc = stored()[0];
    assert.equal(String(doc._id), res.body.id);
    assert.equal(doc.status, 'pending');
    assert.match(doc.requestId, /^web-/);
    assert.deepEqual(doc.company, { name: 'Gamma Logistics', desiredKey: 'gamma' });
    assert.deepEqual(doc.admin, { name: 'Gia Ray', email: 'gia@gamma.ae' });
    assert.equal(doc.contact.phone, '+971 50 000 0000');
    assert.deepEqual(doc.billingContact, {
      name: 'Gamma Logistics', email: 'gia@gamma.ae', phone: '+971 50 000 0000', address: 'Office 12, Dubai', trn: '100555444300003',
    });
    assert.equal(doc.message, 'We run 40 bikes.');
    assert.equal(doc.source.ip, '198.51.100.1');
    assert.equal(doc.provisionedAt, null, 'never provisioned automatically');
    assert.equal(platform.Tenant.docs.length, 0);
    assert.equal(prov.calls.length, 0);
    assert.equal(audits('signup.create').length, 1);

    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0].to, 'sales@logiforce.test');
    assert.match(mail.sent[0].text, /Message: We run 40 bikes\./);
  });

  test('optional fields may be left out; no notifyEmail → no mail; a failed notice never loses the sign-up', async () => {
    setSettings({ notifyEmail: '' });
    const { address, trn, message, website, ...required } = formBody();
    assert.equal((await submit(required)).status, 201);
    assert.equal(mail.sent.length, 0);

    setSettings({ notifyEmail: 'sales@logiforce.test' });
    mail.failNext = new Error('Resend is down');
    assert.equal((await submit(formBody({ email: 'other@gamma.ae', subdomain: 'gamma2' }))).status, 201);
    assert.equal(stored().length, 2);
  });

  test('validation: 400 and nothing stored', async () => {
    const refusals = [
      [{ companyName: '' }, /companyName is required/],
      [{ subdomain: undefined }, /subdomain is required/],
      [{ contactName: '   ' }, /contactName is required/],
      [{ email: 'not-an-email' }, /email/i],
      [{ phone: '' }, /phone is required/],
      [{ planKey: 'secret' }, /No plan "secret" is offered/],
      [{ billingCycle: 'weekly' }, /billingCycle must be one of/],
      [{ companyName: 42 }, /companyName must be text/],
      [{ message: 'x'.repeat(2001) }, /message is too long/],
      [{ price: 0 }, /Unknown field/],
    ];
    addPlan({ key: 'hidden', isPublic: false });
    refusals.push([{ planKey: 'hidden' }, /No plan "hidden" is offered/]);
    addPlan({ key: 'monthly-only', prices: { monthly: 100, quarterly: null, yearly: null } });
    refusals.push([{ planKey: 'monthly-only', billingCycle: 'yearly' }, /not offered yearly/]);

    for (const [i, [overrides, message]] of refusals.entries()) {
      const res = await submit(formBody(overrides), { ip: `203.0.113.${i}` }); // one IP each: 5 a hour per IP
      assert.equal(res.status, 400, JSON.stringify(overrides));
      assert.equal(res.body.code, 'VALIDATION_ERROR');
      assert.match(res.body.message, message, JSON.stringify(overrides));
    }
    assert.equal(stored().length, 0);
    assert.equal(mail.sent.length, 0);
  });

  test('a subdomain that is taken, reserved or held: 409 KEY_UNAVAILABLE with its reason', async () => {
    addTenant('acme');
    const taken = await submit(formBody({ subdomain: 'acme' }));
    assert.deepEqual([taken.status, taken.body.code, taken.body.reason], [409, 'KEY_UNAVAILABLE', 'taken']);
    const reserved = await submit(formBody({ subdomain: 'www' }));
    assert.deepEqual([reserved.status, reserved.body.code, reserved.body.reason], [409, 'KEY_UNAVAILABLE', 'reserved']);
    const invalid = await submit(formBody({ subdomain: 'no spaces!' }));
    assert.deepEqual([invalid.status, invalid.body.reason], [409, 'invalid']);
    assert.equal((await submit(formBody(), { ip: '198.51.100.9' })).status, 201);
    const held = await submit(formBody({ email: 'someone@else.ae' }), { ip: '198.51.100.9' });
    assert.deepEqual([held.status, held.body.reason], [409, 'requested']);
    assert.equal(stored().length, 1);
  });

  test('honeypot filled: the usual success, nothing stored, checked or sent', async () => {
    const res = await submit(formBody({ website: 'http://spam.example', email: 'junk', planKey: 'nope' }));
    assert.equal(res.status, 201);
    assert.equal(res.body.status, 'pending');
    assert.ok(ObjectId.isValid(res.body.id));
    assert.equal(stored().length, 0);
    assert.equal(mail.sent.length, 0);
    assert.equal(audits('signup.create').length, 0);
  });

  test('a second open sign-up for the same email: 409 SIGNUP_PENDING; allowed again once decided', async () => {
    assert.equal((await submit()).status, 201);
    const again = await submit(formBody({ email: ' GIA@gamma.ae ', subdomain: 'gamma-two' }));
    assert.deepEqual([again.status, again.body.code], [409, 'SIGNUP_PENDING']);
    stored()[0].status = 'approving';
    assert.equal((await submit(formBody({ subdomain: 'gamma-two' }))).status, 409, 'approving is still open');
    stored()[0].status = 'rejected';
    assert.equal((await submit(formBody({ subdomain: 'gamma-two' }))).status, 201);
    assert.equal(stored().length, 2);
  });

  test('rate limits per IP: sign-ups 5 an hour, key checks 30 a minute, plans 60 a minute', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await submit(formBody({ email: `u${i}@gamma.ae`, subdomain: `gamma${i}` }));
      assert.equal(res.status, 201);
    }
    const sixth = await submit(formBody({ email: 'u5@gamma.ae', subdomain: 'gamma5' }));
    assert.deepEqual([sixth.status, sixth.body.code], [429, 'RATE_LIMITED']);
    assert.equal((await submit(formBody({ email: 'u5@gamma.ae', subdomain: 'gamma5' }), { ip: '198.51.100.2' })).status, 201,
      'another IP has its own budget');
    assert.equal(stored().length, 6);

    for (let i = 0; i < 30; i += 1) assert.equal((await call('GET', '/public/signups/key-available?key=zeta')).status, 200);
    assert.equal((await call('GET', '/public/signups/key-available?key=zeta')).status, 429);

    for (let i = 0; i < 60; i += 1) assert.equal((await call('GET', '/public/plans')).status, 200);
    assert.equal((await call('GET', '/public/plans')).status, 429);
  });

  test('WEBSITE_API_KEY set: POST needs x-website-key; the GET routes do not', async () => {
    process.env.WEBSITE_API_KEY = 'website-key-0123456789abcdef';
    try {
      for (const headers of [{}, { 'x-website-key': 'wrong' }, { 'x-website-key': 'website-key-0123456789abcdefx' }]) {
        const res = await submit(formBody(), { headers });
        assert.deepEqual([res.status, res.body.code], [401, 'WEBSITE_KEY_INVALID'], JSON.stringify(headers));
      }
      assert.equal(stored().length, 0);
      const ok = await submit(formBody(), { headers: { 'x-website-key': 'website-key-0123456789abcdef' } });
      assert.equal(ok.status, 201);
      assert.equal((await call('GET', '/public/plans')).status, 200);
      assert.equal((await call('GET', '/public/signups/key-available?key=zeta')).status, 200);
    } finally {
      delete process.env.WEBSITE_API_KEY;
    }
  });
});

describe('/api/public stays out of the tenant middleware', () => {
  test('unknown paths: the public router\'s own 404', async () => {
    for (const [method, path] of [['GET', '/public/nope'], ['POST', '/public/plans'], ['GET', '/public/signups']]) {
      const res = await call(method, path);
      assert.deepEqual([res.status, res.body.code], [404, 'NOT_FOUND'], `${method} ${path}`);
    }
  });

  test('an unexpected error: 500 from the public router, without details', async () => {
    const real = signups.submitSignup;
    signups.submitSignup = async () => { throw new Error('db exploded at mongodb://secret'); };
    try {
      const res = await submit();
      assert.deepEqual([res.status, res.body.code, res.body.message], [500, 'SERVER_ERROR', 'Internal server error']);
    } finally {
      signups.submitSignup = real;
    }
  });
});

// ── Approve / reject (service; the routes' permissions are in billingAccess.test.js) ──

const newSignup = async (overrides) => {
  const res = await submit(formBody(overrides));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
};
const approve = (id, overrides = {}, now = NOW) => signups.approveSignup({
  id, overrides, actor: STAFF, now,
});
const signup = (id) => stored().find((r) => String(r._id) === String(id));

describe('approveSignup', () => {
  test('defaults: plan modules and maxUsers, non-retired roles; subscribed with the sign-up\'s billing details', async () => {
    const id = await newSignup();
    const result = await approve(id);

    assert.equal(prov.calls.length, 1);
    assert.deepEqual(prov.calls[0].body, {
      key: 'gamma',
      name: 'Gamma Logistics',
      adminName: 'Gia Ray',
      adminEmail: 'gia@gamma.ae',
      contact: { name: 'Gia Ray', email: 'gia@gamma.ae', phone: '+971 50 000 0000' },
      enabledModules: ['Drivers', 'Attendance'],
      roleTemplateKeys: ['manager', 'tenant_admin'],
      limits: { maxUsers: 15 },
    });
    assert.equal(prov.calls[0].actor, STAFF);

    const sub = subOf('gamma');
    assert.equal(sub.status, 'active');
    assert.deepEqual([sub.planKey, sub.billingCycle, sub.discountPercent], ['growth', 'monthly', 0]);
    assert.equal(sub.billingContact.trn, '100555444300003');
    assert.equal(sub.billingContact.address, 'Office 12, Dubai');
    assert.equal(sub.billingContact.email, 'gia@gamma.ae');
    assert.match(sub.notes, /We run 40 bikes/);
    assert.equal(invoicesOf('gamma').length, 1, 'no trial: first invoice issued');

    const doc = signup(id);
    assert.deepEqual([doc.status, doc.tenantKey, doc.approvalError], ['approved', 'gamma', null]);
    assert.equal(String(doc.subscriptionId), String(sub._id));
    assert.equal(result.tenantKey, 'gamma');
    assert.equal(audits('signup.approve').length, 1);
  });

  test('a plan without modules: every optional module', async () => {
    platform.SubscriptionPlan.docs[0].modules = [];
    await approve(await newSignup());
    assert.deepEqual(prov.calls[0].body.enabledModules, [...signups.OPTIONAL_MODULES]);
    assert.ok(!signups.OPTIONAL_MODULES.includes('Users'), 'core modules are not "optional"');
  });

  test('overrides: key, names, admin email, plan, cycle, trial, discount, modules, roles', async () => {
    addPlan({ key: 'pro', name: 'Pro', modules: ['Drivers'], limits: { maxUsers: 50 }, trialDays: 30 });
    const id = await newSignup();
    await approve(id, {
      key: 'Gamma-HQ',
      companyName: 'Gamma Logistics LLC',
      adminName: 'Gus',
      adminEmail: 'gus@gamma.ae',
      planKey: 'pro',
      billingCycle: 'yearly',
      trialDays: 14,
      discountPercent: 10,
      enabledModules: ['Drivers', 'Attendance'],
      roleTemplateKeys: ['tenant_admin'],
    });
    const body = prov.calls[0].body;
    assert.deepEqual([body.key, body.name, body.adminName, body.adminEmail], ['gamma-hq', 'Gamma Logistics LLC', 'Gus', 'gus@gamma.ae']);
    assert.deepEqual(body.contact, { name: 'Gus', email: 'gus@gamma.ae', phone: '+971 50 000 0000' });
    assert.deepEqual([body.enabledModules, body.roleTemplateKeys, body.limits.maxUsers], [['Drivers', 'Attendance'], ['tenant_admin'], 50]);
    const sub = subOf('gamma-hq');
    assert.deepEqual([sub.status, sub.planKey, sub.billingCycle, sub.discountPercent], ['trialing', 'pro', 'yearly', 10]);
    assert.equal(invoicesOf('gamma-hq').length, 0, 'trial: no invoice yet');
    assert.equal(signup(id).tenantKey, 'gamma-hq');
  });

  test('refused before anything changes: unknown override, bad values, unknown sign-up', async () => {
    const id = await newSignup();
    const refusals = [
      [{ maxUsers: 3 }, 400],
      [{ planKey: 'nope' }, 404],
      [{ billingCycle: 'weekly' }, 400],
      [{ trialDays: -1 }, 400],
      [{ discountPercent: 101 }, 400],
      [{ key: 'www' }, 400],
      [{ adminEmail: 'nope' }, 400],
    ];
    for (const [overrides, status] of refusals) {
      await assert.rejects(approve(id, overrides), (err) => err.status === status, JSON.stringify(overrides));
    }
    await assert.rejects(approve(String(new ObjectId())), (err) => err.status === 404);
    await assert.rejects(approve('not-an-id'), (err) => err.status === 404);
    assert.equal(prov.calls.length, 0);
    assert.deepEqual([signup(id).status, signup(id).approvalError], ['pending', null]);
  });

  test('provisioning fails: stays pending with approvalError; approving again provisions and finishes', async () => {
    const id = await newSignup();
    prov.failNext = new Error('Atlas timed out');
    await assert.rejects(approve(id), (err) => err.status === 500 && err.code === 'SIGNUP_APPROVAL_FAILED' && err.extra.step === 'provision');
    let doc = signup(id);
    assert.equal(doc.status, 'pending');
    assert.deepEqual([doc.approvalError.step, doc.approvalError.message], ['provision', 'Atlas timed out']);
    assert.equal(doc.tenantKey, null);

    await approve(id, {}, new Date(NOW.getTime() + 60000));
    doc = signup(id);
    assert.deepEqual([doc.status, doc.tenantKey, doc.approvalError], ['approved', 'gamma', null]);
    assert.equal(prov.calls.length, 2);
    assert.equal(platform.TenantSubscription.docs.length, 1);
  });

  test('subscribing fails: tenantKey is already saved; the retry skips provisioning and subscribes once', async () => {
    const id = await newSignup();
    const real = subscriptions.startSubscription;
    let starts = 0;
    subscriptions.startSubscription = async (args) => {
      starts += 1;
      if (starts === 1) throw new Error('counter collection unavailable');
      return real(args);
    };
    try {
      await assert.rejects(approve(id), (err) => err.extra?.step === 'subscribe');
      let doc = signup(id);
      assert.deepEqual([doc.status, doc.tenantKey, doc.approvalError.step], ['pending', 'gamma', 'subscribe']);
      assert.ok(doc.provisionedAt);
      assert.equal(prov.calls.length, 1);

      await approve(id, {}, new Date(NOW.getTime() + 60000));
      doc = signup(id);
      assert.deepEqual([doc.status, doc.approvalError], ['approved', null]);
      assert.equal(prov.calls.length, 1, 'not provisioned twice');
      assert.equal(starts, 2);
      assert.equal(platform.TenantSubscription.docs.length, 1);
    } finally {
      subscriptions.startSubscription = real;
    }
  });

  test('a retry that finds a live subscription for the company does not subscribe again', async () => {
    const id = await newSignup();
    const real = subscriptions.startSubscription;
    let starts = 0;
    // The subscription is written, then the step fails (e.g. the connection drops before it answers).
    subscriptions.startSubscription = async (args) => {
      starts += 1;
      await real(args);
      if (starts === 1) throw new Error('connection reset');
      return real(args);
    };
    try {
      await assert.rejects(approve(id), (err) => err.extra?.step === 'subscribe');
      assert.equal(subOf('gamma').status, 'active');
      await approve(id, {}, new Date(NOW.getTime() + 60000));
      assert.equal(starts, 1, 'the live subscription was reused');
      assert.equal(prov.calls.length, 1);
      assert.equal(signup(id).status, 'approved');
      assert.equal(String(signup(id).subscriptionId), String(subOf('gamma')._id));
      assert.equal(invoicesOf('gamma').length, 1);
    } finally {
      subscriptions.startSubscription = real;
    }
  });

  test('a retry without overrides keeps the last attempt\'s choices', async () => {
    addPlan({ key: 'pro', name: 'Pro', modules: ['Drivers'], trialDays: 0 });
    const id = await newSignup();
    const real = subscriptions.startSubscription;
    subscriptions.startSubscription = async () => { throw new Error('boom'); };
    try {
      await assert.rejects(approve(id, { key: 'gamma-hq', planKey: 'pro', discountPercent: 20 }));
    } finally {
      subscriptions.startSubscription = real;
    }
    await approve(id, {}, new Date(NOW.getTime() + 60000));
    const sub = subOf('gamma-hq');
    assert.deepEqual([sub.planKey, sub.discountPercent], ['pro', 20]);
    assert.equal(prov.calls.length, 1);
  });

  test('tenantKey set but the company is gone: provisioned again', async () => {
    const id = await newSignup();
    const real = subscriptions.startSubscription;
    subscriptions.startSubscription = async () => { throw new Error('boom'); };
    try {
      await assert.rejects(approve(id));
    } finally {
      subscriptions.startSubscription = real;
    }
    platform.Tenant.docs = platform.Tenant.docs.filter((t) => t.key !== 'gamma');
    await approve(id, {}, new Date(NOW.getTime() + 60000));
    assert.equal(prov.calls.length, 2);
    assert.equal(signup(id).status, 'approved');
  });

  test('a decided sign-up can\'t be approved again; approved twice in a row provisions once', async () => {
    const id = await newSignup();
    await approve(id);
    await assert.rejects(approve(id), (err) => err.status === 409 && err.code === 'SIGNUP_DECIDED');
    assert.equal(prov.calls.length, 1);
  });
});

describe('rejectSignup and listSignups', () => {
  test('reject needs a reason; listed by status', async () => {
    const id = await newSignup();
    await assert.rejects(signups.rejectSignup({ id, reason: ' ', actor: STAFF }), (err) => err.status === 400);
    const { request } = await signups.rejectSignup({ id, reason: 'Duplicate of an existing customer', actor: STAFF });
    assert.deepEqual([request.status, request.rejectReason], ['rejected', 'Duplicate of an existing customer']);
    await assert.rejects(approve(id), (err) => err.code === 'SIGNUP_DECIDED');
    assert.equal(prov.calls.length, 0);

    await newSignup({ email: 'two@gamma.ae', subdomain: 'gamma2' });
    assert.equal((await signups.listSignups()).signups.length, 2);
    assert.deepEqual((await signups.listSignups({ status: 'pending' })).signups.map((s) => s.company.desiredKey), ['gamma2']);
    await assert.rejects(signups.listSignups({ status: 'odd' }), (err) => err.status === 400);
  });
});
