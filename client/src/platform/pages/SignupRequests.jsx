import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  listBillingSignups, approveBillingSignup, rejectBillingSignup, getSignupRequest,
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

// Tabs: "Pending" also holds requests being approved right now.
const TABS = [
  ['pending', 'Pending', ['pending', 'approving']],
  ['approved', 'Approved', ['approved']],
  ['rejected', 'Rejected', ['rejected']],
];
const CONTACT = [['name', 'Legal name'], ['email', 'Billing email'], ['phone', 'Phone'], ['address', 'Address'], ['trn', 'TRN']];

const offered = (plan) => CYCLES.filter((c) => plan?.prices?.[c] !== null && plan?.prices?.[c] !== undefined);
const isOpen = (r) => ['pending', 'approving'].includes(r.status);
// The company was already set up by an earlier attempt: its key can't change and it can't be rejected.
const isProvisioned = (r) => Boolean(r.tenantKey || r.provisionedAt);

const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 };
const chip = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 };

/**
 * Approve a sign-up (POST /billing/signups/:id/approve). Pre-filled with what
 * the server would use — the last attempt's form, else the sign-up and its
 * plan — and every field the route takes as an override is editable.
 */
function ApproveModal({ signup, onClose, onDone }) {
  const can = usePlatformCan();
  const queryClient = useQueryClient();
  const provisioned = isProvisioned(signup);

  // The server's pre-filled form (signups.review, which approving needs anyway).
  const { data: prefill, isLoading, error } = useQuery({
    queryKey: ['platform', 'signups', signup._id],
    queryFn: () => getSignupRequest(signup._id),
  });
  const { data: planData } = useQuery({ queryKey: ['platform', 'billing', 'plans'], queryFn: listBillingPlans });
  const { data: meta } = useQuery({
    queryKey: ['platform', 'meta'],
    queryFn: getPlatformMeta,
    staleTime: Infinity,
    enabled: can('platform.tenants.view') || can('platform.role_templates.view'),
  });
  const { data: tpl } = useQuery({
    queryKey: ['platform', 'role-templates'], queryFn: listRoleTemplates, enabled: can('platform.role_templates.view'),
  });

  const ready = prefill && planData;
  return (
    <Modal title={`Approve ${signup.company?.name || 'sign-up'}`} onClose={onClose} width={720}>
      {error ? (
        <div style={errorBox}>{platformErrorMessage(error, 'Could not load the sign-up')}</div>
      ) : isLoading || !ready ? <LoadingSpinner /> : (
        <ApproveForm
          signup={signup}
          provisioned={provisioned}
          initial={prefill.form}
          resumed={Boolean(prefill.request?.approval?.form)}
          plans={planData.plans || []}
          modules={meta?.modules || planData.modules || []}
          coreModules={meta?.coreModules || planData.coreModules || []}
          adminKey={meta?.tenantAdminTemplateKey || 'tenant_admin'}
          templates={(tpl?.templates || []).filter((t) => !t.retired).map((t) => t.key)}
          onCancel={onClose}
          onDone={onDone}
          onFailed={() => queryClient.invalidateQueries({ queryKey: ['platform', 'signups'] })}
        />
      )}
    </Modal>
  );
}

