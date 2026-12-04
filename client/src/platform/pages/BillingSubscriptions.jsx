import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { listSubscriptions, getBillingSummary, runBillingJob } from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import { usePlatformPermission } from '../hooks/usePlatformPermission';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Btn from '../../components/ui/Btn';
import Badge from '../../components/ui/Badge';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import EmptyState from '../../components/ui/EmptyState';
import { inputStyle, tableStyle, thStyle, tdStyle, errorBox } from '../components/styles';
import {
  CYCLE_LABELS, formatMoney, formatDay, lastDay, formatByCurrency,
} from '../components/billingFormat';
import { SubscriptionStatusBadge } from '../components/billingBadges';

const STATUSES = [['', 'All statuses'], ['trialing', 'Trial'], ['active', 'Active'], ['past_due', 'Past due'], ['cancelled', 'Cancelled']];

function Tile({
  label, value, sub, color, active, onClick,
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      style={{
        textAlign: 'left',
        background: 'var(--surface2)',
        border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
        borderRadius: 'var(--radius-lg)',
        padding: '14px 16px',
        cursor: onClick ? 'pointer' : 'default',
        color: 'var(--text)',
      }}
    >
      <div style={{ fontSize: 11, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 600, letterSpacing: '-0.4px', color: color || 'var(--text)' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>{sub}</div>}
    </button>
  );
}

/** Counts by status, MRR, outstanding and overdue balances (GET /billing/summary). */
function SummaryTiles({ status, onStatus }) {
  const { data, error } = useQuery({ queryKey: ['platform', 'billing', 'summary'], queryFn: getBillingSummary });
  if (error) return <div style={{ ...errorBox, marginBottom: 14 }}>{platformErrorMessage(error, 'Could not load the summary')}</div>;
  const s = data?.summary;
  const count = (k) => (s ? s.subscriptions?.[k] || 0 : '…');
  const money = (map) => (s ? formatByCurrency(map) : '…');
  const invoices = (map) => {
    const n = Object.values(map || {}).reduce((t, v) => t + (v?.count || 0), 0);
    return s ? `${n} invoice${n === 1 ? '' : 's'}` : '';
  };
  const pick = (k) => () => onStatus(status === k ? '' : k);
  const overdue = s && Object.values(s.overdue || {}).some((v) => v?.amount > 0);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 16 }}>
      <Tile label="Active" value={count('active')} active={status === 'active'} onClick={pick('active')} />
      <Tile label="Trialing" value={count('trialing')} active={status === 'trialing'} onClick={pick('trialing')} />
      <Tile label="Past due" value={count('past_due')} color={s?.subscriptions?.past_due ? '#fbbf24' : undefined} active={status === 'past_due'} onClick={pick('past_due')} />
      <Tile label="MRR" value={money(s?.monthlyRecurring)} sub="Active + past due, after discount, before VAT" />
      <Tile label="Outstanding" value={money(s?.outstanding)} sub={invoices(s?.outstanding)} />
      <Tile label="Overdue" value={money(s?.overdue)} sub={invoices(s?.overdue)} color={overdue ? '#f87171' : undefined} />
    </div>
  );
}

export default function BillingSubscriptions() {
  const canRun = usePlatformPermission('platform.billing.manage_subscriptions');
  const queryClient = useQueryClient();
  const run = useMutation({
    mutationFn: runBillingJob,
    onSuccess: ({ summary: r }) => {
      if (r?.disabled) toast.error('The billing job is turned off on this server (BILLING_JOB_DISABLED).');
      else {
        const n = (list) => (Array.isArray(list) ? list.length : 0);
        const msg = `Billing run done: ${n(r?.invoiced)} invoiced, ${n(r?.renewed)} renewed, ${n(r?.failed)} failed`;
        if (n(r?.failed)) toast.error(msg); else toast.success(msg);
      }
      queryClient.invalidateQueries({ queryKey: ['platform', 'billing'] });
    },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not run billing')),
  });

  // ?status= (e.g. from a Dashboard tile) picks the status filter.
  const [params, setParams] = useSearchParams();
  const status = STATUSES.some(([k]) => k === params.get('status')) ? params.get('status') : '';
  const setStatus = (value) => {
    const next = new URLSearchParams(params);
    if (value) next.set('status', value); else next.delete('status');
    setParams(next, { replace: true });
  };
  const [search, setSearch] = useState('');
  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'billing', 'subscriptions', { status, search }],
    queryFn: () => listSubscriptions({ status: status || undefined, search: search.trim() || undefined }),
    placeholderData: (prev) => prev,
  });
  const subs = data?.subscriptions || [];

  return (
    <div>
      <PageHeader
        title="Subscriptions"
        subtitle="Companies being billed. Start, change or cancel one from the company's page."
        action={canRun && (
          <Btn disabled={run.isPending} onClick={() => run.mutate()}>{run.isPending ? 'Running…' : 'Run billing now'}</Btn>
        )}
      />
      <SummaryTiles status={status} onStatus={setStatus} />
      <div style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        <input placeholder="Search company, plan or contact" value={search} onChange={(e) => setSearch(e.target.value)} style={{ ...inputStyle, maxWidth: 280 }} />
        <select value={status} onChange={(e) => setStatus(e.target.value)} style={{ ...inputStyle, width: 170 }}>
          {STATUSES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </div>
      {error && <div style={{ ...errorBox, marginBottom: 14 }}>{platformErrorMessage(error, 'Could not load subscriptions')}</div>}
      <Card style={{ padding: 0, overflowX: 'auto' }}>
        {isLoading ? <LoadingSpinner /> : subs.length === 0 ? (
          <EmptyState icon="" title="No subscriptions" message={status || search ? 'Nothing matches these filters.' : 'Start one from a company\'s page, or approve a website sign-up.'} />
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Company</th>
                <th style={thStyle}>Plan</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Base price</th>
                <th style={thStyle}>Period</th>
                <th style={thStyle}>Status</th>
              </tr>
            </thead>
            <tbody>
              {subs.map((s) => (
                <tr key={s._id}>
                  <td style={tdStyle}>
                    <Link to={`/platform/companies/${s.tenantKey}`} style={{ color: 'var(--accent)' }}>{s.tenant?.name || s.tenantKey}</Link>
                    <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{s.tenantKey}</div>
                  </td>
                  <td style={tdStyle}>
                    {s.planName} · {CYCLE_LABELS[s.billingCycle]}
                    {s.discountPercent > 0 && <span style={{ color: 'var(--text3)' }}> · {s.discountPercent}% off</span>}
                    {s.pendingChange && <div style={{ fontSize: 11, color: 'var(--text3)' }}>→ {s.pendingChange.planKey} ({s.pendingChange.billingCycle}) at renewal</div>}
                  </td>
                  <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>{formatMoney(s.pricing?.basePrice, s.pricing?.currency)}</td>
                  <td style={{ ...tdStyle, whiteSpace: 'nowrap', color: 'var(--text2)' }}>
                    {s.status === 'cancelled' ? `Cancelled ${formatDay(s.cancelledAt)}` : `${formatDay(s.currentPeriodStart)} – ${formatDay(lastDay(s.currentPeriodEnd))}`}
                  </td>
                  <td style={tdStyle}>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      <SubscriptionStatusBadge status={s.status} />
                      {s.cancelAtPeriodEnd && <Badge>Cancels at period end</Badge>}
                      {s.suspendedForNonPayment && <Badge variant="danger">Suspended</Badge>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
