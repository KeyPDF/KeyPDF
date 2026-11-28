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
const info = await page.evaluate(() => {
  const s = Array.from(document.querySelectorAll('.json-page-host span[data-ocr-baseline]')).find(x => (x.textContent || '').trim());
  const cs = getComputedStyle(s);
  return { t: s.textContent.slice(0, 8), color: cs.color, bg: cs.backgroundImage.slice(0, 40),
           bgPos: cs.backgroundPosition, bgSize: cs.backgroundSize, clip: cs.backgroundClip,
           texTop: s.dataset.ocrTexTop, top: s.style.top };
});
console.log('span:', JSON.stringify(info));
const host = await page.$('.json-page-host');
const hb = await host.boundingBox();
const clip = { x: hb.x, y: hb.y + hb.height * 0.06, width: hb.width, height: 160 };
await page.screenshot({ path: '/tmp/tex-on.png', clip });
// disable texture: solid ink colour instead
await page.evaluate(() => {
  document.querySelectorAll('.json-page-host span[data-ocr-baseline]').forEach(s => {
    s.style.backgroundImage = 'none';
    s.style.webkitTextFillColor = '';
    s.style.color = '#222';
  });
});
await new Promise(r => setTimeout(r, 800));
await page.screenshot({ path: '/tmp/tex-off.png', clip });
console.log('shots saved');
await browser.close();
