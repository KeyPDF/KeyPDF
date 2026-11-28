// ghent-pixdiff.mjs — Ghent PDF Output Suite pixel-accuracy test.
//
// For each PDF: render with Ghostscript (ground truth) and our engine
// (Puppeteer), resize to same dimensions, pixel-diff.
//
// Pass criterion: diff% ≤ PASS_THRESHOLD (default 0.1%)
//
// Usage:
//   node src/node/ghent-pixdiff.mjs [--url=http://localhost:8000] [--shots] [--gs-cache]
//
// --shots    save all per-PDF diff images to /tmp/ghent-pixdiff/
// --gs-cache reuse GS renders from /tmp/ghent-gs-cache/ (skip re-render)
//
// Deps: puppeteer, pngjs  (already in node_modules)

import puppeteer from 'puppeteer';
import { PNG } from 'pngjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  readFileSync, writeFileSync, mkdirSync, readdirSync,
  statSync, existsSync, rmSync
} from 'node:fs';
import { join, basename } from 'node:path';

const GHENT_ROOT = '/home/tim/Downloads/ghent pdf/';
const GS_CACHE   = '/tmp/ghent-gs-cache';
const DIFF_DIR   = '/tmp/ghent-pixdiff';
const BASE_URL   = (process.argv.find(a => a.startsWith('--url=')) || '--url=http://127.0.0.1:8000').slice(6);
const SHOTS      = process.argv.includes('--shots');
const USE_CACHE  = process.argv.includes('--gs-cache');
const PASS_THRESHOLD = 0.1; // %

const GS_DPI  = 144;

// Tolerance: pixels differing by less than this per channel are accepted
// (handles anti-aliasing / minor CMYK→RGB rounding differences)
const PIX_TOLERANCE = 12; // per channel, out of 255

mkdirSync(GS_CACHE, { recursive: true });
if (SHOTS) mkdirSync(DIFF_DIR, { recursive: true });

// ── collect PDFs ──────────────────────────────────────────────────────────────
function collectPdfs(dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) { out.push(...collectPdfs(full)); continue; }
    if (!e.toLowerCase().endsWith('.pdf')) continue;
    if (/ReadMe|ReadMeFirst|Certification|Conformance/i.test(e)) continue;
    out.push(full);
  }
  return out.sort();
}
const FILES = collectPdfs(GHENT_ROOT);
console.log(`[ghent-pixdiff] ${FILES.length} test PDFs`);

// ── Ghostscript render ────────────────────────────────────────────────────────
function gsRenderPage1(pdfPath) {
  const key = basename(pdfPath, '.pdf');
  const out = join(GS_CACHE, key + '-gs.png');
  if (USE_CACHE && existsSync(out)) return out;

  const r = spawnSync('gs', [
    '-dNOPAUSE', '-dBATCH', '-dSAFER',
    '-sDEVICE=png16m', `-r${GS_DPI}`,
    '-dFirstPage=1', '-dLastPage=1',
    '-dGraphicsAlphaBits=4', '-dTextAlphaBits=4',
    `-sOutputFile=${out}`,
    pdfPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });

  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || '').toString().slice(0, 300);
    throw new Error(`gs failed (${r.status}): ${msg}`);
  }
  if (!existsSync(out)) throw new Error(`gs produced no output for ${key}`);
  return out;
}

// ── pixel diff ────────────────────────────────────────────────────────────────
function loadPng(pathOrBuf) {
  const buf = typeof pathOrBuf === 'string' ? readFileSync(pathOrBuf) : pathOrBuf;
  return PNG.sync.read(buf);
}

// Nearest-neighbor resize (fast, good enough for diff at same scale)
function resizePng(src, dstW, dstH) {
  const dst = new PNG({ width: dstW, height: dstH });
  dst.data = Buffer.alloc(dstW * dstH * 4);
  const xRatio = src.width  / dstW;
  const yRatio = src.height / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(src.height - 1, Math.floor(y * yRatio));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x * xRatio));
      const si = (sy * src.width + sx) * 4;
      const di = (y  * dstW       + x)  * 4;
      dst.data[di]   = src.data[si];
      dst.data[di+1] = src.data[si+1];
      dst.data[di+2] = src.data[si+2];
      dst.data[di+3] = 255;
    }
  }
  return dst;
}

// Returns diffPct (0–100) and, if SHOTS, a diff-image PNG buffer
function pixDiff(refPng, ourPng, label) {
  // Resize our render to GS reference size (GS is canonical)
  const ref = refPng;
  const our = (ourPng.width !== ref.width || ourPng.height !== ref.height)
    ? resizePng(ourPng, ref.width, ref.height)
    : ourPng;

  const total = ref.width * ref.height;
  let diffCount = 0;
  let diffImg = null;
  if (SHOTS) {
    diffImg = new PNG({ width: ref.width, height: ref.height });
    diffImg.data = Buffer.alloc(total * 4);
  }

  for (let i = 0; i < total; i++) {
    const ri = i * 4;
    const dr = Math.abs(ref.data[ri]   - our.data[ri]);
    const dg = Math.abs(ref.data[ri+1] - our.data[ri+1]);
    const db = Math.abs(ref.data[ri+2] - our.data[ri+2]);
    const isDiff = dr > PIX_TOLERANCE || dg > PIX_TOLERANCE || db > PIX_TOLERANCE;
    if (isDiff) diffCount++;
    if (diffImg) {
      if (isDiff) {
        diffImg.data[ri]   = 255; diffImg.data[ri+1] = 0;
        diffImg.data[ri+2] = 0;   diffImg.data[ri+3] = 255;
      } else {
        // Dim the reference image for context
        diffImg.data[ri]   = Math.round(ref.data[ri]   * 0.4);
        diffImg.data[ri+1] = Math.round(ref.data[ri+1] * 0.4);
        diffImg.data[ri+2] = Math.round(ref.data[ri+2] * 0.4);
        diffImg.data[ri+3] = 255;
      }
    }
  }

  const diffPct = (diffCount / total) * 100;
  if (SHOTS && diffImg) {
    writeFileSync(join(DIFF_DIR, label + '-diff.png'), PNG.sync.write(diffImg));
    writeFileSync(join(DIFF_DIR, label + '-ref.png'),  PNG.sync.write(ref));
    writeFileSync(join(DIFF_DIR, label + '-our.png'),  PNG.sync.write(our));
  }
  return diffPct;
}

