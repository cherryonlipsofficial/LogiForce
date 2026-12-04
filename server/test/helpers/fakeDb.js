/**
 * Minimal in-memory stand-ins for Mongoose models, for tests that must not need
 * MongoDB. Supports the filters and updates the platform code uses: equality
 * (arrays: "contains"), RegExp values, dotted paths (also through arrays of
 * subdocuments: 'payments.receivedAt' matches when any payment does), $or, $and, $ne, $in, $nin,
 * $gt, $gte, $lt, $lte, $exists, $regex (+ $options); $set, $setOnInsert,
 * $inc, $unset, $push (+ $each); upsert (updateOne, findOneAndUpdate).
 * Unique fields can be partial, like a partialFilterExpression:
 *   unique: ['key', { field: 'periodKey', when: (doc) => typeof doc.periodKey === 'string' }]
 * and compound: unique: [['tenantKey', 'key']]
 * Queries support .sort() (one or more fields), .skip(), .limit().
 * Reads return deep copies (like .lean()).
 */
const mongoose = require('mongoose');

const clone = (value) => {
  if (Array.isArray(value)) return value.map(clone);
  if (value instanceof mongoose.Types.ObjectId || value instanceof Date || value instanceof RegExp) return value;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v !== 'function').map(([k, v]) => [k, clone(v)]));
  }
  return value;
};

const idEq = (a, b) => String(a) === String(b);
const getPath = (doc, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
const setPath = (doc, path, value) => {
  const keys = path.split('.');
  let cur = doc;
  for (const k of keys.slice(0, -1)) {
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[keys.at(-1)] = value;
};

const isOperatorObject = (cond) => cond && typeof cond === 'object' && !Array.isArray(cond)
  && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof Date)
  && Object.keys(cond).some((k) => k.startsWith('$'));

const eq = (actual, expected) => {
  if (expected === null) return actual === null || actual === undefined;
  if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual);
  if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some((a) => idEq(a, expected));
  if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
  return actual !== undefined && idEq(actual, expected);
};

const matchesValue = (actual, cond) => {
  if (!isOperatorObject(cond)) return eq(actual, cond);
  return Object.entries(cond).every(([op, v]) => {
    switch (op) {
      case '$ne': return !eq(actual, v);
      case '$in': return v.some((x) => eq(actual, x));
      case '$nin': return !v.some((x) => eq(actual, x));
      case '$gt': return actual != null && actual > v;
      case '$gte': return actual != null && actual >= v;
      case '$lt': return actual != null && actual < v;
      case '$lte': return actual != null && actual <= v;
      case '$exists': return v ? actual !== undefined : actual === undefined;
      case '$regex': return typeof actual === 'string' && new RegExp(v, cond.$options || '').test(actual);
      case '$options': return true;
      default: throw new Error(`fakeDb: unsupported operator ${op}`);
    }
  });
};

// Every value at `path`, descending into arrays of subdocuments as MongoDB does.
const getPathValues = (doc, path) => path.split('.').reduce((values, k) => values.flatMap((v) => {
  if (v == null) return [];
  if (Array.isArray(v) && !/^\d+$/.test(k)) return v.map((item) => item?.[k]).filter((x) => x !== undefined);
  return v[k] === undefined ? [] : [v[k]];
}), [doc]);

const matches = (doc, filter = {}) => Object.entries(filter).every(([path, cond]) => {
  if (path === '$or') return cond.some((f) => matches(doc, f));
  if (path === '$and') return cond.every((f) => matches(doc, f));
  const value = getPath(doc, path);
  if (value === undefined && path.includes('.')) {
    const values = getPathValues(doc, path);
    if (values.length) return values.some((v) => matchesValue(v, cond));
  }
  return matchesValue(value, cond);
});

const unsetPath = (doc, path) => {
  const keys = path.split('.');
  const parent = keys.slice(0, -1).reduce((v, k) => (v == null ? undefined : v[k]), doc);
  if (parent && typeof parent === 'object') delete parent[keys.at(-1)];
};

const compare = (a, b) => {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  if (a instanceof Date || b instanceof Date) return new Date(a) - new Date(b);
  return String(a) < String(b) ? -1 : (String(a) > String(b) ? 1 : 0);
};

const applyUpdate = (doc, update, inserting) => {
  for (const [path, value] of Object.entries(update.$set || {})) setPath(doc, path, clone(value));
  if (inserting) for (const [path, value] of Object.entries(update.$setOnInsert || {})) setPath(doc, path, clone(value));
  for (const [path, value] of Object.entries(update.$inc || {})) setPath(doc, path, (getPath(doc, path) || 0) + value);
  for (const path of Object.keys(update.$unset || {})) unsetPath(doc, path);
  for (const [path, value] of Object.entries(update.$push || {})) {
    const items = value && typeof value === 'object' && Array.isArray(value.$each) ? value.$each : [value];
    const list = Array.isArray(getPath(doc, path)) ? getPath(doc, path) : [];
    list.push(...items.map((item) => (item && typeof item === 'object' && !(item instanceof Date)
      && !(item instanceof mongoose.Types.ObjectId) && item._id === undefined
      ? { _id: new mongoose.Types.ObjectId(), ...clone(item) } : clone(item))));
    setPath(doc, path, list);
  }
};

const upsertDoc = (filter, update) => {
  const fresh = { _id: new mongoose.Types.ObjectId() };
  for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && !isOperatorObject(v)) setPath(fresh, k, clone(v));
  applyUpdate(fresh, update, true);
  return fresh;
};

/**
 * A query that can be awaited directly or through .lean(). .select is
 * accepted and ignored; .sort/.skip/.limit apply when the result is a list.
 */
