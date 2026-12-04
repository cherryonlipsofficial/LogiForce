/**
 * Platform console: one company's role templates.
 *
 * The platform role templates (RoleTemplate, roleTemplateAdmin.service.js) are
 * the defaults every company starts from. A platform user can fit them to one
 * company's needs without touching anyone else's:
 *
 *   listCompanyRoleTemplates   GET    /api/platform/tenants/:key/role-templates
 *   saveCompanyRoleTemplate    PUT    /api/platform/tenants/:key/role-templates/:templateKey
 *        edit the company's version of a template; the first edit of a platform
 *        template makes the company's own copy of it (TenantRoleTemplate)
 *   createCompanyRoleTemplate  POST   /api/platform/tenants/:key/role-templates
 *        a role only this company has; it is switched on for the company
 *   removeCompanyRoleTemplate  DELETE /api/platform/tenants/:key/role-templates/:templateKey
 *        the company's own version of a platform template: back to the default
 *        a role only this company has: deleted and switched off at the company
 *
 * A company's own version replaces the platform template for that company
 * only: later edits to the platform template don't reach it (`outdated` says
 * when the platform template has changed since the copy was made) until it is
 * reset. Every write is audited and then runs syncTenantRoles for the company
 * when the role is switched on there (roleSync.service.js, moment 4). A failed
 * sync doesn't undo the change; it is reported in `roleSync` and can be retried
 * with POST /tenants/:key/sync-roles.
 */
const { TENANT_ADMIN_TEMPLATE, RETIRED_TEMPLATE_KEYS } = require('../../config/defaultRoles');
const { TEMPLATE_KEY_PATTERN, TEMPLATE_KEY_RULE } = require('../models/RoleTemplate');
const platformModels = require('../models');
const { invalidateTenantCache } = require('../../config/tenants');
const { validateTemplateUpdate, snapshot, sameSet } = require('./roleTemplateAdmin.service');
const { EDITABLE_STATUSES, findTenantOr404, syncRolesReport } = require('./tenantAdmin.service');
const { SYSTEM_ACTOR } = require('./platformUser.service');
const { notFound, badRequest, conflict } = require('../errors');

const TENANT_ADMIN_KEY = TENANT_ADMIN_TEMPLATE.key;
const SOURCES = Object.freeze({ PLATFORM: 'platform', CUSTOMIZED: 'customized', COMPANY: 'company' });

const normaliseKey = (key) => String(key || '').trim().toLowerCase();

const plainOf = (record) => (record && typeof record.toObject === 'function' ? record.toObject() : record);

const isDuplicateKeyError = (err) => err?.code === 11000 || /duplicate key/i.test(err?.message || '');

const asBadRequest = (err) => {
  if (err?.name !== 'ValidationError') return err;
  const errors = Object.fromEntries(Object.entries(err.errors).map(([k, e]) => [k, e.message]));
  return badRequest(`Invalid request: ${Object.values(errors).join('; ')}`, errors);
};

/** A template as the company sees it: its own version if it has one, else the platform one. */
const companyView = (tenant, { platform = null, own = null }) => {
  const effective = own || platform;
  const source = !own ? SOURCES.PLATFORM : platform ? SOURCES.CUSTOMIZED : SOURCES.COMPANY;
  return {
    ...snapshot(effective),
    source,
    enabled: (tenant.roleTemplateKeys || []).includes(effective.key),
    // Every company keeps its admin role; it can be customized but not switched off.
    locked: effective.key === TENANT_ADMIN_KEY,
    // The platform default, so the console can compare and offer a reset.
    platform: platform ? snapshot(platform) : null,
    baseVersion: own?.baseVersion ?? null,
    outdated: Boolean(own && platform && own.baseVersion !== platform.version),
    updatedAt: effective.updatedAt ?? null,
  };
};

const assertEditable = (tenant) => {
  if (!EDITABLE_STATUSES.includes(tenant.status)) {
    throw conflict('TENANT_NOT_EDITABLE',
      `"${tenant.key}" is ${tenant.status}. Its roles can be changed once it is active or suspended.`);
  }
};

/** Sync the company's roles if `templateKey` is switched on there; null otherwise. */
const syncIfEnabled = async (tenant, templateKey, actor) => (
  (tenant.roleTemplateKeys || []).includes(templateKey) ? syncRolesReport(tenant, actor) : null
);

/**
 * GET /api/platform/tenants/:key/role-templates
 * @returns {{ tenantKey: string, templates: object[] }} every platform template
 *   that isn't retired, as the company sees it, then the roles only it has.
 */
const listCompanyRoleTemplates = async (key) => {
  const tenant = await findTenantOr404(key);
  const { RoleTemplate, TenantRoleTemplate } = platformModels.getPlatformModels();
  const [defaults, own] = await Promise.all([
    RoleTemplate.find({}).sort({ key: 1 }).lean(),
    TenantRoleTemplate.find({ tenantKey: tenant.key }).sort({ key: 1 }).lean(),
  ]);
  const ownByKey = new Map(own.map((t) => [t.key, t]));
  const defaultKeys = new Set(defaults.map((t) => t.key));

  const templates = [
    ...defaults
      .filter((t) => !RETIRED_TEMPLATE_KEYS.includes(t.key))
      .map((t) => companyView(tenant, { platform: t, own: ownByKey.get(t.key) || null })),
    ...own
      .filter((t) => !defaultKeys.has(t.key))
      .map((t) => companyView(tenant, { own: t })),
  ];
  return { tenantKey: tenant.key, templates };
};

