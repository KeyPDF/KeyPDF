import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => window.__pdfOcrPaddle && window.__pdfOcrFontBuilder, { timeout: 30000 });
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
  const raw = ln.chars[idx];
  const inkBox = (ch) => ch && Number.isFinite(ch.__inkX0)
    ? { text: ch.text, wordStart: ch.wordStart, x0: ch.__inkX0, x1: ch.__inkX1,
        y0: Number.isFinite(ch.__inkY0) ? ch.__inkY0 : ch.y0, y1: Number.isFinite(ch.__inkY1) ? ch.__inkY1 : ch.y1 }
    : ch;
  const imgData = cx.getImageData(0, 0, c.width, c.height);
  const fb = window.__pdfOcrFontBuilder;
  const split = fb.__otsuSplit(imgData, c.width, c.height, ln.x0 - 2, ln.y0 - 2, ln.x1 + 2, ln.y1 + 2);
  const tight = inkBox(raw);
  const prev = inkBox(ln.chars[idx - 1]);
  const next = inkBox(ln.chars[idx + 1]);
  const s = fb.__extractGlyphMask(imgData, c.width, c.height, tight, split, [prev, next]);
  // render mask to a data url
  let url = null, meta = null;
  if (s) {
    const mc = document.createElement('canvas');
    mc.width = s.mw; mc.height = s.mh;
    const mx = mc.getContext('2d');
    const id = mx.createImageData(s.mw, s.mh);
    for (let i = 0; i < s.mask.length; i++) {
      const v = s.mask[i] ? 0 : 255;
      id.data[i * 4] = v; id.data[i * 4 + 1] = v; id.data[i * 4 + 2] = v; id.data[i * 4 + 3] = 255;
    }
    mx.putImageData(id, 0, 0);
    url = mc.toDataURL();
    meta = { mw: s.mw, mh: s.mh, area: s.area, inkY0: s.inkY0, inkY1: s.inkY1 };
  }
  return { mBox: { x0: Math.round(tight.x0), x1: Math.round(tight.x1), y0: Math.round(tight.y0), y1: Math.round(tight.y1) },
           prevBox: prev ? { t: prev.text, x0: Math.round(prev.x0), x1: Math.round(prev.x1) } : null,
           nextBox: next ? { t: next.text, x0: Math.round(next.x0), x1: Math.round(next.x1) } : null,
           meta, url };
}, readFileSync('/home/tim/.claude/image-cache/07858f34-915a-4f31-a6f3-a9491af9191c/19.png').toString('base64'));
console.log(JSON.stringify({ mBox: out.mBox, prevBox: out.prevBox, nextBox: out.nextBox, meta: out.meta }));
if (out.url) writeFileSync('/tmp/m-mask-15.png', Buffer.from(out.url.split(',')[1], 'base64'));
await browser.close();
