// render-textboxes.mjs — render a clean PDF page bitmap + the editor's
// AUTO-DETECTED textbox grouping (rects + text). No drawing here; the Python
// side draws the grid / current / proposed overlays with Pillow.
//
// Usage: node node/render-textboxes.mjs <pdf> <page1based> <cleanPng> <boxesJson> [serverUrl]
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = process.argv[2];
const PAGE = Number(process.argv[3] || 1);
const OUT_PNG = process.argv[4] || '/tmp/tb_clean.png';
const OUT_JSON = process.argv[5] || '/tmp/tb_boxes.json';
const URL = process.argv[6] || 'http://localhost:8000/';
const SCALE = 2;
if (!FILE) { console.error('usage: node node/render-textboxes.mjs <pdf> <page> <cleanPng> <boxesJson>'); process.exit(2); }

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 180000 });
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 1800, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.error('  page-error>', e.message));

await page.goto(URL, { waitUntil: 'networkidle2' });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function'
  && typeof window.__pdfRenderPageImage === 'function'
  && window.__pdfJsonPageEditor && typeof window.__pdfJsonPageEditor.enter === 'function', { timeout: 60000 });

await page.evaluate(async (b64) => {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(u, 'tbcheck.pdf');
}, readFileSync(FILE).toString('base64'));
await page.waitForFunction(() => (window.__pdfGetPageCount ? window.__pdfGetPageCount() : 0) > 0, { timeout: 30000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 1200));

const result = await page.evaluate(async (PAGE, SCALE) => {
  try { window.__pdfGoToPageNumber(PAGE); } catch (_) {}
  await new Promise((r) => setTimeout(r, 150));
  const img = await window.__pdfRenderPageImage(PAGE, SCALE);
  if (!img) return { error: 'render returned null' };
  const cv = document.createElement('canvas');
  cv.width = img.width; cv.height = img.height;
  cv.getContext('2d').drawImage(img, 0, 0);
  const png = cv.toDataURL('image/png');

  try { await window.__pdfJsonPageEditor.enter({}); } catch (e) { return { error: 'enter: ' + (e && e.message) }; }
  await new Promise((r) => setTimeout(r, 300));
  const host = document.querySelector('.json-edit-page') || document.querySelector('.pdf-page');
  const boxes = [];
  if (host) {
    const hr = host.getBoundingClientRect();
    host.querySelectorAll('.json-edit-textbox').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      boxes.push({
        x: (r.left - hr.left) / hr.width, y: (r.top - hr.top) / hr.height,
        w: r.width / hr.width, h: r.height / hr.height,
        text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
      });
    });
  }
  try { window.__pdfJsonPageEditor.exit(); } catch (_) {}
  return { png, w: img.width, h: img.height,
    boxes: boxes.map((b, i) => ({ n: i + 1, text: b.text, rect: [ +b.x.toFixed(4), +b.y.toFixed(4), +b.w.toFixed(4), +b.h.toFixed(4) ] })) };
}, PAGE, SCALE);

if (result.error) { console.error('ERROR:', result.error); await browser.close(); process.exit(1); }
writeFileSync(OUT_PNG, Buffer.from(result.png.split(',')[1], 'base64'));
writeFileSync(OUT_JSON, JSON.stringify({ file: FILE, page: PAGE, width: result.w, height: result.h, count: result.boxes.length, boxes: result.boxes }, null, 2));
await browser.close();
console.log('rendered', OUT_PNG, 'clean +', result.boxes.length, 'current boxes ->', OUT_JSON);
