/**
 * SignupRequest — a company that asked for LogiForce on the website, waiting
 * for staff to approve (provision + subscribe) or reject it.
 * Collection: 'signup_requests' (platform DB only).
 *
 * `requestId` comes from the website and is unique, so re-posting the same
 * form returns the same request instead of creating a second one.
 *
 * Exports the schema only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');
const { BILLING_CYCLES } = require('../billing/billingMath');
const { PLAN_KEY_PATTERN } = require('./SubscriptionPlan');
const { email, billingContactSchema, actorSchema } = require('./billingShared');

// pending:   waiting for staff.
// approving: an approval is running (approval.startedAt is its lock); a failed
//            attempt goes back to pending with approvalError set.
// approved / rejected: decided; final.
const SIGNUP_STATUSES = Object.freeze(['pending', 'approving', 'approved', 'rejected']);

const signupRequestSchema = new Schema(
  {
    requestId: {
      type: String,
      required: [true, 'requestId is required'],
      unique: true,
      trim: true,
      maxlength: [100, 'requestId is too long'],
    },
    status: { type: String, enum: SIGNUP_STATUSES, default: 'pending' },

    company: {
      name: { type: String, required: [true, 'Company name is required'], trim: true },
      desiredKey: { type: String, lowercase: true, trim: true, default: '' },
    },
    admin: {
      name: { type: String, required: [true, 'Admin name is required'], trim: true },
      email: {
        ...email('Admin email is not valid'),
        required: [true, 'Admin email is required'],
        default: undefined,
      },
    },
    contact: {
      phone: { type: String, trim: true, default: '' },
    },
    planKey: { type: String, required: [true, 'planKey is required'], match: PLAN_KEY_PATTERN },
    billingCycle: { type: String, enum: BILLING_CYCLES, required: [true, 'billingCycle is required'] },
    billingContact: { type: billingContactSchema, default: () => ({}) },
    // Free text from the website's sign-up form (/api/public/signups).
    message: { type: String, trim: true, maxlength: [2000, 'message is too long'], default: '' },

    source: {
      ip: { type: String, default: '' },
      userAgent: { type: String, default: '' },
    },

    // The form staff approved with (key, modules, plan, cycle, trial days, ...).
    // startedAt is the running attempt's lock; firstStartedAt the first attempt
    // (a company created after it with the request's key and admin is ours).
    approval: {
      startedAt: { type: Date, default: null },
      firstStartedAt: { type: Date, default: null },
      form: { type: Schema.Types.Mixed, default: null },
    },
    approvalError: {
      type: new Schema({ step: String, message: String, at: Date }, { _id: false }),
      default: null,
    },
    provisionedAt: { type: Date, default: null },
    tenantKey: { type: String, default: null },
    subscriptionId: { type: Schema.Types.ObjectId, ref: 'TenantSubscription', default: null },

    decidedBy: { type: actorSchema, default: null },
    decidedAt: { type: Date, default: null },
    rejectReason: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

signupRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = { schema: signupRequestSchema, SIGNUP_STATUSES };
