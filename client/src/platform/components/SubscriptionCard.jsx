import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  getSubscription, listBillingPlans, startSubscription, updateSubscription, changeSubscriptionPlan,
  clearPendingPlanChange, cancelSubscription, undoCancelSubscription,
} from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import { usePlatformCan } from '../hooks/usePlatformPermission';
import Card from '../../components/ui/Card';
import Btn from '../../components/ui/Btn';
import Badge from '../../components/ui/Badge';
import Modal from '../../components/ui/Modal';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import InvoiceModal from './InvoiceModal';
import {
  inputStyle, labelStyle, sectionTitle, tableStyle, thStyle, tdStyle, errorBox, noteBox,
} from './styles';
import { CYCLES, CYCLE_LABELS, formatMoney, formatDay, priceLabel, lastDay } from './billingFormat';
import { SubscriptionStatusBadge, InvoiceStatusBadge } from './billingBadges';

const CONTACT = [['name', 'Legal name'], ['email', 'Billing email'], ['phone', 'Phone'], ['address', 'Address'], ['trn', 'TRN']];

const offered = (plan) => CYCLES.filter((c) => plan?.prices?.[c] !== null && plan?.prices?.[c] !== undefined);

/** Plan + cycle pickers over active plans. */
function PlanPicker({ plans, planKey, cycle, onChange }) {
  const plan = plans.find((p) => p.key === planKey);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
      <div>
        <label style={labelStyle} htmlFor="pp-plan">Plan</label>
        <select
          id="pp-plan"
          value={planKey}
          onChange={(e) => {
            const next = plans.find((p) => p.key === e.target.value);
            onChange(e.target.value, offered(next).includes(cycle) ? cycle : offered(next)[0] || '');
          }}
          style={inputStyle}
        >
          <option value="">Choose a plan…</option>
          {plans.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
        </select>
      </div>
      <div>
        <label style={labelStyle} htmlFor="pp-cycle">Billing cycle</label>
        <select id="pp-cycle" value={cycle} onChange={(e) => onChange(planKey, e.target.value)} style={inputStyle} disabled={!plan}>
          {offered(plan).map((c) => <option key={c} value={c}>{CYCLE_LABELS[c]} — {priceLabel(plan, c)}</option>)}
        </select>
      </div>
    </div>
  );
}

