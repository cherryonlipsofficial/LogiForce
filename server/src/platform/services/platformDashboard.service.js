/**
 * Platform dashboard sections, other than Revenue & billing
 * (billing/billingDashboard.service.js). Each one is its own route behind its
 * own platform permission (routes/dashboard.routes.js):
 *
 *   companiesDashboard  GET /api/platform/dashboard/companies  platform.tenants.view
 *   usageDashboard      GET /api/platform/dashboard/usage      platform.tenants.usage
 *   signupsDashboard    GET /api/platform/dashboard/signups    platform.signups.review
 *   activityDashboard   GET /api/platform/dashboard/activity   platform.audit.view
 *   teamDashboard       GET /api/platform/dashboard/team       platform.users.view
 *
 * Field level: every row is built field by field (never a spread document), so
 * a response holds only what its permission allows. Companies and Usage hold
 * no money field at all; a subscription is read there only for its status and
 * suspendedForNonPayment.
 *
 * Company databases (Usage only): only active companies are opened, through
 * connectionManager.getConnectionForTenant(mapTenantRecord(tenant)), at most
 * USAGE_CONCURRENCY at a time, each with a timeout. Only counts and the latest
 * sign-in date are read; no record, name or email leaves a company database.
 * A company that can't be read is marked and the others still come back.
 * Never logs or returns a URI.
 */
const logger = require('../../utils/logger');
const connectionManager = require('../../config/connectionManager');
const { getModelForConnection } = require('../../config/modelRegistry');
const { mapTenantRecord, redactUris } = require('../../config/tenants');
const { MODULES, CORE_MODULES } = require('../../config/permissions');
const { TENANT_ADMIN_TEMPLATE } = require('../../config/defaultRoles');
const { tenantAppUrl } = require('../../config/appDomain');
const platformModels = require('../models');
const { TENANT_STATUSES } = require('../models/Tenant');
// Called as billingInvoices.countActiveDrivers (not destructured) so tests can stub it.
const billingInvoices = require('../billing/billingInvoices.service');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MONTHS_SHOWN = 12;
const STUCK_AFTER_MS = HOUR_MS;
const NEWEST_SHOWN = 5;

const USAGE_CONCURRENCY = 5;
const USAGE_TIMEOUT_MS = 5000;
const USAGE_CACHE_MS = 5 * 60 * 1000;
const NEAR_USER_LIMIT = 0.8;
const QUIET_AFTER_DAYS = 30;

const SUBSCRIPTION_STANDINGS = Object.freeze(['none', 'trialing', 'active', 'past_due', 'cancelled']);
// Audit targets that carry billing; shown only to holders of platform.billing.view.
const BILLING_TARGET_TYPES = Object.freeze(['SubscriptionPlan', 'Subscription', 'SubscriptionInvoice', 'BillingSettings']);

const monthStart = (date, offset = 0) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
const monthKey = (date) => new Date(date).toISOString().slice(0, 7);

// ── Companies ──

/**
 * @param {{ now?: Date, withStanding?: boolean }} [options]  withStanding: add each listed
 *   company's subscription standing (a label) and suspendedForNonPayment
 */
