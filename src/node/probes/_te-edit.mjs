// text-edit port probe: open a scan, enter edit mode, type into one word of a
// multi-line OCR textbox, and capture the paragraph BEFORE / AFTER.
//   node src/node/probes/_te-edit.mjs <pdf> <outdir> [word] [--init=<js>]
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const pdf = args[0], outDir = args[1];
const word = args.find((a, i) => i > 1 && !a.startsWith('--')) || 'revenue';
const init = (args.find(a => a.startsWith('--init=')) || '').slice(7);
const url = process.env.KP_URL || 'http://127.0.0.1:2002/final.html';

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 600000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
page.on('console', (m) => { const t = m.text(); if (/KPTE|OcrFontBuilder|text-edit|scan font built|background cleaned|erase worker/.test(t)) console.log('[console] ' + t.slice(0, 1500)); });
page.on('pageerror', (e) => console.log('PAGE ERROR: ' + e.message));
await page.evaluateOnNewDocument(() => {
  const orig = console.info;
  console.info = function (...a) { try { orig.call(console, a.map(x => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ')); } catch (_) { orig.apply(console, a); } };
});
if (init) await page.evaluateOnNewDocument(init);
if (process.env.KP_OCR) await page.evaluateOnNewDocument(() => { window.__KP_OCR_SCAN = true; window.__KP_TE_DEBUG = true; });
if (process.env.KP_DESKEW) await page.evaluateOnNewDocument(() => { window.__KP_OCR_DESKEW = true; });
await page.goto(url, { waitUntil: 'networkidle2', timeout: 90000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(bytes, 'scan.pdf');
}, readFileSync(pdf).toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
const t0 = Date.now();
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => document.querySelectorAll('.json-edit-textbox[data-ocr="1"]').length > 0, { timeout: 480000, polling: 2000 });
console.log('edit mode ready in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
await new Promise(r => setTimeout(r, 12000)); // background erase precompute

const box = await page.evaluate((w) => {
  const spans = [...document.querySelectorAll('.json-edit-textbox[data-ocr="1"] span')];
  const cands = spans.filter(x => (x.textContent || '').trim() === w && x.closest('.json-edit-textbox').querySelectorAll('.json-edit-line').length >= 3);
  const s = cands[Math.floor(cands.length / 2)] || spans.find(x => (x.textContent || '').trim() === w);
  if (!s) return null;
  s.scrollIntoView({ block: 'center' });
  s.id = '__TE_TARGET';
  const tb = s.closest('.json-edit-textbox');
  tb.id = '__TE_BOX';
  return true;
}, word);
if (!box) { console.log('word not found'); await browser.close(); process.exit(1); }
await new Promise(r => setTimeout(r, 800));
const clip = await page.evaluate(() => {
  const r = document.getElementById('__TE_BOX').getBoundingClientRect();
  const y = Math.max(0, r.y - 10);
  return { x: Math.max(0, r.x - 10), y, width: Math.min(1480, r.width + 20), height: Math.min(1090 - y, r.height + 20) };
});
await page.screenshot({ path: `${outDir}/te-before.png`, clip });
await page.evaluate(() => {
  const s = document.getElementById('__TE_TARGET');
  const b = document.getElementById('__TE_BOX');
  const r = s.getBoundingClientRect();
  const o = { bubbles: true, clientX: r.x + 4, clientY: r.y + r.height / 2 };
  b.dispatchEvent(new MouseEvent('mousedown', o));
  b.dispatchEvent(new MouseEvent('mouseup', o));
  b.dispatchEvent(new MouseEvent('click', o));
});
await new Promise(r => setTimeout(r, 1200));
await page.evaluate(() => {
  const s = document.getElementById('__TE_TARGET');
  const ed = s.closest('[contenteditable="true"]') || s;
  ed.focus();
  const tn = [...s.childNodes].find(n => n.nodeType === 3);
  const r = document.createRange(); r.setStart(tn, 2); r.collapse(true);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
});
await page.keyboard.type('X');
await new Promise(r => setTimeout(r, 6000)); // let the 'auto' patch land
await page.screenshot({ path: `${outDir}/te-after.png`, clip });
const info = await page.evaluate(() => {
  const b = document.getElementById('__TE_BOX');
  const lines = [...b.querySelectorAll('.json-edit-line')];
  const fams = lines.map(l => { const sp = l.querySelector('span'); return sp ? getComputedStyle(sp).fontFamily.slice(0, 40) + ' ' + getComputedStyle(sp).color + ' ' + getComputedStyle(sp).fontSize : null; });
  const te = window.__kpTEState;
  const dbg = te ? lines.map(l => {
    const ids = [...l.querySelectorAll('span[data-source-index]')].map(sp => sp.dataset.sourceIndex);
    return { text: l.textContent.slice(0, 30), spans: ids.length, revealed: l.dataset.ocrRevealed };
  }) : null;
  const tinfo = te ? { keys: te.keys, painted: [...te.painted.keys()], readyK: [...te.readyK], revealedK: te.revealedK ? [...te.revealedK] : null, lbox: te.lbox } : null;
  return { deskew: (window.__kpTiming || {}).deskew, dbg, tinfo, clean: window.__kpTEStats, fams, lines: lines.length, revealed: lines.filter(l => l.dataset.ocrRevealed === '1').length,
           text: (document.getElementById('__TE_TARGET') || {}).textContent,
           patches: window.__pdfJsonPageEditor && null };
});
console.log('box:', JSON.stringify(info));
const dump = await page.evaluate(() => {
  const te = window.__kpTEState; if (!te) return null;
  const k = te.lbox.length - 1, b = te.lbox[k];
  const w = b.x1 - b.x0 + 1, h = b.y1 - b.y0 + 1;
  const mk = (fn) => { const c = document.createElement('canvas'); c.width = w; c.height = h * 3; const x = c.getContext('2d'); const id = x.createImageData(w, h * 3);
    for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) { const gi = (b.y0 + y) * te.W + b.x0 + xx; const o = te.orig, pl = te.plate, lab = te.label[gi];
      const put = (row, r, g, bb) => { const i = ((y + row * h) * w + xx) * 4; id.data[i] = r; id.data[i + 1] = g; id.data[i + 2] = bb; id.data[i + 3] = 255; };
      put(0, o[gi * 4], o[gi * 4 + 1], o[gi * 4 + 2]);
      put(1, lab === k + 1 ? 255 : lab ? 120 : 0, 0, 0);
      put(2, pl[gi * 4], pl[gi * 4 + 1], pl[gi * 4 + 2]); }
    x.putImageData(id, 0, 0); return c.toDataURL(); };
  return mk();
});
if (dump) writeFileSync(`${outDir}/te-dump.png`, Buffer.from(dump.split(',')[1], 'base64'));
console.log('fonts:', JSON.stringify(await page.evaluate(() => window.__kpTELog), null, 1));
if (process.env.TE_SAVE) {
  const b64 = await page.evaluate(async () => { const bb = await window.__pdfJsonPageEditor.generatePdf(); let s = ''; for (let i = 0; i < bb.length; i++) s += String.fromCharCode(bb[i]); return btoa(s); });
  writeFileSync(`${outDir}/te-saved.pdf`, Buffer.from(b64, 'base64'));
  console.log('saved', Buffer.from(b64, 'base64').length, 'bytes');
}
execFileSync('magick', [`${outDir}/te-before.png`, `${outDir}/te-after.png`, '-append', `${outDir}/te-stack.png`]);
writeFileSync(`${outDir}/te-done.txt`, 'ok');
await browser.close();
