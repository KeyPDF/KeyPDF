#!/usr/bin/env node
/**
 * debug-save.js — Compare editor canvas (before save) vs external render of saved PDF.
 *
 * Usage:
 *   node node/debug-save.js <input.pdf> [--page N] [--out /tmp/debug-save]
 *
 * Output files (all in --out dir):
 *   before.png          editor screenshot after commit, before save (CSS committed overlay)
 *   before-canvas.png   editor screenshot with committed overlays hidden (canvas rebuilt layer)
 *   saved.pdf           the bytes that window.__pdfFileBytes produced
 *   after.png           saved PDF rendered by gs at 144 DPI (ground truth)
 *   diff.png            side-by-side annotated comparison (before vs after)
 *   diff-canvas.png     side-by-side comparison (before-canvas vs after)
 *   heatmap.png         pixel difference intensity map
 *   zoom-N.png          zoomed crops of top diff regions
 *   report.json         SSIM, pixelDiff%, classification, region list
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const puppeteer = require('puppeteer');
const { VisualCompareEngine } = require('./visual-compare');

const args = process.argv.slice(2);
const pdfPath = args[0];
const pageArg = args.indexOf('--page');
const PAGE = pageArg !== -1 ? parseInt(args[pageArg + 1], 10) : 1;
const outArg = args.indexOf('--out');
const OUT = outArg !== -1 ? args[outArg + 1] : '/tmp/debug-save';

const ROOT = path.resolve(__dirname, '..');
const INDEX = path.join(ROOT, 'index.html');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function renderWithGs(pdfFile, outPng, page) {
  // Try ghostscript first
  const gsResult = spawnSync('gs', [
    '-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m', '-r144',
    `-dFirstPage=${page}`, `-dLastPage=${page}`,
    `-sOutputFile=${outPng}`, pdfFile
  ], { encoding: 'utf8' });

  if (gsResult.status === 0 && fs.existsSync(outPng)) {
    console.log('[debug-save] Rendered with gs');
    return;
  }
  console.log('[debug-save] gs failed, trying mutool...');
  // Fallback: mutool
  const mutResult = spawnSync('mutool', ['draw', '-o', outPng, '-r', '144', pdfFile, String(page)], { encoding: 'utf8' });
  if (mutResult.status !== 0) {
    throw new Error(`Both gs and mutool failed.\ngs stderr: ${gsResult.stderr}\nmutool stderr: ${mutResult.stderr}`);
  }
  console.log('[debug-save] Rendered with mutool');
}

async function captureCanvas(page, outPng) {
  const canvas = await page.$('#outputContainer canvas');
  if (!canvas) throw new Error('No canvas found in #outputContainer');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  await page.screenshot({ path: outPng, clip: { x: box.x, y: box.y, width: box.width, height: box.height } });
}

async function runDiff(engine, imgAPath, imgBPath, label, outDir) {
  if (!fs.existsSync(imgAPath) || !fs.existsSync(imgBPath)) {
    console.warn(`[debug-save] Skipping diff "${label}" — one file missing`);
    return null;
  }
  const a = fs.readFileSync(imgAPath);
  const b = fs.readFileSync(imgBPath);
  const result = await engine.compareImages(a, b);
  fs.writeFileSync(path.join(outDir, `diff-${label}.png`), result.diffImage);
  fs.writeFileSync(path.join(outDir, `heatmap-${label}.png`), result.heatmap);
  for (let i = 0; i < result.zoomCrops.length; i++) {
    fs.writeFileSync(path.join(outDir, `zoom-${label}-${i}.png`), result.zoomCrops[i].buffer);
  }
  const m = result.metrics;
  const status = result.match ? '✅ PASS' : '❌ FAIL';
  console.log(`\n[debug-save] [${label}] ${status}`);
  console.log(`  SSIM        : ${m.ssimScore.toFixed(4)}`);
  console.log(`  Pixel diff  : ${m.diffPercentage.toFixed(2)}%  (${m.pixelDiffCount} px)`);
  console.log(`  Type        : ${result.classification.primaryType}`);
  console.log(`  Diff regions: ${result.regions.length}`);
  return result;
}

async function main() {
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    console.error('Usage: node debug-save.js <input.pdf> [--page N] [--out DIR]');
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });
  console.log('[debug-save] Input :', pdfPath);
  console.log('[debug-save] Page  :', PAGE);
  console.log('[debug-save] Out   :', OUT);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox',
           '--disable-web-security', '--allow-file-access-from-files']
  });

  const beforePng = path.join(OUT, 'before.png');
  const beforeCanvasPng = path.join(OUT, 'before-canvas.png');
  const afterPng = path.join(OUT, 'after.png');
  const savedPdf = path.join(OUT, 'saved.pdf');

  try {
    const p = await browser.newPage();
    await p.setViewport({ width: 1600, height: 1400 });
    p.on('dialog', d => d.accept().catch(() => {}));
    p.on('console', msg => {
      const txt = msg.text();
      if (txt.startsWith('[') || msg.type() === 'error') console.log('[browser]', txt);
    });

    // --- Load PDF ---
    await p.goto(`file://${INDEX}`, { waitUntil: 'networkidle0' });
    const fileInput = await p.$('#file');
    if (!fileInput) throw new Error('No #file input found in index.html');
    await fileInput.uploadFile(pdfPath);

    await p.waitForFunction(() => !!document.querySelector('#outputContainer canvas'), { timeout: 60000 });
    console.log('[debug-save] PDF loaded, canvas visible');

    // Wait for fonts to settle
    await p.evaluate(() => document.fonts.ready);
    await sleep(2000);

    // Navigate to target page if needed
    if (PAGE > 1) {
      await p.evaluate(async (pg) => {
        if (window.goToPage) { await window.goToPage(pg); return; }
        if (window.__pdfViewport && window.__pdfViewport.goToPage) { await window.__pdfViewport.goToPage(pg); return; }
        // fallback: click page buttons
        const btn = document.querySelector(`[data-page="${pg}"]`);
        if (btn) btn.click();
      }, PAGE);
      await sleep(2000);
    }

    // --- Enter edit mode ---
    await p.evaluate(() => window.__pdfSetEditModeActive(true));
    await p.waitForFunction(() => window.__PDF_EDIT_MODE_ENABLED === true, { timeout: 20000 });
    await sleep(1500); // let textbox detection settle
    console.log('[debug-save] Edit mode active');

    // --- Click first text layer to open a textbox overlay ---
    const clickResult = await p.evaluate(() => {
      // Find first visible custom-textbox-layer span/div
      const layer = document.querySelector('.custom-textbox-layer');
      if (!layer) return { error: 'No .custom-textbox-layer found' };
      const rect = layer.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    console.log('[debug-save] Click target:', JSON.stringify(clickResult));
    if (clickResult.error) throw new Error(clickResult.error);

    await p.mouse.click(clickResult.x, clickResult.y);
    // Wait for the overlay to appear
    await p.waitForFunction(() => !!document.querySelector('.txt-edit-wrap'), { timeout: 10000 });
    await sleep(400);

    // Commit the overlay (no text change — just open/commit to exercise the path)
    await p.evaluate(() => {
      if (typeof window.__pdfCommitActiveTextbox === 'function') {
        window.__pdfCommitActiveTextbox();
      }
    });
    await sleep(800);

    // Verify committed state
    const committedCount = await p.evaluate(
      () => document.querySelectorAll('.txt-edit-wrap[data-committed-hitbox]').length
    );
    console.log('[debug-save] Committed overlays:', committedCount);

    await sleep(1000); // let committed overlay render

    // --- Screenshot: CSS committed overlay (what user sees) ---
    await p.evaluate(() => document.fonts.ready);
    await sleep(300);
    await captureCanvas(p, beforePng);
    console.log('[debug-save] Captured before.png (CSS overlay)');

    // --- Screenshot: Canvas rebuilt layer (hide committed overlays) ---
    await p.evaluate(() => {
      document.querySelectorAll('[data-committed-hitbox]').forEach(ov => { ov.style.opacity = '0'; });
    });
    await sleep(600);
    await captureCanvas(p, beforeCanvasPng);
    // Restore overlays
    await p.evaluate(() => {
      document.querySelectorAll('[data-committed-hitbox]').forEach(ov => { ov.style.opacity = '1'; });
    });
    console.log('[debug-save] Captured before-canvas.png (canvas rebuilt layer)');

    // --- Save PDF ---
    const hasPending = await p.evaluate(() => !!(window.PdfSaver && window.PdfSaver.hasPendingEdits && window.PdfSaver.hasPendingEdits()));
    console.log('[debug-save] Has pending changes:', hasPending);

    await p.evaluate(() => {
      const btn = document.getElementById('savePdfBtn');
      if (!btn) throw new Error('savePdfBtn not found');
      btn.click();
    });
    console.log('[debug-save] Clicked save, waiting...');
    await sleep(10000);

    const postSave = await p.evaluate(() => ({
      pending: !!(window.editorV2 && window.editorV2.hasPendingSaveChanges()),
      byteLen: (window.__pdfFileBytes || []).length
    }));
    console.log('[debug-save] Post-save:', JSON.stringify(postSave));

    // --- Extract saved bytes ---
    const savedArr = await p.evaluate(() => Array.from(window.__pdfFileBytes || []));
    if (!savedArr.length) throw new Error('window.__pdfFileBytes is empty after save');
    fs.writeFileSync(savedPdf, Buffer.from(savedArr));
    console.log('[debug-save] Saved PDF written:', savedPdf, `(${savedArr.length} bytes)`);

  } finally {
    await browser.close();
  }

  // --- External render of saved PDF (ground truth) ---
  renderWithGs(savedPdf, afterPng, PAGE);
  console.log('[debug-save] after.png ready');

  // --- Pixel diffs ---
  const engine = new VisualCompareEngine({ pixelThreshold: 0.1, ssimThreshold: 0.97 });

  const resultOverlay  = await runDiff(engine, beforePng,       afterPng, 'overlay-vs-saved',  OUT);
  const resultCanvas   = await runDiff(engine, beforeCanvasPng, afterPng, 'canvas-vs-saved',   OUT);
  const resultCssVsCnv = await runDiff(engine, beforePng,       beforeCanvasPng, 'overlay-vs-canvas', OUT);

  // --- Write report ---
  const report = {
    input: pdfPath,
    page: PAGE,
    comparisons: {
      'overlay-vs-saved': resultOverlay  ? { pass: resultOverlay.match,  metrics: resultOverlay.metrics,  classification: resultOverlay.classification } : null,
      'canvas-vs-saved':  resultCanvas   ? { pass: resultCanvas.match,   metrics: resultCanvas.metrics,   classification: resultCanvas.classification }  : null,
      'overlay-vs-canvas':resultCssVsCnv ? { pass: resultCssVsCnv.match, metrics: resultCssVsCnv.metrics, classification: resultCssVsCnv.classification } : null,
    }
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));

  console.log('\n[debug-save] ─── Summary ───────────────────────────────');
  console.log('  overlay-vs-saved  : did the CSS committed overlay match what gs renders from saved.pdf?');
  console.log('  canvas-vs-saved   : did the canvas rebuilt layer match what gs renders from saved.pdf?  ← SAVE FIDELITY');
  console.log('  overlay-vs-canvas : does CSS overlay match canvas rebuilt layer?  ← OVERLAY FIDELITY (the visual-consistency fix)');
  console.log(`\n  Artifacts in: ${OUT}/`);
  console.log('[debug-save] Done.');
}

main().catch(err => {
  console.error('[debug-save] ERROR:', err.stack || err);
  process.exit(1);
});
