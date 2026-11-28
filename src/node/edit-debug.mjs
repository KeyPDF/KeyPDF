// edit-debug.mjs — per-TEXTBOX visual regression for edit mode.
//
// Compares each textbox BEFORE edit (the page as the VIEWER renders it — the
// ground truth) against AFTER edit (the editable layer the JSON page editor
// builds) and reports a per-textbox pixel-diff %. The point is GRANULARITY: a
// whole-page diff hides which box broke. If boxes 1,2,3 are <1% but box 4 is
// 25%, box 4's text was reconstructed wrong — see edit-debug.md for what to do
// (extract+decompress the page with qpdf and find why edit != render, and CLASSIFY
// the issue: wrong font, missing chars, missing text, wrong width, merged runs,
// overlap, gaps, wrong style…).
//
// Usage:  node node/edit-debug.mjs <pdf> [pageIndex=0] [thresholdPct=1] [--shots]
//   --shots  writes /tmp/editdbg_box<N>_{view,edit,diff}.png for FAILING boxes
//
// Requires: python no_cache_server.py on :8000, puppeteer, pixelmatch, pngjs.
// Uses NATIVE browser screenshots (faithful render) of the page region in each
// state, then crops every textbox and pixelmatch-diffs it (threshold 0.1 ignores
// anti-aliasing, so a clean overlay sits near 0% and only real breakage spikes).
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const FILE = process.argv[2];
const PAGE = Number(process.argv[3] || 0);
const THRESH = Number(process.argv[4] || 1);          // % differing pixels to flag a box
const SHOTS = process.argv.includes('--shots');
const DSF = 2;                                         // screenshot scale
if (!FILE) { console.error('usage: node node/edit-debug.mjs <pdf> [page] [thresholdPct] [--shots]'); process.exit(2); }

function cropRGBA(png, x, y, w, h) {
  const out = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row++) {
    const sy = y + row;
    if (sy < 0 || sy >= png.height) continue;
    for (let col = 0; col < w; col++) {
      const sx = x + col;
      if (sx < 0 || sx >= png.width) continue;
      const si = (sy * png.width + sx) * 4, di = (row * w + col) * 4;
      out[di] = png.data[si]; out[di + 1] = png.data[si + 1]; out[di + 2] = png.data[si + 2]; out[di + 3] = 255;
    }
  }
  return out;
}

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 180000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 2100, deviceScaleFactor: DSF });
page.on('pageerror', (e) => console.error('  PE>', e.message));
await page.goto('http://localhost:8000/', { waitUntil: 'networkidle2' });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function');
await page.evaluate(async (b64) => {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  try { await window.__pdfLoadBytes(u, 'dbg.pdf'); } catch (e) {}
}, readFileSync(FILE).toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));

// scroll target page to top so its clip is stable across the view→edit transition
const pageRect = await page.evaluate((PAGE) => {
  const ps = document.querySelectorAll('.pdf-page'); const pg = ps[PAGE] || ps[0];
  if (!pg) return null;
  pg.scrollIntoView({ block: 'start' });
  const r = pg.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}, PAGE);
if (!pageRect) { console.error('ERROR: no .pdf-page'); await browser.close(); process.exit(1); }
await new Promise((r) => setTimeout(r, 300));

// BEFORE: viewer render of the page
const viewBuf = await page.screenshot({ clip: pageRect });

// enter edit, collect textbox boxes relative to the page, then capture AFTER
const editInfo = await page.evaluate(async (PAGE) => {
  window.__currentPageIndex = PAGE;
  if (window.__pdfJsonPageEditor) { try { await window.__pdfJsonPageEditor.enter(); } catch (e) { return { error: 'enter: ' + (e && e.message) }; } }
  await new Promise((r) => setTimeout(r, 900));
  const ps = document.querySelectorAll('.pdf-page'); const pg = ps[PAGE] || ps[0];
  pg.scrollIntoView({ block: 'start' });
  const pr = pg.getBoundingClientRect();
  const boxes = Array.from(document.querySelectorAll('.json-edit-textbox')).map((b) => {
    const r = b.getBoundingClientRect();
    return { l: r.left - pr.left, t: r.top - pr.top, w: r.width, h: r.height,
             text: (b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48) };
  });
  return { rect: { x: pr.left, y: pr.top, width: pr.width, height: pr.height }, boxes };
}, PAGE);
if (editInfo.error) { console.error('ERROR: edit', editInfo.error); await browser.close(); process.exit(1); }
await new Promise((r) => setTimeout(r, 300));
const editBuf = await page.screenshot({ clip: editInfo.rect });
await browser.close();

