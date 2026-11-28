import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function' && window.__pdfOcrFontBuilder, { timeout: 30000 });
await page.evaluate(() => {
  const orig = window.__pdfOcrFontBuilder.buildFromRecognitionAsync;
  window.__pdfOcrFontBuilder.buildFromRecognitionAsync = async function (...a) {
    const res = await orig.apply(this, a);
    window.__capturedFont = res && res.bytes ? Array.from(res.bytes) : null;
    window.__capturedMeta = res ? { family: res.family, glyphCount: res.glyphCount } : null;
    return res;
  };
});
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(bytes, 'png.pdf');
}, readFileSync('/tmp/pngtext.pdf').toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => window.__capturedFont || document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 400000, polling: 2000 });
await new Promise(r => setTimeout(r, 3000));
const meta = await page.evaluate(() => window.__capturedMeta);
const font = await page.evaluate(() => window.__capturedFont);
console.log('meta:', JSON.stringify(meta), 'bytes:', font ? font.length : null);
if (font) writeFileSync('/tmp/appfont.ttf', Buffer.from(font));
await browser.close();
