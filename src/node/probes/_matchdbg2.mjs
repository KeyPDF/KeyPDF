import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(bytes, 'v.pdf');
}, readFileSync('/tmp/tut01-clean.pdf').toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 480000, polling: 2000 });
await new Promise(r => setTimeout(r, 4000));
const out = await page.evaluate(() => {
  const faces = Array.from(document.fonts).map(f => f.family);
  const spans = Array.from(document.querySelectorAll('.json-page-host span')).filter(s => (s.textContent || '').trim().length > 8);
  const fams = {};
  spans.forEach(s => { const f = getComputedStyle(s).fontFamily.split(',')[0]; fams[f] = (fams[f] || 0) + 1; });
  return { faces: faces.filter(f => /Ocr|Catalog|Scan/i.test(f)), spanFamilies: fams,
           hasAsync: !!(window.__pdfOcrFontBuilder && window.__pdfOcrFontBuilder.buildFromRecognitionAsync) };
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
