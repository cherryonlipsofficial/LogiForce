/**
 * Website sign-up requests (docs/SUBSCRIPTION_BILLING.md §4.6).
 *
 *   createFromWebsite  POST /api/platform/public/signup-requests   (X-Signup-Key)
 *   keyAvailability    GET  /api/platform/public/key-availability  (X-Signup-Key)
 *   listRequests       GET  /api/platform/signup-requests
 *   getRequest         GET  /api/platform/signup-requests/:id      (with the pre-filled approve form)
 *   rejectRequest      POST /api/platform/signup-requests/:id/reject
 *   approveRequest     POST /api/platform/signup-requests/:id/approve
 *
 * Approve is resumable, like provisioning: claim (pending → approving, a
 * 5-minute lock), provision the company (tenantProvisioning.service, called as
 * is), start its subscription, mark the request approved. A failure goes back
 * to pending with approvalError { step, message }; approving again resumes
 * from the step that failed.
 */
const mongoose = require('mongoose');
const logger = require('../../utils/logger');
const platformModels = require('../models');
const provisioning = require('../services/tenantProvisioning.service');
const { normalizeEmail } = require('../services/platformUser.service');
const { redactUris } = require('../../config/tenants');
const { RETIRED_TEMPLATE_KEYS } = require('../../config/defaultRoles');
const { tenantKeyProblem, RESERVED_TENANT_KEYS } = require('../models/Tenant');
const { SIGNUP_STATUSES } = require('../models/SignupRequest');
const { LIVE_SUBSCRIPTION_STATUSES } = require('../models/billingShared');
const { BILLING_CYCLES } = require('./billingMath');
const { getBillingSettings, assertCanIssue } = require('./billingSettings.service');
const { offeredCycles } = require('./billingPlans.service');
const subscriptions = require('./billingSubscriptions.service');
const billingEmails = require('./billingEmails');
const { checkDoc, assertKnownFields, pick } = require('./schemaCheck');
const {
  PlatformRequestError, notFound, badRequest, conflict,
} = require('../errors');

const APPROVAL_LOCK_MS = 5 * 60 * 1000;
const WEBSITE_ACTOR = Object.freeze({ userId: null, email: 'system:website' });
const OPEN_STATUSES = Object.freeze(['pending', 'approving']);
const CONTACT_FIELDS = Object.freeze(['name', 'email', 'phone', 'address', 'trn']);

const APPROVE_FIELDS = Object.freeze([
  'key', 'name', 'adminName', 'adminEmail', 'contact', 'enabledModules', 'roleTemplateKeys', 'maxUsers',
  'planKey', 'billingCycle', 'trialDays', 'discountPercent', 'billingContact', 'notes',
]);

const normaliseKey = (key) => String(key || '').trim().toLowerCase();
const actorRef = (actor) => ({ userId: actor?.userId ?? null, email: actor?.email || '' });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isClientError = (err) => (err instanceof PlatformRequestError || err instanceof provisioning.TenantProvisioningError)
  && err.status < 500;

const audit = (request, action, { actor, before = null, after, req } = {}) => {
  const { PlatformAuditLog } = platformModels.getPlatformModels();
  return PlatformAuditLog.record({
    actor,
    action,
    targetType: 'SignupRequest',
    targetId: request._id,
    targetKey: request.requestId,
    tenantKey: request.tenantKey || undefined,
    before,
    after,
    req,
  });
};

const findRequestOr404 = async (id) => {
  const { SignupRequest } = platformModels.getPlatformModels();
  const request = mongoose.isValidObjectId(id) ? await SignupRequest.findById(id).lean() : null;
  if (!request) throw notFound('No such sign-up request');
  return request;
};

// ── Website ──

/**
 * Can the website offer `key` as a company's address?
 * @returns {Promise<{ key, available: boolean, reason: null|'invalid'|'reserved'|'taken'|'requested', message: string }>}
 */
