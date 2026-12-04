/**
 * Platform model registry.
 *
 * These models live ONLY on the platform connection (platform/db.js), with
 * pinned collection names. They must never be registered with mongoose.model()
 * or added to the tenant registry (config/modelRegistry.js): either would let
 * them be written into a tenant database.
 */
const { getPlatformConnection } = require('../db');

const PLATFORM_MODELS = Object.freeze([
  { name: 'Tenant', schema: require('./Tenant').schema, collection: 'tenants' },
  { name: 'RoleTemplate', schema: require('./RoleTemplate').schema, collection: 'role_templates' },
  {
    name: 'TenantRoleTemplate',
    schema: require('./TenantRoleTemplate').schema,
    collection: 'tenant_role_templates',
  },
  { name: 'PlatformUser', schema: require('./PlatformUser').schema, collection: 'platform_users' },
  { name: 'PlatformRole', schema: require('./PlatformRole').schema, collection: 'platform_roles' },
  { name: 'PlatformAuditLog', schema: require('./PlatformAuditLog').schema, collection: 'platform_audit_logs' },
  {
    name: 'PlatformLoginChallenge',
    schema: require('./PlatformLoginChallenge').schema,
    collection: 'platform_login_challenges',
  },
  // Subscription billing
  { name: 'SubscriptionPlan', schema: require('./SubscriptionPlan').schema, collection: 'subscription_plans' },
  { name: 'TenantSubscription', schema: require('./TenantSubscription').schema, collection: 'tenant_subscriptions' },
  {
    name: 'SubscriptionInvoice',
    schema: require('./SubscriptionInvoice').schema,
    collection: 'subscription_invoices',
  },
  { name: 'SignupRequest', schema: require('./SignupRequest').schema, collection: 'signup_requests' },
  { name: 'BillingSettings', schema: require('./BillingSettings').schema, collection: 'platform_billing_settings' },
  { name: 'PlatformCounter', schema: require('./PlatformCounter').schema, collection: 'platform_counters' },
]);

/**
 * @returns {{ Tenant: import('mongoose').Model, RoleTemplate: import('mongoose').Model,
 *             TenantRoleTemplate: import('mongoose').Model,
 *             PlatformUser: import('mongoose').Model, PlatformRole: import('mongoose').Model,
 *             PlatformAuditLog: import('mongoose').Model,
 *             PlatformLoginChallenge: import('mongoose').Model,
 *             SubscriptionPlan: import('mongoose').Model, TenantSubscription: import('mongoose').Model,
 *             SubscriptionInvoice: import('mongoose').Model, SignupRequest: import('mongoose').Model,
 *             BillingSettings: import('mongoose').Model, PlatformCounter: import('mongoose').Model }}
 * Throws if the platform DB isn't connected yet (call connectPlatformDb() first).
 */
const getPlatformModels = () => {
  const conn = getPlatformConnection();
  const models = {};
  // Register them all together so refs between them (e.g. createdBy → PlatformUser) resolve.
  for (const { name, schema, collection } of PLATFORM_MODELS) {
    models[name] = conn.models[name] || conn.model(name, schema, collection);
  }
  return models;
};

module.exports = { getPlatformModels, PLATFORM_MODELS };