function ApproveForm({
  signup, provisioned, initial, resumed, plans, modules, coreModules, adminKey, templates, onCancel, onDone, onFailed,
}) {
  const optional = modules.filter((m) => !coreModules.includes(m));
  const planModules = (plan) => (plan?.modules?.length ? [...plan.modules] : [...optional]);
  const [form, setForm] = useState(() => {
    const plan = plans.find((p) => p.key === initial.planKey);
    return {
      key: initial.key || '',
      companyName: initial.name || '',
      adminName: initial.adminName || '',
      adminEmail: initial.adminEmail || '',
      planKey: initial.planKey || '',
      billingCycle: initial.billingCycle || '',
      trialDays: String(initial.trialDays ?? 0),
      discountPercent: String(initial.discountPercent ?? 0),
      // A first approval of a plan without modules gets every optional module, as the server does.
      enabledModules: resumed || initial.enabledModules?.length ? [...(initial.enabledModules || [])] : planModules(plan),
      roleTemplateKeys: [...(initial.roleTemplateKeys || [])],
    };
  });
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const toggle = (k, value, on) => setForm((f) => ({
    ...f, [k]: on ? [...new Set([...f[k], value])] : f[k].filter((v) => v !== value),
  }));

  const activePlans = plans.filter((p) => p.isActive || p.key === form.planKey);
  const plan = plans.find((p) => p.key === form.planKey);
  const cycles = plan ? offered(plan) : CYCLES;
  const allModules = [...new Set([...optional, ...form.enabledModules])].filter((m) => !coreModules.includes(m));
  const roles = [...new Set([adminKey, ...templates, ...form.roleTemplateKeys])];

  // A different plan brings its own cycle, trial and modules; the rest is kept.
  const choosePlan = (key) => setForm((f) => {
    const next = plans.find((p) => p.key === key);
    const nextCycles = offered(next);
    return {
      ...f,
      planKey: key,
      billingCycle: nextCycles.includes(f.billingCycle) ? f.billingCycle : nextCycles[0] || '',
      trialDays: String(next?.trialDays ?? 0),
      enabledModules: planModules(next),
    };
  });

  const mutation = useMutation({
    mutationFn: () => approveBillingSignup(signup._id, {
      ...(provisioned ? {} : { key: form.key.trim().toLowerCase() }),
      companyName: form.companyName.trim(),
      adminName: form.adminName.trim(),
      adminEmail: form.adminEmail.trim(),
      planKey: form.planKey,
      billingCycle: form.billingCycle,
      trialDays: Number(form.trialDays || 0),
      discountPercent: Number(form.discountPercent || 0),
      enabledModules: form.enabledModules,
      roleTemplateKeys: form.roleTemplateKeys,
    }),
    onSuccess: (res) => {
      if (res.invoiceError) toast.error(`Approved: ${res.tenantKey} is set up, but the first invoice wasn't issued yet: ${res.invoiceError}`);
      else toast.success(`Approved: ${res.tenantKey} is set up${res.invoice ? ` and ${res.invoice.invoiceNo} issued` : ''}`);
      onDone();
    },
    onError: (err) => {
      toast.error(platformErrorMessage(err, 'Could not approve'));
      onFailed();
    },
  });

  const field = (id, label, key, props = {}) => (
    <div>
      <label style={labelStyle} htmlFor={id}>{label}</label>
      <input id={id} value={form[key]} onChange={set(key)} style={inputStyle} {...props} />
    </div>
  );
  const trial = Number(form.trialDays || 0);

  return (
    <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {signup.approvalError && (
        <div style={errorBox}>
          The last attempt stopped at “{signup.approvalError.step}”: {signup.approvalError.message}. Approving again carries on from there.
        </div>
      )}
      <div style={sectionTitle}>Company</div>
      <div style={grid}>
        {field('ap-key', 'Subdomain (3–31: a–z, 0–9, -)', 'key', { required: true, disabled: provisioned, maxLength: 31 })}
        {field('ap-name', 'Company name', 'companyName', { required: true })}
      </div>
      {provisioned && <div style={{ fontSize: 12, color: 'var(--text3)' }}>The company already exists, so its subdomain can no longer change.</div>}
      <div style={grid}>
        {field('ap-admin-name', 'Admin name', 'adminName', { required: true })}
        {field('ap-admin-email', 'Admin email (gets the invite)', 'adminEmail', { type: 'email', required: true })}
      </div>

      <div style={sectionTitle}>Subscription</div>
      <div style={grid}>
        <div>
          <label style={labelStyle} htmlFor="ap-plan">Plan</label>
          <select id="ap-plan" value={form.planKey} onChange={(e) => choosePlan(e.target.value)} style={inputStyle} required>
            {!plan && <option value={form.planKey}>{form.planKey || 'Choose a plan…'}</option>}
            {activePlans.map((p) => <option key={p.key} value={p.key}>{p.name}{p.isActive ? '' : ' (inactive)'}</option>)}
          </select>
        </div>
        <div>
          <label style={labelStyle} htmlFor="ap-cycle">Billing cycle</label>
          <select id="ap-cycle" value={form.billingCycle} onChange={set('billingCycle')} style={inputStyle} required>
            {!cycles.includes(form.billingCycle) && <option value={form.billingCycle}>{CYCLE_LABELS[form.billingCycle] || '—'}</option>}
            {cycles.map((c) => <option key={c} value={c}>{CYCLE_LABELS[c]}{plan ? ` — ${priceLabel(plan, c)}` : ''}</option>)}
          </select>
        </div>
        {field('ap-trial', 'Trial days', 'trialDays', {
          type: 'number', min: 0, max: 365, step: 1,
        })}
        {field('ap-discount', 'Discount %', 'discountPercent', {
          type: 'number', min: 0, max: 100, step: '0.01',
        })}
      </div>

      <div>
        <div style={labelStyle}>Modules (core modules are always on)</div>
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
              <input
                type="checkbox"
                checked={r === adminKey || form.roleTemplateKeys.includes(r)}
                disabled={r === adminKey}
                onChange={(e) => toggle('roleTemplateKeys', r, e.target.checked)}
                style={{ width: 'auto', margin: 0 }}
              />
              <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{r}</span>
            </label>
          ))}
        </div>
      </div>

      <div style={noteBox}>
        {provisioned ? 'Approving finishes setting up this company and starts its subscription' : 'Approving creates the company, emails its admin an invite and starts the subscription'}
        {trial > 0 ? ` with a ${trial}-day trial (the first invoice is issued when it ends).` : ', issuing the first invoice now.'}
        {' '}The billing contact on invoices is the one from the sign-up. If a step fails, nothing is lost: fix the cause and approve again.
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Btn onClick={onCancel} disabled={mutation.isPending}>Cancel</Btn>
        <Btn type="submit" variant="success" disabled={mutation.isPending || !form.planKey || !form.billingCycle}>
          {mutation.isPending ? 'Approving… (this can take a minute)' : 'Approve and set up'}
        </Btn>
      </div>
    </form>
  );
}

