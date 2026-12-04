import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { getMySubscription, getMyInvoicePdf } from '../../api/billingApi';

// The company's LogiForce subscription, read-only, under Settings. Renders
// nothing for a company without a subscription (or while it can't be read),
// so a company that isn't billed sees exactly what it saw before.

const CYCLES = { monthly: 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly' };
const STATUS = {
  trialing: ['Trial', '#7eb3fc', 'rgba(79,142,247,0.12)'],
  active: ['Active', '#4ade80', 'rgba(34,197,94,0.12)'],
  past_due: ['Payment overdue', '#fbbf24', 'rgba(245,158,11,0.12)'],
  cancelled: ['Cancelled', 'var(--text2)', 'var(--surface3)'],
};

const money = (value, currency) => `${currency ? `${currency} ` : ''}${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (value) => (value
  ? new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
  : '—');

// Periods end where the next one starts: show their last day.
const lastDay = (end) => (end ? new Date(new Date(end).getTime() - 86400000) : null);

const pill = (label, color, background) => (
  <span style={{ fontSize: 11, fontWeight: 500, padding: '3px 8px', borderRadius: 6, color, background, whiteSpace: 'nowrap' }}>{label}</span>
);

const invoiceStatus = (i) => {
  if (i.status === 'open' && i.overdue) return pill('Overdue', '#f87171', 'rgba(239,68,68,0.12)');
  if (i.status === 'open') return pill('Due', '#fbbf24', 'rgba(245,158,11,0.12)');
  if (i.status === 'paid') return pill('Paid', '#4ade80', 'rgba(34,197,94,0.12)');
  return pill('Void', 'var(--text2)', 'var(--surface3)');
};

const th = { textAlign: 'left', padding: '8px 10px', fontSize: 11, fontWeight: 500, color: 'var(--text3)', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };
const td = { padding: '8px 10px', fontSize: 13, borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };

export default function SubscriptionPanel() {
  const { data } = useQuery({ queryKey: ['billing', 'subscription'], queryFn: getMySubscription, retry: false });
  const [loadingId, setLoadingId] = useState(null);
  const sub = data?.subscription;
  if (!sub) return null;

  const invoices = data.invoices || [];
  const currency = sub.pricing?.currency;
  const [statusLabel, statusColor, statusBg] = STATUS[sub.status] || [sub.status, 'var(--text2)', 'var(--surface3)'];
  const due = invoices.filter((i) => i.status === 'open').reduce((sum, i) => sum + i.balance, 0);

  const openPdf = async (invoice) => {
    setLoadingId(invoice._id);
    try {
      const blob = await getMyInvoicePdf(invoice._id);
      const url = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${invoice.invoiceNo}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch {
      toast.error('Could not download the invoice');
    } finally {
      setLoadingId(null);
    }
  };

  const fact = (label, value) => (
    <div>
      <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 3 }}>{label}</div>
      <div style={{ fontSize: 13, color: 'var(--text)' }}>{value}</div>
    </div>
  );

  return (
    <div style={{
      background: 'var(--surface)', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border)', padding: 24, marginTop: 16,
    }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18 }}>
        <h2 style={{ fontSize: 15, fontWeight: 500, color: 'var(--text)', margin: 0 }}>Subscription</h2>
        {pill(statusLabel, statusColor, statusBg)}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 16, marginBottom: 16 }}>
        {fact('Plan', `${sub.planName} · ${CYCLES[sub.billingCycle] || sub.billingCycle}`)}
        {fact('Price', `${money(sub.pricing?.basePrice, currency)}${sub.discountPercent ? ` (${sub.discountPercent}% off)` : ''}`)}
        {sub.pricing?.perDriverPrice > 0 && fact('Drivers', `${sub.pricing.includedDrivers} included, then ${money(sub.pricing.perDriverPrice, currency)} per active driver per month`)}
        {fact(sub.status === 'trialing' ? 'Trial until' : 'Current period', sub.status === 'trialing' ? day(lastDay(sub.trialEndsAt)) : `${day(sub.currentPeriodStart)} – ${day(lastDay(sub.currentPeriodEnd))}`)}
        {due > 0 && fact('Balance due', money(due, currency))}
      </div>

      {sub.pendingChange && (
        <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 10 }}>
          Changes to {sub.pendingChange.planName} ({CYCLES[sub.pendingChange.billingCycle]}) on {day(sub.pendingChange.from)}.
        </div>
      )}
      {sub.cancelAtPeriodEnd && (
        <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 10 }}>Your subscription ends after {day(lastDay(sub.currentPeriodEnd))}.</div>
      )}
      {sub.status === 'past_due' && (
        <div style={{ fontSize: 12, color: '#fbbf24', marginBottom: 10 }}>An invoice is past its due date. Please arrange payment to avoid interruption.</div>
      )}

      {invoices.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th style={th}>Invoice</th>
                <th style={th}>Period</th>
                <th style={th}>Due</th>
                <th style={{ ...th, textAlign: 'right' }}>Total</th>
                <th style={th}>Status</th>
                <th style={th} />
              </tr>
            </thead>
            <tbody>
              {invoices.map((i) => (
                <tr key={i._id}>
                  <td style={{ ...td, fontFamily: 'var(--mono)', fontSize: 12 }}>{i.invoiceNo}</td>
                  <td style={{ ...td, color: 'var(--text2)' }}>{i.period?.label}</td>
                  <td style={td}>{day(i.dueDate)}</td>
                  <td style={{ ...td, textAlign: 'right' }}>{money(i.total, i.currency)}</td>
                  <td style={td}>{invoiceStatus(i)}</td>
                  <td style={{ ...td, textAlign: 'right' }}>
                    <button
                      type="button"
                      onClick={() => openPdf(i)}
                      disabled={loadingId === i._id}
                      style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: 12, padding: 0 }}
                    >
                      {loadingId === i._id ? 'Downloading…' : 'PDF'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