const loadPair = async (tenant, templateKey) => {
  const { RoleTemplate, TenantRoleTemplate } = platformModels.getPlatformModels();
  const [platform, own] = await Promise.all([
    RoleTemplate.findOne({ key: templateKey }),
    TenantRoleTemplate.findOne({ tenantKey: tenant.key, key: templateKey }), // a document: edits use save()
  ]);
  return { platform: plainOf(platform), own };
};

/**
 * PUT /api/platform/tenants/:key/role-templates/:templateKey — body: any of
 * displayName, description, permissions, assignableByTenant, plus optional
 * `version` (the version the console showed): if the company's template has
 * changed since, 409 TEMPLATE_STALE.
 *
 * @returns {{ template, changed: string[], created: boolean, roleSync: object|null }}
 */
const saveCompanyRoleTemplate = async ({ key, templateKey, body, actor = SYSTEM_ACTOR, req } = {}) => {
  const { TenantRoleTemplate, PlatformAuditLog } = platformModels.getPlatformModels();
  const tenant = await findTenantOr404(key);
  assertEditable(tenant);
  const tKey = normaliseKey(templateKey);
  const update = validateTemplateUpdate(tKey, body || {});

  if (RETIRED_TEMPLATE_KEYS.includes(tKey)) throw conflict('TEMPLATE_RETIRED', `"${tKey}" is retired and can't be edited`);
  const { platform, own } = await loadPair(tenant, tKey);
  if (!platform && !own) throw notFound(`No role template "${tKey}" for ${tenant.key}`);

  const current = own || platform;
  if (body?.version !== undefined && body.version !== current.version) {
    throw conflict('TEMPLATE_STALE',
      `"${tKey}" was changed for ${tenant.key} by someone else. Reload it and make your change again.`,
      { currentVersion: current.version });
  }

  const changed = Object.keys(update).filter((field) => (field === 'permissions'
    ? !sameSet(current.permissions, update.permissions)
    : (current[field] ?? (field === 'description' ? '' : undefined)) !== update[field]));
  if (changed.length === 0) {
    return { template: companyView(tenant, { platform, own }), changed: [], created: false, roleSync: null };
  }

  const before = snapshot(current);
  let doc = own;
  const created = !own;
  try {
    if (created) {
      // First change for this company: its own copy of the platform template.
      doc = await TenantRoleTemplate.create({
        tenantKey: tenant.key,
        key: platform.key,
        displayName: platform.displayName,
        description: platform.description,
        permissions: [...(platform.permissions || [])],
        assignableByTenant: platform.assignableByTenant !== false,
        baseVersion: platform.version,
        ...update,
      });
    } else {
      for (const field of changed) doc[field] = update[field];
      await doc.save(); // bumps version when permissions changed
    }
  } catch (err) {
    if (created && isDuplicateKeyError(err)) {
      throw conflict('TEMPLATE_STALE', `"${tKey}" was just customized for ${tenant.key} by someone else. Reload it.`);
    }
    throw asBadRequest(err);
  }

  const after = snapshot(doc);
  await PlatformAuditLog.record({
    actor,
    action: created ? 'tenantRoleTemplate.customize' : 'tenantRoleTemplate.update',
    targetType: 'TenantRoleTemplate',
    targetId: doc._id,
    targetKey: doc.key,
    tenantKey: tenant.key,
    before: { ...before, source: created ? SOURCES.PLATFORM : (platform ? SOURCES.CUSTOMIZED : SOURCES.COMPANY) },
    after: {
      ...after,
      permissionsAdded: after.permissions.filter((p) => !before.permissions.includes(p)),
      permissionsRemoved: before.permissions.filter((p) => !after.permissions.includes(p)),
    },
    req,
  });

  const roleSync = await syncIfEnabled(tenant, doc.key, actor);
  return { template: companyView(tenant, { platform, own: plainOf(doc) }), changed, created, roleSync };
};

/**
 * POST /api/platform/tenants/:key/role-templates — { key, displayName,
 * description?, permissions?, assignableByTenant? }: a role only this company
 * has. Its key can't be a platform template's (customize that one instead).
 * It is switched on for the company and synced.
 *
 * @returns {{ template, roleSync: object|null }}
 */
