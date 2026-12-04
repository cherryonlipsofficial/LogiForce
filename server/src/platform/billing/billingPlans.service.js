/**
 * Subscription plans.
 *
 *   listPlans, getPlan        GET  /api/platform/billing/plans[/:key]            (step 3)
 *   createPlan                POST /api/platform/billing/plans
 *   updatePlan                PATCH /api/platform/billing/plans/:key
 *   setPlanActive             POST /api/platform/billing/plans/:key/activate | /deactivate
 *   listPublicPlans           GET  /api/platform/public/plans (website)
 *
 * Plans are never deleted: a deactivated plan takes no new subscriptions and
 * existing subscribers keep the prices they were snapshotted with.
 */
const platformModels = require('../models');
const { BILLING_CYCLES } = require('./billingMath');
const { SYSTEM_ACTOR } = require('../services/platformUser.service');
const { notFound, badRequest, conflict } = require('../errors');
const {
  checkDoc, assertKnownFields, pick, toPlain, changedFields,
} = require('./schemaCheck');

const PLAN_FIELDS = Object.freeze([
  'key', 'name', 'description', 'features', 'currency', 'prices', 'perDriver', 'limits', 'modules',
  'trialDays', 'isPublic', 'isActive', 'sortOrder',
]);
const EDITABLE_FIELDS = Object.freeze(PLAN_FIELDS.filter((f) => f !== 'key'));
// Nested groups merged field by field on update.
const NESTED = Object.freeze(['prices', 'perDriver', 'limits']);

const normaliseKey = (key) => String(key || '').trim().toLowerCase();

const offeredCycles = (plan) => BILLING_CYCLES.filter((c) => plan.prices?.[c] !== null && plan.prices?.[c] !== undefined);

const planView = (p) => ({
  _id: p._id,
  ...pick(p, PLAN_FIELDS),
  offeredCycles: offeredCycles(p),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

const findPlanOr404 = async (key) => {
  const { SubscriptionPlan } = platformModels.getPlatformModels();
  const planKey = normaliseKey(key);
  const plan = await SubscriptionPlan.findOne({ key: planKey }).lean();
  if (!plan) throw notFound(`No plan with key "${planKey}"`);
  return plan;
};

const listPlans = async ({ includeInactive = true } = {}) => {
  const { SubscriptionPlan } = platformModels.getPlatformModels();
  const filter = includeInactive ? {} : { isActive: true };
  const plans = await SubscriptionPlan.find(filter).sort({ sortOrder: 1, name: 1 }).lean();
  return { plans: plans.map(planView) };
};

const getPlan = async (key) => ({ plan: planView(await findPlanOr404(key)) });

const createPlan = async ({ body = {}, actor = SYSTEM_ACTOR, req } = {}) => {
  assertKnownFields(body, PLAN_FIELDS, 'plan');
  const { SubscriptionPlan, PlatformAuditLog } = platformModels.getPlatformModels();
  const cast = await checkDoc('SubscriptionPlan', pick(body, PLAN_FIELDS));

  let created;
  try {
    created = toPlain(await SubscriptionPlan.create(pick(cast, ['_id', ...PLAN_FIELDS])));
  } catch (err) {
    if (err?.code === 11000) throw conflict('PLAN_KEY_TAKEN', `A plan with key "${cast.key}" already exists.`);
    throw err;
  }

  await PlatformAuditLog.record({
    actor,
    action: 'plan.create',
    targetType: 'SubscriptionPlan',
    targetId: created._id,
    targetKey: created.key,
    after: pick(created, PLAN_FIELDS),
    req,
  });
  return { plan: planView(created) };
};

/**
 * Change a plan. `prices`, `perDriver` and `limits` are merged field by field
 * (send `prices: { yearly: null }` to stop offering yearly). The key can't change.
 * Existing subscribers are not affected until their plan is changed or re-applied.
 */
const updatePlan = async ({ key, body = {}, actor = SYSTEM_ACTOR, req } = {}) => {
  assertKnownFields(body, PLAN_FIELDS, 'plan');
  const existing = await findPlanOr404(key);
  if (body.key !== undefined && normaliseKey(body.key) !== existing.key) throw badRequest('A plan\'s key can\'t be changed');
  for (const group of NESTED) {
    if (body[group] !== undefined && (body[group] === null || typeof body[group] !== 'object')) {
      throw badRequest(`${group} must be an object`);
    }
  }
  const { SubscriptionPlan, PlatformAuditLog } = platformModels.getPlatformModels();

  const current = pick(existing, PLAN_FIELDS);
  const merged = { ...current, ...pick(body, EDITABLE_FIELDS) };
  for (const group of NESTED) merged[group] = { ...(current[group] || {}), ...(body[group] || {}) };
  const next = pick(await checkDoc('SubscriptionPlan', merged), PLAN_FIELDS);

  const changed = changedFields(current, next, EDITABLE_FIELDS);
  if (changed.length === 0) return { plan: planView(existing), changed };

  const saved = await SubscriptionPlan.findOneAndUpdate(
    { _id: existing._id },
    { $set: pick(next, changed) },
    { new: true, runValidators: true }
  ).lean();

  await PlatformAuditLog.record({
    actor,
    action: 'plan.update',
    targetType: 'SubscriptionPlan',
    targetId: saved._id,
    targetKey: saved.key,
    before: pick(current, changed),
    after: pick(next, changed),
    req,
  });
  return { plan: planView(saved), changed };
};

const setPlanActive = async ({ key, active, actor = SYSTEM_ACTOR, req } = {}) => {
  const existing = await findPlanOr404(key);
  if (existing.isActive === Boolean(active)) return { plan: planView(existing), changed: [] };
  const { SubscriptionPlan, PlatformAuditLog } = platformModels.getPlatformModels();
  const saved = await SubscriptionPlan.findOneAndUpdate(
    { _id: existing._id },
    { $set: { isActive: Boolean(active) } },
    { new: true }
  ).lean();
  await PlatformAuditLog.record({
    actor,
    action: active ? 'plan.activate' : 'plan.deactivate',
    targetType: 'SubscriptionPlan',
    targetId: saved._id,
    targetKey: saved.key,
    before: { isActive: existing.isActive },
    after: { isActive: saved.isActive },
    req,
  });
  return { plan: planView(saved), changed: ['isActive'] };
};

/** Active, public plans as the website shows them: only the cycles offered. */
const listPublicPlans = async () => {
  const { SubscriptionPlan } = platformModels.getPlatformModels();
  const plans = await SubscriptionPlan.find({ isActive: true, isPublic: true }).sort({ sortOrder: 1, name: 1 }).lean();
  return {
    plans: plans.map((p) => ({
      key: p.key,
      name: p.name,
      description: p.description || '',
      features: p.features || [],
      currency: p.currency,
      prices: Object.fromEntries(offeredCycles(p).map((c) => [c, p.prices[c]])),
      perDriver: { price: p.perDriver?.price ?? 0, included: p.perDriver?.included ?? 0 },
      maxUsers: p.limits?.maxUsers ?? null,
      modules: p.modules || [],
      trialDays: p.trialDays || 0,
    })),
  };
};

module.exports = {
  PLAN_FIELDS,
  offeredCycles,
  findPlanOr404,
  listPlans,
  getPlan,
  createPlan,
  updatePlan,
  setPlanActive,
  listPublicPlans,
};
