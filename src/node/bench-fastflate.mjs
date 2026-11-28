// A/B benchmark: KeyPDF with fast-flate (window.__KP_FASTFLATE unset) vs without
// (window.__KP_FASTFLATE = false, the pre-fast-flate decode paths).
// For each PDF: __pdfLoadBytes, then __pdfRenderPageImage(i, 1) for every page.
// Times load+render, sums the 'flate total' profile bucket, and hashes each
// rendered page's pixels so the two variants can be checked for identical output.
//
// Usage: node src/node/bench-fastflate.mjs <pdf dir> [count=100] [rounds=1] [out=bench-fastflate.json]
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [pdfDir, countArg, roundsArg, outArg] = process.argv.slice(2);
if (!pdfDir) { console.error('usage: bench-fastflate.mjs <pdf dir> [count] [rounds] [out.json]'); process.exit(2); }
const count = Number(countArg) || 100;
const rounds = Number(roundsArg) || 1;
const outFile = path.resolve(outArg || 'bench-fastflate.json');
const files = fs.readdirSync(pdfDir).filter(f => /\.pdf$/i.test(f)).sort().slice(0, count);
const RELOAD_EVERY = 10;

const ct = f => ({ '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.wasm': 'application/wasm', '.json': 'application/json', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.pdf': 'application/pdf' })[path.extname(f).toLowerCase()] || 'application/octet-stream';
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  let file;
  if (u.pathname.startsWith('/__bench_pdf/')) file = path.join(pdfDir, path.basename(decodeURIComponent(u.pathname)));
  else {
    const rel = decodeURIComponent(u.pathname === '/' ? '/final.html' : u.pathname).replace(/^[/\\]+/, '');
    file = path.resolve(repoRoot, rel);
    if (!file.startsWith(repoRoot + path.sep)) file = null;
  }
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('NF'); return; }
  res.writeHead(200, { 'Content-Type': ct(file), 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

async function openApp(browser, fast) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 1000, deviceScaleFactor: 1 });
  await page.evaluateOnNewDocument(fast => { if (!fast) window.__KP_FASTFLATE = false; }, fast);
  await page.goto(`${base}/final.html`, { waitUntil: 'load', timeout: 180000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function' && typeof window.__pdfRenderPageImage === 'function' && globalThis.__pdfWasm, { timeout: 180000 });
  await page.evaluate(async () => { try { await globalThis.__pdfWasm.ready(); } catch (_) {} });
  await new Promise(r => setTimeout(r, 1500));
  const active = await page.evaluate(() => !!(window.fflate && window.fflate.__fastflate));
  // Time every synchronous inflate call on the main thread (fflate / fast-flate
  // one-shot functions and the WASM decoder), whichever code path makes it.
  await page.evaluate(() => {
    const T = (window.__kpInflateT = { ms: 0, n: 0, depth: 0 });
    const wrap = (o, k) => {
      const f = o && o[k];
      if (typeof f !== 'function') return;
      o[k] = function () {
        if (T.depth++) { try { return f.apply(this, arguments); } finally { T.depth--; } }
        const t = performance.now();
        try { return f.apply(this, arguments); } finally { T.depth--; T.ms += performance.now() - t; T.n++; }
      };
    };
    for (const k of ['unzlibSync', 'inflateSync', 'decompressSync', 'gunzipSync']) wrap(window.fflate, k);
    wrap(globalThis.__pdfWasm, 'decodeFlate');
  });
  if (active !== fast) throw new Error(`fast-flate active=${active}, expected ${fast}`);
  return page;
}

async function runOne(page, file) {
  return page.evaluate(async (url) => {
    const bytes = new Uint8Array(await (await fetch(url, { cache: 'no-store' })).arrayBuffer());
    const fnv = (d) => { let h = 0x811c9dc5; for (let i = 0; i < d.length; i += 7) { h ^= d[i]; h = Math.imul(h, 0x01000193); } return h >>> 0; };
    const r = { pages: 0, loadMs: 0, renderMs: 0, flateMs: 0, inflateMs: 0, inflateCalls: 0, hashes: [], error: null };
    const T = window.__kpInflateT, i0 = T.ms, n0 = T.n;
    try {
      let t = performance.now();
      await window.__pdfLoadBytes(bytes, 'bench.pdf');
      r.loadMs = performance.now() - t;
      r.pages = window.__pdfGetPageCount ? window.__pdfGetPageCount() : document.querySelectorAll('.pdf-page').length;
      for (let i = 1; i <= r.pages; i++) {
        t = performance.now();
        const c = await window.__pdfRenderPageImage(i, 1);
        r.renderMs += performance.now() - t;
        r.flateMs += (window.__kpPageProf && window.__kpPageProf['flate total']) || 0;
        let h = 0;
        try { if (c && c.width) h = fnv(c.getContext('2d').getImageData(0, 0, c.width, c.height).data); } catch (_) {}
        r.hashes.push(h);
      }
    } catch (e) { r.error = String(e && e.message || e).slice(0, 200); }
    r.inflateMs = T.ms - i0; r.inflateCalls = T.n - n0;
    return r;
  }, `${base}/__bench_pdf/${encodeURIComponent(file)}`);
}

const results = { files, runs: [] };
const browser = await puppeteer.launch({ headless: 'new', protocolTimeout: 1800000, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'] });
try {
  for (let round = 0; round < rounds; round++) {
    // alternate variant order per round to spread out any drift
    // BENCH_SAME=1: run the baseline twice (measures run-to-run render noise)
    const pair = process.env.BENCH_SAME ? [false, false] : [false, true];
    for (const fast of round % 2 ? [...pair].reverse() : pair) {
      const run = { fast, round, perFile: [] };
      let page = null;
      const t0 = Date.now();
      for (let i = 0; i < files.length; i++) {
        if (!page || i % RELOAD_EVERY === 0) { if (page) await page.close(); page = await openApp(browser, fast); }
        let r;
        try {
          r = await Promise.race([runOne(page, files[i]), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 180s')), 180000))]);
        } catch (e) {
          r = { pages: 0, loadMs: 0, renderMs: 0, flateMs: 0, inflateMs: 0, inflateCalls: 0, hashes: [], error: String(e.message) };
          try { await page.close(); } catch (_) {}
          page = null;
        }
        run.perFile.push({ file: files[i], ...r });
        process.stdout.write(`\r${fast ? 'fast-flate' : 'baseline  '} round ${round + 1}: ${i + 1}/${files.length}`);
      }
      if (page) await page.close();
      run.wallS = (Date.now() - t0) / 1000;
      results.runs.push(run);
      console.log(`  (${run.wallS.toFixed(0)} s)`);
      fs.writeFileSync(outFile, JSON.stringify(results));
    }
  }
} finally {
  await browser.close();
  server.close();
}

// ---- summary ----
const sum = (run, k) => run.perFile.reduce((a, r) => a + (r[k] || 0), 0);
const med = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
for (const fast of [false, true]) {
  const rs = results.runs.filter(r => r.fast === fast);
  if (!rs.length) continue;
  const tot = rs.map(r => sum(r, 'loadMs') + sum(r, 'renderMs'));
  console.log(`${fast ? 'fast-flate' : 'baseline  '}  load+render ${(med(tot) / 1000).toFixed(2)} s  (load ${(med(rs.map(r => sum(r, 'loadMs'))) / 1000).toFixed(2)} s, render ${(med(rs.map(r => sum(r, 'renderMs'))) / 1000).toFixed(2)} s, inflate calls ${(med(rs.map(r => sum(r, 'inflateMs'))) / 1000).toFixed(2)} s in ${sum(rs[0], 'inflateCalls')} calls)  pages ${sum(rs[0], 'pages')}  errors ${rs[0].perFile.filter(r => r.error).length}`);
}
const a = results.runs[0], b = results.runs[1];
if (a && b) {
  let same = 0, diff = [];
  a.perFile.forEach((r, i) => {
    const q = b.perFile[i];
    if (r.pages === q.pages && r.hashes.join() === q.hashes.join() && String(r.error) === String(q.error)) same++;
    else diff.push(r.file);
  });
  console.log(`identical rendered output: ${same}/${a.perFile.length} files${diff.length ? '  differ: ' + diff.join(', ') : ''}`);
}
console.log('wrote', outFile);
