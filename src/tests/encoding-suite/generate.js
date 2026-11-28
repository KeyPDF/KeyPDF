#!/usr/bin/env node
'use strict';
// Generates a corpus of single-page PDFs, each exercising a different PDF text
// encoding, plus a manifest.json describing the encoding and the text an editor
// should recover. Run: node tests/encoding-suite/generate.js
//
// Pure generation only: this script writes PDFs + a manifest. It does not edit,
// open, or test them.

const fs = require('fs');
const path = require('path');
const { PDFBuilder, literalString, hexString } = require('./pdfbuild');
const { TrueTypeFont } = require('./ttf');
const { parsePFB } = require('./pfb');
const enc = require('./encodings');

const OUT_DIR = path.join(__dirname, 'pdfs');
const TTF_PATH = path.join(__dirname, '..', '..', 'basettffonts', 'LiberationSans', 'LiberationSans-Regular.ttf');
const ttf = new TrueTypeFont(fs.readFileSync(TTF_PATH));

// CFF/OpenType (OTTO sfnt) and Type1/PFB fonts for the extended cases.
const OTF_BYTES = fs.readFileSync(path.join(__dirname, 'fonts', 'NimbusSans-Regular.otf'));
const otf = new TrueTypeFont(OTF_BYTES); // ttf.js only needs cmap/hmtx/head, present in OTTO
const PFB = parsePFB(fs.readFileSync(path.join(__dirname, 'fonts', 'Lato-Regular.pfb')));

const manifest = [];

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function finalize(b, fontDictStr, content, opts = {}) {
  const pages = b.alloc();
  const contentObj = b.addStream('', content, opts);
  const page = b.add(
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] ` +
    `/Resources << /Font << ${fontDictStr} >> >> /Contents ${contentObj} 0 R >>`
  );
  b.set(pages, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const catalog = b.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return b.build(catalog);
}

// A content stream that shows one line per [fontTag, sizeOrOps] entry.
function textLines(lines) {
  let s = 'BT\n';
  let y = 720;
  for (const line of lines) {
    s += `/${line.font} ${line.size || 18} Tf\n`;
    s += `1 0 0 1 72 ${y} Tm\n`;
    s += line.ops; // e.g. "(...) Tj" or "[...] TJ" or "<...> Tj"
    s += '\n';
    y -= 40;
  }
  return s + 'ET\n';
}

function tjLiteral(bytes) { return `${literalString(bytes)} Tj`; }
function tjHex(bytes) { return `${hexString(bytes)} Tj`; }

// 2-byte (big-endian) glyph-id stream for Identity-H/V, plus per-gid info.
function gidBytes(text) {
  const bytes = [];
  const seen = new Map(); // gid -> { width, unicode }
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const gid = ttf.gidForCode(cp);
    bytes.push((gid >> 8) & 0xff, gid & 0xff);
    if (!seen.has(gid)) seen.set(gid, { width: ttf.widthForGid(gid), unicode: cp });
  }
  return { bytes, seen };
}

function utf16beHex(cp) {
  if (cp <= 0xffff) return cp.toString(16).padStart(4, '0');
  const v = cp - 0x10000;
  const hi = 0xd800 + (v >> 10);
  const lo = 0xdc00 + (v & 0x3ff);
  return hi.toString(16).padStart(4, '0') + lo.toString(16).padStart(4, '0');
}

function inverseEncoding(highMap) {
  const inv = {};
  for (let c = 0x20; c < 0x7f; c++) inv[c] = String.fromCharCode(c);
  for (const [ch, code] of Object.entries(highMap)) inv[code] = ch;
  return inv;
}

// ---------------------------------------------------------------------------
// Font object builders
// ---------------------------------------------------------------------------

function base14Font(b, baseFont, encodingName) {
  const e = encodingName ? ` /Encoding /${encodingName}` : '';
  return b.add(`<< /Type /Font /Subtype /Type1 /BaseFont /${baseFont}${e} >>`);
}

function differencesFont(b, baseFont, baseEncoding, differences) {
  const diffs = differences.map((d) => (typeof d === 'number' ? d : `/${d}`)).join(' ');
  const encObj = b.add(
    `<< /Type /Encoding /BaseEncoding /${baseEncoding} /Differences [ ${diffs} ] >>`
  );
  return b.add(`<< /Type /Font /Subtype /Type1 /BaseFont /${baseFont} /Encoding ${encObj} 0 R >>`);
}

function embeddedTrueTypeFont(b, encodingName, highMap) {
  const fontFile = b.addStream(`/Length1 ${ttf.b.length}`, ttf.b, { compress: true });
  const sc = (v) => ttf.scale(v);
  const descriptor = b.add(
    `<< /Type /FontDescriptor /FontName /AAAAAA+LiberationSans /Flags 32 ` +
    `/FontBBox [${sc(ttf.bbox.xMin)} ${sc(ttf.bbox.yMin)} ${sc(ttf.bbox.xMax)} ${sc(ttf.bbox.yMax)}] ` +
    `/ItalicAngle 0 /Ascent 728 /Descent -210 /CapHeight 700 /StemV 80 /FontFile2 ${fontFile} 0 R >>`
  );
  const inv = inverseEncoding(highMap);
  const first = 32;
  const last = 255;
  const widths = [];
  for (let c = first; c <= last; c++) {
    const u = inv[c];
    let w = 0;
    if (u) { const g = ttf.gidForCode(u.codePointAt(0)); w = g ? ttf.widthForGid(g) : 0; }
    widths.push(w);
  }
  return b.add(
    `<< /Type /Font /Subtype /TrueType /BaseFont /AAAAAA+LiberationSans ` +
    `/FirstChar ${first} /LastChar ${last} /Widths [ ${widths.join(' ')} ] ` +
    `/Encoding /${encodingName} /FontDescriptor ${descriptor} 0 R >>`
  );
}

function type0Font(b, text, { vertical = false, withToUnicode = true } = {}) {
  const fontFile = b.addStream(`/Length1 ${ttf.b.length}`, ttf.b, { compress: true });
  const sc = (v) => ttf.scale(v);
  const descriptor = b.add(
    `<< /Type /FontDescriptor /FontName /AAAAAA+LiberationSans /Flags 32 ` +
    `/FontBBox [${sc(ttf.bbox.xMin)} ${sc(ttf.bbox.yMin)} ${sc(ttf.bbox.xMax)} ${sc(ttf.bbox.yMax)}] ` +
    `/ItalicAngle 0 /Ascent 728 /Descent -210 /CapHeight 700 /StemV 80 /FontFile2 ${fontFile} 0 R >>`
  );

  const { seen } = gidBytes(text);
  const wEntries = [];
  const bf = [];
  for (const [gid, info] of seen) {
    wEntries.push(`${gid} [${info.width}]`);
    bf.push(`<${gid.toString(16).padStart(4, '0')}> <${utf16beHex(info.unicode)}>`);
  }

  const vparts = vertical ? ' /DW2 [880 -1000]' : '';
  const cidFont = b.add(
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /AAAAAA+LiberationSans ` +
    `/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ` +
    `/FontDescriptor ${descriptor} 0 R /CIDToGIDMap /Identity /DW 1000${vparts} ` +
    `/W [ ${wEntries.join(' ')} ] >>`
  );

  let toUni = '';
  if (withToUnicode) {
    const cmap =
      '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n' +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
      '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n' +
      '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n' +
      `${bf.length} beginbfchar\n${bf.join('\n')}\nendbfchar\n` +
      'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
    const toUniObj = b.addStream('', cmap, { compress: false });
    toUni = ` /ToUnicode ${toUniObj} 0 R`;
  }

  const encoding = vertical ? 'Identity-V' : 'Identity-H';
  return b.add(
    `<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+LiberationSans ` +
    `/Encoding /${encoding} /DescendantFonts [ ${cidFont} 0 R ]${toUni} >>`
  );
}

