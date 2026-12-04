/**
 * Billing emails, sent through utils/email.js#sendMail (Resend, or the
 * console with EMAIL_DEV_LOG=true). Nothing here is secret, so dev-log mode
 * is fine in every environment.
 *
 *   sendInvoiceEmail      the tax invoice, PDF attached, to the company's billing contact
 *   sendSuspensionNotice  to settings.notifyEmail when billing suspends a company
 *   sendSignupNotice      to settings.notifyEmail when a sign-up request arrives from the website
 */
const emailUtils = require('../../utils/email');
const { formatDay, formatAmount } = require('./billingMath');

const { escapeHtml, renderShell } = emailUtils;

const P = 'font-size:14px;line-height:1.6;color:#c8c8cc;margin:0 0 16px;';
const SMALL = 'font-size:12px;line-height:1.6;color:#888;margin:0 0 8px;';

const buildInvoiceEmail = (invoice) => {
  const seller = invoice.seller?.name || 'LogiForce';
  const money = `${invoice.currency} ${formatAmount(invoice.total)}`;
  const due = formatDay(invoice.dueDate);
  const name = invoice.billTo?.name || invoice.billTo?.companyName || 'there';
  const subject = `Tax invoice ${invoice.invoiceNo} from ${seller}`;

  const bank = invoice.seller?.bank || {};
  const bankText = [
    bank.accountName && `Account name: ${bank.accountName}`,
    bank.bankName && `Bank: ${bank.bankName}`,
    bank.iban && `IBAN: ${bank.iban}`,
    bank.swift && `SWIFT: ${bank.swift}`,
  ].filter(Boolean);

  const text = [
    `Hi ${name},`,
    '',
    `Please find attached tax invoice ${invoice.invoiceNo} for your LogiForce subscription`
      + `${invoice.period?.label ? ` (${invoice.period.label})` : ''}.`,
    '',
    `Amount due: ${money}`,
    `Due date: ${due}`,
    ...(bankText.length ? ['', 'Bank details:', ...bankText] : []),
    '',
    `Please quote ${invoice.invoiceNo} with your payment.`,
  ].join('\n');

  const bodyHtml = `
    <p style="${P}">Hi ${escapeHtml(name)},</p>
    <p style="${P}">Please find attached tax invoice <strong>${escapeHtml(invoice.invoiceNo)}</strong> for your LogiForce subscription${invoice.period?.label ? ` (${escapeHtml(invoice.period.label)})` : ''}.</p>
    <p style="${P}">Amount due: <strong>${escapeHtml(money)}</strong><br/>Due date: <strong>${escapeHtml(due)}</strong></p>
    ${bankText.length ? `<p style="${SMALL}">${bankText.map(escapeHtml).join('<br/>')}</p>` : ''}
    <p style="${SMALL}">Please quote ${escapeHtml(invoice.invoiceNo)} with your payment.</p>`;

  return { subject, text, html: renderShell({ tenant: seller, heading: 'Your invoice', bodyHtml }) };
};

/**
 * @param {{ invoice: object, pdf: Buffer }} args
 * @throws if there is no recipient or the send fails
 */
const sendInvoiceEmail = async ({ invoice, pdf }) => {
  const to = invoice.billTo?.email;
  if (!to) throw new Error('No billing email for this company: set the billing contact\'s email.');
  return emailUtils.sendMail({
    to,
    ...buildInvoiceEmail(invoice),
    attachments: [{ filename: `${invoice.invoiceNo}.pdf`, content: pdf }],
  });
};

/**
 * Tell staff that billing suspended a company. Throws if the send fails.
 * @param {{ to: string, tenantKey: string, tenantName?: string, invoices: object[], graceDays: number }} args
 */
const sendSuspensionNotice = async ({ to, tenantKey, tenantName, invoices, graceDays }) => {
  const list = invoices.map((i) => `${i.invoiceNo}: ${i.currency} ${formatAmount(i.total - (i.amountPaid || 0))}, due ${formatDay(i.dueDate)}`);
  const subject = `Billing suspended ${tenantName || tenantKey} (${tenantKey}) for non-payment`;
  const text = [
    `${tenantName || tenantKey} (${tenantKey}) was suspended automatically: invoices are more than ${graceDays} days past due.`,
    '',
    ...list,
    '',
    'Recording payment for these invoices reactivates the company automatically, unless someone changes its status first.',
  ].join('\n');
  const bodyHtml = `
    <p style="${P}">${escapeHtml(tenantName || tenantKey)} (${escapeHtml(tenantKey)}) was suspended automatically: invoices are more than ${graceDays} days past due.</p>
    <p style="${SMALL}">${list.map(escapeHtml).join('<br/>')}</p>
    <p style="${SMALL}">Recording payment for these invoices reactivates the company automatically, unless someone changes its status first.</p>`;
  return emailUtils.sendMail({
    to, subject, text, html: renderShell({ tenant: 'LogiForce Platform', heading: 'Company suspended', bodyHtml }),
  });
};

/**
 * Tell staff a company asked for LogiForce on the website. Throws if the send fails.
 * @param {{ to: string, request: object }} args  request: a SignupRequest
 */
const sendSignupNotice = async ({ to, request }) => {
  const company = request.company?.name || '';
  const subject = `New sign-up request: ${company}`;
  const details = [
    `Company: ${company}${request.company?.desiredKey ? ` (wants ${request.company.desiredKey})` : ''}`,
    `Admin: ${request.admin?.name || ''} <${request.admin?.email || ''}>`,
    request.contact?.phone ? `Phone: ${request.contact.phone}` : null,
    `Plan: ${request.planKey}, ${request.billingCycle}`,
    request.message ? `Message: ${request.message}` : null,
  ].filter(Boolean);
  const text = [
    `${company} asked for LogiForce on the website.`,
    '',
    ...details,
    '',
    'Review it under Sign-ups in the platform console.',
  ].join('\n');
  const bodyHtml = `
    <p style="${P}">${escapeHtml(company)} asked for LogiForce on the website.</p>
    <p style="${SMALL}">${details.map(escapeHtml).join('<br/>')}</p>
    <p style="${SMALL}">Review it under Sign-ups in the platform console.</p>`;
  return emailUtils.sendMail({
    to, subject, text, html: renderShell({ tenant: 'LogiForce Platform', heading: 'New sign-up request', bodyHtml }),
  });
};

module.exports = {
  buildInvoiceEmail, sendInvoiceEmail, sendSuspensionNotice, sendSignupNotice,
};
