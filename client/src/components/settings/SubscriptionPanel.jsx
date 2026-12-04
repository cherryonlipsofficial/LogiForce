import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { getSubscription, getSubscriptionInvoicePdf } from '../../api/subscriptionApi';
import { downloadBlob } from '../../utils/downloadBlob';

// "Subscription & billing" under Settings: the company's LogiForce plan, its
// invoices and where to pay them. Read-only.

const CYCLES = { monthly: 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly' };
const PER = { monthly: 'month', quarterly: 'quarter', yearly: 'year' };
const STATUS = {
  trialing: ['Trial', '#7eb3fc', 'rgba(79,142,247,0.12)'],
  active: ['Active', '#4ade80', 'rgba(34,197,94,0.12)'],
  past_due: ['Payment overdue', '#fbbf24', 'rgba(245,158,11,0.12)'],
  cancelled: ['Cancelled', 'var(--text2)', 'var(--surface3)'],
};
const BANK_FIELDS = [
  ['accountName', 'Account name'],
  ['bankName', 'Bank'],
  ['accountNo', 'Account number'],
  ['iban', 'IBAN'],
  ['swift', 'SWIFT / BIC'],
];

const money = (value, currency) => `${currency ? `${currency} ` : ''}${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Billing dates are UTC midnights: format them in UTC so they never shift by a day.
const day = (value) => (value
  ? new Date(value).toLocaleDateString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC',
  })
  : '—');

// Periods and trials end where the next one starts: show their last day.
const lastDay = (end) => (end ? new Date(new Date(end).getTime() - 86400000) : null);

const card = {
  background: 'var(--surface)', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border)', padding: 24, marginBottom: 16,
};
const heading = {
  fontSize: 15, fontWeight: 500, color: 'var(--text)', margin: 0,
};
const th = {
  textAlign: 'left', padding: '8px 10px', fontSize: 11, fontWeight: 500, color: 'var(--text3)', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap',
};
const td = {
  padding: '8px 10px', fontSize: 13, color: 'var(--text)', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap',
};

const pill = (label, color, background) => (
  <span style={{
    fontSize: 11, fontWeight: 500, padding: '3px 8px', borderRadius: 6, color, background, whiteSpace: 'nowrap',
  }}
  >
    {label}
  </span>
);

const invoiceStatus = (i) => {
  if (i.status === 'open' && i.overdue) return pill('Overdue', '#f87171', 'rgba(239,68,68,0.12)');
  if (i.status === 'open') return pill('Due', '#fbbf24', 'rgba(245,158,11,0.12)');
  return pill('Paid', '#4ade80', 'rgba(34,197,94,0.12)');
};

const Fact = ({ label, children }) => (
  <div>
    <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 3 }}>{label}</div>
    <div style={{ fontSize: 13, color: 'var(--text)', wordBreak: 'break-word' }}>{children}</div>
  </div>
);

const NOTICE_TONES = {
  info: ['#7eb3fc', 'rgba(79,142,247,0.10)', 'rgba(79,142,247,0.30)'],
  warn: ['#fbbf24', 'rgba(245,158,11,0.10)', 'rgba(245,158,11,0.30)'],
  danger: ['#f87171', 'rgba(239,68,68,0.10)', 'rgba(239,68,68,0.30)'],
  muted: ['var(--text2)', 'var(--surface2)', 'var(--border)'],
};

const Notice = ({ tone = 'info', children }) => {
  const [color, background, border] = NOTICE_TONES[tone];
  return (
    <div style={{
      fontSize: 13, color, background, border: `1px solid ${border}`, borderRadius: 8, padding: '10px 12px', marginBottom: 10,
    }}
    >
      {children}
    </div>
  );
};

export default function SubscriptionPanel() {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['subscription'],
    queryFn: getSubscription,
    retry: false,
  });
  const [downloadingId, setDownloadingId] = useState(null);

  if (isLoading) {
    return <div style={{ ...card, fontSize: 13, color: 'var(--text3)' }}>Loading subscription…</div>;
  }
  if (isError) {
    return (
      <div style={{ ...card, fontSize: 13, color: 'var(--text2)' }}>
        Could not load your subscription.
        {' '}
        <button
          type="button"
          onClick={() => refetch()}
          style={{
            background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontSize: 13,
          }}
        >
          Try again
        </button>
      </div>
    );
  }

  const sub = data?.subscription;
  if (!sub) {
    return (
      <div style={card}>
        <h2 style={{ ...heading, marginBottom: 8 }}>No subscription yet</h2>
        <div style={{ fontSize: 13, color: 'var(--text2)' }}>
          Your company is not on a LogiForce subscription plan. Your plan, invoices and payment details will appear here once one is set up.
        </div>
      </div>
    );
  }

  const invoices = data.invoices || [];
  const bank = data.bank || {};
  const bankRows = BANK_FIELDS.filter(([key]) => bank[key]);
  const currency = sub.pricing?.currency;
  const [statusLabel, statusColor, statusBg] = STATUS[sub.status] || [sub.status, 'var(--text2)', 'var(--surface3)'];
  const open = invoices.filter((i) => i.status === 'open');
  const overdue = open.filter((i) => i.overdue);
  const balanceDue = open.reduce((sum, i) => sum + (i.balance || 0), 0);
  const overdueDue = overdue.reduce((sum, i) => sum + (i.balance || 0), 0);
  const trialing = sub.status === 'trialing';

  const downloadPdf = async (invoice) => {
    setDownloadingId(invoice._id);
    try {
      const blob = await getSubscriptionInvoicePdf(invoice._id);
      downloadBlob(new Blob([blob], { type: 'application/pdf' }), `${invoice.invoiceNo}.pdf`);
    } catch {
      toast.error('Could not download the invoice');
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div>
      {/* Plan */}
      <div style={card}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, flexWrap: 'wrap',
        }}
        >
          <h2 style={heading}>{sub.planName}</h2>
          {pill(statusLabel, statusColor, statusBg)}
        </div>

        {trialing && (
          <Notice tone="info">
            Your free trial runs until
            {' '}
            {day(lastDay(sub.trialEndsAt))}
            . Your first invoice is issued on
            {' '}
            {day(sub.trialEndsAt)}
            .
          </Notice>
        )}
        {(sub.status === 'past_due' || overdue.length > 0) && (
          <Notice tone="danger">
            {overdue.length > 0
              ? `${overdue.length === 1 ? 'An invoice is' : `${overdue.length} invoices are`} past due (${money(overdueDue, currency)}). `
              : 'An invoice is past due. '}
            Please pay by bank transfer to the account below, quoting the invoice number, to avoid interruption.
          </Notice>
        )}
        {sub.cancelAtPeriodEnd && sub.status !== 'cancelled' && (
          <Notice tone="warn">
            Your subscription ends after
            {' '}
            {day(lastDay(trialing ? sub.trialEndsAt : sub.currentPeriodEnd))}
            {' '}
            and will not renew.
          </Notice>
        )}
        {sub.status === 'cancelled' && (
          <Notice tone="muted">
            This subscription was cancelled
            {sub.cancelledAt ? ` on ${day(sub.cancelledAt)}` : ''}
            .
          </Notice>
        )}
        {sub.pendingChange && (
          <Notice tone="info">
            Changes to
            {' '}
            {sub.pendingChange.planName}
            {' '}
            (
            {CYCLES[sub.pendingChange.billingCycle] || sub.pendingChange.billingCycle}
            ) on
            {' '}
            {day(sub.pendingChange.from)}
            .
          </Notice>
        )}

        <div style={{
          display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 16, marginTop: 6,
        }}
        >
          <Fact label="Billing cycle">{CYCLES[sub.billingCycle] || sub.billingCycle}</Fact>
          <Fact label="Price">
            {money(sub.pricing?.basePrice, currency)}
            {PER[sub.billingCycle] ? ` / ${PER[sub.billingCycle]}` : ''}
            {sub.discountPercent ? ` (${sub.discountPercent}% off)` : ''}
          </Fact>
          {sub.pricing?.perDriverPrice > 0 && (
            <Fact label="Drivers">
              {`${sub.pricing.includedDrivers} included, then ${money(sub.pricing.perDriverPrice, currency)} per active driver per month`}
            </Fact>
          )}
          {trialing ? (
            <Fact label="Trial until">{day(lastDay(sub.trialEndsAt))}</Fact>
          ) : (
            <Fact label="Current period">
              {sub.currentPeriodStart ? `${day(sub.currentPeriodStart)} – ${day(lastDay(sub.currentPeriodEnd))}` : '—'}
            </Fact>
          )}
          <Fact label="Next invoice">{sub.nextInvoiceDate ? day(sub.nextInvoiceDate) : 'None scheduled'}</Fact>
          <Fact label="Balance due">
            <span style={{ color: overdue.length ? '#f87171' : 'var(--text)', fontWeight: balanceDue > 0 ? 500 : 400 }}>
              {money(balanceDue, currency)}
            </span>
          </Fact>
        </div>
      </div>

      {/* Invoices */}
      <div style={card}>
        <h2 style={{ ...heading, marginBottom: 14 }}>Invoices</h2>
        {invoices.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--text3)' }}>
            {trialing ? 'No invoices yet. Your first invoice is issued when the trial ends.' : 'No invoices yet.'}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={th}>Invoice</th>
                  <th style={th}>Issued</th>
                  <th style={th}>Period</th>
                  <th style={th}>Due</th>
                  <th style={{ ...th, textAlign: 'right' }}>Total</th>
                  <th style={{ ...th, textAlign: 'right' }}>Balance</th>
                  <th style={th}>Status</th>
                  <th style={th} aria-label="Download" />
                </tr>
              </thead>
              <tbody>
                {invoices.map((i) => (
                  <tr key={i._id}>
                    <td style={{ ...td, fontFamily: 'var(--mono)', fontSize: 12 }}>{i.invoiceNo}</td>
                    <td style={td}>{day(i.issueDate)}</td>
                    <td style={{ ...td, color: 'var(--text2)' }}>{i.period?.label || '—'}</td>
                    <td style={td}>{day(i.dueDate)}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{money(i.total, i.currency)}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{money(i.balance, i.currency)}</td>
                    <td style={td}>{invoiceStatus(i)}</td>
                    <td style={{ ...td, textAlign: 'right' }}>
                      <button
                        type="button"
                        onClick={() => downloadPdf(i)}
                        disabled={downloadingId === i._id}
                        style={{
                          background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: 12, padding: 0,
                        }}
                      >
                        {downloadingId === i._id ? 'Downloading…' : 'PDF'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* How to pay */}
      {bankRows.length > 0 && (
        <div style={card}>
          <h2 style={{ ...heading, marginBottom: 6 }}>How to pay</h2>
          <div style={{ fontSize: 13, color: 'var(--text2)', marginBottom: 14 }}>
            Pay by bank transfer and quote the invoice number as the payment reference.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
            {bankRows.map(([key, label]) => (
              <Fact key={key} label={label}>
                <span style={key === 'iban' || key === 'accountNo' || key === 'swift' ? { fontFamily: 'var(--mono)', fontSize: 12 } : undefined}>
                  {bank[key]}
                </span>
              </Fact>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