function RejectModal({ signup, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const mutation = useMutation({
    mutationFn: () => rejectBillingSignup(signup._id, reason.trim()),
    onSuccess: () => { toast.success(`Rejected ${signup.company?.name}`); onDone(); },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not reject')),
  });
  return (
    <Modal title={`Reject ${signup.company?.name || 'sign-up'}`} onClose={mutation.isPending ? undefined : onClose} width={500}>
      <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <label style={labelStyle} htmlFor="rj-reason">Reason (staff only; not sent to the applicant)</label>
          <textarea
            id="rj-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            maxLength={1000}
            required
            style={{ ...inputStyle, height: 'auto', padding: '8px 12px' }}
          />
        </div>
        <div style={noteBox}>A rejected sign-up can&apos;t be approved later; the applicant can sign up again.</div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn onClick={onClose} disabled={mutation.isPending}>Cancel</Btn>
          <Btn type="submit" variant="danger" disabled={mutation.isPending || !reason.trim()}>{mutation.isPending ? 'Rejecting…' : 'Reject'}</Btn>
        </div>
      </form>
    </Modal>
  );
}

/** What the sign-up asked for, and how it was decided. */
function DetailModal({
  signup: r, canApprove, canReject, onApprove, onReject, onClose,
}) {
  const open = isOpen(r);
  return (
    <Modal title={r.company?.name || 'Sign-up'} onClose={onClose} width={680}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <SignupStatusBadge status={r.status} />
          <span style={{ color: 'var(--text3)' }}>received {formatDateTime(r.createdAt)}</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
          <div><div style={labelStyle}>Subdomain</div><span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{r.company?.desiredKey || '—'}</span></div>
          <div><div style={labelStyle}>Contact</div>{r.admin?.name}<br /><span style={{ color: 'var(--text2)' }}>{r.admin?.email}</span></div>
          <div><div style={labelStyle}>Phone</div>{r.contact?.phone || '—'}</div>
          <div><div style={labelStyle}>Plan</div>{r.planKey} · {CYCLE_LABELS[r.billingCycle] || r.billingCycle}</div>
          <div><div style={labelStyle}>Billing contact</div>{CONTACT.map(([k]) => r.billingContact?.[k]).filter(Boolean).join(', ') || '—'}</div>
          <div><div style={labelStyle}>Sent from</div><span style={{ color: 'var(--text2)' }}>{r.source?.ip || '—'}</span></div>
        </div>
        {r.message && (
          <div>
            <div style={labelStyle}>Message</div>
            <div style={{ whiteSpace: 'pre-wrap', color: 'var(--text2)' }}>{r.message}</div>
          </div>
        )}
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
        {open && (canApprove || canReject) && (
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', borderTop: '1px solid var(--border)', paddingTop: 14 }}>
            {canReject && !isProvisioned(r) && <Btn variant="danger" onClick={onReject}>Reject…</Btn>}
            {canApprove && <Btn variant="success" onClick={onApprove}>{r.approvalError ? 'Approve again…' : 'Approve…'}</Btn>}
          </div>
        )}
      </div>
    </Modal>
  );
}

export default function SignupRequests() {
  const can = usePlatformCan();
  const canReject = can('platform.signups.review');
  // The server's rule for POST /billing/signups/:id/approve: it provisions the company and starts its subscription.
  const canApprove = canReject && can('platform.tenants.create') && can('platform.billing.manage_subscriptions');
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('pending');
  const [modal, setModal] = useState(null); // { kind: 'view' | 'approve' | 'reject', signup }

  // One list, split into the tabs here so every tab shows its count.
  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'signups', 'billing-list'],
    queryFn: () => listBillingSignups(),
  });
  const all = data?.signups || [];
  const byTab = Object.fromEntries(TABS.map(([k, , statuses]) => [k, all.filter((r) => statuses.includes(r.status))]));
  const rows = byTab[tab] || [];

  const done = () => {
    setModal(null);
    queryClient.invalidateQueries({ queryKey: ['platform', 'signups'] });
    queryClient.invalidateQueries({ queryKey: ['platform', 'billing'] });
    queryClient.invalidateQueries({ queryKey: ['platform', 'tenants'] });
  };

  return (
    <div>
      <PageHeader title="Sign-ups" subtitle="Companies that asked for LogiForce on the website. Approving sets the company up and starts its subscription." />
      <div style={{ display: 'flex', gap: 6, marginBottom: 14, flexWrap: 'wrap' }}>
        {TABS.map(([k, label]) => (
          <Btn key={k} small variant={tab === k ? 'primary' : 'ghost'} onClick={() => setTab(k)}>
            {label}{data ? ` (${byTab[k].length})` : ''}
          </Btn>
        ))}
      </div>
      {error && <div style={{ ...errorBox, marginBottom: 14 }}>{platformErrorMessage(error, 'Could not load sign-ups')}</div>}
      <Card style={{ padding: 0, overflowX: 'auto' }}>
        {isLoading ? <LoadingSpinner /> : rows.length === 0 ? (
          <EmptyState icon="" title="Nothing here" message={tab === 'pending' ? 'No sign-up is waiting.' : `No ${tab} sign-ups.`} />
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Company</th>
                <th style={thStyle}>Contact</th>
                <th style={thStyle}>Plan</th>
                <th style={thStyle}>Received</th>
                <th style={thStyle}>Status</th>
                {tab === 'pending' && (canApprove || canReject) && <th style={thStyle} />}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r._id} onClick={() => setModal({ kind: 'view', signup: r })} style={{ cursor: 'pointer' }}>
                  <td style={tdStyle}>
                    <div style={{ color: 'var(--accent)' }}>{r.company?.name}</div>
                    {r.company?.desiredKey && <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{r.company.desiredKey}</div>}
                  </td>
                  <td style={tdStyle}>{r.admin?.name}<div style={{ fontSize: 11, color: 'var(--text3)' }}>{r.admin?.email}</div></td>
                  <td style={tdStyle}>{r.planKey} · {CYCLE_LABELS[r.billingCycle] || r.billingCycle}</td>
                  <td style={{ ...tdStyle, whiteSpace: 'nowrap', color: 'var(--text2)' }}>{formatDateTime(r.createdAt)}</td>
                  <td style={tdStyle}>
                    <SignupStatusBadge status={r.status} />
                    {r.approvalError && <div style={{ fontSize: 11, color: '#f87171', marginTop: 4 }}>stopped at {r.approvalError.step}</div>}
                    {r.status === 'approved' && r.tenantKey && <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 4 }}>{r.tenantKey}</div>}
                  </td>
                  {tab === 'pending' && (canApprove || canReject) && (
                    <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }} onClick={(e) => e.stopPropagation()}>
                      {canApprove && <Btn small variant="success" onClick={() => setModal({ kind: 'approve', signup: r })}>Approve</Btn>}
                      {canReject && !isProvisioned(r) && (
                        <Btn small variant="danger" style={{ marginLeft: 6 }} onClick={() => setModal({ kind: 'reject', signup: r })}>Reject</Btn>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {modal?.kind === 'view' && (
        <DetailModal
          signup={modal.signup}
          canApprove={canApprove}
          canReject={canReject}
          onApprove={() => setModal({ kind: 'approve', signup: modal.signup })}
          onReject={() => setModal({ kind: 'reject', signup: modal.signup })}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'approve' && <ApproveModal signup={modal.signup} onClose={() => setModal(null)} onDone={done} />}
      {modal?.kind === 'reject' && <RejectModal signup={modal.signup} onClose={() => setModal(null)} onDone={done} />}
    </div>
  );
}
