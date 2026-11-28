import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 800, height: 200, deviceScaleFactor: 2 });
await page.goto('about:blank');
const b64 = readFileSync('/tmp/scanfont.ttf').toString('base64');
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const ff = new FontFace('ProbeFont', bytes.buffer);
  await ff.load();
  document.fonts.add(ff);
  document.body.innerHTML = '<div style="font-family:ProbeFont;font-size:64px;color:#000;background:#fff;padding:16px">m image mmm</div>';
}, b64);
await new Promise(r => setTimeout(r, 800));
await page.screenshot({ path: '/tmp/chrome-clean-m.png' });
console.log('saved');
await browser.close();
