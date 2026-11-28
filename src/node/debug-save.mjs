// debug-save.mjs — does the SAVED PDF match what the user actually edited?
//
// Companion to node/edit-debug.mjs. Where edit-debug proves "edit mode renders
// the page faithfully", this proves "SAVE preserves the edit faithfully" — the
// other half of the pipeline, and the one that silently produces a valid PDF
// with garbled/dropped text. It replays a RECORDED action JSON (from the Record
// tab) so the exact edit the user made is reproduced, then:
//
//   1. replay the recording (enter edit + the edits) on the source PDF
//   2. screenshot the on-screen edit CANVAS  (what the user sees = ground truth)
//   3. save the PDF (generatePdf) and reopen the saved bytes
//   4. screenshot the saved render
//   5. block-ink-density diff CANVAS vs SAVED — a spike = the save corrupted it
//
// Usage:
//   node node/debug-save.mjs <recording.json> <source.pdf> [pageIndex=0] [--shots]
//     --shots  writes /tmp/debugsave_{edited,saved}.png so you can SEE the diff
//
// Needs: python no_cache_server.py on :8000, puppeteer + pngjs (installed).
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';

const REC_PATH = process.argv[2];
const PDF_PATH = process.argv[3];
const PAGE = Number(process.argv[4] && !String(process.argv[4]).startsWith('--') ? process.argv[4] : 0);
const SHOTS = process.argv.includes('--shots');
const DSF = 2;
const GARBLE_THRESHOLD = 6; // same calibration as robustness-harness (healthy floor ~3%)
if (!REC_PATH || !PDF_PATH) {
  console.error('usage: node node/debug-save.mjs <recording.json> <source.pdf> [pageIndex] [--shots]');
  process.exit(2);
}

const recording = JSON.parse(readFileSync(REC_PATH, 'utf8'));
const actions = Array.isArray(recording) ? recording : recording.actions;
if (!Array.isArray(actions) || !actions.length) { console.error('recording has no actions'); process.exit(2); }

// Structural ink-density block diff (identical to edit-debug.mjs / the harness):
// average luminance over ~8px blocks and count blocks whose ink differs. Robust
// to the anti-aliasing / rasteriser noise that makes a per-pixel diff read ~10%
// for identical text, so a faithful save approaches its ~3% floor and only real
// garbling (moved / missing / wiped text) spikes it.
// Per-block ink-density difference map. Returns the differing-block grid so both
// a whole-page average AND a localized (worst-strip) score can be derived.
function blockDiffGrid(a, b) {
  const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
  const BLK = 8 * DSF;
  const lum = (d, i) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  const gw = Math.max(1, Math.ceil(w / BLK)), gh = Math.max(1, Math.ceil(h / BLK));
  const grid = new Uint8Array(gw * gh);
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    let as = 0, bs = 0, n = 0;
    for (let yy = by * BLK; yy < Math.min(h, (by + 1) * BLK); yy++)
      for (let xx = bx * BLK; xx < Math.min(w, (bx + 1) * BLK); xx++) {
        const ai = (yy * a.width + xx) * 4, bi = (yy * b.width + xx) * 4;
        as += lum(a.data, ai); bs += lum(b.data, bi); n++;
      }
    if (n && Math.abs(as / n - bs / n) > 18) grid[by * gw + bx] = 1;
  }
  return { grid, gw, gh, ok: w >= 4 && h >= 4 };
}

function blockDiffPct(a, b) {
  const g = blockDiffGrid(a, b);
  if (!g.ok) return 100;
  let d = 0; for (let i = 0; i < g.grid.length; i++) d += g.grid[i];
  return Math.round((d / g.grid.length) * 10000) / 100;
}

// Whole-page average UNDER-reports a localized defect (a one-word re-spacing in a
// title is a tiny fraction of the page). Split into horizontal strips and return
// the WORST strip's diff % — this is how a subtle-but-real text change (dropped
// word, re-spaced line, overlap) is caught, the same granularity idea as
// edit-debug's per-textbox diff.
function worstStripPct(a, b, strips = 12) {
  const g = blockDiffGrid(a, b);
  if (!g.ok) return 100;
  const rowsPer = Math.max(1, Math.ceil(g.gh / strips));
  let worst = 0;
  for (let s = 0; s * rowsPer < g.gh; s++) {
    let d = 0, tot = 0;
    for (let by = s * rowsPer; by < Math.min(g.gh, (s + 1) * rowsPer); by++)
      for (let bx = 0; bx < g.gw; bx++) { tot++; d += g.grid[by * g.gw + bx]; }
    if (tot) worst = Math.max(worst, d / tot);
  }
  return Math.round(worst * 10000) / 100;
}

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--js-flags=--max-old-space-size=1536'], protocolTimeout: 200000 });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: DSF });
let crashed = false;
page.on('error', () => { crashed = true; console.error('  !! tab crashed'); });
page.on('pageerror', e => console.error('  PE>', e.message.split('\n')[0]));

async function loadBytes(b64, name) {
  await page.evaluate(async (b, nm) => {
    const bin = atob(b); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, nm);
  }, b64, name);
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 30000 });
}

