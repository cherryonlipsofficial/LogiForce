import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { createCompanyRoleTemplate, saveCompanyRoleTemplate, removeCompanyRoleTemplate } from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import Modal from '../../components/ui/Modal';
import Btn from '../../components/ui/Btn';
import Badge from '../../components/ui/Badge';
import Toggle from './Toggle';
import PermissionGrid from './PermissionGrid';
import { inputStyle, labelStyle, noteBox } from './styles';
import { SOURCE_BADGES } from './roleTemplateSources';

const sameSet = (a = [], b = []) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Edit one company's version of a role template, or add a role only this
 * company has (template = null). Saving copies it into the company at once.
 *
 * onDone(result, kind): kind is 'saved' | 'created' | 'reset' | 'deleted'.
 */
export default function CompanyRoleModal({ tenant, template, meta, readOnly, onClose, onDone }) {
  const creating = !template;
  const adminKey = meta?.tenantAdminTemplateKey || 'tenant_admin';
  const saved = creating
    ? { key: '', displayName: '', description: '', permissions: [], assignableByTenant: true }
    : {
      key: template.key,
      displayName: template.displayName,
      description: template.description || '',
      permissions: template.permissions,
      assignableByTenant: template.assignableByTenant,
    };
  const [form, setForm] = useState(saved);
  const [filter, setFilter] = useState('');
  const edit = (patch) => setForm((f) => ({ ...f, ...patch }));

  const dirty = creating || form.displayName !== saved.displayName || form.description !== saved.description
    || form.assignableByTenant !== saved.assignableByTenant || !sameSet(form.permissions, saved.permissions);

  // Modules this company has switched off: their permissions are kept in the role but not given.
  const core = meta?.coreModules || [];
  const mutedModules = Object.keys(meta?.permissionsByModule || {})
    .filter((m) => !core.includes(m) && !(tenant.enabledModules || []).includes(m));

  const save = useMutation({
    mutationFn: () => {
      if (creating) {
        return createCompanyRoleTemplate(tenant.key, {
          key: form.key.trim().toLowerCase(),
          displayName: form.displayName.trim(),
          description: form.description.trim(),
          permissions: form.permissions,
          assignableByTenant: form.assignableByTenant,
        });
      }
      const body = { version: template.version };
      if (form.displayName !== saved.displayName) body.displayName = form.displayName.trim();
      if (form.description !== saved.description) body.description = form.description.trim();
      if (form.assignableByTenant !== saved.assignableByTenant) body.assignableByTenant = form.assignableByTenant;
      if (!sameSet(form.permissions, saved.permissions)) body.permissions = form.permissions;
      return saveCompanyRoleTemplate(tenant.key, template.key, body);
    },
    onSuccess: (res) => {
      toast.success(creating ? `Added ${res.template.displayName} to ${tenant.name}` : `Saved ${res.template.displayName} for ${tenant.name}`);
      onDone(res, creating ? 'created' : 'saved');
    },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not save')),
  });

  const remove = useMutation({
    mutationFn: () => removeCompanyRoleTemplate(tenant.key, template.key),
    onSuccess: (res) => {
      toast.success(res.action === 'reset'
        ? `${template.displayName} is back to the platform default for ${tenant.name}`
        : `Deleted ${template.displayName} from ${tenant.name}`);
      onDone(res, res.action === 'reset' ? 'reset' : 'deleted');
    },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not change the role')),
  });

  const confirmRemove = () => {
    const text = template.source === 'company'
      ? `Delete ${template.displayName} from ${tenant.name}? It is switched off there; users on it keep it but it grants nothing until they get another role.`
      : `Reset ${template.displayName} for ${tenant.name} to the platform default? This company's changes to it are lost.`;
    if (window.confirm(text)) remove.mutate();
  };

  const busy = save.isPending || remove.isPending;
  const badge = template && SOURCE_BADGES[template.source];
  const canSave = !readOnly && dirty && !busy && form.displayName.trim() && (!creating || form.key.trim());

  return (
    <Modal
      title={creating ? `Add a role for ${tenant.name}` : `${template.displayName} at ${tenant.name}`}
      onClose={busy ? undefined : onClose}
      width={760}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {!creating && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{template.key}</span>
            <Badge>version {template.version}</Badge>
            {badge ? <Badge variant={badge.variant}>{badge.label}</Badge> : <Badge>Platform default</Badge>}
            {template.key === adminKey && <Badge variant="purple">Company admin</Badge>}
            {readOnly && <Badge>read only</Badge>}
          </div>
        )}

        <div style={noteBox}>
          {creating && <>A role only {tenant.name} has. It is switched on for the company as soon as it is added.</>}
          {!creating && template.source === 'platform' && (
            <>This is the platform default. Saving gives {tenant.name} its own version: later changes to the platform template no longer reach it until you reset it.</>
          )}
          {!creating && template.source === 'customized' && (
            <>{tenant.name} has its own version of this role; platform changes to it don&apos;t reach the company.</>
          )}
          {!creating && template.source === 'company' && <>A role only {tenant.name} has.</>}
          {!creating && !template.enabled && <> It isn&apos;t switched on for the company: tick it under Allowed roles to use it.</>}
        </div>

        {template?.outdated && (
          <div style={{ ...noteBox, borderColor: 'rgba(245,158,11,0.3)' }}>
            The platform template has changed since this version was made (version {template.baseVersion} → {template.platform.version}).
            {' '}Reset to the default to take the platform&apos;s version.
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
          {creating && (
            <div>
              <label style={labelStyle} htmlFor="cr-key">Key</label>
              <input
                id="cr-key"
                value={form.key}
                onChange={(e) => edit({ key: e.target.value })}
                placeholder="e.g. night_dispatch"
                style={{ ...inputStyle, fontFamily: 'var(--mono)' }}
              />
            </div>
          )}
          <div>
            <label style={labelStyle} htmlFor="cr-name">Display name</label>
            <input id="cr-name" value={form.displayName} disabled={readOnly} onChange={(e) => edit({ displayName: e.target.value })} style={inputStyle} />
          </div>
          <div>
            <label style={labelStyle} htmlFor="cr-desc">Description</label>
            <input id="cr-desc" value={form.description} disabled={readOnly} onChange={(e) => edit({ description: e.target.value })} style={inputStyle} />
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13 }}>
          <Toggle
            on={form.assignableByTenant}
            disabled={readOnly || form.key === adminKey}
            label="Company admins can assign this role"
            onChange={(v) => edit({ assignableByTenant: v })}
          />
          <span>Company admins can give this role to their users</span>
        </div>

        <input placeholder="Filter permissions…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ ...inputStyle, background: 'var(--surface3)' }} />
        <div style={{ maxHeight: 380, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: '4px 6px' }}>
          <PermissionGrid
            byModule={meta?.permissionsByModule}
            selected={form.permissions}
            readOnly={readOnly}
            filter={filter}
            mutedModules={mutedModules}
            onChange={(permissions) => edit({ permissions })}
          />
        </div>

        {!readOnly && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {!creating && template.source !== 'platform' && (
              <Btn variant="danger" disabled={busy} onClick={confirmRemove}>
                {template.source === 'company' ? 'Delete role' : 'Reset to platform default'}
              </Btn>
            )}
            <span style={{ fontSize: 12, color: 'var(--text3)' }}>{form.permissions.length} permissions selected</span>
            <div style={{ flex: 1 }} />
            <Btn onClick={onClose} disabled={busy}>Cancel</Btn>
            <Btn variant="primary" disabled={!canSave} onClick={() => save.mutate()}>
              {save.isPending ? 'Saving…' : creating ? 'Add role' : 'Save for this company'}
            </Btn>
          </div>
        )}
      </div>
    </Modal>
  );
}
