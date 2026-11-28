// ghent-test.mjs — Ghent PDF Output Suite v5.0 viewer conformance test.
//
// Tests every Ghent patch PDF against our viewer:
//   load → render page 1 → screenshot → classify (OK / BLANK / DARK / CRASH / ERROR)
//
// Usage:
//   node src/node/ghent-test.mjs [--shots] [--out=results.json] [--url=http://localhost:8000]
//
// Requires: python no_cache_server.py on :8000, puppeteer in node_modules.

import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { PNG } from 'pngjs';

const GHENT_ROOT = '/home/tim/Downloads/ghent pdf/';
const BASE_URL = (process.argv.find(a => a.startsWith('--url=')) || '--url=http://127.0.0.1:8000').slice(6);
const SHOTS = process.argv.includes('--shots');
const OUT = (process.argv.find(a => a.startsWith('--out=')) || '--out=ghent-results.json').slice(6);
const OUTDIR = 'ghent-out';

const T = { load: 45000, render: 15000 };
const DSF = 2;

function collectPdfs(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectPdfs(full));
    } else if (entry.toLowerCase().endsWith('.pdf')) {
      if (/ReadMe|Reference|Certification|Conformance|ReadMeFirst/i.test(entry)) continue;
      results.push(full);
    }
  }
  return results.sort();
}

const files = collectPdfs(GHENT_ROOT);
console.log(`[ghent] Found ${files.length} test PDFs`);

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

function darkFrac(png) {
  if (!png || png.width < 4 || png.height < 4) return 0;
  const BLK = 8 * DSF, w = png.width, h = png.height;
  const lum = (d, i) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  const gw = Math.ceil(w / BLK), gh = Math.ceil(h / BLK);
  let dark = 0;
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    let sum = 0, n = 0;
    for (let yy = by * BLK; yy < Math.min(h, (by + 1) * BLK); yy++)
      for (let xx = bx * BLK; xx < Math.min(w, (bx + 1) * BLK); xx++) {
        sum += lum(png.data, (yy * w + xx) * 4); n++;
      }
    if (n && sum / n < 30) dark++;
  }
  return dark / (gw * gh);
}

function blankFrac(png) {
  if (!png || png.width < 4 || png.height < 4) return 1;
  const BLK = 8 * DSF, w = png.width, h = png.height;
  const lum = (d, i) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  const gw = Math.ceil(w / BLK), gh = Math.ceil(h / BLK);
  let blank = 0;
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    let sum = 0, n = 0;
    for (let yy = by * BLK; yy < Math.min(h, (by + 1) * BLK); yy++)
      for (let xx = bx * BLK; xx < Math.min(w, (bx + 1) * BLK); xx++) {
        sum += lum(png.data, (yy * w + xx) * 4); n++;
      }
    if (n && sum / n > 248) blank++;
  }
  return blank / (gw * gh);
}

function withTimeout(promise, ms, tag) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`__HANG__:${tag}`)), ms);
  });
  return Promise.race([promise.finally(() => clearTimeout(t)), timeout]);
}

if (SHOTS) mkdirSync(OUTDIR, { recursive: true });

let browser = null, page = null, crashedFlag = null;

async function freshPage() {
  if (browser) { try { await browser.close(); } catch (_) {} }
  // Clean up old user data dirs
  try {
    for (const d of readdirSync('/tmp')) {
      if (d.startsWith('kp-ghent-profile-')) {
        try { rmSync(join('/tmp', d), { recursive: true, force: true }); } catch (_) {}
      }
    }
  } catch (_) {}
  const userDataDir = join('/tmp', `kp-ghent-profile-${process.pid}-${Date.now()}`);
  browser = await puppeteer.launch({
    headless: 'new',
    userDataDir,
    args: ['--no-sandbox', '--js-flags=--max-old-space-size=4096'],
    protocolTimeout: 120000,
  });
  page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 900, deviceScaleFactor: DSF });
  crashedFlag = { crashed: false };
  page.on('error', () => { crashedFlag.crashed = true; });
  await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
}

async function loadPdf(b64, name) {
  await page.evaluate(async (b64, nm) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, nm);
  }, b64, name);
  // Wait for page canvas to appear
  await page.waitForFunction(
    () => document.querySelectorAll('.pdf-page canvas').length > 0,
    { timeout: T.load - 5000 }
  );
}

async function shotPage0() {
  const rect = await page.evaluate(() => {
    const pg = document.querySelector('.pdf-page');
    if (!pg) return null;
    pg.scrollIntoView({ block: 'start' });
    const r = pg.getBoundingClientRect();
    return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.min(r.width, 1180), height: Math.min(r.height, 880) };
  });
  if (!rect || rect.width < 4 || rect.height < 4) return null;
  await new Promise(r => setTimeout(r, 300));
  const buf = await page.screenshot({ clip: rect });
  return PNG.sync.read(Buffer.from(buf));
}