const createCompanyRoleTemplate = async ({ key, body, actor = SYSTEM_ACTOR, req } = {}) => {
  const { Tenant, RoleTemplate, TenantRoleTemplate, PlatformAuditLog } = platformModels.getPlatformModels();
  const tenant = await findTenantOr404(key);
  assertEditable(tenant);

  const { key: rawKey, ...rest } = body || {};
  const tKey = normaliseKey(rawKey);
  if (!tKey) throw badRequest('Invalid request: Role key is required', { key: 'Role key is required' });
  if (!TEMPLATE_KEY_PATTERN.test(tKey)) throw badRequest(`Invalid request: ${TEMPLATE_KEY_RULE}`, { key: TEMPLATE_KEY_RULE });
  if (rest.displayName === undefined) {
    throw badRequest('Invalid request: Display name is required', { displayName: 'Display name is required' });
  }
  if (rest.version !== undefined) throw badRequest('Invalid request: Unknown field(s): version', { body: 'Unknown field(s): version' });
  const fields = validateTemplateUpdate(tKey, rest);

  if (RETIRED_TEMPLATE_KEYS.includes(tKey) || await RoleTemplate.findOne({ key: tKey })) {
    throw conflict('TEMPLATE_KEY_TAKEN',
      `"${tKey}" is a platform role template. Customize it for ${tenant.key} instead of adding a new one.`);
  }

  let doc;
  try {
    doc = await TenantRoleTemplate.create({
      tenantKey: tenant.key,
      key: tKey,
      permissions: [],
      ...fields,
      baseVersion: null,
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) throw conflict('TEMPLATE_KEY_TAKEN', `${tenant.key} already has a role "${tKey}"`);
    throw asBadRequest(err);
  }

  // Switch it on for the company.
  const roleTemplateKeys = [...new Set([...(tenant.roleTemplateKeys || []), tKey])];
  const saved = await Tenant.findOneAndUpdate(
    { _id: tenant._id, status: tenant.status },
    { $set: { roleTemplateKeys } },
    { new: true, runValidators: true }
  ).lean();
  if (saved) invalidateTenantCache(saved.key);

  await PlatformAuditLog.record({
    actor,
    action: 'tenantRoleTemplate.create',
    targetType: 'TenantRoleTemplate',
    targetId: doc._id,
    targetKey: doc.key,
    tenantKey: tenant.key,
    before: null,
    after: { ...snapshot(doc), enabled: Boolean(saved) },
    req,
  });

  const current = saved || tenant;
  const roleSync = saved ? await syncIfEnabled(saved, tKey, actor) : null;
  return {
    template: companyView(current, { own: plainOf(doc) }),
    roleTemplateKeys: current.roleTemplateKeys || [],
    roleSync,
  };
};

/**
 * DELETE /api/platform/tenants/:key/role-templates/:templateKey
 *   - the company's version of a platform template: removed, so the company
 *     uses the platform template again (action 'reset')
 *   - a role only this company has: removed and switched off at the company;
 *     users on it keep the role but it grants nothing (action 'delete')
 *
 * @returns {{ action: 'reset'|'delete', template: object|null, roleTemplateKeys: string[], roleSync: object|null }}
 */
const removeCompanyRoleTemplate = async ({ key, templateKey, actor = SYSTEM_ACTOR, req } = {}) => {
  const { Tenant, TenantRoleTemplate, PlatformAuditLog } = platformModels.getPlatformModels();
  const tenant = await findTenantOr404(key);
  assertEditable(tenant);
  const tKey = normaliseKey(templateKey);

  const { platform, own } = await loadPair(tenant, tKey);
  if (!own) {
    throw platform
      ? conflict('TEMPLATE_NOT_CUSTOMIZED', `${tenant.key} already uses the platform's "${tKey}"`)
      : notFound(`No role template "${tKey}" for ${tenant.key}`);
  }

  const action = platform ? 'reset' : 'delete';
  let current = tenant;
  if (action === 'delete' && (tenant.roleTemplateKeys || []).includes(tKey)) {
    // Switch it off first, so the company never names a template that is gone.
    const saved = await Tenant.findOneAndUpdate(
      { _id: tenant._id, status: tenant.status },
      { $set: { roleTemplateKeys: tenant.roleTemplateKeys.filter((k) => k !== tKey) } },
      { new: true, runValidators: true }
    ).lean();
    if (!saved) throw conflict('TENANT_CHANGED', `"${tenant.key}" changed while saving; reload and try again.`);
    invalidateTenantCache(saved.key);
    current = saved;
  }

  await TenantRoleTemplate.deleteOne({ _id: own._id });

  await PlatformAuditLog.record({
    actor,
    action: `tenantRoleTemplate.${action}`,
    targetType: 'TenantRoleTemplate',
    targetId: own._id,
    targetKey: own.key,
    tenantKey: tenant.key,
    before: snapshot(own),
    after: action === 'reset' ? { ...snapshot(platform), source: SOURCES.PLATFORM } : null,
    req,
  });

  // A deleted role is no longer in roleTemplateKeys, so the sync switches it off.
  const roleSync = action === 'delete'
    ? (current !== tenant ? await syncRolesReport(current, actor) : null)
    : await syncIfEnabled(current, tKey, actor);
  return {
    action,
    template: platform ? companyView(current, { platform }) : null,
    roleTemplateKeys: current.roleTemplateKeys || [],
    roleSync,
  };
};

module.exports = {
  SOURCES,
  listCompanyRoleTemplates,
  saveCompanyRoleTemplate,
  createCompanyRoleTemplate,
  removeCompanyRoleTemplate,
};
