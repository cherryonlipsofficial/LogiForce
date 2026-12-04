/**
 * PlatformCounter — atomic sequences, e.g. invoice numbers.
 * Collection: 'platform_counters' (platform DB only).
 *
 * `_id` names the sequence ('invoice:LF:2026'); take the next value with
 *   findOneAndUpdate({ _id }, { $inc: { seq: 1 } }, { upsert: true, new: true })
 * which MongoDB applies atomically, so two servers never get the same number.
 *
 * Exports the schema only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');

const platformCounterSchema = new Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

/** Counter id for invoice numbers of one prefix and issue year. */
const invoiceCounterId = (prefix, year) => `invoice:${prefix}:${year}`;

module.exports = { schema: platformCounterSchema, invoiceCounterId };
