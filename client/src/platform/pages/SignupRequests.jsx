import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  listSignupRequests, getSignupRequest, approveSignupRequest, rejectSignupRequest,
  listBillingPlans, getPlatformMeta, listRoleTemplates,
} from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import { usePlatformCan } from '../hooks/usePlatformPermission';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Btn from '../../components/ui/Btn';
import Modal from '../../components/ui/Modal';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import EmptyState from '../../components/ui/EmptyState';
import {
  inputStyle, labelStyle, sectionTitle, tableStyle, thStyle, tdStyle, errorBox, noteBox, okBox, formatDateTime,
} from '../components/styles';
import { CYCLES, CYCLE_LABELS, priceLabel } from '../components/billingFormat';
import { SignupStatusBadge } from '../components/billingBadges';

const STATUSES = [['pending', 'Waiting'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['', 'All']];
const CONTACT = [['name', 'Legal name'], ['email', 'Billing email'], ['phone', 'Phone'], ['address', 'Address'], ['trn', 'TRN']];

const toEditable = (form) => ({
  ...form,
  maxUsers: form.maxUsers === null || form.maxUsers === undefined ? '' : String(form.maxUsers),
  trialDays: String(form.trialDays ?? 0),
  discountPercent: String(form.discountPercent ?? 0),
  contact: { name: '', email: '', phone: '', ...(form.contact || {}) },
  billingContact: Object.fromEntries(CONTACT.map(([k]) => [k, form.billingContact?.[k] || ''])),
});

const toBody = (f) => ({
  key: f.key.trim().toLowerCase(),
  name: f.name.trim(),
  adminName: f.adminName.trim(),
  adminEmail: f.adminEmail.trim(),
  contact: f.contact,
  enabledModules: f.enabledModules,
  roleTemplateKeys: f.roleTemplateKeys,
  maxUsers: f.maxUsers === '' ? null : Number(f.maxUsers),
  planKey: f.planKey,
  billingCycle: f.billingCycle,
  trialDays: Number(f.trialDays || 0),
  discountPercent: Number(f.discountPercent || 0),
  billingContact: f.billingContact,
  notes: f.notes || '',
});

/** The editable approve form, pre-filled by the server from the request and its plan. */
function ApproveForm({ id, initial, provisioned, onDone, onCancel }) {
  const queryClient = useQueryClient();
  const can = usePlatformCan();
  const [form, setForm] = useState(() => toEditable(initial));
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setIn = (group, k) => (e) => setForm((f) => ({ ...f, [group]: { ...f[group], [k]: e.target.value } }));
  const toggle = (k, value, on) => setForm((f) => ({ ...f, [k]: on ? [...new Set([...f[k], value])] : f[k].filter((v) => v !== value) }));

  // Option lists from whatever this user may read, plus what the form already holds.
  const { data: planData } = useQuery({ queryKey: ['platform', 'billing', 'plans'], queryFn: listBillingPlans, enabled: can('platform.billing.view') });
  const { data: meta } = useQuery({ queryKey: ['platform', 'meta'], queryFn: getPlatformMeta, staleTime: Infinity, enabled: can('platform.tenants.view') || can('platform.role_templates.view') });
  const { data: tpl } = useQuery({ queryKey: ['platform', 'role-templates'], queryFn: listRoleTemplates, enabled: can('platform.role_templates.view') });
  const coreModules = meta?.coreModules || planData?.coreModules || [];
  const allModules = [...new Set([...(meta?.modules || planData?.modules || []), ...form.enabledModules])].filter((m) => !coreModules.includes(m));
  const adminKey = meta?.tenantAdminTemplateKey || 'tenant_admin';
  const roles = [...new Set([...(tpl?.templates || []).filter((t) => !t.retired).map((t) => t.key), ...form.roleTemplateKeys, adminKey])];
  const plans = (planData?.plans || []).filter((p) => p.isActive);
  const plan = plans.find((p) => p.key === form.planKey);

  const mutation = useMutation({
    mutationFn: () => approveSignupRequest(id, toBody(form)),
    onSuccess: (res) => {
      if (res.invoiceError) toast.error(`Approved; the first invoice wasn't issued yet: ${res.invoiceError}`);
      else toast.success(`Approved: ${res.tenantKey} is set up${res.invoice ? ` and ${res.invoice.invoiceNo} issued` : ''}`);
      onDone();
    },
    onError: (err) => {
      toast.error(platformErrorMessage(err, 'Could not approve'));
      queryClient.invalidateQueries({ queryKey: ['platform', 'signups'] });
    },
  });

  const field = (id2, label, value, onChange, props = {}) => (
    <div>
      <label style={labelStyle} htmlFor={id2}>{label}</label>
      <input id={id2} value={value} onChange={onChange} style={inputStyle} {...props} />
    </div>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 };
  const chip = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 };

  return (
    <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={sectionTitle}>Company</div>
      <div style={grid}>
        {field('ap-key', 'Key (subdomain)', form.key, set('key'), { required: true, disabled: provisioned })}
        {field('ap-name', 'Company name', form.name, set('name'), { required: true })}
        {field('ap-max', 'User limit (empty = none)', form.maxUsers, set('maxUsers'), { type: 'number', min: 1, step: 1 })}
      </div>
      <div style={grid}>
        {field('ap-admin-name', 'Admin name', form.adminName, set('adminName'), { required: true })}
        {field('ap-admin-email', 'Admin email (gets the invite)', form.adminEmail, set('adminEmail'), { type: 'email', required: true })}
        {field('ap-phone', 'Contact phone', form.contact.phone, setIn('contact', 'phone'))}
      </div>
      <div>
        <div style={labelStyle}>Modules</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}>
          {allModules.map((m) => (
            <label key={m} style={chip}>
              <input type="checkbox" checked={form.enabledModules.includes(m)} onChange={(e) => toggle('enabledModules', m, e.target.checked)} style={{ width: 'auto', margin: 0 }} />
              {m}
            </label>
          ))}
        </div>
      </div>
      <div>
        <div style={labelStyle}>Allowed roles</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}>
          {roles.map((r) => (
            <label key={r} style={chip}>
              <input type="checkbox" checked={r === adminKey || form.roleTemplateKeys.includes(r)} disabled={r === adminKey} onChange={(e) => toggle('roleTemplateKeys', r, e.target.checked)} style={{ width: 'auto', margin: 0 }} />
              <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{r}</span>
            </label>
          ))}
        </div>
      </div>

      <div style={sectionTitle}>Subscription</div>
      <div style={grid}>
        <div>
          <label style={labelStyle} htmlFor="ap-plan">Plan</label>
          {plans.length ? (
            <select id="ap-plan" value={form.planKey} onChange={set('planKey')} style={inputStyle}>
              {!plan && <option value={form.planKey}>{form.planKey}</option>}
              {plans.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
            </select>
          ) : <input id="ap-plan" value={form.planKey} onChange={set('planKey')} style={inputStyle} />}
        </div>
        <div>
          <label style={labelStyle} htmlFor="ap-cycle">Cycle</label>
          <select id="ap-cycle" value={form.billingCycle} onChange={set('billingCycle')} style={inputStyle}>
            {CYCLES.map((c) => <option key={c} value={c}>{CYCLE_LABELS[c]}{plan ? ` — ${priceLabel(plan, c)}` : ''}</option>)}
          </select>
        </div>
        {field('ap-trial', 'Trial days', form.trialDays, set('trialDays'), { type: 'number', min: 0, max: 365, step: 1 })}
        {field('ap-discount', 'Discount %', form.discountPercent, set('discountPercent'), { type: 'number', min: 0, max: 100, step: '0.01' })}
      </div>
      <div>
        <div style={labelStyle}>Billing contact</div>
        <div style={grid}>
          {CONTACT.map(([k, label]) => (
            <input key={k} aria-label={label} placeholder={label} value={form.billingContact[k]} onChange={setIn('billingContact', k)} style={inputStyle} />
          ))}
        </div>
      </div>
      {field('ap-notes', 'Notes (staff only)', form.notes || '', set('notes'))}
      <div style={noteBox}>
        Approving creates the company, emails its admin an invite, and starts the subscription
        {Number(form.trialDays) > 0 ? ` with a ${form.trialDays}-day trial.` : ', issuing the first invoice now.'}
        {' '}If a step fails, nothing is lost: fix the cause and approve again to carry on.
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Btn onClick={onCancel} disabled={mutation.isPending}>Back</Btn>
        <Btn type="submit" variant="success" disabled={mutation.isPending}>{mutation.isPending ? 'Approving… (this can take a minute)' : 'Approve and set up'}</Btn>
      </div>
    </form>
  );
}

