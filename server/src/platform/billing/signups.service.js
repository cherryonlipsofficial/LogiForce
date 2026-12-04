/**
 * Sign-ups from Logiforce.com's own form, and their review from the Billing
 * pages of the console (docs/SUBSCRIPTION_BILLING.md §4.8).
 *
 *   submitSignup   POST /api/public/signups                  (the website's form; honeypot, optional x-website-key)
 *   listSignups    GET  /api/platform/billing/signups
 *   approveSignup  POST /api/platform/billing/signups/:id/approve   { ...overrides }
 *   rejectSignup   POST /api/platform/billing/signups/:id/reject    { reason }
 *
 * A thin layer over signupRequests.service: requests are the same
 * SignupRequest documents (so they also show under /signup-requests), and
 * approving runs the same resumable approval: provision the company
 * (tenantProvisioning.provisionTenant, called as is), save its key on the
 * request at once, start the subscription. Retrying skips provisioning when
 * the request's company exists, and subscribing when it already has a live
 * subscription. A failure keeps the request pending with
 * approvalError { step, message }. Nothing is ever provisioned automatically.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const logger = require('../../utils/logger');
const platformModels = require('../models');
const { normalizeEmail } = require('../services/platformUser.service');
const { RETIRED_TEMPLATE_KEYS } = require('../../config/defaultRoles');
const { MODULES, CORE_MODULES } = require('../../config/permissions');
const { assertKnownFields } = require('./schemaCheck');
const requests = require('./signupRequests.service');
const { badRequest, conflict } = require('../errors');

const PUBLIC_FIELDS = Object.freeze([
  'companyName', 'subdomain', 'contactName', 'email', 'phone', 'planKey', 'billingCycle',
  'address', 'trn', 'message', 'website',
]);

const OVERRIDE_FIELDS = Object.freeze([
  'key', 'companyName', 'adminName', 'adminEmail', 'planKey', 'billingCycle', 'trialDays', 'discountPercent',
  'enabledModules', 'roleTemplateKeys',
]);

// Modules a company can have switched on or off (core modules are always on).
const OPTIONAL_MODULES = Object.freeze(MODULES.filter((m) => !CORE_MODULES.includes(m)));

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** What the website is told: an id and pending. Never approval internals. */
const publicView = (request) => ({ id: request._id, status: 'pending' });

// ── Website ──

/**
 * The website's sign-up form. `website` is a honeypot: a person never sees
 * that field, so when it is filled the answer is the usual success and
 * nothing is stored, checked or sent.
 *
 * Refused: a missing / invalid field or a plan not offered in that cycle (400),
 * a subdomain that isn't available (409 KEY_UNAVAILABLE), a second open
 * sign-up for the same email (409 SIGNUP_PENDING).
 *
 * @returns {Promise<{ signup: { id, status: 'pending' }, stored: boolean }>}
 */
const submitSignup = async ({ body = {}, req } = {}) => {
  if (!isObject(body)) throw badRequest('The request body must be an object');
  const { SignupRequest } = platformModels.getPlatformModels();

  if (typeof body.website === 'string' ? body.website.trim() : body.website) {
    logger.info(`[Billing] Sign-up honeypot filled; nothing stored (ip ${req?.ip || 'unknown'})`);
    return { signup: { id: new mongoose.Types.ObjectId(), status: 'pending' }, stored: false };
  }

  assertKnownFields(body, PUBLIC_FIELDS, 'sign-up');
  const errors = {};
  const text = (field, max, options) => requests.limitedText(errors, field, body[field], max, options);
  const companyName = text('companyName', 200, { required: true });
  const subdomain = requests.normaliseKey(text('subdomain', 40, { required: true }));
  const contactName = text('contactName', 200, { required: true });
  const email = normalizeEmail(text('email', 254, { required: true }));
  const phone = text('phone', 50, { required: true });
  const data = {
    requestId: `web-${crypto.randomUUID()}`,
    status: 'pending',
    company: { name: companyName, desiredKey: subdomain },
    admin: { name: contactName, email },
    contact: { phone },
    planKey: requests.normaliseKey(text('planKey', 50, { required: true })),
    billingCycle: text('billingCycle', 20, { required: true }),
    billingContact: {
      name: companyName,
      email,
      phone,
      address: text('address', 500),
      trn: text('trn', 50),
    },
    message: text('message', 2000),
    source: {
      ip: String(req?.ip || '').slice(0, 100),
      userAgent: String(req?.get?.('user-agent') || '').slice(0, 300),
    },
  };
  await requests.checkPlanOffered(errors, data);
  if (Object.keys(errors).length) throw badRequest(`Invalid sign-up: ${Object.values(errors).join('; ')}`, errors);

  const open = await SignupRequest.findOne({
    status: { $in: requests.OPEN_STATUSES }, 'admin.email': email,
  }).select('_id').lean();
  if (open) {
    throw conflict('SIGNUP_PENDING', 'A sign-up for this email is already waiting for review. We will be in touch soon.');
  }

  const { request } = await requests.storeRequest(data, req);
  return { signup: publicView(request), stored: true };
};

