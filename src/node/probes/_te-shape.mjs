// Dump one OCR word: scan coverage vs a candidate font render, for shape-score debugging.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
const [pdf, out] = process.argv.slice(2);
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 600000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 1 });
await page.evaluateOnNewDocument(() => { window.__KP_TE_DEBUG = true; });
await page.goto('http://127.0.0.1:2002/final.html', { waitUntil: 'networkidle2', timeout: 90000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
await page.evaluate(async (b64) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); await window.__pdfLoadBytes(u, 's.pdf'); }, readFileSync(pdf).toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => window.__kpTE && window.__kpTE._last && window.__kpTELog, { timeout: 480000, polling: 2000 });
const res = await page.evaluate(async () => {
  const { img, W, H, lines } = window.__kpTE._last;
  const ln = lines.find(l => /revenue grew/.test(l.text)) || lines[10];
  const L = window.__kpTE.toTeLine(img, W, H, ln);
  const cands = await window.__kpTE.buildCandidates(false);
  const outs = [];
  const strip = L.strip; const base = L.metrics.baseline;
  // coverage
  const pv = [], iv = []; const full = strip.inkFull || strip.ink;
  for (let i = 0; i < full.length; i += 2) (full[i] ? iv : pv).push(strip.gray[i]);
  pv.sort((a, b) => a - b); iv.sort((a, b) => a - b);
  const paper = pv[pv.length >> 1], dark = iv[iv.length >> 1];
  const word = L.a.words.find(w => w.text.length >= 6) || L.a.words[0];
  for (const key of ['Tinos Regular', 'Gelasio Regular']) {
    const c = cands.find(x => x.label === key); await c.load();
    const cv = document.createElement('canvas'); cv.width = strip.w; cv.height = strip.h * 2;
    const x = cv.getContext('2d');
    const id = x.createImageData(strip.w, strip.h);
    for (let i = 0; i < strip.w * strip.h; i++) { const v = Math.max(0, Math.min(1, (paper - strip.gray[i]) / (paper - dark))); id.data[i*4] = 255 - v*255; id.data[i*4+1] = 255; id.data[i*4+2] = 255 - v*255; id.data[i*4+3] = 255; }
    x.putImageData(id, 0, 0);
    x.putImageData(id, 0, strip.h);
    x.font = `400 100px ${c.cssFamily}`;
    const m0 = x.measureText(word.text); const iw0 = m0.actualBoundingBoxLeft + m0.actualBoundingBoxRight;
    const px = word.inkW / iw0 * 100;
    x.font = `400 ${px}px ${c.cssFamily}`;
    const m = x.measureText(word.text);
    x.globalCompositeOperation = 'multiply'; x.fillStyle = 'rgba(255,0,255,0.6)';
    x.fillText(word.text, word.x0 + m.actualBoundingBoxLeft, strip.h + base);
    // soft IoU vs coverage over a wide registration window
    const W2 = word.x1 - word.x0 + 8, X0 = Math.max(0, word.x0 - 4);
    const rc = document.createElement('canvas'); rc.width = W2; rc.height = strip.h;
    const rx = rc.getContext('2d'); rx.font = `400 ${px}px ${c.cssFamily}`;
    const grid = {};
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      rx.clearRect(0, 0, W2, strip.h); rx.fillStyle = '#000';
      rx.fillText(word.text, word.x0 - X0 + m.actualBoundingBoxLeft + dx, base + dy);
      const d = rx.getImageData(0, 0, W2, strip.h).data;
      let mn = 0, mx = 0;
      for (let y = 0; y < strip.h; y++) for (let xx = 0; xx < W2; xx++) {
        const a = d[(y * W2 + xx) * 4 + 3] / 255;
        const b = Math.max(0, Math.min(1, (paper - strip.gray[y * strip.w + X0 + xx]) / (paper - dark)));
        mn += Math.min(a, b); mx += Math.max(a, b);
      }
      grid[dx + ',' + dy] = +(mn / mx).toFixed(3);
    }
    const best = Object.entries(grid).sort((a, b) => b[1] - a[1])[0];
    outs.push({ key, px, url: cv.toDataURL(), at00: grid['0,0'], best });
  }
  return { text: ln.text, word, base, h: strip.h, lineBase: ln.baselineY, glyphs: L.glyphs.slice(0, 12), a: { cap: L.a.cap, xPx: L.a.xPx, slant: L.a.slant }, outs };
});
res.outs.forEach((o, i) => writeFileSync(`${out}/shape-${i}.png`, Buffer.from(o.url.split(',')[1], 'base64')));
console.log(JSON.stringify({ ...res, outs: res.outs.map(o => ({ key: o.key, px: o.px, at00: o.at00, best: o.best })) }, null, 1));
await browser.close();
