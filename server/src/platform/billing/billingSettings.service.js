/**
 * Billing settings: LogiForce's seller details and the billing rules.
 *
 *   getBillingSettings     GET   /api/platform/billing/settings   (step 3)
 *   updateBillingSettings  PATCH /api/platform/billing/settings   (step 3)
 *   assertCanIssue         before any invoice is issued
 *
 * One document ({ key: 'default' }); until it exists, the defaults apply.
 */
const platformModels = require('../models');
const {
  BILLING_SETTINGS_KEY, DEFAULT_BILLING_SETTINGS,
} = require('../models/BillingSettings');
const { SYSTEM_ACTOR } = require('../services/platformUser.service');
const { conflict } = require('../errors');
const {
  checkDoc, assertKnownFields, pick, changedFields,
} = require('./schemaCheck');

const SETTINGS_FIELDS = Object.freeze([
  'seller', 'bank', 'invoicePrefix', 'currency', 'vatRate', 'paymentTermsDays', 'graceDays',
  'autoSuspend', 'emailInvoices', 'notifyEmail', 'invoiceFooter',
]);

const withDefaults = (doc) => ({
  ...DEFAULT_BILLING_SETTINGS,
  ...pick(doc || {}, ['_id', ...SETTINGS_FIELDS, 'updatedAt']),
  seller: { ...DEFAULT_BILLING_SETTINGS.seller, ...(doc?.seller || {}) },
  bank: { ...DEFAULT_BILLING_SETTINGS.bank, ...(doc?.bank || {}) },
});

/** The settings, defaults filled in. `_id` is absent until they are first saved. */
const getBillingSettings = async () => {
  const { BillingSettings } = platformModels.getPlatformModels();
  const doc = await BillingSettings.findOne({ key: BILLING_SETTINGS_KEY }).lean();
  return withDefaults(doc);
};

/**
 * No tax invoice without the seller's legal name and TRN.
 * @throws 409 BILLING_NOT_CONFIGURED
 */
const assertCanIssue = (settings) => {
  if (!settings?.seller?.name || !settings?.seller?.trn) {
    throw conflict('BILLING_NOT_CONFIGURED',
      'Set the seller\'s legal name and TRN in billing settings before issuing invoices.');
  }
};

/**
 * Change some settings. `seller` and `bank` are merged field by field.
 * @returns {{ settings: object, changed: string[] }}
 */
const updateBillingSettings = async ({ body = {}, actor = SYSTEM_ACTOR, req } = {}) => {
  assertKnownFields(body, SETTINGS_FIELDS, 'billing settings');
  for (const group of ['seller', 'bank']) {
    if (body[group] !== undefined) assertKnownFields(body[group], Object.keys(DEFAULT_BILLING_SETTINGS[group]), group);
  }
  const { BillingSettings, PlatformAuditLog } = platformModels.getPlatformModels();
  const current = await getBillingSettings();

  const merged = {
    ...pick(current, SETTINGS_FIELDS),
    ...body,
    seller: { ...current.seller, ...(body.seller || {}) },
    bank: { ...current.bank, ...(body.bank || {}) },
  };
  const cast = await checkDoc('BillingSettings', { ...merged, key: BILLING_SETTINGS_KEY });
  const next = pick(cast, SETTINGS_FIELDS);
  const changed = changedFields(current, next, SETTINGS_FIELDS);
  if (changed.length === 0) return { settings: current, changed };

  const set = pick(next, changed);
  const saved = await BillingSettings.findOneAndUpdate(
    { key: BILLING_SETTINGS_KEY },
    { $set: set },
    { upsert: true, new: true, runValidators: true }
  ).lean();

  await PlatformAuditLog.record({
    actor,
    action: 'billingSettings.update',
    targetType: 'BillingSettings',
    targetId: saved._id,
    targetKey: BILLING_SETTINGS_KEY,
    before: pick(current, changed),
    after: set,
    req,
  });
  return { settings: withDefaults(saved), changed };
};

module.exports = {
  SETTINGS_FIELDS, getBillingSettings, updateBillingSettings, assertCanIssue,
};
