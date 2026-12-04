/**
 * RoleTemplate — a role definition the platform offers to tenants: the
 * platform default. A company can have its own version of it, or roles of its
 * own, in TenantRoleTemplate; the company's version wins for that company.
 * Collection: 'role_templates' (platform DB only).
 *
 * `version` goes up by one every time `permissions` changes, so tenants can tell
 * their copy is stale. That only works through doc.save(): query updates
 * (updateOne, findOneAndUpdate, ...) that touch `permissions` are rejected below.
 *
 * Exports the schema (and the shared fields and hooks) only. Register it on the platform connection through
 * platform/models/index.js; never with mongoose.model().
 */
const { Schema } = require('mongoose');
const { PERMISSIONS, isPlatformPermission } = require('../../config/permissions');

const isPermissionKey = (key) => Object.prototype.hasOwnProperty.call(PERMISSIONS, key);

// Template key: a lowercase letter, then 1–40 lowercase letters, digits or underscores.
const TEMPLATE_KEY_PATTERN = /^[a-z][a-z0-9_]{1,40}$/;
const TEMPLATE_KEY_RULE = 'Role template key must be 2–41 characters: a lowercase letter, then lowercase letters, '
  + 'digits or underscores';

/**
 * The fields a role template has, shared with TenantRoleTemplate (a company's
 * own copy). `key` has no unique index here: each schema adds its own.
 */
const templateFields = () => ({
  key: {
    type: String,
    required: [true, 'Role template key is required'],
    lowercase: true,
    trim: true,
    match: [TEMPLATE_KEY_PATTERN, TEMPLATE_KEY_RULE],
  },
  displayName: {
    type: String,
    required: [true, 'Display name is required'],
    trim: true,
  },
  description: String,
  permissions: {
    type: [String],
    // Platform check first, so a platform key is named as such rather than as unknown.
    validate: [
      {
        // Templates are copied into companies; platform permissions
        // (config/platformPermissions.js) are never given to a company role.
        validator: (values) => !values.some(isPlatformPermission),
        message: (props) => {
          const bad = (props.value || []).filter(isPlatformPermission);
          return `Platform permission(s) cannot be in a role template: ${bad.join(', ')}`;
        },
      },
      {
        validator: (values) => values.every(isPermissionKey),
        message: (props) => {
          const bad = (props.value || []).filter((p) => !isPermissionKey(p));
          return `Unknown permission(s): ${bad.join(', ')}`;
        },
      },
    ],
  },
  assignableByTenant: {
    type: Boolean,
    default: true,
  },
  version: {
    type: Number,
    default: 1,
    min: 1,
  },
});

const roleTemplateSchema = new Schema(
  {
    ...templateFields(),
    key: { ...templateFields().key, unique: true },
  },
  { timestamps: true }
);

// ── Keep `version` honest: permission edits must go through doc.save() ──

const UPDATE_OPERATORS_TOUCHING_FIELDS = [
  '$set', '$unset', '$push', '$addToSet', '$pull', '$pullAll', '$pop', '$rename', '$setOnInsert',
];

const touchesPermissions = (update) => {
  if (!update || typeof update !== 'object') return false;
  const stages = Array.isArray(update) ? update : [update]; // aggregation-pipeline updates
  return stages.some((stage) => {
    if (!stage || typeof stage !== 'object') return false;
    const fieldMaps = [stage, ...UPDATE_OPERATORS_TOUCHING_FIELDS.map((op) => stage[op])];
    return fieldMaps.some((fields) =>
      fields && typeof fields === 'object'
      && Object.keys(fields).some((f) => f === 'permissions' || f.startsWith('permissions.')));
  });
};

/**
 * Dedupe permissions, bump `version` when they change, and refuse query
 * updates that touch them. Used by RoleTemplate and TenantRoleTemplate.
 */
const addTemplateHooks = (schema, modelName) => {
  schema.pre('validate', function () {
    const values = this.permissions || [];
    const unique = [...new Set(values)];
    if (unique.length !== values.length) this.permissions = unique;
  });

  schema.pre('save', function () {
    if (!this.isNew && this.isModified('permissions')) {
      this.version += 1;
    }
  });

  schema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'],
    { query: true, document: false },
    function () {
      if (touchesPermissions(this.getUpdate())) {
        throw new Error(`${modelName} permissions must be changed with doc.save() so the version increments`);
      }
    }
  );
};

addTemplateHooks(roleTemplateSchema, 'RoleTemplate');

module.exports = {
  schema: roleTemplateSchema,
  templateFields,
  addTemplateHooks,
  TEMPLATE_KEY_PATTERN,
  TEMPLATE_KEY_RULE,
};
