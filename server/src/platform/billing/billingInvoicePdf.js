/**
 * Tax invoice PDF for a SubscriptionInvoice.
 *
 * Drawn only from the invoice's own snapshot (seller, bill-to, lines, totals),
 * with the issue date as the PDF's creation date, so downloading the same
 * invoice twice gives byte-identical files. A4, Helvetica.
 */
const PDFDocument = require('pdfkit');
const { amountToWords } = require('../../utils/numberToWords');
const { formatDay, formatAmount, CYCLE_LABELS } = require('./billingMath');

const MARGIN = 40;
const PAGE_WIDTH = 595.28; // A4
const WIDTH = PAGE_WIDTH - 2 * MARGIN;
const GREY = '#555555';
const LINE = '#cccccc';
const HEAD_FILL = '#eef2f7';

// Table columns: description, qty, unit price, amount.
const COLS = [
  { key: 'description', label: 'Description', x: MARGIN, w: 285, align: 'left' },
  { key: 'quantity', label: 'Qty', x: MARGIN + 285, w: 50, align: 'right' },
  { key: 'unitPrice', label: 'Unit price', x: MARGIN + 335, w: 90, align: 'right' },
  { key: 'amount', label: 'Amount', x: MARGIN + 425, w: WIDTH - 425, align: 'right' },
];

const lines = (...parts) => parts.filter((p) => p !== undefined && p !== null && String(p).trim() !== '');

const words = (total, currency) => {
  const text = amountToWords(total);
  return currency && currency !== 'AED' ? text.replace(/^AED/, currency) : text;
};

/**
 * @param {object} invoice  a SubscriptionInvoice (lean or document)
 * @returns {Promise<Buffer>}
 */
