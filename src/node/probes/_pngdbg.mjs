import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => window.__pdfOcrPaddle && typeof window.__pdfOcrPaddle.recognizeCanvas === 'function', { timeout: 30000 });
const out = await page.evaluate(async (b64) => {
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + b64; });
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const cx = c.getContext('2d');
  cx.drawImage(img, 0, 0);
  const lines = await window.__pdfOcrPaddle.recognizeCanvas(c);
  // true ink rows of the text (for comparison)
  const d = cx.getImageData(0, 0, c.width, c.height).data;
  let inkTop = -1, inkBot = -1;
  for (let y = 0; y < c.height; y++) {
    let has = false;
    for (let x = 0; x < c.width; x += 2) {
      const o = (y * c.width + x) * 4;
      if (d[o] < 128) { has = true; break; }
    }
    if (has) { if (inkTop < 0) inkTop = y; inkBot = y; }
  }
  return {
    canvas: c.width + 'x' + c.height, trueInk: [inkTop, inkBot],
    lines: lines.map(l => ({ text: l.text, box: [Math.round(l.x0), Math.round(l.y0), Math.round(l.x1), Math.round(l.y1)],
      baselineY: Math.round(l.baselineY), fontHeight: Math.round(l.fontHeight),
      chars: l.chars.slice(0, 4).map(ch => ({ t: ch.text, y0: Math.round(ch.y0), y1: Math.round(ch.y1),
        iy0: ch.__inkY0 == null ? null : Math.round(ch.__inkY0), iy1: ch.__inkY1 == null ? null : Math.round(ch.__inkY1) })) }))
  };
}, readFileSync('/home/tim/.claude/image-cache/07858f34-915a-4f31-a6f3-a9491af9191c/19.png').toString('base64'));
console.log(JSON.stringify(out, null, 1));
await browser.close();
