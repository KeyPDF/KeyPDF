// render-before-after.mjs — render a PDF page BEFORE (viewer canvas) and AFTER
// (edit-mode DOM) for the visual fix-verifier. Writes two PNGs.
//
// Usage: node node/render-before-after.mjs <pdf> <page> <beforePng> <afterPng> [serverUrl]
//
// Requires: the dev server (python no_cache_server.py on :8000) + puppeteer.
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';

const FILE = process.argv[2];
const PAGE = Number(process.argv[3] || 0);
const BEFORE = process.argv[4] || '/tmp/edit_before.png';
const AFTER = process.argv[5] || '/tmp/edit_after.png';
const URL = process.argv[6] || 'http://localhost:8000/';
const DSF = 2;
if (!FILE) { console.error('usage: node node/render-before-after.mjs <pdf> <page> <beforePng> <afterPng>'); process.exit(2); }

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 180000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 2100, deviceScaleFactor: DSF });
page.on('pageerror', (e) => console.error('  page-error>', e.message));

await page.goto(URL, { waitUntil: 'networkidle2' });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
await page.evaluate(async (b64) => {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  try { await window.__pdfLoadBytes(u, 'editcompare.pdf'); } catch (e) {}
}, readFileSync(FILE).toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));

// BEFORE — viewer render of the target page
const rect = await page.evaluate((PAGE) => {
  const ps = document.querySelectorAll('.pdf-page'); const pg = ps[PAGE] || ps[0];
  if (!pg) return null;
  pg.scrollIntoView({ block: 'start' });
  const r = pg.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}, PAGE);
if (!rect) { console.error('ERROR: no .pdf-page found'); await browser.close(); process.exit(1); }
await new Promise((r) => setTimeout(r, 300));
await page.screenshot({ path: BEFORE, clip: rect });

// AFTER — enter edit mode, wait for the editable layer to populate
const editErr = await page.evaluate(async (PAGE) => {
  window.__currentPageIndex = PAGE;
  if (window.__pdfJsonPageEditor) {
    try { await window.__pdfJsonPageEditor.enter(); } catch (e) { return 'enter: ' + (e && e.message); }
  } else { return 'no __pdfJsonPageEditor'; }
  return null;
}, PAGE);
if (editErr) { console.error('ERROR: edit', editErr); await browser.close(); process.exit(1); }
// wait until textboxes / image overlays are present (or a short cap if truly empty)
await page.waitForFunction(
  () => document.querySelectorAll('.json-edit-textbox, .json-edit-image-wrap').length > 0,
  { timeout: 15000 }
).catch(() => {});
await new Promise((r) => setTimeout(r, 900));

const rect2 = await page.evaluate((PAGE) => {
  const ps = document.querySelectorAll('.pdf-page'); const pg = ps[PAGE] || ps[0];
  pg.scrollIntoView({ block: 'start' });
  const r = pg.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}, PAGE);
await page.screenshot({ path: AFTER, clip: rect2 });
await browser.close();
console.log('rendered', BEFORE, AFTER);
