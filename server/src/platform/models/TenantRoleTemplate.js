/**
 * TenantRoleTemplate — a role template that belongs to one company.
 * Collection: 'tenant_role_templates' (platform DB only).
 *
 * Two kinds, told apart by baseVersion:
 *   - a company's own version of a platform template (same key as a
 *     RoleTemplate; baseVersion = the platform template's version it was
 *     copied from). For that company it replaces the platform template, so
 *     later edits to the platform template no longer reach it until it is
 *     reset to the default.
 *   - a role only this company has (a key no RoleTemplate uses; baseVersion
 *     null).
 *
 * The role sync (services/roleSync.service.js) copies it into the company's
 * database exactly as it does a platform template, limited to the company's
 * modules. Same fields and version rules as RoleTemplate: `version` goes up
 * when `permissions` change, and only doc.save() may change them.
 *
 * Exports the schema only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');
const { templateFields, addTemplateHooks } = require('./RoleTemplate');

const tenantRoleTemplateSchema = new Schema(
  {
    tenantKey: {
      type: String,
      required: [true, 'tenantKey is required'],
      lowercase: true,
      trim: true,
    },
    ...templateFields(),
    // Version of the platform template this was copied from; null for a role
    // only this company has.
    baseVersion: {
      type: Number,
      default: null,
      min: 1,
    },
  },
  { timestamps: true }
);

tenantRoleTemplateSchema.index({ tenantKey: 1, key: 1 }, { unique: true });

addTemplateHooks(tenantRoleTemplateSchema, 'TenantRoleTemplate');

module.exports = { schema: tenantRoleTemplateSchema };
