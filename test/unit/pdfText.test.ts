import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PdfError, extractPdfText } from '../../src/core/pdfText';

/** A PDF assembled from object bodies, with a correct cross-reference table. */
function buildPdf(objects: (string | Buffer)[], trailerExtra = ''): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let at = chunks[0].length;
  objects.forEach((body, i) => {
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\nendobj\n')]);
    offsets.push(at);
    chunks.push(b);
    at += b.length;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\nstartxref\n${at}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);

describe('extractPdfText', () => {
  it('reads the fixture page by page, keeping lines and the gaps between words', () => {
    const r = extractPdfText(readFileSync(path.join(__dirname, '../fixtures/vat-rules.pdf')));
    expect(r.totalPages).toBe(2);
    expect(r.pages[0].split('\n')).toEqual(['VAT rules 2026', 'Refunds are rounded once, in cents (1¢).', 'Left Right']);
    expect(r.pages[1]).toBe('Page two: invoices round per line.');
  });

  it('reads a compressed page in a two-byte font through its ToUnicode map, with TJ kerning', () => {
    const cmap = Buffer.from(
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n2 beginbfchar\n<0003> <0020>\n<0010> <00A2>\nendbfchar\n1 beginbfrange\n<0020> <0029> <0041>\nendbfrange\nendcmap end end',
      'latin1',
    );
    // "ABC" then a wide gap, "DEF", a new line: "J¢".
    const content = Buffer.from('BT /F1 12 Tf 1 0 0 1 72 700 Tm [<002000210022> -600 <002300240025>] TJ 0 -14 Td <00290010> Tj ET', 'latin1');
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 5 0 R >> >> >>',
      '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
      stream('/Filter /FlateDecode', zlib.deflateSync(content)),
      '<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>',
      '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 500 >>',
      stream('/Filter /FlateDecode', zlib.deflateSync(cmap)),
    ]);
    const r = extractPdfText(pdf);
    expect(r).toEqual({ totalPages: 1, pages: ['ABC DEF\nJ¢'] });
  });

  it('finds pages in a compressed object stream and stops at maxPages', () => {
    const page = (n: number) => `<< /Type /Page /Parent 2 0 R /Contents ${n} 0 R /Resources << >> >>`;
    const objs = ['<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>', page(6), page(7), page(8)];
    // Objects 2–5 live in an object stream (6–8 are the contents, 1 is the catalog).
    let head = '';
    let body = '';
    objs.forEach((o, i) => {
      head += `${i + 2} ${body.length} `;
      body += `${o}\n`;
    });
    const objstm = Buffer.from(head + body, 'latin1');
    const contents = ['one', 'two', 'three'].map((t) => stream('', Buffer.from(`BT /F 10 Tf (${t}) Tj ET`)));
    const pdf = buildPdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Null >>', '<< /Type /Null >>', '<< /Type /Null >>', '<< /Type /Null >>', ...contents, stream(`/Type /ObjStm /N 4 /First ${head.length} /Filter /FlateDecode`, zlib.deflateSync(objstm))]);
    // Objects 2–5 written plainly would win; drop them so only the object stream has them.
    const cleaned = Buffer.from(pdf.toString('latin1').replace(/\n[2-5] 0 obj\n<< \/Type \/Null >>\nendobj/g, ''), 'latin1');
    const r = extractPdfText(cleaned, 2);
    expect(r.totalPages).toBe(3);
    expect(r.pages).toEqual(['one', 'two']);
  });

  it('refuses an encrypted PDF and a file that is not a PDF, in plain words', () => {
    const pdf = buildPdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [] /Count 0 >>', '<< /Filter /Standard /V 2 >>'], '/Encrypt 3 0 R ');
    expect(() => extractPdfText(pdf)).toThrow(PdfError);
    expect(() => extractPdfText(pdf)).toThrow(/encrypted/);
    expect(() => extractPdfText(Buffer.from('hello'))).toThrow(/not a PDF/);
  });

  it('gives an empty page for a scanned page (an image, no text)', () => {
    const pdf = buildPdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>', stream('', Buffer.from('q 100 0 0 100 0 0 cm /Im1 Do Q'))]);
    expect(extractPdfText(pdf)).toEqual({ totalPages: 1, pages: [''] });
  });
});