// --- Extended builders: CFF/OpenType, Type1/PFB, symbolic TT, CJK CMaps ----

function simpleWidths(font, highMap, first, last) {
  const inv = inverseEncoding(highMap);
  const widths = [];
  for (let c = first; c <= last; c++) {
    const u = inv[c];
    let w = 0;
    if (u) { const g = font.gidForCode(u.codePointAt(0)); w = g ? font.widthForGid(g) : 0; }
    widths.push(w);
  }
  return { first, last, widths };
}

// Simple font backed by a CFF/OpenType program embedded as FontFile3 /OpenType.
function openTypeSimpleFont(b, encodingName, highMap) {
  const fontFile = b.addStream('/Subtype /OpenType', OTF_BYTES, { compress: true });
  const sc = (v) => otf.scale(v);
  const descriptor = b.add(
    `<< /Type /FontDescriptor /FontName /BCDEEE+NimbusSans /Flags 32 ` +
    `/FontBBox [${sc(otf.bbox.xMin)} ${sc(otf.bbox.yMin)} ${sc(otf.bbox.xMax)} ${sc(otf.bbox.yMax)}] ` +
    `/ItalicAngle 0 /Ascent 729 /Descent -212 /CapHeight 700 /StemV 80 /FontFile3 ${fontFile} 0 R >>`
  );
  const { first, last, widths } = simpleWidths(otf, highMap, 32, 255);
  return b.add(
    `<< /Type /Font /Subtype /Type1 /BaseFont /BCDEEE+NimbusSans ` +
    `/FirstChar ${first} /LastChar ${last} /Widths [ ${widths.join(' ')} ] ` +
    `/Encoding /${encodingName} /FontDescriptor ${descriptor} 0 R >>`
  );
}

