import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  getBillingInvoice, recordBillingPayment, reverseBillingPayment, voidBillingInvoice, emailBillingInvoice,
} from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import { usePlatformCan } from '../hooks/usePlatformPermission';
import Modal from '../../components/ui/Modal';
import Btn from '../../components/ui/Btn';
import Badge from '../../components/ui/Badge';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import {
  inputStyle, labelStyle, sectionTitle, tableStyle, thStyle, tdStyle, errorBox, noteBox, formatDateTime,
} from './styles';
import {
  PAYMENT_METHODS, formatMoney, formatDay, openInvoicePdf, downloadInvoicePdf, todayIso,
} from './billingFormat';
import { InvoiceStatusBadge } from './billingBadges';

const methodLabel = (m) => PAYMENT_METHODS.find(([k]) => k === m)?.[1] || m;
const round2 = (n) => Math.round(n * 100) / 100;

function PaymentForm({ invoice, onDone, onCancel }) {
  const balance = round2(invoice.total - invoice.amountPaid);
  const [form, setForm] = useState({
    amount: String(balance), method: 'bank_transfer', receivedAt: todayIso(), reference: '', note: '',
  });
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const mutation = useMutation({
    mutationFn: () => recordBillingPayment(invoice._id, { ...form, amount: Number(form.amount) }),
    onSuccess: (res) => {
      toast.success(res.invoice.status === 'paid' ? `${invoice.invoiceNo} is paid` : 'Payment recorded');
      onDone();
    },
    onError: (err) => toast.error(platformErrorMessage(err, 'Could not record the payment')),
  });
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 };
  return (
    <form onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }} style={{ ...noteBox, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={grid}>
        <div>
          <label style={labelStyle} htmlFor="pay-amount">Amount ({invoice.currency})</label>
          <input id="pay-amount" type="number" min="0.01" step="0.01" max={balance} value={form.amount} onChange={set('amount')} required style={inputStyle} />
        </div>
        <div>
          <label style={labelStyle} htmlFor="pay-method">Method</label>
          <select id="pay-method" value={form.method} onChange={set('method')} style={inputStyle}>
            {PAYMENT_METHODS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </div>
        <div>
          <label style={labelStyle} htmlFor="pay-date">Received on</label>
          <input id="pay-date" type="date" value={form.receivedAt} max={todayIso()} onChange={set('receivedAt')} required style={inputStyle} />
        </div>
        <div>
          <label style={labelStyle} htmlFor="pay-ref">Reference</label>
          <input id="pay-ref" value={form.reference} onChange={set('reference')} style={inputStyle} placeholder="Bank ref, cheque no." />
        </div>
      </div>
      <div>
        <label style={labelStyle} htmlFor="pay-note">Note</label>
        <input id="pay-note" value={form.note} onChange={set('note')} style={inputStyle} />
      </div>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <Btn small onClick={onCancel} disabled={mutation.isPending}>Cancel</Btn>
        <Btn small type="submit" variant="primary" disabled={mutation.isPending || !(Number(form.amount) > 0)}>
          {mutation.isPending ? 'Saving…' : 'Record payment'}
        </Btn>
      </div>
    </form>
  );
}

/** A required reason, then confirm (void an invoice, reverse a payment). */
function ReasonForm({
  id, label, note, confirmLabel, pending, onConfirm, onCancel,
}) {
  const [reason, setReason] = useState('');
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); if (reason.trim()) onConfirm(reason.trim()); }}
      style={{ ...errorBox, color: 'var(--text2)', display: 'flex', flexDirection: 'column', gap: 10 }}
    >
      {note && <div>{note}</div>}
      <div>
        <label style={labelStyle} htmlFor={id}>{label}</label>
        <input id={id} value={reason} onChange={(e) => setReason(e.target.value)} required maxLength={500} style={inputStyle} />
      </div>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <Btn small onClick={onCancel} disabled={pending}>Cancel</Btn>
        <Btn small type="submit" variant="danger" disabled={pending || !reason.trim()}>{pending ? '…' : confirmLabel}</Btn>
      </div>
    </form>
  );
}

