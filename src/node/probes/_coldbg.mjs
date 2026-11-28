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
  c.width = Math.round(img.width * 1.5); c.height = Math.round(img.height * 1.5);
  const cx = c.getContext('2d');
  cx.imageSmoothingEnabled = true;
  cx.drawImage(img, 0, 0, c.width, c.height);
  const lines = await window.__pdfOcrPaddle.recognizeCanvas(c);
  const ln = lines[0];
  const idx = ln.chars.findIndex(ch => ch.text === 'm');
  const m = ln.chars[idx], i = ln.chars[idx-1], a = ln.chars[idx+1];
  const d = cx.getImageData(0, 0, c.width, c.height).data;
  // column min-luminance profile x 930..1050 over the line band
  const y0 = Math.floor(ln.y0), y1 = Math.ceil(ln.y1);
  const prof = [];
  for (let x = 930; x <= 1050; x++) {
    let mn = 255;
    for (let y = y0; y < y1; y++) {
      const o = (y * c.width + x) * 4;
      const L = 0.299*d[o] + 0.587*d[o+1] + 0.114*d[o+2];
      if (L < mn) mn = L;
    }
    prof.push(Math.round(mn));
  }
  return {
    lineBand: [y0, y1],
    iFrame: [Math.round(i.x0), Math.round(i.x1)], mFrame: [Math.round(m.x0), Math.round(m.x1)], aFrame: [Math.round(a.x0), Math.round(a.x1)],
    iInk: [Math.round(i.__inkX0), Math.round(i.__inkX1)], mInk: [Math.round(m.__inkX0), Math.round(m.__inkX1)],
    profStart: 930, prof: prof.join(',')
  };
}, readFileSync('/home/tim/.claude/image-cache/07858f34-915a-4f31-a6f3-a9491af9191c/19.png').toString('base64'));
console.log(JSON.stringify(out, null, 1));
await browser.close();
