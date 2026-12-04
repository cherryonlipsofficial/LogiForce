/**
 * Rate limits for the public platform routes: sign-in, set-password, the
 * website's server-to-server sign-up routes, and /api/public (the website's
 * visitors' browsers).
 *
 * They key on req.ip, which is the real client IP only because server.js sets
 * app.set('trust proxy', 1) (one proxy in front: Render, or nginx in
 * docker-compose). The store is in memory, per server process.
 */
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { normalizeEmail } = require('../services/platformUser.service');

const FIFTEEN_MINUTES = 15 * 60 * 1000;

const rateLimited = (req, res, next, options) => res.status(options.statusCode).json({
  success: false,
  message: 'Too many requests. Please try again later.',
  code: 'RATE_LIMITED',
});

const base = {
  windowMs: FIFTEEN_MINUTES,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimited,
};

// POST /auth/login: 20 per 15 min per IP ...
const loginIpLimiter = rateLimit({ ...base, limit: 20 });

// ... and 5 per 15 min per IP + email.
const loginIpEmailLimiter = rateLimit({
  ...base,
  limit: 5,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
    return `${ipKeyGenerator(req.ip)}|${email}`;
  },
});

// POST /auth/verify-otp and /auth/resend-otp share one budget: 10 per 15 min per IP.
const otpLimiter = rateLimit({ ...base, limit: 10 });

// GET/POST /auth/set-password share one budget: 10 per 15 min per IP.
const setPasswordLimiter = rateLimit({ ...base, limit: 10 });

// /public/* (the website's server calls them for its visitors, so mostly one
// IP): 300 per 15 min per IP, which still makes guessing X-Signup-Key useless.
const publicSignupLimiter = rateLimit({ ...base, limit: 300 });

/**
 * /api/public/* (Logiforce.com visitors' browsers call it directly, so the IP
 * is the visitor's). A fresh set, with its own in-memory counters, for each
 * router built by platform/public.routes.js.
 */
const createPublicApiLimiters = () => ({
  // GET /api/public/plans: 60 per minute per IP.
  plans: rateLimit({ ...base, windowMs: 60 * 1000, limit: 60 }),
  // GET /api/public/signups/key-available: 30 per minute per IP.
  keyCheck: rateLimit({ ...base, windowMs: 60 * 1000, limit: 30 }),
  // POST /api/public/signups: 5 per hour per IP.
  signups: rateLimit({ ...base, windowMs: 60 * 60 * 1000, limit: 5 }),
});

module.exports = {
  loginIpLimiter, loginIpEmailLimiter, otpLimiter, setPasswordLimiter, publicSignupLimiter, createPublicApiLimiters,
};