const companiesDashboard = async ({ now = new Date(), withStanding = true } = {}) => {
  const { Tenant, TenantSubscription } = platformModels.getPlatformModels();
  const [tenants, subs] = await Promise.all([
    Tenant.find({}).select('key name status enabledModules createdAt updatedAt provisioning provisioningError').lean(),
    withStanding
      ? TenantSubscription.find({}).select('tenantKey status suspendedForNonPayment').lean()
      : Promise.resolve([]),
  ]);

  const standingOf = new Map(subs.map((s) => [s.tenantKey, {
    standing: SUBSCRIPTION_STANDINGS.includes(s.status) ? s.status : 'none',
    suspendedForNonPayment: s.suspendedForNonPayment === true,
  }]));
  const subscription = (key) => standingOf.get(key) || { standing: 'none', suspendedForNonPayment: false };
  const row = (t, extra = {}) => ({
    key: t.key,
    name: t.name,
    ...extra,
    ...(withStanding ? { subscription: subscription(t.key) } : {}),
  });

  const counts = Object.fromEntries(TENANT_STATUSES.map((st) => [st, 0]));
  for (const t of tenants) counts[t.status] = (counts[t.status] || 0) + 1;
  counts.all = tenants.length;

  const thisMonth = monthStart(now);
  const lastMonth = monthStart(now, -1);
  const months = Array.from({ length: MONTHS_SHOWN }, (_, i) => monthKey(monthStart(now, i - (MONTHS_SHOWN - 1))));
  const perMonth = new Map(months.map((m) => [m, 0]));
  let newThisMonth = 0;
  let newLastMonth = 0;
  for (const t of tenants) {
    if (!t.createdAt) continue;
    const created = new Date(t.createdAt);
    if (perMonth.has(monthKey(created))) perMonth.set(monthKey(created), perMonth.get(monthKey(created)) + 1);
    if (created >= thisMonth) newThisMonth += 1;
    else if (created >= lastMonth) newLastMonth += 1;
  }

  const provisioning = tenants.filter((t) => t.status === 'provisioning');
  const provisioningFailed = provisioning.filter((t) => t.provisioningError)
    .map((t) => row(t, {
      createdAt: t.createdAt ?? null,
      error: {
        step: t.provisioningError.step || '',
        message: redactUris(t.provisioningError.message || ''),
        at: t.provisioningError.at ?? null,
      },
    }));
  const provisioningStuck = provisioning
    .filter((t) => !t.provisioningError && t.provisioning?.startedAt
      && now - new Date(t.provisioning.startedAt) > STUCK_AFTER_MS)
    .map((t) => row(t, { startedAt: t.provisioning.startedAt }));
  const suspended = tenants.filter((t) => t.status === 'suspended')
    .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
    .map((t) => row(t, { updatedAt: t.updatedAt ?? null }));

  const active = tenants.filter((t) => t.status === 'active');
  const moduleAdoption = MODULES.filter((m) => !CORE_MODULES.includes(m))
    .map((module) => ({ module, companies: active.filter((t) => (t.enabledModules || []).includes(module)).length }))
    .sort((a, b) => b.companies - a.companies || a.module.localeCompare(b.module));

  const newest = [...tenants].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, NEWEST_SHOWN)
    .map((t) => row(t, { status: t.status, createdAt: t.createdAt ?? null, url: tenantAppUrl(t.key) }));

  const result = {
    generatedAt: now,
    counts,
    newThisMonth,
    newLastMonth,
    newPerMonth: months.map((month) => ({ month, count: perMonth.get(month) })),
    attention: { provisioningFailed, provisioningStuck, suspended },
    moduleAdoption,
    activeCompanies: active.length,
    newest,
  };
  if (withStanding) {
    const standing = Object.fromEntries(SUBSCRIPTION_STANDINGS.map((s) => [s, 0]));
    let suspendedForNonPayment = 0;
    for (const t of tenants) {
      const s = subscription(t.key);
      standing[s.standing] += 1;
      if (s.suspendedForNonPayment) suspendedForNonPayment += 1;
    }
    result.standing = { ...standing, suspendedForNonPayment };
  }
  return result;
};

