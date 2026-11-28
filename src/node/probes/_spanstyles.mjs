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
  await window.__pdfLoadBytes(bytes, 'v.pdf');
}, readFileSync('/tmp/tut01-clean.pdf').toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 480000, polling: 2000 });
await new Promise(r => setTimeout(r, 8000));
await page.evaluate(() => window.__pdfJsonPageEditor.debugOcrCompareMode(true));
await new Promise(r => setTimeout(r, 6000));
const styles = await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span[data-ocr-baseline]')).filter(s => /worth|opportunity|pandemic/.test(s.textContent || ''));
  return spans.slice(0, 5).map(s => ({ t: (s.textContent || '').slice(0, 12),
    color: getComputedStyle(s).color, filter: getComputedStyle(s).filter,
    fs: getComputedStyle(s).fontSize, ls: getComputedStyle(s).letterSpacing,
    fam: getComputedStyle(s).fontFamily.split(',')[0], bg: getComputedStyle(s).backgroundImage.slice(0, 24) }));
});
console.log(JSON.stringify(styles, null, 1));
await browser.close();