function RequestModal({ id, onClose }) {
  const can = usePlatformCan();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState('view'); // view | approve
  const [reason, setReason] = useState('');
  const { data, isLoading, error } = useQuery({ queryKey: ['platform', 'signups', id], queryFn: () => getSignupRequest(id) });
  const r = data?.request;
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['platform', 'signups'] });
    queryClient.invalidateQueries({ queryKey: ['platform', 'billing'] });
    queryClient.invalidateQueries({ queryKey: ['platform', 'tenants'] });
  };
  const reject = useMutation({
    mutationFn: () => rejectSignupRequest(id, reason),
    onSuccess: () => { toast.success('Rejected'); refresh(); onClose(); },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not reject')),
  });
  const canApprove = can('platform.signups.review') && can('platform.tenants.create') && can('platform.billing.manage_subscriptions');
  const open = r && ['pending', 'approving'].includes(r.status);

  return (
    <Modal title={r ? r.company.name : 'Sign-up request'} onClose={onClose} width={720}>
      {isLoading ? <LoadingSpinner /> : error ? <div style={errorBox}>{platformErrorMessage(error)}</div> : mode === 'approve' ? (
        <ApproveForm
          id={id}
          initial={data.form}
          provisioned={Boolean(r.provisionedAt)}
          onCancel={() => setMode('view')}
          onDone={() => { refresh(); onClose(); }}
        />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <SignupStatusBadge status={r.status} />
            <span style={{ color: 'var(--text3)' }}>received {formatDateTime(r.createdAt)}</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <div><div style={labelStyle}>Wants the address</div>{r.company.desiredKey || '—'}</div>
            <div><div style={labelStyle}>Admin</div>{r.admin.name}<br /><span style={{ color: 'var(--text2)' }}>{r.admin.email}</span></div>
            <div><div style={labelStyle}>Phone</div>{r.contact?.phone || '—'}</div>
            <div><div style={labelStyle}>Plan</div>{r.planKey} · {CYCLE_LABELS[r.billingCycle]}</div>
            <div><div style={labelStyle}>Billing contact</div>{CONTACT.map(([k]) => r.billingContact?.[k]).filter(Boolean).join(', ') || '—'}</div>
            <div><div style={labelStyle}>Sent from</div><span style={{ color: 'var(--text2)' }}>{r.source?.ip || '—'}</span></div>
          </div>
          {r.approvalError && (
            <div style={errorBox}>
              The last approval stopped at “{r.approvalError.step}”: {r.approvalError.message}. Approve again to carry on from there.
            </div>
          )}
          {r.status === 'approving' && <div style={noteBox}>Being approved right now (started {formatDateTime(r.approval?.startedAt)}).</div>}
          {r.status === 'approved' && (
            <div style={okBox}>
              Approved {formatDateTime(r.decidedAt)} by {r.decidedBy?.email}:{' '}
              <Link to={`/platform/companies/${r.tenantKey}`} style={{ color: 'var(--accent)' }}>{r.tenantKey}</Link>
            </div>
          )}
          {r.status === 'rejected' && <div style={noteBox}>Rejected {formatDateTime(r.decidedAt)} by {r.decidedBy?.email}: {r.rejectReason}</div>}
          {open && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', borderTop: '1px solid var(--border)', paddingTop: 14 }}>
              {!r.provisionedAt && can('platform.signups.review') && (
                <>
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <label style={labelStyle} htmlFor="rj-reason">Reason to reject</label>
                    <input id="rj-reason" value={reason} onChange={(e) => setReason(e.target.value)} style={inputStyle} />
                  </div>
                  <Btn variant="danger" disabled={!reason.trim() || reject.isPending} onClick={() => reject.mutate()}>Reject</Btn>
                </>
              )}
              <div style={{ flex: r.provisionedAt ? 1 : 0 }} />
              {canApprove ? (
                <Btn variant="success" onClick={() => setMode('approve')}>{r.approvalError ? 'Approve again…' : 'Approve…'}</Btn>
              ) : (
                <span style={{ fontSize: 12, color: 'var(--text3)' }}>Approving also needs “Create companies” and “Manage subscriptions”.</span>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

export default function SignupRequests() {
  const [status, setStatus] = useState('pending');
  const [openId, setOpenId] = useState(null);
  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'signups', 'list', status],
    queryFn: () => listSignupRequests({ status: status || undefined }),
    placeholderData: (prev) => prev,
  });
  const requests = data?.requests || [];

  return (
    <div>
      <PageHeader title="Sign-ups" subtitle="Companies that asked for LogiForce on the website. Approving sets the company up and starts its subscription." />
      <div style={{ display: 'flex', gap: 6, marginBottom: 14, flexWrap: 'wrap' }}>
        {STATUSES.map(([k, label]) => (
          <Btn key={k} small variant={status === k ? 'primary' : 'ghost'} onClick={() => setStatus(k)}>{label}</Btn>
        ))}
      </div>
      {error && <div style={{ ...errorBox, marginBottom: 14 }}>{platformErrorMessage(error, 'Could not load sign-ups')}</div>}
      <Card style={{ padding: 0, overflowX: 'auto' }}>
        {isLoading ? <LoadingSpinner /> : requests.length === 0 ? (
          <EmptyState icon="" title="Nothing here" message={status === 'pending' ? 'No sign-up is waiting.' : 'No sign-ups match.'} />
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Company</th>
                <th style={thStyle}>Admin</th>
                <th style={thStyle}>Plan</th>
                <th style={thStyle}>Received</th>
                <th style={thStyle}>Status</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r._id} onClick={() => setOpenId(r._id)} style={{ cursor: 'pointer' }}>
                  <td style={tdStyle}>
                    <div style={{ color: 'var(--accent)' }}>{r.company.name}</div>
                    {r.company.desiredKey && <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{r.company.desiredKey}</div>}
                  </td>
                  <td style={tdStyle}>{r.admin.name}<div style={{ fontSize: 11, color: 'var(--text3)' }}>{r.admin.email}</div></td>
                  <td style={tdStyle}>{r.planKey} · {CYCLE_LABELS[r.billingCycle]}</td>
                  <td style={{ ...tdStyle, whiteSpace: 'nowrap', color: 'var(--text2)' }}>{formatDateTime(r.createdAt)}</td>
                  <td style={tdStyle}>
                    <SignupStatusBadge status={r.status} />
                    {r.approvalError && <div style={{ fontSize: 11, color: '#f87171', marginTop: 4 }}>stopped at {r.approvalError.step}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {openId && <RequestModal id={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}
