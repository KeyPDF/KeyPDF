// robustness-harness.mjs — launch-readiness batch test.
//
// Hands-on demo + arbitrary user uploads => the win condition is NOT "edits
// everything", it is "never crashes, never hangs, never corrupts a save, and
// is honest when it can't help". This harness throws a whole corpus of real
// PDFs at the full pipeline the way a stranger would — FULLY AUTOMATED, it never
// edits a file by hand:
//
//   load -> screenshot(edit mode) -> type a char -> save -> reopen saved ->
//   screenshot(saved) -> PIXEL-DIFF the two renders
//
// The pixel diff is the point: a save can produce a STRUCTURALLY valid PDF whose
// text is garbled/overlapping/missing — structural checks pass, the demo dies.
// Comparing "what the user saw while editing" against "what the saved file
// renders" catches exactly that. A clean save ≈ 0% diff (only the one typed
// glyph moved); a corrupt save spikes. Every stage has a hard timeout so a hang
// is caught, not awaited. Output is a ranked failure map: CRASH/HANG first (they
// kill a live demo), then SAVE_GARBLED (pixel diff), then corrupt/couldn't-edit.
//
// Usage:
//   node node/robustness-harness.mjs <corpusDir> [limit] [--shuffle] [--qpdf] [--shots] [--out=file.jsonl]
//     limit      max files to test (default 60; use 0 or 'all' for everything)
//     --shuffle  random sample instead of first-N (seedable via SEED=<n>)
//     --diff=N   pixel block-diff %% above which a save is SAVE_GARBLED (default 6)
//     --shots    write edit/saved/diff PNGs for garbled files into robustness-out/
//     --qpdf     also run `qpdf --check` on each saved PDF (stronger, slower)
//     --keepbad  copy failing inputs into ./robustness-out/<CATEGORY>/ for triage
//
// Requires: python no_cache_server.py on :8000, puppeteer + pngjs (repo node_modules).
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PNG } from 'pngjs';

const CORPUS = process.argv[2];
if (!CORPUS) { console.error('usage: node node/robustness-harness.mjs <corpusDir> [limit] [--shuffle] [--qpdf] [--keepbad]'); process.exit(2); }
const rawLimit = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '60';
const LIMIT = (rawLimit === 'all' || rawLimit === '0') ? Infinity : (parseInt(rawLimit, 10) || 60);
const SHUFFLE = process.argv.includes('--shuffle');
const QPDF = process.argv.includes('--qpdf');
const KEEPBAD = process.argv.includes('--keepbad');
const SHOTS = process.argv.includes('--shots');
// Garble threshold on the block-ink-density diff of EDITED (edit-mode DOM
// render) vs SAVED (viewer canvas render). Calibrated from the corpus, not
// guessed: a faithful save lands at a ~3% NOISE FLOOR — not ~0% — because the
// edit overlay and the canvas use different glyph rasterisers, so identical text
// still differs sub-pixel (measured 3.2% on visually-identical pages). Real
// garbling (overlapping/missing/wiped text) jumps to 9-20%. 6% sits cleanly
// between the healthy floor and real corruption. (A literal 0% would actually be
// suspicious — it implies the save flattened the page to an image, destroying
// editability.) Raw diff is recorded per file so borderline cases get eyeballed.
const DIFF_THRESH = Number((process.argv.find(a => a.startsWith('--diff=')) || '--diff=6').slice(7)) || 6;
const OUT = (process.argv.find(a => a.startsWith('--out=')) || '--out=robustness-results.jsonl').slice(6);
const OUTDIR = 'robustness-out';
const DSF = 2; // screenshot device scale for the render diff

// Per-stage hard timeouts (ms). A stage that blows these is a HANG — the exact
// thing that freezes a demo — and is recorded as such, not awaited forever.
const T = { load: 45000, edit: 30000, type: 12000, save: 90000, reopen: 45000 };
// Restart the browser every N files: the tab accumulates memory across a long
// batch and a stale renderer would mis-attribute a later file's crash.
const RESTART_EVERY = Number(process.env.RESTART_EVERY) || 20;

