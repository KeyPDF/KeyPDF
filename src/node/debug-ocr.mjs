// debug-ocr.mjs — per-AREA visual regression for the OCR rebuild.
//
// Proves that the reconstructed OCR text reproduces the ORIGINAL page pixels,
// one textbox at a time. The viewer's render of the scan is the ground truth;
// the traced-font rebuild must land on the same ink. A whole-page diff hides
// WHICH area broke — so we crop and diff every OCR box individually. If boxes
// 1,2,3 are <target but box 4 is 40%, box 4's glyph/word was traced or placed
// wrong and that 40% tells you exactly where to look (see debug-ocr.md).
//
// Two modes:
//   (default)   the input is ALREADY a scanned / image-only / invisible-OCR PDF.
//   --flatten   the input is a DIGITAL (vector/text) PDF: rasterise it to an
//               image-only PDF first (gs), so the editor sees a "scan" and must
//               OCR it from scratch — then compare the rebuild back to that same
//               raster (== the original's appearance). This is the end-to-end
//               "does OCR faithfully round-trip a real document" test.
//
// Usage:
//   node src/node/debug-ocr.mjs <pdf> [pageIndex=0] [targetPct=10] [--flatten] [--dpi=200] [--shots] [--all]
//     --flatten   rasterise a digital PDF to an image PDF before OCR (real-PDF mode)
//     --dpi=N     flatten resolution (default 200; higher = better OCR, bigger)
//     --shots     write /tmp/ocrdbg_box<N>_{scan,recon,diff}.png for FAILING boxes
//     --all       list every OCR box, not just the failures + top 8
//
// Requires: python no_cache_server.py on :8000, puppeteer, pixelmatch, pngjs,
// and (for --flatten) ghostscript (gs) on PATH.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const RAW = process.argv.slice(2);
const FLAGS = RAW.filter((a) => a.startsWith('--'));
const POS = RAW.filter((a) => !a.startsWith('--'));
const FILE = POS[0];
const PAGE = Number(POS[1] || 0);                       // 0-based (editor page index)
const TARGET = Number(POS[2] || 10);                    // % ink-density diff a box may have and still PASS
const FLATTEN = FLAGS.includes('--flatten') || FLAGS.includes('--real');
const SHOTS = FLAGS.includes('--shots');
const ALL = FLAGS.includes('--all');
const DPI = Number((FLAGS.find((f) => f.startsWith('--dpi=')) || '').split('=')[1] || 200);
const DSF = 2;                                          // screenshot scale
if (!FILE) {
  console.error('usage: node src/node/debug-ocr.mjs <pdf> [pageIndex=0] [targetPct=10] [--flatten] [--dpi=200] [--shots] [--all]');
  process.exit(2);
}
if (!existsSync(FILE)) { console.error('ERROR: no such file: ' + FILE); process.exit(2); }

// ── real-PDF mode: flatten a digital page to an image-only PDF so OCR runs ────
let loadFile = FILE;
let loadPage = PAGE;
if (FLATTEN) {
  const out = join(tmpdir(), 'ocrflat_p' + (PAGE + 1) + '_' + DPI + 'dpi.pdf');
  try {
    // pdfimage24: gs rasterises each page to an RGB image and wraps it in a PDF
    // with NO text layer — exactly what a scanner produces.
    execFileSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfimage24',
      '-r' + DPI, '-dFirstPage=' + (PAGE + 1), '-dLastPage=' + (PAGE + 1),
      '-sOutputFile=' + out, FILE], { stdio: ['ignore', 'ignore', 'inherit'] });
  } catch (e) {
    console.error('ERROR: ghostscript flatten failed (' + (e && e.message) + ')');
    process.exit(1);
  }
  loadFile = out;
  loadPage = 0;                                         // flattened PDF is a single page
  console.log('flattened ' + FILE + ' p' + (PAGE + 1) + ' @' + DPI + 'dpi -> ' + out);
}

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

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 2100, deviceScaleFactor: DSF });
page.on('pageerror', (e) => console.error('  PE>', e.message));
await page.goto('http://localhost:8000/', { waitUntil: 'networkidle2' });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function');
await page.evaluate(async (b64) => {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  try { await window.__pdfLoadBytes(u, 'ocrdbg.pdf'); } catch (e) {}
}, readFileSync(loadFile).toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));

