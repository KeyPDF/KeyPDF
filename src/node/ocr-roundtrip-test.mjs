// OCR ROUND-TRIP ground-truth test (Tim's design):
//   digital PDF → pdftotext (reference words)
//              → gs flatten (image-only "scan")
//              → KeyPDF OCR Text (invisible selectable layer) → saved bytes
//              → pdftotext on the output
//   → word-level comparison: merged words (concatenations of consecutive
//     reference words), split words, missing words, accuracy.
//
//   node src/node/ocr-roundtrip-test.mjs <pdf> [pageIndex=0] [--dpi=200] [--keep]
//
// Requires: dev server on :8000, pdftotext, gs, puppeteer.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const raw = process.argv.slice(2);
const flags = raw.filter(a => a.startsWith('--'));
const inputFile = raw.find(a => !a.startsWith('--'));
const pageIndex = Number(raw.filter(a => !a.startsWith('--'))[1] || 0);
const dpi = Number((flags.find(f => f.startsWith('--dpi=')) || '').split('=')[1] || 200);
if (!inputFile || !existsSync(inputFile)) {
  console.error('usage: node src/node/ocr-roundtrip-test.mjs <pdf> [pageIndex] [--dpi=200]');
  process.exit(2);
}

const stem = basename(inputFile).replace(/[^A-Za-z0-9._-]+/g, '-');
const flatPdf = join(tmpdir(), `roundtrip-${stem}-p${pageIndex + 1}-flat.pdf`);
const outPdf = join(tmpdir(), `roundtrip-${stem}-p${pageIndex + 1}-ocr.pdf`);

// 1. Reference text of the chosen page.
const refText = execFileSync('pdftotext', ['-f', String(pageIndex + 1), '-l', String(pageIndex + 1), inputFile, '-'], { encoding: 'utf8' });
const refWords = refText.split(/\s+/).filter(Boolean);

// 2. Flatten to an image-only PDF (what a scanner produces).
execFileSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfimage24', `-r${dpi}`,
  `-dFirstPage=${pageIndex + 1}`, `-dLastPage=${pageIndex + 1}`, `-sOutputFile=${flatPdf}`, inputFile]);
console.log(`flattened page ${pageIndex + 1} @${dpi}dpi -> ${flatPdf}`);

// 3. OCR Text in the app, then export the saved bytes.
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 1000, deviceScaleFactor: 2 });
  page.on('pageerror', e => console.error('PAGEERR:', e.message.slice(0, 160)));
  page.on('console', m => { const t = m.text(); if (/PaddleOCR.*(using|recognized)|OCR Text/.test(t)) console.log('[app]', t.slice(0, 110)); });
  await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'roundtrip.pdf');
  }, readFileSync(flatPdf).toString('base64'));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 3000));
  await page.evaluate(() => { document.querySelector('.cat-item[data-cat="ocr"]').click(); });
  await new Promise(r => setTimeout(r, 400));
  await page.evaluate(() => { document.getElementById('ocrTextRunBtn').click(); });
  await page.waitForFunction(() => /Done|failed|already|no text/i.test(document.getElementById('ocrTextStatus')?.textContent || ''), { timeout: 420000 });
  const status = await page.evaluate(() => document.getElementById('ocrTextStatus').textContent);
  console.log('[app] status:', status.slice(0, 90));
  await new Promise(r => setTimeout(r, 2500));
  const saved = await page.evaluate(async () => {
    const bytes = await window.__pdfExportBytes();
    let b64 = ''; const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(b64);
  });
  writeFileSync(outPdf, Buffer.from(saved, 'base64'));
  console.log('saved ->', outPdf);
} finally {
  await browser.close();
}

// 4. Extract the OCR'd text and compare word lists.
const outText = execFileSync('pdftotext', [outPdf, '-'], { encoding: 'utf8' });
const outWords = outText.split(/\s+/).filter(Boolean);

const norm = (w) => w.normalize('NFKC');
const refSet = new Map();
refWords.forEach(w => refSet.set(norm(w), (refSet.get(norm(w)) || 0) + 1));

// merged = an output token that equals the concatenation of 2+ consecutive
// reference words (case-sensitive containment scan over the reference stream)
const refJoined = refWords.map(norm);
const merges = [];
for (const w of outWords) {
  const nw = norm(w);
  if (refSet.has(nw)) continue;
  for (let i = 0; i < refJoined.length - 1; i++) {
    let acc = refJoined[i];
    for (let j = i + 1; j < Math.min(refJoined.length, i + 5); j++) {
      acc += refJoined[j];
      if (acc === nw) { merges.push({ token: w, of: refWords.slice(i, j + 1) }); i = refJoined.length; break; }
      if (acc.length > nw.length) break;
    }
  }
}

let matched = 0;
const refCount = new Map(refSet);
for (const w of outWords) {
  const nw = norm(w);
  const c = refCount.get(nw) || 0;
  if (c > 0) { matched++; refCount.set(nw, c - 1); }
}

console.log('\n===== ROUND-TRIP REPORT =====');
console.log(`reference words: ${refWords.length} | output words: ${outWords.length}`);
console.log(`exact word matches: ${matched} (${Math.round(1000 * matched / Math.max(1, refWords.length)) / 10}% of reference)`);
console.log(`MERGED tokens: ${merges.length}`);
merges.slice(0, 15).forEach(m => console.log(`  "${m.token}"  <=  [${m.of.join(' | ')}]`));
if (merges.length > 15) console.log(`  ... and ${merges.length - 15} more`);
const missing = [...refCount.entries()].filter(([, c]) => c > 0);
console.log(`unmatched reference words: ${missing.reduce((a, [, c]) => a + c, 0)}`);
console.log(`sample unmatched: ${missing.slice(0, 12).map(([w]) => w).join(', ')}`);
