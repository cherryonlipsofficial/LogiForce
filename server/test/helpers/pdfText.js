/**
 * Read back the text of a pdfkit PDF in tests.
 */
const zlib = require('zlib');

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

module.exports = { pdfText };
