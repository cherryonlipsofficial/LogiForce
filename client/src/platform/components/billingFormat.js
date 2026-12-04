// Formatting and helpers shared by the billing pages of the platform console.
import { getBillingInvoicePdf } from '../api/platformApi';
import { downloadBlob } from '../../utils/downloadBlob';

export const CYCLES = ['monthly', 'quarterly', 'yearly'];
export const CYCLE_LABELS = { monthly: 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly' };
export const PAYMENT_METHODS = [
  ['bank_transfer', 'Bank transfer'], ['cheque', 'Cheque'], ['cash', 'Cash'], ['card', 'Card'], ['other', 'Other'],
];

/** 1234.5 → "1,234.50"; with a currency, "AED 1,234.50". */
export const formatMoney = (value, currency) => {
  const n = Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${n}` : n;
};

/** UTC day as the server bills it: "04 Dec 2026". */
export const formatDay = (value) => (value
  ? new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
  : '—');

/** The last day of a period whose end is exclusive (a period ends where the next starts). */
export const lastDay = (end) => (end ? new Date(new Date(end).getTime() - 86400000) : null);

/**
 * Today's date where the user is, as YYYY-MM-DD (a date input's value). Not
 * toISOString(): that is the UTC date, a day off for part of every day (in
 * Dubai, before 04:00 it would still be yesterday). The server reads the
 * string as that calendar day.
 */
export const todayIso = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Open an invoice's PDF in a new tab (falls back to a download when pop-ups are blocked). */
export const openInvoicePdf = async (invoice) => {
  const blob = await getBillingInvoicePdf(invoice._id);
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
  const win = window.open(url, '_blank');
  if (!win) {
    const a = document.createElement('a');
    a.href = url;
    a.download = `${invoice.invoiceNo}.pdf`;
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};

/** Download an invoice's PDF as <invoiceNo>.pdf. */
export const downloadInvoicePdf = async (invoice) => {
  const blob = await getBillingInvoicePdf(invoice._id);
  downloadBlob(new Blob([blob], { type: 'application/pdf' }), `${invoice.invoiceNo}.pdf`);
};

/** Amounts per currency ({ AED: { amount, count } }) → "AED 1,200.00 · USD 50.00", or "—". */
export const formatByCurrency = (map) => {
  const rows = Object.entries(map || {}).filter(([, v]) => v && v.amount);
  return rows.length ? rows.map(([cur, v]) => formatMoney(v.amount, cur)).join(' · ') : formatMoney(0);
};

/** "monthly" → "AED 500.00 / month" from a plan's prices. */
export const priceLabel = (plan, cycle) => {
  const price = plan?.prices?.[cycle];
  if (price === null || price === undefined) return '—';
  const per = { monthly: 'month', quarterly: 'quarter', yearly: 'year' }[cycle];
  return `${formatMoney(price, plan.currency)} / ${per}`;
};