// Composite font with a CIDFontType0 (CFF) descendant, embedded as FontFile3.
function cidType0CFFFont(b, text) {
  const fontFile = b.addStream('/Subtype /OpenType', OTF_BYTES, { compress: true });
  const sc = (v) => otf.scale(v);
  const descriptor = b.add(
    `<< /Type /FontDescriptor /FontName /BCDEEE+NimbusSans /Flags 32 ` +
    `/FontBBox [${sc(otf.bbox.xMin)} ${sc(otf.bbox.yMin)} ${sc(otf.bbox.xMax)} ${sc(otf.bbox.yMax)}] ` +
    `/ItalicAngle 0 /Ascent 729 /Descent -212 /CapHeight 700 /StemV 80 /FontFile3 ${fontFile} 0 R >>`
  );
  const seen = new Map();
  const bytes = [];
  for (const ch of text) {
    const gid = otf.gidForCode(ch.codePointAt(0));
    bytes.push((gid >> 8) & 0xff, gid & 0xff);
    if (!seen.has(gid)) seen.set(gid, { width: otf.widthForGid(gid), unicode: ch.codePointAt(0) });
  }
  const wEntries = [];
  const bf = [];
  for (const [gid, info] of seen) {
    wEntries.push(`${gid} [${info.width}]`);
    bf.push(`<${gid.toString(16).padStart(4, '0')}> <${utf16beHex(info.unicode)}>`);
  }
  const cidFont = b.add(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /BCDEEE+NimbusSans ` +
    `/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ` +
    `/FontDescriptor ${descriptor} 0 R /DW 1000 /W [ ${wEntries.join(' ')} ] >>`
  );
  const cmap =
    '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n' +
    '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n' +
    '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n' +
    `${bf.length} beginbfchar\n${bf.join('\n')}\nendbfchar\nendcmap\nend\nend\n`;
  const toUni = b.addStream('', cmap, { compress: false });
  const font = b.add(
    `<< /Type /Font /Subtype /Type0 /BaseFont /BCDEEE+NimbusSans ` +
    `/Encoding /Identity-H /DescendantFonts [ ${cidFont} 0 R ] /ToUnicode ${toUni} 0 R >>`
  );
  return { font, bytes };
}

// Simple font with an embedded Type1 program (/FontFile, from a PFB).
function type1EmbeddedFont(b, encodingName, highMap) {
  const fontFile = b.addStream(
    `/Length1 ${PFB.length1} /Length2 ${PFB.length2} /Length3 ${PFB.length3}`,
    PFB.data, { compress: true }
  );
  const descriptor = b.add(
    `<< /Type /FontDescriptor /FontName /CDEEFF+Lato-Regular /Flags 32 ` +
    `/FontBBox [-465 -242 2000 1077] /ItalicAngle 0 /Ascent 987 /Descent -213 ` +
    `/CapHeight 715 /StemV 80 /FontFile ${fontFile} 0 R >>`
  );
  // Widths are not derivable from the PFB here; use a fixed nominal width so the
  // array is present and well-formed (rendering still uses the font's own metrics).
  const widths = new Array(255 - 32 + 1).fill(500);
  return b.add(
    `<< /Type /Font /Subtype /Type1 /BaseFont /CDEEFF+Lato-Regular ` +
    `/FirstChar 32 /LastChar 255 /Widths [ ${widths.join(' ')} ] ` +
    `/Encoding /${encodingName} /FontDescriptor ${descriptor} 0 R >>`
  );
}

// Symbolic embedded TrueType: /Flags symbolic, NO /Encoding — viewer maps single
// byte codes straight through the font's (1,0)/(3,0) cmap.
function symbolicTrueTypeFont(b) {
  const fontFile = b.addStream(`/Length1 ${ttf.b.length}`, ttf.b, { compress: true });
  const sc = (v) => ttf.scale(v);
  const descriptor = b.add(
    `<< /Type /FontDescriptor /FontName /SYMBOL+LiberationSans /Flags 4 ` +
    `/FontBBox [${sc(ttf.bbox.xMin)} ${sc(ttf.bbox.yMin)} ${sc(ttf.bbox.xMax)} ${sc(ttf.bbox.yMax)}] ` +
    `/ItalicAngle 0 /Ascent 728 /Descent -210 /CapHeight 700 /StemV 80 /FontFile2 ${fontFile} 0 R >>`
  );
  const widths = [];
  for (let c = 32; c <= 126; c++) { const g = ttf.gidForCode(c); widths.push(g ? ttf.widthForGid(g) : 0); }
  return b.add(
    `<< /Type /Font /Subtype /TrueType /BaseFont /SYMBOL+LiberationSans ` +
    `/FirstChar 32 /LastChar 126 /Widths [ ${widths.join(' ')} ] ` +
    `/FontDescriptor ${descriptor} 0 R >>`
  );
}

// Non-embedded CIDFontType2 using a predefined CJK CMap. With *-UCS2-H CMaps the
// 2-byte code is just the BMP UTF-16BE value, so content bytes = UTF-16BE text.
function cjkPredefinedFont(b, { cmap, registry, ordering, supplement, baseFont }) {
  const cidFont = b.add(
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${baseFont} ` +
    `/CIDSystemInfo << /Registry (${registry}) /Ordering (${ordering}) /Supplement ${supplement} >> ` +
    `/FontDescriptor ${b.add(
      `<< /Type /FontDescriptor /FontName /${baseFont} /Flags 4 ` +
      `/FontBBox [-100 -250 1100 900] /ItalicAngle 0 /Ascent 880 /Descent -120 ` +
      `/CapHeight 700 /StemV 80 >>`
    )} 0 R /DW 1000 >>`
  );
  return b.add(
    `<< /Type /Font /Subtype /Type0 /BaseFont /${baseFont} ` +
    `/Encoding /${cmap} /DescendantFonts [ ${cidFont} 0 R ] >>`
  );
}

