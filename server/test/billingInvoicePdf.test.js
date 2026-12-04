/**
 * Invoice PDF and invoice email. No MongoDB (test/helpers/billingFixture.js).
 */
const fx = require('./helpers/billingFixture');
const { test, describe, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');

const { renderInvoicePdf } = require('../src/platform/billing/billingInvoicePdf');
const { emailInvoice } = require('../src/platform/billing/billingInvoices.service');
const subs = require('../src/platform/billing/billingSubscriptions.service');

const {
  platform, mail, STAFF, at, addTenant, setSettings, addPlan, invoicesOf,
} = fx;

const NOW = at('2026-12-04T09:30:00Z');
const start = (overrides = {}) => subs.startSubscription({
  tenantKey: 'acme', planKey: 'growth', billingCycle: 'monthly', actor: STAFF, now: NOW, ...overrides,
});

/** The text drawn on the PDF's pages: inflate each content stream, decode pdfkit's hex strings (WinAnsi). */
const pdfText = (buffer) => {
  const raw = buffer.toString('latin1');
  const out = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = re.exec(raw))) {
    let content;
    try {
      content = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue; // fonts, images
    }
    for (const [, hex] of content.matchAll(/<([0-9a-fA-F]+)>/g)) {
      // Standard fonts use WinAnsi: as latin1 except 0x96, the en dash in period labels.
      out.push(Buffer.from(hex, 'hex').toString('latin1').replace(/\x96/g, '–'));
    }
    out.push(' ');
  }
  return out.join('');
};

let restoreLogs;
before(() => { restoreLogs = fx.quietLogs(); });
after(() => restoreLogs());

beforeEach(() => {
  fx.resetPlatform();
  setSettings({ invoiceFooter: 'Thank you for choosing LogiForce.' });
  addPlan();
  addTenant('acme', { drivers: 25 });
});

describe('invoice PDF', () => {
  test('a tax invoice with the seller, buyer, lines, totals and amount in words', async () => {
    const { invoice } = await start({ billingContact: { trn: '100999888700003', address: 'Al Quoz, Dubai' }, discountPercent: 10 });
    const pdf = await renderInvoicePdf(invoice);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    const text = pdfText(pdf);
    for (const expected of [
      'TAX INVOICE', 'LF-2026-00001', '04 Dec 2026', '11 Dec 2026',
      'LogiForce Technologies FZ-LLC', 'TRN: 100123456700003',
      'Acme LLC', 'TRN: 100999888700003', 'Al Quoz, Dubai',
      'Period: 04 Dec 2026 – 03 Jan 2027', 'Active drivers: 25',
      'Additional active drivers (25 active, 20 included), 1 month',
      'Subtotal', '550.00', 'Discount (10%)', '-55.00', 'VAT 5%', '24.75', 'Total (AED)', '519.75',
      'AED : Five Hundred Nineteen and 75/100 Only',
      'IBAN: AE070331234567890123456', 'Thank you for choosing LogiForce.',
    ]) assert.ok(text.includes(expected), `PDF shows "${expected}"`);
    assert.ok(!text.includes('PAID') && !text.includes('VOID'));
  });

  test('the same invoice always gives the same bytes; paid and void are stamped', async () => {
    const { invoice } = await start();
    const a = await renderInvoicePdf(invoice);
    const b = await renderInvoicePdf({ ...invoice });
    assert.ok(a.equals(b), 'deterministic');
    assert.ok(pdfText(await renderInvoicePdf({ ...invoice, status: 'paid', amountPaid: 577.5 })).includes('PAID'));
    assert.ok(pdfText(await renderInvoicePdf({ ...invoice, status: 'void' })).includes('VOID'));
    assert.ok(pdfText(await renderInvoicePdf({ ...invoice, amountPaid: 77.5 })).includes('Balance due (AED)'));
  });
});

describe('invoice email', () => {
  test('emailInvoices on: sent to the billing contact with the PDF attached', async () => {
    platform.BillingSettings.docs[0].emailInvoices = true;
    const { invoice } = await start();
    assert.equal(mail.sent.length, 1);
    const [message] = mail.sent;
    assert.equal(message.to, 'accounts@acme.ae');
    assert.equal(message.subject, 'Tax invoice LF-2026-00001 from LogiForce Technologies FZ-LLC');
    assert.match(message.text, /Amount due: AED 577\.50/);
    assert.match(message.text, /Due date: 11 Dec 2026/);
    assert.equal(message.attachments[0].filename, 'LF-2026-00001.pdf');
    assert.equal(message.attachments[0].content.subarray(0, 5).toString(), '%PDF-');
    assert.ok(invoice.emailedAt);
    assert.equal(invoicesOf('acme')[0].emailError, null);
  });

  test('emailInvoices off: nothing sent', async () => {
    await start();
    assert.equal(mail.sent.length, 0);
    assert.equal(invoicesOf('acme')[0].emailedAt, null);
  });

  test('a failed send is recorded on the invoice and never blocks issuing; staff can resend', async () => {
    platform.BillingSettings.docs[0].emailInvoices = true;
    mail.failNext = new Error('Resend rejected the email');
    const { invoice, invoiceError } = await start();
    assert.equal(invoiceError, null);
    assert.equal(invoice.status, 'open');
    assert.equal(invoicesOf('acme')[0].emailError, 'Resend rejected the email');
    assert.equal(invoicesOf('acme')[0].emailedAt, null);

    const resent = await emailInvoice({ invoiceId: invoice._id, now: at('2026-12-05T08:00:00Z') });
    assert.deepEqual([resent.emailed, resent.error, resent.invoice.emailError], [true, null, null]);
    assert.ok(resent.invoice.emailedAt);
  });

  test('no billing email anywhere: recorded, not thrown', async () => {
    platform.BillingSettings.docs[0].emailInvoices = true;
    addTenant('quiet', { contact: { name: '', email: '', phone: '' }, adminEmail: '' });
    await start({ tenantKey: 'quiet' });
    assert.match(invoicesOf('quiet')[0].emailError, /No billing email/);
    assert.equal(mail.sent.length, 0);
  });
});
