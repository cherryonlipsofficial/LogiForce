/**
 * SubscriptionPlan — what LogiForce sells to companies.
 * Collection: 'subscription_plans' (platform DB only).
 *
 * Prices are per billing cycle; null means the plan isn't offered on that
 * cycle, and at least one cycle must be offered. On top of the cycle price,
 * each active driver above `perDriver.included` costs `perDriver.price` a month.
 *
 * Subscriptions copy the prices when they start (billingMath.pricingSnapshot),
 * so editing a plan never changes what existing subscribers pay.
 *
 * Exports the schema only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');
const { MODULES } = require('../../config/permissions');
const { BILLING_CYCLES } = require('../billing/billingMath');
const { money, currency, wholeNumberValidator } = require('./billingShared');

const PLAN_KEY_PATTERN = /^[a-z][a-z0-9_-]{1,40}$/;

const subscriptionPlanSchema = new Schema(
  {
    // Stable identifier, used by the website and kept on subscriptions.
    key: {
      type: String,
      required: [true, 'Plan key is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [
        PLAN_KEY_PATTERN,
        'Plan key must be 2–41 characters: a lowercase letter, then lowercase letters, digits, hyphens or underscores',
      ],
    },
    name: { type: String, required: [true, 'Plan name is required'], trim: true },
    description: { type: String, trim: true, default: '' },
    // Selling points shown on the website, one per line.
    features: { type: [{ type: String, trim: true }], default: [] },
    currency: currency(),
    prices: {
      monthly: money({ default: null }),
      quarterly: money({ default: null }),
      yearly: money({ default: null }),
    },
    perDriver: {
      price: money({ default: 0 }), // per active driver above `included`, per month
      included: { type: Number, min: 0, default: 0, validate: wholeNumberValidator },
    },
    limits: {
      // null = unlimited
      maxUsers: { type: Number, min: 1, default: null, validate: wholeNumberValidator },
    },
    modules: {
      type: [String],
      default: [],
      validate: {
        validator: (values) => values.every((m) => MODULES.includes(m)),
        message: (props) => {
          const bad = (props.value || []).filter((m) => !MODULES.includes(m));
          return `Unknown module(s) in modules: ${bad.join(', ')}`;
        },
      },
    },
    trialDays: { type: Number, min: 0, max: 365, default: 0, validate: wholeNumberValidator },
    // Listed on the website.
    isPublic: { type: Boolean, default: false },
    // Inactive: no new subscriptions; existing ones keep their snapshot.
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true }
);

subscriptionPlanSchema.index({ isActive: 1, isPublic: 1, sortOrder: 1 });

subscriptionPlanSchema.pre('validate', function () {
  const offered = BILLING_CYCLES.some((cycle) => this.prices?.[cycle] !== null && this.prices?.[cycle] !== undefined);
  if (!offered) this.invalidate('prices', 'A plan needs a price for at least one billing cycle');

  const modules = this.modules || [];
  const unique = [...new Set(modules)];
  if (unique.length !== modules.length) this.modules = unique;
});

/** Cycles this plan is offered on, in monthly → yearly order. */
subscriptionPlanSchema.methods.offeredCycles = function offeredCycles() {
  return BILLING_CYCLES.filter((cycle) => this.prices?.[cycle] !== null && this.prices?.[cycle] !== undefined);
};

module.exports = { schema: subscriptionPlanSchema, PLAN_KEY_PATTERN };
