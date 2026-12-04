import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  listBillingPlans, createBillingPlan, updateBillingPlan, setBillingPlanActive, getPlatformMeta,
} from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import { usePlatformCan } from '../hooks/usePlatformPermission';
import PageHeader from '../../components/ui/PageHeader';
import Btn from '../../components/ui/Btn';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Modal from '../../components/ui/Modal';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import EmptyState from '../../components/ui/EmptyState';
import {
  inputStyle, labelStyle, tableStyle, thStyle, tdStyle, errorBox, noteBox,
} from '../components/styles';
import { CYCLES, CYCLE_LABELS, formatMoney } from '../components/billingFormat';

const numberOrNull = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
const text = (v) => (v === null || v === undefined ? '' : String(v));

const formFrom = (plan) => ({
  key: plan?.key || '',
  name: plan?.name || '',
  description: plan?.description || '',
  features: (plan?.features || []).join('\n'),
  currency: plan?.currency || 'AED',
  monthly: text(plan?.prices?.monthly),
  quarterly: text(plan?.prices?.quarterly),
  yearly: text(plan?.prices?.yearly),
  perDriverPrice: text(plan?.perDriver?.price ?? 0),
  perDriverIncluded: text(plan?.perDriver?.included ?? 0),
  maxUsers: text(plan?.limits?.maxUsers),
  modules: plan?.modules || [],
  trialDays: text(plan?.trialDays ?? 0),
  isPublic: plan ? plan.isPublic === true : true,
  sortOrder: text(plan?.sortOrder ?? 0),
});

const bodyFrom = (form, creating) => ({
  ...(creating ? { key: form.key.trim().toLowerCase() } : {}),
  name: form.name.trim(),
  description: form.description.trim(),
  features: form.features.split('\n').map((f) => f.trim()).filter(Boolean),
  currency: form.currency.trim().toUpperCase(),
  prices: { monthly: numberOrNull(form.monthly), quarterly: numberOrNull(form.quarterly), yearly: numberOrNull(form.yearly) },
  perDriver: { price: Number(form.perDriverPrice || 0), included: Number(form.perDriverIncluded || 0) },
  limits: { maxUsers: numberOrNull(form.maxUsers) },
  modules: form.modules,
  trialDays: Number(form.trialDays || 0),
  isPublic: form.isPublic,
  sortOrder: Number(form.sortOrder || 0),
});

