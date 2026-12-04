import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { listSubscriptions } from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import EmptyState from '../../components/ui/EmptyState';
import { inputStyle, tableStyle, thStyle, tdStyle, errorBox } from '../components/styles';
import { CYCLE_LABELS, formatMoney, formatDay, lastDay } from '../components/billingFormat';
import { SubscriptionStatusBadge } from '../components/billingBadges';

const STATUSES = [['', 'All statuses'], ['trialing', 'Trial'], ['active', 'Active'], ['past_due', 'Past due'], ['cancelled', 'Cancelled']];

export default function BillingSubscriptions() {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'billing', 'subscriptions', { status, search }],
    queryFn: () => listSubscriptions({ status: status || undefined, search: search.trim() || undefined }),
    placeholderData: (prev) => prev,
  });
  const subs = data?.subscriptions || [];

  return (
    <div>
      <PageHeader title="Subscriptions" subtitle="Companies being billed. Start, change or cancel one from the company's page." />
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
