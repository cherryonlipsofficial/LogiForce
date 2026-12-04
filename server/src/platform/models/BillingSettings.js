/**
 * BillingSettings — LogiForce's own details as the seller, and the billing
 * rules. One document, key 'default' (unique). It keeps an ObjectId _id so
 * audit entries can point at it. Collection: 'platform_billing_settings'
 * (platform DB only).
 *
 * Read with DEFAULT_BILLING_SETTINGS merged in when the document doesn't exist
 * yet. A tax invoice must not be issued until seller.name and seller.trn are set.
 *
 * Exports the schema only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');
const { INVOICE_PREFIX_PATTERN, currency, email, wholeNumberValidator } = require('./billingShared');

const BILLING_SETTINGS_KEY = 'default';

const DEFAULT_BILLING_SETTINGS = Object.freeze({
  seller: Object.freeze({ name: '', address: '', trn: '', email: '', phone: '' }),
  bank: Object.freeze({ accountName: '', bankName: '', accountNo: '', iban: '', swift: '' }),
  invoicePrefix: 'LF',
  currency: 'AED',
  vatRate: 5,
  paymentTermsDays: 7,
  graceDays: 14,
  autoSuspend: false,
  emailInvoices: true,
  notifyEmail: '',
  invoiceFooter: '',
});

const D = DEFAULT_BILLING_SETTINGS;
const text = (def = '') => ({ type: String, trim: true, default: def });

const billingSettingsSchema = new Schema(
  {
    // Singleton: read and upsert with { key: BILLING_SETTINGS_KEY }.
    key: {
      type: String, default: BILLING_SETTINGS_KEY, enum: [BILLING_SETTINGS_KEY], unique: true, immutable: true,
    },
    seller: {
      name: text(), // legal name on the tax invoice
      address: text(),
      trn: text(), // LogiForce's tax registration number
      email: email('Seller email is not valid'),
      phone: text(),
    },
    bank: {
      accountName: text(),
      bankName: text(),
      accountNo: text(),
      iban: text(),
      swift: text(),
    },
    invoicePrefix: {
      type: String,
      uppercase: true,
      trim: true,
      default: D.invoicePrefix,
      match: [INVOICE_PREFIX_PATTERN, 'Invoice prefix must be 1–10 capital letters or digits, starting with a letter'],
    },
    currency: { ...currency(), default: D.currency },
    vatRate: { type: Number, min: 0, max: 100, default: D.vatRate }, // percent
    paymentTermsDays: { type: Number, min: 0, max: 365, default: D.paymentTermsDays, validate: wholeNumberValidator },
    // Days past the due date before an unpaid company may be suspended.
    graceDays: { type: Number, min: 0, max: 365, default: D.graceDays, validate: wholeNumberValidator },
    // Off by default: billing never suspends a company unless this is turned on.
    autoSuspend: { type: Boolean, default: D.autoSuspend },
    emailInvoices: { type: Boolean, default: D.emailInvoices },
    // Where billing notices for staff go (failed emails, new sign-ups, ...).
    notifyEmail: email('Notification email is not valid'),
    invoiceFooter: text(),
  },
  { timestamps: true }
);

module.exports = { schema: billingSettingsSchema, BILLING_SETTINGS_KEY, DEFAULT_BILLING_SETTINGS };
