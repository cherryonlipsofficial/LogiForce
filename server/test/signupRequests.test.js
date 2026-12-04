/**
 * Website sign-up requests (docs/SUBSCRIPTION_BILLING.md §4.6).  npm test
 *
 * Creating is idempotent on requestId; approve provisions the company and
 * starts its subscription, and resumes from the step that failed; reject
 * needs a reason. Provisioning itself is stubbed (its own tests cover it).
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { makeModel } = require('./helpers/fakeDb');

const provisioning = require('../src/platform/services/tenantProvisioning.service');
const signups = require('../src/platform/billing/signupRequests.service');

const {
  platform, mail, STAFF, at, addTenant, addPlan, setSettings, subOf, invoicesOf, audits,
} = fx;
const { ObjectId } = mongoose.Types;

const NOW = at('2026-12-04T09:30:00Z');
const later = (minutes) => new Date(NOW.getTime() + minutes * 60000);

// ── Provisioning stand-in: records its calls; can fail once; creates an active company ──
const prov = { calls: [], failNext: null };
provisioning.provisionTenant = async ({ body, actor }) => {
  prov.calls.push({ body, actor });
  if (prov.failNext) {
    const error = prov.failNext;
    prov.failNext = null;
    throw error;
  }
  const existing = platform.Tenant.docs.find((t) => t.key === body.key);
  if (existing && existing.status !== 'provisioning') {
    throw new provisioning.TenantProvisioningError(409, 'TENANT_KEY_TAKEN', `The key "${body.key}" is already taken`);
  }
  if (!existing) addTenant(body.key, { name: body.name, adminEmail: body.adminEmail });
  const tenant = platform.Tenant.docs.find((t) => t.key === body.key);
  Object.assign(tenant, { status: 'active', createdAt: prov.clock || NOW });
  return {
    tenant: { key: body.key }, resumed: Boolean(existing), roles: {}, admin: { email: body.adminEmail, created: true, invite: { sent: true } },
  };
};

const websiteBody = (overrides = {}) => ({
  requestId: 'web-0001',
  company: { name: 'Gamma Logistics', desiredKey: 'gamma' },
  admin: { name: 'Gia Ray', email: 'Gia@Gamma.ae' },
  contact: { phone: '+971 50 000 0000' },
  planKey: 'growth',
  billingCycle: 'monthly',
  billingContact: { trn: '100555444300003' },
  ...overrides,
});
const fakeReq = { ip: '203.0.113.9', get: (h) => (h === 'user-agent' ? 'website/1.0' : undefined) };
const create = (overrides) => signups.createFromWebsite({ body: websiteBody(overrides), req: fakeReq });
const stored = (requestId = 'web-0001') => platform.SignupRequest.docs.find((r) => r.requestId === requestId);

const approveForm = async (id, overrides = {}) => ({ ...(await signups.getRequest(id)).form, ...overrides });
const approve = async (id, { now = NOW, form } = {}) => signups.approveRequest({
  id, body: form || await approveForm(id), actor: STAFF, now,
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
  prov.clock = null;
});

describe('from the website', () => {
  test('stored as pending, staff notified; the website only gets { id, status }', async () => {
    const { request, created } = await create();
    assert.equal(created, true);
    assert.deepEqual(Object.keys(request).sort(), ['id', 'status']);
    assert.equal(request.status, 'pending');

    const doc = stored();
    assert.equal(String(doc._id), String(request.id));
    assert.equal(doc.admin.email, 'gia@gamma.ae', 'emails are normalised');
    assert.equal(doc.company.desiredKey, 'gamma');
    assert.equal(doc.billingContact.trn, '100555444300003');
    assert.deepEqual(doc.source, { ip: '203.0.113.9', userAgent: 'website/1.0' });
    assert.equal(audits('signup.create').length, 1);
    assert.equal(audits('signup.create')[0].actor.email, 'system:website');

    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0].to, 'sales@logiforce.test');
    assert.equal(mail.sent[0].subject, 'New sign-up request: Gamma Logistics');
  });

  test('idempotent on requestId: the same request comes back, nothing new is stored or sent', async () => {
    const first = await create();
    const again = await create({ company: { name: 'Something Else', desiredKey: 'other' } });
    assert.equal(again.created, false);
    assert.equal(String(again.request.id), String(first.request.id));
    assert.equal(platform.SignupRequest.docs.length, 1);
    assert.equal(stored().company.name, 'Gamma Logistics');
    assert.equal(mail.sent.length, 1);

    // ... also once decided, without showing approval internals
    stored().status = 'approving';
    assert.equal((await create()).request.status, 'pending');
    stored().status = 'rejected';
    assert.equal((await create()).request.status, 'rejected');
  });

  test('a failed notice never loses the request', async () => {
    mail.failNext = new Error('Resend is down');
    const { created } = await create();
    assert.equal(created, true);
    assert.equal(platform.SignupRequest.docs.length, 1);
  });

  test('refused: missing fields, bad email, unknown fields, a plan or cycle not offered', async () => {
    const refusals = [
      [{ requestId: '' }, /requestId is required/],
      [{ company: { name: '' } }, /company\.name is required/],
      [{ admin: { name: 'A', email: 'not-an-email' } }, /email/i],
      [{ planKey: 'secret' }, /No plan "secret" is offered/],
      [{ billingCycle: 'weekly' }, /billingCycle must be one of/],
      [{ price: 0 }, /Unknown field/],
      [{ company: { name: 'X', owner: 'me' } }, /Unknown field/],
      [{ company: { name: 'x'.repeat(201) } }, /too long/],
    ];
    for (const [overrides, message] of refusals) {
      await assert.rejects(create(overrides), (err) => err.status === 400 && message.test(err.message), JSON.stringify(overrides));
    }
    addPlan({ key: 'hidden', isPublic: false });
    await assert.rejects(create({ planKey: 'hidden' }), /No plan "hidden" is offered/);
    addPlan({ key: 'yearly-only', prices: { monthly: null, quarterly: null, yearly: 9000 } });
    await assert.rejects(create({ planKey: 'yearly-only' }), /not offered monthly/);
    assert.equal(platform.SignupRequest.docs.length, 0);
  });

  test('a desired key that is taken or held is refused with the reason', async () => {
    addTenant('gamma');
    await assert.rejects(create(), (err) => err.status === 409 && err.code === 'KEY_UNAVAILABLE' && err.extra.reason === 'taken');
    await create({ requestId: 'web-2', company: { name: 'Delta', desiredKey: 'delta' } });
    await assert.rejects(
      create({ requestId: 'web-3', company: { name: 'Delta 2', desiredKey: 'delta' } }),
      (err) => err.extra.reason === 'requested'
    );
    const { created } = await create({ requestId: 'web-4', company: { name: 'No key yet' } });
    assert.equal(created, true, 'a desired key is optional');
  });

  test('key availability: rule, reserved, taken, held by an open request', async () => {
    addTenant('taken-co');
    await create({ company: { name: 'Held', desiredKey: 'held-co' } });
    const check = async (key) => (await signups.keyAvailability(key));
    assert.deepEqual(await check('Fresh-Co'), {
      key: 'fresh-co', available: true, reason: null, message: '',
    });
    assert.equal((await check('9lives')).reason, 'invalid');
    assert.equal((await check('')).reason, 'invalid');
    assert.equal((await check('admin')).reason, 'reserved');
    assert.equal((await check('taken-co')).reason, 'taken');
    assert.equal((await check('held-co')).reason, 'requested');
    stored().status = 'rejected';
    assert.equal((await check('held-co')).available, true, 'a rejected request holds nothing');
  });
});

describe('staff review', () => {
  test('the approve form is pre-filled from the request and its plan', async () => {
    const { request } = await create();
    const { form } = await signups.getRequest(request.id);
    assert.deepEqual(form, {
      key: 'gamma',
      name: 'Gamma Logistics',
      adminName: 'Gia Ray',
      adminEmail: 'gia@gamma.ae',
      contact: { name: 'Gia Ray', email: 'gia@gamma.ae', phone: '+971 50 000 0000' },
      enabledModules: ['Drivers', 'Attendance'],
      roleTemplateKeys: ['manager', 'tenant_admin'],
      maxUsers: 15,
      planKey: 'growth',
      billingCycle: 'monthly',
      trialDays: 0,
      discountPercent: 0,
      billingContact: {
        name: 'Gamma Logistics', email: 'gia@gamma.ae', phone: '+971 50 000 0000', address: '', trn: '100555444300003',
      },
      notes: '',
    });
  });

  test('list by status; unknown ids and statuses', async () => {
    await create();
    await create({ requestId: 'web-2', company: { name: 'Delta' } });
    stored('web-2').status = 'rejected';
    assert.equal((await signups.listRequests({ status: 'pending' })).requests.length, 1);
    assert.equal((await signups.listRequests()).requests.length, 2);
    await assert.rejects(signups.listRequests({ status: 'maybe' }), /status must be one of/);
    await assert.rejects(signups.getRequest('nope'), (err) => err.status === 404);
    await assert.rejects(signups.getRequest(String(new ObjectId())), (err) => err.status === 404);
  });

  test('reject needs a reason and is final', async () => {
    const { request } = await create();
    await assert.rejects(signups.rejectRequest({ id: request.id, reason: '  ', actor: STAFF }), /reason is required/);
    const { request: rejected } = await signups.rejectRequest({
      id: request.id, reason: 'Not a logistics company', actor: STAFF, now: NOW,
    });
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.rejectReason, 'Not a logistics company');
    assert.equal(rejected.decidedBy.email, STAFF.email);
    assert.equal(audits('signup.reject').length, 1);

    await assert.rejects(signups.rejectRequest({ id: request.id, reason: 'again', actor: STAFF }), { code: 'SIGNUP_DECIDED' });
    await assert.rejects(approve(request.id), { code: 'SIGNUP_DECIDED' });
    assert.equal(prov.calls.length, 0);
  });
});

describe('approve', () => {
  test('provisions the company with the form, starts the subscription, issues the first invoice', async () => {
    const { request } = await create();
    const result = await approve(request.id, { form: await approveForm(request.id, { discountPercent: 10, notes: 'Website lead' }) });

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

    assert.equal(result.request.status, 'approved');
    assert.equal(result.tenantKey, 'gamma');
    assert.equal(String(result.request.subscriptionId), String(subOf('gamma')._id));
    assert.equal(result.request.decidedBy.email, STAFF.email);
    assert.ok(result.request.provisionedAt);
    assert.equal(result.request.approvalError, null);

    const sub = subOf('gamma');
    assert.deepEqual([sub.status, sub.planKey, sub.discountPercent, sub.notes], ['active', 'growth', 10, 'Website lead']);
    assert.equal(sub.billingContact.trn, '100555444300003');
    assert.equal(invoicesOf('gamma').length, 1);
    assert.equal(result.invoice.invoiceNo, 'LF-2026-00001');
    assert.equal(audits('signup.approve').length, 1);
    assert.equal(audits('subscription.start')[0].actor.email, STAFF.email);
  });

  test('with a trial: trialing, no invoice yet', async () => {
    const { request } = await create();
    const result = await approve(request.id, { form: await approveForm(request.id, { trialDays: 14 }) });
    assert.equal(subOf('gamma').status, 'trialing');
    assert.equal(result.invoice, null);
    assert.equal(invoicesOf('gamma').length, 0);
  });

  test('form problems are refused before anything is claimed or created', async () => {
    const { request } = await create();
    const bad = [
      [{ key: 'Admin' }, 400],
      [{ adminEmail: 'nope' }, 400],
      [{ enabledModules: ['Rockets'] }, 400],
      [{ planKey: 'missing' }, 404],
      [{ billingCycle: 'weekly' }, 400],
      [{ trialDays: -1 }, 400],
      [{ discountPercent: 150 }, 400],
      [{ surprise: true }, 400],
    ];
    for (const [overrides, status] of bad) {
      await assert.rejects(approve(request.id, { form: await approveForm(request.id, overrides) }), (err) => err.status === status, JSON.stringify(overrides));
    }
    setSettings({ seller: { name: '', address: '', trn: '', email: '', phone: '' } }); // can't invoice yet
    await assert.rejects(approve(request.id), { code: 'BILLING_NOT_CONFIGURED' });
    assert.equal(prov.calls.length, 0);
    assert.equal(stored().status, 'pending');
    assert.equal(stored().approval.startedAt, null);
  });

  test('a provisioning failure keeps the request pending with the step; approving again resumes', async () => {
    const { request } = await create();
    prov.failNext = new provisioning.TenantProvisioningError(500, 'PROVISIONING_FAILED', 'Provisioning failed at step "invite": Resend is down');
    await assert.rejects(approve(request.id), (err) => err.status === 500 && err.code === 'SIGNUP_APPROVAL_FAILED'
      && err.extra.step === 'provision' && /Resend is down/.test(err.message));
    assert.equal(stored().status, 'pending');
    assert.equal(stored().approvalError.step, 'provision');
    assert.match(stored().approvalError.message, /Resend is down/);
    assert.equal(audits('signup.approveFailed').length, 1);

    // The form is kept for the next attempt.
    assert.equal((await signups.getRequest(request.id)).form.key, 'gamma');

    const result = await approve(request.id, { now: later(1) });
    assert.equal(result.request.status, 'approved');
    assert.equal(result.request.approvalError, null);
    assert.equal(prov.calls.length, 2);
    assert.equal(invoicesOf('gamma').length, 1);
  });

  test('a subscription failure resumes without provisioning again', async () => {
    const { request } = await create();
    platform.TenantSubscription.failNext = { op: 'create', error: new Error('primary stepped down') };
    await assert.rejects(approve(request.id), (err) => err.extra?.step === 'subscribe');
    assert.equal(stored().status, 'pending');
    assert.ok(stored().provisionedAt, 'provisioning is recorded');
    assert.equal(stored().tenantKey, 'gamma');

    await assert.rejects(
      approve(request.id, { form: await approveForm(request.id, { key: 'gamma-two' }) }),
      { code: 'SIGNUP_KEY_FIXED' }
    );
    const result = await approve(request.id, { now: later(1) });
    assert.equal(result.request.status, 'approved');
    assert.equal(prov.calls.length, 1, 'provisioned once');
    assert.equal(platform.TenantSubscription.docs.length, 1);
  });

  test('a crash after provisioning (not recorded) adopts the company it created instead of failing', async () => {
    const { request } = await create();
    // Provisioning succeeded but the request never recorded it, then the server died mid-approval.
    platform.SignupRequest.failNext = { op: 'updateOne', error: new Error('connection reset') };
    prov.clock = later(0.5);
    await assert.rejects(approve(request.id));
    stored().status = 'approving'; // the failure could not be recorded either: still claimed
    assert.equal(stored().provisionedAt, null);

    await assert.rejects(approve(request.id, { now: later(2) }), { code: 'SIGNUP_APPROVAL_IN_PROGRESS' });
    const result = await approve(request.id, { now: later(6) }); // lock expired
    assert.equal(result.request.status, 'approved');
    assert.equal(prov.calls.length, 1, 'the company it made is adopted, not provisioned again');
  });

  test('a company with the key that this approval did not create is never adopted', async () => {
    const { request } = await create({ company: { name: 'Gamma', desiredKey: '' } });
    addTenant('gamma', { adminEmail: 'someone@else.ae' });
    platform.Tenant.docs.at(-1).createdAt = later(1); // after the approval began: only the admin differs
    await assert.rejects(approve(request.id, { form: await approveForm(request.id, { key: 'gamma' }) }), { code: 'TENANT_KEY_TAKEN' });
    assert.equal(stored().status, 'pending');
    assert.equal(stored().approvalError.step, 'provision');
    assert.equal(subOf('gamma'), undefined);

    // Same admin email, but created before this approval began: not ours either.
    const { request: second } = await create({ requestId: 'web-2', company: { name: 'Eta' }, admin: { name: 'Eve', email: 'eve@eta.ae' } });
    addTenant('eta', { adminEmail: 'eve@eta.ae' });
    platform.Tenant.docs.at(-1).createdAt = later(-60);
    await assert.rejects(approve(second.id, { form: await approveForm(second.id, { key: 'eta' }) }), { code: 'TENANT_KEY_TAKEN' });
  });

  test('a retry finds the subscription an earlier attempt started', async () => {
    const { request } = await create();
    // Fail at "finish": the subscription exists, the request is not marked approved.
    const realFind = platform.SignupRequest.findOneAndUpdate;
    let calls = 0;
    platform.SignupRequest.findOneAndUpdate = (...args) => {
      calls += 1;
      if (calls === 2) throw new Error('write concern timeout');
      return realFind(...args);
    };
    try {
      await assert.rejects(approve(request.id), (err) => err.extra?.step === 'finish');
    } finally {
      platform.SignupRequest.findOneAndUpdate = realFind;
    }
    assert.ok(subOf('gamma'));
    const result = await approve(request.id, { now: later(1) });
    assert.equal(result.request.status, 'approved');
    assert.equal(String(result.subscription._id), String(subOf('gamma')._id));
    assert.equal(platform.TenantSubscription.docs.length, 1);
    assert.equal(invoicesOf('gamma').length, 1, 'billed once');
  });

  test('two approvals at once: one claims, the other is told it is in progress', async () => {
    const { request } = await create();
    const form = await approveForm(request.id);
    const results = await Promise.allSettled([
      signups.approveRequest({ id: request.id, body: form, actor: STAFF, now: NOW }),
      signups.approveRequest({ id: request.id, body: form, actor: STAFF, now: NOW }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const refused = results.find((r) => r.status === 'rejected');
    assert.equal(refused.reason.code, 'SIGNUP_APPROVAL_IN_PROGRESS');
    assert.equal(prov.calls.length, 1);
    assert.equal(invoicesOf('gamma').length, 1);
  });

  test('a request a company was set up for can\'t be rejected', async () => {
    const { request } = await create();
    platform.TenantSubscription.failNext = { op: 'create', error: new Error('boom') };
    await assert.rejects(approve(request.id));
    await assert.rejects(signups.rejectRequest({ id: request.id, reason: 'changed my mind', actor: STAFF }), { code: 'SIGNUP_PROVISIONED' });
  });
});
