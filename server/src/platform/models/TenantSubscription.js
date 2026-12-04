/**
 * TenantSubscription — a company's subscription. One per company (unique
 * tenantKey). Collection: 'tenant_subscriptions' (platform DB only).
 *
 * A company without one behaves exactly as before billing existed.
 *
 * The plan is a snapshot (billingMath.pricingSnapshot): editing the plan
 * doesn't change this subscription until its plan is changed or re-applied.
 * Periods are whole UTC days, [currentPeriodStart, currentPeriodEnd), renewed
 * on `anchorDay` clamped to the month's length.
 *
 * Exports the schema only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');
const { BILLING_CYCLES } = require('../billing/billingMath');
const { TENANT_KEY_PATTERN, TENANT_KEY_RULE } = require('./Tenant');
const { PLAN_KEY_PATTERN } = require('./SubscriptionPlan');
const {
  SUBSCRIPTION_STATUSES, money, currency, wholeNumberValidator, billingContactSchema,
} = require('./billingShared');

const pendingChangeSchema = new Schema(
  {
    planKey: { type: String, required: true, match: PLAN_KEY_PATTERN },
    billingCycle: { type: String, enum: BILLING_CYCLES, required: true },
    requestedAt: { type: Date, required: true },
  },
  { _id: false }
);

const tenantSubscriptionSchema = new Schema(
  {
    tenantKey: {
      type: String,
      required: [true, 'tenantKey is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [TENANT_KEY_PATTERN, `tenantKey must be ${TENANT_KEY_RULE}`],
    },

    // ── Plan snapshot ──
    planKey: { type: String, required: [true, 'planKey is required'], match: PLAN_KEY_PATTERN },
    planName: { type: String, required: [true, 'planName is required'], trim: true },
    billingCycle: { type: String, enum: BILLING_CYCLES, required: [true, 'billingCycle is required'] },
    pricing: {
      currency: currency(),
      basePrice: money({ required: [true, 'pricing.basePrice is required'] }),
      perDriverPrice: money({ default: 0 }),
      includedDrivers: { type: Number, min: 0, default: 0, validate: wholeNumberValidator },
    },
    discountPercent: { type: Number, min: 0, max: 100, default: 0 },

    status: { type: String, enum: SUBSCRIPTION_STATUSES, default: 'active' },
    startedAt: { type: Date, required: [true, 'startedAt is required'] },
    trialEndsAt: { type: Date, default: null },
    // Day of month periods renew on (clamped to shorter months).
    anchorDay: {
      type: Number, min: 1, max: 31, required: [true, 'anchorDay is required'], validate: wholeNumberValidator,
    },
    currentPeriodStart: { type: Date, required: [true, 'currentPeriodStart is required'] },
    currentPeriodEnd: { type: Date, required: [true, 'currentPeriodEnd is required'] }, // exclusive
    // When the billing job next has something to do (normally currentPeriodEnd); null = nothing.
    nextBillingAt: { type: Date, default: null },

    cancelAtPeriodEnd: { type: Boolean, default: false },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, trim: true, default: '' },

    // Applied at the next renewal; null when nothing is scheduled.
    pendingChange: { type: pendingChangeSchema, default: null },

    billingContact: { type: billingContactSchema, default: () => ({}) },

    // True only while billing itself has the company suspended for an unpaid
    // invoice; a payment reactivates such a company, never one staff suspended.
    suspendedForNonPayment: { type: Boolean, default: false },

    notes: { type: String, trim: true, default: '' },

    // Short lock taken by whoever is billing this subscription (the job on any
    // server, or a staff action that issues / voids invoices). Expires by itself.
    lock: { type: new Schema({ token: String, until: Date }, { _id: false }), default: null },
    // Set while a "change plan now" replaces this invoice; the job finishes the
    // replacement if the change was interrupted.
    rebillInvoiceId: { type: Schema.Types.ObjectId, ref: 'SubscriptionInvoice', default: null },
  },
  { timestamps: true }
);

tenantSubscriptionSchema.index({ status: 1, nextBillingAt: 1 });

tenantSubscriptionSchema.pre('validate', function () {
  if (this.currentPeriodStart && this.currentPeriodEnd && this.currentPeriodEnd <= this.currentPeriodStart) {
    this.invalidate('currentPeriodEnd', 'currentPeriodEnd must be after currentPeriodStart');
  }
  if (this.status === 'trialing' && !this.trialEndsAt) {
    this.invalidate('trialEndsAt', 'A trialing subscription needs trialEndsAt');
  }
});

module.exports = { schema: tenantSubscriptionSchema };