function StartModal({ tenant, plans, onClose, onDone }) {
  const [form, setForm] = useState({
    planKey: '', billingCycle: '', trialDays: '', discountPercent: '0', notes: '',
    contact: {
      name: tenant.name || '', email: tenant.contact?.email || tenant.adminEmail || '', phone: tenant.contact?.phone || '', address: '', trn: '',
    },
  });
  const plan = plans.find((p) => p.key === form.planKey);
  const mutation = useMutation({
    mutationFn: () => startSubscription({
      tenantKey: tenant.key,
      planKey: form.planKey,
      billingCycle: form.billingCycle,
      trialDays: form.trialDays === '' ? undefined : Number(form.trialDays),
      discountPercent: Number(form.discountPercent || 0),
      billingContact: form.contact,
      notes: form.notes,
    }),
    onSuccess: (res) => {
      if (res.invoiceError) toast.error(`Subscription started, but the first invoice wasn't issued yet: ${res.invoiceError}. The billing job will retry.`);
      else if (res.invoice) toast.success(`Subscription started; ${res.invoice.invoiceNo} issued`);
      else toast.success('Trial started');
      onDone();
    },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not start the subscription')),
  });
  const trial = form.trialDays === '' ? (plan?.trialDays || 0) : Number(form.trialDays);
  return (
    <Modal title={`Start a subscription for ${tenant.name}`} onClose={mutation.isPending ? undefined : onClose} width={600}>
      <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <PlanPicker plans={plans} planKey={form.planKey} cycle={form.billingCycle} onChange={(planKey, billingCycle) => setForm((f) => ({ ...f, planKey, billingCycle }))} />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div>
            <label style={labelStyle} htmlFor="ss-trial">Trial days</label>
            <input id="ss-trial" type="number" min="0" max="365" step="1" placeholder={String(plan?.trialDays || 0)} value={form.trialDays} onChange={(e) => setForm((f) => ({ ...f, trialDays: e.target.value }))} style={inputStyle} />
          </div>
          <div>
            <label style={labelStyle} htmlFor="ss-discount">Discount %</label>
            <input id="ss-discount" type="number" min="0" max="100" step="0.01" value={form.discountPercent} onChange={(e) => setForm((f) => ({ ...f, discountPercent: e.target.value }))} style={inputStyle} />
          </div>
        </div>
        <div>
          <div style={labelStyle}>Billing contact (printed on invoices; invoices are emailed to it)</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
            {CONTACT.map(([k, label]) => (
              <input key={k} aria-label={label} placeholder={label} value={form.contact[k]} onChange={(e) => setForm((f) => ({ ...f, contact: { ...f.contact, [k]: e.target.value } }))} style={inputStyle} />
            ))}
          </div>
        </div>
        <div>
          <label style={labelStyle} htmlFor="ss-notes">Notes (staff only)</label>
          <input id="ss-notes" value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} style={inputStyle} />
        </div>
        {plan && (
          <div style={noteBox}>
            {trial > 0
              ? `A ${trial}-day trial starts today. The first invoice is issued when it ends.`
              : 'Billing starts today: the first invoice is issued now, for the period starting today.'}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn onClick={onClose} disabled={mutation.isPending}>Cancel</Btn>
          <Btn type="submit" variant="primary" disabled={mutation.isPending || !form.planKey || !form.billingCycle}>
            {mutation.isPending ? 'Starting…' : 'Start subscription'}
          </Btn>
        </div>
      </form>
    </Modal>
  );
}

function ChangePlanModal({ sub, plans, onClose, onDone }) {
  const [form, setForm] = useState({ planKey: sub.planKey, billingCycle: sub.billingCycle, when: 'renewal' });
  const mutation = useMutation({
    mutationFn: () => changeSubscriptionPlan(sub.tenantKey, form),
    onSuccess: () => { toast.success(form.when === 'now' ? 'Plan changed' : 'Plan change scheduled for the renewal'); onDone(); },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not change the plan')),
  });
  return (
    <Modal title="Change plan" onClose={mutation.isPending ? undefined : onClose} width={560}>
      <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <PlanPicker plans={plans} planKey={form.planKey} cycle={form.billingCycle} onChange={(planKey, billingCycle) => setForm((f) => ({ ...f, planKey, billingCycle }))} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <input type="radio" name="when" checked={form.when === 'renewal'} onChange={() => setForm((f) => ({ ...f, when: 'renewal' }))} style={{ width: 'auto', margin: '3px 0 0' }} />
            <span>At the renewal on {formatDay(sub.currentPeriodEnd)}<div style={{ fontSize: 12, color: 'var(--text3)' }}>The current period stays as billed.</div></span>
          </label>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <input type="radio" name="when" checked={form.when === 'now'} onChange={() => setForm((f) => ({ ...f, when: 'now' }))} style={{ width: 'auto', margin: '3px 0 0' }} />
            <span>Now<div style={{ fontSize: 12, color: 'var(--text3)' }}>The current period&apos;s unpaid invoice is voided and re-issued on the new plan. Refused once something is paid on it; then change at the renewal.</div></span>
          </label>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn onClick={onClose} disabled={mutation.isPending}>Cancel</Btn>
          <Btn type="submit" variant="primary" disabled={mutation.isPending || !form.planKey || !form.billingCycle}>{mutation.isPending ? 'Saving…' : 'Change plan'}</Btn>
        </div>
      </form>
    </Modal>
  );
}

function CancelModal({ sub, onClose, onDone }) {
  const [form, setForm] = useState({ when: 'period_end', reason: '', voidCurrentInvoice: false });
  const mutation = useMutation({
    mutationFn: () => cancelSubscription(sub.tenantKey, form),
    onSuccess: () => { toast.success(form.when === 'now' ? 'Subscription cancelled' : 'Cancels at the end of the period'); onDone(); },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not cancel')),
  });
  return (
    <Modal title="Cancel subscription" onClose={mutation.isPending ? undefined : onClose} width={520}>
      <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
          <label style={{ display: 'flex', gap: 8 }}>
            <input type="radio" name="cwhen" checked={form.when === 'period_end'} onChange={() => setForm((f) => ({ ...f, when: 'period_end' }))} style={{ width: 'auto', margin: 0 }} />
            At the end of the period (last day {formatDay(lastDay(sub.currentPeriodEnd))}) — can be undone until then
          </label>
          <label style={{ display: 'flex', gap: 8 }}>
            <input type="radio" name="cwhen" checked={form.when === 'now'} onChange={() => setForm((f) => ({ ...f, when: 'now' }))} style={{ width: 'auto', margin: 0 }} />
            Now
          </label>
          {form.when === 'now' && (
            <label style={{ display: 'flex', gap: 8, marginLeft: 22 }}>
              <input type="checkbox" checked={form.voidCurrentInvoice} onChange={(e) => setForm((f) => ({ ...f, voidCurrentInvoice: e.target.checked }))} style={{ width: 'auto', margin: 0 }} />
              Also void the current period&apos;s invoice (only if nothing is paid on it)
            </label>
          )}
        </div>
        <div>
          <label style={labelStyle} htmlFor="cs-reason">Reason</label>
          <input id="cs-reason" value={form.reason} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} style={inputStyle} />
        </div>
        <div style={noteBox}>Cancelling stops billing only. The company keeps working; suspend it from the company page if needed.</div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn onClick={onClose} disabled={mutation.isPending}>Keep subscription</Btn>
          <Btn type="submit" variant="danger" disabled={mutation.isPending}>{mutation.isPending ? '…' : 'Cancel subscription'}</Btn>
        </div>
      </form>
    </Modal>
  );
}