/** Create or edit a plan. A change only affects new subscriptions and plan changes: existing ones keep their snapshot. */
function PlanModal({ plan, modules, coreModules, onClose }) {
  const creating = !plan;
  const queryClient = useQueryClient();
  const [form, setForm] = useState(() => formFrom(plan));
  const [errors, setErrors] = useState(null);
  const set = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const optional = [...new Set([...modules, ...form.modules])].filter((m) => !coreModules.includes(m));

  const mutation = useMutation({
    mutationFn: () => (creating ? createBillingPlan(bodyFrom(form, true)) : updateBillingPlan(plan.key, bodyFrom(form, false))),
    onSuccess: () => {
      toast.success(creating ? 'Plan created' : 'Plan saved');
      queryClient.invalidateQueries({ queryKey: ['platform', 'billing', 'plans'] });
      onClose();
    },
    onError: (err) => {
      setErrors(err?.response?.data?.errors || null);
      toast.error(platformErrorMessage(err, 'Could not save the plan'));
    },
  });

  const field = (id, label, key, props = {}) => (
    <div key={id}>
      <label style={labelStyle} htmlFor={id}>{label}</label>
      <input id={id} value={form[key]} onChange={set(key)} style={inputStyle} {...props} />
    </div>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 };

  return (
    <Modal title={creating ? 'New plan' : `Edit ${plan.name}`} onClose={mutation.isPending ? undefined : onClose} width={640}>
      <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {!creating && (
          <div style={noteBox}>Changes apply to new subscriptions and plan changes. Companies already on this plan keep the prices they signed up with.</div>
        )}
        <div style={grid}>
          {field('pl-key', 'Key', 'key', { disabled: !creating, required: true, placeholder: 'growth' })}
          {field('pl-name', 'Name', 'name', { required: true })}
          {field('pl-currency', 'Currency', 'currency', { maxLength: 3 })}
        </div>
        <div>
          <label style={labelStyle} htmlFor="pl-desc">Description</label>
          <input id="pl-desc" value={form.description} onChange={set('description')} style={inputStyle} />
        </div>
        <div>
          <label style={labelStyle} htmlFor="pl-features">Features (one per line, shown on the website)</label>
          <textarea id="pl-features" value={form.features} onChange={set('features')} rows={3} style={{ ...inputStyle, height: 'auto', padding: '8px 12px' }} />
        </div>
        <div>
          <div style={labelStyle}>Base price per cycle (empty = not offered)</div>
          <div style={grid}>
            {CYCLES.map((c) => field(`pl-${c}`, CYCLE_LABELS[c], c, { type: 'number', min: 0, step: '0.01' }))}
          </div>
        </div>
        <div style={grid}>
          {field('pl-pd-price', 'Price per extra driver / month', 'perDriverPrice', { type: 'number', min: 0, step: '0.01' })}
          {field('pl-pd-included', 'Drivers included', 'perDriverIncluded', { type: 'number', min: 0, step: 1 })}
          {field('pl-max-users', 'User limit (empty = none)', 'maxUsers', { type: 'number', min: 1, step: 1 })}
          {field('pl-trial', 'Trial days', 'trialDays', { type: 'number', min: 0, max: 365, step: 1 })}
          {field('pl-sort', 'Sort order', 'sortOrder', { type: 'number', step: 1 })}
        </div>
        <div>
          <div style={labelStyle}>Modules a company on this plan gets (core modules are always on)</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}>
            {optional.map((m) => (
              <label key={m} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={form.modules.includes(m)}
                  onChange={(e) => setForm((f) => ({ ...f, modules: e.target.checked ? [...f.modules, m] : f.modules.filter((x) => x !== m) }))}
                  style={{ width: 'auto', margin: 0 }}
                />
                {m}
              </label>
            ))}
          </div>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={form.isPublic} onChange={set('isPublic')} style={{ width: 'auto', margin: 0 }} />
          Show on the website
        </label>
        {errors && (
          <div style={errorBox}>
            {Object.entries(errors).map(([k, v]) => <div key={k}>{k}: {v}</div>)}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn onClick={onClose} disabled={mutation.isPending}>Cancel</Btn>
          <Btn type="submit" variant="primary" disabled={mutation.isPending || !form.name.trim() || (creating && !form.key.trim())}>
            {mutation.isPending ? 'Saving…' : creating ? 'Create plan' : 'Save plan'}
          </Btn>
        </div>
      </form>
    </Modal>
  );
}

export default function BillingPlans() {
  const can = usePlatformCan();
  const canManage = can('platform.billing.manage_plans');
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(null); // null | 'new' | plan
  const { data, isLoading, error } = useQuery({ queryKey: ['platform', 'billing', 'plans'], queryFn: listBillingPlans });
  // The module list comes from /meta when this user may read it; the plans
  // response carries the same list for everyone else.
  const { data: meta } = useQuery({
    queryKey: ['platform', 'meta'],
    queryFn: getPlatformMeta,
    staleTime: Infinity,
    enabled: canManage && (can('platform.tenants.view') || can('platform.role_templates.view')),
  });
  const plans = data?.plans || [];
  const yesNo = (on, yes = 'Yes') => (on ? <Badge variant="success">{yes}</Badge> : <span style={{ color: 'var(--text3)' }}>No</span>);

  const toggle = useMutation({
    mutationFn: (plan) => setBillingPlanActive(plan.key, !plan.isActive),
    onSuccess: (res) => {
      toast.success(`${res.plan.name} is ${res.plan.isActive ? 'active' : 'inactive'}`);
      queryClient.invalidateQueries({ queryKey: ['platform', 'billing', 'plans'] });
    },
    onError: (err) => toast.error(platformErrorMessage(err)),
  });

  return (
    <div>
      <PageHeader
        title="Plans"
        subtitle="What companies can subscribe to. An inactive plan takes no new subscriptions; existing ones keep running."
        action={canManage && <Btn variant="primary" onClick={() => setEditing('new')}>New plan</Btn>}
      />
      {error && <div style={{ ...errorBox, marginBottom: 14 }}>{platformErrorMessage(error, 'Could not load plans')}</div>}
      <Card style={{ padding: 0, overflowX: 'auto' }}>
        {isLoading ? <LoadingSpinner /> : plans.length === 0 ? (
          <EmptyState icon="" title="No plans" message={canManage ? 'Create the first one with "New plan".' : 'No plan has been created yet.'} />
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Plan</th>
                {CYCLES.map((c) => <th key={c} style={{ ...thStyle, textAlign: 'right' }}>{CYCLE_LABELS[c]}</th>)}
                <th style={{ ...thStyle, textAlign: 'right' }}>Per driver / mo</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Drivers incl.</th>
                <th style={thStyle}>Users</th>
                <th style={thStyle}>Trial</th>
                <th style={thStyle}>Public</th>
                <th style={thStyle}>Active</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Subscribers</th>
                {canManage && <th style={thStyle} />}
              </tr>
            </thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.key} style={{ opacity: p.isActive ? 1 : 0.6 }}>
                  <td style={tdStyle}>
                    <div style={{ fontWeight: 500 }}>{p.name}</div>
                    <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{p.key}</div>
                  </td>
                  {CYCLES.map((c) => (
                    <td key={c} style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {p.prices?.[c] === null || p.prices?.[c] === undefined ? <span style={{ color: 'var(--text3)' }}>—</span> : formatMoney(p.prices[c], p.currency)}
                    </td>
                  ))}
                  <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap', color: 'var(--text2)' }}>
                    {p.perDriver?.price ? formatMoney(p.perDriver.price, p.currency) : '—'}
                  </td>
                  <td style={{ ...tdStyle, textAlign: 'right', color: 'var(--text2)' }}>{p.perDriver?.price ? (p.perDriver?.included || 0) : '—'}</td>
                  <td style={{ ...tdStyle, color: 'var(--text2)' }}>{p.limits?.maxUsers ?? 'No limit'}</td>
                  <td style={{ ...tdStyle, color: 'var(--text2)', whiteSpace: 'nowrap' }}>{p.trialDays ? `${p.trialDays} days` : '—'}</td>
                  <td style={tdStyle}>{yesNo(p.isPublic, 'Website')}</td>
                  <td style={tdStyle}>{p.isActive ? <Badge variant="success">Active</Badge> : <Badge>Inactive</Badge>}</td>
                  <td style={{ ...tdStyle, textAlign: 'right' }}>{p.subscriberCount ?? 0}</td>
                  {canManage && (
                    <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <Btn small onClick={() => setEditing(p)}>Edit</Btn>
                      <Btn small style={{ marginLeft: 6 }} disabled={toggle.isPending} onClick={() => toggle.mutate(p)}>
                        {p.isActive ? 'Deactivate' : 'Activate'}
                      </Btn>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {editing && (
        <PlanModal
          plan={editing === 'new' ? null : editing}
          modules={meta?.modules || data?.modules || []}
          coreModules={meta?.coreModules || data?.coreModules || []}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
