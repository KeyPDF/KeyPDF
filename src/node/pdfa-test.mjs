// PDF/A + PDF/UA end-to-end test: load a PDF in the app, run the archival
// finishing pass on its export bytes, then validate with veraPDF.
//   node src/node/pdfa-test.mjs <pdf> [--ua] [--flavour=2b]
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const raw = process.argv.slice(2);
const input = raw.find(a => !a.startsWith('--'));
const ua = raw.includes('--ua');
const flavour = (raw.find(a => a.startsWith('--flavour=')) || '--flavour=2b').split('=')[1];
const outPdf = `/tmp/pdfa-out-${ua ? 'ua' : flavour}.pdf`;

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
try {
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 160)));
  page.on('console', m => { const t = m.text(); if (/Archival|error|Error/.test(t) && !/Failed to load/.test(t)) console.log('[app]', t.slice(0, 130)); });
  await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function' && window.__pdfArchival, { timeout: 30000 });
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'in.pdf');
  }, readFileSync(input).toString('base64'));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 2500));
  const result = await page.evaluate(async (uaFlag, flav) => {
    const bytes = await window.__pdfExportBytes();
    const out = await window.__pdfArchival.makeArchival(bytes, {
      pdfa: flav.toUpperCase(), pdfua: uaFlag, title: 'KeyPDF Test Document', lang: 'en-US'
    });
    let b64 = ''; const chunk = 0x8000;
    for (let i = 0; i < out.length; i += chunk) b64 += String.fromCharCode.apply(null, out.subarray(i, i + chunk));
    return btoa(b64);
  }, ua, flavour);
  writeFileSync(outPdf, Buffer.from(result, 'base64'));
  console.log('archival output ->', outPdf);
} finally { await browser.close(); }

const profile = ua ? 'ua1' : flavour;
let veraOut;
try {
  veraOut = execFileSync('/home/tim/verapdf/verapdf', ['-f', profile, '--format', 'json', outPdf], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
} catch (e) { veraOut = String(e.stdout || ''); }
const rep = JSON.parse(veraOut);
const res = rep.report.jobs[0].validationResult[0];
console.log(`\nveraPDF ${profile}: ${res.compliant ? 'PASS ✓' : 'FAIL'}`);
const rules = res.details?.ruleSummaries || [];
rules.forEach(r => console.log(`- ${r.clause} (${r.failedChecks}x): ${r.description.slice(0, 110)}`));
