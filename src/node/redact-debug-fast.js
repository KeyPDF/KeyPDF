#!/usr/bin/env node
'use strict';

// FAST variant of redact-debug.js. Identical CLI + report.json schema, but the
// visual diff renders the saved PDFs with poppler `pdftoppm` in Node instead of
// re-loading each PDF in headless Chrome and screenshotting every page. The
// browser is used ONLY to drive apply() (produce the fake + advanced bytes) —
// the flaky, memory-heavy per-page browser render is gone, so runs are
// deterministic and parallelize cleanly. Does NOT touch anything in dist/.
//
// Rendering both baselines through the SAME engine (poppler) keeps the diff a
// fair fake-vs-advanced comparison; the absolute engine differs from the browser
// but the relative pixel delta is what the verdict uses.
//
// Usage: node src/node/redact-debug-fast.js <pdf> --query "text" --out <dir>
//        [--max-diff 0.1] [--dpi 100] [--headed]

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const puppeteer = require('puppeteer');
const { PNG } = require('pngjs');

const DEFAULT_PDF = '/home/tim/Downloads/basic pdfs for edit/google docs/Brochure.pdf';
const DEFAULT_QUERY = 'Lorem ipsum';
const DEFAULT_OUT = '/tmp/keypdf-redact-debug';

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const pdfPath = path.resolve(option('--pdf', process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : DEFAULT_PDF));
const query = option('--query', DEFAULT_QUERY);
const outDir = path.resolve(option('--out', DEFAULT_OUT));
const headed = process.argv.includes('--headed');
const maxDiffPercent = Number(option('--max-diff', '0.1'));
const dpi = Math.max(24, Number(option('--dpi', '100')) || 100);
const repoRoot = path.resolve(__dirname, '../..');

