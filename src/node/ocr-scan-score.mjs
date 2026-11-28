// Score OCR quality of a SCAN against a hand-made reference transcript.
//   node src/node/ocr-scan-score.mjs <scan.pdf> <reference.txt>
// Runs the app's OCR Text on page 1, extracts the saved text layer, and
// reports word accuracy + merge/split/misread counts vs the reference.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const [pdf, refFile] = process.argv.slice(2);
if (!pdf || !refFile) { console.error('usage: ocr-scan-score.mjs <scan.pdf> <reference.txt>'); process.exit(2); }
const refWords = readFileSync(refFile, 'utf8').split(/\s+/).filter(Boolean);

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
let outPdf = '/tmp/scan-score-out.pdf';
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 1000, deviceScaleFactor: 2 });
  await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'scan.pdf');
  }, readFileSync(pdf).toString('base64'));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 3000));
  await page.evaluate(() => { document.querySelector('.cat-item[data-cat="ocr"]').click(); });
  await new Promise(r => setTimeout(r, 400));
  await page.evaluate(() => document.getElementById('ocrTextRunBtn').click());
  await page.waitForFunction(() => /Done|failed|already|no text/i.test(document.getElementById('ocrTextStatus')?.textContent || ''), { timeout: 450000 });
  console.log('[app]', await page.evaluate(() => document.getElementById('ocrTextStatus').textContent.slice(0, 70)));
  await new Promise(r => setTimeout(r, 2500));
  const saved = await page.evaluate(async () => {
    const bytes = await window.__pdfExportBytes();
    let b64 = ''; const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(b64);
  });
  writeFileSync(outPdf, Buffer.from(saved, 'base64'));
} finally { await browser.close(); }

const outWords = execFileSync('pdftotext', [outPdf, '-'], { encoding: 'utf8' }).split(/\s+/).filter(Boolean);
const norm = (w) => w.normalize('NFKC');
const refN = refWords.map(norm);
const refCount = new Map();
refN.forEach(w => refCount.set(w, (refCount.get(w) || 0) + 1));
let matched = 0;
const merges = [], splits = [];
const left = new Map(refCount);
for (const w of outWords) {
  const nw = norm(w);
  const c = left.get(nw) || 0;
  if (c > 0) { matched++; left.set(nw, c - 1); continue; }
  // merged = concatenation of 2-4 consecutive reference words
  for (let i = 0; i < refN.length - 1; i++) {
    let acc = refN[i];
    for (let j = i + 1; j < Math.min(refN.length, i + 4); j++) {
      acc += refN[j];
      if (acc === nw) { merges.push({ token: w, of: refWords.slice(i, j + 1).join(' ') }); i = refN.length; break; }
      if (acc.length > nw.length) break;
    }
  }
}
// splits: consecutive output tokens that concatenate to one reference word
for (let i = 0; i < outWords.length - 1; i++) {
  let acc = norm(outWords[i]);
  for (let j = i + 1; j < Math.min(outWords.length, i + 3); j++) {
    acc += norm(outWords[j]);
    if (refCount.has(acc) && !refCount.has(norm(outWords[i])) ) { splits.push(outWords.slice(i, j + 1).join('|') + ' => ' + acc); i = j; break; }
    if (acc.length > 24) break;
  }
}
console.log('\n===== SCAN SCORE =====');
console.log(`reference words: ${refWords.length} | output words: ${outWords.length}`);
console.log(`exact matches: ${matched} (${Math.round(1000 * matched / refWords.length) / 10}%)`);
console.log(`MERGED: ${merges.length}`); merges.slice(0, 10).forEach(m => console.log(`  "${m.token}" <= [${m.of}]`));
console.log(`SPLIT: ${splits.length}`); splits.slice(0, 12).forEach(s => console.log('  ' + s));
const missing = [...left.entries()].filter(([, c]) => c > 0).flatMap(([w, c]) => Array(c).fill(w));
console.log(`unmatched reference words: ${missing.length}`);
console.log('sample:', missing.slice(0, 25).join(', '));