const keyAvailability = async (rawKey) => {
  const { Tenant, SignupRequest } = platformModels.getPlatformModels();
  const key = normaliseKey(rawKey);
  const problem = tenantKeyProblem(key);
  if (problem) {
    return {
      key, available: false, reason: RESERVED_TENANT_KEYS.includes(key) ? 'reserved' : 'invalid', message: problem,
    };
  }
  if (await Tenant.findOne({ key }).select('_id').lean()) {
    return { key, available: false, reason: 'taken', message: `"${key}" is already taken` };
  }
  const held = await SignupRequest.findOne({
    status: { $in: OPEN_STATUSES },
    $or: [{ 'company.desiredKey': key }, { 'approval.form.key': key }],
  }).select('_id').lean();
  if (held) return { key, available: false, reason: 'requested', message: `"${key}" is held by a sign-up request` };
  return { key, available: true, reason: null, message: '' };
};

/** What the website is told about a request: its id and a status that hides approval internals. */
const websiteView = (request) => ({
  id: request._id,
  status: request.status === 'approving' ? 'pending' : request.status,
});

const limitedText = (errors, field, value, max, { required = false } = {}) => {
  if (value === undefined || value === null || value === '') {
    if (required) errors[field] = `${field} is required`;
    return '';
  }
  if (typeof value !== 'string') {
    errors[field] = `${field} must be text`;
    return '';
  }
  const trimmed = value.trim();
  if (required && !trimmed) errors[field] = `${field} is required`;
  if (trimmed.length > max) errors[field] = `${field} is too long (at most ${max} characters)`;
  return trimmed;
};

const objectOrEmpty = (errors, field, value, allowed) => {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) {
    errors[field] = `${field} must be an object`;
    return {};
  }
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length) errors[field] = `Unknown field(s) in ${field}: ${unknown.join(', ')}`;
  return value;
};

/**
 * Add to `errors` when `data.billingCycle` isn't a cycle, or `data.planKey`
 * isn't an active, public plan offering it.
 */
const checkPlanOffered = async (errors, data) => {
  const { SubscriptionPlan } = platformModels.getPlatformModels();
  if (data.billingCycle && !BILLING_CYCLES.includes(data.billingCycle)) {
    errors.billingCycle = `billingCycle must be one of ${BILLING_CYCLES.join(', ')}`;
  }
  if (data.planKey && !errors.planKey) {
    const plan = await SubscriptionPlan.findOne({ key: data.planKey, isActive: true, isPublic: true }).lean();
    if (!plan) errors.planKey = `No plan "${data.planKey}" is offered`;
    else if (!errors.billingCycle && !offeredCycles(plan).includes(data.billingCycle)) {
      errors.billingCycle = `Plan "${plan.key}" is not offered ${data.billingCycle}`;
    }
  }
};

/**
 * Store a new, already validated request: schema rules, the desired key still
 * free (409 KEY_UNAVAILABLE), audited `signup.create`, notifyEmail told (best
 * effort). A requestId already stored returns that request instead.
 *
 * @returns {Promise<{ request: object, created: boolean }>}
 */
const storeRequest = async (data, req) => {
  const { SignupRequest } = platformModels.getPlatformModels();
  const checked = await checkDoc('SignupRequest', data); // emails and the rest of the schema rules, defaults filled

  if (data.company.desiredKey) {
    const availability = await keyAvailability(data.company.desiredKey);
    if (!availability.available) {
      throw conflict('KEY_UNAVAILABLE', availability.message, { reason: availability.reason, key: availability.key });
    }
  }

  let request;
  try {
    const created = await SignupRequest.create(checked);
    request = typeof created.toObject === 'function' ? created.toObject() : created;
  } catch (err) {
    if (err?.code === 11000) {
      const raced = await SignupRequest.findOne({ requestId: data.requestId }).lean();
      if (raced) return { request: raced, created: false };
    }
    throw err;
  }

  await audit(request, 'signup.create', {
    actor: WEBSITE_ACTOR,
    req,
    after: pick(request, ['company', 'admin', 'contact', 'planKey', 'billingCycle', 'billingContact']),
  });

  const settings = await getBillingSettings();
  if (settings.notifyEmail) {
    try {
      await billingEmails.sendSignupNotice({ to: settings.notifyEmail, request });
    } catch (err) {
      logger.error(`[Billing] Sign-up notice for ${request.requestId} not sent: ${err?.message}`);
    }
  }
  return { request, created: true };
};

