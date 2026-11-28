#!/usr/bin/env node
'use strict';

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

async function renderPdf(browser, url, file, prefix, pageCount) {
  const page = await newHarnessPage(browser, url);
  await uploadPdf(page, file);
  await page.addStyleTag({ content: '.kp-redact-pending,.pdf-search-hl-layer,.custom-selection-overlay{display:none!important}' });
  const images = [];
  for (let i = 0; i < pageCount; i++) {
    await page.evaluate((index) => {
      const node = document.querySelector(`.pdf-page[data-page-index="${index}"]`);
      if (node) node.scrollIntoView({ block: 'center' });
    }, i);
    await page.waitForFunction((index) => {
      const node = document.querySelector(`.pdf-page[data-page-index="${index}"]`);
      const canvas = node && node.querySelector('canvas');
      return !!(node && canvas && canvas.width > 10 && canvas.height > 10 && node.dataset.renderState === 'rendered');
    }, { timeout: 60000 }, i);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const handle = await page.$(`.pdf-page[data-page-index="${i}"]`);
    const fileName = `${prefix}-page-${i + 1}.png`;
    const imagePath = path.join(outDir, fileName);
    await handle.screenshot({ path: imagePath, type: 'png', omitBackground: false });
    images.push({ file: fileName, path: imagePath });
  }
  await page.close();
  return images;
}

function extractText(file) {
  try {
    return execFileSync('pdftotext', [file, '-'], { encoding: 'utf8' });
  } catch (_) {
    return null;
  }
}

function htmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function reportHtml(report) {
  const rows = report.pages.map((page) => `
    <section>
      <h2>Page ${page.page}</h2>
      <p><strong>${page.diffPixels.toLocaleString()}</strong> changed pixels (${page.diffPercent.toFixed(4)}%)</p>
      <div class="grid">
        <figure><img src="${page.fake}"><figcaption>Fake: text retained under box</figcaption></figure>
        <figure><img src="${page.advanced}"><figcaption>Advanced: glyphs removed</figcaption></figure>
        <figure><img src="${page.diff}"><figcaption>Pixel difference</figcaption></figure>
      </div>
    </section>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>KeyPDF Redaction Diff</title><style>
    body{font:14px system-ui,sans-serif;margin:24px;background:#15191f;color:#e8edf4}h1,h2{margin:0 0 8px}p{color:#aeb9c8}
    .summary{padding:14px;border:1px solid #394454;background:#20262f;margin:16px 0}.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
    figure{margin:0}img{display:block;width:100%;background:white;border:1px solid #394454}figcaption{padding:7px 0;color:#aeb9c8}section{margin-top:28px}
  </style></head><body><h1>KeyPDF Redaction Visual Diff</h1>
    <div class="summary"><div>PDF: ${htmlEscape(report.pdf)}</div><div>Query: <strong>${htmlEscape(report.query)}</strong></div>
    <div>Matches: ${report.advanced.matches}; boxes: ${report.advanced.rectangles}</div>
    <div>Overall difference: <strong>${report.overallDiffPercent.toFixed(4)}%</strong> (${report.totalDiffPixels.toLocaleString()} pixels)</div>
    <div>Worst page difference: <strong>${report.worstPageDiffPercent.toFixed(4)}%</strong></div>
    <div>Threshold: ${report.maxDiffPercent}% — <strong>${report.pass ? 'PASS' : 'FAIL'}</strong></div>
    <div>Recoverability: fake=${report.security.fakeContainsQuery ? 'text retained' : 'query absent'}, advanced=${report.security.advancedContainsQuery ? 'text retained' : 'query absent'}</div></div>
    ${rows}</body></html>`;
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
    console.log(`Out:   ${outDir}`);
    console.log('\nBuilding fake redaction baseline...');
    const fake = await fakeRedact(browser, url);
    console.log(`  ${fake.matches} matches, ${fake.rectangles} rectangles, ${fake.bytes} bytes`);
    console.log('Building advanced redaction...');
    const advanced = await advancedRedact(browser, url);
    console.log(`  ${advanced.matches} matches, ${advanced.rectangles} rectangles, ${advanced.bytes} bytes`);
    if (fake.pages !== advanced.pages) throw new Error(`Page count differs: fake=${fake.pages}, advanced=${advanced.pages}`);

    console.log('Rendering saved PDFs...');
    const fakeImages = await renderPdf(browser, url, fake.file, 'fake', fake.pages);
    const advancedImages = await renderPdf(browser, url, advanced.file, 'advanced', advanced.pages);
    const pageReports = [];
    let totalPixels = 0;
    let totalDiffPixels = 0;
    for (let i = 0; i < fake.pages; i++) {
      const a = PNG.sync.read(fs.readFileSync(fakeImages[i].path));
      const b = PNG.sync.read(fs.readFileSync(advancedImages[i].path));
      if (a.width !== b.width || a.height !== b.height) {
        throw new Error(`Page ${i + 1} image sizes differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
      }
      const diff = new PNG({ width: a.width, height: a.height });
      const diffPixels = pixelmatch(a.data, b.data, diff.data, a.width, a.height, {
        threshold: 0.1,
        includeAA: false,
        alpha: 0.35,
        diffColor: [255, 35, 35],
        aaColor: [255, 190, 0]
      });
      const pixels = a.width * a.height;
      const diffPercent = diffPixels / pixels * 100;
      const diffFile = `diff-page-${i + 1}.png`;
      fs.writeFileSync(path.join(outDir, diffFile), PNG.sync.write(diff));
      pageReports.push({
        page: i + 1,
        width: a.width,
        height: a.height,
        pixels,
        diffPixels,
        diffPercent,
        fake: fakeImages[i].file,
        advanced: advancedImages[i].file,
        diff: diffFile
      });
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
      pdf: pdfPath,
      query,
      maxDiffPercent,
      pass: overallDiffPercent <= maxDiffPercent && worstPageDiffPercent <= maxDiffPercent,
      overallDiffPercent,
      worstPageDiffPercent,
      totalPixels,
      totalDiffPixels,
      fake: { matches: fake.matches, rectangles: fake.rectangles, bytes: fake.bytes, pdf: path.basename(fake.file) },
      advanced: { matches: advanced.matches, rectangles: advanced.rectangles, bytes: advanced.bytes, pdf: path.basename(advanced.file) },
      security,
      pages: pageReports
    };
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(outDir, 'report.html'), reportHtml(report));

    console.log('\n================ REDACT DEBUG ================');
    console.log(`Overall pixel difference: ${totalDiffPixels} / ${totalPixels} (${overallDiffPercent.toFixed(4)}%)`);
    console.log(`Worst page difference:   ${worstPageDiffPercent.toFixed(4)}%`);
    console.log(`Fake text recoverable:     ${security.fakeContainsQuery}`);
    console.log(`Advanced text recoverable: ${security.advancedContainsQuery}`);
    console.log(`Visual verdict:            ${report.pass ? 'PASS' : 'FAIL'} (max ${maxDiffPercent}%)`);
    console.log(`Report: ${path.join(outDir, 'report.html')}`);
    console.log(`JSON:   ${path.join(outDir, 'report.json')}`);
    process.exitCode = report.pass && security.advancedContainsQuery !== true ? 0 : 1;
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('redact-debug failed:', err && err.stack ? err.stack : err);
  process.exit(2);
});
