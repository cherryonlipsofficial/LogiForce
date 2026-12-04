/**
 * /api/public — what Logiforce.com calls, straight from its visitors'
 * browsers (docs/SUBSCRIPTION_BILLING.md §4.8). Mounted in app.js ABOVE
 * resolveTenant, like /api/platform: no tenant, no token. The router ends with
 * its own 404 and error handler, so nothing under /api/public ever falls
 * through into the tenant middleware.
 *
 *   GET  /plans                      active, public plans               60 / min / IP
 *   GET  /signups/key-available?key= can this subdomain be asked for?   30 / min / IP
 *   POST /signups                    a sign-up for staff to review       5 / hour / IP
 *
 * POST /signups needs header x-website-key when WEBSITE_API_KEY is set
 * (compared in constant time). A sign-up only ever creates a pending request:
 * staff approve it in the console; nothing is provisioned automatically.
 *
 * CORS: app.js's isAllowedOrigin applies. The website's origin must be
 * https://<APP_DOMAIN>, a subdomain of it (e.g. https://www.<APP_DOMAIN>), or
 * listed in CLIENT_URL.
 */
const crypto = require('crypto');
const express = require('express');
const logger = require('../utils/logger');
const { createPublicApiLimiters } = require('./middleware/rateLimits');
const { listPublicPlans } = require('./billing/billingPlans.service');
const { keyAvailability } = require('./billing/signupRequests.service');
const signups = require('./billing/signups.service');
const { PlatformRequestError } = require('./errors');
const { TenantProvisioningError } = require('./services/tenantProvisioning.service');

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();

/** x-website-key must match WEBSITE_API_KEY when that is set (hashed, so lengths always match). */
const requireWebsiteKey = (req, res, next) => {
  const expected = (process.env.WEBSITE_API_KEY || '').trim();
  if (!expected) return next();
  const given = req.get('x-website-key') || '';
  if (!given || !crypto.timingSafeEqual(digest(given), digest(expected))) {
    return res.status(401).json({ success: false, message: 'Not authorized', code: 'WEBSITE_KEY_INVALID' });
  }
  return next();
};

const isClientError = (err) => err instanceof PlatformRequestError || err instanceof TenantProvisioningError;

/** A new router with its own rate-limit counters (app.js builds one per app). */
const createPublicRouter = () => {
  const router = express.Router();
  const limit = createPublicApiLimiters();

  // GET /api/public/plans — { plans: [{ key, name, description, features, currency, prices, perDriver, maxUsers, trialDays }] }
  router.get('/plans', limit.plans, async (req, res) => {
    res.json({ success: true, ...(await listPublicPlans()) });
  });

  // GET /api/public/signups/key-available?key= — { key, available, reason, message };
  // reason: invalid | reserved | taken (a company has it) | requested (a pending sign-up holds it) | null
  router.get('/signups/key-available', limit.keyCheck, async (req, res) => {
    const key = typeof req.query.key === 'string' ? req.query.key : '';
    res.json({ success: true, ...(await keyAvailability(key)) });
  });

  // POST /api/public/signups — { companyName, subdomain, contactName, email, phone, planKey, billingCycle,
  //   address?, trn?, message?, website (honeypot: leave empty) } → 201 { id, status: 'pending' }
  router.post('/signups', limit.signups, requireWebsiteKey, async (req, res) => {
    const { signup } = await signups.submitSignup({ body: req.body || {}, req });
    res.status(201).json({ success: true, ...signup });
  });

  router.use((req, res) => res.status(404).json({ success: false, message: 'Not found', code: 'NOT_FOUND' }));

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (isClientError(err)) {
      return res.status(err.status).json({
        success: false, message: err.message, code: err.code, ...err.extra,
      });
    }
    logger.error('Public request failed', {
      error: err.message, method: req.method, path: req.originalUrl, ip: req.ip, stack: err.stack,
    });
    return res.status(500).json({ success: false, message: 'Internal server error', code: 'SERVER_ERROR' });
  });

  return router;
};

module.exports = { createPublicRouter, requireWebsiteKey };