// Wait for render to settle (two consecutive shots match within threshold)
async function shotSettled(maxMs = 8000) {
  const start = Date.now();
  let prev = await shotPage0();
  while (Date.now() - start < maxMs) {
    await new Promise(r => setTimeout(r, 700));
    const cur = await shotPage0();
    if (prev && cur && blockDiffPct(prev, cur) < 0.5) return cur;
    prev = cur;
  }
  return prev;
}

async function testOne(file) {
  const name = basename(file, '.pdf');
  const shortPath = file.replace(GHENT_ROOT, '');
  const errors = [];

  page.removeAllListeners('pageerror');
  page.removeAllListeners('console');
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      const t = msg.text();
      if (!/favicon|404|adsbygoogle|gtag|analytics/.test(t)) errors.push('[console.error] ' + t);
    }
  });

  const b64 = readFileSync(file).toString('base64');

  try {
    await withTimeout(loadPdf(b64, name + '.pdf'), T.load, 'load');
  } catch (e) {
    if (crashedFlag && crashedFlag.crashed) return { name, file: shortPath, status: 'CRASH', detail: 'page crashed during load', errors };
    if (e.message.startsWith('__HANG__')) return { name, file: shortPath, status: 'LOAD_HANG', detail: e.message, errors };
    return { name, file: shortPath, status: 'LOAD_FAIL', detail: e.message.slice(0, 160), errors };
  }

  // Extra settle wait for decode-heavy PDFs
  await new Promise(r => setTimeout(r, 800));

  let shot = null;
  try {
    shot = await withTimeout(shotSettled(10000), 14000, 'render');
  } catch (_) {
    // Try a quick single screenshot
    try { shot = await shotPage0(); } catch (_) {}
  }

  if (SHOTS && shot) writeFileSync(join(OUTDIR, name + '.png'), PNG.sync.write(shot));

  const dark = shot ? darkFrac(shot) : 0;
  const blank = shot ? blankFrac(shot) : 1;

  const critErrors = errors.filter(e =>
    /cannot|failed|error|exception|undefined.*null|TypeError|ReferenceError/i.test(e) &&
    !/favicon|404/.test(e)
  );

  let status, detail;
  if (!shot) {
    status = 'BLANK';
    detail = `no screenshot, errors=${errors.length}`;
  } else if (dark > 0.85) {
    status = 'DARK';
    detail = `darkFrac=${dark.toFixed(2)} errors=${critErrors.length}`;
  } else if (blank > 0.97) {
    status = 'BLANK';
    detail = `blankFrac=${blank.toFixed(2)} errors=${critErrors.length}`;
  } else {
    status = 'OK';
    detail = `dark=${dark.toFixed(2)} blank=${blank.toFixed(2)} errors=${critErrors.length}`;
  }

  return { name, file: shortPath, status, detail, errors: critErrors, dark: +dark.toFixed(3), blank: +blank.toFixed(3) };
}

async function main() {
  await freshPage();
  const RESTART_EVERY = 10;
  const results = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const name = basename(file);

    if (i > 0 && i % RESTART_EVERY === 0) {
      console.log(`  [restarting browser at file ${i + 1}]`);
      try { await freshPage(); } catch (e) { console.error('  browser restart failed:', e.message); }
    }

    process.stdout.write(`[${(i + 1).toString().padStart(2)}/${files.length}] ${name.padEnd(55)} `);

    let result;
    try {
      result = await testOne(file);
    } catch (e) {
      result = { name: basename(file, '.pdf'), file: file.replace(GHENT_ROOT, ''), status: 'CRASH', detail: e.message, errors: [] };
      try { await freshPage(); } catch (_) {}
    }

    const sym = result.status === 'OK' ? '✓' : result.status === 'DARK' ? '■' : result.status === 'BLANK' ? '□' : '✗';
    console.log(`${sym} ${result.status.padEnd(12)} ${result.detail || ''}`);
    results.push(result);
  }

  if (browser) { try { await browser.close(); } catch (_) {} }

  // Summary
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;

  console.log('\n========== GHENT TEST RESULTS ==========');
  for (const [status, count] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    const pct = Math.round((count / results.length) * 100);
    console.log(`  ${status.padEnd(14)} ${String(count).padStart(3)}  (${pct}%)`);
  }
  console.log(`  ${'TOTAL'.padEnd(14)} ${results.length}`);

  const failures = results.filter(r => r.status !== 'OK');
  if (failures.length) {
    console.log('\nFAILURES:');
    for (const r of failures) {
      console.log(`  [${r.status}] ${r.name}`);
      if (r.detail) console.log(`         ${r.detail}`);
      for (const e of (r.errors || []).slice(0, 2)) console.log(`         ERR: ${e.slice(0, 120)}`);
    }
  } else {
    console.log('\nAll tests PASSED!');
  }

  writeFileSync(OUT, JSON.stringify({ summary: counts, total: results.length, results }, null, 2));
  console.log(`\nResults written to ${OUT}`);
  if (SHOTS) console.log(`Screenshots in ./${OUTDIR}/`);

  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