// ── Puppeteer engine render ───────────────────────────────────────────────────
let browser = null, page = null;

const DSF = 2; // deviceScaleFactor: 2× produces canvas at 2px per CSS px.
               // At 1 CSS px/pt rendering, this gives 2 px/pt = 144 DPI,
               // matching GS output exactly (510×283 for 255pt×141pt pages).

async function freshBrowser() {
  if (browser) { try { await browser.close(); } catch (_) {} }
  const userDataDir = join('/tmp', `kp-ghentpix-${process.pid}-${Date.now()}`);
  browser = await puppeteer.launch({
    headless: 'new',
    userDataDir,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--js-flags=--max-old-space-size=4096'],
    protocolTimeout: 120000,
  });
  page = await browser.newPage();
  await page.setViewport({ width: 1800, height: 1400, deviceScaleFactor: DSF });
  await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
}

async function renderOurEngine(pdfPath) {
  const b64 = readFileSync(pdfPath).toString('base64');
  const name = basename(pdfPath);

  await page.evaluate(async (b64, nm) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, nm);
  }, b64, name);

  await page.waitForFunction(
    () => document.querySelectorAll('.pdf-page canvas').length > 0,
    { timeout: 40000 }
  );

  // Wait for render to settle (two consecutive canvas exports match)
  let prev = null;
  const start = Date.now();
  while (Date.now() - start < 12000) {
    await new Promise(r => setTimeout(r, 700));
    const cur = await page.evaluate(() => {
      const c = document.querySelector('.pdf-page canvas');
      return c ? c.toDataURL('image/png') : null;
    });
    if (!cur) continue;
    if (prev === cur) break;    // pixel-identical = settled
    prev = cur;
  }

  if (!prev) throw new Error('no canvas after settle');
  const b64img = prev.replace(/^data:image\/png;base64,/, '');
  return Buffer.from(b64img, 'base64');
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  await freshBrowser();

  const results = [];
  const RESTART_EVERY = 8;

  for (let i = 0; i < FILES.length; i++) {
    const file = FILES[i];
    const name = basename(file, '.pdf');

    if (i > 0 && i % RESTART_EVERY === 0) {
      try { await freshBrowser(); } catch (e) {
        console.error('  browser restart failed:', e.message);
      }
    }

    process.stdout.write(`[${String(i+1).padStart(2)}/${FILES.length}] ${name.padEnd(55)} `);

    let result;
    try {
      // 1. GS reference
      const gsPath = gsRenderPage1(file);
      const refPng = loadPng(gsPath);

      // 2. Our engine
      const ourBuf = await renderOurEngine(file);
      const ourPng = loadPng(ourBuf);

      // 3. Diff
      const diffPct = pixDiff(refPng, ourPng, name);
      const pass = diffPct <= PASS_THRESHOLD;
      const sym  = pass ? '✓' : '✗';
      console.log(`${sym}  diff=${diffPct.toFixed(3)}%  ${pass ? 'PASS' : 'FAIL'}`);
      result = { name, file: file.replace(GHENT_ROOT, ''), diffPct, pass };
    } catch (e) {
      console.log(`✗  ERROR: ${e.message.slice(0, 120)}`);
      result = { name, file: file.replace(GHENT_ROOT, ''), diffPct: 100, pass: false, error: e.message };
      try { await freshBrowser(); } catch (_) {}
    }

    results.push(result);
  }

  if (browser) { try { await browser.close(); } catch (_) {} }

  // ── summary ────────────────────────────────────────────────────────────────
  const failures = results.filter(r => !r.pass);
  console.log(`\n========== GHENT PIXEL-DIFF RESULTS ==========`);
  console.log(`  PASS  ${results.filter(r => r.pass).length}/${results.length}`);
  console.log(`  FAIL  ${failures.length}/${results.length}`);
  if (failures.length) {
    console.log('\nFAILURES (sorted by diff%):');
    for (const r of failures.sort((a, b) => b.diffPct - a.diffPct)) {
      console.log(`  [${r.diffPct.toFixed(2).padStart(6)}%] ${r.name}`);
      if (r.error) console.log(`           ERR: ${r.error.slice(0, 100)}`);
    }
  }

  writeFileSync('ghent-pixdiff-results.json',
    JSON.stringify({ threshold: PASS_THRESHOLD, results }, null, 2));
  console.log(`\nResults → ghent-pixdiff-results.json`);
  if (SHOTS) console.log(`Diff images → ${DIFF_DIR}/`);

  process.exit(failures.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