const vpng = PNG.sync.read(Buffer.from(viewBuf));
const epng = PNG.sync.read(Buffer.from(editBuf));
const results = [];
for (let i = 0; i < editInfo.boxes.length; i++) {
  const b = editInfo.boxes[i];
  const PAD = 2; // tolerate a sub-pixel reflow shift
  const x = Math.max(0, Math.round((b.l - PAD) * DSF));
  const y = Math.max(0, Math.round((b.t - PAD) * DSF));
  const w = Math.round((b.w + 2 * PAD) * DSF);
  const h = Math.round((b.h + 2 * PAD) * DSF);
  if (w <= 1 || h <= 1) { results.push({ i, text: b.text, diffPct: null, note: 'zero-area' }); continue; }
  const va = cropRGBA(vpng, x, y, w, h);
  const ea = cropRGBA(epng, x, y, w, h);
  const diff = SHOTS ? new PNG({ width: w, height: h }) : null;
  if (diff) pixelmatch(va, ea, diff.data, w, h, { threshold: 0.1 });
  // Structural ink-density diff: average luminance over BLOCKS (kills the
  // anti-aliasing / canvas-vs-DOM rasteriser noise that makes a per-pixel diff
  // read ~10% even for identical text), then count blocks whose ink differs.
  // A faithfully-reconstructed box approaches 0%; missing/wrong/shifted text,
  // merges, overlaps and gaps move ink between blocks and spike it.
  const BLK = 8 * DSF; // ~8 CSS-px cells
  const lum = (a, idx) => (a[idx] * 0.299 + a[idx + 1] * 0.587 + a[idx + 2] * 0.114);
  const gw = Math.max(1, Math.ceil(w / BLK)), gh = Math.max(1, Math.ceil(h / BLK));
  let blkDiff = 0; const blkTotal = gw * gh;
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    let vSum = 0, eSum = 0, n = 0;
    for (let yy = by * BLK; yy < Math.min(h, (by + 1) * BLK); yy++)
      for (let xx = bx * BLK; xx < Math.min(w, (bx + 1) * BLK); xx++) {
        const idx = (yy * w + xx) * 4; vSum += lum(va, idx); eSum += lum(ea, idx); n++;
      }
    if (n && Math.abs(vSum / n - eSum / n) > 18) blkDiff++; // ink-density delta per block
  }
  const rec = { i, text: b.text, l: Math.round(b.l), t: Math.round(b.t), w: Math.round(b.w), h: Math.round(b.h),
                diffPct: Math.round((blkDiff / blkTotal) * 10000) / 100 };
  if (SHOTS) rec._png = { va, ea, diff, w, h };
  results.push(rec);
}

const rows = results.filter((r) => r.diffPct != null).sort((a, b) => b.diffPct - a.diffPct);
const fails = rows.filter((r) => r.diffPct > THRESH);
console.log(`page ${PAGE}: ${editInfo.boxes.length} textboxes | threshold ${THRESH}% | ${fails.length} FAIL`);
const ALL = process.argv.includes('--all');
console.log('box   match%   diff%   status  region            text');
for (const r of (ALL ? rows : rows.slice(0, Math.max(fails.length, 8)))) {
  const match = Math.round((100 - r.diffPct) * 100) / 100;
  console.log(`#${String(r.i).padStart(2)}  ${String(match).padStart(6)}  ${String(r.diffPct).padStart(6)}   ${r.diffPct > THRESH ? 'FAIL' : 'ok  '}   ${(`[${r.l},${r.t} ${r.w}x${r.h}]`).padEnd(17)} "${r.text}"`);
}
if (SHOTS && fails.length) {
  for (const r of fails) {
    if (!r._png) continue;
    const toPng = (arr) => { const p = new PNG({ width: r._png.w, height: r._png.h }); p.data.set(arr); return PNG.sync.write(p); };
    writeFileSync(`/tmp/editdbg_box${r.i}_view.png`, toPng(r._png.va));
    writeFileSync(`/tmp/editdbg_box${r.i}_edit.png`, toPng(r._png.ea));
    if (r._png.diff) writeFileSync(`/tmp/editdbg_box${r.i}_diff.png`, PNG.sync.write(r._png.diff));
  }
  console.log(`wrote /tmp/editdbg_box<N>_{view,edit,diff}.png for ${fails.length} failing boxes`);
}
process.exit(fails.length ? 1 : 0);
