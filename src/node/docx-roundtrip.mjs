// Full DOCX round-trip harness (Tim's flow):
//   original.docx -> [KeyPDF import] -> .pdf -> [KeyPDF export] -> roundtrip.docx
// then convert BOTH docx through LibreOffice to text and compare word coverage.
//   node src/node/docx-roundtrip.mjs [nameFilter]
// Round-tripped files land in /tmp/docxbench/rt/.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, basename } from 'node:path';

const FIXDIR = '/tmp/docx-benchmark/fixtures';
const REFDIR = '/tmp/docxbench/ref';
const RTDIR = '/tmp/docxbench/rt';
mkdirSync(RTDIR, { recursive: true });
const filter = process.argv[2] || '';

const fixtures = [];
const walk = (d) => readdirSync(d, { withFileTypes: true }).forEach(e => {
  const p = join(d, e.name);
  if (e.isDirectory()) walk(p);
  else if (e.name.endsWith('.docx') && p.includes(filter)) fixtures.push(p);
});
walk(FIXDIR);

const wordsOf = (txt) => txt.toLowerCase().split(/[^a-z0-9']+/).filter(w => w.length > 1);
const pdfText = (pdf) => execFileSync('pdftotext', [pdf, '-'], { encoding: 'utf8' });

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
const page = await browser.newPage();
page.on('pageerror', e => console.log('  PAGEERR:', e.message.slice(0, 120)));
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__docxToPdf === 'function' && typeof window.__pdfToDocx === 'function', { timeout: 30000 });

const rows = [];
for (const fx of fixtures) {
  const name = basename(fx, '.docx');
  process.stdout.write(name + ' ... ');
  let status = 'ok', coverage = 0;
  try {
    const rtB64 = await page.evaluate(async (db64, nm) => {
      const bin = atob(db64); const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], nm + '.docx');
      const pdf = await window.__docxToPdf(file);
      await window.__pdfLoadBytes(pdf, nm + '.pdf');
      await new Promise(r => setTimeout(r, 1500));
      const docx = await window.__pdfToDocx();
      let s = ''; for (let i = 0; i < docx.length; i += 0x8000) s += String.fromCharCode.apply(null, docx.subarray(i, i + 0x8000));
      return btoa(s);
    }, readFileSync(fx).toString('base64'), name);
    const rtPath = join(RTDIR, name + '.docx');
    writeFileSync(rtPath, Buffer.from(rtB64, 'base64'));
    // LibreOffice-render the round-tripped docx and compare text vs original ref
    execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', RTDIR, rtPath], { timeout: 120000 });
    const refWords = wordsOf(pdfText(join(REFDIR, name + '.pdf')));
    const rtWords = wordsOf(pdfText(join(RTDIR, name + '.pdf')));
    const bag = new Map();
    rtWords.forEach(w => bag.set(w, (bag.get(w) || 0) + 1));
    let hit = 0;
    refWords.forEach(w => { const c = bag.get(w) || 0; if (c > 0) { hit++; bag.set(w, c - 1); } });
    coverage = refWords.length ? Math.round(1000 * hit / refWords.length) / 10 : 0;
  } catch (e) { status = 'ERR: ' + String(e.message).slice(0, 90); }
  rows.push({ name, status, coverage });
  console.log(status === 'ok' ? 'round-trip coverage ' + coverage + '%' : status);
}
await browser.close();
console.log('\n== ROUND-TRIP SUMMARY (worst first) ==');
rows.sort((a, b) => (a.status !== 'ok' ? -1 : b.status !== 'ok' ? 1 : a.coverage - b.coverage));
rows.forEach(r => console.log(`${r.coverage}%\t${r.name}\t${r.status !== 'ok' ? r.status : ''}`));
