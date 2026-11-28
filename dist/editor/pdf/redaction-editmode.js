/* KeyPDF redaction — implemented THROUGH edit mode (per user design).
 * Instead of the old text-layer reconstruction (which re-typeset surviving text
 * in a fallback font and lost spacing), a redaction:
 *   1. captures a rectangle (drag an area, or select text) in PDF page space,
 *   2. on Apply, enters the JSON page editor, OMITS every glyph whose box falls
 *      inside a rectangle (the editor's line-granular splice removes exactly
 *      those glyphs and leaves every other run byte-identical), and adds a solid
 *      black box element over the region,
 *   3. saves via the editor's generatePdf and applies the bytes.
 * The content is truly removed AND surviving text keeps its original font and
 * position because the editor's rebuild is used, not a bespoke one. */
(function () {
  if (typeof window === 'undefined' || window.__pdfRedactionEditMode) return;

  // `applied` accumulates every redaction box region for the CURRENT document.
  // The editor's generatePdf regenerates page content from its text/image model
  // and drops our appended vector boxes, so each apply must re-bake the WHOLE set
  // (previous boxes + new). Reset when a different document loads.
  var STATE = {
    mode: null,
    pending: [],
    drag: null,
    applied: [],
    searching: false,
    searchQuery: '',
    searchHits: [],
    searchIndex: -1
  };
  window.addEventListener('pdfLoaded', function () {
    STATE.applied = [];
    clearRedactionSearch();
    syncApplyButton();
  });

  function ensureStyles() {
    if (document.getElementById('kp-redact-styles')) return;
    var st = document.createElement('style'); st.id = 'kp-redact-styles';
    st.textContent =
      'html.kp-redact-area .pdf-page, html.kp-redact-area .pdf-page *{cursor:crosshair!important;}' +
      '.kp-redact-pending{position:absolute;background:#000;box-shadow:0 0 0 1.5px #ef4444;z-index:20;pointer-events:auto;cursor:pointer;}' +
      '.kp-redact-pending:hover{box-shadow:0 0 0 2px #ef4444, inset 0 0 0 2px #fff;}' +
      '.kp-redact-rubber{position:fixed;background:rgba(0,0,0,.4);border:1.5px solid #ef4444;z-index:100050;pointer-events:none;}';
    document.head.appendChild(st);
  }

  function pageAt(x, y) {
    var el = document.elementFromPoint(x, y);
    return el && el.closest ? el.closest('.pdf-page') : null;
  }
  function pageMainCanvas(pageEl) {
    return pageEl && pageEl.querySelector
      ? (pageEl.querySelector('canvas.pdf-main-canvas') || pageEl.querySelector('canvas'))
      : null;
  }
  function pageIndexOf(pageEl) {
    var i = pageEl && pageEl.dataset ? Number(pageEl.dataset.pageIndex) : NaN;
    return Number.isFinite(i) ? i : (Number(window.__currentPageIndex) || 0);
  }
  function pageElementFor(pageIndex) {
    return document.querySelector('.pdf-page[data-page-index="' + pageIndex + '"]') || null;
  }
  // Screen rect → PDF page rect (bottom-left origin, points).
  function screenToPdfRect(pageEl, sLeft, sTop, sW, sH) {
    var canvas = pageMainCanvas(pageEl); if (!canvas) return null;
    var r = canvas.getBoundingClientRect();
    var pw = parseFloat(canvas.style.width) || canvas.width || r.width;
    var ph = parseFloat(canvas.style.height) || canvas.height || r.height;
    var scx = r.width / pw, scy = r.height / ph;
    var x0 = (sLeft - r.left) / scx;
    var topPt = (sTop - r.top) / scy;
    var w = sW / scx, h = sH / scy;
    return { x0: x0, y0: ph - (topPt + h), x1: x0 + w, y1: ph - topPt, pageW: pw, pageH: ph };
  }

  function samePendingRect(pageIndex, pdfRect) {
    return STATE.pending.some(function (entry) {
      if (entry.pageIndex !== pageIndex) return false;
      var a = entry.rect;
      var overlapW = Math.max(0, Math.min(a.x1, pdfRect.x1) - Math.max(a.x0, pdfRect.x0));
      var overlapH = Math.max(0, Math.min(a.y1, pdfRect.y1) - Math.max(a.y0, pdfRect.y0));
      var minArea = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (pdfRect.x1 - pdfRect.x0) * (pdfRect.y1 - pdfRect.y0));
      return minArea > 0 && overlapW * overlapH / minArea >= 0.72;
    });
  }
  function addPending(pageEl, pdfRect, explicitPageIndex, matchText) {
    if (!pdfRect) return;
    // A degenerate rect is normally garbage — BUT a search highlight sometimes
    // returns a near-zero-width rect for a real match. When it carries the match
    // text, keep it: redactRun binds it to the element by text and computes the
    // real cover box, so the redaction still happens (and is boxed correctly).
    if (!matchText && (pdfRect.x1 - pdfRect.x0 < 2 || pdfRect.y1 - pdfRect.y0 < 2)) return;
    var pageIndex = Number.isFinite(Number(explicitPageIndex)) ? Number(explicitPageIndex) : pageIndexOf(pageEl);
    if (samePendingRect(pageIndex, pdfRect)) return false;
    pageEl = pageEl || pageElementFor(pageIndex);
    var entry = { pageEl: pageEl, pageIndex: pageIndex, rect: pdfRect, matchText: matchText || null };
    STATE.pending.push(entry);
    var d = pageEl ? drawPendingOverlay(pageEl, pdfRect) : null;
    if (d) { entry.__overlay = d; d.__pendingEntry = entry; }
    syncApplyButton();
    return true;
  }
  // Remove one pending redaction (click a box to cancel just that one).
  function removePending(entry) {
    var i = STATE.pending.indexOf(entry);
    if (i >= 0) STATE.pending.splice(i, 1);
    if (entry && entry.__overlay) entry.__overlay.remove();
    syncApplyButton();
  }
  // Cancel ALL pending redactions before applying.
  function cancelPending() {
    STATE.pending = []; clearOverlays(); syncApplyButton();
  }
  // Persistent overlay so the user sees the pending redaction. The overlay is a
  // child of the .pdf-page and positioned from the PDF rect every time (stored on
  // the node), so it re-lays-out correctly after zoom or scroll.
  function positionOverlay(d) {
    var pageEl = d.__page, pdfRect = d.__pdf;
    var canvas = pageMainCanvas(pageEl); if (!canvas) return;
    var cr = canvas.getBoundingClientRect(), pr = pageEl.getBoundingClientRect();
    var ph = parseFloat(canvas.style.height) || canvas.height;
    var pw = parseFloat(canvas.style.width) || canvas.width;
    // The page stack (#outputContainer, an ancestor) carries the zoom via
    // `transform: scale(S)`, so this overlay — a child of .pdf-page — is ALREADY
    // scaled by the browser. Position it in the page's UNSCALED/logical space
    // (canvas.style.width == page points, so PDF points map 1:1) and let the
    // ancestor transform do the zoom. getBoundingClientRect is post-transform, so
    // divide the canvas offset by S to get back to logical px (translate cancels
    // in the difference). Multiplying by S here (as before) double-scaled it.
    var S = pw ? (cr.width / pw) : 1;
    if (!(S > 0)) S = 1;
    var offX = (cr.left - pr.left) / S;
    var offY = (cr.top - pr.top) / S;
    d.style.left = (offX + pdfRect.x0) + 'px';
    d.style.top = (offY + (ph - pdfRect.y1)) + 'px';
    d.style.width = (pdfRect.x1 - pdfRect.x0) + 'px';
    d.style.height = (pdfRect.y1 - pdfRect.y0) + 'px';
  }
  function drawPendingOverlay(pageEl, pdfRect) {
    if (getComputedStyle(pageEl).position === 'static') pageEl.style.position = 'relative';
    var d = document.createElement('div'); d.className = 'kp-redact-pending';
    d.__page = pageEl; d.__pdf = pdfRect;
    d.title = 'Click to remove this redaction (Esc clears all)';
    d.addEventListener('pointerdown', function (e) {
      e.preventDefault(); e.stopPropagation();
      if (d.__pendingEntry) removePending(d.__pendingEntry);
    }, true);
    pageEl.appendChild(d);
    positionOverlay(d);
    return d;
  }
  function repositionAllOverlays() {
    STATE.pending.forEach(function (entry) {
      if (entry.__overlay && entry.__overlay.isConnected) return;
      var pageEl = pageElementFor(entry.pageIndex);
      if (!pageEl) return;
      entry.pageEl = pageEl;
      var overlay = drawPendingOverlay(pageEl, entry.rect);
      if (overlay) { entry.__overlay = overlay; overlay.__pendingEntry = entry; }
    });
    Array.prototype.slice.call(document.querySelectorAll('.kp-redact-pending')).forEach(positionOverlay);
  }
  function clearOverlays() {
    Array.prototype.slice.call(document.querySelectorAll('.kp-redact-pending')).forEach(function (n) { n.remove(); });
  }
  // Keep overlays glued to the content through zoom/scroll/resize.
  window.addEventListener('scroll', repositionAllOverlays, true);
  window.addEventListener('resize', repositionAllOverlays);
  setInterval(function () { if (document.querySelector('.kp-redact-pending')) repositionAllOverlays(); }, 400);

  // Seamless re-render: entering redact mode / applying re-renders the page,
  // which briefly clears it to a "Reloading…" placeholder (a visible flash).
  // Freeze a snapshot of each visible page ON TOP (fixed-position, so the
  // page's innerHTML reset underneath can't remove it), re-render underneath,
  // then drop the snapshot once the new canvas has painted → no flash.
  // paintPending: also draw the pending redaction regions (black) onto each
  // snapshot, so the frozen view already shows the boxes — the whole apply then
  // happens invisibly behind it (edit-mode entry shows a text-free background;
  // without this the user briefly sees "text gone, only image").
  function freezeVisiblePages(paintPending) {
    var overlays = [];
    Array.prototype.forEach.call(document.querySelectorAll('.pdf-page'), function (pg) {
      var canvas = pg.querySelector('canvas'); if (!canvas || !canvas.width || !canvas.height) return;
      var r = pg.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight || r.width < 2 || r.height < 2) return;
      // Clone the WHOLE page DOM: in redact-text mode the text is drawn as SVG,
      // not on the main canvas, so a canvas-only snapshot would drop it ("text
      // disappears" mid-apply). cloneNode deep-copies the SVG text; canvas
      // content isn't cloned, so copy each canvas's pixels across. Appended as a
      // sibling in the same (zoom-transformed) container at the page's layout
      // offset, so it overlays 1:1 at any zoom.
      var clone;
      try {
        clone = pg.cloneNode(true);
        var src = pg.querySelectorAll('canvas'), dst = clone.querySelectorAll('canvas');
        for (var i = 0; i < src.length && i < dst.length; i++) {
          try { dst[i].width = src[i].width; dst[i].height = src[i].height; dst[i].getContext('2d').drawImage(src[i], 0, 0); } catch (_) {}
        }
        if (paintPending && dst.length) {
          var main = dst[0];
          var pw = parseFloat(canvas.style.width) || canvas.width;
          var ph = parseFloat(canvas.style.height) || canvas.height;
          var sx = main.width / pw, sy = main.height / ph;
          var mctx = main.getContext('2d'); mctx.fillStyle = '#000';
          STATE.pending.forEach(function (p) {
            if (p.pageEl !== pg) return; var rc = p.rect;
            mctx.fillRect(rc.x0 * sx, (ph - rc.y1) * sy, (rc.x1 - rc.x0) * sx, (rc.y1 - rc.y0) * sy);
          });
        }
      } catch (_) { return; }
      clone.classList.add('kp-redact-freeze');
      ['id', 'data-page-index', 'data-page-key', 'data-render-state'].forEach(function (a) { clone.removeAttribute(a); });
      clone.style.position = 'absolute';
      clone.style.left = pg.offsetLeft + 'px';
      clone.style.top = pg.offsetTop + 'px';
      clone.style.margin = '0';
      clone.style.zIndex = '99998';
      clone.style.pointerEvents = 'none';
      (pg.parentNode || document.body).insertBefore(clone, pg.nextSibling);
      overlays.push(clone);
    });
    return function () { overlays.forEach(function (o) { o.remove(); }); };
  }
  // Wait until the visible pages have a freshly rendered canvas (or a ceiling),
  // then a paint frame — so a frozen snapshot is only removed once the new view
  // is actually on screen.
  async function waitForRendered() {
    for (var i = 0; i < 40; i++) {
      var pending = false;
      Array.prototype.forEach.call(document.querySelectorAll('.pdf-page'), function (pg) {
        var r = pg.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight) return;
        if (pg.dataset && pg.dataset.renderState && pg.dataset.renderState !== 'rendered') pending = true;
        else if (!pg.querySelector('canvas')) pending = true;
      });
      if (!pending) break;
      await new Promise(function (res) { setTimeout(res, 50); });
    }
    await new Promise(function (res) { requestAnimationFrame(function () { requestAnimationFrame(res); }); });
  }
  async function seamlessRerender() {
    if (typeof window.__pdfRerenderForEditModeChange !== 'function') return;
    var unfreeze = freezeVisiblePages(false);
    try { await window.__pdfRerenderForEditModeChange(); } catch (_) {}
    await waitForRendered();
    unfreeze();
  }

  // Merge same-line, adjacent redaction rectangles into ONE continuous bar, so
  // removing a run of characters (or several words) never leaves a barcode of
  // thin boxes with gaps between them. Boxes on different lines stay separate;
  // boxes with a large horizontal gap (a deliberately separate redaction) stay
  // separate too.
  function mergeBoxes(boxes) {
    if (!boxes || boxes.length <= 1) return boxes ? boxes.slice() : [];
    var sorted = boxes.map(function (b) { return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }; })
      .sort(function (a, b) { return (a.y0 + a.y1) - (b.y0 + b.y1) || a.x0 - b.x0; });
    var out = [];
    sorted.forEach(function (b) {
      var bh = b.y1 - b.y0;
      for (var i = 0; i < out.length; i++) {
        var o = out[i];
        var vOverlap = Math.min(o.y1, b.y1) - Math.max(o.y0, b.y0);
        var sameLine = vOverlap > Math.min(o.y1 - o.y0, bh) * 0.4;
        var maxGap = Math.max(o.y1 - o.y0, bh) * 0.7; // ~ a word space
        if (sameLine && b.x0 <= o.x1 + maxGap && b.x1 >= o.x0 - maxGap) {
          o.x0 = Math.min(o.x0, b.x0); o.x1 = Math.max(o.x1, b.x1);
          o.y0 = Math.min(o.y0, b.y0); o.y1 = Math.max(o.y1, b.y1);
          return;
        }
      }
      out.push(b);
    });
    return out;
  }

  // ── Area drag (capture-phase). ONLY for area mode; text mode uses selection. ──
  function onDown(e) {
    if (STATE.mode !== 'area' || e.button !== 0) return;
    // A click on an existing pending box should REMOVE it (cancel just that one),
    // not start a new drag — let the box's own handler run.
    if (e.target && e.target.classList && e.target.classList.contains('kp-redact-pending')) {
      if (e.target.__pendingEntry) { e.preventDefault(); e.stopPropagation(); removePending(e.target.__pendingEntry); }
      return;
    }
    var pageEl = pageAt(e.clientX, e.clientY);
    if (!pageEl) return;
    e.preventDefault(); e.stopPropagation();
    STATE.drag = { pageEl: pageEl, x: e.clientX, y: e.clientY };
    var rub = document.createElement('div'); rub.className = 'kp-redact-rubber'; rub.id = 'kpRedactRubber';
    rub.style.left = e.clientX + 'px'; rub.style.top = e.clientY + 'px';
    document.body.appendChild(rub);
  }
  function onMove(e) {
    if (!STATE.drag) return;
    var rub = document.getElementById('kpRedactRubber'); if (!rub) return;
    var x = Math.min(e.clientX, STATE.drag.x), y = Math.min(e.clientY, STATE.drag.y);
    rub.style.left = x + 'px'; rub.style.top = y + 'px';
    rub.style.width = Math.abs(e.clientX - STATE.drag.x) + 'px';
    rub.style.height = Math.abs(e.clientY - STATE.drag.y) + 'px';
  }
  function onUp(e) {
    if (!STATE.drag) return;
    var rub = document.getElementById('kpRedactRubber'); if (rub) rub.remove();
    var d = STATE.drag; STATE.drag = null;
    var left = Math.min(e.clientX, d.x), top = Math.min(e.clientY, d.y);
    var w = Math.abs(e.clientX - d.x), h = Math.abs(e.clientY - d.y);
    if (w < 3 || h < 3) return;
    addPending(d.pageEl, screenToPdfRect(d.pageEl, left, top, w, h));
    e.preventDefault(); e.stopPropagation();
  }
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('pointermove', onMove, true);
  document.addEventListener('pointerup', onUp, true);
  // Esc cancels pending redactions before they're applied.
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && STATE.pending.length) {
      e.preventDefault(); e.stopPropagation();
      cancelPending();
    }
  }, true);
  // Double-tap/double-click a word (in Redact Text mode) to mark just that word
  // for redaction — a quick alternative to dragging across it. The selection
  // engine selects the word on dblclick; capture it on the next tick.
  document.addEventListener('dblclick', function () {
    if (STATE.mode !== 'text') return;
    setTimeout(function () {
      var sel = window.__pdfCustomSelection;
      if (sel && Array.isArray(sel.rectsLocal) && sel.rectsLocal.length) {
        try { captureTextSelection(); } catch (_) {}
      }
    }, 10);
  }, true);

  // ── Text-selection redaction: capture the selection's line rects ──
  // rectsLocal are in the container's LOGICAL page space: points, top-left
  // origin, page height == the text-selection model's pageHeight (the SAME
  // coordinate system the JSON page editor uses, minus the y-flip). So we
  // convert straight to PDF bottom-left points — no screen-pixel round-trip
  // (that mismatch is what scattered the boxes and broke zoom).
  function pageHeightPoints(container, pageEl) {
    var model = container && container.__pdfTextSelectionModel;
    if (model && Number.isFinite(model.pageHeight) && model.pageHeight > 0) return model.pageHeight;
    if (container && container.dataset && parseFloat(container.dataset.pageHeight) > 0) return parseFloat(container.dataset.pageHeight);
    var canvas = pageMainCanvas(pageEl);
    if (canvas) return parseFloat(canvas.style.height) || canvas.height;
    return 0;
  }
  function captureTextSelection() {
    var sel = window.__pdfCustomSelection;
    var rects = (sel && Array.isArray(sel.rectsLocal)) ? sel.rectsLocal : null;
    var container = sel && sel.container;
    if (!rects || !rects.length || !container) return false;
    var pageEl = (container.closest ? container.closest('.pdf-page') : null) ||
      (container.classList && container.classList.contains('pdf-page') ? container : null);
    if (!pageEl) return false;
    var pageH = pageHeightPoints(container, pageEl);
    if (!(pageH > 0)) return false;
    // rectsLocal are already merged into contiguous per-line bands, so this is a
    // continuous bar over exactly the selected characters (no per-run barcode).
    var added = 0;
    rects.forEach(function (r) {
      var x0 = r.left, x1 = r.left + r.width;
      var yTop = r.top, yBot = r.top + r.height;
      // Pad a hair vertically so descenders/ascenders of the selected line are
      // fully covered and their glyphs get caught by the omission test.
      var pad = Math.max(1, r.height * 0.12);
      var pdfRect = { x0: x0, y0: pageH - (yBot + pad), x1: x1, y1: pageH - (yTop - pad), pageW: 0, pageH: pageH };
      addPending(pageEl, pdfRect);
      added++;
    });
    if (typeof window.__pdfClearSelectionForContainer === 'function') window.__pdfClearSelectionForContainer(container);
    syncApplyButton();
    return added > 0;
  }
  window.__pdfRedactCaptureSelection = captureTextSelection;

  function navigateRedactionSearch(delta) {
    if (!STATE.searchHits.length) return false;
    if (Number.isFinite(Number(delta)) && Number(delta) !== 0) {
      STATE.searchIndex = (STATE.searchIndex + Number(delta) + STATE.searchHits.length) % STATE.searchHits.length;
    } else if (STATE.searchIndex < 0) {
      STATE.searchIndex = 0;
    }
    var hit = STATE.searchHits[STATE.searchIndex];
    if (!hit) return false;
    if (window.__pdfSearch && typeof window.__pdfSearch.goToPage === 'function') {
      window.__pdfSearch.goToPage(hit.pageNum);
    }
    if (window.__pdfSearchHighlight && typeof window.__pdfSearchHighlight.show === 'function') {
      window.__pdfSearchHighlight.show(hit.pageIndex, STATE.searchQuery, hit.offset).catch(function () {});
    }
    syncApplyButton();
    return true;
  }

  function clearRedactionSearch(keepInput) {
    STATE.searchQuery = '';
    STATE.searchHits = [];
    STATE.searchIndex = -1;
    STATE.searching = false;
    var input = document.getElementById('redactSearchInput');
    if (input && !keepInput) input.value = '';
    if (window.__pdfSearchHighlight && typeof window.__pdfSearchHighlight.clear === 'function') {
      window.__pdfSearchHighlight.clear();
    }
    syncApplyButton();
  }

  async function searchRedactionQuery(query) {
    query = String(query || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    if (!query) { clearRedactionSearch(); return 0; }
    if (STATE.searching) return 0;
    var search = window.__pdfSearch;
    if (!search || typeof search.run !== 'function') return 0;
    STATE.searchQuery = query;
    STATE.searchHits = [];
    STATE.searchIndex = -1;
    STATE.searching = true;
    syncApplyButton();
    try {
      STATE.searchHits = await search.run(query);
      STATE.searchIndex = STATE.searchHits.length ? 0 : -1;
      if (STATE.searchHits.length) navigateRedactionSearch(0);
      return STATE.searchHits.length;
    } finally {
      STATE.searching = false;
      syncApplyButton();
    }
  }

  async function redactSearchMatches(queryOverride) {
    if (queryOverride) await searchRedactionQuery(queryOverride);
    var query = STATE.searchQuery;
    if (!query || !STATE.searchHits.length || STATE.searching) return 0;
    var highlights = window.__pdfSearchHighlight;
    if (!highlights || typeof highlights.compute !== 'function' || typeof highlights.getLayout !== 'function') return 0;
    ensureStyles();
    var added = 0;
    STATE.searching = true;
    syncApplyButton();
    try {
      var pages = Array.from(new Set(STATE.searchHits.map(function (hit) { return Number(hit.pageIndex); }).filter(Number.isFinite)));
      for (var i = 0; i < pages.length; i++) {
        var pageIndex = pages[i];
        var layout = await highlights.getLayout(pageIndex);
        var matches = await highlights.compute(pageIndex, query);
        if (!layout || !(layout.pageW > 0) || !(layout.pageH > 0)) continue;
        for (var m = 0; m < matches.length; m++) {
          var match = matches[m];
          for (var r = 0; r < match.rects.length; r++) {
            var rc = match.rects[r];
            var x0 = layout.pageW * rc.xPct / 100;
            var x1 = x0 + layout.pageW * rc.wPct / 100;
            var top = layout.pageH * rc.yPct / 100;
            var height = layout.pageH * rc.hPct / 100;
            var pad = Math.max(1, height * 0.12);
            var pdfRect = {
              x0: x0,
              y0: layout.pageH - (top + height + pad),
              x1: x1,
              y1: layout.pageH - (top - pad),
              pageW: layout.pageW,
              pageH: layout.pageH
            };
            if (addPending(pageElementFor(pageIndex), pdfRect, pageIndex, query)) added++;
          }
        }
      }
      repositionAllOverlays();
      if (window.__pdfSearchHighlight && typeof window.__pdfSearchHighlight.clear === 'function') {
        window.__pdfSearchHighlight.clear();
      }
      return added;
    } finally {
      STATE.searching = false;
      syncApplyButton();
    }
  }

  function rectsOverlap(a, gx0, gy0, gx1, gy1) {
    return gx0 < a.x1 && gx1 > a.x0 && gy0 < a.y1 && gy1 > a.y0;
  }


  function sourceGlyphWidth(el, ch) {
    var metrics = el && el.sourcePdfFontMetrics;
    var encoding = el && el.sourceEncoding;
    var map = encoding && encoding.unicodeToCodeMap;
    var code = map && Object.prototype.hasOwnProperty.call(map, ch) ? Number(map[ch]) : ch.charCodeAt(0);
    var width = Number(metrics && metrics.missingWidth);
    var widths = metrics && metrics.widths;
    var first = Number(metrics && metrics.firstChar);
    if (Array.isArray(widths) && Number.isFinite(first)) {
      var index = code - first;
      if (index >= 0 && index < widths.length && Number.isFinite(Number(widths[index]))) width = Number(widths[index]);
    } else if (widths && typeof widths === 'object' && Number.isFinite(Number(widths[code]))) {
      width = Number(widths[code]);
    }
    return Number.isFinite(width) && width > 0 ? width : 500;
  }

  // Estimate each character's page-space advance from the source font metrics,
  // then normalize the series to the run's exact captured advance. The selection
  // layer uses the same run endpoints, so testing character centres against its
  // rectangle stays stable even for proportional and subset fonts.
  function characterBoxes(el, gx0, gy0, gx1, gy1) {
    var chars = Array.from(String(el.text || ''));
    if (!chars.length) return [];
    var fs = Math.max(0.01, Number(el.fontSize) || 12);
    var charSpacing = Number(el.charSpacing) || 0;
    var wordSpacing = Number(el.wordSpacing) || 0;
    var weights = chars.map(function (ch) {
      return sourceGlyphWidth(el, ch) * fs / 1000 + charSpacing + (ch === ' ' ? wordSpacing : 0);
    });
    var total = weights.reduce(function (sum, value) { return sum + Math.max(0, value); }, 0);
    if (!(total > 0)) { weights = chars.map(function () { return 1; }); total = chars.length; }
    var scale = (gx1 - gx0) / total;
    var x = gx0;
    return weights.map(function (weight, index) {
      var next = index === weights.length - 1 ? gx1 : x + Math.max(0, weight) * scale;
      var box = { index: index, x0: x, y0: gy0, x1: next, y1: gy1 };
      x = next;
      return box;
    });
  }

  // Mark only the selected characters. The splice writer removes their glyph
  // bytes and substitutes equivalent TJ advances, so later characters retain
  // their exact position without re-typesetting the surviving run.
  // Sum the run's per-character advances from the source font metrics. Used when
  // the model didn't record an advanceWidth (some runs carry width 0), so the
  // run box still spans the real glyphs instead of collapsing to a few points —
  // otherwise no character centre reaches the redaction region and nothing is
  // removed (a box is drawn but the text survives).
  function metricsRunWidth(el) {
    var chars = Array.from(String(el.text || ''));
    if (!chars.length) return 0;
    var fs = Math.max(0.01, Number(el.fontSize) || 12);
    var charSpacing = Number(el.charSpacing) || 0;
    var wordSpacing = Number(el.wordSpacing) || 0;
    var total = 0;
    for (var i = 0; i < chars.length; i++) {
      total += sourceGlyphWidth(el, chars[i]) * fs / 1000 + charSpacing + (chars[i] === ' ' ? wordSpacing : 0);
    }
    return total;
  }

  function redactRun(el, regions, boxesOut) {
    var text = String(el.text || '');
    if (!text.length) return 0;
    var fs = Number(el.fontSize) || 12;
    var adv = Number(el.advanceWidth) || Number(el.sourceAdvanceWidth) || Number(el.width);
    // Some runs carry a bogus advance (0, or a normalized ~1pt value) that
    // collapses the run box so no glyph reaches the redaction region → a box is
    // drawn but the text survives. Only override when the advance is physically
    // impossible: too small to fit the run's characters (a very conservative
    // 0.15em/char floor — real text, even condensed, is ≥0.4em/char, so valid
    // advances never trip this). Then span the run from the font metrics. The
    // recorded advance is otherwise trusted (metricsRunWidth over-estimates for
    // some fonts, so it must NOT be used as a general correction).
    var charCount = Array.from(text).length;
    if (!(adv > 0) || adv < charCount * fs * 0.15) adv = metricsRunWidth(el);
    if (!(adv > 0)) adv = fs * 0.5;
    var gx0 = Number(el.x), gy0 = Number(el.y) - fs * 0.25, gx1 = gx0 + adv, gy1 = Number(el.y) + fs * 0.85;
    var runH = Math.max(1, gy1 - gy0);
    var boxes = characterBoxes(el, gx0, gy0, gx1, gy1);
    var pick = {};
    boxes.forEach(function (box) {
      var cx = (box.x0 + box.x1) / 2;
      for (var k = 0; k < regions.length; k++) {
        var r = regions[k];
        var oy = Math.min(box.y1, r.y1) - Math.max(box.y0, r.y0);
        if (cx > r.x0 && cx < r.x1 && oy > 0 && oy / runH >= 0.5) {
          pick[box.index] = 1;
          break;
        }
      }
    });
    // Text-identity redaction: for SEARCH-based redaction (regions carry the
    // searched text), redact EVERY word-bounded occurrence of that text in this
    // run — PAGE-WIDE, with no geometry gate. Searching a term in order to redact
    // it means every instance must be removed; relying on the search highlight's
    // per-occurrence rect geometry misses instances whose rect was degenerate,
    // mis-placed (baseline off), split across runs, or simply not returned. The
    // word-boundary requirement stops a short query from matching inside a larger
    // word (e.g. "here" must not hit "there"). Area-mode redaction has no
    // matchText, so it stays purely geometric (handled above).
    var lower = text.toLowerCase();
    var isWordChar = function (ch) { return !!ch && /[A-Za-z0-9]/.test(ch); };
    var seenMt = {};
    regions.forEach(function (r) {
      if (!r || !r.__matchText) return;
      var mt = String(r.__matchText).toLowerCase().trim();
      if (!mt || seenMt[mt]) return;
      seenMt[mt] = 1;
      var from = 0, idx;
      while ((idx = lower.indexOf(mt, from)) >= 0) {
        var before = idx > 0 ? lower.charAt(idx - 1) : '';
        var after = (idx + mt.length) < lower.length ? lower.charAt(idx + mt.length) : '';
        if (!(isWordChar(before) && isWordChar(mt.charAt(0))) && !(isWordChar(after) && isWordChar(mt.charAt(mt.length - 1)))) {
          for (var c = idx; c < idx + mt.length && c < boxes.length; c++) pick[c] = 1;
        }
        from = idx + Math.max(1, mt.length);
      }
    });
    var selected = Object.keys(pick).map(Number).sort(function (a, b) { return a - b; });
    if (!selected.length) return 0;
    // Cover box = the ACTUAL bounding box of the selected characters, so the black
    // box lands on the redacted text even when the search rect was degenerate or
    // its coordinates were off. mergeBoxes later fuses same-line boxes.
    var selBoxes = selected.map(function (i) { return boxes[i]; }).filter(Boolean);
    if (selBoxes.length) {
      var bx0 = Math.min.apply(null, selBoxes.map(function (b) { return b.x0; }));
      var bx1 = Math.max.apply(null, selBoxes.map(function (b) { return b.x1; }));
      boxesOut.push({ x0: bx0, y0: gy0, x1: bx1, y1: gy1 });
    }
    if (selected.length === boxes.length) {
      el.__jsonOmitted = true;
    } else {
      el.__redactedCharIndexes = selected;
    }
    return selected.length;
  }

  function loadImage(src) {
    return new Promise(function (resolve) {
      var im = new Image();
      im.crossOrigin = 'anonymous';
      im.onload = function () { resolve(im); };
      im.onerror = function () { resolve(null); };
      im.src = src;
    });
  }
  function dataUrlToBytes(durl) {
    var i = durl.indexOf(',');
    var bin = atob(durl.slice(i + 1));
    var out = new Uint8Array(bin.length);
    for (var j = 0; j < bin.length; j++) out[j] = bin.charCodeAt(j);
    return out;
  }
  // Capture, for each image on the page, its FULL decoded bitmap (as a
  // self-contained dataURL — the model's blob URL may be revoked once we leave
  // edit mode) plus the redaction regions in PDF page space. The actual
  // region→pixel mapping (which needs the image's real placement matrix / clip /
  // flip) happens in __pdfBakeRedactionImagePatches, where the content stream is
  // available. Blacking here with the model's simplified geometry mis-placed the
  // patch on clipped/flipped images (two-box bug) and could black the WRONG
  // pixels — a redaction must never do that.
  async function collectImageRedactions(model, regions, pageIndex) {
    var out = [];
    var seen = {};
    var imgs = (model.page.elements || []).filter(function (e) {
      return e && e.type === 'image' && (e.imageUrl || e.data) && e.sourceXObject;
    });
    var pageRegions = regions.map(function (r) { return { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }; });
    for (var i = 0; i < imgs.length; i++) {
      var el = imgs[i];
      var rn = String(el.sourceXObject);
      if (seen[rn]) continue; seen[rn] = true;
      var img = await loadImage(el.imageUrl || el.data);
      if (!img || !img.naturalWidth) continue;
      var cv = document.createElement('canvas'); cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      cv.getContext('2d').drawImage(img, 0, 0);
      out.push({ pageIndex: pageIndex, resName: rn, dataUrl: cv.toDataURL('image/png'), regions: pageRegions });
    }
    return out;
  }

  async function apply() {
    // Fold any active text selection into a redaction first (text-redact mode).
    try { captureTextSelection(); } catch (_) {}
    if (!STATE.pending.length) return false;
    // Freeze the WHOLE operation behind a snapshot that already shows the black
    // boxes, so the user never sees the edit-mode text-free background flash
    // ("text gone, only image") mid-apply — it looks applied instantly and holds
    // steady until the real result is painted.
    var unfreeze = freezeVisiblePages(true);
    setMode(null, true); // reset mode WITHOUT its own re-render (we handle it)
    var name = window.__currentPdfFileName__ || 'redacted.pdf';
    var startPage = Number(window.__currentPageIndex) || 0;
    var pendingSnapshot = STATE.pending.slice();
    var priorApplied = STATE.applied.slice();
    try {
      var omitted = 0;
      var runBoxes = [];
      var imagePatches = [];
      var bytes = null;
      var je = null;
      var pages = Array.from(new Set(pendingSnapshot.map(function (p) { return p.pageIndex; })))
        .filter(Number.isFinite)
        .sort(function (a, b) {
          if (a === b) return 0;
          return a === startPage ? -1 : (b === startPage ? 1 : a - b);
        });

      // Build one dirty editor session per affected page. generatePdf() already
      // patches every dirty session in one writer pass, so the document is
      // reloaded only once even when search found matches on many pages.
      for (var pageCursor = 0; pageCursor < pages.length; pageCursor++) {
        var curPage = pages[pageCursor];
        if (!pageElementFor(curPage) && typeof window.__pdfGoToPageNumber === 'function') {
          window.__pdfGoToPageNumber(curPage + 1);
          for (var navWait = 0; navWait < 50; navWait++) {
            if (pageElementFor(curPage)) break;
            await new Promise(function (resolve) { setTimeout(resolve, 80); });
          }
        }
        window.__currentPageIndex = curPage;
        je = window.__pdfJsonPageEditor;
        if (!je || typeof je.enter !== 'function') throw new Error('editor unavailable');
        await je.enter();
        if (!je || !je.state || !je.state.model || Number(je.state.pageIndex) !== curPage) {
          throw new Error('editor model unavailable for page ' + (curPage + 1));
        }
        var model = je.state.model;
        var els = model.page.elements || [];
        var regions = pendingSnapshot.filter(function (p) { return p.pageIndex === curPage; }).map(function (p) {
          // Carry the matched search text so redactRun can bind a region to the
          // model element by TEXT IDENTITY when their coordinates disagree (e.g. a
          // search-highlight baseline that sits a line off from the model element).
          return p.matchText ? Object.assign({ __matchText: p.matchText }, p.rect) : p.rect;
        });
        var pageRunBoxes = [];
        els.slice().forEach(function (el) {
          if (!el || el.type !== 'text' || el.__jsonOmitted) return;
          omitted += redactRun(el, regions, pageRunBoxes);
        });
        pageRunBoxes.forEach(function (rect) { runBoxes.push({ pageIndex: curPage, rect: rect }); });
        try {
          var pageImagePatches = await collectImageRedactions(model, regions, curPage);
          imagePatches.push.apply(imagePatches, pageImagePatches);
        } catch (_) {}
        je.state.dirty = true;
      }
      bytes = await je.generatePdf();
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('redaction save produced no PDF bytes');
      if (typeof je.acceptSavedPdf === 'function') { try { je.acceptSavedPdf(bytes); } catch (_) {} }
      if (typeof window.__pdfSetEditModeActive === 'function') await window.__pdfSetEditModeActive(false);
      // Apply the multi-page text removal before baking boxes; the bake looks up
      // page objects in the refreshed working document.
      if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') await window.__pdfApplyUpdatedPdfBytes(bytes, name);

      // 2) Bake a solid black box over every region (grouped by page) straight
      //    into the page CONTENT stream — a permanent filled rectangle that every
      //    renderer paints opaque (annotations render inconsistently). No
      //    reconstruct, so surviving text stays byte-identical.
      //    Accumulate this apply's regions with all PRIOR redaction boxes and
      //    re-bake the whole set: generatePdf regenerated the page content from
      //    its model and dropped earlier boxes, so re-baking restores them.
      STATE.applied = priorApplied.slice();
      pendingSnapshot.forEach(function (p) { STATE.applied.push({ pageIndex: p.pageIndex, rect: p.rect }); });
      // Expand coverage to the full box of every fully-removed run so no removed
      // glyph leaves a visible gap next to the drawn region.
      runBoxes.forEach(function (entry) { STATE.applied.push(entry); });
      var byPage = {};
      STATE.applied.forEach(function (a) { (byPage[a.pageIndex] = byPage[a.pageIndex] || []).push(a.rect); });
      // Fuse same-line adjacent boxes so the cover is a continuous bar (never a
      // barcode of thin boxes with gaps between the redacted characters).
      Object.keys(byPage).forEach(function (pi) { byPage[pi] = mergeBoxes(byPage[pi]); });
      // 1.5) SECURITY BACKSTOP: strip any text still drawn under a redaction box
      //      directly from the content stream (catches text the edit model never
      //      saw — Type3 fonts / parser gaps — where the box would otherwise cover
      //      still-recoverable text). Runs on the clean spliced content, before the
      //      opaque boxes are baked on top.
      if (typeof window.__pdfBakeRedactionTextStrip === 'function') {
        try {
          var stripped = await window.__pdfBakeRedactionTextStrip(bytes, byPage);
          if (stripped instanceof Uint8Array && stripped.length && stripped !== bytes) {
            bytes = stripped;
            if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') await window.__pdfApplyUpdatedPdfBytes(bytes, name);
            if (typeof je.acceptSavedPdf === 'function') { try { je.acceptSavedPdf(bytes); } catch (_) {} }
          }
        } catch (_) {}
      }
      if (typeof window.__pdfBakeRedactionBoxes === 'function') {
        try {
          var baked = await window.__pdfBakeRedactionBoxes(bytes, byPage);
          if (baked instanceof Uint8Array && baked.length && baked !== bytes) {
            bytes = baked;
            if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') await window.__pdfApplyUpdatedPdfBytes(bytes, name);
            if (typeof je.acceptSavedPdf === 'function') { try { je.acceptSavedPdf(bytes); } catch (_) {} }
          }
        } catch (_) {}
      }
      // 3) Physically destroy the redacted pixels inside any overlapped image.
      if (imagePatches.length && typeof window.__pdfBakeRedactionImagePatches === 'function') {
        try {
          var patched = await window.__pdfBakeRedactionImagePatches(bytes, imagePatches);
          if (patched instanceof Uint8Array && patched.length && patched !== bytes) {
            bytes = patched;
            if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') await window.__pdfApplyUpdatedPdfBytes(bytes, name);
            if (typeof je.acceptSavedPdf === 'function') { try { je.acceptSavedPdf(bytes); } catch (_) {} }
          }
        } catch (_) {}
      }
      // 4) LAST-RESORT security fallback (~0.001% of redactions): re-search the
      //    finished document for the redacted term; if any copy is STILL
      //    extractable under a box (parity-gap text the vector redaction couldn't
      //    reach), destroy the vector text on ONLY that line so it can't survive.
      if (STATE.searchQuery && typeof window.__pdfRasterizeResidualRedactions === 'function') {
        try {
          // Char boxes the VECTOR redaction actually removed text from (from the
          // edit model). The re-search text layer is cached from BEFORE redaction,
          // so it can false-"find" glyphs the splice already deleted — but those
          // spots are covered by a model char box, so the fallback skips them. Only
          // text that is genuinely still extractable and NOT model-covered
          // (Type3 / OCR / parser-gap parity text) triggers the last-resort strip.
          var coveredByPage = {};
          runBoxes.forEach(function (entry) {
            (coveredByPage[entry.pageIndex] = coveredByPage[entry.pageIndex] || []).push(entry.rect);
          });
          var hardened = await window.__pdfRasterizeResidualRedactions(bytes, STATE.searchQuery, byPage, coveredByPage);
          if (hardened instanceof Uint8Array && hardened.length && hardened !== bytes) {
            bytes = hardened;
            if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') await window.__pdfApplyUpdatedPdfBytes(bytes, name);
            if (typeof je.acceptSavedPdf === 'function') { try { je.acceptSavedPdf(bytes); } catch (_) {} }
          }
        } catch (_) {}
      }
      // Invalidate the editor's cached page sessions so a LATER entry into text
      // edit mode rebuilds the model from the redacted bytes — otherwise it
      // resumes the stale session (old un-redacted image, un-omitted text).
      if (typeof je.reset === 'function') { try { je.reset(); } catch (_) {} }
      if ((Number(window.__currentPageIndex) || 0) !== startPage && typeof window.__pdfGoToPageNumber === 'function') {
        window.__pdfGoToPageNumber(startPage + 1);
      }
      // Repaint from the new bytes (behind the freeze that's already up).
      if (typeof window.__pdfRerenderForEditModeChange === 'function') {
        try { await window.__pdfRerenderForEditModeChange(); } catch (_) {}
      }
      await waitForRendered();
      STATE.pending = []; clearOverlays(); syncApplyButton();
      console.log('[Redact] applied; glyphs removed:', omitted);
      return true;
    } catch (err) {
      console.error('[Redact] apply failed:', err);
      try { if (typeof window.__pdfSetEditModeActive === 'function') await window.__pdfSetEditModeActive(false); } catch (_) {}
      return false;
    } finally {
      // Reveal the freshly rendered (redacted) page; always run so an error
      // can't leave the snapshot stuck on screen.
      await new Promise(function (res) { requestAnimationFrame(function () { requestAnimationFrame(res); }); });
      unfreeze();
    }
  }

  function setMode(m, skipRerender) {
    STATE.mode = m;
    document.documentElement.classList.toggle('kp-redact-area', m === 'area');
    // TEXT mode = the app's real text selection. Enabling __PDF_REDACT_MODE_ENABLED
    // turns on the selection engine AND makes it call __pdfRedactFromSelection on
    // mouse-up — which we OVERRIDE to capture the selected line rects (instead of
    // the old broken rebuild). AREA mode = our own drag; we do NOT enable the old
    // area flag (that path is the buggy one).
    window.__PDF_REDACT_MODE_ENABLED = (m === 'text');
    window.__PDF_REDACT_AREA_ENABLED = false;
    if (m) {
      // Taking over from other tools: drop any selected form field / annotation
      // and turn off form-field editing so nothing stays selected in the sidebar.
      try { if (typeof window.__pdfDeselectFormField === 'function') window.__pdfDeselectFormField(); } catch (_) {}
      try { if (typeof window.__pdfClearAnnotationSelection === 'function') window.__pdfClearAnnotationSelection(); } catch (_) {}
      window.__pdfFormEditMode = false;
    }
    ensureStyles();
    syncToolButtons();
    syncApplyButton();
    if (!skipRerender && (m === 'text' || m === null)) {
      // Turn the text-selection layer on/off — seamlessly (no reload flash).
      seamlessRerender();
    }
  }
  function syncToolButtons() {
    // ALL instances: the mobile action bar duplicates these buttons earlier in
    // the DOM, so a first-match querySelector marked the hidden mobile button
    // active and the visible desktop one never highlighted.
    document.querySelectorAll('[data-pdf-action="redact-area"]').forEach(function (a) {
      a.classList.toggle('active', STATE.mode === 'area');
      a.setAttribute('aria-pressed', STATE.mode === 'area' ? 'true' : 'false');
    });
    document.querySelectorAll('[data-pdf-action="redact-mode"]').forEach(function (t) {
      t.classList.toggle('active', STATE.mode === 'text');
      t.setAttribute('aria-pressed', STATE.mode === 'text' ? 'true' : 'false');
    });
  }
  function syncApplyButton() {
    var btn = document.getElementById('redactApplyBtn');
    if (btn) {
      // Enabled when there are pending boxes OR a redact tool is active (text mode
      // captures the live selection on Apply).
      btn.disabled = STATE.pending.length === 0 && !STATE.mode;
      btn.textContent = STATE.pending.length ? ('Apply ' + STATE.pending.length + ' redaction' + (STATE.pending.length > 1 ? 's' : '')) : 'Apply redactions';
    }
    var searchGo = document.getElementById('redactSearchGo');
    var searchPrev = document.getElementById('redactSearchPrev');
    var searchNext = document.getElementById('redactSearchNext');
    var searchStage = document.getElementById('redactSearchStage');
    var searchCount = document.getElementById('redactSearchCount');
    if (searchGo) searchGo.disabled = STATE.searching;
    if (searchPrev) searchPrev.disabled = STATE.searching || !STATE.searchHits.length;
    if (searchNext) searchNext.disabled = STATE.searching || !STATE.searchHits.length;
    if (searchStage) {
      searchStage.disabled = STATE.searching || !STATE.searchHits.length;
      searchStage.textContent = STATE.searchHits.length
        ? ('Redact ' + STATE.searchHits.length + ' match' + (STATE.searchHits.length === 1 ? '' : 'es'))
        : 'Redact matches';
    }
    if (searchCount) {
      searchCount.textContent = STATE.searching
        ? 'Searching…'
        : (STATE.searchHits.length ? ((STATE.searchIndex + 1) + ' / ' + STATE.searchHits.length) : (STATE.searchQuery ? 'No matches' : ''));
    }
  }

  window.__pdfRedactionEditMode = {
    setMode: setMode,
    toggleArea: function () { setMode(STATE.mode === 'area' ? null : 'area'); },
    toggleText: function () { setMode(STATE.mode === 'text' ? null : 'text'); },
    apply: apply,
    search: searchRedactionQuery,
    nextSearchResult: navigateRedactionSearch,
    redactSearchMatches: redactSearchMatches,
    clearSearch: clearRedactionSearch,
    // Backward-compatible programmatic alias used by older callers/tests.
    searchAndRedactSelected: redactSearchMatches,
    hasPending: function () { return STATE.pending.length > 0; },
    cancel: cancelPending,
    clear: cancelPending,
    __redactRun: redactRun
  };

  // Take over the redact tool actions from the old (broken) text-layer path.
  function installOverrides() {
    window.__pdfToggleRedactAreaMode = function () { setMode(STATE.mode === 'area' ? null : 'area'); return STATE.mode === 'area'; };
    window.__pdfToggleRedactMode = function () { setMode(STATE.mode === 'text' ? null : 'text'); return STATE.mode === 'text'; };
    window.__pdfSetRedactAreaModeActive = function (a) { setMode(a ? 'area' : null); return a === true; };
    window.__pdfSetRedactModeActive = function (a) { setMode(a ? 'text' : null); return a === true; };
    // Text-select redaction: the selection engine calls this on drag-select in
    // redact mode — capture the selection rects instead of the old rebuild.
    window.__pdfRedactFromSelection = function () { return captureTextSelection(); };
  }
  installOverrides();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installOverrides);
  setTimeout(installOverrides, 1500);
})();
