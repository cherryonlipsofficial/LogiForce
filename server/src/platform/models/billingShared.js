/**
 * Schema pieces shared by the billing models (SubscriptionPlan,
 * TenantSubscription, SubscriptionInvoice, SignupRequest, BillingSettings).
 * Not a model.
 */
const { Schema } = require('mongoose');
const { round2 } = require('../billing/billingMath');

const EMAIL_OR_EMPTY = /^$|^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const INVOICE_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/;

const SUBSCRIPTION_STATUSES = Object.freeze(['trialing', 'active', 'past_due', 'cancelled']);
const INVOICE_STATUSES = Object.freeze(['open', 'paid', 'void']);
const INVOICE_REASONS = Object.freeze(['start', 'renewal', 'trial_end', 'plan_change']);
const LIVE_SUBSCRIPTION_STATUSES = Object.freeze(['trialing', 'active', 'past_due']);
const PAYMENT_METHODS = Object.freeze(['bank_transfer', 'cheque', 'cash', 'card', 'other']);

/** A money amount: finite, at least 0, at most 2 decimals (null passes; use required to refuse it). */
const isMoney = (v) => v === null || v === undefined
  || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && round2(v) === v);
const moneyValidator = {
  validator: isMoney,
  message: (props) => `${props.path} must be an amount of at least 0 with at most 2 decimals`,
};

const wholeNumberValidator = {
  validator: (v) => v === null || v === undefined || Number.isInteger(v),
  message: (props) => `${props.path} must be a whole number`,
};

/** Money path definition. `extra` adds e.g. required / default. */
const money = (extra = {}) => ({ type: Number, min: 0, validate: moneyValidator, ...extra });

const currency = () => ({
  type: String,
  uppercase: true,
  trim: true,
  default: 'AED',
  match: [CURRENCY_PATTERN, 'Currency must be a 3-letter ISO code, e.g. AED'],
});

const email = (message) => ({
  type: String,
  trim: true,
  lowercase: true,
  default: '',
  match: [EMAIL_OR_EMPTY, message],
});

// Who pays: the buyer block of the tax invoice. Free text so a website sign-up
// can leave parts empty until staff complete them.
const billingContactSchema = new Schema(
  {
    name: { type: String, trim: true, default: '' }, // legal name
    email: email('Billing email is not valid'),
    phone: { type: String, trim: true, default: '' },
    address: { type: String, trim: true, default: '' },
    trn: { type: String, trim: true, default: '' }, // UAE tax registration number, if any
  },
  { _id: false }
);

// A platform user (or 'system:billing') that did something.
const actorSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'PlatformUser', default: null },
    email: { type: String, default: '' },
  },
  { _id: false }
);

module.exports = {
  EMAIL_OR_EMPTY,
  CURRENCY_PATTERN,
  INVOICE_PREFIX_PATTERN,
  SUBSCRIPTION_STATUSES,
  INVOICE_STATUSES,
  INVOICE_REASONS,
  LIVE_SUBSCRIPTION_STATUSES,
  PAYMENT_METHODS,
  isMoney,
  moneyValidator,
  wholeNumberValidator,
  money,
  currency,
  email,
  billingContactSchema,
  actorSchema,
};
