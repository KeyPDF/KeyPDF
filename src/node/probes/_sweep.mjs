import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
await page.screenshot({ path: '/tmp/sw-scan.png', clip });
await page.evaluate(() => window.__pdfJsonPageEditor.debugOcrCompareMode(true));
await new Promise(r => setTimeout(r, 6000));
const metric = () => parseFloat(execFileSync('python3', ['-c', `
from PIL import Image, ImageFilter
import numpy as np
def load(f):
    return np.asarray(Image.open(f).convert('RGB').filter(ImageFilter.GaussianBlur(1.0))).astype(int)
a = load('/tmp/sw-scan.png'); b = load('/tmp/sw-recon.png')
print('%.4f' % (100.0 * ((np.abs(a-b).max(axis=2)) > 35).mean()))
`], { encoding: 'utf8' }).trim());
const results = [];
for (const lum of [null, 70, 90, 110, 130]) {
  for (const blur of [null, 1.0, 1.5, 2.0]) {
    await page.evaluate((lum, blur) => {
      document.querySelectorAll('.json-page-host span[data-ocr-baseline]').forEach(s => {
        if (s.dataset.__origColor === undefined) { s.dataset.__origColor = s.style.color; s.dataset.__origFilter = s.style.filter; }
        s.style.color = lum === null ? s.dataset.__origColor : `rgb(${lum},${lum},${lum})`;
        s.style.filter = blur === null ? s.dataset.__origFilter : `blur(${blur}px)`;
      });
    }, lum, blur);
    await new Promise(r => setTimeout(r, 400));
    await page.screenshot({ path: '/tmp/sw-recon.png', clip });
    const pct = metric();
    results.push({ lum: lum === null ? 'orig' : lum, blur: blur === null ? 'orig' : blur, pct });
    console.log(`lum=${lum === null ? 'orig' : lum} blur=${blur === null ? 'orig' : blur}: ${pct}%`);
  }
}
results.sort((a, b) => a.pct - b.pct);
console.log('BEST:', JSON.stringify(results.slice(0, 3)));
await browser.close();
