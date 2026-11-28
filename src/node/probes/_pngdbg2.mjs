import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => window.__pdfOcrPaddle, { timeout: 30000 });
const out = await page.evaluate(async (b64) => {
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + b64; });
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const cx = c.getContext('2d');
  cx.drawImage(img, 0, 0);
  const lines = await window.__pdfOcrPaddle.recognizeCanvas(c);
  const ln = lines[0];
  const d = cx.getImageData(0, 0, c.width, c.height).data;
  const inkTopIn = (x0, x1) => {
    for (let y = 100; y < 300; y++) {
      for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
        if (d[(y * c.width + x) * 4] < 128) return y;
      }
    }
    return -1;
  };
  return ln.chars.slice(0, 6).map(ch => ({
    t: ch.text, x0: Math.round(ch.x0), x1: Math.round(ch.x1),
    ix0: ch.__inkX0 == null ? null : Math.round(ch.__inkX0),
    ix1: ch.__inkX1 == null ? null : Math.round(ch.__inkX1),
    y0: Math.round(ch.y0),
    trueTopInSpan: inkTopIn(ch.__inkX0 ?? ch.x0, ch.__inkX1 ?? ch.x1)
  }));
}, readFileSync('/home/tim/.claude/image-cache/07858f34-915a-4f31-a6f3-a9491af9191c/19.png').toString('base64'));
console.log(JSON.stringify(out));
await browser.close();
