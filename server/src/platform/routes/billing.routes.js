/**
 * /api/platform/billing — plans, subscriptions, invoices, payments and billing
 * settings, and the website's sign-ups (docs/SUBSCRIPTION_BILLING.md §7.1,
 * §4.8). Mounted behind protectPlatform; every route checks a platform.billing.*
 * permission, except the sign-ups (platform.signups.review; approving also
 * needs platform.tenants.create and platform.billing.manage_subscriptions).
 * Every change is written to the platform audit log by the service it calls.
 */
const express = require('express');
const plans = require('../billing/billingPlans.service');
const subscriptions = require('../billing/billingSubscriptions.service');
const invoices = require('../billing/billingInvoices.service');
const payments = require('../billing/billingPayments.service');
const settings = require('../billing/billingSettings.service');
const billingJob = require('../billing/billingJob');
const signups = require('../billing/signups.service');
const { assertKnownFields } = require('../billing/schemaCheck');
const { requirePlatformPermission } = require('../middleware/protectPlatform');
const { conflict } = require('../errors');
const { MODULES, CORE_MODULES } = require('../../config/permissions');

const router = express.Router();

const canView = requirePlatformPermission('platform.billing.view');
const canManagePlans = requirePlatformPermission('platform.billing.manage_plans');
const canManageSubscriptions = requirePlatformPermission('platform.billing.manage_subscriptions');
const canRecordPayments = requirePlatformPermission('platform.billing.record_payments');
const canEditSettings = requirePlatformPermission('platform.billing.settings');
const canReviewSignups = requirePlatformPermission('platform.signups.review');
// Approving a sign-up provisions its company and starts its subscription:
// the same three permissions as POST /api/platform/signup-requests/:id/approve.
const canApproveSignups = [
  canReviewSignups,
  requirePlatformPermission('platform.tenants.create'),
  requirePlatformPermission('platform.billing.manage_subscriptions'),
];
// Giving a company its plan's modules and user limit is a company edit too:
// it needs what PATCH /api/platform/tenants/:key needs for those fields.
const canApplyPlanAccess = [
  requirePlatformPermission('platform.tenants.manage_modules'),
  requirePlatformPermission('platform.tenants.edit'),
];
const ifApplyingPlanAccess = (req, res, next) => {
  if (req.body?.applyPlanAccess !== true) return next();
  return canApplyPlanAccess[0](req, res, () => canApplyPlanAccess[1](req, res, next));
};

const actorOf = (req) => ({ userId: req.platformUser._id, email: req.platformUser.email });

/** Send { success: true, ...result } without the billing job's lock on a subscription. */
const send = (res, result, status = 200) => {
  const body = { ...result };
  if (body.subscription && typeof body.subscription === 'object') {
    const { lock, ...subscription } = body.subscription;
    body.subscription = subscription;
  }
  res.status(status).json({ success: true, ...body });
};

// ── Summary ──

// GET /billing/summary — subscriptions by status, MRR, outstanding and
// overdue balances by currency, sign-ups waiting (subscriptions.billingSummary)
router.get('/summary', canView, async (req, res) => send(res, await subscriptions.billingSummary()));

// ── Billing job ──

// POST /billing/run — run the billing job now ({ summary }); 409 while a run
// is already in progress on this server. BILLING_JOB_DISABLED=true still
// applies (summary.disabled).
router.post('/run', canManageSubscriptions, async (req, res) => {
  const summary = await billingJob.runBillingCycle({ now: new Date() });
  if (summary.alreadyRunning) {
    throw conflict('BILLING_JOB_RUNNING', 'The billing job is already running on this server; try again in a moment.');
  }
  send(res, { summary });
});

// ── Plans ──

// GET /billing/plans — every plan, inactive ones included, each with its
// subscriberCount, and the modules a plan can switch on
router.get('/plans', canView, async (req, res) => send(res, {
  ...(await plans.listPlans()), modules: MODULES, coreModules: CORE_MODULES,
}));

// POST /billing/plans
router.post('/plans', canManagePlans, async (req, res) => {
  send(res, await plans.createPlan({ body: req.body || {}, actor: actorOf(req), req }), 201);
});