function listPdfs(dir) {
  return readdirSync(dir).filter(f => f.toLowerCase().endsWith('.pdf')).sort().map(f => join(dir, f));
}
function shuffle(arr, seed) {
  let s = seed || Number(process.env.SEED) || 12345;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// --skip=N resumes an interrupted batch at file N+1 (applied after sort/shuffle,
// so the ordering matches the aborted run's [n/total] counter).
const SKIP = Number((process.argv.find(a => a.startsWith('--skip=')) || '--skip=0').slice(7)) || 0;
let files = listPdfs(CORPUS);
if (SHUFFLE) files = shuffle(files);
if (SKIP > 0) files = files.slice(SKIP);
if (files.length > LIMIT) files = files.slice(0, LIMIT);
console.log(`[harness] corpus=${CORPUS}  testing ${files.length} of ${listPdfs(CORPUS).length} PDFs  qpdf=${QPDF}`);

// Categories, ordered worst -> least severe. First matching (worst) wins.
// SCANNED is NOT a failure: a scan (image page, no real text — the tool OCRs it)
// was never going to round-trip as editable text, so holding its save to the
// text-fidelity bar is meaningless. It is split out so the headline number is
// "of genuine TEXT PDFs, how many edit+save cleanly". A scan that CRASHES or
// HANGS is still a real bug and keeps that (worse) category.
const CATS = ['CRASH', 'LOAD_HANG', 'LOAD_FAIL', 'EDIT_HANG', 'EDIT_FAIL', 'NO_TEXTBOX',
              'TYPE_HANG', 'SAVE_HANG', 'SAVE_FAIL', 'SAVE_CORRUPT', 'REOPEN_FAIL',
              'SAVE_GARBLED', 'QPDF_ERROR', 'SCANNED', 'OK'];

// Structural ink-density block diff (same approach as node/edit-debug.mjs):
// average luminance over ~8px blocks and count blocks whose ink differs. This is
// robust to the anti-aliasing / rasteriser noise that makes a per-pixel diff read
// ~10% for identical text, so a faithful save approaches 0% and only real
// garbling (moved / missing / overlapping glyphs) spikes it.
function blockDiffPct(aPng, bPng) {
  const w = Math.min(aPng.width, bPng.width), h = Math.min(aPng.height, bPng.height);
  if (w < 4 || h < 4) return 100;
  const BLK = 8 * DSF;
  const lum = (d, i) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  const gw = Math.ceil(w / BLK), gh = Math.ceil(h / BLK);
  let diff = 0; const total = gw * gh;
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    let aSum = 0, bSum = 0, n = 0;
    for (let yy = by * BLK; yy < Math.min(h, (by + 1) * BLK); yy++)
      for (let xx = bx * BLK; xx < Math.min(w, (bx + 1) * BLK); xx++) {
        const ai = (yy * aPng.width + xx) * 4, bi = (yy * bPng.width + xx) * 4;
        aSum += lum(aPng.data, ai); bSum += lum(bPng.data, bi); n++;
      }
    if (n && Math.abs(aSum / n - bSum / n) > 18) diff++;
  }
  return Math.round((diff / total) * 10000) / 100;
}
const counts = Object.fromEntries(CATS.map(c => [c, 0]));
const results = [];

function withTimeout(promise, ms, tag) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`__HANG__:${tag}`)), ms); });
  return Promise.race([promise.finally(() => clearTimeout(t)), timeout]);
}

// Structural PDF sanity in Node (fast, no deps): header, %%EOF, a startxref, and
// at least one object + trailer-ish marker. Catches truncated / empty / garbage
// saves without needing qpdf on every file.
function structurallyValid(bytes) {
  if (!bytes || bytes.length < 400) return { ok: false, why: 'too-small' };
  const head = Buffer.from(bytes.slice(0, 8)).toString('latin1');
  if (!head.startsWith('%PDF-')) return { ok: false, why: 'no-header' };
  const tailStr = Buffer.from(bytes.slice(-2048)).toString('latin1');
  if (!/%%EOF\s*$/.test(tailStr.trimEnd() + '\n') && !tailStr.includes('%%EOF')) return { ok: false, why: 'no-eof' };
  const whole = Buffer.from(bytes).toString('latin1');
  if (!whole.includes('startxref')) return { ok: false, why: 'no-startxref' };
  if (!/\d+\s+\d+\s+obj/.test(whole)) return { ok: false, why: 'no-objects' };
  return { ok: true };
}

