/**
 * Shared set-up for the billing tests: in-memory platform models (fakeDb),
 * fake company databases holding only drivers, and a stubbed mailer.
 *
 * Require this BEFORE any billing service: it replaces getPlatformModels,
 * connectionManager.getConnectionForTenant and utils/email#sendMail.
 */
process.env.NODE_ENV = 'test';
process.env.APP_DOMAIN = 'logiforce.test';
process.env.MONGODB_BASE_URI = 'mongodb://tenant-db.invalid'; // only to build URIs; never opened
process.env.EMAIL_DEV_LOG = 'false';
delete process.env.BILLING_JOB_DISABLED;

const mongoose = require('mongoose');
const { makeModel, clone } = require('./fakeDb');

const platformModels = require('../../src/platform/models');
const platform = {};
platformModels.getPlatformModels = () => platform;

const connectionManager = require('../../src/config/connectionManager');
const emailUtils = require('../../src/utils/email');
const logger = require('../../src/utils/logger');

const day = (iso) => new Date(`${iso}T00:00:00.000Z`);
const at = (isoDateTime) => new Date(isoDateTime);
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

// ── Company databases: drivers only ──
const companyDbs = new Map(); // dbName → { Driver, opened }
const dbFor = (dbName) => {
  if (!companyDbs.has(dbName)) companyDbs.set(dbName, { Driver: makeModel([]), opened: 0 });
  return companyDbs.get(dbName);
};
connectionManager.getConnectionForTenant = async (tenantConfig) => {
  const db = dbFor(tenantConfig.dbName);
  db.opened += 1;
  return { models: { Driver: db.Driver } };
};
const companyDb = (key) => dbFor(`logiforce_${key.replace(/-/g, '_')}`);
const companyDbOpens = () => [...companyDbs.values()].reduce((n, db) => n + db.opened, 0);

// ── Mail ──
const mail = { sent: [], failNext: null };
emailUtils.sendMail = async (message) => {
  if (mail.failNext) {
    const error = mail.failNext;
    mail.failNext = null;
    throw error;
  }
  mail.sent.push(message);
  return { id: `mail-${mail.sent.length}` };
};

// ── Platform models ──
const resetPlatform = () => {
  platform.Tenant = makeModel([], { unique: ['key'] });
  platform.SubscriptionPlan = makeModel([], { unique: ['key'] });
  platform.TenantSubscription = makeModel([], { unique: ['tenantKey'] });
  platform.SubscriptionInvoice = makeModel([], {
    unique: ['invoiceNo', { field: 'periodKey', when: (d) => typeof d.periodKey === 'string' }],
  });
  platform.SignupRequest = makeModel([], { unique: ['requestId'] });
  platform.BillingSettings = makeModel([], { unique: ['key'] });
  platform.PlatformCounter = makeModel([]);
  platform.PlatformAuditLog = {
    entries: [],
    record: async ({ req, ...entry }) => {
      platform.PlatformAuditLog.entries.push(clone(entry));
    },
  };
  companyDbs.clear();
  mail.sent = [];
  mail.failNext = null;
};

const audits = (action) => platform.PlatformAuditLog.entries.filter((e) => !action || e.action === action);

const STAFF = Object.freeze({ userId: new mongoose.Types.ObjectId(), email: 'owner@platform.test' });

const addTenant = (key, { status = 'active', drivers = 0, name, contact, adminEmail } = {}) => {
  const doc = {
    _id: new mongoose.Types.ObjectId(),
    key,
    name: name || `${key[0].toUpperCase()}${key.slice(1)} LLC`,
    dbName: `logiforce_${key.replace(/-/g, '_')}`,
    status,
    enabledModules: [],
    roleTemplateKeys: [],
    limits: { maxUsers: null },
    contact: contact || { name: 'Accounts', email: `accounts@${key}.ae`, phone: '+971 4 000 0000' },
    adminEmail: adminEmail ?? `admin@${key}.ae`,
  };
  platform.Tenant.docs.push(doc);
  setDrivers(key, drivers);
  return doc;
};

/** Give a company `active` active drivers (plus a couple that don't count). */
function setDrivers(key, active) {
  const db = dbFor(`logiforce_${key.replace(/-/g, '_')}`);
  db.Driver.docs = [
    ...Array.from({ length: active }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), name: `D${i}`, status: 'active' })),
    { _id: new mongoose.Types.ObjectId(), name: 'Left', status: 'resigned' },
    { _id: new mongoose.Types.ObjectId(), name: 'New', status: 'draft' },
  ];
}

const tenantStatus = (key) => platform.Tenant.docs.find((t) => t.key === key)?.status;

const SELLER = Object.freeze({
  seller: {
    name: 'LogiForce Technologies FZ-LLC', address: 'Dubai, UAE', trn: '100123456700003', email: 'billing@logiforce.com', phone: '',
  },
  bank: {
    accountName: 'LogiForce Technologies FZ-LLC', bankName: 'Emirates NBD', accountNo: '1010101010', iban: 'AE070331234567890123456', swift: 'EBILAEAD',
  },
});

/** Store billing settings directly (seller configured unless overridden). */
const setSettings = (overrides = {}) => {
  platform.BillingSettings.docs = [{
    _id: new mongoose.Types.ObjectId(),
    key: 'default',
    ...clone(SELLER),
    invoicePrefix: 'LF',
    currency: 'AED',
    vatRate: 5,
    paymentTermsDays: 7,
    graceDays: 14,
    autoSuspend: false,
    emailInvoices: false,
    notifyEmail: '',
    invoiceFooter: '',
    ...overrides,
  }];
};

/** A plan row. Growth: 500/month, 1350/quarter, 5000/year; 10 per driver above 20. */
const addPlan = (overrides = {}) => {
  const doc = {
    _id: new mongoose.Types.ObjectId(),
    key: 'growth',
    name: 'Growth',
    description: '',
    features: [],
    currency: 'AED',
    prices: { monthly: 500, quarterly: 1350, yearly: 5000 },
    perDriver: { price: 10, included: 20 },
    limits: { maxUsers: null },
    modules: [],
    trialDays: 0,
    isPublic: true,
    isActive: true,
    sortOrder: 0,
    ...overrides,
  };
  platform.SubscriptionPlan.docs.push(doc);
  return doc;
};

const subOf = (key) => platform.TenantSubscription.docs.find((s) => s.tenantKey === key);
const invoicesOf = (key) => platform.SubscriptionInvoice.docs.filter((i) => i.tenantKey === key)
  .sort((a, b) => a.invoiceNo.localeCompare(b.invoiceNo));

/** Silence logger output for a test file. */
const quietLogs = () => {
  const saved = { error: logger.error, warn: logger.warn, info: logger.info };
  logger.error = () => {};
  logger.warn = () => {};
  logger.info = () => {};
  return () => Object.assign(logger, saved);
};

module.exports = {
  platform,
  mail,
  STAFF,
  SELLER,
  day,
  at,
  iso,
  resetPlatform,
  audits,
  addTenant,
  setDrivers,
  tenantStatus,
  setSettings,
  addPlan,
  subOf,
  invoicesOf,
  companyDb,
  companyDbOpens,
  quietLogs,
};