function EditModal({ sub, onClose, onDone }) {
  const [form, setForm] = useState({
    discountPercent: String(sub.discountPercent || 0),
    notes: sub.notes || '',
    contact: Object.fromEntries(CONTACT.map(([k]) => [k, sub.billingContact?.[k] || ''])),
  });
  const mutation = useMutation({
    mutationFn: () => updateSubscription(sub.tenantKey, {
      discountPercent: Number(form.discountPercent || 0), notes: form.notes, billingContact: form.contact,
    }),
    onSuccess: () => { toast.success('Saved'); onDone(); },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not save')),
  });
  return (
    <Modal title="Billing contact, discount and notes" onClose={mutation.isPending ? undefined : onClose} width={560}>
      <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
          {CONTACT.map(([k, label]) => (
            <div key={k}>
              <label style={labelStyle} htmlFor={`es-${k}`}>{label}</label>
              <input id={`es-${k}`} value={form.contact[k]} onChange={(e) => setForm((f) => ({ ...f, contact: { ...f.contact, [k]: e.target.value } }))} style={inputStyle} />
            </div>
          ))}
          <div>
            <label style={labelStyle} htmlFor="es-discount">Discount % (from the next invoice)</label>
            <input id="es-discount" type="number" min="0" max="100" step="0.01" value={form.discountPercent} onChange={(e) => setForm((f) => ({ ...f, discountPercent: e.target.value }))} style={inputStyle} />
          </div>
        </div>
        <div>
          <label style={labelStyle} htmlFor="es-notes">Notes (staff only)</label>
          <input id="es-notes" value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} style={inputStyle} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn onClick={onClose} disabled={mutation.isPending}>Cancel</Btn>
          <Btn type="submit" variant="primary" disabled={mutation.isPending}>{mutation.isPending ? 'Saving…' : 'Save'}</Btn>
        </div>
      </form>
    </Modal>
  );
}

const fact = (label, value) => (
  <div>
    <div style={labelStyle}>{label}</div>
    <div style={{ fontSize: 13 }}>{value}</div>
  </div>
);