let browser = null, page = null, crashedFlag = null, browserUserDataDir = null;
async function freshPage() {
  // A poisoned/hung browser can make browser.close() itself hang, leaking the
  // Chrome process (which then eats host RAM and wedges later launches). Race the
  // graceful close against a short timeout, then SIGKILL the process directly.
  const old = browser;
  const oldDataDir = browserUserDataDir;
  if (old) {
    const proc = old.process && old.process();
    try {
      await Promise.race([old.close(), new Promise((_, r) => setTimeout(() => r(new Error('close-timeout')), 8000))]);
    } catch (_) {
      try { if (proc && proc.pid) process.kill(proc.pid, 'SIGKILL'); } catch (__) {}
    }
  }
  // Delete the CLOSED browser's profile dir. Over a 1000-file run the harness
  // recycles the browser 50+ times; puppeteer's default profile dirs pile up in
  // /tmp (tmpfs) until it fills, at which point EVERY later launch dies with
  // net::ERR_INSUFFICIENT_RESOURCES and the whole run mis-labels files as CRASH.
  // A tracked userDataDir we own + rm on recycle keeps at most one alive. Also
  // sweep any orphaned puppeteer profiles from earlier aborted runs.
  if (oldDataDir) { try { rmSync(oldDataDir, { recursive: true, force: true }); } catch (_) {} }
  try {
    for (const d of readdirSync('/tmp')) {
      if (d.startsWith('kp-rob-profile-') || d.startsWith('puppeteer_dev_chrome_profile-')) {
        const full = join('/tmp', d);
        if (full !== browserUserDataDir) { try { rmSync(full, { recursive: true, force: true }); } catch (_) {} }
      }
    }
  } catch (_) {}
  browserUserDataDir = join('/tmp', `kp-rob-profile-${process.pid}-${Date.now()}`);
  browser = await puppeteer.launch({ headless: 'new', userDataDir: browserUserDataDir, args: ['--no-sandbox', '--js-flags=--max-old-space-size=2048'], protocolTimeout: 120000 });
  page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 1000, deviceScaleFactor: DSF });
  crashedFlag = { crashed: false };
  const cf = crashedFlag;
  page.on('error', () => { cf.crashed = true; });
  await page.goto(process.env.HARNESS_URL || 'http://127.0.0.1:8000/', { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
}

async function loadPdf(bytesB64, name) {
  await page.evaluate(async (b64, nm) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, nm);
  }, bytesB64, name);
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: T.load - 2000 });
}

// Screenshot page 0's region. `editChrome` strips the editor's textbox
// outlines / caret / selection so the edit-mode shot shows ONLY the page's text
// on its background — directly comparable to the saved file's view render.
async function shotPage0(editChrome) {
  const rect = await page.evaluate((hideChrome) => {
    const pg = document.querySelector('.pdf-page');
    if (!pg) return null;
    if (hideChrome && !document.getElementById('__robHideChrome')) {
      // Neutralise every visual the editor adds on top of the page text so an
      // edit-mode screenshot lines up pixel-for-pixel with a plain view render.
      const st = document.createElement('style'); st.id = '__robHideChrome';
      st.textContent = `.json-edit-textbox,.json-edit-textbox-active,.json-edit-line,.json-edit-page *{
        outline:none !important;box-shadow:none !important;border-color:transparent !important;
        caret-color:transparent !important;}
        .json-edit-textbox::selection,.json-edit-line ::selection{background:transparent !important;}
        .json-edit-textbox *::selection{background:transparent !important;}`;
      document.head.appendChild(st);
    }
    if (hideChrome) {
      try { const s = window.getSelection(); if (s) s.removeAllRanges(); } catch (_) {}
      try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (_) {}
    }
    pg.scrollIntoView({ block: 'start' });
    const r = pg.getBoundingClientRect();
    return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.min(r.width, 1180), height: Math.min(r.height, 980) };
  }, !!editChrome);
  if (!rect || rect.width < 4 || rect.height < 4) return null;
  await new Promise(r => setTimeout(r, 300));
  const buf = await page.screenshot({ clip: rect });
  return PNG.sync.read(Buffer.from(buf));
}

