// E2E: toggle the Protect-pane PDF/A + PDF/UA buttons, click Save, capture the
// downloaded bytes, validate with veraPDF against BOTH profiles.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const input = process.argv[2] || '/home/tim/Downloads/basic pdfs for edit/google docs/Brochure.pdf';
const outPdf = '/tmp/pdfa-ui-e2e.pdf';

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
try {
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 140)));
  page.on('dialog', d => d.accept());
  await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function' && window.__pdfArchival, { timeout: 30000 });
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'ui-e2e.pdf');
  }, readFileSync(input).toString('base64'));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 2500));
  // capture the archival pass output — the exact bytes handed to delivery
  await page.evaluate(() => {
    const orig = window.__pdfArchival.makeArchival;
    window.__pdfArchival.makeArchival = async function (bytes, opts) {
      const out = await orig.call(this, bytes, opts);
      window.__archOut = out;
      window.__archOpts = opts;
      return out;
    };
  });
  // toggle via the actual Protect pane buttons
  const toggled = await page.evaluate(() => {
    document.querySelector('.cat-item[data-cat="protect"]').click();
    const a = document.querySelector('.cat-pane[data-cat="protect"] [data-pdf-action="toggle-pdfa"]');
    const u = document.querySelector('.cat-pane[data-cat="protect"] [data-pdf-action="toggle-pdfua"]');
    if (!a || !u) return 'buttons missing';
    a.click(); u.click();
    return { pdfa: !!window.__KEYPDF_PDFA, pdfua: !!window.__KEYPDF_PDFUA, activeA: a.classList.contains('active'), activeU: u.classList.contains('active') };
  });
  console.log('toggles:', JSON.stringify(toggled));
  await page.evaluate(() => { const b = document.getElementById('savePdfBtn'); b.style.display = ''; b.click(); });
  await page.waitForFunction(() => window.__archOut, { timeout: 180000 });
  console.log('archival opts from UI:', JSON.stringify(await page.evaluate(() => window.__archOpts)));
  const b64 = await page.evaluate(() => {
    const u8 = window.__archOut;
    let s = ''; const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    return btoa(s);
  });
  writeFileSync(outPdf, Buffer.from(b64, 'base64'));
  console.log('captured save ->', outPdf);
} finally { await browser.close(); }

for (const prof of ['2b', 'ua1']) {
  let out;
  try { out = execFileSync('/home/tim/verapdf/verapdf', ['-f', prof, '--format', 'text', outPdf], { encoding: 'utf8' }); }
  catch (e) { out = String(e.stdout || e.message); }
  console.log(prof + ':', out.trim().split('\n')[0]);
}