const renderInvoicePdf = (invoice) => new Promise((resolve, reject) => {
  const inv = typeof invoice?.toObject === 'function' ? invoice.toObject() : invoice;
  const seller = inv.seller || {};
  const billTo = inv.billTo || {};
  const currency = inv.currency || 'AED';
  const issued = new Date(inv.issueDate);

  const doc = new PDFDocument({
    size: 'A4',
    margin: MARGIN,
    info: {
      Title: `Tax invoice ${inv.invoiceNo}`,
      Author: seller.name || 'LogiForce',
      Subject: `Subscription ${inv.period?.label || ''}`.trim(),
      CreationDate: issued,
      ModDate: issued,
    },
  });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);

  try {
    // ── Header: seller (left), title and numbers (right) ──
    const top = MARGIN;
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#000').text(seller.name || '', MARGIN, top, { width: 300 });
    doc.font('Helvetica').fontSize(9).fillColor(GREY)
      .text(lines(seller.address, seller.trn && `TRN: ${seller.trn}`, seller.email, seller.phone).join('\n'), { width: 300 });
    const leftBottom = doc.y;

    doc.font('Helvetica-Bold').fontSize(18).fillColor('#000').text('TAX INVOICE', MARGIN + 300, top, { width: WIDTH - 300, align: 'right' });
    doc.font('Helvetica').fontSize(9).fillColor('#000');
    const meta = [
      ['Invoice no.', inv.invoiceNo],
      ['Issue date', formatDay(inv.issueDate)],
      ['Due date', formatDay(inv.dueDate)],
    ];
    let y = doc.y + 4;
    for (const [label, value] of meta) {
      doc.fillColor(GREY).text(label, MARGIN + 300, y, { width: 120, align: 'right' });
      doc.fillColor('#000').text(value, MARGIN + 425, y, { width: WIDTH - 425, align: 'right' });
      y += 13;
    }
    y = Math.max(leftBottom, y) + 18;

    // ── Bill to and period ──
    doc.font('Helvetica-Bold').fontSize(9).fillColor(GREY).text('BILL TO', MARGIN, y);
    doc.text('SUBSCRIPTION', MARGIN + 300, y);
    doc.font('Helvetica').fillColor('#000');
    const buyerName = billTo.name || billTo.companyName || '';
    const buyerLines = lines(
      buyerName,
      billTo.companyName && billTo.companyName !== buyerName ? billTo.companyName : null,
      billTo.address,
      billTo.trn && `TRN: ${billTo.trn}`,
      billTo.email
    );
    doc.text(buyerLines.join('\n'), MARGIN, y + 13, { width: 280 });
    const buyerBottom = doc.y;
    const cycle = CYCLE_LABELS[inv.plan?.billingCycle] || '';
    doc.text(lines(
      `${inv.plan?.name || ''} plan${cycle ? `, ${cycle.toLowerCase()}` : ''}`,
      inv.period?.label && `Period: ${inv.period.label}`,
      // null: the plan has no per-driver price, so drivers weren't counted
      inv.activeDrivers !== null && inv.activeDrivers !== undefined && `Active drivers: ${inv.activeDrivers}`
    ).join('\n'), MARGIN + 300, y + 13, { width: WIDTH - 300 });
    y = Math.max(buyerBottom, doc.y) + 20;

    // ── Lines ──
    doc.rect(MARGIN, y, WIDTH, 18).fill(HEAD_FILL);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#000');
    for (const c of COLS) doc.text(c.label, c.x + 4, y + 5, { width: c.w - 8, align: c.align });
    y += 18;
    doc.font('Helvetica');
    for (const line of inv.lines || []) {
      const cells = {
        description: line.description,
        quantity: String(line.quantity),
        unitPrice: formatAmount(line.unitPrice),
        amount: formatAmount(line.amount),
      };
      const h = Math.max(...COLS.map((c) => doc.heightOfString(cells[c.key], { width: c.w - 8 }))) + 10;
      for (const c of COLS) doc.text(cells[c.key], c.x + 4, y + 5, { width: c.w - 8, align: c.align });
      y += h;
      doc.moveTo(MARGIN, y).lineTo(MARGIN + WIDTH, y).strokeColor(LINE).lineWidth(0.5).stroke();
    }
    y += 8;

    // ── Totals ──
    const totals = [['Subtotal', inv.subtotal]];
    if (inv.discountAmount > 0) totals.push([`Discount (${inv.discountPercent}%)`, -inv.discountAmount]);
    if (inv.discountAmount > 0) totals.push(['Taxable amount', inv.subtotal - inv.discountAmount]);
    totals.push([`VAT ${inv.vatRate}%`, inv.vatAmount]);
    totals.push([`Total (${currency})`, inv.total, true]);
    if (inv.amountPaid > 0) {
      totals.push(['Amount paid', -inv.amountPaid]);
      totals.push([`Balance due (${currency})`, inv.total - inv.amountPaid, true]);
    }
    for (const [label, value, bold] of totals) {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 10 : 9).fillColor('#000');
      doc.text(label, MARGIN + 240, y, { width: 180, align: 'right' });
      doc.text(formatAmount(value), MARGIN + 425, y, { width: WIDTH - 425 - 4, align: 'right' });
      y += bold ? 16 : 13;
    }
    y += 6;
    doc.font('Helvetica-Oblique').fontSize(8.5).fillColor(GREY).text(words(inv.total, currency), MARGIN, y, { width: WIDTH });
    y = doc.y + 18;

    // ── Payment details ──
    const bank = seller.bank || {};
    const bankLines = lines(
      bank.accountName && `Account name: ${bank.accountName}`,
      bank.bankName && `Bank: ${bank.bankName}`,
      bank.accountNo && `Account no.: ${bank.accountNo}`,
      bank.iban && `IBAN: ${bank.iban}`,
      bank.swift && `SWIFT: ${bank.swift}`
    );
    doc.font('Helvetica-Bold').fontSize(9).fillColor(GREY).text('PAYMENT', MARGIN, y);
    doc.font('Helvetica').fillColor('#000').text(lines(
      `Please pay by ${formatDay(inv.dueDate)}, quoting invoice ${inv.invoiceNo}.`,
      ...bankLines
    ).join('\n'), MARGIN, y + 13, { width: WIDTH });

    if (inv.footer) {
      doc.moveDown(1.5).font('Helvetica').fontSize(8).fillColor(GREY).text(inv.footer, MARGIN, doc.y, { width: WIDTH });
    }

    // ── Stamp ──
    const stamp = inv.status === 'paid' ? 'PAID' : (inv.status === 'void' ? 'VOID' : null);
    if (stamp) {
      doc.save();
      doc.rotate(-20, { origin: [PAGE_WIDTH / 2, 380] });
      doc.font('Helvetica-Bold').fontSize(72).fillColor(stamp === 'PAID' ? '#2e7d32' : '#c62828').fillOpacity(0.18)
        .text(stamp, 0, 340, { width: PAGE_WIDTH, align: 'center', lineBreak: false });
      doc.restore();
    }
  } catch (err) {
    reject(err);
    return;
  }
  doc.end();
});

module.exports = { renderInvoicePdf };
