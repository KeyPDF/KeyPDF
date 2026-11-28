#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawnSync } = require('child_process');
const puppeteer = require('puppeteer');
const { VisualCompareEngine } = require('./visual-compare');

const ROOT = path.resolve(__dirname, '..');
const INDEX = path.join(ROOT, 'index.html');
const INPUT = process.argv[2] || '/home/tim/Downloads/basic pdfs for edit/google docs/Brochure.pdf';
const OUT = process.argv[3] || '/tmp/keypdf-arbutus-brochure';

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function contentType(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.js') return 'application/javascript; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.wasm') return 'application/wasm';
  if (ext === '.ttf') return 'font/ttf';
  if (ext === '.otf') return 'font/otf';
  if (ext === '.woff2') return 'font/woff2';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

function startStaticServer(root) {
  const server = http.createServer((req, res) => {
    const rawPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep) && file !== root) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': contentType(file),
        'Cache-Control': 'no-store'
      });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function renderWithGs(pdfFile, outPng) {
  const result = spawnSync('gs', [
    '-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m', '-r144',
    '-dFirstPage=1', '-dLastPage=1',
    `-sOutputFile=${outPng}`,
    pdfFile
  ], { encoding: 'utf8' });
  if (result.status !== 0 || !fs.existsSync(outPng)) {
    throw new Error(`ghostscript render failed:\n${result.stderr || result.stdout || ''}`);
  }
}

async function capturePageCanvas(page, outPng) {
  const canvas = await page.$('#outputContainer canvas');
  if (!canvas) throw new Error('No page canvas found');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Page canvas has no bounding box');
  await page.screenshot({
    path: outPng,
    clip: { x: box.x, y: box.y, width: box.width, height: box.height }
  });
}

