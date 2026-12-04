/**
 * Validate and cast billing input with the real platform schemas.
 *
 * The models are compiled on a connection that is never opened, so nothing
 * here can read or write a database: it only runs the schema's casting,
 * defaults, validators and pre('validate') hooks. Services call it before
 * every insert or update, which gives one set of rules (the schema's) whether
 * the write then goes to MongoDB or to the in-memory fakes in the tests.
 */
const mongoose = require('mongoose');
const { PLATFORM_MODELS } = require('../models');
const { badRequest } = require('../errors');

const validationConnection = mongoose.createConnection(); // never opened

const validationModel = (name) => {
  if (validationConnection.models[name]) return validationConnection.models[name];
  const entry = PLATFORM_MODELS.find((m) => m.name === name);
  if (!entry) throw new Error(`Unknown platform model: ${name}`);
  return validationConnection.model(name, entry.schema, entry.collection);
};

/**
 * @param {string} modelName  a PLATFORM_MODELS name, e.g. 'SubscriptionPlan'
 * @param {object} data       the whole document as it will be stored
 * @returns {Promise<object>} the cast plain object (defaults applied, _id included)
 * @throws  400 VALIDATION_ERROR with errors { path: message }
 */
const checkDoc = async (modelName, data) => {
  const Model = validationModel(modelName);
  const doc = new Model(data);
  try {
    await doc.validate();
  } catch (err) {
    if (err instanceof mongoose.Error.ValidationError) {
      const errors = Object.fromEntries(Object.entries(err.errors).map(([path, e]) => [path, e.message]));
      throw badRequest(Object.values(errors).join('; '), errors);
    }
    throw err;
  }
  return doc.toObject({ depopulate: true, versionKey: false });
};

/** 400 if `body` has keys outside `allowed`. */
const assertKnownFields = (body, allowed, what = 'request') => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw badRequest(`The ${what} must be an object`);
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length) throw badRequest(`Unknown field(s) in the ${what}: ${unknown.join(', ')}`);
};

/** A plain object holding only `fields` of `source` that are not undefined. */
const pick = (source, fields) => Object.fromEntries(
  fields.filter((f) => source?.[f] !== undefined).map((f) => [f, source[f]])
);

/** Plain copy of a Mongoose document or of a lean / fake result. */
const toPlain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

/** Fields whose value differs between `a` and `b` (compared as JSON). */
const changedFields = (a, b, fields) => fields.filter((f) => JSON.stringify(a?.[f] ?? null) !== JSON.stringify(b?.[f] ?? null));

module.exports = { checkDoc, assertKnownFields, pick, toPlain, changedFields };
