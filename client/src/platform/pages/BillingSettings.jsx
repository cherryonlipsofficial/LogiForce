import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { getBillingSettings, updateBillingSettings } from '../api/platformApi';
import { platformErrorMessage } from '../api/platformAxios';
import { usePlatformPermission } from '../hooks/usePlatformPermission';
import PageHeader from '../../components/ui/PageHeader';
import Btn from '../../components/ui/Btn';
import Card from '../../components/ui/Card';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import Toggle from '../components/Toggle';
import {
  inputStyle, labelStyle, sectionTitle, errorBox, noteBox,
} from '../components/styles';

const SELLER = [['name', 'Legal name (on the tax invoice)'], ['trn', 'TRN'], ['address', 'Address'], ['email', 'Billing email'], ['phone', 'Phone']];
const BANK = [['accountName', 'Account name'], ['bankName', 'Bank'], ['accountNo', 'Account number'], ['iban', 'IBAN'], ['swift', 'SWIFT']];
const NUMBERS = ['vatRate', 'paymentTermsDays', 'graceDays'];

const toForm = (s) => ({
  ...s,
  seller: { ...s.seller },
  bank: { ...s.bank },
  vatRate: String(s.vatRate),
  paymentTermsDays: String(s.paymentTermsDays),
  graceDays: String(s.graceDays),
});

/** Only the fields that changed, numbers as numbers. */
const changesOf = (form, saved) => {
  const body = {};
  for (const group of ['seller', 'bank']) {
    const diff = Object.fromEntries(Object.entries(form[group]).filter(([k, v]) => v !== saved[group][k]));
    if (Object.keys(diff).length) body[group] = diff;
  }
  for (const k of ['invoicePrefix', 'currency', 'notifyEmail', 'invoiceFooter', 'autoSuspend', 'emailInvoices']) {
    if (form[k] !== saved[k]) body[k] = form[k];
  }
  for (const k of NUMBERS) if (Number(form[k]) !== saved[k]) body[k] = Number(form[k]);
  return body;
};