/**
 * A company asks for LogiForce. Idempotent on requestId: posting the same
 * requestId again returns the request already stored, whatever else it holds.
 *
 * @param {{ body: object, req?: import('express').Request }} args
 * @returns {Promise<{ request: { id, status }, created: boolean }>}
 */
const createFromWebsite = async ({ body = {}, req } = {}) => {
  const { SignupRequest } = platformModels.getPlatformModels();
  if (!isObject(body)) throw badRequest('The request body must be an object');
  assertKnownFields(body, ['requestId', 'company', 'admin', 'contact', 'planKey', 'billingCycle', 'billingContact'], 'sign-up request');

  const errors = {};
  const requestId = limitedText(errors, 'requestId', body.requestId, 100, { required: true });
  if (errors.requestId) throw badRequest(errors.requestId, errors);

  const existing = await SignupRequest.findOne({ requestId }).lean();
  if (existing) return { request: websiteView(existing), created: false };

  const company = objectOrEmpty(errors, 'company', body.company, ['name', 'desiredKey']);
  const admin = objectOrEmpty(errors, 'admin', body.admin, ['name', 'email']);
  const contact = objectOrEmpty(errors, 'contact', body.contact, ['phone']);
  const billingContact = objectOrEmpty(errors, 'billingContact', body.billingContact, CONTACT_FIELDS);
  const data = {
    requestId,
    status: 'pending',
    company: {
      name: limitedText(errors, 'company.name', company.name, 200, { required: true }),
      desiredKey: normaliseKey(limitedText(errors, 'company.desiredKey', company.desiredKey, 40)),
    },
    admin: {
      name: limitedText(errors, 'admin.name', admin.name, 200, { required: true }),
      email: normalizeEmail(limitedText(errors, 'admin.email', admin.email, 254, { required: true })),
    },
    contact: { phone: limitedText(errors, 'contact.phone', contact.phone, 50) },
    planKey: normaliseKey(limitedText(errors, 'planKey', body.planKey, 50, { required: true })),
    billingCycle: limitedText(errors, 'billingCycle', body.billingCycle, 20, { required: true }),
    billingContact: Object.fromEntries(CONTACT_FIELDS.map((f) => [f, limitedText(errors, `billingContact.${f}`, billingContact[f], f === 'address' ? 500 : 200)])),
    source: {
      ip: String(req?.ip || '').slice(0, 100),
      userAgent: String(req?.get?.('user-agent') || '').slice(0, 300),
    },
  };
  if (data.billingContact.email) data.billingContact.email = normalizeEmail(data.billingContact.email);
  await checkPlanOffered(errors, data);
  if (Object.keys(errors).length) throw badRequest(`Invalid sign-up request: ${Object.values(errors).join('; ')}`, errors);

  const { request, created } = await storeRequest(data, req);
  return { request: websiteView(request), created };
};

// ── Staff: read ──

const listRequests = async ({ status } = {}) => {
  const { SignupRequest } = platformModels.getPlatformModels();
  const filter = {};
  if (status !== undefined && status !== '') {
    if (!SIGNUP_STATUSES.includes(status)) throw badRequest(`status must be one of ${SIGNUP_STATUSES.join(', ')}`);
    filter.status = status;
  }
  const requests = await SignupRequest.find(filter).sort({ createdAt: -1 }).lean();
  return { requests };
};