// Screenshot page 0 only once the render has SETTLED (two consecutive shots
// match). Large scan/photo JPEGs decode asynchronously well after first paint;
// a fixed-delay shot catches the page before its images land and mislabels a
// perfectly good save as SAVE_GARBLED (the dominant false-positive in the
// 0000-corpus run: white/blank "saved" shots whose PDFs poppler renders fine).
async function shotPage0Settled(editChrome, maxMs = 8000) {
  const start = Date.now();
  let prev = await shotPage0(editChrome);
  while (Date.now() - start < maxMs) {
    await new Promise(r => setTimeout(r, 700));
    const cur = await shotPage0(editChrome);
    if (prev && cur && blockDiffPct(prev, cur) < 0.5) return cur;
    prev = cur;
  }
  return prev;
}

async function runOne(file) {
  const name = basename(file);
  const rec = { file: name, category: 'OK', stage: 'done', detail: '', ms: {} };
  const isCrash = () => crashedFlag && crashedFlag.crashed;
  const b64 = readFileSync(file).toString('base64');

  // ---- LOAD ----
  let t0 = Date.now();
  try {
    await withTimeout(loadPdf(b64, name), T.load, 'load');
  } catch (e) {
    rec.ms.load = Date.now() - t0;
    if (isCrash() || /Target closed|detached|Session closed/.test(e.message)) { rec.category = 'CRASH'; rec.stage = 'load'; }
    else if (e.message.startsWith('__HANG__')) { rec.category = 'LOAD_HANG'; rec.stage = 'load'; }
    else { rec.category = 'LOAD_FAIL'; rec.stage = 'load'; rec.detail = e.message.slice(0, 160); }
    return rec;
  }
  rec.ms.load = Date.now() - t0;
  await new Promise(r => setTimeout(r, 800));

  // ---- ENTER EDIT (page 0) ----
  t0 = Date.now();
  let boxCount = 0;
  try {
    boxCount = await withTimeout(page.evaluate(async () => {
      window.__currentPageIndex = 0;
      await window.__pdfJsonPageEditor.enter();
      await new Promise(r => setTimeout(r, 1200));
      return document.querySelectorAll('.json-edit-textbox').length;
    }), T.edit, 'edit');
  } catch (e) {
    rec.ms.edit = Date.now() - t0;
    if (isCrash() || /Target closed|detached|Session closed/.test(e.message)) { rec.category = 'CRASH'; rec.stage = 'edit'; }
    else if (e.message.startsWith('__HANG__')) { rec.category = 'EDIT_HANG'; rec.stage = 'edit'; }
    else { rec.category = 'EDIT_FAIL'; rec.stage = 'edit'; rec.detail = e.message.slice(0, 160); }
    return rec;
  }
  rec.ms.edit = Date.now() - t0;
  rec.boxes = boxCount;
  if (isCrash()) { rec.category = 'CRASH'; rec.stage = 'edit-after'; return rec; }
  if (!boxCount) { rec.category = 'NO_TEXTBOX'; rec.stage = 'edit'; return rec; }

  // Is page 0 a SCAN? The tool OCRs image-only pages on edit entry, tagging the
  // resulting runs __ocr. If the page's text is mostly OCR-derived, it's a scan,
  // not a real text PDF — its save can't be held to the text-fidelity bar, so a
  // pixel diff below is recorded as SCANNED (not a corruption bug).
  try {
    const k = await page.evaluate(() => {
      const m = window.__pdfJsonPageEditor && window.__pdfJsonPageEditor.state && window.__pdfJsonPageEditor.state.model;
      const els = (m && m.page && m.page.elements) || [];
      const text = els.filter(e => e && e.type === 'text' && !e.__jsonOmitted);
      const ocr = text.filter(e => e.__ocr);
      return { text: text.length, ocr: ocr.length };
    });
    rec.scanned = k.text > 0 && (k.ocr / k.text) > 0.5;
  } catch (_) { rec.scanned = false; }

  // ---- TYPE a character into the first editable span ----
  t0 = Date.now();
  try {
    const typed = await withTimeout((async () => {
      const ok = await page.evaluate(() => {
        for (const b of document.querySelectorAll('.json-edit-textbox')) {
          const span = b.querySelector('span[data-source-index]');
          if (span && span.firstChild && (span.textContent || '').trim().length) {
            b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            const r = document.createRange();
            r.setStart(span.firstChild, 0); r.setEnd(span.firstChild, Math.min(1, span.firstChild.length || 0));
            const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
            return true;
          }
        }
        return false;
      });
      if (ok) { await page.keyboard.type('X'); await new Promise(r => setTimeout(r, 300)); }
      return ok;
    })(), T.type, 'type');
    rec.typed = typed;
  } catch (e) {
    rec.ms.type = Date.now() - t0;
    if (isCrash() || /Target closed/.test(e.message)) { rec.category = 'CRASH'; rec.stage = 'type'; }
    else if (e.message.startsWith('__HANG__')) { rec.category = 'TYPE_HANG'; rec.stage = 'type'; }
    else { rec.category = 'EDIT_FAIL'; rec.stage = 'type'; rec.detail = e.message.slice(0, 160); }
    return rec;
  }
  rec.ms.type = Date.now() - t0;

  // Capture what the user SEES while editing (with the typed 'X', chrome hidden).
  // Diffed later against the saved-file render: the intended edit is present in
  // BOTH, so it cancels out and only save-corruption remains.
  let editShot = null;
  try { editShot = await withTimeout(shotPage0Settled(true), 25000, 'shot'); } catch (_) {}

  // ---- SAVE ----
  t0 = Date.now();
  let savedB64 = null;
  try {
    savedB64 = await withTimeout(page.evaluate(async () => {
      const bytes = await window.__pdfJsonPageEditor.generatePdf();
      if (!bytes) return null;
      let bin = ''; const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const CH = 0x8000;
      for (let i = 0; i < u.length; i += CH) bin += String.fromCharCode.apply(null, u.subarray(i, i + CH));
      return btoa(bin);
    }), T.save, 'save');
  } catch (e) {
    rec.ms.save = Date.now() - t0;
    if (isCrash() || /Target closed/.test(e.message)) { rec.category = 'CRASH'; rec.stage = 'save'; }
    else if (e.message.startsWith('__HANG__')) { rec.category = 'SAVE_HANG'; rec.stage = 'save'; }
    else { rec.category = 'SAVE_FAIL'; rec.stage = 'save'; rec.detail = e.message.slice(0, 160); }
    return rec;
  }
  rec.ms.save = Date.now() - t0;
  if (!savedB64) { rec.category = 'SAVE_FAIL'; rec.stage = 'save'; rec.detail = 'generatePdf returned null'; return rec; }

  const savedBytes = Buffer.from(savedB64, 'base64');
  rec.savedBytes = savedBytes.length;
  const struct = structurallyValid(savedBytes);
  if (!struct.ok) { rec.category = 'SAVE_CORRUPT'; rec.stage = 'validate'; rec.detail = struct.why; if (KEEPBAD) stashBad(rec.category, file, savedBytes); return rec; }

  if (QPDF) {
    const tmp = join('/tmp', `rob_${name}`);
    try {
      writeFileSync(tmp, savedBytes);
      execFileSync('qpdf', ['--check', tmp], { stdio: 'pipe' });
    } catch (e) {
      // qpdf exit 2 = errors (corrupt), exit 3 = warnings only (tolerable).
      if (e.status === 2) { rec.category = 'QPDF_ERROR'; rec.stage = 'validate'; rec.detail = 'qpdf --check errors'; if (KEEPBAD) stashBad(rec.category, file, savedBytes); try { rmSync(tmp, { force: true }); } catch (_) {} return rec; }
    } finally {
      // Delete the per-file qpdf scratch PDF. Left behind, 1000 saved PDFs pile
      // up to >1GB in /tmp (tmpfs) and eventually starve chromium launches — the
      // same class of failure as the profile leak, just slower.
      try { rmSync(tmp, { force: true }); } catch (_) {}
    }
  }

  // ---- REOPEN saved file + PIXEL-DIFF (edited vs saved) ----
  // The launch-critical check: does the saved file RENDER like what the user
  // just edited, or did the save silently garble/drop text? A structurally valid
  // PDF with overlapping/missing glyphs passes every check above and still kills
  // the demo. Compare the edit-mode render (edited) against the saved render.
  if (editShot) {
    t0 = Date.now();
    let savedShot = null;
    try {
      savedShot = await withTimeout((async () => {
        await loadPdf(savedB64, 'saved_' + name);
        await new Promise(r => setTimeout(r, 900));
        return shotPage0Settled(false);
      })(), T.reopen, 'reopen');
    } catch (e) {
      rec.ms.reopen = Date.now() - t0;
      if (isCrash() || /Target closed/.test(e.message)) { rec.category = 'CRASH'; rec.stage = 'reopen'; return rec; }
      // Saved file the tool itself can't reopen/render = a corrupt save.
      rec.category = 'REOPEN_FAIL'; rec.stage = 'reopen'; rec.detail = (e.message || '').slice(0, 120);
      if (KEEPBAD) stashBad(rec.category, file, savedBytes);
      return rec;
    }
    rec.ms.reopen = Date.now() - t0;
    if (savedShot) {
      const d = blockDiffPct(editShot, savedShot);
      rec.diffPct = d;                         // raw value recorded for calibration
      if (rec.scanned) {
        // A scan round-tripping imperfectly is expected, not a text-editing bug.
        rec.category = 'SCANNED'; rec.stage = 'render-diff'; rec.detail = `scan, diff ${d}%`;
      } else if (d > DIFF_THRESH) {
        rec.category = 'SAVE_GARBLED'; rec.stage = 'render-diff'; rec.detail = `${d}% > ${DIFF_THRESH}%`;
        if (KEEPBAD || SHOTS) stashBad(rec.category, file, savedBytes);
        if (SHOTS) { try { const dir = join(OUTDIR, 'SAVE_GARBLED'); mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, name + '.edited.png'), PNG.sync.write(editShot));
          writeFileSync(join(dir, name + '.saved.png'), PNG.sync.write(savedShot)); } catch (_) {} }
      }
    }
  }
  return rec;
}