// ── Console ──

const listSignups = (query = {}) => requests.listRequests({ status: query.status })
  .then(({ requests: signups }) => ({ signups }));

/**
 * The approve form before overrides: the form of an earlier attempt, else
 * built from the request and the plan — modules: the plan's, or every optional
 * module when the plan names none; roles: every role template that isn't
 * retired; maxUsers and trial days: the plan's.
 */
const baseForm = async (request, planKey) => {
  if (request.approval?.form) return { ...request.approval.form };
  const { SubscriptionPlan, RoleTemplate } = platformModels.getPlatformModels();
  const [plan, templates] = await Promise.all([
    SubscriptionPlan.findOne({ key: planKey }).lean(),
    RoleTemplate.find({}).select('key').sort({ key: 1 }).lean(),
  ]);
  const bc = request.billingContact || {};
  return {
    key: request.tenantKey || request.company?.desiredKey || '',
    name: request.company?.name || '',
    adminName: request.admin?.name || '',
    adminEmail: request.admin?.email || '',
    contact: { name: request.admin?.name || '', email: request.admin?.email || '', phone: request.contact?.phone || '' },
    enabledModules: plan?.modules?.length ? [...plan.modules] : [...OPTIONAL_MODULES],
    roleTemplateKeys: templates.map((t) => t.key).filter((k) => !RETIRED_TEMPLATE_KEYS.includes(k)),
    maxUsers: plan?.limits?.maxUsers ?? null,
    planKey,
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
    notes: request.message ? `Sign-up message: ${request.message}`.slice(0, 2000) : '',
  };
};

/**
 * Approve a sign-up: provision its company and subscribe it with the
 * sign-up's billing details. `overrides` may change key, companyName,
 * adminName, adminEmail, planKey, billingCycle, trialDays, discountPercent,
 * enabledModules and roleTemplateKeys; everything else comes from the
 * sign-up and its plan (see baseForm). Safe to call again after a failure.
 *
 * @returns the result of signupRequests.approveRequest
 */
const approveSignup = async ({
  id, overrides = {}, actor, req, now = new Date(),
} = {}) => {
  if (!isObject(overrides)) throw badRequest('The approval overrides must be an object');
  assertKnownFields(overrides, OVERRIDE_FIELDS, 'approval');
  const request = await requests.findRequestOr404(id);
  const planKey = overrides.planKey !== undefined
    ? requests.normaliseKey(overrides.planKey)
    : (request.approval?.form?.planKey || request.planKey);
  const form = await baseForm(request, planKey);

  const given = (field) => overrides[field] !== undefined;
  if (given('key')) form.key = requests.normaliseKey(overrides.key);
  if (given('companyName')) form.name = overrides.companyName;
  if (given('adminName')) form.adminName = overrides.adminName;
  if (given('adminEmail')) form.adminEmail = overrides.adminEmail;
  for (const field of ['billingCycle', 'trialDays', 'discountPercent', 'enabledModules', 'roleTemplateKeys']) {
    if (given(field)) form[field] = overrides[field];
  }
  form.planKey = planKey;
  if (given('adminName') || given('adminEmail')) {
    form.contact = { ...form.contact, name: form.adminName, email: form.adminEmail };
  }

  return requests.approveRequest({
    id, body: form, actor, req, now,
  });
};

const rejectSignup = (args) => requests.rejectRequest(args);

module.exports = {
  OPTIONAL_MODULES,
  PUBLIC_FIELDS,
  OVERRIDE_FIELDS,
  submitSignup,
  listSignups,
  approveSignup,
  rejectSignup,
};