/**
 * The approve form for a request: the form of an earlier attempt if there was
 * one, else pre-filled from the request and its plan.
 */
const approveFormFor = async (request) => {
  if (request.approval?.form) return request.approval.form;
  const { SubscriptionPlan, RoleTemplate } = platformModels.getPlatformModels();
  const [plan, templates] = await Promise.all([
    SubscriptionPlan.findOne({ key: request.planKey }).lean(),
    RoleTemplate.find({}).select('key').sort({ key: 1 }).lean(),
  ]);
  const bc = request.billingContact || {};
  return {
    key: request.company?.desiredKey || '',
    name: request.company?.name || '',
    adminName: request.admin?.name || '',
    adminEmail: request.admin?.email || '',
    contact: { name: request.admin?.name || '', email: request.admin?.email || '', phone: request.contact?.phone || '' },
    enabledModules: [...(plan?.modules || [])],
    roleTemplateKeys: templates.map((t) => t.key).filter((k) => !RETIRED_TEMPLATE_KEYS.includes(k)),
    maxUsers: plan?.limits?.maxUsers ?? null,
    planKey: request.planKey,
    billingCycle: request.billingCycle,
    trialDays: plan?.trialDays ?? 0,
    discountPercent: 0,
    billingContact: {
      name: bc.name || request.company?.name || '',
      email: bc.email || request.admin?.email || '',
      phone: bc.phone || request.contact?.phone || '',
      address: bc.address || '',
      trn: bc.trn || '',
    },
    notes: '',
  };
};

const getRequest = async (id) => {
  const request = await findRequestOr404(id);
  return { request, form: await approveFormFor(request) };
};

// ── Staff: decide ──

const lockIsLive = (request, now) => request.status === 'approving'
  && request.approval?.startedAt && now - new Date(request.approval.startedAt) < APPROVAL_LOCK_MS;

const assertUndecided = (request, now) => {
  if (request.status === 'approved' || request.status === 'rejected') {
    throw conflict('SIGNUP_DECIDED', `This sign-up request was already ${request.status}.`);
  }
  if (lockIsLive(request, now)) {
    throw conflict('SIGNUP_APPROVAL_IN_PROGRESS', 'This sign-up request is being approved right now. Try again in a few minutes if it doesn\'t finish.');
  }
};

/** Reject a request nothing was set up for. */
const rejectRequest = async ({
  id, reason, actor, req, now = new Date(),
} = {}) => {
  const { SignupRequest } = platformModels.getPlatformModels();
  const note = typeof reason === 'string' ? reason.trim().slice(0, 1000) : '';
  if (!note) throw badRequest('A reason is required to reject a sign-up request');
  const request = await findRequestOr404(id);
  assertUndecided(request, now);
  if (request.provisionedAt) {
    throw conflict('SIGNUP_PROVISIONED', `Company "${request.tenantKey}" was already set up for this request; `
      + 'approve it again to finish, or suspend / archive the company.');
  }
  const saved = await SignupRequest.findOneAndUpdate(
    { _id: request._id, status: request.status, provisionedAt: null },
    {
      $set: {
        status: 'rejected', rejectReason: note, decidedBy: actorRef(actor), decidedAt: now,
      },
    },
    { new: true }
  ).lean();
  if (!saved) throw conflict('SIGNUP_CHANGED', 'This sign-up request changed meanwhile; reload and try again.');
  await audit(saved, 'signup.reject', {
    actor, req, before: { status: request.status }, after: { status: 'rejected', reason: note },
  });
  return { request: saved };
};