// PATCH /billing/plans/:key
router.patch('/plans/:key', canManagePlans, async (req, res) => {
  send(res, await plans.updatePlan({
    key: req.params.key, body: req.body || {}, actor: actorOf(req), req,
  }));
});

// POST /billing/plans/:key/activate, /deactivate
router.post('/plans/:key/activate', canManagePlans, async (req, res) => {
  send(res, await plans.setPlanActive({
    key: req.params.key, active: true, actor: actorOf(req), req,
  }));
});
router.post('/plans/:key/deactivate', canManagePlans, async (req, res) => {
  send(res, await plans.setPlanActive({
    key: req.params.key, active: false, actor: actorOf(req), req,
  }));
});

// ── Subscriptions ──

// GET /billing/subscriptions?status=&search=
router.get('/subscriptions', canView, async (req, res) => {
  send(res, await subscriptions.listSubscriptions({ status: req.query.status, search: req.query.search }));
});

// GET /billing/subscriptions/:tenantKey — with its invoices and balance
router.get('/subscriptions/:tenantKey', canView, async (req, res) => {
  send(res, await subscriptions.getSubscriptionDetail(req.params.tenantKey));
});

// POST /billing/subscriptions — { tenantKey, planKey, billingCycle, trialDays?, discountPercent?, billingContact?, notes?, applyPlanAccess? }
//   applyPlanAccess: true also needs platform.tenants.manage_modules and platform.tenants.edit
router.post('/subscriptions', canManageSubscriptions, ifApplyingPlanAccess, async (req, res) => {
  const body = req.body || {};
  assertKnownFields(body, ['tenantKey', 'planKey', 'billingCycle', 'trialDays', 'discountPercent', 'billingContact', 'notes', 'applyPlanAccess'], 'subscription');
  const result = await subscriptions.startSubscription({
    tenantKey: body.tenantKey,
    planKey: body.planKey,
    billingCycle: body.billingCycle,
    trialDays: body.trialDays,
    discountPercent: body.discountPercent,
    billingContact: body.billingContact,
    notes: body.notes,
    applyPlanAccess: body.applyPlanAccess ?? false,
    actor: actorOf(req),
    req,
  });
  send(res, result, 201);
});

// PATCH /billing/subscriptions/:tenantKey — { billingContact?, discountPercent?, notes? }
router.patch('/subscriptions/:tenantKey', canManageSubscriptions, async (req, res) => {
  send(res, await subscriptions.updateSubscription({
    tenantKey: req.params.tenantKey, body: req.body || {}, actor: actorOf(req), req,
  }));
});

// POST /billing/subscriptions/:tenantKey/change-plan — { planKey, billingCycle, when: 'renewal'|'now' }
router.post('/subscriptions/:tenantKey/change-plan', canManageSubscriptions, async (req, res) => {
  const body = req.body || {};
  send(res, await subscriptions.changePlan({
    tenantKey: req.params.tenantKey, planKey: body.planKey, billingCycle: body.billingCycle, when: body.when, actor: actorOf(req), req,
  }));
});

// DELETE /billing/subscriptions/:tenantKey/pending-change
router.delete('/subscriptions/:tenantKey/pending-change', canManageSubscriptions, async (req, res) => {
  send(res, await subscriptions.clearPendingChange({ tenantKey: req.params.tenantKey, actor: actorOf(req), req }));
});

// POST /billing/subscriptions/:tenantKey/cancel — { when: 'period_end'|'now', reason?, voidCurrentInvoice? }
router.post('/subscriptions/:tenantKey/cancel', canManageSubscriptions, async (req, res) => {
  const body = req.body || {};
  send(res, await subscriptions.cancelSubscription({
    tenantKey: req.params.tenantKey,
    when: body.when,
    reason: body.reason,
    voidCurrentInvoice: body.voidCurrentInvoice === true,
    actor: actorOf(req),
    req,
  }));
});

// POST /billing/subscriptions/:tenantKey/undo-cancel
router.post('/subscriptions/:tenantKey/undo-cancel', canManageSubscriptions, async (req, res) => {
  send(res, await subscriptions.undoCancel({ tenantKey: req.params.tenantKey, actor: actorOf(req), req }));
});

