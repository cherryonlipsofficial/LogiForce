/**
 * /api/platform/signup-requests — website sign-ups waiting for staff
 * (docs/SUBSCRIPTION_BILLING.md §4.6, §7.1). Mounted behind protectPlatform.
 *
 * platform.signups.review for everything; approve also needs
 * platform.tenants.create (it provisions the company) and
 * platform.billing.manage_subscriptions (it starts the subscription).
 */
const express = require('express');
const signups = require('../billing/signupRequests.service');
const { requirePlatformPermission } = require('../middleware/protectPlatform');

const router = express.Router();

const canReview = requirePlatformPermission('platform.signups.review');
const canApprove = [
  canReview,
  requirePlatformPermission('platform.tenants.create'),
  requirePlatformPermission('platform.billing.manage_subscriptions'),
];

const actorOf = (req) => ({ userId: req.platformUser._id, email: req.platformUser.email });

// GET /api/platform/signup-requests?status= — newest first
router.get('/', canReview, async (req, res) => {
  res.json({ success: true, ...(await signups.listRequests({ status: req.query.status })) });
});

// GET /api/platform/signup-requests/:id — the request and its pre-filled approve form
router.get('/:id', canReview, async (req, res) => {
  res.json({ success: true, ...(await signups.getRequest(req.params.id)) });
});

// POST /api/platform/signup-requests/:id/approve — { key, name, adminName, adminEmail, contact, enabledModules,
//   roleTemplateKeys, maxUsers, planKey, billingCycle, trialDays, discountPercent, billingContact, notes }
router.post('/:id/approve', ...canApprove, async (req, res) => {
  const result = await signups.approveRequest({
    id: req.params.id, body: req.body || {}, actor: actorOf(req), req,
  });
  res.json({ success: true, ...result });
});

// POST /api/platform/signup-requests/:id/reject — { reason }
router.post('/:id/reject', canReview, async (req, res) => {
  const result = await signups.rejectRequest({
    id: req.params.id, reason: req.body?.reason, actor: actorOf(req), req,
  });
  res.json({ success: true, ...result });
});

module.exports = router;