/** Validate the approve form; returns it normalised (what is stored and used). */
const checkApproveForm = async (body) => {
  if (!isObject(body)) throw badRequest('The approve form must be an object');
  assertKnownFields(body, APPROVE_FIELDS, 'approve form');
  const input = provisioning.validateProvisionInput({
    key: body.key,
    name: body.name,
    adminName: body.adminName,
    adminEmail: body.adminEmail,
    contact: body.contact,
    enabledModules: body.enabledModules,
    roleTemplateKeys: body.roleTemplateKeys,
    limits: { maxUsers: body.maxUsers },
  });
  const plan = await subscriptions.usablePlan(body.planKey, body.billingCycle);
  const trialDays = body.trialDays === undefined || body.trialDays === null || body.trialDays === ''
    ? (plan.trialDays || 0) : Number(body.trialDays);
  if (!Number.isInteger(trialDays) || trialDays < 0 || trialDays > 365) throw badRequest('trialDays must be a whole number from 0 to 365');
  const discountPercent = body.discountPercent === undefined || body.discountPercent === null || body.discountPercent === ''
    ? 0 : Number(body.discountPercent);
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw badRequest('discountPercent must be from 0 to 100');
  }
  if (body.billingContact !== undefined && body.billingContact !== null) {
    if (!isObject(body.billingContact)) throw badRequest('billingContact must be an object');
    assertKnownFields(body.billingContact, CONTACT_FIELDS, 'billingContact');
  }
  if (trialDays === 0) assertCanIssue(await getBillingSettings()); // the first invoice is issued at once
  return {
    key: input.key,
    name: input.name,
    adminName: input.adminName,
    adminEmail: input.adminEmail,
    contact: input.contact,
    enabledModules: input.enabledModules,
    roleTemplateKeys: input.roleTemplateKeys,
    maxUsers: input.limits.maxUsers,
    planKey: plan.key,
    billingCycle: body.billingCycle,
    trialDays,
    discountPercent,
    billingContact: body.billingContact ? pick(body.billingContact, CONTACT_FIELDS) : undefined,
    notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : '',
  };
};

/**
 * Did an earlier attempt of this approval already create the company? Its
 * key, active, the form's admin email, created after the first attempt began.
 */
const provisionedByUs = async (request, form) => {
  const { Tenant } = platformModels.getPlatformModels();
  const tenant = await Tenant.findOne({ key: form.key }).lean();
  const since = request.approval?.firstStartedAt;
  return Boolean(tenant && since
    && tenant.status === 'active'
    && normalizeEmail(tenant.adminEmail) === normalizeEmail(form.adminEmail)
    && tenant.createdAt && new Date(tenant.createdAt) >= new Date(since));
};

const tenantExists = async (key) => {
  const { Tenant } = platformModels.getPlatformModels();
  return Boolean(await Tenant.findOne({ key }).select('_id').lean());
};

/**
 * Approve a request: set up the company and start its subscription. Resumes
 * an earlier attempt that stopped part-way.
 *
 * @returns {Promise<{ request, tenantKey, subscription, invoice, invoiceError, provisioning: object|null }>}
 */
