      function clickPdfFileInput() {
        const fileInput = document.getElementById('file');
        if (fileInput) fileInput.click();
      }

      function callWindowFunction(name, ...args) {
        if (typeof window[name] === 'function') {
          window[name](...args);
        }
      }

      window.__PDF_EDIT_MODE_ENABLED = false;
      window.__PDF_REDACT_MODE_ENABLED = false;
      window.__PDF_REDACT_AREA_ENABLED = false;

      function ensureEditModeStatusOverlay() {
        let overlay = document.getElementById('pdfEditModeStatusOverlay');
        if (overlay) return overlay;
        overlay = document.createElement('div');
        overlay.id = 'pdfEditModeStatusOverlay';
        overlay.setAttribute('role', 'status');
        overlay.setAttribute('aria-live', 'polite');
        overlay.innerHTML = `
          <div class="pdf-edit-status-panel">
            <div class="pdf-edit-status-spinner" aria-hidden="true"></div>
            <div>
              <div class="pdf-edit-status-title">Initializing editing engine</div>
              <div class="pdf-edit-status-detail">Preparing editable text layers one page at a time.</div>
            </div>
          </div>
        `;
        document.body.appendChild(overlay);
        return overlay;
      }

      function setEditModeStatus(message, detail) {
        const overlay = ensureEditModeStatusOverlay();
        const title = overlay.querySelector('.pdf-edit-status-title');
        const sub = overlay.querySelector('.pdf-edit-status-detail');
        if (title) title.textContent = message || 'Initializing editing engine';
        if (sub) sub.textContent = detail || 'Preparing editable text layers one page at a time.';
        overlay.classList.add('active');
      }

      function hideEditModeStatus() {
        const overlay = document.getElementById('pdfEditModeStatusOverlay');
        if (!overlay) return;
        overlay.classList.remove('active');
      }

      window.setEditModeStatus = setEditModeStatus;
      window.hideEditModeStatus = hideEditModeStatus;

      function waitForPaint() {
        return new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        });
      }

      function getCurrentEditPageKey() {
        if (window.__currentPageData && typeof window.__currentPageData.pageKey === 'string') {
          return window.__currentPageData.pageKey;
        }
        if (typeof window.__currentPageKey === 'string' && /\d+\s+\d+/.test(window.__currentPageKey)) {
          return window.__currentPageKey;
        }
        if (typeof window.__currentPageId === 'string' && /\d+\s+\d+/.test(window.__currentPageId)) {
          return window.__currentPageId;
        }
        const idx = Number(window.__currentPageIndex);
        if (Number.isFinite(idx) && idx >= 0) {
          const pageDiv = document.querySelector(`.pdf-page[data-page-index="${idx | 0}"]`);
          if (pageDiv && pageDiv.dataset && pageDiv.dataset.pageKey) return pageDiv.dataset.pageKey;
        }
        const pageInput = document.getElementById('pageSel');
        const pageIndex = pageInput ? ((parseInt(pageInput.value || '1', 10) || 1) - 1) : -1;
        if (pageIndex >= 0) {
          const pageDiv = document.querySelector(`.pdf-page[data-page-index="${pageIndex}"]`);
          if (pageDiv && pageDiv.dataset && pageDiv.dataset.pageKey) return pageDiv.dataset.pageKey;
        }
        return '';
      }

      function syncPdfEditModeButtons() {
        const active = window.__PDF_EDIT_MODE_ENABLED === true;
        document.querySelectorAll('[data-pdf-action="edit-mode"], [data-pdf-edit-mode-tool]').forEach((button) => {
          button.classList.toggle('active', active);
          button.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        const redactActive = window.__PDF_REDACT_MODE_ENABLED === true;
        document.querySelectorAll('[data-pdf-action="redact-mode"]').forEach((button) => {
          button.classList.toggle('active', redactActive);
          button.setAttribute('aria-pressed', redactActive ? 'true' : 'false');
        });
        const redactAreaActive = window.__PDF_REDACT_AREA_ENABLED === true;
        document.querySelectorAll('[data-pdf-action="redact-area"]').forEach((button) => {
          button.classList.toggle('active', redactAreaActive);
          button.setAttribute('aria-pressed', redactAreaActive ? 'true' : 'false');
        });
        const textboxHighlightsActive = window.__PDF_TEXTBOX_HIGHLIGHTS_ENABLED === true;
        document.querySelectorAll('[data-pdf-action="textbox-highlights"]').forEach((button) => {
          button.classList.toggle('active', textboxHighlightsActive);
          button.setAttribute('aria-pressed', textboxHighlightsActive ? 'true' : 'false');
        });
        const tableCellHighlightsActive = window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED === true;
        document.querySelectorAll('[data-pdf-action="table-cell-highlights"], [data-pdf-action="table-recognize"]').forEach((button) => {
          button.classList.toggle('active', tableCellHighlightsActive);
          button.setAttribute('aria-pressed', tableCellHighlightsActive ? 'true' : 'false');
        });
        const $savePdfBtn = document.getElementById('savePdfBtn');
        if ($savePdfBtn) {
          const hasStructuralChanges = window.__pdfHasUnsavedStructuralChanges === true;
          $savePdfBtn.style.display = active || redactActive || hasStructuralChanges ? 'inline-flex' : 'none';
        }
        const $rebuildPageBtn = document.getElementById('rebuildPageBtn');
        if ($rebuildPageBtn) {
          $rebuildPageBtn.style.display = active ? 'inline-flex' : 'none';
        }
      }

      function clearDetectedTableCellHighlights(root) {
        const scope = root || document;
        scope.querySelectorAll('.pdf-table-cell-highlight-overlay').forEach((node) => node.remove());
      }

      function currentPdfPageDiv() {
        const editor = window.__pdfJsonPageEditor && window.__pdfJsonPageEditor.state;
        if (editor && editor.pageDiv) return editor.pageDiv;
        const idx = Number(window.__currentPageIndex);
        if (Number.isFinite(idx) && idx >= 0) {
          const byIndex = document.querySelector(`.pdf-page[data-page-index="${idx | 0}"]`);
          if (byIndex) return byIndex;
        }
        return document.querySelector('.pdf-page');
      }

      function largestCanvasInPage(pageDiv) {
        const canvases = Array.from(pageDiv ? pageDiv.querySelectorAll('canvas') : []);
        return canvases
          .filter((canvas) => canvas && canvas.width > 4 && canvas.height > 4)
          .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
      }

      function collectMaskRects(pageDiv, canvas) {
        const rects = [];
        if (!pageDiv || !canvas) return rects;
        const sx = canvas.width / Math.max(1, Number(pageDiv.clientWidth) || Number(canvas.style.width && parseFloat(canvas.style.width)) || canvas.width);
        const sy = canvas.height / Math.max(1, Number(pageDiv.clientHeight) || Number(canvas.style.height && parseFloat(canvas.style.height)) || canvas.height);
        const pushRect = (left, top, width, height, pad) => {
          left = Number(left); top = Number(top); width = Number(width); height = Number(height);
          if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return;
          pad = Number.isFinite(Number(pad)) ? Number(pad) : 2;
          rects.push({
            left: (left - pad) * sx,
            top: (top - pad) * sy,
            width: (width + pad * 2) * sx,
            height: (height + pad * 2) * sy
          });
        };
        const lines = Array.isArray(pageDiv.__pdfTextLines) ? pageDiv.__pdfTextLines : [];
        lines.forEach((line) => {
          pushRect(line.left, line.top, line.width, line.height, 2);
          const runs = Array.isArray(line.runs) ? line.runs : [];
          runs.forEach((run) => {
            const r = run && (run.rect || run.bounds || run.box);
            if (r) pushRect(r.left ?? r.x, r.top ?? r.y, r.width, r.height, 1);
          });
        });
        pageDiv.querySelectorAll('.text-layer span, .custom-text-render-layer span, .json-edit-textbox, .custom-textbox-layer').forEach((node) => {
          const host = pageDiv.getBoundingClientRect();
          const r = node.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            pushRect(r.left - host.left, r.top - host.top, r.width, r.height, 2);
          }
        });
        const model = window.__pdfJsonPageModel || (window.__pdfJsonPageEditor && window.__pdfJsonPageEditor.state && window.__pdfJsonPageEditor.state.model);
        const elements = model && model.page && Array.isArray(model.page.elements) ? model.page.elements : [];
        elements.forEach((el) => {
          if (!el || el.__jsonOmitted) return;
          if (el.type === 'text') {
            const fs = Number(el.fontSize) || 12;
            const w = Number(el.advanceWidth || el.sourceAdvanceWidth || 0);
            if (w > 0) pushRect(el.x, (Number(model.page.height) || 0) - Number(el.y || 0) - fs, w, fs * 1.25, 2);
          } else if (el.type === 'image') {
            pushRect(el.x, (Number(model.page.height) || 0) - Number(el.y || 0) - Number(el.height || 0), el.width, el.height, 2);
          }
        });
        return rects;
      }

      function pageLogicalSize(pageDiv, canvas) {
        const pageData = pageDiv && pageDiv.__pdfPageData;
        const cssWidth = canvas && (Number(canvas.clientWidth) || parseFloat(canvas.style && canvas.style.width) || 0);
        const cssHeight = canvas && (Number(canvas.clientHeight) || parseFloat(canvas.style && canvas.style.height) || 0);
        return {
          width: cssWidth || Number(pageData && pageData.width) || Number(pageDiv && pageDiv.clientWidth) || Number(canvas && canvas.width) || 1,
          height: cssHeight || Number(pageData && pageData.height) || Number(pageDiv && pageDiv.clientHeight) || Number(canvas && canvas.height) || 1
        };
      }

      function pageTokens(pageDiv) {
        const pageData = pageDiv && pageDiv.__pdfPageData;
        if (!pageData || typeof window.tokenize !== 'function') return [];
        const source = typeof pageData.content === 'string' ? pageData.content : '';
        if (Array.isArray(pageData.__cachedTokens) && pageData.__cachedTokensSource === source) {
          return pageData.__cachedTokens;
        }
        try {
          const tokens = window.tokenize(source, pageData.contentBytes);
          pageData.__cachedTokens = tokens;
          pageData.__cachedTokensSource = source;
          return Array.isArray(tokens) ? tokens : [];
        } catch (err) {
          console.warn('[TableRecognition] tokenization failed:', err);
          return [];
        }
      }

      function buildHybridTableRecognitionOptions(pageDiv, displayCanvas, analysisCanvas) {
        const size = pageLogicalSize(pageDiv, displayCanvas);
        const tokens = pageTokens(pageDiv);
        let ruleSegments = [];
        let imageBoxes = [];
        if (tokens.length && typeof window.extractPdfTableRuleSegments === 'function') {
          try {
            ruleSegments = window.extractPdfTableRuleSegments(tokens, size.width, size.height) || [];
          } catch (err) {
            console.warn('[TableRecognition] vector rule extraction failed:', err);
          }
        }
        if (tokens.length && typeof window.extractPdfTableImageBoxes === 'function') {
          try {
            imageBoxes = window.extractPdfTableImageBoxes(tokens, size.width, size.height) || [];
          } catch (err) {
            console.warn('[TableRecognition] image-box extraction failed:', err);
          }
        }
        let structuredTables = [];
        const lines = Array.isArray(pageDiv && pageDiv.__pdfTextLines) ? pageDiv.__pdfTextLines : [];
        if (lines.length && typeof window.detectPdfTables === 'function') {
          try {
            structuredTables = window.detectPdfTables(lines, size.width, size.height, {
              ruleSegments,
              imageBoxes
            }) || [];
          } catch (err) {
            console.warn('[TableRecognition] text/structure table detection failed:', err);
          }
        }
        return {
          excludeRects: analysisCanvas === displayCanvas ? collectMaskRects(pageDiv, analysisCanvas) : [],
          pageWidth: size.width,
          pageHeight: size.height,
          ruleSegments,
          structuredTables
        };
      }

      function stableLinesFromOcr(ocrLines, canvas, pageWidth, pageHeight) {
        if (!Array.isArray(ocrLines) || !canvas) return [];
        const sx = pageWidth / Math.max(1, canvas.width || pageWidth);
        const sy = pageHeight / Math.max(1, canvas.height || pageHeight);
        let runId = 1;
        return ocrLines.map((line, lineIndex) => {
          const chars = Array.isArray(line && line.chars) ? line.chars.slice().sort((a, b) => Number(a.x0) - Number(b.x0)) : [];
          const fontPx = Number(line && line.fontHeight) || Math.max(1, Number(line && line.y1) - Number(line && line.y0)) || 12;
          const gapLimit = Math.max(2, fontPx * 0.45);
          const groups = [];
          let current = null;
          chars.forEach((ch) => {
            const x0 = Number(ch.x0), y0 = Number(ch.y0), x1 = Number(ch.x1), y1 = Number(ch.y1);
            const text = String(ch.text || '');
            if (![x0, y0, x1, y1].every(Number.isFinite) || !text.trim()) return;
            if (!current || x0 - current.x1 > gapLimit) {
              current = { text: text, x0, y0, x1, y1 };
              groups.push(current);
            } else {
              current.text += text;
              current.x1 = Math.max(current.x1, x1);
              current.y0 = Math.min(current.y0, y0);
              current.y1 = Math.max(current.y1, y1);
            }
          });
          if (!groups.length && line && String(line.text || '').trim()) {
            groups.push({
              text: String(line.text || '').trim(),
              x0: Number(line.x0) || 0,
              y0: Number(line.y0) || 0,
              x1: Number(line.x1) || 0,
              y1: Number(line.y1) || 0
            });
          }
          const runs = groups.map((group) => {
            const left = group.x0 * sx;
            const top = group.y0 * sy;
            const right = group.x1 * sx;
            return {
              id: runId++,
              sourceRunId: runId++,
              text: group.text,
              x: left,
              left,
              top,
              width: Math.max(1, right - left),
              height: Math.max(1, (group.y1 - group.y0) * sy),
              fontSize: Math.max(4, fontPx * sy)
            };
          });
          if (!runs.length) return null;
          const left = Math.min.apply(null, runs.map((run) => run.left));
          const right = Math.max.apply(null, runs.map((run) => run.left + run.width));
          const top = Math.min.apply(null, runs.map((run) => run.top));
          const bottom = Math.max.apply(null, runs.map((run) => run.top + run.height));
          return {
            id: `ocr-table-line-${lineIndex}`,
            text: runs.map((run) => run.text).join(' '),
            left,
            top,
            width: Math.max(1, right - left),
            height: Math.max(1, bottom - top),
            runs,
            runIds: runs.map((run) => run.id),
            sourceRunIds: runs.map((run) => run.sourceRunId),
            rotationDeg: 0
          };
        }).filter(Boolean);
      }

      function medianNumber(values, fallback) {
        const xs = (values || []).filter(Number.isFinite).sort((a, b) => a - b);
        if (!xs.length) return fallback || 0;
        const mid = Math.floor(xs.length / 2);
        return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) * 0.5;
      }

      function clusterNumericPositions(values, tolerance) {
        const sorted = (values || []).filter((item) => item && Number.isFinite(item.x)).sort((a, b) => a.x - b.x);
        const clusters = [];
        let cur = null;
        sorted.forEach((item) => {
          if (!cur || item.x - cur.last > tolerance) {
            if (cur) clusters.push(cur);
            cur = { xs: [item.x], items: [item.item], last: item.x };
          } else {
            cur.xs.push(item.x);
            cur.items.push(item.item);
            cur.last = item.x;
          }
        });
        if (cur) clusters.push(cur);
        return clusters.map((cluster) => ({
          center: medianNumber(cluster.xs, 0),
          items: cluster.items
        }));
      }

      function detectSparseOcrTables(stableLines, pageWidth, pageHeight) {
        const lines = (stableLines || []).filter((line) => line && Array.isArray(line.runs) && line.runs.length);
        if (lines.length < 4) return [];
        const font = medianNumber(lines.map((line) => Number(line.height) || 0), 10) || 10;
        const anchors = [];
        lines.forEach((line) => {
          line.runs.forEach((run) => {
            const left = Number(run.left);
            const width = Number(run.width);
            if (!Number.isFinite(left) || !(width > 0)) return;
            anchors.push({ x: left + width * 0.5, item: { line, run } });
          });
        });
        const xTol = Math.max(8, font * 1.4);
        const clusters = clusterNumericPositions(anchors, xTol)
          .map((cluster) => {
            const uniqueLines = new Set(cluster.items.map((item) => item.line));
            return Object.assign({}, cluster, { uniqueLines });
          })
          .filter((cluster) => cluster.uniqueLines.size >= 4)
          .sort((a, b) => a.center - b.center);
        if (clusters.length < 2 || clusters.length > 10) return [];
        const gaps = [];
        for (let i = 1; i < clusters.length; i++) gaps.push(clusters[i].center - clusters[i - 1].center);
        const medianGap = medianNumber(gaps.filter((gap) => gap > 0), 0);
        if (!(medianGap > Math.max(18, font * 2.4))) return [];
        const colForRun = (run) => {
          const center = Number(run.left) + Number(run.width) * 0.5;
          let best = -1, bestDist = Infinity;
          clusters.forEach((cluster, index) => {
            const dist = Math.abs(center - cluster.center);
            if (dist < bestDist) { bestDist = dist; best = index; }
          });
          return bestDist <= Math.max(xTol, medianGap * 0.42) ? best : -1;
        };
        const rowLines = lines.slice().sort((a, b) => Number(a.top) - Number(b.top)).map((line) => {
          const cells = new Map();
          line.runs.forEach((run) => {
            const col = colForRun(run);
            if (col < 0) return;
            if (!cells.has(col)) cells.set(col, []);
            cells.get(col).push(run);
          });
          return { line, cells };
        }).filter((entry) => entry.cells.size > 0);
        if (rowLines.length < 4) return [];
        const multiColRows = rowLines.filter((entry) => entry.cells.size >= 2).length;
        if (multiColRows < Math.max(3, Math.ceil(rowLines.length * 0.45))) return [];
        const rowCenters = rowLines.map((entry) => Number(entry.line.top) + Number(entry.line.height) * 0.5);
        const rowGaps = [];
        for (let i = 1; i < rowCenters.length; i++) rowGaps.push(rowCenters[i] - rowCenters[i - 1]);
        const medianRowGap = medianNumber(rowGaps.filter((gap) => gap > 0), font * 1.4);
        const columnXs = [];
        const columnRights = [];
        for (let col = 0; col < clusters.length; col++) {
          const prev = col > 0 ? clusters[col - 1].center : clusters[col].center - medianGap;
          const next = col + 1 < clusters.length ? clusters[col + 1].center : clusters[col].center + medianGap;
          columnXs.push(Math.max(0, (prev + clusters[col].center) * 0.5));
          columnRights.push(Math.min(pageWidth, (clusters[col].center + next) * 0.5));
        }
        const rowYs = [];
        const rowBottoms = [];
        rowLines.forEach((entry, row) => {
          const center = rowCenters[row];
          const prev = row > 0 ? rowCenters[row - 1] : center - medianRowGap;
          const next = row + 1 < rowCenters.length ? rowCenters[row + 1] : center + medianRowGap;
          rowYs.push(Math.max(0, (prev + center) * 0.5));
          rowBottoms.push(Math.min(pageHeight, (center + next) * 0.5));
        });
        const cells = [];
        let filled = 0;
        let numericish = 0;
        let textLenTotal = 0;
        rowLines.forEach((entry, row) => {
          for (let col = 0; col < clusters.length; col++) {
            const runs = (entry.cells.get(col) || []).slice().sort((a, b) => Number(a.left) - Number(b.left));
            const text = runs.map((run) => String(run.text || '')).join(' ').replace(/\s+/g, ' ').trim();
            if (text) {
              filled++;
              textLenTotal += text.length;
              if (/[0-9]/.test(text) || /^[A-Za-z]$/.test(text)) numericish++;
            }
            cells.push({
              row,
              col,
              bounds: {
                left: columnXs[col],
                top: rowYs[row],
                width: Math.max(1, columnRights[col] - columnXs[col]),
                height: Math.max(1, rowBottoms[row] - rowYs[row])
              },
              text,
              runIds: runs.map((run) => run.id).filter(Number.isFinite),
              sourceRunIds: runs.map((run) => run.sourceRunId).filter(Number.isFinite),
              lineIds: [entry.line.id]
            });
          }
        });
        if (filled < Math.max(6, Math.ceil(rowLines.length * clusters.length * 0.28))) return [];
        const regularGaps = rowGaps.filter((gap) => Math.abs(gap - medianRowGap) <= Math.max(4, medianRowGap * 0.35)).length;
        const regularGapRatio = rowGaps.length ? regularGaps / rowGaps.length : 1;
        const numericRatio = numericish / Math.max(1, filled);
        const averageTextLength = textLenTotal / Math.max(1, filled);
        if (numericRatio < 0.35 && !(regularGapRatio >= 0.75 && averageTextLength <= 12)) return [];
        return [{
          id: `ocr-sparse-table-${rowLines.length}x${clusters.length}`,
          bounds: {
            left: columnXs[0],
            top: rowYs[0],
            width: columnRights[columnRights.length - 1] - columnXs[0],
            height: rowBottoms[rowBottoms.length - 1] - rowYs[0]
          },
          rows: rowLines.length,
          cols: clusters.length,
          rowYs,
          rowBottoms,
          columnXs,
          columnRights,
          cells,
          confidence: 0.8
        }];
      }

      async function detectOcrStructuredTables(pageDiv, displayCanvas, baseOptions) {
        if (!window.__pdfOcr || typeof window.__pdfOcr.recognizeCanvas !== 'function' ||
            typeof window.detectPdfTables !== 'function' || !displayCanvas) {
          return [];
        }
        try {
          const size = pageLogicalSize(pageDiv, displayCanvas);
          const ocrLines = await window.__pdfOcr.recognizeCanvas(displayCanvas);
          const stableLines = stableLinesFromOcr(ocrLines, displayCanvas, size.width, size.height);
          if (stableLines.length < 3) return [];
          const regular = window.detectPdfTables(stableLines, size.width, size.height, {
            ruleSegments: (baseOptions && baseOptions.ruleSegments) || [],
            imageBoxes: []
          }) || [];
          return regular.concat(detectSparseOcrTables(stableLines, size.width, size.height));
        } catch (err) {
          console.warn('[TableRecognition] OCR table fallback failed:', err);
          return [];
        }
      }

      async function renderGraphicsOnlyCanvas(pageDiv, fallbackCanvas) {
        const pageData = pageDiv && pageDiv.__pdfPageData;
        if (!pageData || typeof window.renderPage !== 'function') return fallbackCanvas;
        const canvas = document.createElement('canvas');
        const hadSkipImages = Object.prototype.hasOwnProperty.call(window, '__PDF_JSON_EDIT_SKIP_IMAGES');
        const previousSkipImages = window.__PDF_JSON_EDIT_SKIP_IMAGES;
        const previousOversample = window.PDF_RENDER_OVERSAMPLE;
        try {
          window.__PDF_JSON_EDIT_SKIP_IMAGES = true;
          window.PDF_RENDER_OVERSAMPLE = 1;
          const result = await window.renderPage(Object.assign({}, pageData, {
            layerMode: 'base',
            renderIntent: 'table-graphics-recognition',
            bypassViewerRenderScaleCap: true
          }), canvas, document.getElementById('viewportWrapper') || null);
          if (result && result.ok === false) return fallbackCanvas;
          return canvas.width > 4 && canvas.height > 4 ? canvas : fallbackCanvas;
        } catch (err) {
          console.warn('[TableRecognition] graphics-only render failed; using visible canvas fallback:', err);
          return fallbackCanvas;
        } finally {
          if (hadSkipImages) window.__PDF_JSON_EDIT_SKIP_IMAGES = previousSkipImages;
          else delete window.__PDF_JSON_EDIT_SKIP_IMAGES;
          if (previousOversample == null) delete window.PDF_RENDER_OVERSAMPLE;
          else window.PDF_RENDER_OVERSAMPLE = previousOversample;
        }
      }

      async function runGraphicsTableRecognition(canvas, options) {
        const recognizer = window.__keypdfTableGraphicsRecognizer || window.__PDF_GRAPHICS_TABLE_RECOGNIZER;
        if (!recognizer || typeof recognizer.recognize !== 'function') {
          throw new Error('Graphics table recognizer is not loaded.');
        }
        return recognizer.recognize(canvas, options || {});
      }

      function normalizeGraphicsTableCells(result) {
        const tables = Array.isArray(result && result.tables) ? result.tables : [{ cells: result && result.cells }];
        const cells = [];
        tables.forEach((table, tableIndex) => {
          const rawCells = Array.isArray(table && table.cells) ? table.cells : [];
          rawCells.forEach((cell, cellIndex) => {
            const left = Number(cell && cell.left);
            const top = Number(cell && cell.top);
            const width = Number(cell && cell.width);
            const height = Number(cell && cell.height);
            if (![left, top, width, height].every(Number.isFinite) || width <= 1 || height <= 1) return;
            cells.push({ left, top, width, height, tableIndex, cellIndex });
          });
        });
        return cells;
      }

      async function renderGraphicsTableCellHighlights() {
        clearDetectedTableCellHighlights(document);
        const pageDiv = currentPdfPageDiv();
        const displayCanvas = largestCanvasInPage(pageDiv);
        if (!pageDiv || !displayCanvas) throw new Error('No rendered page canvas is available for table recognition.');
        const canvas = await renderGraphicsOnlyCanvas(pageDiv, displayCanvas);
        let options = buildHybridTableRecognitionOptions(pageDiv, displayCanvas, canvas);
        let result = await runGraphicsTableRecognition(canvas, options);
        const firstTables = Array.isArray(result && result.tables) ? result.tables : [];
        if (!firstTables.length && canvas !== displayCanvas) {
          options = buildHybridTableRecognitionOptions(pageDiv, displayCanvas, displayCanvas);
          result = await runGraphicsTableRecognition(displayCanvas, options);
        }
        if (!Array.isArray(result && result.tables) || !result.tables.length) {
          const ocrTables = await detectOcrStructuredTables(pageDiv, displayCanvas, options);
          if (ocrTables.length) {
            options = Object.assign({}, options, {
              structuredTables: (options.structuredTables || []).concat(ocrTables)
            });
            result = await runGraphicsTableRecognition(displayCanvas, options);
          }
        }
        window.__lastTableRecognitionDebug = result && result.debug ? result.debug : null;
        const cells = normalizeGraphicsTableCells(result);
        const resultCanvas = (!firstTables.length && canvas !== displayCanvas) ? displayCanvas : canvas;
        const scaleX = displayCanvas.clientWidth > 0 ? displayCanvas.clientWidth / resultCanvas.width : 1;
        const scaleY = displayCanvas.clientHeight > 0 ? displayCanvas.clientHeight / resultCanvas.height : 1;
        let count = 0;
        cells.forEach((cell) => {
          const el = document.createElement('div');
          el.className = 'pdf-table-cell-highlight-overlay';
          el.dataset.tableSource = 'graphics';
          el.dataset.tableIndex = String(cell.tableIndex);
          el.dataset.cellIndex = String(cell.cellIndex);
          Object.assign(el.style, {
            position: 'absolute',
            left: `${cell.left * scaleX}px`,
            top: `${cell.top * scaleY}px`,
            width: `${Math.max(1, cell.width * scaleX)}px`,
            height: `${Math.max(1, cell.height * scaleY)}px`,
            pointerEvents: 'none',
            zIndex: '7',
            boxSizing: 'border-box',
            border: '2px solid rgba(16,185,129,.95)',
            background: 'rgba(16,185,129,.14)',
            boxShadow: '0 0 0 1px rgba(255,255,255,.55) inset,0 0 0 3px rgba(16,185,129,.20)'
          });
          pageDiv.appendChild(el);
          count++;
        });
        return count;
      }

      window.__pdfSetEditModeActive = async function(active) {
        const next = active === true;
        const alreadyActive = window.__PDF_EDIT_MODE_ENABLED === true;
        if (next && alreadyActive) {
          syncPdfEditModeButtons();
          return true;
        }
        const container = document.getElementById('outputContainer');
        let autoSaved = false;
        if (next) {
          setEditModeStatus('Initializing editing engine', 'Loading fonts and preparing page tools.');
          await waitForPaint();
        }
        if (next && window.__pdfJsonPageEditor && typeof window.__pdfJsonPageEditor.enter === 'function') {
          try {
            setEditModeStatus('Launching editing engine', 'Reconstructing positioned PDF content for direct editing.');
            await window.__pdfJsonPageEditor.enter();
            window.__PDF_EDIT_MODE_ENABLED = true;
            syncPdfEditModeButtons();
            hideEditModeStatus();
            return true;
          } catch (err) {
            console.warn('[EditMode] JSON page reconstruction failed; using legacy text editing:', err);
          }
        }
        if (!next && window.__pdfJsonPageEditor && typeof window.__pdfJsonPageEditor.isActive === 'function' &&
            window.__pdfJsonPageEditor.isActive()) {
          const jsonEditor = window.__pdfJsonPageEditor;
          // Commit edits into the working bytes so a later Save (or reload)
          // has them even if the user never presses Save while editing. The
          // page keeps its WYSIWYG edit DOM — re-rendering the patched page
          // here proved unreliable (background image + text double-paint).
          try {
            if (typeof jsonEditor.hasModel === 'function' && jsonEditor.hasModel() &&
                typeof jsonEditor.generatePdf === 'function') {
              const updated = await jsonEditor.generatePdf();
              if (typeof jsonEditor.acceptSavedPdf === 'function') jsonEditor.acceptSavedPdf(updated);
              if (updated instanceof Uint8Array) window.__pdfFileBytes = updated;
            }
          } catch (err) {
            console.warn('[EditMode] Committing JSON edits on exit failed:', err);
          }
          jsonEditor.exit();
          window.__PDF_EDIT_MODE_ENABLED = false;
          syncPdfEditModeButtons();
          return false;
        }
        try {
          if (window.editorV2) {
            if (next && container && typeof window.editorV2.initialize === 'function') {
              await window.editorV2.initialize(container);
            }
            if (next && typeof window.editorV2.enableEditMode === 'function' && !window.editorV2.editMode) {
              window.editorV2.enableEditMode();
            } else if (!next && typeof window.editorV2.disableEditMode === 'function' && window.editorV2.editMode) {
              if (typeof window.editorV2.commitTextbox === 'function') window.editorV2.commitTextbox();
              window.editorV2.disableEditMode();
            }
          }
          if (window.textEditor) {
            if (next && typeof window.textEditor.enableEditMode === 'function' && !window.textEditor.isEditMode) {
              window.textEditor.enableEditMode();
            } else if (!next && typeof window.textEditor.disableEditMode === 'function' && window.textEditor.isEditMode) {
              // Force-commit the active contenteditable so its text lands in
              // textEditor.modifiedSegments before auto-save runs. Without this,
              // typing-then-toggling-off skips the blur cycle and the edit
              // never registers as a modified segment.
              if (typeof window.__pdfCommitActiveTextbox === 'function') {
                try { window.__pdfCommitActiveTextbox(); }
                catch (err) { console.warn('[EditMode] commit failed:', err); }
              }
              window.__pdfHasUnsavedStructuralChanges = true;
              if (window.textEditor.isEditMode) window.textEditor.disableEditMode();
            }
          }
        } catch (err) {
          console.warn('[EditMode] toggle failed:', err);
        }
        window.__PDF_EDIT_MODE_ENABLED = next;
        syncPdfEditModeButtons();
        if (next && typeof window.__pdfInstallFontsForEditing === 'function') {
          const pageKey = getCurrentEditPageKey();
          setEditModeStatus('Loading current page fonts', 'Skipping fonts from the rest of the PDF.');
          try { await window.__pdfInstallFontsForEditing({ pageKey }); } catch (err) { console.warn('[EditMode] font install failed:', err); }
        }
        // The renderer skips the heavy editor scaffolding (two-pass render, text
        // selection model, table detection, per-line textbox canvases) in view
        // mode. Now that the flag flipped, re-render visible pages so the editor
        // affordances appear (or disappear) for the pages the user is looking at.
        // Skip the rerender when we just auto-saved edits on toggle-off. The
        // Save PDF button takes the same shortcut (main-viewer-ui.js:1269 —
        // "keeping current page DOM without re-render") because the current
        // canvas already shows the committed text; re-rendering from the
        // freshly serialized bytes can briefly produce a blank page while the
        // refreshed object cache and operatorGroups settle.
        if (next && !autoSaved && typeof window.__pdfRerenderForEditModeChange === 'function') {
          try {
            if (next) setEditModeStatus('Preparing current page', 'The rest of the PDF will stay idle until you open another page.');
            await window.__pdfRerenderForEditModeChange();
          } catch (err) { console.warn('[EditMode] re-render failed:', err); }
        }
        if (next) hideEditModeStatus();
        return next;
      };

      window.__pdfToggleEditMode = function() {
        const active = window.__PDF_EDIT_MODE_ENABLED === true;
        // Real toggle: clicking the Edit button while editing must LEAVE edit
        // mode (commit + return to view), not no-op. It used to early-return when
        // active, so there was no way to quit editing from the toolbar.
        return window.__pdfSetEditModeActive(!active);
      };
      window.__pdfToggleTextboxHighlights = async function() {
        if (window.__PDF_EDIT_MODE_ENABLED !== true && typeof window.__pdfSetEditModeActive === 'function') {
          await window.__pdfSetEditModeActive(true);
        }
        let active = false;
        if (window.__pdfJsonPageEditor && typeof window.__pdfJsonPageEditor.toggleTextboxHighlights === 'function') {
          active = window.__pdfJsonPageEditor.toggleTextboxHighlights();
        } else {
          active = window.__PDF_TEXTBOX_HIGHLIGHTS_ENABLED !== true;
          window.__PDF_TEXTBOX_HIGHLIGHTS_ENABLED = active;
          document.querySelectorAll('.json-edit-textbox').forEach((box) => {
            box.classList.toggle('json-edit-textbox-highlighted', active);
          });
        }
        syncPdfEditModeButtons();
        return active;
      };
      window.__pdfToggleTableCellHighlights = async function() {
        const active = window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED !== true;
        window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED = active;
        if (active) {
          try {
            const count = await renderGraphicsTableCellHighlights();
            if (!count) console.warn('[TableRecognition] No ruled table cells found for current page.');
          } catch (err) {
            window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED = false;
            clearDetectedTableCellHighlights(document);
            console.warn('[TableRecognition] table recognition failed:', err);
            alert(err && err.message ? err.message : 'Table recognition failed.');
          }
        } else {
          clearDetectedTableCellHighlights(document);
        }
        syncPdfEditModeButtons();
        return window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED === true;
      };
      window.__pdfSetRedactModeActive = async function(active) {
        const next = active === true;
        // Redaction works on the selectable text-layer render; it can't
        // operate on the JSON editor DOM. Exit edit mode first (commits any
        // open edits) — re-rendering on top of the editor used to leave the
        // page stuck on its "Preparing editor…" placeholder.
        if (next && window.__PDF_EDIT_MODE_ENABLED === true && typeof window.__pdfSetEditModeActive === 'function') {
          try { await window.__pdfSetEditModeActive(false); } catch (err) { console.warn('[RedactMode] exiting edit mode failed:', err); }
        }
        window.__PDF_REDACT_MODE_ENABLED = next;
        syncPdfEditModeButtons();
        if (typeof window.__pdfRerenderForEditModeChange === 'function') {
          try { await window.__pdfRerenderForEditModeChange(); } catch (err) { console.warn('[RedactMode] re-render failed:', err); }
        }
        return next;
      };
      window.__pdfToggleRedactMode = function() {
        const active = window.__PDF_REDACT_MODE_ENABLED === true;
        return window.__pdfSetRedactModeActive(!active);
      };
      window.__pdfSetRedactAreaModeActive = async function(active) {
        const next = active === true;
        if (next && window.__PDF_EDIT_MODE_ENABLED === true && typeof window.__pdfSetEditModeActive === 'function') {
          try { await window.__pdfSetEditModeActive(false); } catch (err) { console.warn('[RedactArea] exiting edit mode failed:', err); }
        }
        window.__PDF_REDACT_AREA_ENABLED = next;
        syncPdfEditModeButtons();
        if (typeof window.__pdfRerenderForEditModeChange === 'function') {
          try { await window.__pdfRerenderForEditModeChange(); } catch (err) { console.warn('[RedactArea] re-render failed:', err); }
        }
        return next;
      };
      window.__pdfToggleRedactAreaMode = function() {
        const active = window.__PDF_REDACT_AREA_ENABLED === true;
        return window.__pdfSetRedactAreaModeActive(!active);
      };
      window.__pdfSyncEditModeButtons = syncPdfEditModeButtons;

      function bindStaticChromeControls() {
        function pdfNameFromUrl(url, response) {
          const disposition = response && response.headers && response.headers.get('content-disposition');
          const headerName = disposition && (disposition.match(/filename\*=UTF-8''([^;]+)/i) || [])[1];
          if (headerName) {
            try {
              const decoded = decodeURIComponent(headerName).trim();
              if (decoded) return decoded.replace(/^["']|["']$/g, '');
            } catch (_) { }
          }
          const simpleHeaderName = disposition && (disposition.match(/filename="?([^";]+)"?/i) || [])[1];
          if (simpleHeaderName) return simpleHeaderName.trim();
          try {
            const parsed = new URL(url, window.location.href);
            const last = parsed.pathname.split('/').filter(Boolean).pop();
            if (last) return decodeURIComponent(last).replace(/[?#].*$/, '') || 'linked.pdf';
          } catch (_) { }
          return 'linked.pdf';
        }

        function normalizePdfUrl(rawUrl) {
          const value = String(rawUrl || '').trim();
          if (!value) return '';
          if (/^https?:\/\//i.test(value)) return value;
          if (/^\/\//.test(value)) return `${window.location.protocol}${value}`;
          if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(value)) return `https://${value}`;
          return new URL(value, window.location.href).href;
        }

        function pdfUrlFromLinkRoute() {
          const path = String(window.location && window.location.pathname || '');
          const marker = '/link/';
          const markerIndex = path.toLowerCase().indexOf(marker);
          if (markerIndex < 0) {
            try {
              const params = new URLSearchParams(String(window.location && window.location.search || ''));
              const queryUrl = params.get('link') || params.get('pdf') || params.get('url') || '';
              if (queryUrl) return queryUrl.replace(/^["']|["']$/g, '').trim();
            } catch (_) { }
            const hash = String(window.location && window.location.hash || '');
            const hashMatch = hash.match(/^#\/?link\/(.+)$/i) || hash.match(/^#(?:pdf|url|link)=(.+)$/i);
            if (hashMatch && hashMatch[1]) {
              try {
                return decodeURIComponent(hashMatch[1]).replace(/^["']|["']$/g, '').trim();
              } catch (_) {
                return hashMatch[1].replace(/^["']|["']$/g, '').trim();
              }
            }
            return '';
          }
          let raw = path.slice(markerIndex + marker.length);
          if (!raw) return '';
          raw += String(window.location && window.location.search || '');
          raw += String(window.location && window.location.hash || '');
          try {
            raw = decodeURIComponent(raw);
          } catch (_) { }
          return raw.replace(/^["']|["']$/g, '').trim();
        }

        function looksLikePdfBytes(bytes) {
          if (!(bytes instanceof Uint8Array) || bytes.length < 5) return false;
          return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
        }

        async function openPdfFromUrl(rawUrl) {
          if (typeof window.__pdfLoadBytes !== 'function') {
            alert('PDF loader is not ready yet.');
            return;
          }
          const promptedUrl = rawUrl || prompt('Paste a direct PDF link:');
          if (!promptedUrl) return;
          let url = '';
          try {
            url = normalizePdfUrl(promptedUrl);
          } catch (_) {
            alert('That does not look like a valid URL.');
            return;
          }
          if (window.__keypdfConfirmDiscardIfDirty && !window.__keypdfConfirmDiscardIfDirty('open another PDF')) return;
          try {
            setEditModeStatus('Opening PDF link', url);
            await waitForPaint();
            const response = await fetch(url, {
              method: 'GET',
              mode: 'cors',
              credentials: 'omit',
              cache: 'no-store'
            });
            if (!response.ok) {
              throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
            }
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (!looksLikePdfBytes(bytes)) {
              const contentType = response.headers && response.headers.get('content-type');
              throw new Error(contentType ? `The link returned ${contentType}, not a PDF.` : 'The link did not return PDF bytes.');
            }
            const name = pdfNameFromUrl(url, response) || 'linked.pdf';
            await window.__pdfLoadBytes(bytes, /\.pdf$/i.test(name) ? name : `${name}.pdf`);
          } catch (err) {
            console.error('[Open URL] failed:', err);
            alert('Could not open PDF from link.\n\n' + (err && err.message ? err.message : err) + '\n\nThe server must allow browser CORS access to the PDF.');
          } finally {
            hideEditModeStatus();
          }
        }
        window.__pdfOpenFromUrl = openPdfFromUrl;

        function maybeOpenPdfFromLinkRoute() {
          const rawUrl = pdfUrlFromLinkRoute();
          if (!rawUrl || window.__keypdfLinkRouteOpened) return;
          window.__keypdfLinkRouteOpened = true;
          setTimeout(() => openPdfFromUrl(rawUrl), 0);
        }

        async function deletePdfContentKind(kind) {
          const labels = {
            text: 'text',
            images: 'images',
            vectors: 'vector graphics'
          };
          const label = labels[kind] || kind;
          if (!window.__pdfJsonPageEditor || typeof window.__pdfJsonPageEditor.deleteAllContentKind !== 'function') {
            alert('The PDF cleanup engine is not available yet.');
            return;
          }
          if (typeof window.confirm === 'function' &&
              !window.confirm(`Delete all ${label} from this PDF? This rewrites affected pages and can be undone only by reloading the original file.`)) {
            return;
          }
          try {
            setEditModeStatus('Deleting PDF content', `Preparing every page and removing ${label}.`);
            await waitForPaint();
            const result = await window.__pdfJsonPageEditor.deleteAllContentKind(kind, {
              onProgress: (done, total) => {
                setEditModeStatus('Deleting PDF content', `Processed page ${done} of ${total}.`);
              }
            });
            const count = result && Number.isFinite(Number(result.count)) ? Number(result.count) : 0;
            if (typeof window.__pdfSetEditModeActive === 'function') {
              await window.__pdfSetEditModeActive(true);
            }
            if (count > 0) window.__pdfHasUnsavedStructuralChanges = true;
            syncPdfEditModeButtons();
            hideEditModeStatus();
            if (count <= 0) alert(`No ${label} found to delete.`);
          } catch (err) {
            hideEditModeStatus();
            console.error('[PDF cleanup] failed:', err);
            alert('Could not delete PDF content: ' + (err && err.message ? err.message : err));
          }
        }
        const actions = {
          'open-file': () => clickPdfFileInput(),
          'open-url': () => openPdfFromUrl(),
          fullscreen: () => callWindowFunction('toggleFullscreen'),
          'zoom-in': () => callWindowFunction('zoomTo', 1.1),
          'zoom-out': () => callWindowFunction('zoomTo', 1 / 1.1),
          highlight: () => callWindowFunction('__pdfToggleHighlightTool'),
          'textbox-highlights': () => callWindowFunction('__pdfToggleTextboxHighlights'),
          'table-cell-highlights': () => callWindowFunction('__pdfToggleTableCellHighlights'),
          'table-recognize': () => callWindowFunction('__pdfToggleTableCellHighlights'),
          'edit-mode': () => {
            if (typeof window.__keypdfHasCanvasDoc === 'function' && window.__keypdfHasCanvasDoc()) {
              return callWindowFunction('__keypdfToggleCanvasEditMode');
            }
            return callWindowFunction('__pdfToggleEditMode');
          },
          'new-empty-page': () => callWindowFunction('__keypdfNewEmptyPage'),
          'add-text-layer': () => callWindowFunction('__keypdfAddTextLayer'),
          'redact-mode': () => callWindowFunction('__pdfToggleRedactMode'),
          'redact-area': () => callWindowFunction('__pdfToggleRedactAreaMode'),
          'delete-all-text': () => deletePdfContentKind('text'),
          'delete-all-images': () => deletePdfContentKind('images'),
          'delete-all-vectors': () => deletePdfContentKind('vectors'),
          'fit-page': () => callWindowFunction('fitPage'),
          'fit-width': () => callWindowFunction('fitWidth'),
          'fit-height': () => callWindowFunction('fitHeight')
        };
        document.querySelectorAll('[data-pdf-action]').forEach((control) => {
          if (control.dataset.pdfActionBound === '1') return;
          const action = control.dataset.pdfAction;
          const handler = actions[action];
          if (!handler) return;
          control.dataset.pdfActionBound = '1';
          control.addEventListener('click', (event) => {
            event.preventDefault();
            handler(event);
          });
        });
        // Escape leaves edit mode (text-edit or canvas-doc edit). Bubbling, so the
        // JSON editor's own textbox Escape (which just blurs/commits the active box)
        // still runs first; this then exits the mode entirely. No-op when not
        // editing so Escape stays free for popups/dialogs.
        if (!window.__pdfEscExitBound) {
          window.__pdfEscExitBound = true;
          document.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape') return;
            var canvasEditing = window.__keypdfCanvasDoc && window.__keypdfCanvasDoc.editing === true;
            var textEditing = window.__PDF_EDIT_MODE_ENABLED === true;
            if (!canvasEditing && !textEditing) return;
            if (canvasEditing && typeof window.__keypdfToggleCanvasEditMode === 'function') {
              window.__keypdfToggleCanvasEditMode();
            } else if (typeof window.__pdfSetEditModeActive === 'function') {
              window.__pdfSetEditModeActive(false);
            }
          });
        }
        syncPdfEditModeButtons();
        maybeOpenPdfFromLinkRoute();
      }

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindStaticChromeControls, { once: true });
      } else {
        bindStaticChromeControls();
      }

      // Initialize the PDF explorer once all scripts are available.
      (function() {
        const boot = () => { if (window.initPDFExplorer) window.initPDFExplorer(); };
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', boot, { once: true });
        } else {
          boot();
        }
      })();

      // Update zoom display
      window.updateZoomDisplay = function() {
        // The zoom % is shown in more than one place now (top view toolbar on
        // desktop, bottom bar on mobile); update every .zoom-display, and keep
        // the legacy #zoomDisplay id working if present.
        const targets = Array.prototype.slice.call(document.querySelectorAll('.zoom-display'));
        const legacy = document.getElementById('zoomDisplay');
        if (legacy && targets.indexOf(legacy) === -1) targets.push(legacy);
        if (!targets.length || typeof window.getPDFZoom !== 'function') return;
        const zoom = window.getPDFZoom();
        const label = (zoom && zoom.value) ? (Math.round(zoom.value * 100) + '%') : '100%';
        targets.forEach(function (el) { el.textContent = label; });
      };
      // Update file name display
      window.updateFileNameDisplay = function(filename) {
        const fileTitle = document.getElementById('fileName');
        if (fileTitle) {
          fileTitle.textContent = filename || 'No document loaded';
        }
      };
      function isPlainTextImportFile(file) {
        if (!file) return false;
        const name = String(file.name || '').toLowerCase();
        const type = String(file.type || '').toLowerCase();
        return (type.startsWith('text/') && !/\.html?$/i.test(name) && type !== 'text/html')
          || /\.(txt|text|md|markdown|csv|tsv|json|xml|css|js|mjs|cjs|ts|tsx|jsx|log|ini|ya?ml)$/.test(name);
      }

      // Track current PDF file name globally
      window.__currentPdfFileName__ = null;

      // Override file input handler to update display
      const originalFileInput = document.getElementById('file');
      if (originalFileInput) {
        originalFileInput.addEventListener('change', function() {
          if (this.files && this.files[0]) {
            if (isPlainTextImportFile(this.files[0])) return;
            window.__currentPdfFileName__ = this.files[0].name;
            updateFileNameDisplay(this.files[0].name);
          }
        });
      }

      // Hook into drag-and-drop to capture file name
      window.addEventListener('drop', function(e) {
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
          const file = e.dataTransfer.files[0];
          if (isPlainTextImportFile(file)) return;
          window.__currentPdfFileName__ = file.name;
          setTimeout(() => {
            updateFileNameDisplay(file.name);
          }, 100);
        }
      }, true);

      // Update zoom display periodically
      setInterval(function() {
        if (typeof window.getPDFZoom === 'function') {
          updateZoomDisplay();
        }
      }, 200);

      // Initialize UI state
      document.addEventListener('DOMContentLoaded', function() {
        updateZoomDisplay();
      });

      window.__thumbRenderObserver = null;
      window.__thumbRenderQueue = new Set();
      window.__thumbRenderPending = [];
      window.__thumbRenderActive = false;

      const THUMB_TARGET_WIDTH = 220;
      const THUMB_TARGET_HEIGHT = 320;

      function thumbnailPixelRatio() {
        return Math.min(3, Math.max(2, Number(window.devicePixelRatio) || 1));
      }

      function thumbnailDisplaySize(sourceWidth, sourceHeight, thumb) {
        const boxW = Math.max(THUMB_TARGET_WIDTH, Number(thumb && thumb.clientWidth) || 0);
        const boxH = Math.max(THUMB_TARGET_HEIGHT, Number(thumb && thumb.clientHeight) || 0);
        const scale = Math.min(boxW / Math.max(1, sourceWidth), boxH / Math.max(1, sourceHeight));
        return {
          width: Math.max(1, Math.round(sourceWidth * scale)),
          height: Math.max(1, Math.round(sourceHeight * scale)),
          scale
        };
      }

      function destroyThumbnailObserver() {
        if (window.__thumbRenderObserver) {
          window.__thumbRenderObserver.disconnect();
          window.__thumbRenderObserver = null;
        }
        if (window.__thumbRenderQueue instanceof Set) {
          window.__thumbRenderQueue.clear();
        }
        if (Array.isArray(window.__thumbRenderPending)) {
          window.__thumbRenderPending.length = 0;
        }
        window.__thumbRenderActive = false;
      }

      function queueThumbnailPreview(pageNum, canvas, priority) {
        if (!canvas || !(pageNum > 0) || canvas.dataset.rendered === '1') {
          return;
        }
        if (window.__thumbRenderQueue.has(canvas)) {
          // Already queued: a priority request promotes it to the front.
          if (priority) {
            const idx = window.__thumbRenderPending.findIndex((e) => e.canvas === canvas);
            if (idx > 0) window.__thumbRenderPending.unshift(window.__thumbRenderPending.splice(idx, 1)[0]);
          }
          return;
        }
        window.__thumbRenderQueue.add(canvas);
        if (priority) window.__thumbRenderPending.unshift({ pageNum, canvas });
        else window.__thumbRenderPending.push({ pageNum, canvas });
        scheduleThumbnailPump(priority ? 0 : undefined);
      }

      function scheduleThumbnailPump(delay = 900) {
        if (window.__thumbRenderActive) return;
        window.__thumbRenderActive = true;
        setTimeout(pumpThumbnailQueue, Math.max(0, Number(delay) || 0));
      }

      async function pumpThumbnailQueue() {
        // Stand down while the user is actively scrolling the document: thumb
        // renders are main-thread work (200-600ms each on heavy docs) and the
        // rail-follow feature queues ±2 per page change — during a fling that
        // stacked dozens of renders INTO the scroll and froze it. Resume ~150ms
        // after the last scroll event.
        const busyUntil = (typeof window !== 'undefined' && Number(window.__pdfScrollBusyUntil)) || 0;
        if (busyUntil && performance.now() < busyUntil + 120) {
          window.__thumbRenderActive = false;
          scheduleThumbnailPump(150);
          return;
        }
        // Drain stale entries WITHOUT the inter-render delay: anything queued
        // for a thumb that is no longer near the rail viewport (released after
        // a scroll/jump, or queued during the pre-layout flood) is dropped —
        // the observer re-queues it if it ever matters again.
        let next = null;
        {
          const railHost = document.getElementById('pageThumbs');
          let rail = railHost;
          while (rail && rail !== document.body) {
            if (rail.scrollHeight > rail.clientHeight + 4) break;
            rail = rail.parentElement;
          }
          const railRect = rail && rail.getBoundingClientRect ? rail.getBoundingClientRect() : null;
          const NEAR_PX = 400;
          while (window.__thumbRenderPending.length) {
            const cand = window.__thumbRenderPending.shift();
            if (!cand || !cand.canvas || !cand.canvas.isConnected || cand.canvas.dataset.rendered === '1') {
              if (cand && cand.canvas) window.__thumbRenderQueue.delete(cand.canvas);
              continue;
            }
            if (railRect && railRect.height > 4) {
              const r = cand.canvas.getBoundingClientRect();
              const near = r.bottom > railRect.top - NEAR_PX && r.top < railRect.bottom + NEAR_PX;
              if (!near) { window.__thumbRenderQueue.delete(cand.canvas); continue; }
            }
            next = cand;
            break;
          }
        }
        if (!next) {
          window.__thumbRenderActive = false;
          return;
        }
        const { pageNum, canvas } = next;
        try {
          if (canvas && canvas.isConnected && canvas.dataset.rendered !== '1') {
            // Watchdog: a render that never settles (e.g. one that started
            // mid-document-load against a superseded session) must NOT hold
            // __thumbRenderActive forever — that starved the ENTIRE rail (no
            // thumbnail could render for the rest of the session). Time out,
            // leave the thumb unrendered (the observer/priority path re-queues
            // it), and keep the pump alive.
            let timer = 0;
            const timedOut = await Promise.race([
              renderThumbnailPreview(pageNum, canvas).then(() => false),
              new Promise((resolve) => { timer = setTimeout(() => resolve(true), 12000); })
            ]);
            clearTimeout(timer);
            if (!timedOut) {
              canvas.dataset.rendered = '1';
              __thumbTouch(canvas);
            } else {
              console.warn(`[Thumbs] render watchdog fired for page ${pageNum}; releasing pump`);
            }
          }
        } finally {
          if (canvas) window.__thumbRenderQueue.delete(canvas);
          window.__thumbRenderActive = false;
          if (window.__thumbRenderPending.length) {
            scheduleThumbnailPump(120);
          }
        }
      }

      // Hard cap on LIVE thumbnail backing stores. The IntersectionObserver only
      // releases a thumbnail when it scrolls out of the RAIL — but scrolling the
      // main document (not the rail) renders each page's active thumbnail via
      // syncCurrentPageThumbnailFromCanvas without ever firing a rail-exit event,
      // so on a long doc live thumbnails piled up unbounded (the Firefox memory
      // climb). This LRU bounds them regardless of which path rendered them.
      window.__thumbLiveLRU = window.__thumbLiveLRU || [];
      const __THUMB_MAX_LIVE = 28;
      function __thumbTouch(canvas) {
        if (!canvas) return;
        const lru = window.__thumbLiveLRU;
        const i = lru.indexOf(canvas);
        if (i >= 0) lru.splice(i, 1);
        lru.push(canvas);
        while (lru.length > __THUMB_MAX_LIVE) {
          const old = lru.shift();
          if (old && old !== canvas && (old.width > 1 || old.height > 1)) {
            try { old.width = 1; old.height = 1; old.dataset.rendered = '0'; } catch (_) {}
            if (window.__thumbRenderQueue instanceof Set) window.__thumbRenderQueue.delete(old);
          }
        }
      }

      function ensureThumbnailObserver(rootEl) {
        if (window.__thumbRenderObserver || typeof IntersectionObserver !== 'function') return window.__thumbRenderObserver;
        // The observer root must be the SCROLLPORT, not the content container:
        // #pageThumbs grows to hold every thumb row, so with it as root every
        // thumb "intersected" and a 1826-page doc queued ALL its thumbnails at
        // load (and none ever exited to be released). Walk up to the actual
        // clipping/scrolling ancestor.
        // Resolve by computed overflow, NOT by scrollHeight: this runs while
        // #pageThumbs is still EMPTY (rows are appended after), so nothing
        // overflows yet and a scrollHeight walk finds no scroller — the root
        // then fell back to the content container itself, every thumb
        // "intersected" it permanently, and the observer never fired again
        // after the initial pass (rail dead on scroll).
        if (rootEl) {
          let el = rootEl.parentElement;
          let found = null;
          while (el && el !== document.body) {
            const oy = getComputedStyle(el).overflowY;
            if (oy === 'auto' || oy === 'scroll') { found = el; break; }
            if (el.scrollHeight > el.clientHeight + 4) { found = el; break; }
            el = el.parentElement;
          }
          rootEl = found; // null -> viewport root (still scroll-reactive)
        }
        window.__thumbRenderObserver = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            const target = entry.target;
            const canvas = target && target.querySelector ? target.querySelector('canvas') : null;
            if (!canvas) continue;
            const pageNum = Number(target && target.dataset ? target.dataset.page : 0);
            if (entry.isIntersecting) {
              if (!(pageNum > 0) || canvas.dataset.rendered === '1' || window.__thumbRenderQueue.has(canvas)) {
                continue;
              }
              // Ignore intersections reported before layout exists: while the
              // sidebar is hidden/unlaid-out every row is a zero-height box at
              // y=0, so the initial observer pass "intersected" ALL 1800+ thumbs
              // and flooded the render queue for minutes. A real row has height;
              // the observer re-fires once layout gives it one.
              if (!(entry.boundingClientRect && entry.boundingClientRect.height > 1)) {
                continue;
              }
              queueThumbnailPreview(pageNum, canvas);
              // NOTE: keep observing (don't unobserve) so we get the exit event
              // and can release the canvas — a long doc must never hold thousands
              // of rendered thumbnail canvases at once.
            } else {
              // Scrolled out of the rail: release the canvas backing store back to
              // 1x1 so the number of live thumbnail canvases stays bounded to the
              // visible window. The thumb div keeps its aspect-ratio box, so the
              // rail's scroll height is unchanged; the canvas re-renders when it
              // returns into view (dataset.rendered reset to '0').
              if (window.__thumbRenderQueue instanceof Set) window.__thumbRenderQueue.delete(canvas);
              if (canvas.width > 1 || canvas.height > 1 || canvas.dataset.rendered === '1') {
                canvas.width = 1;
                canvas.height = 1;
                canvas.dataset.rendered = '0';
              }
            }
          }
        }, {
          root: rootEl || null,
          rootMargin: '300px 0px',
          threshold: 0.01
        });
        return window.__thumbRenderObserver;
      }

      // Generate page thumbnails with previews
      window.generatePageThumbnails = async function(pageCount) {
        const thumbsContainer = document.getElementById('pageThumbs');
        if (!thumbsContainer) return;

        // Dedupe rapid double-calls (pdfLoaded + MutationObserver + DOMContentLoaded all fire).
        if (thumbsContainer.dataset.generatedFor === String(pageCount)) return;
        thumbsContainer.dataset.generatedFor = String(pageCount);

        destroyThumbnailObserver();
        thumbsContainer.innerHTML = '';
        const autoRenderThumbnails = window.__pdfAutoRenderThumbnails !== false;
        const observer = autoRenderThumbnails ? ensureThumbnailObserver(thumbsContainer) : null;

        for (let i = 1; i <= pageCount; i++) {
          const thumbRow = document.createElement('div');
          thumbRow.className = 'thumb-row';

          const pageNo = document.createElement('div');
          pageNo.className = 'page-no';
          pageNo.textContent = i;

          const thumb = document.createElement('div');
          thumb.className = `thumb ${i === 1 ? 'active' : ''}`;
          thumb.dataset.page = i;

          // Pre-size the thumb to the page's real aspect ratio so unrendered
          // placeholders don't appear square. Read dimensions from the main
          // viewer's already-prefetched .pdf-page divs.
          const srcPage = document.querySelector(`.pdf-page[data-page-index="${i - 1}"]`);
          const pageW = (srcPage && parseFloat(srcPage.style.width)) || 612;
          const pageH = (srcPage && parseFloat(srcPage.style.height)) || 792;
          if (pageW > 0 && pageH > 0) {
            thumb.style.aspectRatio = `${pageW} / ${pageH}`;
            thumb.style.minHeight = '0';
          }

          // Create canvas for thumbnail preview. Start it at 1x1: a canvas with
          // no width/height set defaults to a 300x150 backing store (~180 KB),
          // so a long document (e.g. 1826 pages) would allocate ~330 MB of blank
          // canvas memory UP FRONT — before a single thumbnail renders — which
          // pre-exhausts the renderer's memory budget and makes the tab crash on
          // the next big allocation (e.g. zoom). The observer sizes + renders the
          // canvas only when the thumb scrolls into the rail, and releases it
          // back to 1x1 when it scrolls away.
          const canvas = document.createElement('canvas');
          canvas.width = 1;
          canvas.height = 1;
          canvas.style.width = '100%';
          canvas.style.height = '100%';
          canvas.style.objectFit = 'contain';
          canvas.dataset.rendered = '0';
          thumb.appendChild(canvas);

          thumbRow.appendChild(pageNo);
          thumbRow.appendChild(thumb);
          thumbsContainer.appendChild(thumbRow);

          // Add click handler for thumbnail navigation
          thumb.addEventListener('click', function() {
            const pageSelector = document.getElementById('pageSel');
            if (pageSelector) {
              pageSelector.value = i;
              pageSelector.dispatchEvent(new Event('change'));
            }
            // Update active state
            document.querySelectorAll('.thumb').forEach(t => t.classList.remove('active'));
            this.classList.add('active');
          });

          if (autoRenderThumbnails && observer) {
            observer.observe(thumb);
          } else if (autoRenderThumbnails) {
            queueThumbnailPreview(i, canvas);
          }
        }
      };

      // ── Thumbnail rail follow-scroll ─────────────────────────────────────
      // The rail tracks the page the user scrolls to in the main viewer, BUT
      // never fights the user's own rail scrolling: any manual interaction
      // (wheel/touch/drag/scrollbar) pauses following for a short grace period,
      // during which the rail renders wherever the user takes it (the
      // IntersectionObserver keeps doing that regardless). Additionally the
      // current page's ±2 neighbours are queued for render even when they sit
      // outside the rail viewport, so follow-scrolling lands on ready thumbs.
      (function installThumbRailFollow() {
        let lastManualAt = 0;
        let programmaticUntil = 0;
        let hookedRail = null;
        const MANUAL_GRACE_MS = 1600;
        const railOf = () => {
          const c = document.getElementById('pageThumbs');
          if (!c) return null;
          let el = c;
          while (el && el !== document.body) {
            if (el.scrollHeight > el.clientHeight + 4) return el;
            el = el.parentElement;
          }
          return c;
        };
        const noteManual = () => {
          if (performance.now() > programmaticUntil) lastManualAt = performance.now();
        };
        const hookManual = (rail) => {
          if (!rail || hookedRail === rail) return;
          hookedRail = rail;
          rail.addEventListener('wheel', noteManual, { passive: true });
          rail.addEventListener('touchmove', noteManual, { passive: true });
          rail.addEventListener('pointerdown', noteManual, { passive: true });
          rail.addEventListener('scroll', noteManual, { passive: true });
        };
        let pendingFollowPage = 0;
        let followFrame = 0;
        const followLatestPage = () => {
          followFrame = 0;
          const pageNum = pendingFollowPage;
          const rail = railOf();
          if (!rail) return;
          hookManual(rail);
          // Pre-render the current page's thumb + 2 above and 2 below, even if
          // they are outside the rail viewport right now.
          if (window.__pdfAutoRenderThumbnails !== false) {
            for (let p = Math.max(1, pageNum - 2); p <= pageNum + 2; p++) {
              const t = document.querySelector(`.thumb[data-page="${p}"]`);
              const canvas = t && t.querySelector('canvas');
              // Priority: the user is LOOKING at this page — its thumb and
              // neighbours jump ahead of any backlog in the render queue.
              if (canvas && canvas.dataset.rendered !== '1') queueThumbnailPreview(p, canvas, true);
            }
          }
          // Respect manual control of the rail.
          if (performance.now() - lastManualAt < MANUAL_GRACE_MS) return;
          const thumb = document.querySelector(`.thumb[data-page="${pageNum}"]`);
          if (!thumb) return;
          const row = thumb.closest('.thumb-row') || thumb;
          // Manual scrollTop math (NOT scrollIntoView, which also scrolls the
          // main viewport's ancestors): center the row in the rail.
          const railRect = rail.getBoundingClientRect();
          const rowRect = row.getBoundingClientRect();
          const delta = (rowRect.top + rowRect.height / 2) - (railRect.top + railRect.height / 2);
          if (Math.abs(delta) < 4) return;
          // The programmatic scroll fires a 'scroll' event — don't let it count
          // as a manual interaction.
          programmaticUntil = performance.now() + 120;
          rail.scrollTop += delta;
        };
        window.__pdfThumbRailFollow = function (pageNum) {
          // Coalesce to the latest page once per animation frame. The old 200ms
          // throttle simply discarded page changes inside its window, leaving
          // the rail one or more pages behind until another change happened.
          pendingFollowPage = pageNum;
          if (followFrame) return;
          followFrame = requestAnimationFrame(followLatestPage);
        };
      })();

      // Render thumbnail preview for a specific page
      async function renderThumbnailPreview(pageNum, canvas) {
        try {
          if (!renderThumbnailFromRenderedPage(pageNum, canvas)) {
            if (typeof window.__pdfRenderPageThumbnail !== 'function') return;
            await window.__pdfRenderPageThumbnail(pageNum, canvas);
          }
        } catch (err) {
          console.warn(`Failed to render thumbnail for page ${pageNum}:`, err);
        }
        // After render, size the thumb frame to the rendered bitmap's real
        // aspect. The create-time guess falls back to portrait 612x792 when the
        // page's .pdf-page dims weren't readable yet (e.g. a landscape .canvas
        // board), which left the board at the top with white below.
        try {
          const t = canvas.closest && canvas.closest('.thumb');
          if (t && canvas.width > 1 && canvas.height > 1) {
            t.style.aspectRatio = canvas.width + ' / ' + canvas.height;
            t.style.minHeight = '0';
          }
        } catch (_) {}
      }

      function renderThumbnailFromRenderedPage(pageNum, canvas) {
        if (!canvas || typeof canvas.getContext !== 'function') return false;
        const pageIndex = Math.max(0, (parseInt(pageNum, 10) || 1) - 1);
        const page = document.querySelector(`.pdf-page[data-page-index="${pageIndex}"]`);
        const source = page && page.querySelector ? page.querySelector('canvas.pdf-main-canvas') : null;
        if (!source || !source.width || !source.height) return false;
        const ctx = canvas.getContext('2d');
        if (!ctx) return false;
        // Correct the thumb's aspect ratio from the REAL rendered page (the
        // create-time guess falls back to portrait 612x792 for pages whose
        // .pdf-page dims weren't readable yet — e.g. a landscape .canvas board,
        // which then showed the board at the top with white filling the rest).
        const thumbEl = canvas.closest && canvas.closest('.thumb');
        if (thumbEl) { thumbEl.style.aspectRatio = source.width + ' / ' + source.height; thumbEl.style.minHeight = '0'; }
        const size = thumbnailDisplaySize(source.width, source.height, thumbEl);
        const pixelRatio = thumbnailPixelRatio();
        const displayWidth = size.width;
        const displayHeight = size.height;
        canvas.width = Math.max(1, Math.round(displayWidth * pixelRatio));
        canvas.height = Math.max(1, Math.round(displayHeight * pixelRatio));
        // Leave CSS size at 100%/contain (set at creation) so the bitmap
        // fills the aspect-ratio thumb box instead of sitting in its corner.
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(source, 0, 0, source.width, source.height, 0, 0, canvas.width, canvas.height);
        return true;
      }

      function findCurrentPreviewCanvas() {
        const outputContainer = document.getElementById('outputContainer');
        if (!outputContainer) return null;
        const tagged = outputContainer.querySelector('canvas.pdf-main-canvas');
        if (tagged) return tagged;
        const canvases = Array.from(outputContainer.querySelectorAll('canvas'));
        if (!canvases.length) return null;
        return canvases
          .filter((node) =>
            !node.classList.contains('custom-text-render-layer') &&
            !node.classList.contains('segment-overlay-canvas'))
          .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
      }

      function getCurrentPreviewVisualLayers() {
        const outputContainer = document.getElementById('outputContainer');
        if (!outputContainer) return [];
        const baseCanvas = findCurrentPreviewCanvas();
        if (!baseCanvas || !baseCanvas.width || !baseCanvas.height) return [];
        const layers = [{
          kind: 'canvas',
          node: baseCanvas,
          left: 0,
          top: 0,
          width: baseCanvas.width,
          height: baseCanvas.height
        }];
        const baseRect = baseCanvas.getBoundingClientRect();
        const scaleX = baseRect.width > 0 ? (baseCanvas.width / baseRect.width) : 1;
        const scaleY = baseRect.height > 0 ? (baseCanvas.height / baseRect.height) : 1;
        const overlays = Array.from(outputContainer.querySelectorAll([
          'canvas.custom-text-render-layer',
          'canvas.custom-textbox-layer',
          'canvas.custom-rebuilt-textbox-layer',
          'svg.custom-textbox-layer',
          'svg.custom-rebuilt-textbox-layer'
        ].join(',')));
        overlays.forEach((node) => {
          if (!(node instanceof HTMLCanvasElement) && !(node instanceof SVGElement)) return;
          if (node instanceof HTMLCanvasElement && (!node.width || !node.height)) return;
          const rect = node.getBoundingClientRect();
          const left = (rect.left - baseRect.left) * scaleX;
          const top = (rect.top - baseRect.top) * scaleY;
          const width = rect.width * scaleX;
          const height = rect.height * scaleY;
          if (!(width > 0) || !(height > 0)) return;
          layers.push({
            kind: node instanceof HTMLCanvasElement ? 'canvas' : 'svg',
            node,
            left,
            top,
            width,
            height
          });
        });
        return layers;
      }

      async function drawSvgPreviewLayer(ctx, svg, dx, dy, dw, dh) {
        if (!ctx || !svg || typeof XMLSerializer === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return false;
        let url = '';
        try {
          if (typeof Path2D === 'function') {
            const cssWidth = Number(parseFloat(svg.style && svg.style.width)) || Number(svg.getAttribute('width')) || 0;
            const cssHeight = Number(parseFloat(svg.style && svg.style.height)) || Number(svg.getAttribute('height')) || 0;
            const sx = cssWidth > 0 ? dw / cssWidth : 1;
            const sy = cssHeight > 0 ? dh / cssHeight : 1;
            let drawn = 0;
            ctx.save();
            ctx.translate(dx, dy);
            ctx.scale(sx, sy);
            svg.querySelectorAll('use').forEach((use) => {
              const href = use.getAttribute('href') || use.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
              const id = href.charAt(0) === '#' ? href.slice(1) : '';
              const path = id ? svg.querySelector(`#${CSS.escape(id)}`) : null;
              const d = path ? path.getAttribute('d') : '';
              const matrix = String(use.getAttribute('transform') || '').match(/matrix\(([^)]+)\)/);
              if (!d || !matrix) return;
              const values = matrix[1].trim().split(/[\s,]+/).map(Number);
              if (values.length < 6 || values.some((v) => !Number.isFinite(v))) return;
              ctx.save();
              ctx.transform(values[0], values[1], values[2], values[3], values[4], values[5]);
              ctx.fillStyle = use.getAttribute('fill') || '#000000';
              ctx.fill(new Path2D(d));
              ctx.restore();
              drawn++;
            });
            ctx.restore();
            if (drawn > 0) return true;
          }
          const clone = svg.cloneNode(true);
          let drawX = dx;
          let drawY = dy;
          let drawW = dw;
          let drawH = dh;
          try {
            const bbox = typeof svg.getBBox === 'function' ? svg.getBBox() : null;
            const cssWidth = Number(parseFloat(svg.style && svg.style.width)) || Number(svg.getAttribute('width')) || 0;
            const cssHeight = Number(parseFloat(svg.style && svg.style.height)) || Number(svg.getAttribute('height')) || 0;
            if (bbox && bbox.width > 0 && bbox.height > 0 && cssWidth > 0 && cssHeight > 0) {
              const sx = dw / cssWidth;
              const sy = dh / cssHeight;
              drawX = dx + bbox.x * sx;
              drawY = dy + bbox.y * sy;
              drawW = bbox.width * sx;
              drawH = bbox.height * sy;
              clone.setAttribute('viewBox', `${bbox.x} ${bbox.y} ${bbox.width} ${bbox.height}`);
              clone.setAttribute('width', String(bbox.width));
              clone.setAttribute('height', String(bbox.height));
            }
          } catch (_) { /* fall back to the element box */ }
          clone.setAttribute('overflow', 'visible');
          const text = new XMLSerializer().serializeToString(clone);
          const blob = new Blob([text], { type: 'image/svg+xml;charset=utf-8' });
          url = URL.createObjectURL(blob);
          const img = new Image();
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = () => reject(new Error('Could not rasterize SVG preview layer.'));
            img.src = url;
          });
          ctx.drawImage(img, drawX, drawY, drawW, drawH);
          return true;
        } catch (_) {
          return false;
        } finally {
          if (url) URL.revokeObjectURL(url);
        }
      }

      function cropRectFromPreviewLayers(layers, sourceCanvas) {
        if (!Array.isArray(layers) || !sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return null;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        layers.slice(1).forEach((layer) => {
          if (!layer || !Number.isFinite(layer.left) || !Number.isFinite(layer.top)) return;
          const w = Number(layer.width) || 0;
          const h = Number(layer.height) || 0;
          if (!(w > 0 && h > 0)) return;
          minX = Math.min(minX, layer.left);
          minY = Math.min(minY, layer.top);
          maxX = Math.max(maxX, layer.left + w);
          maxY = Math.max(maxY, layer.top + h);
        });
        if (!Number.isFinite(minX) || !Number.isFinite(minY) || !(maxX > minX) || !(maxY > minY)) {
          return null;
        }
        const pad = Math.max(18, Math.min(54, Math.max(maxX - minX, maxY - minY) * 0.18));
        minX = Math.max(0, Math.floor(minX - pad));
        minY = Math.max(0, Math.floor(minY - pad));
        maxX = Math.min(sourceCanvas.width, Math.ceil(maxX + pad));
        maxY = Math.min(sourceCanvas.height, Math.ceil(maxY + pad));
        const width = Math.max(1, maxX - minX);
        const height = Math.max(1, maxY - minY);
        if (width >= sourceCanvas.width * 0.92 && height >= sourceCanvas.height * 0.92) return null;
        return { left: minX, top: minY, width, height };
      }

      async function syncCurrentPageThumbnailFromCanvas() {
        // Edit mode swaps the preview DOM for editing surfaces (text-free
        // backgrounds, overlay layers, json-edit pages). Syncing from those
        // would overwrite the thumbnail with the wrong content — skip until
        // the normal preview is back.
        if (window.__PDF_EDIT_MODE_ENABLED === true || window.__PDF_JSON_EDIT_MODE_ACTIVE === true) return;
        const pageSelector = document.getElementById('pageSel');
        if (!pageSelector) return;
        const pageNum = Math.max(1, parseInt(pageSelector.value, 10) || 1);
        const thumb = document.querySelector(`.thumb[data-page="${pageNum}"]`);
        const thumbCanvas = thumb && thumb.querySelector ? thumb.querySelector('canvas') : null;
        const layers = getCurrentPreviewVisualLayers();
        const sourceCanvas = layers.length ? layers[0].node : null;
        if (!thumbCanvas || !sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) {
          return;
        }
        // Only sync from the canvas that actually belongs to this page —
        // in continuous mode outputContainer holds many pages and mutations
        // can fire while a different page's canvas is "current".
        const ownPage = sourceCanvas.closest ? sourceCanvas.closest('.pdf-page') : null;
        if (ownPage && Number(ownPage.dataset.pageIndex) !== pageNum - 1) return;
        if (ownPage && ownPage.querySelector('.json-edit-page')) return;
        const ctx = thumbCanvas.getContext('2d');
        if (!ctx) return;
        // Keep thumbnails aligned to the real page box. Auto-cropping to
        // overlay/content bounds makes page copies look zoomed or offset.
        const crop = { left: 0, top: 0, width: sourceCanvas.width, height: sourceCanvas.height };
        const size = thumbnailDisplaySize(crop.width, crop.height, thumb);
        const displayScale = size.scale;
        const displayWidth = size.width;
        const displayHeight = size.height;
        const pixelRatio = thumbnailPixelRatio();
        thumbCanvas.width = Math.max(1, Math.round(displayWidth * pixelRatio));
        thumbCanvas.height = Math.max(1, Math.round(displayHeight * pixelRatio));
        thumbCanvas.style.width = '100%';
        thumbCanvas.style.height = '100%';
        // Match the thumb frame to the real page aspect (the active-page sync
        // path — was leaving a landscape .canvas board in a portrait slot).
        if (thumb && thumbCanvas.width > 1 && thumbCanvas.height > 1) {
          thumb.style.aspectRatio = thumbCanvas.width + ' / ' + thumbCanvas.height;
          thumb.style.minHeight = '0';
        }
        ctx.clearRect(0, 0, thumbCanvas.width, thumbCanvas.height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        layers.forEach((layer) => {
          if (!layer || !layer.node) return;
          if (layer.kind !== 'canvas') return;
          ctx.drawImage(
            layer.node,
            0,
            0,
            layer.node.width,
            layer.node.height,
            (layer.left - crop.left) * displayScale * pixelRatio,
            (layer.top - crop.top) * displayScale * pixelRatio,
            layer.width * displayScale * pixelRatio,
            layer.height * displayScale * pixelRatio
          );
        });
        for (const layer of layers) {
          if (!layer || layer.kind !== 'svg' || !layer.node) continue;
          await drawSvgPreviewLayer(
            ctx,
            layer.node,
            (layer.left - crop.left) * displayScale * pixelRatio,
            (layer.top - crop.top) * displayScale * pixelRatio,
            layer.width * displayScale * pixelRatio,
            layer.height * displayScale * pixelRatio
          );
        }
        thumbCanvas.dataset.rendered = '1';
        __thumbTouch(thumbCanvas);
      }

      window.__pdfInvalidateThumbnails = function(pageNumber) {
        const targets = pageNumber
          ? Array.from(document.querySelectorAll(`.thumb[data-page="${Math.max(1, parseInt(pageNumber, 10) || 1)}"]`))
          : Array.from(document.querySelectorAll('.thumb'));
        // Only RE-QUEUE renders for thumbs near the rail viewport. The no-arg
        // (invalidate everything) form used to queue EVERY page's thumbnail —
        // on a 1826-page doc that flooded the FIFO with 1800+ renders (minutes
        // of background churn; anything queued after sat unrendered behind
        // them). Off-rail thumbs only need their state reset — the
        // IntersectionObserver re-queues them the moment they scroll in.
        const railHost = document.getElementById('pageThumbs');
        let railRect = null;
        try {
          let el = railHost;
          while (el && el !== document.body) {
            if (el.scrollHeight > el.clientHeight + 4) break;
            el = el.parentElement;
          }
          if (el) railRect = el.getBoundingClientRect();
        } catch (_) {}
        const NEAR_PX = 300; // match the observer's rootMargin
        targets.forEach((thumb) => {
          const canvas = thumb && thumb.querySelector ? thumb.querySelector('canvas') : null;
          const pageNum = Math.max(1, parseInt(thumb && thumb.dataset && thumb.dataset.page, 10) || 1);
          if (!canvas) return;
          canvas.dataset.rendered = '0';
          canvas.width = 1;
          canvas.height = 1;
          let near = true;
          if (railRect && thumb.getBoundingClientRect) {
            const r = thumb.getBoundingClientRect();
            near = r.bottom > railRect.top - NEAR_PX && r.top < railRect.bottom + NEAR_PX;
          }
          if (near && !window.__thumbRenderQueue.has(canvas)) queueThumbnailPreview(pageNum, canvas);
        });
      };

      let thumbnailSyncRaf = 0;
      function queueCurrentThumbnailSync() {
        if (thumbnailSyncRaf) return;
        thumbnailSyncRaf = requestAnimationFrame(() => {
          thumbnailSyncRaf = 0;
          syncCurrentPageThumbnailFromCanvas();
        });
      }
      window.__queueCurrentThumbnailSync = queueCurrentThumbnailSync;

      // Hook into page change to update thumbnail active state
      document.addEventListener('DOMContentLoaded', function() {
        const pageSelector = document.getElementById('pageSel');
        if (pageSelector) {
          pageSelector.addEventListener('change', function() {
            const pageNum = parseInt(this.value) || 1;
            // Update thumbnails
            document.querySelectorAll('.thumb').forEach((thumb, idx) => {
              thumb.classList.toggle('active', idx === pageNum - 1);
            });
            queueCurrentThumbnailSync();
          });

          // Handle Enter key
          pageSelector.addEventListener('keypress', function(e) {
            if (e.key === 'Enter') {
              this.dispatchEvent(new Event('change'));
            }
          });
        }
      });

      // Hook into PDF load to generate thumbnails
      window.addEventListener('pdfLoaded', function(event) {
        if (event.detail && event.detail.pageCount) {
          const pageCount = event.detail.pageCount;
          generatePageThumbnails(pageCount);
          setupPageInput(pageCount);
        }
      });

      // Setup page input field after PDF loads
      window.setupPageInput = function(pageCount) {
        const pageInput = document.getElementById('pageSel');
        if (pageInput) {
          pageInput.max = pageCount;
          pageInput.value = 1;
          pageInput.disabled = false;
        }
      };

      // Also listen for page selector population as a fallback
      const observer = new MutationObserver(function(mutations) {
        mutations.forEach(function(mutation) {
          if (mutation.target.id === 'pageSel' && mutation.type === 'attributes' && mutation.attributeName === 'max') {
            const pageSelector = document.getElementById('pageSel');
            if (pageSelector && pageSelector.max > 0) {
              const pageCount = parseInt(pageSelector.max);
              generatePageThumbnails(pageCount);
              // Update file name if we have one stored
              if (window.__currentPdfFileName__) {
                updateFileNameDisplay(window.__currentPdfFileName__);
              }
            }
          }
        });
      });

      const pageSel = document.getElementById('pageSel');
      if (pageSel) {
        observer.observe(pageSel, { attributes: true });
      }

      document.addEventListener('DOMContentLoaded', function() {
        const pageCount = (typeof window.__pdfGetPageCount === 'function')
          ? Number(window.__pdfGetPageCount()) || 0
          : 0;
        if (pageCount > 0) {
          generatePageThumbnails(pageCount);
          setupPageInput(pageCount);
        }
      });

      // Also watch outputContainer for when PDF is actually rendered
      const outputObserver = new MutationObserver(function(mutations) {
        if (window.__currentPdfFileName__ && mutations.length > 0) {
          updateFileNameDisplay(window.__currentPdfFileName__);
        }
        if (mutations.length > 0) {
          queueCurrentThumbnailSync();
        }
      });

      const outputContainer = document.getElementById('outputContainer');
      if (outputContainer) {
        outputObserver.observe(outputContainer, { childList: true, subtree: true });
      }

      const swDisabled = window.__pdfDisableServiceWorker !== false;
      if ('serviceWorker' in navigator && location.protocol !== 'file:' && !swDisabled) {
        window.addEventListener('load', () => {
          navigator.serviceWorker.register('./sw.js')
            .then(reg => console.log('[SW] Registered:', reg.scope))
            .catch(err => console.warn('[SW] Registration failed:', err));
        });
      } else if (swDisabled) {
        console.log('[SW] Registration skipped (disabled)');
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.getRegistrations()
            .then(registrations => Promise.all(registrations.map(reg => reg.unregister())))
            .catch(err => console.warn('[SW] Unregister failed:', err));
        }
        if (typeof caches !== 'undefined' && caches.keys) {
          caches.keys()
            .then(names => Promise.all(names.filter(name => /^pdf-viewer-offline/.test(name)).map(name => caches.delete(name))))
            .catch(err => console.warn('[SW] Cache cleanup failed:', err));
        }
      }