// scroll target page to top so its clip is stable across the view→edit transition
const pageRect = await page.evaluate((PAGE) => {
  const ps = document.querySelectorAll('.pdf-page'); const pg = ps[PAGE] || ps[0];
  if (!pg) return null;
  pg.scrollIntoView({ block: 'start' });
  const r = pg.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}, loadPage);
if (!pageRect) { console.error('ERROR: no .pdf-page'); await browser.close(); process.exit(1); }
await new Promise((r) => setTimeout(r, 300));

// BEFORE: viewer render of the ORIGINAL scan (ground truth)
const scanBuf = await page.screenshot({ clip: pageRect });

// Enter edit mode. For a scanned/flattened page this triggers tesseract OCR
// inside enter(), which can take a while — so we don't hard-fail on a short
// timeout; we wait for the OCR boxes to actually appear.
const enterRes = await page.evaluate(async (PAGE) => {
  window.__currentPageIndex = PAGE;
  if (!window.__pdfJsonPageEditor) return { error: 'no editor' };
  try { await window.__pdfJsonPageEditor.enter(); } catch (e) { return { error: 'enter: ' + (e && e.message) }; }
  return { ok: true };
}, loadPage);
if (enterRes.error) { console.error('ERROR: edit', enterRes.error); await browser.close(); process.exit(1); }

// Wait for reconstructed OCR boxes to exist (tesseract may still be finishing).
await page.waitForFunction(
  () => document.querySelectorAll('.json-edit-textbox[data-ocr="1"]').length > 0,
  { timeout: 240000 }
).catch(() => {});

// COMPARE mode: cover the scanned text and draw the traced glyphs pinned in
// place, then collect per-LINE rects (finer "areas" than whole boxes) so the
// diff pinpoints exactly which line rebuilt wrong.
const editInfo = await page.evaluate((PAGE) => {
  const ed = window.__pdfJsonPageEditor;
  let revealed = 0;
  try { revealed = ed.debugOcrCompareMode(true) || 0; } catch (e) { return { error: 'compare: ' + (e && e.message) }; }
  const ps = document.querySelectorAll('.pdf-page'); const pg = ps[PAGE] || ps[0];
  pg.scrollIntoView({ block: 'start' });
  const pr = pg.getBoundingClientRect();
  // One "area" per OCR text line. The line div itself has no width (its glyph
  // spans are absolutely positioned), so derive each line's rect from the UNION
  // of its span rects; fall back to the whole box if a line has no spans.
  const boxes = [];
  const unionRect = (nodes) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    nodes.forEach((n) => { const r = n.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom); });
    return x1 > x0 ? { left: x0, top: y0, width: x1 - x0, height: y1 - y0 } : null;
  };
  Array.from(document.querySelectorAll('.json-edit-textbox[data-ocr="1"]')).forEach((b) => {
    const lines = Array.from(b.querySelectorAll('.json-edit-line'));
    const units = lines.length ? lines : [b];
    units.forEach((u) => {
      const spans = u.querySelectorAll('span');
      const r = spans.length ? unionRect(Array.from(spans)) : u.getBoundingClientRect();
      if (!r || r.width < 2 || r.height < 2) return;
      boxes.push({ l: r.left - pr.left, t: r.top - pr.top, w: r.width, h: r.height,
                   text: (u.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48) });
    });
  });
  return { revealed, rect: { x: pr.left, y: pr.top, width: pr.width, height: pr.height }, boxes };
}, loadPage);
if (editInfo.error) { console.error('ERROR:', editInfo.error); await browser.close(); process.exit(1); }
if (!editInfo.boxes.length) {
  console.error('ERROR: no OCR areas on page ' + PAGE + ' — this page did not OCR (not a scan / OCR failed / still running).');
  await browser.close(); process.exit(1);
}
await new Promise((r) => setTimeout(r, 300));
const reconBuf = await page.screenshot({ clip: editInfo.rect });
await browser.close();

