import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(bytes, 'png.pdf');
}, readFileSync('/tmp/pngtext.pdf').toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 400000, polling: 2000 });
await new Promise(r => setTimeout(r, 5000));
await page.evaluate(() => window.__pdfJsonPageEditor.debugOcrCompareMode(true));
await new Promise(r => setTimeout(r, 5000));
const out = await page.evaluate(() => {
  const host = document.querySelector('.json-page-host');
  const hostR = host.getBoundingClientRect();
  const spans = Array.from(host.querySelectorAll('span[data-ocr-baseline]')).filter(s => (s.textContent || '').trim());
  const res = spans.slice(0, 3).map(s => {
    const line = s.closest('.json-edit-line');
    const box = s.closest('.json-edit-textbox');
    const r = s.getBoundingClientRect();
    const cs = getComputedStyle(s);
    return { t: (s.textContent || '').slice(0, 8),
      spanTopInHost: Math.round(r.y - hostR.y), spanH: Math.round(r.height),
      fs: cs.fontSize, lineH: line ? Math.round(line.getBoundingClientRect().height) : null,
      lineOverflow: line ? getComputedStyle(line).overflow : null,
      boxOverflow: box ? getComputedStyle(box).overflow : null,
      dataBaseline: s.dataset.ocrBaseline, styleTop: s.style.top,
      el: (() => { const e = window.__pdfJsonPageEditor && null; return null; })() };
  });
  // where is the scan text in host coords? host height maps page; text ink at canvas y175-245 of 1672 => fraction
  return { hostH: Math.round(hostR.height), spans: res };
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
