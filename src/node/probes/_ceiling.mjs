import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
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
const host = await page.$('.json-page-host');
const hb = await host.boundingBox();
const clip = { x: hb.x, y: hb.y, width: hb.width, height: hb.height };
await page.screenshot({ path: '/tmp/ceil-scan.png', clip });
const n = await page.evaluate(() => window.__pdfJsonPageEditor.debugOcrTextureCompareMode(true));
await new Promise(r => setTimeout(r, 8000));
await page.screenshot({ path: '/tmp/ceil-tex.png', clip });
console.log('texture boxes:', n);
// also grab span styles from FONT compare for blur/color inspection
await page.evaluate(() => { window.__pdfJsonPageEditor.debugOcrTextureCompareMode(false); });
await new Promise(r => setTimeout(r, 1500));
await page.evaluate(() => window.__pdfJsonPageEditor.debugOcrCompareMode(true));
await new Promise(r => setTimeout(r, 5000));
const styles = await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span[data-ocr-baseline]')).filter(s => (s.textContent || '').trim().length > 3);
  return spans.slice(0, 4).map(s => ({ t: (s.textContent || '').slice(0, 10),
    color: getComputedStyle(s).color, filter: getComputedStyle(s).filter,
    fs: getComputedStyle(s).fontSize, fam: getComputedStyle(s).fontFamily.split(',')[0] }));
});
console.log(JSON.stringify(styles, null, 1));
await browser.close();
const a = PNG.sync.read(readFileSync('/tmp/ceil-scan.png'));
const b = PNG.sync.read(readFileSync('/tmp/ceil-tex.png'));
const diff = new PNG({ width: a.width, height: a.height });
const d = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.16, includeAA: false });
writeFileSync('/tmp/ceil-diff.png', PNG.sync.write(diff));
console.log('CEILING (texture mode) page diff:', (100 * d / (a.width * a.height)).toFixed(3) + '%');