const query = (fn) => {
  let sortSpec = null;
  let skipN = 0;
  let limitN = 0;
  const run = () => {
    let result = fn();
    if (!Array.isArray(result)) return clone(result);
    result = [...result];
    if (sortSpec) {
      const fields = Object.entries(sortSpec);
      result.sort((a, b) => {
        for (const [field, dir] of fields) {
          const c = compare(getPath(a, field), getPath(b, field));
          if (c !== 0) return dir < 0 ? -c : c;
        }
        return 0;
      });
    }
    if (skipN) result = result.slice(skipN);
    if (limitN) result = result.slice(0, limitN);
    return clone(result);
  };
  const chain = {
    select: () => chain,
    sort: (spec) => { sortSpec = spec; return chain; },
    skip: (n) => { skipN = n; return chain; },
    limit: (n) => { limitN = n; return chain; },
    lean: async () => run(),
    then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
  };
  return chain;
};

/**
 * @param {object[]} docs
 * @param {object}   [options]
 * @param {Array<string|string[]|object>} [options.unique]   fields (or field lists) with a unique index
 * @param {(doc) => void} [options.onCreate]  validation / defaults hook
 */
const makeModel = (docs = [], { unique = [], onCreate } = {}) => {
  const model = {
    docs: clone(docs),
    writes: 0,
    failNext: null, // { op, error } — throw once on the next matching operation
  };
  const maybeFail = (op) => {
    if (model.failNext && model.failNext.op === op) {
      const { error } = model.failNext;
      model.failNext = null;
      throw error;
    }
  };
  const uniqueRules = unique.map((u) => {
    if (typeof u === 'string') return { fields: [u], when: (d) => d[u] !== undefined };
    if (Array.isArray(u)) return { fields: u, when: (d) => u.every((f) => d[f] !== undefined) };
    return { fields: [u.field], when: u.when };
  });
  const checkUnique = (doc, except) => {
    for (const { fields, when } of uniqueRules) {
      if (when(doc) && model.docs.some((d) => d !== except && when(d) && fields.every((f) => idEq(d[f], doc[f])))) {
        const err = new Error(`E11000 duplicate key error collection: ${fields.join('_1_')}_1 dup key`);
        err.code = 11000;
        throw err;
      }
    }
  };
  // Apply an update, refusing it (document unchanged) if it breaks a unique field.
  const updateChecked = (doc, update) => {
    const next = clone(doc);
    applyUpdate(next, update, false);
    checkUnique(next, doc);
    for (const k of Object.keys(doc)) delete doc[k];
    Object.assign(doc, next);
  };
  const withMethods = (doc) => ({ ...clone(doc), toObject: () => clone(doc), toJSON: () => clone(doc) });

  Object.assign(model, {
    find: (filter) => query(() => model.docs.filter((d) => matches(d, filter))),
    findOne: (filter) => query(() => model.docs.find((d) => matches(d, filter)) ?? null),
    findById: (id) => query(() => model.docs.find((d) => idEq(d._id, id)) ?? null),
    countDocuments: async (filter) => model.docs.filter((d) => matches(d, filter)).length,
    distinct: async (field) => [...new Set(model.docs.map((d) => getPath(d, field)).filter((v) => v !== undefined))],
    create: async (input) => {
      maybeFail('create');
      const doc = { _id: new mongoose.Types.ObjectId(), ...clone(input) };
      if (onCreate) onCreate(doc);
      checkUnique(doc);
      model.writes += 1;
      model.docs.push(doc);
      return withMethods(doc);
    },
    updateOne: async (filter, update, { upsert } = {}) => {
      maybeFail('updateOne');
      model.writes += 1;
      const doc = model.docs.find((d) => matches(d, filter));
      if (doc) {
        updateChecked(doc, update);
        return { matchedCount: 1, modifiedCount: 1 };
      }
      if (!upsert) return { matchedCount: 0, modifiedCount: 0 };
      const fresh = upsertDoc(filter, update);
      checkUnique(fresh);
      model.docs.push(fresh);
      return { matchedCount: 0, upsertedCount: 1 };
    },
    updateMany: async (filter, update) => {
      maybeFail('updateMany');
      model.writes += 1;
      const docs = model.docs.filter((d) => matches(d, filter));
      for (const doc of docs) applyUpdate(doc, update, false);
      return { matchedCount: docs.length, modifiedCount: docs.length };
    },
    // Always returns the document after the update (callers here pass { new: true }).
    findOneAndUpdate: (filter, update, { upsert } = {}) => query(() => {
      maybeFail('findOneAndUpdate');
      const doc = model.docs.find((d) => matches(d, filter));
      if (!doc) {
        if (!upsert) return null;
        const fresh = upsertDoc(filter, update);
        checkUnique(fresh);
        model.writes += 1;
        model.docs.push(fresh);
        return fresh;
      }
      model.writes += 1;
      updateChecked(doc, update);
      return doc;
    }),
    findOneAndDelete: (filter) => query(() => {
      const i = model.docs.findIndex((d) => matches(d, filter));
      if (i < 0) return null;
      model.writes += 1;
      return model.docs.splice(i, 1)[0];
    }),
    deleteMany: async (filter) => {
      model.writes += 1;
      const before = model.docs.length;
      model.docs = model.docs.filter((d) => !matches(d, filter));
      return { deletedCount: before - model.docs.length };
    },
    deleteOne: async (filter) => {
      model.writes += 1;
      const i = model.docs.findIndex((d) => matches(d, filter));
      if (i >= 0) model.docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    },
  });
  return model;
};

module.exports = { clone, idEq, matches, makeModel };