function SettingsForm({ saved, canEdit }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState(() => toForm(saved));
  const [errors, setErrors] = useState(null);
  const body = changesOf(form, saved);
  const dirty = Object.keys(body).length > 0;
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const setIn = (group, key) => (e) => setForm((f) => ({ ...f, [group]: { ...f[group], [key]: e.target.value } }));

  const mutation = useMutation({
    mutationFn: () => updateBillingSettings(body),
    onSuccess: (res) => {
      setErrors(null);
      toast.success(res.changed?.length ? 'Billing settings saved' : 'Nothing to change');
      queryClient.setQueryData(['platform', 'billing', 'settings'], { settings: res.settings });
    },
    onError: (err) => {
      setErrors(err?.response?.data?.errors || null);
      toast.error(platformErrorMessage(err, 'Could not save'));
    },
  });

  const input = (id, label, value, onChange, props = {}) => (
    <div key={id}>
      <label style={labelStyle} htmlFor={id}>{label}</label>
      <input id={id} value={value} onChange={onChange} disabled={!canEdit} style={inputStyle} {...props} />
    </div>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 };
  const sellerMissing = !saved.seller.name || !saved.seller.trn;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {sellerMissing && (
        <div style={errorBox}>No invoice can be issued until the seller&apos;s legal name and TRN are set.</div>
      )}
      <Card>
        <div style={sectionTitle}>Seller (LogiForce)</div>
        <div style={grid}>
          {SELLER.map(([k, label]) => input(`bs-seller-${k}`, label, form.seller[k], setIn('seller', k)))}
        </div>
      </Card>
      <Card>
        <div style={sectionTitle}>Bank details (printed on invoices)</div>
        <div style={grid}>
          {BANK.map(([k, label]) => input(`bs-bank-${k}`, label, form.bank[k], setIn('bank', k)))}
        </div>
      </Card>
      <Card>
        <div style={sectionTitle}>Invoices</div>
        <div style={grid}>
          {input('bs-prefix', 'Number prefix (e.g. LF → LF-2026-00001)', form.invoicePrefix, set('invoicePrefix'))}
          {input('bs-currency', 'Currency', form.currency, set('currency'), { maxLength: 3 })}
          {input('bs-vat', 'VAT %', form.vatRate, set('vatRate'), { type: 'number', min: 0, max: 100, step: '0.01' })}
          {input('bs-terms', 'Payment terms (days)', form.paymentTermsDays, set('paymentTermsDays'), { type: 'number', min: 0, step: 1 })}
        </div>
        <div style={{ marginTop: 12 }}>
          <label style={labelStyle} htmlFor="bs-footer">Footer</label>
          <input id="bs-footer" value={form.invoiceFooter} onChange={set('invoiceFooter')} disabled={!canEdit} style={inputStyle} />
        </div>
      </Card>
      <Card>
        <div style={sectionTitle}>Emails and overdue invoices</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <div style={{ fontSize: 13 }}>Email invoices to companies</div>
              <div style={{ fontSize: 12, color: 'var(--text3)' }}>Each new invoice goes to the company&apos;s billing contact with the PDF attached.</div>
            </div>
            <Toggle on={form.emailInvoices} disabled={!canEdit} label="Email invoices" onChange={(on) => setForm((f) => ({ ...f, emailInvoices: on }))} />
          </div>
          {input('bs-notify', 'Notify this address of sign-ups and automatic suspensions', form.notifyEmail, set('notifyEmail'), { type: 'email', placeholder: 'sales@logiforce.com' })}
          <div style={{ maxWidth: 260 }}>
            {input('bs-grace', 'Grace days after the due date', form.graceDays, set('graceDays'), { type: 'number', min: 0, step: 1 })}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <div style={{ fontSize: 13 }}>
                Suspend companies automatically
                {' '}<span style={{ fontWeight: 600, color: form.autoSuspend ? '#f87171' : 'var(--text3)' }}>{form.autoSuspend ? 'ON' : 'OFF'}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text3)', lineHeight: 1.6 }}>
                When on, a company with an invoice unpaid more than {form.graceDays || 0} days past its due date is suspended:
                {' '}nobody there can sign in. Paying reactivates it, unless staff changed its status meanwhile. Off by default.
              </div>
            </div>
            <Toggle on={form.autoSuspend} disabled={!canEdit} label="Auto-suspend" onChange={(on) => setForm((f) => ({ ...f, autoSuspend: on }))} />
          </div>
          {form.autoSuspend && (
            <div style={errorBox}>
              <strong>Warning: this suspends companies.</strong> With auto-suspend on, the hourly billing job suspends every
              {' '}subscribed company with an invoice still unpaid {form.graceDays || 0} day{Number(form.graceDays) === 1 ? '' : 's'} after its due date.
              {' '}Nobody at that company can use LogiForce until the invoices are paid (billing then reactivates it) or staff reactivate it.
              {!saved.autoSuspend && ' This takes effect at the next billing run after you save.'}
            </div>
          )}
        </div>
      </Card>
      {errors && <div style={errorBox}>{Object.entries(errors).map(([k, v]) => <div key={k}>{k}: {v}</div>)}</div>}
      {canEdit ? (
        <div style={{ display: 'flex', gap: 8 }}>
          <Btn variant="primary" disabled={!dirty || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Saving…' : 'Save billing settings'}
          </Btn>
          {dirty && <Btn onClick={() => { setForm(toForm(saved)); setErrors(null); }}>Discard</Btn>}
        </div>
      ) : (
        <div style={noteBox}>You can view these settings; changing them needs the Billing settings permission.</div>
      )}
    </div>
  );
}

export default function BillingSettings() {
  const canEdit = usePlatformPermission('platform.billing.settings');
  const { data, isLoading, error } = useQuery({ queryKey: ['platform', 'billing', 'settings'], queryFn: getBillingSettings });
  return (
    <div>
      <PageHeader title="Billing settings" subtitle="Seller details, VAT, numbering, emails and overdue handling. Every change is audited." />
      {error && <div style={errorBox}>{platformErrorMessage(error, 'Could not load billing settings')}</div>}
      {isLoading ? <LoadingSpinner /> : data && (
        <SettingsForm key={JSON.stringify(data.settings)} saved={data.settings} canEdit={canEdit} />
      )}
    </div>
  );
}