// POST /billing/subscriptions/:tenantKey/issue-invoice — the current period's
// invoice now, or the live one it already has ({ invoice, created })
router.post('/subscriptions/:tenantKey/issue-invoice', canManageSubscriptions, async (req, res) => {
  const result = await subscriptions.issueCurrentInvoice({ tenantKey: req.params.tenantKey, actor: actorOf(req), req });
  send(res, result, result.created ? 201 : 200);
});

// ── Invoices and payments ──

// GET /billing/invoices?tenantKey=&status=open|paid|void|overdue|unpaid&overdue=&search=&from=&to=&page=
router.get('/invoices', canView, async (req, res) => {
  const {
    tenantKey, status, overdue, search, from, to, page,
  } = req.query;
  send(res, await invoices.listInvoices({
    tenantKey, status, overdue, search, from, to, page,
  }));
});

// GET /billing/invoices/:id
router.get('/invoices/:id', canView, async (req, res) => send(res, await invoices.getInvoice(req.params.id)));

// GET /billing/invoices/:id/pdf
router.get('/invoices/:id/pdf', canView, async (req, res) => {
  const { pdf, filename } = await invoices.invoicePdf(req.params.id);
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(pdf);
});

// POST /billing/invoices/:id/void — { reason }
router.post('/invoices/:id/void', canManageSubscriptions, async (req, res) => {
  send(res, await invoices.voidInvoice({
    invoiceId: req.params.id, reason: req.body?.reason, actor: actorOf(req), req,
  }));
});

// POST /billing/invoices/:id/email — send it again; { emailed, error } says how it went
router.post('/invoices/:id/email', canManageSubscriptions, async (req, res) => {
  send(res, await invoices.emailInvoice({ invoiceId: req.params.id, actor: actorOf(req), req }));
});

// POST /billing/invoices/:id/payments — { amount, method, reference?, receivedAt, note? }
router.post('/invoices/:id/payments', canRecordPayments, async (req, res) => {
  const body = req.body || {};
  send(res, await payments.recordPayment({
    invoiceId: req.params.id,
    amount: body.amount,
    method: body.method,
    reference: body.reference,
    receivedAt: body.receivedAt,
    note: body.note,
    actor: actorOf(req),
    req,
  }), 201);
});

// POST /billing/invoices/:id/payments/:paymentId/reverse — { reason }
router.post('/invoices/:id/payments/:paymentId/reverse', canRecordPayments, async (req, res) => {
  send(res, await payments.reversePayment({
    invoiceId: req.params.id, paymentId: req.params.paymentId, reason: req.body?.reason, actor: actorOf(req), req,
  }));
});

// ── Settings ──

// GET /billing/settings
router.get('/settings', canView, async (req, res) => send(res, { settings: await settings.getBillingSettings() }));

// PATCH /billing/settings
router.patch('/settings', canEditSettings, async (req, res) => {
  send(res, await settings.updateBillingSettings({ body: req.body || {}, actor: actorOf(req), req }));
});

// ── Website sign-ups (from /api/public/signups; §4.8) ──

// GET /billing/signups?status= — newest first. The sign-ups' contact details
// are for reviewers only, as on GET /api/platform/signup-requests.
router.get('/signups', canReviewSignups, async (req, res) => send(res, await signups.listSignups(req.query)));

// POST /billing/signups/:id/approve — { key?, companyName?, adminName?, adminEmail?, planKey?, billingCycle?,
//   trialDays?, discountPercent?, enabledModules?, roleTemplateKeys? }: provision, then subscribe. Safe to retry.
router.post('/signups/:id/approve', ...canApproveSignups, async (req, res) => send(res, await signups.approveSignup({
  id: req.params.id, overrides: req.body || {}, actor: actorOf(req), req,
})));

// POST /billing/signups/:id/reject — { reason }
router.post('/signups/:id/reject', canReviewSignups, async (req, res) => send(res, await signups.rejectSignup({
  id: req.params.id, reason: req.body?.reason, actor: actorOf(req), req,
})));

module.exports = router;