const approveRequest = async ({
  id, body, actor, req, now = new Date(),
} = {}) => {
  const { SignupRequest, TenantSubscription } = platformModels.getPlatformModels();
  const request = await findRequestOr404(id);
  assertUndecided(request, now);
  const form = await checkApproveForm(body);
  if (request.provisionedAt && form.key !== request.tenantKey) {
    throw conflict('SIGNUP_KEY_FIXED', `Company "${request.tenantKey}" was already set up for this request; approve it with that key.`);
  }

  // 1. Claim. Only one attempt can move the request out of the state just read.
  const claimed = await SignupRequest.findOneAndUpdate(
    { _id: request._id, status: request.status, 'approval.startedAt': request.approval?.startedAt ?? null },
    {
      $set: {
        status: 'approving',
        'approval.startedAt': now,
        'approval.firstStartedAt': request.approval?.firstStartedAt || now,
        'approval.form': form,
        approvalError: null,
      },
    },
    { new: true }
  ).lean();
  if (!claimed) throw conflict('SIGNUP_APPROVAL_IN_PROGRESS', 'This sign-up request is being approved by another request.');
  const mine = { _id: claimed._id, status: 'approving', 'approval.startedAt': now };

  let step = 'provision';
  try {
    // 2. Provision. Skipped when an earlier attempt set up the company: the
    //    request already names it (tenantKey, saved as soon as provisioning
    //    returned) and it still exists, or a crashed attempt created it.
    let provisioned = null;
    if (!(claimed.tenantKey && await tenantExists(claimed.tenantKey))) {
      if (!(await provisionedByUs(claimed, form))) {
        provisioned = await provisioning.provisionTenant({
          body: {
            key: form.key,
            name: form.name,
            adminName: form.adminName,
            adminEmail: form.adminEmail,
            contact: form.contact,
            enabledModules: form.enabledModules,
            roleTemplateKeys: form.roleTemplateKeys,
            limits: { maxUsers: form.maxUsers },
          },
          actor,
          req,
        });
      }
      await SignupRequest.updateOne(mine, { $set: { provisionedAt: now, tenantKey: form.key } });
    }

    // 3. Subscribe (a retry finds the subscription an earlier attempt started).
    step = 'subscribe';
    let subscription = await TenantSubscription.findOne({
      tenantKey: form.key, status: { $in: LIVE_SUBSCRIPTION_STATUSES },
    }).lean();
    let invoice = null;
    let invoiceError = null;
    if (!subscription) {
      ({ subscription, invoice, invoiceError } = await subscriptions.startSubscription({
        tenantKey: form.key,
        planKey: form.planKey,
        billingCycle: form.billingCycle,
        trialDays: form.trialDays,
        discountPercent: form.discountPercent,
        billingContact: form.billingContact,
        notes: form.notes,
        actor,
        req,
        now,
      }));
    }

    // 4. Done.
    step = 'finish';
    const done = await SignupRequest.findOneAndUpdate(
      mine,
      {
        $set: {
          status: 'approved',
          tenantKey: form.key,
          subscriptionId: subscription._id,
          decidedBy: actorRef(actor),
          decidedAt: now,
          approvalError: null,
        },
      },
      { new: true }
    ).lean();
    if (!done) throw new Error('the approval took longer than its 5-minute lock and another attempt took over');
    await audit(done, 'signup.approve', {
      actor,
      req,
      before: { status: request.status },
      after: {
        status: 'approved', tenantKey: form.key, subscriptionId: subscription._id, planKey: form.planKey, billingCycle: form.billingCycle,
      },
    });
    return {
      request: done,
      tenantKey: form.key,
      subscription,
      invoice,
      invoiceError,
      provisioning: provisioned ? { resumed: provisioned.resumed, admin: provisioned.admin } : null,
    };
  } catch (err) {
    const message = redactUris(err?.message || String(err));
    try {
      await SignupRequest.updateOne(mine, { $set: { status: 'pending', approvalError: { step, message, at: now } } });
      await audit(claimed, 'signup.approveFailed', { actor, req, after: { step, error: message } });
    } catch (recordErr) {
      logger.error(`[Billing] Sign-up ${claimed.requestId}: could not record the failure: ${redactUris(recordErr?.message)}`);
    }
    logger.error(`[Billing] Approving sign-up ${claimed.requestId} stopped at ${step}: ${message}`);
    if (isClientError(err)) throw err;
    throw new PlatformRequestError(500, 'SIGNUP_APPROVAL_FAILED',
      `Approving stopped at step "${step}": ${message}. Fix the cause and approve again to resume.`,
      { step, retryable: true });
  }
};

module.exports = {
  APPROVAL_LOCK_MS,
  WEBSITE_ACTOR,
  OPEN_STATUSES,
  CONTACT_FIELDS,
  normaliseKey,
  limitedText,
  findRequestOr404,
  checkPlanOffered,
  storeRequest,
  keyAvailability,
  createFromWebsite,
  listRequests,
  getRequest,
  approveFormFor,
  rejectRequest,
  approveRequest,
};
