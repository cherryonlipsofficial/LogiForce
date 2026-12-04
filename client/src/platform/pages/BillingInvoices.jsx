import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { listBillingInvoices } from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Btn from '../../components/ui/Btn';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import EmptyState from '../../components/ui/EmptyState';
import InvoiceModal from '../components/InvoiceModal';
import { inputStyle, tableStyle, thStyle, tdStyle, errorBox } from '../components/styles';
import { formatMoney, formatDay } from '../components/billingFormat';
import { InvoiceStatusBadge } from '../components/billingBadges';

const FILTERS = [['', 'All'], ['open', 'Open'], ['overdue', 'Overdue'], ['paid', 'Paid'], ['void', 'Void']];

export default function BillingInvoices() {
  const [params, setParams] = useSearchParams();
  const filter = params.get('filter') || '';
  const tenantKey = params.get('tenantKey') || '';
  const page = Number(params.get('page') || 1);
  const [openId, setOpenId] = useState(null);
  const update = (changes) => {
    const next = new URLSearchParams(params);
    Object.entries(changes).forEach(([k, v]) => (v ? next.set(k, v) : next.delete(k)));
    if (!('page' in changes)) next.delete('page');
    setParams(next, { replace: true });
  };

  const query = {
    tenantKey: tenantKey.trim() || undefined,
    status: filter && filter !== 'overdue' ? filter : undefined,
    overdue: filter === 'overdue' ? 'true' : undefined,
    page,
  };
  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'billing', 'invoices', query],
    queryFn: () => listBillingInvoices(query),
    placeholderData: (prev) => prev,
  });
  const invoices = data?.invoices || [];
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div>
      <PageHeader title="Invoices" subtitle="Every subscription invoice. Open one to record a payment, void it or send it again." />
      <div style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        <input
          placeholder="Company key"
          value={tenantKey}
          onChange={(e) => update({ tenantKey: e.target.value.toLowerCase() })}
          style={{ ...inputStyle, maxWidth: 200 }}
        />
        <select value={filter} onChange={(e) => update({ filter: e.target.value })} style={{ ...inputStyle, width: 160 }}>
          {FILTERS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </div>
      {error && <div style={{ ...errorBox, marginBottom: 14 }}>{platformErrorMessage(error, 'Could not load invoices')}</div>}
      <Card style={{ padding: 0, overflowX: 'auto' }}>
        {isLoading ? <LoadingSpinner /> : invoices.length === 0 ? (
          <EmptyState icon="" title="No invoices" message={filter || tenantKey ? 'Nothing matches these filters.' : 'Invoices appear here once a subscription is billed.'} />
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Invoice</th>
                <th style={thStyle}>Company</th>
                <th style={thStyle}>Period</th>
                <th style={thStyle}>Issued</th>
                <th style={thStyle}>Due</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Total</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Balance</th>
                <th style={thStyle}>Status</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((i) => (
                <tr key={i._id} onClick={() => setOpenId(i._id)} style={{ cursor: 'pointer' }}>
                  <td style={{ ...tdStyle, fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--accent)' }}>{i.invoiceNo}</td>
                  <td style={tdStyle}>
                    <Link to={`/platform/companies/${i.tenantKey}`} onClick={(e) => e.stopPropagation()} style={{ color: 'var(--text)' }}>
                      {i.billTo?.companyName || i.tenantKey}
                    </Link>
                  </td>
                  <td style={{ ...tdStyle, color: 'var(--text2)', whiteSpace: 'nowrap' }}>{i.period?.label}</td>
                  <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>{formatDay(i.issueDate)}</td>
                  <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>{formatDay(i.dueDate)}</td>
                  <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>{formatMoney(i.total, i.currency)}</td>
                  <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>{i.status === 'open' ? formatMoney(i.total - i.amountPaid) : '—'}</td>
                  <td style={tdStyle}><InvoiceStatusBadge invoice={i} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {pages > 1 && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end', marginTop: 12, fontSize: 12, color: 'var(--text2)' }}>
          <Btn small disabled={page <= 1} onClick={() => update({ page: String(page - 1) })}>Previous</Btn>
          Page {page} of {pages}
          <Btn small disabled={page >= pages} onClick={() => update({ page: String(page + 1) })}>Next</Btn>
        </div>
      )}
      {openId && <InvoiceModal invoiceId={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}