/** One invoice: lines, totals, payments; record / reverse payments, void, resend, PDF. */
export default function InvoiceModal({ invoiceId, onClose }) {
  const can = usePlatformCan();
  const queryClient = useQueryClient();
  const [paying, setPaying] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [reversing, setReversing] = useState(null); // payment
  const { data, isLoading, error } = useQuery({
    queryKey: ['platform', 'billing', 'invoice', invoiceId],
    queryFn: () => getBillingInvoice(invoiceId),
  });
  const invoice = data?.invoice;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['platform', 'billing'] });
    queryClient.invalidateQueries({ queryKey: ['platform', 'audit'] });
  };

  const reverse = useMutation({
    mutationFn: ({ paymentId, reason }) => reverseBillingPayment(invoiceId, paymentId, reason),
    onSuccess: () => { toast.success('Payment reversed'); setReversing(null); refresh(); },
    onError: (err) => toast.error(platformErrorMessage(err)),
  });
  const voidIt = useMutation({
    mutationFn: (reason) => voidBillingInvoice(invoiceId, reason),
    onSuccess: () => { toast.success(`${invoice.invoiceNo} is void`); setVoiding(false); refresh(); },
    onError: (err) => toast.error(platformErrorMessage(err)),
  });
  const resend = useMutation({
    mutationFn: () => emailBillingInvoice(invoiceId),
    onSuccess: (res) => {
      if (res.emailed) toast.success(`Sent to ${res.invoice.billTo?.email}`);
      else toast.error(`Not sent: ${res.error}`);
      refresh();
    },
    onError: (err) => toast.error(platformErrorMessage(err)),
  });
  const [pdfLoading, setPdfLoading] = useState(null); // 'view' | 'download'
  const pdf = async (mode) => {
    setPdfLoading(mode);
    try {
      if (mode === 'download') await downloadInvoicePdf(invoice);
      else await openInvoicePdf(invoice);
    } catch (err) {
      toast.error(platformErrorMessage(err, 'Could not load the PDF'));
    } finally {
      setPdfLoading(null);
    }
  };

  return (
    <Modal title={invoice ? `Invoice ${invoice.invoiceNo}` : 'Invoice'} onClose={onClose} width={760}>
      {isLoading ? <LoadingSpinner /> : error ? <div style={errorBox}>{platformErrorMessage(error, 'Could not load the invoice')}</div> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <InvoiceStatusBadge invoice={invoice} />
            <span style={{ fontSize: 13, color: 'var(--text2)' }}>
              {invoice.billTo?.companyName || invoice.tenantKey} · <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{invoice.tenantKey}</span>
            </span>
            <div style={{ flex: 1 }} />
            <Btn small disabled={Boolean(pdfLoading)} onClick={() => pdf('view')}>{pdfLoading === 'view' ? '…' : 'View PDF'}</Btn>
            <Btn small disabled={Boolean(pdfLoading)} onClick={() => pdf('download')}>{pdfLoading === 'download' ? '…' : 'Download PDF'}</Btn>
            {can('platform.billing.manage_subscriptions') && invoice.status !== 'void' && (
              <Btn small disabled={resend.isPending} onClick={() => resend.mutate()}>{resend.isPending ? 'Sending…' : 'Email'}</Btn>
            )}
            {can('platform.billing.manage_subscriptions') && invoice.status === 'open' && invoice.amountPaid === 0 && !voiding && (
              <Btn small variant="danger" onClick={() => setVoiding(true)}>Void</Btn>
            )}
          </div>
          {voiding && (
            <ReasonForm
              id="void-reason"
              label="Reason for voiding"
              note={`Void ${invoice.invoiceNo}? It stays on record with its number, which is never reused. The billing job won't bill this period again; issue it again from the company's page if needed.`}
              confirmLabel="Void invoice"
              pending={voidIt.isPending}
              onConfirm={(reason) => voidIt.mutate(reason)}
              onCancel={() => setVoiding(false)}
            />
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, fontSize: 13 }}>
            <div><div style={labelStyle}>Issued</div>{formatDay(invoice.issueDate)}</div>
            <div><div style={labelStyle}>Due</div>{formatDay(invoice.dueDate)}</div>
            <div><div style={labelStyle}>Period</div>{invoice.period?.label || '—'}</div>
            <div><div style={labelStyle}>Plan</div>{invoice.plan?.name} ({invoice.plan?.billingCycle})</div>
          </div>

          {invoice.status === 'void' && (
            <div style={noteBox}>Voided {formatDateTime(invoice.voidedAt)} by {invoice.voidedBy?.email}: {invoice.voidReason}</div>
          )}
          {invoice.emailError && <div style={errorBox}>The last email failed: {invoice.emailError}</div>}
          {invoice.emailedAt && !invoice.emailError && (
            <div style={{ fontSize: 12, color: 'var(--text3)' }}>Emailed to {invoice.billTo?.email} on {formatDateTime(invoice.emailedAt)}</div>
          )}

          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Description</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Qty</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Unit price</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {invoice.lines.map((l, i) => (
                <tr key={i}>
                  <td style={tdStyle}>{l.description}</td>
                  <td style={{ ...tdStyle, textAlign: 'right' }}>{l.quantity}</td>
                  <td style={{ ...tdStyle, textAlign: 'right' }}>{formatMoney(l.unitPrice)}</td>
                  <td style={{ ...tdStyle, textAlign: 'right' }}>{formatMoney(l.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ alignSelf: 'flex-end', minWidth: 260, fontSize: 13, display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 16px' }}>
            <span style={{ color: 'var(--text2)' }}>Subtotal</span><span style={{ textAlign: 'right' }}>{formatMoney(invoice.subtotal)}</span>
            {invoice.discountAmount > 0 && (<><span style={{ color: 'var(--text2)' }}>Discount ({invoice.discountPercent}%)</span><span style={{ textAlign: 'right' }}>-{formatMoney(invoice.discountAmount)}</span></>)}
            <span style={{ color: 'var(--text2)' }}>VAT {invoice.vatRate}%</span><span style={{ textAlign: 'right' }}>{formatMoney(invoice.vatAmount)}</span>
            <span style={{ fontWeight: 600 }}>Total</span><span style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(invoice.total, invoice.currency)}</span>
            <span style={{ color: 'var(--text2)' }}>Paid</span><span style={{ textAlign: 'right' }}>{formatMoney(invoice.amountPaid)}</span>
            {invoice.status === 'open' && (<><span style={{ fontWeight: 600 }}>Balance due</span><span style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(invoice.total - invoice.amountPaid, invoice.currency)}</span></>)}
          </div>

          <div>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <div style={{ ...sectionTitle, marginBottom: 0 }}>Payments</div>
              <div style={{ flex: 1 }} />
              {can('platform.billing.record_payments') && invoice.status === 'open' && !paying && (
                <Btn small variant="primary" onClick={() => setPaying(true)}>Record payment</Btn>
              )}
            </div>
            {paying && <PaymentForm invoice={invoice} onCancel={() => setPaying(false)} onDone={() => { setPaying(false); refresh(); }} />}
            {invoice.payments.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text3)' }}>No payments recorded.</div>
            ) : (
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>Received</th>
                    <th style={{ ...thStyle, textAlign: 'right' }}>Amount</th>
                    <th style={thStyle}>Method</th>
                    <th style={thStyle}>Reference</th>
                    <th style={thStyle}>Recorded by</th>
                    <th style={thStyle} />
                  </tr>
                </thead>
                <tbody>
                  {invoice.payments.map((p) => (
                    <tr key={p._id} style={{ opacity: p.reversedAt ? 0.55 : 1 }}>
                      <td style={tdStyle}>{formatDay(p.receivedAt)}</td>
                      <td style={{ ...tdStyle, textAlign: 'right', textDecoration: p.reversedAt ? 'line-through' : 'none' }}>{formatMoney(p.amount)}</td>
                      <td style={tdStyle}>{methodLabel(p.method)}</td>
                      <td style={tdStyle}>{p.reference || '—'}{p.note ? <div style={{ fontSize: 11, color: 'var(--text3)' }}>{p.note}</div> : null}</td>
                      <td style={{ ...tdStyle, color: 'var(--text2)' }}>{p.recordedBy?.email}</td>
                      <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {p.reversedAt ? (
                          <Badge>Reversed: {p.reverseReason}</Badge>
                        ) : can('platform.billing.record_payments') && invoice.status !== 'void' && (
                          <Btn small disabled={reverse.isPending} onClick={() => setReversing(p)}>Reverse</Btn>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {reversing && (
              <div style={{ marginTop: 10 }}>
                <ReasonForm
                  id="reverse-reason"
                  label="Reason for reversing"
                  note={`Reverse the payment of ${formatMoney(reversing.amount, invoice.currency)} received ${formatDay(reversing.receivedAt)}? It stays on record, marked reversed.`}
                  confirmLabel="Reverse payment"
                  pending={reverse.isPending}
                  onConfirm={(reason) => reverse.mutate({ paymentId: reversing._id, reason })}
                  onCancel={() => setReversing(null)}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
