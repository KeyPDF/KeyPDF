// DOCX import benchmark: run every fixture through window.__docxToPdf and
// score the result against a LibreOffice reference conversion.
//   node src/node/docx-bench.mjs [nameFilter]
// Outputs per file: convert ok/err, page counts, word coverage (fraction of
// reference words present in the imported PDF's text), and saves the imported
// PDFs to /tmp/docxbench/out/ for visual inspection.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, basename } from 'node:path';

const FIXDIR = '/tmp/docx-benchmark/fixtures';
const REFDIR = '/tmp/docxbench/ref';
const OUTDIR = '/tmp/docxbench/out';
mkdirSync(OUTDIR, { recursive: true });
const filter = process.argv[2] || '';

const fixtures = [];
const walk = (d) => readdirSync(d, { withFileTypes: true }).forEach(e => {
  const p = join(d, e.name);
  if (e.isDirectory()) walk(p);
  else if (e.name.endsWith('.docx') && p.includes(filter)) fixtures.push(p);
});
walk(FIXDIR);

const wordSet = (txt) => txt.toLowerCase().split(/[^a-z0-9']+/).filter(w => w.length > 1);
const pageCount = (pdf) => {
  try { return parseInt(execFileSync('pdfinfo', [pdf], { encoding: 'utf8' }).match(/Pages:\s+(\d+)/)[1], 10); }
  catch { return -1; }
};

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
const page = await browser.newPage();
page.on('pageerror', e => console.log('  PAGEERR:', e.message.slice(0, 140)));
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__docxToPdf === 'function', { timeout: 30000 });

const rows = [];
for (const fx of fixtures) {
  const name = basename(fx, '.docx');
  const refPdf = join(REFDIR, name + '.pdf');
  const outPdf = join(OUTDIR, name + '.pdf');
  process.stdout.write(name + ' ... ');
  let status = 'ok', words = 0, refWords = 0, coverage = 0, pages = -1, refPages = pageCount(refPdf);
  try {
    const b64 = await page.evaluate(async (db64, nm) => {
      const bin = atob(db64); const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], nm + '.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
      const pdf = await window.__docxToPdf(file);
      let s = ''; for (let i = 0; i < pdf.length; i += 0x8000) s += String.fromCharCode.apply(null, pdf.subarray(i, i + 0x8000));
      return btoa(s);
    }, readFileSync(fx).toString('base64'), name);
    writeFileSync(outPdf, Buffer.from(b64, 'base64'));
    pages = pageCount(outPdf);
    const refTxt = execFileSync('pdftotext', [refPdf, '-'], { encoding: 'utf8' });
    const outTxt = execFileSync('pdftotext', [outPdf, '-'], { encoding: 'utf8' });
    const ref = wordSet(refTxt), out = wordSet(outTxt);
    refWords = ref.length; words = out.length;
    const bag = new Map();
    out.forEach(w => bag.set(w, (bag.get(w) || 0) + 1));
    let hit = 0;
    ref.forEach(w => { const c = bag.get(w) || 0; if (c > 0) { hit++; bag.set(w, c - 1); } });
    coverage = refWords ? hit / refWords : 0;
  } catch (e) {
    status = 'ERR: ' + String(e.message).slice(0, 90);
  }
  const row = { name, status, refPages, pages, refWords, words, coverage: Math.round(coverage * 1000) / 10 };
  rows.push(row);
  console.log(status === 'ok'
    ? `pages ${pages}/${refPages}  words ${words}/${refWords}  coverage ${row.coverage}%`
    : status);
}
await browser.close();
console.log('\n== SUMMARY (worst first) ==');
rows.sort((a, b) => (a.status !== 'ok' ? -1 : b.status !== 'ok' ? 1 : a.coverage - b.coverage));
rows.forEach(r => console.log(`${r.coverage}%\tpages ${r.pages}/${r.refPages}\t${r.name}\t${r.status !== 'ok' ? r.status : ''}`));
