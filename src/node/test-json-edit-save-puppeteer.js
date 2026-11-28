#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const puppeteer = require('puppeteer');

const PDF_PATH = process.argv[2] || path.resolve(__dirname, '..', 'multicolum.pdf');
const APP_URL = process.env.KEYPDF_TEST_URL || 'http://127.0.0.1:8000/';
const ROOT = path.resolve(__dirname, '..');
const RUN_STAMP = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const MARKER = ` CodexJsonSave_${RUN_STAMP}`;
const OUT_DIR = path.join(ROOT, 'tmp', `json-edit-save-${RUN_STAMP}`);

async function main() {
  if (!fs.existsSync(PDF_PATH)) {
    throw new Error(`Input PDF not found: ${PDF_PATH}`);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('[TEST] App URL:', APP_URL);
  console.log('[TEST] Input PDF:', PDF_PATH);
  console.log('[TEST] Output dir:', OUT_DIR);
  console.log('[TEST] Marker:', MARKER.trim());

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1200 });

  page.on('dialog', async (dialog) => {
    console.log('[BROWSER DIALOG]', dialog.message());
    try { await dialog.accept(); } catch (_) {}
  });
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error' || /Error saving PDF|EditMode|JsonPageEditor|SavePDF|TokenSplice/.test(text)) {
      console.log(`[BROWSER ${msg.type().toUpperCase()}] ${text}`);
    }
  });

  try {
    await page.goto(APP_URL, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#file', { timeout: 30000 });
    const input = await page.$('#file');
    await input.uploadFile(PDF_PATH);

    await page.waitForFunction(
      () => document.querySelectorAll('.pdf-page canvas, #outputContainer canvas').length > 0,
      { timeout: 60000 }
    );
    await page.waitForFunction(
      () => typeof window.__pdfSetEditModeActive === 'function' && !!window.__pdfJsonPageEditor,
      { timeout: 30000 }
    );

    const entered = await page.evaluate(async () => window.__pdfSetEditModeActive(true));
    if (entered !== true) {
      throw new Error(`Edit mode did not activate: ${entered}`);
    }
    await page.waitForFunction(
      () => window.__PDF_EDIT_MODE_ENABLED === true && document.querySelectorAll('.json-edit-textbox').length > 0,
      { timeout: 60000 }
    );

    const editState = await page.evaluate((marker) => {
      const box = Array.from(document.querySelectorAll('.json-edit-textbox'))
        .find((el) => String(el.textContent || '').trim().length >= 3);
      if (!box) throw new Error('No editable JSON textbox found');
      const span = box.querySelector('.json-edit-line span[data-source-index]') || box.querySelector('span[data-source-index]');
      if (!span) throw new Error('No editable span found inside JSON textbox');
      const before = String(span.textContent || '');
      span.textContent = before.includes(marker.trim()) ? before : before + marker;
      box.dataset.changed = '1';
      if (typeof box.__jsonCommit === 'function') box.__jsonCommit();
      else box.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        beforePreview: before.slice(0, 120),
        afterPreview: String(span.textContent || '').slice(0, 160),
        dirty: window.__pdfHasUnsavedStructuralChanges === true,
        boxCount: document.querySelectorAll('.json-edit-textbox').length
      };
    }, MARKER);
    console.log('[TEST] Edit state:', JSON.stringify(editState));
    if (!editState.dirty) {
      throw new Error('JSON edit did not mark the document dirty');
    }

    const originalBytes = fs.readFileSync(PDF_PATH);
    const savedArray = await page.evaluate(async () => {
      const editor = window.__pdfJsonPageEditor;
      if (!editor || typeof editor.generatePdf !== 'function') {
        throw new Error('JSON page editor generatePdf() is not available');
      }
      const updated = await editor.generatePdf();
      if (!(updated instanceof Uint8Array) || !updated.length) {
        throw new Error('generatePdf() returned empty bytes');
      }
      if (typeof editor.acceptSavedPdf === 'function') editor.acceptSavedPdf(updated);
      window.__pdfFileBytes = updated;
      window.__pdfHasUnsavedStructuralChanges = false;
      return Array.from(updated);
    });
    const savedBytes = Buffer.from(savedArray);
    const savedPdf = path.join(OUT_DIR, 'saved.pdf');
    fs.writeFileSync(savedPdf, savedBytes);
    console.log('[TEST] Saved PDF:', savedPdf);
    console.log('[TEST] Saved SHA256:', crypto.createHash('sha256').update(savedBytes).digest('hex'));

    if (savedBytes.slice(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error('Saved bytes do not start with a PDF header');
    }
    if (crypto.createHash('sha256').update(originalBytes).digest('hex') === crypto.createHash('sha256').update(savedBytes).digest('hex')) {
      throw new Error('Saved PDF bytes are identical to original input');
    }

    await page.reload({ waitUntil: 'networkidle2' });
    await page.waitForSelector('#file', { timeout: 30000 });
    const reloadInput = await page.$('#file');
    await reloadInput.uploadFile(savedPdf);
    await page.waitForFunction(
      () => document.querySelectorAll('.pdf-page canvas, #outputContainer canvas').length > 0,
      { timeout: 60000 }
    );
    await page.waitForFunction(() => typeof window.__pdfSetEditModeActive === 'function', { timeout: 30000 });
    await page.evaluate(async () => window.__pdfSetEditModeActive(true));
    await page.waitForFunction(
      (marker) => Array.from(document.querySelectorAll('.json-edit-textbox'))
        .some((box) => String(box.textContent || '').includes(marker.trim())),
      { timeout: 60000 },
      MARKER
    );

    console.log('[TEST] PASS: JSON edit -> save -> reopen validation succeeded.');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[TEST] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
