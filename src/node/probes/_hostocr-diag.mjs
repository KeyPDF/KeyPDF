// Diagnose OCR on the for-host build: console/pageerror capture + engine state.
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const base = process.argv[2] || 'http://localhost:8077';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
try {
  const page = await browser.newPage();
  const logs = [];
  page.on('console', m => logs.push(m.type() + ': ' + m.text().slice(0, 200)));
  page.on('pageerror', e => logs.push('PAGEERROR: ' + String(e).slice(0, 300)));
  page.on('requestfailed', r => logs.push('REQFAIL: ' + r.url() + ' ' + (r.failure() || {}).errorText));
  page.on('response', r => { if (r.status() >= 400) logs.push('HTTP' + r.status() + ': ' + r.url()); });
  await page.goto(base + '/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const b64 = readFileSync('/tmp/tut01-clean.pdf').toString('base64');
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'scan.pdf');
  }, b64);
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 2500));
  await page.evaluate(() => { window.__KP_GROUP_DEBUG = true; window.__pdfJsonPageEditor.enter().catch(e => { window.__kpEnterErr = String(e); }); });
  // poll state every 10s for up to 120s
  for (let t = 0; t < 12; t++) {
    await new Promise(r => setTimeout(r, 10000));
    const st = await page.evaluate(() => ({
      boxes: document.querySelectorAll('.json-page-host .json-edit-textbox').length,
      paddle: !!window.__pdfOcrPaddle,
      paddleReady: window.__pdfOcrPaddle && window.__pdfOcrPaddle.__ready !== undefined ? String(window.__pdfOcrPaddle.__ready) : 'n/a',
      tess: !!window.Tesseract,
      enterErr: window.__kpEnterErr || null,
      host: !!document.querySelector('.json-page-host')
    }));
    console.log('t=' + (t + 1) * 10 + 's', JSON.stringify(st));
    if (st.boxes > 0 || st.enterErr) break;
  }
  console.log('--- logs (last 40) ---');
  logs.slice(-40).forEach(l => console.log(l));
} finally { await browser.close(); }