function stashBad(cat, srcFile, savedBytes) {
  try {
    const d = join(OUTDIR, cat); mkdirSync(d, { recursive: true });
    copyFileSync(srcFile, join(d, basename(srcFile)));
    if (savedBytes) writeFileSync(join(d, basename(srcFile).replace(/\.pdf$/i, '') + '.SAVED.pdf'), savedBytes);
  } catch (_) {}
}

// ---- main loop ----
// Same rationale as the post-HANG recycle: a transient freshPage failure must
// never abort the whole batch.
async function freshPageSafe() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await freshPage(); return; }
    catch (e) { console.warn(`[harness] freshPage retry ${attempt + 1}/3: ${String(e.message || e).slice(0, 80)}`); }
  }
}
const started = Date.now();
await freshPageSafe();
for (let i = 0; i < files.length; i++) {
  if (i > 0 && i % RESTART_EVERY === 0) { await freshPageSafe(); }
  // A crash mid-file poisons the page for the NEXT file too — recycle on crash.
  if (crashedFlag.crashed) { await freshPageSafe(); }
  let rec;
  try {
    rec = await runOne(files[i]);
  } catch (e) {
    rec = { file: basename(files[i]), category: /Target closed|Protocol error|Session closed/.test(e.message) ? 'CRASH' : 'LOAD_FAIL', stage: 'harness', detail: e.message.slice(0, 160) };
  }
  if (crashedFlag.crashed && rec.category === 'OK') rec.category = 'CRASH';
  counts[rec.category] = (counts[rec.category] || 0) + 1;
  results.push(rec);
  if (KEEPBAD && rec.category !== 'OK' && rec.category !== 'NO_TEXTBOX' && rec.category !== 'SCANNED') stashBad(rec.category, files[i], null);
  const tag = rec.category === 'OK' ? 'ok  ' : rec.category;
  process.stdout.write(`[${String(i + 1).padStart(4)}/${files.length}] ${tag.padEnd(12)} ${rec.file}${rec.category !== 'OK' ? `  (${rec.stage}${rec.detail ? ': ' + rec.detail : ''})` : ''}\n`);
  // Recycle the browser after a crash OR a HANG. A hung stage (esp. SAVE_HANG)
  // leaves the page stuck on a never-resolving promise, so EVERY later file then
  // LOAD_HANGs — a cascade that mis-labels good files. A fresh page isolates each
  // file's true outcome. (This makes the run slower on a poisoned file but keeps
  // the results trustworthy, which is the whole point.)
  if (crashedFlag.crashed || /HANG$/.test(rec.category) || rec.category === 'REOPEN_FAIL') {
    // freshPage itself can fail transiently (page load timeout while the
    // machine is under batch load) — an escaped exception here killed a
    // 1000-file overnight run at file 375. Retry a few times, then continue;
    // the next file's load will surface any persistent breakage as ITS result.
    await freshPageSafe();
  }
}
try { await browser.close(); } catch (_) {}