async function main() {
  if (!fs.existsSync(INPUT)) throw new Error(`Input PDF not found: ${INPUT}`);
  fs.mkdirSync(OUT, { recursive: true });

  const originalBytes = fs.readFileSync(INPUT);
  const server = await startStaticServer(ROOT);
  const port = server.address().port;
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--allow-file-access-from-files']
  });

  const editPng = path.join(OUT, 'edit-preview-arbutus.png');
  const editCanvasPng = path.join(OUT, 'edit-canvas-arbutus.png');
  const savedPdf = path.join(OUT, 'brochure-first-textbox-arbutus.pdf');
  const savedPng = path.join(OUT, 'saved-render-arbutus.png');
  const savedAppPng = path.join(OUT, 'saved-app-render-arbutus.png');
  const diffPng = path.join(OUT, 'diff-edit-vs-saved.png');
  const diffAppPng = path.join(OUT, 'diff-edit-vs-saved-app.png');
  const heatmapPng = path.join(OUT, 'heatmap-edit-vs-saved.png');
  const heatmapAppPng = path.join(OUT, 'heatmap-edit-vs-saved-app.png');
  const reportPath = path.join(OUT, 'report.json');

  let editResult;
  let savedBytesForApp;
  try {
    const p = await browser.newPage();
    await p.setViewport({ width: 1600, height: 1800, deviceScaleFactor: 1 });
    p.on('dialog', (d) => d.accept().catch(() => {}));
    p.on('console', (msg) => {
      const txt = msg.text();
      if (txt.startsWith('[PdfSaver]') || txt.startsWith('[textbox-flow]') || msg.type() === 'error') {
        console.log('[browser]', txt);
      }
    });

    console.log('[arbutus] Opening editor');
    await p.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
    console.log('[arbutus] Loading PDF bytes');
    await p.evaluate(async (bytesArray, name) => {
      await window.__pdfLoadBytes(new Uint8Array(bytesArray), name);
    }, Array.from(originalBytes), path.basename(INPUT));
    await p.waitForFunction(() => !!document.querySelector('#outputContainer canvas'), { timeout: 60000 });
    await p.evaluate(() => document.fonts && document.fonts.ready);
    await sleep(1500);

    console.log('[arbutus] Entering edit mode');
    await p.evaluate(async () => window.__pdfSetEditModeActive && window.__pdfSetEditModeActive(true));
    await p.waitForFunction(() => window.__PDF_EDIT_MODE_ENABLED === true, { timeout: 20000 });
    await p.waitForFunction(
      () => window.__PDF_EDIT_MODE_ENABLED === true && document.querySelectorAll('.json-edit-textbox').length > 0,
      { timeout: 60000 }
    );
    await sleep(1000);

    console.log('[arbutus] Applying Arbutus to first textbox');
    editResult = await p.evaluate(async () => {
      const box = Array.from(document.querySelectorAll('.json-edit-textbox'))
        .filter((el) => String(el.textContent || '').trim().length)
        .sort((a, b) => {
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          if (Math.abs(ar.top - br.top) > 1) return ar.top - br.top;
          return ar.left - br.left;
        })[0];
      if (!box) return { success: false, reason: 'no JSON textbox' };
      box.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: box.getBoundingClientRect().left + 2, clientY: box.getBoundingClientRect().top + 2 }));
      box.click();
      const spans = Array.from(box.querySelectorAll('span[data-source-index]'));
      if (!spans.length) return { success: false, reason: 'first JSON textbox has no spans' };
      const editor = window.__pdfJsonPageEditor;
      const state = editor && editor.state;
      if (!state || !state.model) return { success: false, reason: 'JSON editor state missing' };
      box.dataset.editing = '1';
      box.contentEditable = 'true';
      box.classList.add('json-edit-textbox-active');
      state.activeBox = box;
      state.selectedSpans = spans.slice();
      state.selectedRanges = [];
      const range = document.createRange();
      range.setStartBefore(spans[0]);
      range.setEndAfter(spans[spans.length - 1]);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const font = document.getElementById('txt-font-family');
      if (!font) return { success: false, reason: 'font selector missing' };
      if (!Array.from(font.options).some((opt) => opt.value === 'Arbutus' || opt.textContent === 'Arbutus')) {
        font.add(new Option('Arbutus', 'Arbutus'));
      }
      font.value = 'Arbutus';
      font.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      if (typeof box.__jsonCommit === 'function') box.__jsonCommit();
      const elements = state && state.model && state.model.page && state.model.page.elements || [];
      const lineReports = spans.map((span) => {
        const el = elements[Number(span.dataset.sourceIndex)];
        return {
          index: Number(span.dataset.sourceIndex),
          text: String(span.textContent || ''),
          modelText: el && el.text,
          font: el && el.font,
          displayFontName: el && el.displayFontName,
          fontAssetId: el && el.fontAssetId,
          fontSwapped: !!(el && el.__fontSwapped),
          cssFontFamily: span.style.fontFamily
        };
      });
      const allArbutus = lineReports.every((line) => line.displayFontName === 'Arbutus' && line.fontSwapped);
      if (window.getSelection) window.getSelection().removeAllRanges();
      state.selectedSpans = [];
      state.selectedRanges = [];
      box.classList.remove('json-edit-textbox-active');
      box.blur();
      document.querySelectorAll('.json-sel-highlight').forEach((el) => el.remove());
      return {
        success: true,
        groupLineCount: box.querySelectorAll('.json-edit-line').length,
        text: String(box.textContent || ''),
        spanCount: lineReports.length,
        allArbutus,
        firstSpans: lineReports.slice(0, 8),
        lastSpans: lineReports.slice(-8),
        dirty: window.__pdfHasUnsavedStructuralChanges === true
      };
    });
    console.log('[arbutus] Edit result:', JSON.stringify(editResult, null, 2));
    if (!editResult.success) throw new Error(editResult.reason || 'edit failed');
    if (!editResult.allArbutus) {
      throw new Error('Not every run in the selected JSON textbox was changed to Arbutus');
    }

    await p.evaluate(() => document.fonts && document.fonts.ready);
    await sleep(1000);
    console.log('[arbutus] Capturing edit preview');
    await capturePageCanvas(p, editPng);
    await p.evaluate(() => {
      document.querySelectorAll('[data-committed-hitbox], .custom-rebuilt-textbox-layer')
        .forEach((el) => { el.style.opacity = '0'; });
    });
    await sleep(500);
    await capturePageCanvas(p, editCanvasPng);

    console.log('[arbutus] Saving PDF');
    const saveResult = await p.evaluate(async () => {
      const editor = window.__pdfJsonPageEditor;
      if (!editor || typeof editor.generatePdf !== 'function') throw new Error('JSON generatePdf missing');
      const result = await editor.generatePdf();
      if (typeof editor.acceptSavedPdf === 'function') editor.acceptSavedPdf(result);
      window.__pdfFileBytes = result;
      window.__pdfHasUnsavedStructuralChanges = false;
      return Array.from(result || []);
    });
    if (!Array.isArray(saveResult) || !saveResult.length) throw new Error('save returned no bytes');
    const savedBytes = Buffer.from(saveResult);
    savedBytesForApp = savedBytes;
    fs.writeFileSync(savedPdf, savedBytes);
    console.log('[arbutus] Saved PDF:', savedPdf);
    console.log('[arbutus] Saved SHA256:', crypto.createHash('sha256').update(savedBytes).digest('hex'));

    console.log('[arbutus] Reloading saved PDF in app renderer');
    await p.evaluate(async (bytesArray, name) => {
      if (window.__pdfJsonPageEditor && typeof window.__pdfJsonPageEditor.reset === 'function') {
        window.__pdfJsonPageEditor.reset();
      }
      await window.__pdfLoadBytes(new Uint8Array(bytesArray), name);
    }, Array.from(savedBytes), path.basename(savedPdf));
    await p.waitForFunction(() => !!document.querySelector('#outputContainer canvas'), { timeout: 60000 });
    await p.evaluate(() => document.fonts && document.fonts.ready);
    await sleep(1500);
    await capturePageCanvas(p, savedAppPng);
  } finally {
    await browser.close();
    server.close();
  }

  renderWithGs(savedPdf, savedPng);

  const engine = new VisualCompareEngine({ pixelThreshold: 0.1, ssimThreshold: 0.97 });
  const result = await engine.compareImages(fs.readFileSync(editPng), fs.readFileSync(savedPng));
  const appResult = await engine.compareImages(fs.readFileSync(editPng), fs.readFileSync(savedAppPng));
  fs.writeFileSync(diffPng, result.diffImage);
  fs.writeFileSync(heatmapPng, result.heatmap);
  fs.writeFileSync(diffAppPng, appResult.diffImage);
  fs.writeFileSync(heatmapAppPng, appResult.heatmap);
  const report = {
    input: INPUT,
    selectedTextbox: editResult,
    artifacts: { editPng, editCanvasPng, savedPdf, savedPng, savedAppPng, diffPng, diffAppPng, heatmapPng, heatmapAppPng },
    comparison: {
      pass: result.match,
      metrics: result.metrics,
      classification: result.classification,
      regionCount: result.regions.length
    },
    appComparison: {
      pass: appResult.match,
      metrics: appResult.metrics,
      classification: appResult.classification,
      regionCount: appResult.regions.length
    }
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('[arbutus] Edit screenshot:', editPng);
  console.log('[arbutus] Saved render:', savedPng);
  console.log('[arbutus] Saved app render:', savedAppPng);
  console.log('[arbutus] Diff:', diffPng);
  console.log('[arbutus] App diff:', diffAppPng);
  console.log('[arbutus] Report:', reportPath);
  console.log('[arbutus] Comparison:', JSON.stringify(report.comparison, null, 2));
  console.log('[arbutus] App comparison:', JSON.stringify(report.appComparison, null, 2));
}

main().catch((err) => {
  console.error('[arbutus] ERROR:', err.stack || err);
  process.exit(1);
});
