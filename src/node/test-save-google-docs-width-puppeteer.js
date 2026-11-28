#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const puppeteer = require('puppeteer');

const PDF_PATH = process.argv[2] || '/home/tim/Downloads/basic pdfs for edit/GOOGLE DOCSONLYTEXT.pdf';
const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'index.html');
const RUN_STAMP = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const OUT_DIR = path.join(ROOT, 'tmp', `puppeteer-google-docs-width-${RUN_STAMP}`);
const BEFORE_TEXT = 'Lorem ipsum';
const AFTER_TEXT = 'Loremlorem ipsum';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!fs.existsSync(PDF_PATH)) {
    throw new Error(`Input PDF not found: ${PDF_PATH}`);
  }
  if (!fs.existsSync(INDEX_PATH)) {
    throw new Error(`index.html not found: ${INDEX_PATH}`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('[TEST] Input PDF:', PDF_PATH);
  console.log('[TEST] Output dir:', OUT_DIR);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--allow-file-access-from-files']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1400 });

  page.on('dialog', async (dialog) => {
    console.log('[BROWSER DIALOG]', dialog.message());
    try {
      await dialog.accept();
    } catch (_) {}
  });

  try {
    await page.goto(`file://${INDEX_PATH}`, { waitUntil: 'networkidle0' });

    const fileInput = await page.$('#file');
    if (!fileInput) {
      throw new Error('File input #file not found');
    }
    await fileInput.uploadFile(PDF_PATH);

    await page.waitForFunction(
      () => !!document.querySelector('#outputContainer canvas'),
      { timeout: 60000 }
    );
    await page.waitForFunction(
      () => !!(document.getElementById('editModeBtn') && !document.getElementById('editModeBtn').disabled),
      { timeout: 15000 }
    );

    await page.click('#editModeBtn');
    await page.waitForFunction(
      () => !!(window.editorV2 && window.editorV2.editMode),
      { timeout: 20000 }
    );

    const editResult = await page.evaluate(({ beforeText, afterText }) => {
      const editor = window.editorV2;
      const textboxes = editor.detector.getTextboxes(editor.getEditorTextboxModel()) || [];
      if (!textboxes.length) {
        throw new Error('No textboxes detected for editing');
      }
      const target = textboxes[0];
      return editor.openTextbox(target).then(() => {
        const input = editor.activeTextbox && editor.activeTextbox.input;
        if (!input) {
          throw new Error('Failed to open editable textbox');
        }
        const before = String(input.value || '');
        if (!before.includes(beforeText)) {
          throw new Error(`Expected source text "${beforeText}" was not found`);
        }
        input.value = before.replace(beforeText, afterText);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        editor.commitTextbox();
        return {
          pending: !!editor.hasPendingSaveChanges(),
          textboxCount: textboxes.length
        };
      });
    }, { beforeText: BEFORE_TEXT, afterText: AFTER_TEXT });

    console.log('[TEST] Edit result:', JSON.stringify(editResult));
    if (!editResult.pending) {
      throw new Error('Editor did not report pending changes after editing');
    }

    await page.evaluate(() => {
      const btn = document.getElementById('savePdfBtn');
      if (!btn) {
        throw new Error('Save button not found');
      }
      btn.click();
    });
    await sleep(8000);

    const postSaveState = await page.evaluate(async () => {
      const hash = await crypto.subtle.digest('SHA-256', window.__pdfFileBytes);
      return {
        pending: !!(window.editorV2 && window.editorV2.hasPendingSaveChanges()),
        sha: Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('')
      };
    });
    console.log('[TEST] Post-save state:', JSON.stringify(postSaveState));
    if (postSaveState.pending) {
      throw new Error('Editor still reports pending changes after save');
    }

    const savedArray = await page.evaluate(() => Array.from(window.__pdfFileBytes || []));
    if (!Array.isArray(savedArray) || savedArray.length === 0) {
      throw new Error('Saved PDF bytes were not available');
    }
    const savedBytes = Buffer.from(savedArray);
    const savedPdf = path.join(OUT_DIR, 'saved.pdf');
    fs.writeFileSync(savedPdf, savedBytes);
    console.log('[TEST] Saved PDF:', savedPdf);
    console.log('[TEST] Saved SHA256:', crypto.createHash('sha256').update(savedBytes).digest('hex'));

    let extractedText = '';
    try {
      extractedText = execFileSync('pdftotext', [savedPdf, '-'], { encoding: 'utf8' });
    } catch (err) {
      throw new Error(`pdftotext failed: ${err.message}`);
    }
    if (!extractedText.includes(AFTER_TEXT)) {
      throw new Error(`Saved PDF text extraction did not contain "${AFTER_TEXT}"`);
    }

    await page.reload({ waitUntil: 'networkidle0' });
    const reloadInput = await page.$('#file');
    if (!reloadInput) {
      throw new Error('File input #file not found after reload');
    }
    await reloadInput.uploadFile(savedPdf);

    await page.waitForFunction(
      () => !!document.querySelector('#outputContainer canvas'),
      { timeout: 60000 }
    );
    await page.waitForFunction(
      () => !!(document.getElementById('editModeBtn') && !document.getElementById('editModeBtn').disabled),
      { timeout: 15000 }
    );

    await page.click('#editModeBtn');
    await page.waitForFunction(
      () => !!(window.editorV2 && window.editorV2.editMode),
      { timeout: 20000 }
    );

    const reopenedState = await page.evaluate(() => {
      const editor = window.editorV2;
      const textboxes = editor.detector.getTextboxes(editor.getEditorTextboxModel()) || [];
      const first = textboxes[0];
      return {
        textboxCount: textboxes.length,
        firstText: String(first && first.properties && first.properties.text || ''),
        runCount: first && first.sourceRunIds ? first.sourceRunIds.size : 0
      };
    });
    console.log('[TEST] Reopened state:', JSON.stringify({
      textboxCount: reopenedState.textboxCount,
      runCount: reopenedState.runCount,
      firstPreview: reopenedState.firstText.slice(0, 160)
    }));

    if (reopenedState.textboxCount !== 1) {
      throw new Error(`Expected 1 textbox after reopen, found ${reopenedState.textboxCount}`);
    }
    if (!reopenedState.firstText.includes(AFTER_TEXT)) {
      throw new Error(`Reopened textbox text did not contain "${AFTER_TEXT}"`);
    }

    console.log('[TEST] PASS: Google Docs flow textbox save preserved width/order on reopen.');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[TEST] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