function ucs2beBytes(text) {
  const bytes = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    bytes.push((cp >> 8) & 0xff, cp & 0xff);
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Case registry
// ---------------------------------------------------------------------------

function emit(meta, buffer) {
  const file = `${meta.id}.pdf`;
  fs.writeFileSync(path.join(OUT_DIR, file), buffer);
  manifest.push({ file, ...meta, bytes: buffer.length });
  console.log(`  ${file.padEnd(36)} ${String(buffer.length).padStart(8)} bytes`);
  delete manifest[manifest.length - 1].id;
}

function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log('Generating encoding suite...');

  const richWin = 'Café “résumé” – naïve • ©2026 …';
  const richMac = richWin;

  // 01 Type1 base-14, WinAnsiEncoding
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', 'WinAnsiEncoding');
    const bytes = enc.encodeSimple(richWin, enc.WINANSI_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '01-type1-helvetica-winansi',
      category: 'simple-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'WinAnsiEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: richWin,
      notes: 'Single-byte WinAnsi codes; high punctuation/diacritics at CP1252 code points.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 02 Type1 base-14, MacRomanEncoding
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', 'MacRomanEncoding');
    const bytes = enc.encodeSimple(richMac, enc.MACROMAN_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '02-type1-helvetica-macroman',
      category: 'simple-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'MacRomanEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: richMac,
      notes: 'Same glyphs as 01 but at MacRoman code points (é=0x8E, •=0xA5, …) — proves byte->glyph mapping follows /Encoding.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 03 Type1 base-14, StandardEncoding
  {
    const text = '‘quote’ “double” ﬁ ﬂ • – — … Æ æ';
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', 'StandardEncoding');
    const bytes = enc.encodeSimple(text, enc.STANDARD_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '03-type1-helvetica-standard',
      category: 'simple-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'StandardEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: text,
      notes: 'Adobe StandardEncoding: ligatures fi/fl, curly quotes, dashes at Standard code points (no accented composites).',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 04 Type1, no /Encoding (font built-in / implied Standard)
  {
    const text = 'Built-in encoding: ASCII only 0123 ()[]{}';
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', null);
    const bytes = enc.encodeSimple(text, {});
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '04-type1-helvetica-no-encoding',
      category: 'simple-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: '(none — font built-in)', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: text,
      notes: 'No /Encoding entry: viewer uses the font\'s built-in (StandardEncoding for Helvetica). ASCII only.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 05 Custom /Differences over WinAnsi
  {
    const b = new PDFBuilder();
    const f = differencesFont(b, 'Helvetica', 'WinAnsiEncoding',
      [65, 'bullet', 66, 'eacute', 67, 'copyright', 68, 'trademark', 69, 'emdash']);
    // Codes A B C D E render as • é © ™ —
    const bytes = [65, 66, 67, 68, 69];
    const expected = bytes.map((c) => enc.GLYPH_TO_UNICODE[
      { 65: 'bullet', 66: 'eacute', 67: 'copyright', 68: 'trademark', 69: 'emdash' }[c]
    ]).join('');
    const content = textLines([
      { font: 'F1', ops: tjLiteral([72, 101, 108, 108, 111, 32]) + ' ' + tjLiteral(bytes) },
    ]);
    emit({
      id: '05-type1-differences-remap',
      category: 'simple-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'WinAnsiEncoding + /Differences', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: 'Hello ' + expected,
      notes: 'Codes 65-69 ("ABCDE") are remapped via /Differences to bullet/eacute/copyright/trademark/emdash. Editor must follow Differences, not raw ASCII.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 06 Symbol built-in encoding
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Symbol', null);
    const codes = [0x61, 0x62, 0x67, 0x70, 0x53, 0x57]; // a b g p S W
    const expected = codes.map((c) => enc.SYMBOL_CODE_TO_UNICODE[c]).join('');
    const content = textLines([{ font: 'F1', ops: tjLiteral(codes) }]);
    emit({
      id: '06-symbol-builtin',
      category: 'symbolic-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Symbol',
      encoding: 'Symbol built-in', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: expected,
      notes: 'ASCII codes map to Greek/math glyphs via the Symbol font\'s built-in encoding (a->alpha, p->pi, S->Sigma, W->Omega).',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 07 ZapfDingbats built-in encoding
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'ZapfDingbats', null);
    const codes = [0x34, 0x38, 0x6c, 0x6e, 0x73];
    const expected = codes.map((c) => enc.ZAPF_CODE_TO_UNICODE[c]).join('');
    const content = textLines([{ font: 'F1', size: 24, ops: tjLiteral(codes) }]);
    emit({
      id: '07-zapfdingbats-builtin',
      category: 'symbolic-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'ZapfDingbats',
      encoding: 'ZapfDingbats built-in', embedded: false, hasToUnicode: false, extractable: false,
      expectedText: expected,
      notes: 'Dingbat glyphs (check, ballot-X, circle, square, spade). Text extraction is glyph-name based and often unreliable.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 08 Multiple base-14 fonts, default encodings
  {
    const b = new PDFBuilder();
    const f1 = base14Font(b, 'Times-Roman', 'WinAnsiEncoding');
    const f2 = base14Font(b, 'Courier-Bold', 'WinAnsiEncoding');
    const f3 = base14Font(b, 'Helvetica-Oblique', 'WinAnsiEncoding');
    const content = textLines([
      { font: 'F1', ops: tjLiteral(enc.encodeSimple('Times-Roman serif text', enc.WINANSI_HIGH)) },
      { font: 'F2', ops: tjLiteral(enc.encodeSimple('Courier-Bold monospace', enc.WINANSI_HIGH)) },
      { font: 'F3', ops: tjLiteral(enc.encodeSimple('Helvetica-Oblique italic', enc.WINANSI_HIGH)) },
    ]);
    emit({
      id: '08-base14-multifont',
      category: 'simple-font',
      fontType: 'Type1 (base-14) x3', subtype: 'Type1', baseFont: 'Times-Roman/Courier-Bold/Helvetica-Oblique',
      encoding: 'WinAnsiEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: 'Times-Roman serif text\nCourier-Bold monospace\nHelvetica-Oblique italic',
      notes: 'Three different base-14 font programs on one page; exercises per-run font switching.',
    }, finalize(b, `/F1 ${f1} 0 R /F2 ${f2} 0 R /F3 ${f3} 0 R`, content));
  }

  // 09 Literal strings: octal escapes + escaped parens/backslash
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', 'WinAnsiEncoding');
    // "Octal: café (a\b) ©" — built byte-by-byte so it includes a real
    // backslash (0x5c) and parens, which literalString() must escape.
    const raw = [];
    for (const ch of 'Octal: caf') raw.push(ch.charCodeAt(0));
    raw.push(0xe9); // é
    for (const ch of ' (a') raw.push(ch.charCodeAt(0));
    raw.push(0x5c); // backslash
    for (const ch of 'b) ') raw.push(ch.charCodeAt(0));
    raw.push(0xa9); // ©
    const content = textLines([{ font: 'F1', ops: tjLiteral(raw) }]);
    emit({
      id: '09-literal-octal-escapes',
      category: 'string-syntax',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'WinAnsiEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: 'Octal: café (a\\b) ©',
      notes: 'Literal () string using octal escapes (\\351=é, \\251=©) and escaped \\( \\) \\\\ — parser must un-escape correctly.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 10 Hex string <...>
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', 'WinAnsiEncoding');
    const bytes = enc.encodeSimple('Hex café 0xE9 ©', enc.WINANSI_HIGH);
    const content = textLines([{ font: 'F1', ops: tjHex(bytes) }]);
    emit({
      id: '10-hex-string',
      category: 'string-syntax',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'WinAnsiEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: 'Hex café 0xE9 ©',
      notes: 'Text shown via a hexadecimal <...> string instead of a literal () string.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 11 TJ array with numeric kerning adjustments
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', 'WinAnsiEncoding');
    const ops = `[ (A) -50 (V) -120 (o) 0 (i) -30 (d) -200 ( ) (kerned) ] TJ`;
    const content = textLines([{ font: 'F1', ops }]);
    emit({
      id: '11-tj-kerning-array',
      category: 'string-syntax',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'WinAnsiEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: 'AVoid kerned',
      notes: 'TJ array interleaves strings with numeric glyph-position adjustments; the numbers are kerning, not characters, and must be dropped when reading text.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 12 Type3 font (user-defined glyph procedures) + ToUnicode
  {
    const b = new PDFBuilder();
    // CharProcs: three simple vector glyphs.
    const procBox = b.addStream('', '600 0 0 0 700 700 d1\n100 100 400 400 re f', { compress: false });
    const procTri = b.addStream('', '600 0 0 0 700 700 d1\n100 100 m 600 100 l 350 600 l f', { compress: false });
    const procDiag = b.addStream('', '600 0 0 0 700 700 d1\n80 80 m 600 600 l 40 0 d0', { compress: false });
    const encObj = b.add('<< /Type /Encoding /Differences [ 65 /g_box 66 /g_tri 67 /g_diag ] >>');
    const charProcs = b.add(`<< /g_box ${procBox} 0 R /g_tri ${procTri} 0 R /g_diag ${procDiag} 0 R >>`);
    const toUni = b.addStream('',
      '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n' +
      '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n' +
      '1 begincodespacerange\n<00> <FF>\nendcodespacerange\n' +
      '3 beginbfchar\n<41> <0041>\n<42> <0042>\n<43> <0043>\nendbfchar\nendcmap\nend\nend\n',
      { compress: false });
    const font = b.add(
      `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 750 750] ` +
      `/FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 65 /LastChar 67 ` +
      `/Widths [600 600 600] /Encoding ${encObj} 0 R /CharProcs ${charProcs} 0 R ` +
      `/ToUnicode ${toUni} 0 R >>`
    );
    const content = textLines([{ font: 'F1', size: 36, ops: tjLiteral([65, 66, 67]) }]);
    emit({
      id: '12-type3-font',
      category: 'type3',
      fontType: 'Type3 (user-defined)', subtype: 'Type3', baseFont: '(inline CharProcs)',
      encoding: '/Differences -> CharProcs', embedded: true, hasToUnicode: true, extractable: true,
      expectedText: 'ABC',
      notes: 'Type3 glyphs are content-stream procedures (box/triangle/diagonal). Codes 65-67 map to them via /Differences; /ToUnicode supplies A/B/C for extraction.',
    }, finalize(b, `/F1 ${font} 0 R`, content));
  }

  // 13 FlateDecode-compressed content stream
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Helvetica', 'WinAnsiEncoding');
    const bytes = enc.encodeSimple('Compressed content stream café ©', enc.WINANSI_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '13-flate-content-stream',
      category: 'stream-filter',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Helvetica',
      encoding: 'WinAnsiEncoding', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: 'Compressed content stream café ©',
      notes: 'Same text as 01 but the page content stream is /FlateDecode-compressed; exercises the stream-decode path before any text parsing.',
    }, finalize(b, `/F1 ${f} 0 R`, content, { compress: true }));
  }

  // 14 Embedded TrueType simple font, WinAnsiEncoding
  {
    const b = new PDFBuilder();
    const f = embeddedTrueTypeFont(b, 'WinAnsiEncoding', enc.WINANSI_HIGH);
    const bytes = enc.encodeSimple(richWin, enc.WINANSI_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '14-truetype-embedded-winansi',
      category: 'embedded-truetype',
      fontType: 'TrueType (embedded)', subtype: 'TrueType', baseFont: 'AAAAAA+LiberationSans',
      encoding: 'WinAnsiEncoding', embedded: true, hasToUnicode: false, extractable: true,
      expectedText: richWin,
      notes: 'Full LiberationSans embedded as FontFile2 with computed Widths. Code->glyph resolves via WinAnsi name -> (3,1) cmap.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 15 Embedded TrueType simple font, MacRomanEncoding
  {
    const b = new PDFBuilder();
    const f = embeddedTrueTypeFont(b, 'MacRomanEncoding', enc.MACROMAN_HIGH);
    const bytes = enc.encodeSimple(richMac, enc.MACROMAN_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '15-truetype-embedded-macroman',
      category: 'embedded-truetype',
      fontType: 'TrueType (embedded)', subtype: 'TrueType', baseFont: 'AAAAAA+LiberationSans',
      encoding: 'MacRomanEncoding', embedded: true, hasToUnicode: false, extractable: true,
      expectedText: richMac,
      notes: 'Embedded TrueType with MacRoman code points; same glyphs as 14 but different byte values.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 16 Type0 / CIDFontType2, Identity-H, with ToUnicode
  {
    const text = 'Identity-H CID café — ©2026 ﬁ ﬂ';
    const b = new PDFBuilder();
    const f = type0Font(b, text, { vertical: false, withToUnicode: true });
    const { bytes } = gidBytes(text);
    const content = textLines([{ font: 'F1', ops: tjHex(bytes) }]);
    emit({
      id: '16-type0-identity-h',
      category: 'composite-cid',
      fontType: 'Type0 / CIDFontType2 (embedded)', subtype: 'Type0', baseFont: 'AAAAAA+LiberationSans',
      encoding: 'Identity-H (2-byte CID)', embedded: true, hasToUnicode: true, extractable: true,
      expectedText: text,
      notes: 'Composite font: content is 2-byte glyph IDs (Identity-H, CIDToGIDMap=Identity). Text recovery relies on the /ToUnicode CMap.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 17 Type0 Identity-H, NO ToUnicode (extraction-hard)
  {
    const text = 'No ToUnicode: glyph IDs only';
    const b = new PDFBuilder();
    const f = type0Font(b, text, { vertical: false, withToUnicode: false });
    const { bytes } = gidBytes(text);
    const content = textLines([{ font: 'F1', ops: tjHex(bytes) }]);
    emit({
      id: '17-type0-identity-h-no-tounicode',
      category: 'composite-cid',
      fontType: 'Type0 / CIDFontType2 (embedded)', subtype: 'Type0', baseFont: 'AAAAAA+LiberationSans',
      encoding: 'Identity-H (2-byte CID)', embedded: true, hasToUnicode: false, extractable: false,
      expectedText: text,
      notes: 'Identity-H with NO /ToUnicode. Renders correctly but text cannot be recovered without reverse-mapping GIDs through the embedded cmap — a known extraction failure case.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 18 Type0 Identity-V (vertical writing), with ToUnicode
  {
    const text = 'Vertical';
    const b = new PDFBuilder();
    const f = type0Font(b, text, { vertical: true, withToUnicode: true });
    const { bytes } = gidBytes(text);
    const content = textLines([{ font: 'F1', size: 24, ops: tjHex(bytes) }]);
    emit({
      id: '18-type0-identity-v-vertical',
      category: 'composite-cid',
      fontType: 'Type0 / CIDFontType2 (embedded)', subtype: 'Type0', baseFont: 'AAAAAA+LiberationSans',
      encoding: 'Identity-V (vertical, 2-byte CID)', embedded: true, hasToUnicode: true, extractable: true,
      expectedText: text,
      notes: 'Vertical writing mode (Identity-V) with DW2. Glyphs stack top-to-bottom; exercises vertical-metrics handling.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 19 Mixed encodings on a single page
  {
    const b = new PDFBuilder();
    const fHelv = base14Font(b, 'Helvetica', 'WinAnsiEncoding');
    const fSym = base14Font(b, 'Symbol', null);
    const fTT = embeddedTrueTypeFont(b, 'WinAnsiEncoding', enc.WINANSI_HIGH);
    const cidText = 'CID: Identity-H ©';
    const fType0 = type0Font(b, cidText, { withToUnicode: true });
    const symCodes = [0x53, 0x70, 0x57]; // Sigma pi Omega
    const content = textLines([
      { font: 'FH', ops: tjLiteral(enc.encodeSimple('WinAnsi Type1 café ©', enc.WINANSI_HIGH)) },
      { font: 'FS', ops: tjLiteral(symCodes) },
      { font: 'FT', ops: tjLiteral(enc.encodeSimple('Embedded TrueType – résumé', enc.WINANSI_HIGH)) },
      { font: 'F0', ops: tjHex(gidBytes(cidText).bytes) },
    ]);
    emit({
      id: '19-mixed-encodings-page',
      category: 'mixed',
      fontType: 'Type1 + Symbol + TrueType + Type0', subtype: 'mixed',
      baseFont: 'Helvetica/Symbol/LiberationSans', encoding: 'WinAnsi + Symbol-builtin + Identity-H',
      embedded: true, hasToUnicode: true, extractable: true,
      expectedText: 'WinAnsi Type1 café ©\n' + symCodes.map((c) => enc.SYMBOL_CODE_TO_UNICODE[c]).join('') +
        '\nEmbedded TrueType – résumé\n' + cidText,
      notes: 'One page mixing four font/encoding kinds (base-14 WinAnsi, Symbol built-in, embedded TrueType, Type0 Identity-H) — realistic multi-encoding document.',
    }, finalize(b, `/FH ${fHelv} 0 R /FS ${fSym} 0 R /FT ${fTT} 0 R /F0 ${fType0} 0 R`, content));
  }

  // 20 Embedded CFF/OpenType, simple font (FontFile3 /OpenType)
  {
    const b = new PDFBuilder();
    const f = openTypeSimpleFont(b, 'WinAnsiEncoding', enc.WINANSI_HIGH);
    const bytes = enc.encodeSimple(richWin, enc.WINANSI_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '20-opentype-cff-simple',
      category: 'embedded-cff',
      fontType: 'Type1/CFF in OpenType (embedded)', subtype: 'Type1', baseFont: 'BCDEEE+NimbusSans',
      encoding: 'WinAnsiEncoding', embedded: true, hasToUnicode: false, extractable: true,
      expectedText: richWin,
      notes: 'CFF (PostScript-outline) font wrapped in an OpenType sfnt, embedded as FontFile3 /Subtype /OpenType. Simple single-byte font.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 21 Embedded CFF, Type0 / CIDFontType0, Identity-H + ToUnicode
  {
    const text = 'CIDFontType0 CFF café ©';
    const b = new PDFBuilder();
    const { font, bytes } = cidType0CFFFont(b, text);
    const content = textLines([{ font: 'F1', ops: tjHex(bytes) }]);
    emit({
      id: '21-opentype-cff-type0',
      category: 'composite-cid',
      fontType: 'Type0 / CIDFontType0 (CFF, embedded)', subtype: 'Type0', baseFont: 'BCDEEE+NimbusSans',
      encoding: 'Identity-H (2-byte CID)', embedded: true, hasToUnicode: true, extractable: true,
      expectedText: text,
      notes: 'Composite font with a CIDFontType0 (CFF) descendant, embedded via FontFile3 /OpenType. The CFF path of the Type0 family (vs CIDFontType2 TrueType in case 16).',
    }, finalize(b, `/F1 ${font} 0 R`, content));
  }

  // 22 Embedded legacy Type1 program (/FontFile, from PFB)
  {
    const text = 'Embedded Type1 (FontFile) program';
    const b = new PDFBuilder();
    const f = type1EmbeddedFont(b, 'WinAnsiEncoding', enc.WINANSI_HIGH);
    const bytes = enc.encodeSimple(text, enc.WINANSI_HIGH);
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '22-type1-embedded-pfb',
      category: 'embedded-type1',
      fontType: 'Type1 (embedded program)', subtype: 'Type1', baseFont: 'CDEEFF+Lato-Regular',
      encoding: 'WinAnsiEncoding', embedded: true, hasToUnicode: false, extractable: true,
      expectedText: text,
      notes: 'Classic Type1 font program embedded as /FontFile with Length1/2/3 (clear/eexec/trailer), converted from a PFB. Widths array is nominal.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 23 Symbolic embedded TrueType (no /Encoding, font cmap drives mapping)
  {
    const text = 'Symbolic TrueType no Encoding 123';
    const b = new PDFBuilder();
    const f = symbolicTrueTypeFont(b);
    const bytes = [];
    for (const ch of text) bytes.push(ch.charCodeAt(0));
    const content = textLines([{ font: 'F1', ops: tjLiteral(bytes) }]);
    emit({
      id: '23-truetype-symbolic-no-encoding',
      category: 'embedded-truetype',
      fontType: 'TrueType (embedded, symbolic)', subtype: 'TrueType', baseFont: 'SYMBOL+LiberationSans',
      encoding: '(none — symbolic, font cmap)', embedded: true, hasToUnicode: false, extractable: true,
      expectedText: text,
      notes: 'Symbolic flag set, NO /Encoding: byte codes are looked up directly in the embedded font cmap ((1,0)/(3,0)) with no glyph-name step. Common in office exports.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 24 MacExpertEncoding
  {
    const b = new PDFBuilder();
    const f = base14Font(b, 'Times-Roman', 'MacExpertEncoding');
    const bytes = [0x41, 0x42, 0x43, 0x44, 0x61, 0x62]; // expert-set slots
    const content = textLines([{ font: 'F1', size: 24, ops: tjLiteral(bytes) }]);
    emit({
      id: '24-macexpert-encoding',
      category: 'simple-font',
      fontType: 'Type1 (base-14)', subtype: 'Type1', baseFont: 'Times-Roman',
      encoding: 'MacExpertEncoding', embedded: false, hasToUnicode: false, extractable: false,
      expectedText: '(expert-set glyphs; not plain text)',
      notes: 'Rare MacExpertEncoding (small caps, old-style figures, fractions). Most fonts lack expert glyphs so this exercises the encoding-name path more than visible output.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 25 CJK predefined CMap: UniGB-UCS2-H (Simplified Chinese, Adobe-GB1)
  {
    const text = '汉字编码测试';
    const b = new PDFBuilder();
    const f = cjkPredefinedFont(b, { cmap: 'UniGB-UCS2-H', registry: 'Adobe', ordering: 'GB1', supplement: 2, baseFont: 'STSong-Light' });
    const content = textLines([{ font: 'F1', size: 24, ops: tjHex(ucs2beBytes(text)) }]);
    emit({
      id: '25-cjk-unigb-ucs2-h',
      category: 'cjk-cmap',
      fontType: 'Type0 / CIDFontType2 (non-embedded)', subtype: 'Type0', baseFont: 'STSong-Light',
      encoding: 'UniGB-UCS2-H (Adobe-GB1)', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: text,
      notes: 'Predefined CJK CMap for Simplified Chinese. 2-byte codes = BMP UTF-16BE; viewer decodes via the named CMap + Adobe-GB1 ordering (substitute font if unavailable).',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 26 CJK predefined CMap: UniJIS-UCS2-H (Japanese, Adobe-Japan1)
  {
    const text = '日本語の符号化';
    const b = new PDFBuilder();
    const f = cjkPredefinedFont(b, { cmap: 'UniJIS-UCS2-H', registry: 'Adobe', ordering: 'Japan1', supplement: 6, baseFont: 'HeiseiMin-W3' });
    const content = textLines([{ font: 'F1', size: 24, ops: tjHex(ucs2beBytes(text)) }]);
    emit({
      id: '26-cjk-unijis-ucs2-h',
      category: 'cjk-cmap',
      fontType: 'Type0 / CIDFontType2 (non-embedded)', subtype: 'Type0', baseFont: 'HeiseiMin-W3',
      encoding: 'UniJIS-UCS2-H (Adobe-Japan1)', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: text,
      notes: 'Predefined CJK CMap for Japanese (Adobe-Japan1). Same UCS-2 byte scheme, different character collection.',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  // 27 CJK predefined CMap: UniKS-UCS2-H (Korean, Adobe-Korea1)
  {
    const text = '한국어 부호화';
    const b = new PDFBuilder();
    const f = cjkPredefinedFont(b, { cmap: 'UniKS-UCS2-H', registry: 'Adobe', ordering: 'Korea1', supplement: 1, baseFont: 'HYSMyeongJo-Medium' });
    const content = textLines([{ font: 'F1', size: 24, ops: tjHex(ucs2beBytes(text)) }]);
    emit({
      id: '27-cjk-uniks-ucs2-h',
      category: 'cjk-cmap',
      fontType: 'Type0 / CIDFontType2 (non-embedded)', subtype: 'Type0', baseFont: 'HYSMyeongJo-Medium',
      encoding: 'UniKS-UCS2-H (Adobe-Korea1)', embedded: false, hasToUnicode: false, extractable: true,
      expectedText: text,
      notes: 'Predefined CJK CMap for Korean (Adobe-Korea1). Completes the UCS-2 predefined-CMap set (GB1/Japan1/Korea1).',
    }, finalize(b, `/F1 ${f} 0 R`, content));
  }

  fs.writeFileSync(
    path.join(__dirname, 'manifest.json'),
    JSON.stringify({ generated: new Date().toISOString(), font: 'LiberationSans-Regular.ttf', count: manifest.length, cases: manifest }, null, 2)
  );
  console.log(`\nWrote ${manifest.length} PDFs + manifest.json to ${OUT_DIR}`);
}

run();