/** The company's subscription on its page in the console (platform.billing.view). */
export default function SubscriptionCard({ tenant }) {
  const can = usePlatformCan();
  const canManage = can('platform.billing.manage_subscriptions');
  const queryClient = useQueryClient();
  const [modal, setModal] = useState(null); // 'start' | 'change' | 'cancel' | 'edit'
  const [invoiceId, setInvoiceId] = useState(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'billing', 'subscription', tenant.key],
    queryFn: () => getSubscription(tenant.key),
    retry: (count, err) => err?.response?.status !== 404 && count < 2,
  });
  const { data: planData } = useQuery({
    queryKey: ['platform', 'billing', 'plans'], queryFn: listBillingPlans, enabled: canManage,
  });
  const activePlans = (planData?.plans || []).filter((p) => p.isActive);

  const refresh = () => {
    setModal(null);
    queryClient.invalidateQueries({ queryKey: ['platform', 'billing'] });
    queryClient.invalidateQueries({ queryKey: ['platform', 'audit'] });
  };
  const clearChange = useMutation({
    mutationFn: () => clearPendingPlanChange(tenant.key),
    onSuccess: () => { toast.success('Scheduled plan change removed'); refresh(); },
    onError: (err) => toast.error(platformErrorMessage(err)),
  });
  const undo = useMutation({
    mutationFn: () => undoCancelSubscription(tenant.key),
    onSuccess: () => { toast.success('The subscription continues'); refresh(); },
    onError: (err) => toast.error(platformErrorMessage(err)),
  });

  const none = error?.response?.status === 404;
  const sub = none ? null : data?.subscription;
  const live = sub && sub.status !== 'cancelled';
  const canStart = canManage && tenant.status === 'active' && (!sub || sub.status === 'cancelled');

  return (
    <Card style={{ padding: 0, overflowX: 'auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '16px 20px 8px', flexWrap: 'wrap' }}>
        <div style={{ ...sectionTitle, marginBottom: 0 }}>Subscription</div>
        {sub && <SubscriptionStatusBadge status={sub.status} />}
        {sub?.suspendedForNonPayment && <Badge variant="danger">Suspended for non-payment</Badge>}
        <div style={{ flex: 1 }} />
        {canStart && <Btn small variant="primary" onClick={() => setModal('start')}>{sub ? 'Start again' : 'Start subscription'}</Btn>}
        {canManage && live && (
          <>
            <Btn small onClick={() => setModal('edit')}>Edit</Btn>
            <Btn small onClick={() => setModal('change')}>Change plan</Btn>
            {sub.cancelAtPeriodEnd
              ? <Btn small disabled={undo.isPending} onClick={() => undo.mutate()}>Undo cancel</Btn>
              : <Btn small variant="danger" onClick={() => setModal('cancel')}>Cancel</Btn>}
          </>
        )}
      </div>

      <div style={{ padding: '4px 20px 16px' }}>
        {isLoading ? <LoadingSpinner /> : error && !none ? (
          <div style={errorBox}>{platformErrorMessage(error, 'Could not load the subscription')}</div>
        ) : !sub ? (
          <div style={{ fontSize: 12, color: 'var(--text3)' }}>
            No subscription. This company isn&apos;t billed{tenant.status !== 'active' ? ' (only an active company can be subscribed)' : ''}.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
              {fact('Plan', `${sub.planName} · ${CYCLE_LABELS[sub.billingCycle]}`)}
              {fact('Price', `${formatMoney(sub.pricing.basePrice, sub.pricing.currency)}${sub.pricing.perDriverPrice ? ` + ${formatMoney(sub.pricing.perDriverPrice)}/driver/mo above ${sub.pricing.includedDrivers}` : ''}`)}
              {fact('Discount', sub.discountPercent ? `${sub.discountPercent}%` : '—')}
              {sub.status === 'trialing'
                ? fact('Trial', `until ${formatDay(lastDay(sub.trialEndsAt))}; billing starts ${formatDay(sub.trialEndsAt)}`)
                : fact('Current period', `${formatDay(sub.currentPeriodStart)} – ${formatDay(lastDay(sub.currentPeriodEnd))}`)}
              {fact('Balance due', formatMoney(data.balance, sub.pricing.currency))}
              {fact('Billing contact', sub.billingContact?.email || '—')}
            </div>
            {sub.cancelAtPeriodEnd && <div style={noteBox}>Cancels at the end of the period ({formatDay(lastDay(sub.currentPeriodEnd))}){sub.cancelReason ? `: ${sub.cancelReason}` : ''}. No further invoice will be issued.</div>}
            {sub.status === 'cancelled' && <div style={noteBox}>Cancelled {formatDay(sub.cancelledAt)}{sub.cancelReason ? `: ${sub.cancelReason}` : ''}.</div>}
            {sub.pendingChange && (
              <div style={{ ...noteBox, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ flex: 1 }}>
                  Switches to {sub.pendingChange.planKey} ({CYCLE_LABELS[sub.pendingChange.billingCycle]}) at the renewal on {formatDay(sub.currentPeriodEnd)}.
                </span>
                {canManage && <Btn small disabled={clearChange.isPending} onClick={() => clearChange.mutate()}>Don&apos;t switch</Btn>}
              </div>
            )}
            {sub.status === 'past_due' && <div style={errorBox}>An invoice is past its due date.</div>}
            {sub.notes && <div style={{ fontSize: 12, color: 'var(--text3)' }}>Notes: {sub.notes}</div>}
            {data.invoices.length > 0 && (
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>Invoice</th>
                    <th style={thStyle}>Period</th>
                    <th style={thStyle}>Due</th>
                    <th style={{ ...thStyle, textAlign: 'right' }}>Total</th>
                    <th style={{ ...thStyle, textAlign: 'right' }}>Balance</th>
                    <th style={thStyle}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.invoices.map((i) => (
                    <tr key={i._id} onClick={() => setInvoiceId(i._id)} style={{ cursor: 'pointer' }}>
                      <td style={{ ...tdStyle, fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--accent)' }}>{i.invoiceNo}</td>
                      <td style={{ ...tdStyle, color: 'var(--text2)' }}>{i.period?.label}</td>
                      <td style={tdStyle}>{formatDay(i.dueDate)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{formatMoney(i.total)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right' }}>{i.status === 'open' ? formatMoney(i.balance) : '—'}</td>
                      <td style={tdStyle}><InvoiceStatusBadge invoice={i} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>

      {modal === 'start' && <StartModal tenant={tenant} plans={activePlans} onClose={() => setModal(null)} onDone={refresh} />}
      {modal === 'change' && <ChangePlanModal sub={sub} plans={activePlans} onClose={() => setModal(null)} onDone={refresh} />}
      {modal === 'cancel' && <CancelModal sub={sub} onClose={() => setModal(null)} onDone={refresh} />}
      {modal === 'edit' && <EditModal sub={sub} onClose={() => setModal(null)} onDone={refresh} />}
      {invoiceId && <InvoiceModal invoiceId={invoiceId} onClose={() => setInvoiceId(null)} />}
    </Card>
  );
}
