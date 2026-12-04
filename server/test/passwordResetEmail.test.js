/**
 * Forgot-password emails must not claim "sent" when they were not.  npm test
 *
 * Runs the real resolveTenant and auth routes in an Express app with the
 * storage and the email module faked, so no MongoDB and no Resend are needed.
 */
process.env.NODE_ENV = 'test';
process.env.APP_DOMAIN = 'logiforce.test';
process.env.JWT_SECRET = 'test-jwt-secret-for-password-reset-email';
process.env.MONGODB_BASE_URI = 'mongodb://tenant-db.invalid'; // never opened

require('express-async-errors');
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');

// ── Fake email module: must be in place before auth.routes loads ──

const email = require('../src/utils/email');
const mail = { configured: true, fail: false, sent: [] };
email.isEmailConfigured = () => mail.configured;
const fakeSend = async (args) => {
  if (mail.fail) throw new Error('The example.com domain is not verified');
  mail.sent.push(args);
  return { id: 'fake' };
};
email.sendOtpEmail = fakeSend;
email.sendPasswordResetEmail = fakeSend;

// ── Fake platform DB and tenant DB ──

const tenant = { _id: new mongoose.Types.ObjectId(), key: 'alpha', name: 'Alpha LLC', dbName: 'logiforce_alpha', status: 'active', roleTemplateKeys: [] };
const platformModels = require('../src/platform/models');
platformModels.getPlatformModels = () => ({
  Tenant: { db: { readyState: 1 }, findOne: ({ key }) => ({ lean: async () => (key === tenant.key ? tenant : null) }) },
});

const query = (resolve) => {
  const q = {
    select: () => q,
    populate: () => q,
    lean: () => q,
    then: (onFulfilled, onRejected) => Promise.resolve().then(resolve).then(onFulfilled, onRejected),
  };
  return q;
};
const user = {
  _id: new mongoose.Types.ObjectId(),
  name: 'Alpha Admin',
  email: 'admin@alpha.test',
  isActive: true,
  async save() { return this; },
};
const connection = {
  models: {
    User: { findOne: (filter) => query(() => (filter.email === user.email ? user : null)) },
    AuditLog: { create: async () => ({}) },
  },
};
const connectionManager = require('../src/config/connectionManager');
connectionManager.getConnectionForTenant = async () => connection;

// ── App under test ──

const { resolveTenant } = require('../src/middleware/tenant');
const errorHandler = require('../src/middleware/errorHandler');
const logger = require('../src/utils/logger');

const app = express();
app.set('trust proxy', true); // each request below gets its own client IP, so the reset rate limit never trips
app.use(express.json());
app.use('/api', resolveTenant);
app.use('/api/auth', require('../src/modules/shared/auth.routes'));
app.use(errorHandler);

let server;
let baseUrl;
let clientIp = 0;
const post = async (route, body) => {
  clientIp += 1;
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-id': tenant.key, 'x-forwarded-for': `10.0.0.${clientIp}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

before(async () => {
  for (const level of ['info', 'warn', 'error']) logger[level] = () => {};
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => { server.close(resolve); });
});

beforeEach(() => {
  mail.configured = true;
  mail.fail = false;
  mail.sent = [];
});

const routes = [
  ['/api/auth/forgot-password-otp', (to) => ({ email: to })],
  ['/api/auth/forgot-password', (to) => ({ email: to })],
  ['/api/auth/send-otp', (to) => ({ email: to, purpose: 'password_reset' })],
];

for (const [route, body] of routes) {
  describe(route, () => {
    test('sends the email and answers 200 for a known account', async () => {
      const res = await post(route, body(user.email));
      assert.equal(res.status, 200);
      assert.equal(mail.sent.length, 1);
      assert.equal(mail.sent[0].to, user.email);
    });

    test('answers 200 without sending for an unknown account', async () => {
      const res = await post(route, body('nobody@alpha.test'));
      assert.equal(res.status, 200);
      assert.equal(mail.sent.length, 0);
    });

    test('answers 503 when no email provider is configured', async () => {
      mail.configured = false;
      const res = await post(route, body('nobody@alpha.test'));
      assert.equal(res.status, 503);
      assert.match(res.body.message, /couldn't send the email/);
    });

    test('answers 503, without provider details, when the send fails', async () => {
      mail.fail = true;
      const res = await post(route, body(user.email));
      assert.equal(res.status, 503);
      assert.match(res.body.message, /couldn't send the email/);
      assert.doesNotMatch(res.body.message, /domain/);
    });
  });
}