// ---- report ----
writeFileSync(OUT, results.map(r => JSON.stringify(r)).join('\n') + '\n');
const elapsed = ((Date.now() - started) / 1000).toFixed(0);
console.log(`\n================ ROBUSTNESS SUMMARY (${files.length} files, ${elapsed}s) ================`);
const demoBlocking = ['CRASH', 'LOAD_HANG', 'EDIT_HANG', 'TYPE_HANG', 'SAVE_HANG', 'SAVE_CORRUPT', 'REOPEN_FAIL', 'SAVE_GARBLED', 'QPDF_ERROR'];
for (const c of CATS) {
  if (!counts[c]) continue;
  const pct = ((counts[c] / files.length) * 100).toFixed(1);
  const flag = demoBlocking.includes(c) ? '  <== DEMO-BLOCKING' : (c === 'OK' ? '  ✓' : '');
  console.log(`  ${c.padEnd(13)} ${String(counts[c]).padStart(4)}  ${pct.padStart(5)}%${flag}`);
}
const blockCount = demoBlocking.reduce((s, c) => s + (counts[c] || 0), 0);
console.log(`  ${'-'.repeat(30)}`);
// Headline that matters: exclude SCANNED + NO_TEXTBOX (not real text PDFs the
// editor targets) so the rate reflects "genuine text PDF edits+saves cleanly".
const scanned = counts.SCANNED || 0, notext = counts.NO_TEXTBOX || 0;
const textPdfs = files.length - scanned - notext;
const textOk = counts.OK || 0;
const textBlock = ['CRASH', 'LOAD_HANG', 'EDIT_HANG', 'TYPE_HANG', 'SAVE_HANG', 'SAVE_CORRUPT', 'REOPEN_FAIL', 'SAVE_GARBLED', 'QPDF_ERROR', 'EDIT_FAIL', 'LOAD_FAIL']
  .reduce((s, c) => s + (counts[c] || 0), 0);
