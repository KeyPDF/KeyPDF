import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => window.__pdfOcrPaddle && window.__pdfOcrFontBuilder, { timeout: 30000 });
for (const scale of [1.0, 1.5]) {
  const out = await page.evaluate(async (b64, scale) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + b64; });
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    const cx = c.getContext('2d');
    cx.imageSmoothingEnabled = true;
    cx.drawImage(img, 0, 0, c.width, c.height);
    const lines = await window.__pdfOcrPaddle.recognizeCanvas(c);
    const imgData = cx.getImageData(0, 0, c.width, c.height);
    const res = window.__pdfOcrFontBuilder.buildFromRecognition(imgData, c.width, c.height, lines);
    if (!res || !res.bytes) return null;
    let fb64 = ''; for (let i = 0; i < res.bytes.length; i += 0x8000) fb64 += String.fromCharCode.apply(null, res.bytes.subarray(i, i + 0x8000));
    return btoa(fb64);
  }, readFileSync('/home/tim/.claude/image-cache/07858f34-915a-4f31-a6f3-a9491af9191c/19.png').toString('base64'), scale);
  if (out) writeFileSync(`/tmp/repro-${scale}.ttf`, Buffer.from(out, 'base64'));
  console.log('scale', scale, out ? 'font saved' : 'NO FONT');
}
await browser.close();
