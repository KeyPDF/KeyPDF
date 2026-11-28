#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const PDF_PATH = process.argv[2] || '/home/tim/Downloads/one tetbox wth many alligments.pdf';
const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'index.html');
const RUN_STAMP = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const OUT_DIR = path.join(ROOT, 'tmp', `puppeteer-exit-edit-${RUN_STAMP}`);
const MARKER = ` [codex-${RUN_STAMP.slice(-6)}]`;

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

  console.log('[RUN] Input PDF:', PDF_PATH);
  console.log('[RUN] Output dir:', OUT_DIR);
  console.log('[RUN] Marker:', MARKER.trim());

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--allow-file-access-from-files']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1400, deviceScaleFactor: 1 });

  page.on('console', (msg) => {
    const type = msg.type();
    const text = msg.text();
    if (type === 'error' || text.includes('[EditorV2]') || text.includes('[EditableTextbox]')) {
      console.log(`[BROWSER ${type.toUpperCase()}] ${text}`);
    }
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

    // Wait for any zoom/fit animations to complete
    await sleep(500);

    // Click the hidden button programmatically since it's off-screen
    await page.evaluate(() => {
      document.getElementById('editModeBtn').click();
    });
    await page.waitForFunction(
      () => !!(window.editorV2 && window.editorV2.editMode),
      { timeout: 20000 }
    );

    const editResult = await page.evaluate(async (marker) => {
      const editor = window.editorV2;
      if (!editor || !editor.detector) {
        throw new Error('EditorV2 not ready');
      }
      const model = typeof editor.getEditorTextboxModel === 'function'
        ? editor.getEditorTextboxModel()
        : null;
      const textboxes = editor.detector.getTextboxes(model) || [];
      if (!textboxes.length) {
        throw new Error('No textboxes detected');
      }

      const withMetrics = textboxes.map((tb, index) => {
        const text = String(tb && tb.properties && tb.properties.text || '');
        const bounds = tb && tb.bounds ? tb.bounds : {};
        return {
          index,
          tb,
          text,
          textLen: text.trim().length,
          width: Number(bounds.width) || 0,
          height: Number(bounds.height) || 0,
          area: (Number(bounds.width) || 0) * (Number(bounds.height) || 0)
        };
      });

      withMetrics.sort((a, b) => {
        if (b.textLen !== a.textLen) return b.textLen - a.textLen;
        return b.area - a.area;
      });

      const chosen = withMetrics.find((item) => item.textLen > 0) || withMetrics[0];
      const target = chosen.tb;
      await editor.openTextbox(target);

      if (!editor.activeTextbox || !editor.activeTextbox.input) {
        throw new Error('Failed to activate textbox input');
      }

      const input = editor.activeTextbox.input;
      const before = String(input.value || '');
      const after = before.includes(marker) ? before : `${before}${marker}`;

      input.focus();
      input.value = after;
      input.dispatchEvent(new Event('input', { bubbles: true }));

      return {
        textboxCount: textboxes.length,
        chosenIndex: chosen.index,
        beforePreview: before.slice(0, 180),
        afterPreview: after.slice(0, 180),
        bounds: target && target.bounds ? { ...target.bounds } : null
      };
    }, MARKER);

    console.log('[RUN] Edit target:', JSON.stringify(editResult));

    await sleep(300);

    const outputBox = await page.$('#outputContainer');
    if (!outputBox) {
      throw new Error('Missing #outputContainer');
    }

    const editingShot = path.join(OUT_DIR, 'editing-state.png');
    await outputBox.screenshot({ path: editingShot });

    await page.evaluate(() => {
      const editor = window.editorV2;
      if (!editor || !editor.activeTextbox || !editor.activeTextbox.textbox || !editor.activeTextbox.textbox.bounds) {
        return;
      }
      const b = editor.activeTextbox.textbox.bounds;
      const clickX = Math.max(8, (Number(b.left) || 0) - 20);
      const clickY = Math.max(8, (Number(b.top) || 0) - 20);
      const event = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: clickX,
        clientY: clickY
      });
      document.body.dispatchEvent(event);
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
    });

    await page.waitForFunction(
      () => !!(window.editorV2 && !window.editorV2.activeTextbox),
      { timeout: 15000 }
    );
    await sleep(1000);

    const stateAfterExit = await page.evaluate(() => {
      const editor = window.editorV2;
      const container = document.getElementById('outputContainer');
      const overlays = container
        ? Array.from(container.querySelectorAll('canvas.custom-text-render-layer, canvas.committed-text-overlay'))
        : [];
      const allCanvases = container ? Array.from(container.querySelectorAll('canvas')) : [];
      const mainCanvas = container ? container.querySelector('canvas.pdf-main-canvas') : null;
      return {
        hasActiveTextbox: !!(editor && editor.activeTextbox),
        committedOverlayCount: overlays.length,
        canvasCount: allCanvases.length,
        mainCanvasSize: mainCanvas ? { width: mainCanvas.width, height: mainCanvas.height } : null,
        overlayPixelStats: overlays.slice(0, 3).map((node) => {
          try {
            const ctx = node.getContext('2d');
            if (!ctx) return { nonEmptyAlpha: -1, width: node.width, height: node.height };
            const data = ctx.getImageData(0, 0, node.width, node.height).data;
            let nonEmptyAlpha = 0;
            for (let i = 3; i < data.length; i += 4) {
              if (data[i] > 0) nonEmptyAlpha += 1;
            }
            return { nonEmptyAlpha, width: node.width, height: node.height };
          } catch (err) {
            return { error: String(err && err.message || err) };
          }
        }),
        overlaySummaries: overlays.slice(0, 3).map((node) => ({
          className: node.className,
          runset: node.dataset ? node.dataset.editorRunset || '' : '',
          overlayKey: node.dataset ? node.dataset.editorOverlayKey || '' : '',
          cssWidth: node.style.width || '',
          cssHeight: node.style.height || '',
          display: node.style.display || '',
          visibility: node.style.visibility || ''
        }))
      };
    });

    const exitedShot = path.join(OUT_DIR, 'after-exit-render.png');
    await outputBox.screenshot({ path: exitedShot });

    const committedOverlayHandle = await page.$('#outputContainer canvas.committed-text-overlay');
    const overlayShot = path.join(OUT_DIR, 'committed-overlay.png');
    if (committedOverlayHandle) {
      await committedOverlayHandle.screenshot({ path: overlayShot });
    }

    console.log('[RUN] After exit:', JSON.stringify(stateAfterExit, null, 2));
    console.log('[RUN] Editing screenshot:', editingShot);
    console.log('[RUN] After-exit screenshot:', exitedShot);
    if (committedOverlayHandle) {
      console.log('[RUN] Committed-overlay screenshot:', overlayShot);
    }

    if (stateAfterExit.hasActiveTextbox) {
      throw new Error('Textbox was still active after exit');
    }
    if (!stateAfterExit.committedOverlayCount) {
      throw new Error('No committed overlay remained after exiting edit mode');
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[RUN] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
