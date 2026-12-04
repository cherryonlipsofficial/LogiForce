/**
 * /api/platform/public — the marketing website's server-to-server calls
 * (docs/SUBSCRIPTION_BILLING.md §4.6). Mounted in platform.routes.js BEFORE
 * protectPlatform: no platform token, but every call carries the shared secret
 * in X-Signup-Key.
 *
 *   SIGNUP_API_KEY unset → 404 (the routes don't exist)
 *   wrong or no key      → 401
 *
 * Rate-limited per IP (publicSignupLimiter).
 */
const crypto = require('crypto');
const express = require('express');
const { publicSignupLimiter } = require('../middleware/rateLimits');
const { listPublicPlans } = require('../billing/billingPlans.service');
const signups = require('../billing/signupRequests.service');

const router = express.Router();

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();

/** Constant-time comparison of X-Signup-Key with SIGNUP_API_KEY (hashed, so lengths always match). */
const requireSignupKey = (req, res, next) => {
  const expected = (process.env.SIGNUP_API_KEY || '').trim();
  if (!expected) {
    return res.status(404).json({ success: false, message: 'Not found', code: 'PLATFORM_NOT_FOUND' });
  }
  const given = req.get('x-signup-key') || '';
  if (!given || !crypto.timingSafeEqual(digest(given), digest(expected))) {
    return res.status(401).json({ success: false, message: 'Not authorized', code: 'SIGNUP_KEY_INVALID' });
  }
  return next();
};

router.use(publicSignupLimiter, requireSignupKey);

// GET /api/platform/public/plans — active, public plans with the cycles they're offered in
router.get('/plans', async (req, res) => {
  res.json({ success: true, ...(await listPublicPlans()) });
});

// GET /api/platform/public/key-availability?key= — { key, available, reason, message }
router.get('/key-availability', async (req, res) => {
  res.json({ success: true, ...(await signups.keyAvailability(req.query.key)) });
});

// POST /api/platform/public/signup-requests — idempotent on requestId; { id, status } only
router.post('/signup-requests', async (req, res) => {
  const { request, created } = await signups.createFromWebsite({ body: req.body || {}, req });
  res.status(created ? 201 : 200).json({ success: true, ...request });
});

// Unknown /public paths end here instead of falling through to protectPlatform.
router.use((req, res) => res.status(404).json({ success: false, message: 'Not found', code: 'PLATFORM_NOT_FOUND' }));

module.exports = router;