console.log(`  ALL ${files.length}:  OK=${((textOk / files.length) * 100).toFixed(1)}%  demo-blocking=${blockCount} (${((blockCount / files.length) * 100).toFixed(1)}%)  scanned=${scanned}  no-text=${notext}`);
if (textPdfs > 0)
  console.log(`  TEXT PDFs ONLY (${textPdfs}, excl scanned+no-text):  clean=${((textOk / textPdfs) * 100).toFixed(1)}%   broken=${((textBlock / textPdfs) * 100).toFixed(1)}%   <== the number that matters`);

// Render-fidelity distribution: calibrate the healthy band from real data. A
// text-preserving save clusters low (~≤0.5%); 0.00% is SUSPICIOUS (a page
// flattened to an image would score ~0 while destroying editability), high
// values are garbling. This shows where the corpus actually lands.
const diffs = results.map(r => r.diffPct).filter(d => typeof d === 'number').sort((a, b) => a - b);
if (diffs.length) {
  const q = p => diffs[Math.min(diffs.length - 1, Math.floor(p * diffs.length))];
  const zeros = diffs.filter(d => d === 0).length;
  console.log(`  render-diff over ${diffs.length} saves: p50=${q(0.5)}%  p90=${q(0.9)}%  p99=${q(0.99)}%  max=${diffs[diffs.length - 1]}%`);
  console.log(`  healthy floor ≈ 3% (edit-DOM vs canvas rasteriser)   garble threshold=${DIFF_THRESH}%   suspiciously-perfect(0%)=${zeros}`);
}
console.log(`  results -> ${OUT}${KEEPBAD || SHOTS ? `   artifacts -> ${OUTDIR}/<CATEGORY>/` : ''}`);
process.exit(blockCount ? 1 : 0);
