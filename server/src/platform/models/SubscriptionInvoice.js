/**
 * SubscriptionInvoice — a tax invoice LogiForce issues to a company for one
 * subscription period. Collection: 'subscription_invoices' (platform DB only).
 *
 * Self-contained: seller, buyer, plan, lines and totals are snapshots taken at
 * issue, so the PDF can always be re-rendered identically. Issued content
 * never changes; an unpaid invoice is voided (kept, with its reason), not
 * edited or deleted.
 *
 * One live invoice per period: `periodKey` ("<subscriptionId>:YYYY-MM-DD",
 * billingMath.periodKeyFor) has a unique index that only covers documents
 * where it is a string. Voiding $unsets it, so the period can be billed again.
 *
 * Exports the schema only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');
const { BILLING_CYCLES } = require('../billing/billingMath');
const {
  INVOICE_STATUSES, INVOICE_REASONS, PAYMENT_METHODS, isMoney, money, currency, email, wholeNumberValidator, actorSchema,
} = require('./billingShared');

const lineSchema = new Schema(
  {
    description: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 0 },
    unitPrice: money({ required: true }),
    amount: money({ required: true }),
  },
  { _id: false }
);

// A payment recorded by staff. Has an _id so it can be referred to later.
const paymentSchema = new Schema(
  {
    amount: {
      type: Number,
      required: [true, 'Payment amount is required'],
      validate: {
        validator: (v) => isMoney(v) && v > 0,
        message: 'Payment amount must be more than 0 with at most 2 decimals',
      },
    },
    method: { type: String, enum: PAYMENT_METHODS, required: [true, 'Payment method is required'] },
    reference: { type: String, trim: true, default: '' },
    note: { type: String, trim: true, default: '' },
    receivedAt: { type: Date, required: [true, 'receivedAt is required'] },
    recordedBy: { type: actorSchema, default: () => ({}) },
    recordedAt: { type: Date, default: Date.now },
    // A reversed payment stays on record but no longer counts towards amountPaid.
    reversedAt: { type: Date, default: null },
    reversedBy: { type: actorSchema, default: null },
    reverseReason: { type: String, trim: true, default: '' },
  },
  { _id: true }
);

const sellerSchema = new Schema(
  {
    name: { type: String, default: '' },
    address: { type: String, default: '' },
    trn: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    bank: {
      accountName: { type: String, default: '' },
      bankName: { type: String, default: '' },
      accountNo: { type: String, default: '' },
      iban: { type: String, default: '' },
      swift: { type: String, default: '' },
    },
  },
  { _id: false }
);

const billToSchema = new Schema(
  {
    companyName: { type: String, default: '' },
    name: { type: String, default: '' }, // legal name from the billing contact
    email: email('Bill-to email is not valid'),
    phone: { type: String, default: '' },
    address: { type: String, default: '' },
    trn: { type: String, default: '' },
  },
  { _id: false }
);

const subscriptionInvoiceSchema = new Schema(
  {
    invoiceNo: { type: String, required: [true, 'invoiceNo is required'], unique: true, trim: true },
    tenantKey: { type: String, required: [true, 'tenantKey is required'], lowercase: true, trim: true },
    subscriptionId: {
      type: Schema.Types.ObjectId, ref: 'TenantSubscription', required: [true, 'subscriptionId is required'],
    },
    // Unset when voided; see the index below.
    periodKey: { type: String },
    // Why it was issued.
    reason: { type: String, enum: INVOICE_REASONS, required: [true, 'reason is required'] },
    // The invoice this one replaces (plan changed during the period).
    supersedes: { type: Schema.Types.ObjectId, ref: 'SubscriptionInvoice', default: null },
    period: {
      start: { type: Date, required: [true, 'period.start is required'] },
      end: { type: Date, required: [true, 'period.end is required'] }, // exclusive
      label: { type: String, default: '' }, // "04 Dec 2026 – 03 Jan 2027"
    },
    plan: {
      key: { type: String, default: '' },
      name: { type: String, default: '' },
      billingCycle: { type: String, enum: BILLING_CYCLES },
    },
    currency: currency(),
    seller: { type: sellerSchema, default: () => ({}) },
    billTo: { type: billToSchema, default: () => ({}) },
    // Settings' invoiceFooter at issue, printed at the bottom of the PDF.
    footer: { type: String, default: '' },
    lines: {
      type: [lineSchema],
      validate: { validator: (v) => Array.isArray(v) && v.length > 0, message: 'An invoice needs at least one line' },
    },
    activeDrivers: { type: Number, min: 0, default: 0, validate: wholeNumberValidator },

    subtotal: money({ required: true }),
    discountPercent: { type: Number, min: 0, max: 100, default: 0 },
    discountAmount: money({ default: 0 }),
    vatRate: { type: Number, min: 0, max: 100, required: [true, 'vatRate is required'] },
    vatAmount: money({ default: 0 }),
    total: money({ required: true }),
    amountPaid: money({ default: 0 }),

    // 'overdue' is derived (open and past dueDate), never stored.
    status: { type: String, enum: INVOICE_STATUSES, default: 'open' },
    issueDate: { type: Date, required: [true, 'issueDate is required'] },
    dueDate: { type: Date, required: [true, 'dueDate is required'] },
    paidAt: { type: Date, default: null },
    payments: { type: [paymentSchema], default: [] },

    voidedAt: { type: Date, default: null },
    voidedBy: { type: actorSchema, default: null },
    voidReason: { type: String, trim: true, default: '' },

    emailedAt: { type: Date, default: null },
    emailError: { type: String, default: null },
  },
  { timestamps: true }
);

subscriptionInvoiceSchema.index(
  { periodKey: 1 },
  { unique: true, partialFilterExpression: { periodKey: { $type: 'string' } } }
);
subscriptionInvoiceSchema.index({ tenantKey: 1, issueDate: -1 });
subscriptionInvoiceSchema.index({ subscriptionId: 1, 'period.start': 1 });
subscriptionInvoiceSchema.index({ status: 1, dueDate: 1 });
// Platform dashboard (billing/billingDashboard.service.js): invoiced per month and
// VAT per quarter read every company's invoices by issue date (the index above
// starts with tenantKey, so it can't serve them); collected per month reads
// payments by the date they were received.
subscriptionInvoiceSchema.index({ issueDate: -1 });
subscriptionInvoiceSchema.index({ 'payments.receivedAt': -1 });

subscriptionInvoiceSchema.pre('validate', function () {
  if (this.period?.start && this.period?.end && this.period.end <= this.period.start) {
    this.invalidate('period.end', 'period.end must be after period.start');
  }
  if (this.issueDate && this.dueDate && this.dueDate < this.issueDate) {
    this.invalidate('dueDate', 'dueDate can\'t be before issueDate');
  }
  if (typeof this.amountPaid === 'number' && typeof this.total === 'number' && this.amountPaid > this.total) {
    this.invalidate('amountPaid', 'amountPaid can\'t be more than the invoice total');
  }
});

module.exports = { schema: subscriptionInvoiceSchema };