if (!fs.existsSync(pdfPath)) {
  console.error(`PDF not found: ${pdfPath}`);
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

function contentType(file) {
  return ({
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
    '.json': 'application/json',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.zip': 'application/zip'
  })[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

async function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(url.pathname === '/' ? '/debug.html' : url.pathname).replace(/^[/\\]+/, '');
    const file = path.resolve(repoRoot, rel);
    if (!file.startsWith(repoRoot + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType(file), 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/debug.html` };
}

async function newHarnessPage(browser, url) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 1 });
  page.on('pageerror', (err) => console.error('[pageerror]', err.message));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() =>
    typeof window.__pdfLoadBytes === 'function' &&
    window.__pdfDebugFakeRedact &&
    window.__pdfRedactionEditMode &&
    window.__pdfSearchHighlight,
  { timeout: 60000 });
  return page;
}

async function uploadPdf(page, file) {
  const input = await page.$('#file');
  if (!input) throw new Error('debug.html has no #file input');
  await input.uploadFile(file);
  await page.waitForFunction(() => {
    const count = typeof window.__pdfGetPageCount === 'function' ? window.__pdfGetPageCount() : 0;
    return count > 0 && document.querySelectorAll('.pdf-page').length === count;
  }, { timeout: 120000 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  return page.evaluate(() => window.__pdfGetPageCount());
}

async function fakeRedact(browser, url) {
  const page = await newHarnessPage(browser, url);
  const pages = await uploadPdf(page, pdfPath);
  const result = await page.evaluate(async (needle) => {
    const saved = await window.__pdfDebugFakeRedact.saveMatches(needle, { apply: false, throughEditor: true });
    const bytes = saved.bytes;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return { b64: btoa(binary), matches: saved.matches, rectangles: saved.rectangles };
  }, query);
  await page.close();
  const bytes = Buffer.from(result.b64, 'base64');
  const file = path.join(outDir, 'fake-redacted.pdf');
  fs.writeFileSync(file, bytes);
  return { ...result, pages, bytes: bytes.length, file };
}

async function advancedRedact(browser, url) {
  const page = await newHarnessPage(browser, url);
  const pages = await uploadPdf(page, pdfPath);
  const result = await page.evaluate(async (needle) => {
    const matches = await window.__pdfRedactionEditMode.search(needle);
    const rectangles = await window.__pdfRedactionEditMode.redactSearchMatches();
    const applied = await window.__pdfRedactionEditMode.apply();
    if (!applied) throw new Error('Advanced redaction apply failed.');
    const bytes = window.__pdfFileBytes;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return { b64: btoa(binary), matches, rectangles };
  }, query);
  await page.close();
  const bytes = Buffer.from(result.b64, 'base64');
  const file = path.join(outDir, 'advanced-redacted.pdf');
  fs.writeFileSync(file, bytes);
  return { ...result, pages, bytes: bytes.length, file };
}

// Rasterize a saved PDF with poppler. Returns page image paths sorted by page
// number. pdftoppm zero-pads the page suffix to the page count's digit width.
function renderPdfPoppler(file, prefix) {
  const base = path.join(outDir, prefix);
  execFileSync('pdftoppm', ['-png', '-r', String(dpi), file, base], { stdio: ['ignore', 'ignore', 'pipe'] });
  const re = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-(\\d+)\\.png$');
  const files = fs.readdirSync(outDir)
    .map((name) => { const m = re.exec(name); return m ? { name, n: Number(m[1]) } : null; })
    .filter(Boolean)
    .sort((a, b) => a.n - b.n);
  return files.map((f) => ({ file: f.name, path: path.join(outDir, f.name) }));
}

function extractText(file) {
  try {
    return execFileSync('pdftotext', [file, '-'], { encoding: 'utf8' });
  } catch (_) {
    return null;
  }
}

async function main() {
  const pixelmatch = (await import('pixelmatch')).default;
  const { server, url } = await startServer();
  const browser = await puppeteer.launch({
    headless: headed ? false : 'new',
    protocolTimeout: 240000,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  try {
    console.log(`PDF:   ${pdfPath}`);
    console.log(`Query: ${query}`);
    console.log(`Out:   ${outDir}  (render: pdftoppm @ ${dpi}dpi)`);
    console.log('\nBuilding fake redaction baseline...');
    const fake = await fakeRedact(browser, url);
    console.log(`  ${fake.matches} matches, ${fake.rectangles} rectangles, ${fake.bytes} bytes`);
    console.log('Building advanced redaction...');
    const advanced = await advancedRedact(browser, url);
    console.log(`  ${advanced.matches} matches, ${advanced.rectangles} rectangles, ${advanced.bytes} bytes`);
    if (fake.pages !== advanced.pages) throw new Error(`Page count differs: fake=${fake.pages}, advanced=${advanced.pages}`);
    // The browser is done — free it before the (CPU-only) raster + diff.
    await browser.close();

    console.log('Rendering saved PDFs (pdftoppm)...');
    const fakeImages = renderPdfPoppler(fake.file, 'fake');
    const advancedImages = renderPdfPoppler(advanced.file, 'advanced');
    const pageCount = Math.min(fake.pages, fakeImages.length, advancedImages.length);

    const pageReports = [];
    let totalPixels = 0;
    let totalDiffPixels = 0;
    for (let i = 0; i < pageCount; i++) {
      const a = PNG.sync.read(fs.readFileSync(fakeImages[i].path));
      const b = PNG.sync.read(fs.readFileSync(advancedImages[i].path));
      // Same document + same DPI ⟹ identical dimensions; guard anyway.
      const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
      let ad = a, bd = b;
      if (a.width !== b.width || a.height !== b.height) {
        ad = cropPng(a, w, h); bd = cropPng(b, w, h);
      }
      const diff = new PNG({ width: w, height: h });
      const diffPixels = pixelmatch(ad.data, bd.data, diff.data, w, h, {
        threshold: 0.1, includeAA: false, alpha: 0.35, diffColor: [255, 35, 35], aaColor: [255, 190, 0]
      });
      const pixels = w * h;
      const diffPercent = diffPixels / pixels * 100;
      const diffFile = `diff-page-${i + 1}.png`;
      fs.writeFileSync(path.join(outDir, diffFile), PNG.sync.write(diff));
      pageReports.push({ page: i + 1, width: w, height: h, pixels, diffPixels, diffPercent, fake: fakeImages[i].file, advanced: advancedImages[i].file, diff: diffFile });
      totalPixels += pixels;
      totalDiffPixels += diffPixels;
      console.log(`  page ${i + 1}: ${diffPixels} pixels (${diffPercent.toFixed(4)}%)`);
    }

    const fakeText = extractText(fake.file);
    const advancedText = extractText(advanced.file);
    const normalizedNeedle = query.toLocaleLowerCase();
    const security = {
      fakeContainsQuery: fakeText == null ? null : fakeText.toLocaleLowerCase().includes(normalizedNeedle),
      advancedContainsQuery: advancedText == null ? null : advancedText.toLocaleLowerCase().includes(normalizedNeedle)
    };
    const overallDiffPercent = totalDiffPixels / Math.max(1, totalPixels) * 100;
    const worstPageDiffPercent = Math.max(0, ...pageReports.map((page) => page.diffPercent));
    const report = {
      generatedAt: new Date().toISOString(),
      pdf: pdfPath, query, maxDiffPercent,
      pass: overallDiffPercent <= maxDiffPercent && worstPageDiffPercent <= maxDiffPercent,
      overallDiffPercent, worstPageDiffPercent, totalPixels, totalDiffPixels,
      renderer: `pdftoppm@${dpi}dpi`,
      fake: { matches: fake.matches, rectangles: fake.rectangles, bytes: fake.bytes, pdf: path.basename(fake.file) },
      advanced: { matches: advanced.matches, rectangles: advanced.rectangles, bytes: advanced.bytes, pdf: path.basename(advanced.file) },
      security, pages: pageReports
    };
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));

    // /tmp is often tmpfs (RAM-backed); the page PNGs + rendered PDFs are the bulk
    // and pile up fast over a 1000-file batch. Delete them by default once the
    // (tiny) report.json is written; pass --keep to retain for visual inspection.
    if (!process.argv.includes('--keep')) {
      for (const f of fs.readdirSync(outDir)) {
        if (/\.png$/i.test(f) || /-redacted\.pdf$/i.test(f)) {
          try { fs.unlinkSync(path.join(outDir, f)); } catch (_) { /* ignore */ }
        }
      }
    }

    console.log('\n================ REDACT DEBUG (fast) ================');
    console.log(`Overall pixel difference: ${totalDiffPixels} / ${totalPixels} (${overallDiffPercent.toFixed(4)}%)`);
    console.log(`Advanced text recoverable: ${security.advancedContainsQuery}`);
    console.log(`Visual verdict:            ${report.pass ? 'PASS' : 'FAIL'} (max ${maxDiffPercent}%)`);
    process.exitCode = report.pass && security.advancedContainsQuery !== true ? 0 : 1;
  } finally {
    try { await browser.close(); } catch (_) { /* already closed */ }
    server.close();
  }
}

function cropPng(src, w, h) {
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    src.data.copy(out.data, y * w * 4, y * src.width * 4, y * src.width * 4 + w * 4);
  }
  return out;
}

main().catch((err) => {
  console.error('redact-debug-fast failed:', err && err.stack ? err.stack : err);
  process.exit(2);
});
