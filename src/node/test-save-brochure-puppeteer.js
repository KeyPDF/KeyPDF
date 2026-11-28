#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const puppeteer = require('puppeteer');

const PDF_PATH = process.argv[2] || '/home/tim/Downloads/brochure-liboffice2.pdf';
const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'index.html');
const RUN_STAMP = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const MARKER_BASE = `CodexSaveCheck_${RUN_STAMP}`;
const MARKER = ` ${MARKER_BASE}`;
const OUT_DIR = path.join(ROOT, 'tmp', `puppeteer-save-${RUN_STAMP}`);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listPdfFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.pdf'))
    .map((name) => {
      const fullPath = path.join(dir, name);
      const stat = fs.statSync(fullPath);
      return {
        name,
        path: fullPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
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
  console.log('[TEST] Marker:', MARKER_BASE);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--allow-file-access-from-files']
  });

  let page;
  const dialogMessages = [];
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1200 });

    page.on('dialog', async (dialog) => {
      const message = dialog.message();
      dialogMessages.push(message);
      console.log('[BROWSER DIALOG]', message);
      try {
        await dialog.accept();
      } catch (_) {}
    });

    page.on('console', (msg) => {
      const type = msg.type();
      const text = msg.text();
      if (type === 'error' || text.includes('[NativeSave]') || text.includes('Error saving PDF')) {
        console.log(`[BROWSER ${type.toUpperCase()}] ${text}`);
      }
    });

    const client = await page.target().createCDPSession();
    await client.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: OUT_DIR
    });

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

    await page.waitForFunction(() => {
      const btn = document.getElementById('editModeBtn');
      return !!(btn && !btn.disabled);
    }, { timeout: 15000 });

    await page.click('#editModeBtn');

    await page.waitForFunction(
      () => !!(window.editorV2 && window.editorV2.editMode),
      { timeout: 20000 }
    );

    const editResult = await page.evaluate(async (marker) => {
      const editor = window.editorV2;
      if (!editor || !editor.detector) {
        throw new Error('EditorV2 not ready');
      }

      const model = (typeof editor.getEditorTextboxModel === 'function')
        ? editor.getEditorTextboxModel()
        : ((typeof editor.getEditorTextModel === 'function') ? editor.getEditorTextModel() : null);

      const textboxes = editor.detector.getTextboxes(model) || [];
      if (!textboxes.length) {
        throw new Error('No textboxes detected for editing');
      }

      const target = textboxes.find((tb) => String(tb && tb.properties && tb.properties.text || '').trim().length >= 3)
        || textboxes[0];

      await editor.openTextbox(target);

      if (!editor.activeTextbox || !editor.activeTextbox.input) {
        throw new Error('Failed to open editable textbox');
      }

      const input = editor.activeTextbox.input;
      const before = String(input.value || '');
      const after = before.includes(marker) ? before : `${before}${marker}`;

      input.value = after;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      editor.commitTextbox();

      return {
        textboxCount: textboxes.length,
        beforePreview: before.slice(0, 120),
        afterPreview: after.slice(0, 120),
        activeRunSetSize: target && target.runIds && target.runIds.size ? target.runIds.size : 0,
        activeSourceRunSetSize: target && target.sourceRunIds && target.sourceRunIds.size ? target.sourceRunIds.size : 0
      };
    }, MARKER);

    console.log('[TEST] Edited textbox count:', editResult.textboxCount);
    console.log('[TEST] Before preview:', JSON.stringify(editResult.beforePreview));
    console.log('[TEST] After preview:', JSON.stringify(editResult.afterPreview));
    console.log('[TEST] Target run/source sizes:', editResult.activeRunSetSize, '/', editResult.activeSourceRunSetSize);

    const preSaveState = await page.evaluate(() => {
      const editor = window.editorV2 || window.textEditor || null;
      const container = editor && editor.container ? editor.container : null;
      const overrideMap = container && container.__editorV2TextOverrides instanceof Map
        ? container.__editorV2TextOverrides
        : null;
      const patchMap = container && container.__editorV2SelectionPatches instanceof Map
        ? container.__editorV2SelectionPatches
        : null;
      const getSampleEntries = (map) => {
        if (!(map instanceof Map)) return [];
        const out = [];
        let count = 0;
        for (const [k, v] of map.entries()) {
          out.push([String(k), v && typeof v === 'object' ? Object.keys(v).slice(0, 5) : typeof v]);
          count += 1;
          if (count >= 3) break;
        }
        return out;
      };
      return {
        hasEditor: !!editor,
        editMode: !!(editor && editor.editMode),
        hasPendingSaveChanges: !!(editor && typeof editor.hasPendingSaveChanges === 'function' && editor.hasPendingSaveChanges()),
        overridesSize: overrideMap ? overrideMap.size : 0,
        patchesSize: patchMap ? patchMap.size : 0,
        overrideSamples: getSampleEntries(overrideMap),
        patchSamples: getSampleEntries(patchMap),
        saveBtnDisabled: !!(document.getElementById('savePdfBtn') && document.getElementById('savePdfBtn').disabled)
      };
    });
    console.log('[TEST] Pre-save state:', JSON.stringify(preSaveState));

    await page.waitForFunction(() => {
      const btn = document.getElementById('savePdfBtn');
      return !!(btn && !btn.disabled);
    }, { timeout: 15000 });

    const saveTransition = await page.evaluate(async () => {
      const btn = document.getElementById('savePdfBtn');
      if (!btn) return { exists: false };
      const before = {
        text: String(btn.textContent || ''),
        disabled: !!btn.disabled
      };
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      let sawSaving = false;
      for (let i = 0; i < 120; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const txt = String(btn.textContent || '');
        if (txt.includes('Saving')) {
          sawSaving = true;
        }
        if (sawSaving && !btn.disabled && txt.includes('Save PDF')) {
          break;
        }
      }
      const after = {
        text: String(btn.textContent || ''),
        disabled: !!btn.disabled
      };
      return { exists: true, before, after, sawSaving };
    });
    console.log('[TEST] Save transition:', JSON.stringify(saveTransition));

    const postSaveState = await page.evaluate(() => {
      const editor = window.editorV2 || window.textEditor || null;
      const container = editor && editor.container ? editor.container : null;
      const overrideMap = container && container.__editorV2TextOverrides instanceof Map
        ? container.__editorV2TextOverrides
        : null;
      const patchMap = container && container.__editorV2SelectionPatches instanceof Map
        ? container.__editorV2SelectionPatches
        : null;
      const styleMap = container && container.__editorV2StyleOverrides instanceof Map
        ? container.__editorV2StyleOverrides
        : null;
      const pageSel = document.getElementById('pageSel');
      return {
        hasPendingSaveChanges: !!(editor && typeof editor.hasPendingSaveChanges === 'function' && editor.hasPendingSaveChanges()),
        overridesSize: overrideMap ? overrideMap.size : 0,
        patchesSize: patchMap ? patchMap.size : 0,
        styleOverridesSize: styleMap ? styleMap.size : 0,
        currentPageId: window.__currentPageId || null,
        pageOptions: pageSel
          ? Array.from(pageSel.options).map((opt) => ({ value: String(opt.value || ''), label: String(opt.textContent || '') }))
          : []
      };
    });
    console.log('[TEST] Post-save state:', JSON.stringify(postSaveState));

    if (!preSaveState.hasPendingSaveChanges) {
      throw new Error('Editor did not report pending changes before save');
    }
    if (postSaveState.hasPendingSaveChanges) {
      throw new Error('Editor still reports pending changes after save');
    }

    const dialogCountBeforeSecondSave = dialogMessages.length;
    const secondSaveTransition = await page.evaluate(async () => {
      const btn = document.getElementById('savePdfBtn');
      if (!btn) return { exists: false };
      const before = {
        text: String(btn.textContent || ''),
        disabled: !!btn.disabled
      };
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      let sawSaving = false;
      for (let i = 0; i < 40; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const txt = String(btn.textContent || '');
        if (txt.includes('Saving')) {
          sawSaving = true;
          break;
        }
      }
      const after = {
        text: String(btn.textContent || ''),
        disabled: !!btn.disabled
      };
      const editor = window.editorV2 || window.textEditor || null;
      return {
        exists: true,
        before,
        after,
        sawSaving,
        hasPendingSaveChanges: !!(editor && typeof editor.hasPendingSaveChanges === 'function' && editor.hasPendingSaveChanges())
      };
    });
    const secondSaveDialogs = dialogMessages.slice(dialogCountBeforeSecondSave);
    console.log('[TEST] Second save transition:', JSON.stringify(secondSaveTransition));
    console.log('[TEST] Second save dialogs:', JSON.stringify(secondSaveDialogs));

    if (secondSaveTransition.sawSaving) {
      throw new Error('Second save re-entered the saving flow even though the editor was already clean');
    }
    if (secondSaveTransition.hasPendingSaveChanges) {
      throw new Error('Editor became dirty again after a no-op save attempt');
    }
    if (!secondSaveDialogs.some((msg) => String(msg || '').includes('No changes to save'))) {
      throw new Error('Second save did not report the clean-state no-op path');
    }

    if (Array.isArray(postSaveState.pageOptions) && postSaveState.pageOptions.length > 1) {
      const currentPageId = String(postSaveState.currentPageId || postSaveState.pageOptions[0].value || '');
      const alternatePage = postSaveState.pageOptions.find((opt) => opt && opt.value && opt.value !== currentPageId);
      if (alternatePage) {
        await page.evaluate((pageValue) => {
          const sel = document.getElementById('pageSel');
          if (!sel) return;
          sel.value = pageValue;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }, alternatePage.value);
        await page.waitForFunction((pageValue) => window.__currentPageId === pageValue, { timeout: 30000 }, alternatePage.value);

        await page.evaluate((pageValue) => {
          const sel = document.getElementById('pageSel');
          if (!sel) return;
          sel.value = pageValue;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }, currentPageId);
        await page.waitForFunction((pageValue) => window.__currentPageId === pageValue, { timeout: 30000 }, currentPageId);

        const foundMarkerAfterPageSwitch = await page.waitForFunction(
          (markerBase) => {
            const host = document.getElementById('outputContainer');
            const model = host && host.__pdfTextSelectionModel;
            if (!model || !Array.isArray(model.runs)) return false;
            return model.runs.some((run) => typeof run.text === 'string' && run.text.includes(markerBase));
          },
          { timeout: 30000 },
          MARKER_BASE
        ).then(() => true).catch(() => false);

        console.log('[TEST] Marker visible after in-session page switch:', foundMarkerAfterPageSwitch);

        if (!foundMarkerAfterPageSwitch) {
          throw new Error('Saved edit disappeared after switching pages in the same session');
        }
      }
    }

    const savedArray = await page.evaluate(() => {
      if (!window.__pdfFileBytes) return [];
      return Array.from(window.__pdfFileBytes);
    });
    if (!Array.isArray(savedArray) || savedArray.length === 0) {
      throw new Error('Save click completed but window.__pdfFileBytes is empty');
    }

    const downloadedPdf = path.join(OUT_DIR, 'edited-from-puppeteer.pdf');
    const savedBytes = Buffer.from(savedArray);
    fs.writeFileSync(downloadedPdf, savedBytes);
    const hasPdfHeader = savedBytes.slice(0, 5).toString('latin1') === '%PDF-';
    const originalBytes = fs.readFileSync(PDF_PATH);
    const originalSha = crypto.createHash('sha256').update(originalBytes).digest('hex');
    const savedSha = crypto.createHash('sha256').update(savedBytes).digest('hex');
    const bytesChanged = originalSha !== savedSha;

    console.log('[TEST] Saved PDF:', downloadedPdf);
    console.log('[TEST] Saved size:', savedBytes.length, 'bytes');
    console.log('[TEST] Header OK:', hasPdfHeader);
    console.log('[TEST] Original SHA256:', originalSha);
    console.log('[TEST] Saved SHA256   :', savedSha);
    console.log('[TEST] Bytes changed  :', bytesChanged);
    if (dialogMessages.length) {
      console.log('[TEST] Dialogs seen:', JSON.stringify(dialogMessages));
    } else {
      console.log('[TEST] Dialogs seen: []');
    }

    if (!hasPdfHeader) {
      throw new Error('Saved file does not look like a valid PDF header');
    }
    if (!bytesChanged) {
      throw new Error('Saved PDF bytes are identical to original input (no persisted edit detected)');
    }

    const reloadInput = await page.$('#file');
    await reloadInput.uploadFile(downloadedPdf);

    await page.waitForFunction(
      () => !!document.querySelector('#outputContainer canvas'),
      { timeout: 60000 }
    );

    const foundMarkerAfterReload = await page.waitForFunction(
      (markerBase) => {
        const host = document.getElementById('outputContainer');
        const model = host && host.__pdfTextSelectionModel;
        if (!model || !Array.isArray(model.runs)) return false;
        return model.runs.some((run) => typeof run.text === 'string' && run.text.includes(markerBase));
      },
      { timeout: 30000 },
      MARKER_BASE
    ).then(() => true).catch(() => false);

    console.log('[TEST] Marker visible after reload:', foundMarkerAfterReload);

    if (!foundMarkerAfterReload) {
      throw new Error('Reloaded saved PDF does not expose marker text in selection model');
    }

    console.log('[TEST] PASS: edit -> save -> reopen validation succeeded.');
    console.log('[TEST] Saved output:', downloadedPdf);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[TEST] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