// Screenshot the page's region. `hideChrome` strips the editor's textbox
// outlines / caret so the edit-mode canvas shot lines up with a plain saved
// render (both then show only the page's text on its background).
async function shotPage(hideChrome) {
  const rect = await page.evaluate((idx, hide) => {
    const ps = document.querySelectorAll('.pdf-page'); const pg = ps[idx] || ps[0];
    if (!pg) return null;
    if (hide && !document.getElementById('__dbgHideChrome')) {
      const st = document.createElement('style'); st.id = '__dbgHideChrome';
      st.textContent = '.json-edit-textbox,.json-edit-textbox-active,.json-edit-line,.json-edit-page *{outline:none !important;box-shadow:none !important;border-color:transparent !important;caret-color:transparent !important;}';
      document.head.appendChild(st);
    }
    if (hide) { try { const s = window.getSelection(); if (s) s.removeAllRanges(); } catch (_) {} if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); }
    pg.scrollIntoView({ block: 'start' });
    const r = pg.getBoundingClientRect();
    return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.min(r.width, 1240), height: Math.min(r.height, 880) };
  }, PAGE, !!hideChrome);
  if (!rect || rect.width < 4) return null;
  await new Promise(r => setTimeout(r, 300));
  return PNG.sync.read(Buffer.from(await page.screenshot({ clip: rect })));
}

// Wait until the page render stops changing before capturing. Large images
// (e.g. the brochure phone) decode asynchronously AFTER the first paint, so a
// fixed short delay screenshots a half-rendered page and reports a false
// "corruption". Poll the region until two consecutive shots match (or timeout).
async function settleRender(hideChrome, maxMs = 8000) {
  const start = Date.now();
  let prev = await shotPage(hideChrome);
  while (Date.now() - start < maxMs) {
    await new Promise(r => setTimeout(r, 600));
    const cur = await shotPage(hideChrome);
    if (prev && cur && blockDiffPct(prev, cur) < 0.5) return cur; // stable
    prev = cur;
  }
  return prev;
}

try {
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function' && typeof window.__keyPdfReplayActions === 'function' && window.__pdfJsonPageEditor);

  // 1. load source + replay the recorded edit
  await loadBytes(readFileSync(PDF_PATH).toString('base64'), 'source.pdf');
  await new Promise(r => setTimeout(r, 1500));
  console.log(`replaying ${actions.length} recorded actions…`);
  await page.evaluate((rec) => { window.__dbgDone = false; window.__keyPdfReplayActions(rec, { maxDelayMs: 600 }).then(() => window.__dbgDone = true, (e) => window.__dbgDone = 'err:' + e.message); }, recording);
  for (let i = 0; i < 60 && !crashed; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const done = await page.evaluate(() => window.__dbgDone).catch(() => 'evalfail');
    if (done === true) break;
    if (typeof done === 'string' && done.startsWith('err')) { console.error('replay error:', done); break; }
    if (done === 'evalfail') break;
  }
  if (crashed) { console.error('RESULT: tab crashed during replay'); await browser.close(); process.exit(1); }
  const inEdit = await page.evaluate(() => !!document.querySelector('.json-edit-page'));
  if (!inEdit) console.error('WARNING: replay did not enter edit mode — the recording may not match this PDF/layout.');
  await new Promise(r => setTimeout(r, 600));

  // 2. screenshot the on-screen edit canvas (ground truth = what the user edited)
  const edited = await settleRender(true);

  // 3. save (the same path the Save button uses) + reopen
  console.log('saving…');
  const savedB64 = await page.evaluate(async () => {
    const bytes = await window.__pdfJsonPageEditor.generatePdf();
    if (!bytes) return null;
    const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = ''; const CH = 0x8000;
    for (let i = 0; i < u.length; i += CH) bin += String.fromCharCode.apply(null, u.subarray(i, i + CH));
    return btoa(bin);
  });
  if (!savedB64) { console.error('RESULT: save produced no bytes'); await browser.close(); process.exit(1); }
  const savedBytes = Buffer.from(savedB64, 'base64');
  writeFileSync('/tmp/debugsave_output.pdf', savedBytes);
  await loadBytes(savedB64, 'saved.pdf');
  await new Promise(r => setTimeout(r, 600));

  // 4. screenshot the saved render (waiting for images to finish decoding) + diff
  const saved = await settleRender(false);
  if (!edited || !saved) { console.error('RESULT: could not capture screenshots'); await browser.close(); process.exit(1); }
  const diff = blockDiffPct(edited, saved);
  const worst = worstStripPct(edited, saved);
  if (SHOTS) {
    writeFileSync('/tmp/debugsave_edited.png', PNG.sync.write(edited));
    writeFileSync('/tmp/debugsave_saved.png', PNG.sync.write(saved));
  }

  // Fail if EITHER the whole page is broadly garbled OR any single strip spikes
  // (a localized defect the page average would hide). The strip bar is higher
  // than the page bar because one strip is a smaller sample with more AA noise.
  const STRIP_THRESHOLD = 12;
  const bad = diff > GARBLE_THRESHOLD || worst > STRIP_THRESHOLD;
  const verdict = bad ? 'SAVE CHANGED THE EDIT ✗' : 'save faithful ✓';
  console.log('\n================ DEBUG-SAVE ================');
  console.log(`  edited-canvas vs saved-render:  page ${diff}% (thr ${GARBLE_THRESHOLD}%)   worst-strip ${worst}% (thr ${STRIP_THRESHOLD}%)`);
  console.log(`  healthy floor ~3% (edit-DOM vs canvas rasteriser)`);
  console.log(`  VERDICT: ${verdict}`);
  console.log(`  saved PDF -> /tmp/debugsave_output.pdf`);
  if (SHOTS) console.log(`  shots -> /tmp/debugsave_{edited,saved}.png`);
  await browser.close();
  process.exit(bad ? 1 : 0);
} catch (e) {
  console.error('debug-save failed:', e && e.message ? e.message : e);
  try { await browser.close(); } catch (_) {}
  process.exit(2);
}