// ── Company usage ──

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** fn over items, at most `limit` at a time; results in the items' order. */
const mapLimit = async (items, limit, fn) => {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

/** Counts from one active company's own database. Never a record, name or email. */
const readCompanyCounts = async (tenant) => {
  if (tenant.status !== 'active') throw new Error(`company is ${tenant.status}`); // never open it
  const conn = await connectionManager.getConnectionForTenant(mapTenantRecord(tenant));
  const User = getModelForConnection(conn, 'User');
  const Role = getModelForConnection(conn, 'Role');
  const Client = getModelForConnection(conn, 'Client');
  const Supplier = getModelForConnection(conn, 'Supplier');

  const adminRoleIds = (await Role.find({ templateKey: TENANT_ADMIN_TEMPLATE.key }).select('_id').lean())
    .map((r) => r._id);
  const admins = { roleId: { $in: adminRoleIds } };
  const signedIn = { lastLogin: { $ne: null } };
  const [activeUsers, drivers, clients, suppliers, latest, activeAdmins, activeAdminsNeverIn, adminsEverIn] = await Promise.all([
    User.countDocuments({ isActive: true }),
    billingInvoices.countActiveDrivers(tenant),
    Client.countDocuments({ isActive: true }),
    Supplier.countDocuments({ isActive: true }),
    User.find(signedIn).select('lastLogin').sort({ lastLogin: -1 }).limit(1).lean(),
    adminRoleIds.length ? User.countDocuments({ ...admins, isActive: true }) : 0,
    adminRoleIds.length ? User.countDocuments({ ...admins, isActive: true, lastLogin: null }) : 0,
    adminRoleIds.length ? User.countDocuments({ ...admins, ...signedIn }) : 0,
  ]);
  return {
    activeUsers: Number(activeUsers) || 0,
    drivers: Number(drivers) || 0,
    clients: Number(clients) || 0,
    suppliers: Number(suppliers) || 0,
    lastSignInAt: latest[0]?.lastLogin ? new Date(latest[0].lastLogin) : null,
    admins: { active: activeAdmins, neverSignedIn: activeAdminsNeverIn, everSignedIn: adminsEverIn > 0 },
  };
};

const usageRow = (tenant, counts, now) => {
  const limit = tenant.limits?.maxUsers ?? null;
  const base = { key: tenant.key, name: tenant.name };
  if (!counts) {
    return {
      ...base,
      readable: false,
      users: { active: null, limit },
      drivers: null,
      clients: null,
      suppliers: null,
      lastSignInAt: null,
      admins: null,
      flags: ['unreadable'],
    };
  }
  const flags = [];
  if (limit && counts.activeUsers / limit >= NEAR_USER_LIMIT) flags.push('near_user_limit');
  if (!counts.lastSignInAt || now - counts.lastSignInAt > QUIET_AFTER_DAYS * DAY_MS) flags.push('no_recent_sign_in');
  if (counts.admins.neverSignedIn > 0) flags.push('admin_never_signed_in');
  return {
    ...base,
    readable: true,
    users: { active: counts.activeUsers, limit },
    drivers: counts.drivers,
    clients: counts.clients,
    suppliers: counts.suppliers,
    lastSignInAt: counts.lastSignInAt,
    admins: counts.admins,
    flags,
  };
};

const buildUsage = async ({ now, concurrency, timeoutMs }) => {
  const { Tenant } = platformModels.getPlatformModels();
  const tenants = (await Tenant.find({ status: 'active' })
    .select('key name dbName status enabledModules roleTemplateKeys limits allowSelfSignup').lean())
    .filter((t) => t.status === 'active')
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const rows = await mapLimit(tenants, concurrency, async (tenant) => {
    try {
      return usageRow(tenant, await withTimeout(readCompanyCounts(tenant), timeoutMs), now);
    } catch (err) {
      logger.warn(`[Dashboard] usage: could not read ${tenant.key}: ${redactUris(err?.message || String(err))}`);
      return usageRow(tenant, null, now);
    }
  });

  const totals = {
    companies: rows.length, unreadable: 0, users: 0, drivers: 0, clients: 0, suppliers: 0,
  };
  for (const r of rows) {
    if (!r.readable) {
      totals.unreadable += 1;
      continue;
    }
    totals.users += r.users.active;
    totals.drivers += r.drivers;
    totals.clients += r.clients;
    totals.suppliers += r.suppliers;
  }
  return { generatedAt: now, rows, totals };
};

// In memory, per server process: the same for every caller.
const usageCache = { value: null, expiresAt: 0, pending: null };

/**
 * @param {{ refresh?: boolean, now?: Date, concurrency?: number, timeoutMs?: number, cacheMs?: number }} [options]
 *   refresh skips (and refills) the cache. Callers asking at the same time share one read.
 */
const usageDashboard = async ({
  refresh = false, now, concurrency = USAGE_CONCURRENCY, timeoutMs = USAGE_TIMEOUT_MS, cacheMs = USAGE_CACHE_MS,
} = {}) => {
  if (!refresh && usageCache.value && Date.now() < usageCache.expiresAt) return { ...usageCache.value, cached: true };
  if (!usageCache.pending) {
    usageCache.pending = buildUsage({ now: now || new Date(), concurrency, timeoutMs })
      .then((value) => {
        Object.assign(usageCache, { value, expiresAt: Date.now() + cacheMs });
        return value;
      })
      .finally(() => { usageCache.pending = null; });
  }
  return { ...(await usageCache.pending), cached: false };
};

/** Forget the cached usage (tests). */
const clearUsageCache = () => Object.assign(usageCache, { value: null, expiresAt: 0, pending: null });

// ── Sign-ups waiting ──

const signupsDashboard = async ({ now = new Date() } = {}) => {
  const { SignupRequest } = platformModels.getPlatformModels();
  const fields = 'company.name company.desiredKey planKey billingCycle status createdAt approvalError';
  const [pending, approving, oldest, failed] = await Promise.all([
    SignupRequest.countDocuments({ status: 'pending' }),
    SignupRequest.countDocuments({ status: 'approving' }),
    SignupRequest.find({ status: 'pending' }).select(fields).sort({ createdAt: 1 }).limit(5).lean(),
    SignupRequest.find({ status: { $in: ['pending', 'approving'] }, approvalError: { $ne: null } })
      .select(fields).sort({ createdAt: 1 }).limit(10).lean(),
  ]);
  const row = (s) => ({
    _id: s._id,
    companyName: s.company?.name || '',
    desiredKey: s.company?.desiredKey || '',
    planKey: s.planKey,
    billingCycle: s.billingCycle,
    status: s.status,
    createdAt: s.createdAt ?? null,
  });
  return {
    counts: { pending, approving },
    oldestPending: oldest.map((s) => ({
      ...row(s),
      ageDays: s.createdAt ? Math.max(0, Math.floor((now - new Date(s.createdAt)) / DAY_MS)) : null,
    })),
    failed: failed.map((s) => ({
      ...row(s),
      approvalError: {
        step: s.approvalError.step || '',
        message: redactUris(s.approvalError.message || ''),
        at: s.approvalError.at ?? null,
      },
    })),
  };
};

// ── Recent activity ──

/**
 * @param {{ now?: Date, includeBilling?: boolean }} [options]  includeBilling: the caller holds
 *   platform.billing.view. Entries never carry `before` or `after`.
 */
const activityDashboard = async ({ now = new Date(), includeBilling = false } = {}) => {
  const { PlatformAuditLog } = platformModels.getPlatformModels();
  const filter = includeBilling ? {} : { targetType: { $nin: BILLING_TARGET_TYPES } };
  const lockoutFilter = { action: 'platformUser.otp_locked', createdAt: { $gte: new Date(now.getTime() - 7 * DAY_MS) } };
  const fields = 'createdAt actor.email action targetType targetKey tenantKey';
  const [entries, lockouts, lockoutCount] = await Promise.all([
    PlatformAuditLog.find(filter).select(fields).sort({ createdAt: -1, _id: -1 }).limit(20).lean(),
    PlatformAuditLog.find(lockoutFilter).select(fields).sort({ createdAt: -1, _id: -1 }).limit(10).lean(),
    PlatformAuditLog.countDocuments(lockoutFilter),
  ]);
  return {
    entries: entries.map((e) => ({
      _id: e._id,
      createdAt: e.createdAt ?? null,
      actorEmail: e.actor?.email || '',
      action: e.action,
      targetType: e.targetType,
      targetKey: e.targetKey ?? null,
      tenantKey: e.tenantKey ?? null,
    })),
    billingHidden: !includeBilling,
    lockouts: {
      count: lockoutCount,
      rows: lockouts.map((e) => ({ _id: e._id, createdAt: e.createdAt ?? null, email: e.targetKey || e.actor?.email || '' })),
    },
  };
};

// ── Platform team ──

const teamDashboard = async () => {
  const { PlatformUser, PlatformRole } = platformModels.getPlatformModels();
  const invited = { isActive: true, passwordHash: null }; // never used their set-password link
  const [users, roles, inviteCount, invites] = await Promise.all([
    PlatformUser.find({}).select('roleKey isActive').lean(),
    PlatformRole.find({}).select('key displayName').lean(),
    PlatformUser.countDocuments(invited),
    PlatformUser.find(invited).select('name email roleKey createdAt').sort({ createdAt: -1 }).limit(10).lean(),
  ]);
  const roleName = new Map(roles.map((r) => [r.key, r.displayName]));
  const byRole = new Map(roles.map((r) => [r.key, 0]));
  for (const u of users) if (u.isActive) byRole.set(u.roleKey, (byRole.get(u.roleKey) || 0) + 1);
  return {
    total: users.length,
    active: users.filter((u) => u.isActive).length,
    deactivated: users.filter((u) => !u.isActive).length,
    byRole: [...byRole.entries()]
      .map(([roleKey, active]) => ({ roleKey, roleName: roleName.get(roleKey) || roleKey, active }))
      .sort((a, b) => b.active - a.active || a.roleName.localeCompare(b.roleName)),
    pendingInvites: {
      count: inviteCount,
      rows: invites.map((u) => ({
        _id: u._id, name: u.name, email: u.email, roleKey: u.roleKey, roleName: roleName.get(u.roleKey) || u.roleKey, invitedAt: u.createdAt ?? null,
      })),
    },
  };
};

module.exports = {
  companiesDashboard,
  usageDashboard,
  clearUsageCache,
  signupsDashboard,
  activityDashboard,
  teamDashboard,
  BILLING_TARGET_TYPES,
  SUBSCRIPTION_STANDINGS,
  USAGE_CONCURRENCY,
  USAGE_TIMEOUT_MS,
};