const spng = PNG.sync.read(Buffer.from(scanBuf));
const rpng = PNG.sync.read(Buffer.from(reconBuf));
const results = [];
for (let i = 0; i < editInfo.boxes.length; i++) {
  const b = editInfo.boxes[i];
  const PAD = 2;
  const x = Math.max(0, Math.round((b.l - PAD) * DSF));
  const y = Math.max(0, Math.round((b.t - PAD) * DSF));
  const w = Math.round((b.w + 2 * PAD) * DSF);
  const h = Math.round((b.h + 2 * PAD) * DSF);
  if (w <= 1 || h <= 1) { results.push({ i, text: b.text, diffPct: null, note: 'zero-area' }); continue; }
  const sa = cropRGBA(spng, x, y, w, h);              // scan (truth)
  const ra = cropRGBA(rpng, x, y, w, h);              // reconstruction
  const diff = SHOTS ? new PNG({ width: w, height: h }) : null;
  if (diff) pixelmatch(sa, ra, diff.data, w, h, { threshold: 0.1 });
  // Structural ink-density diff over BLOCKS: average luminance per ~8px cell and
  // count cells whose ink differs. This cancels the canvas(scan)-vs-DOM(rebuild)
  // rasteriser + anti-aliasing noise, so a faithful rebuild approaches 0% and
  // only real breakage — a missing word, a mistraced glyph, a misplaced line,
  // wrong size — moves ink between cells and spikes it.
  const BLK = 8 * DSF;
  const lum = (a, idx) => (a[idx] * 0.299 + a[idx + 1] * 0.587 + a[idx + 2] * 0.114);
  const gw = Math.max(1, Math.ceil(w / BLK)), gh = Math.max(1, Math.ceil(h / BLK));
  let blkDiff = 0; const blkTotal = gw * gh;
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    let sSum = 0, rSum = 0, n = 0;
    for (let yy = by * BLK; yy < Math.min(h, (by + 1) * BLK); yy++)
      for (let xx = bx * BLK; xx < Math.min(w, (bx + 1) * BLK); xx++) {
        const idx = (yy * w + xx) * 4; sSum += lum(sa, idx); rSum += lum(ra, idx); n++;
      }
    if (n && Math.abs(sSum / n - rSum / n) > 18) blkDiff++;
  }
  const rec = { i, text: b.text, l: Math.round(b.l), t: Math.round(b.t), w: Math.round(b.w), h: Math.round(b.h),
                diffPct: Math.round((blkDiff / blkTotal) * 10000) / 100 };
  if (SHOTS) rec._png = { sa, ra, diff, w, h };
  results.push(rec);
}

const rows = results.filter((r) => r.diffPct != null).sort((a, b) => b.diffPct - a.diffPct);
const fails = rows.filter((r) => r.diffPct > TARGET);
const matches = rows.map((r) => 100 - r.diffPct);
const avg = matches.length ? Math.round((matches.reduce((s, m) => s + m, 0) / matches.length) * 100) / 100 : 0;
console.log(`${FLATTEN ? '[flatten] ' : ''}page ${PAGE}: ${editInfo.boxes.length} OCR areas | ${editInfo.revealed} boxes revealed | target ${TARGET}% | avg match ${avg}% | ${fails.length} FAIL`);
console.log('area  match%   diff%   status  region             text');
for (const r of (ALL ? rows : rows.slice(0, Math.max(fails.length, 8)))) {
  const match = Math.round((100 - r.diffPct) * 100) / 100;
  console.log(`#${String(r.i).padStart(2)}  ${String(match).padStart(6)}  ${String(r.diffPct).padStart(6)}   ${r.diffPct > TARGET ? 'FAIL' : 'ok  '}   ${(`[${r.l},${r.t} ${r.w}x${r.h}]`).padEnd(18)} "${r.text}"`);
}
if (SHOTS && fails.length) {
  for (const r of fails) {
    if (!r._png) continue;
    const toPng = (arr) => { const p = new PNG({ width: r._png.w, height: r._png.h }); p.data.set(arr); return PNG.sync.write(p); };
    writeFileSync(`/tmp/ocrdbg_box${r.i}_scan.png`, toPng(r._png.sa));
    writeFileSync(`/tmp/ocrdbg_box${r.i}_recon.png`, toPng(r._png.ra));
    if (r._png.diff) writeFileSync(`/tmp/ocrdbg_box${r.i}_diff.png`, PNG.sync.write(r._png.diff));
  }
  console.log(`wrote /tmp/ocrdbg_box<N>_{scan,recon,diff}.png for ${fails.length} failing boxes`);
}
process.exit(fails.length ? 1 : 0);
