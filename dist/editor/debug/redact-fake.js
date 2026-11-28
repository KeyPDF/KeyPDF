/* Debug-only visual redaction baseline.
 * It uses production search geometry but only paints opaque rectangles;
 * source text remains recoverable. This is intentionally not a secure redact.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__pdfDebugFakeRedact) return;

  function normalizeQuery(value) {
    return String(value || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  }

  function setStatus(message, isError) {
    var el = document.getElementById('dbgFakeRedactStatus');
    if (!el) return;
    el.textContent = message || '';
    el.style.color = isError ? '#ef4444' : '';
  }

  async function collectMatches(query, options) {
    options = options || {};
    query = normalizeQuery(query);
    if (!query) throw new Error('A search query is required.');
    if (!window.__pdfSearch || typeof window.__pdfSearch.run !== 'function') throw new Error('PDF search is unavailable.');
    if (!window.__pdfSearchHighlight || typeof window.__pdfSearchHighlight.compute !== 'function' ||
        typeof window.__pdfSearchHighlight.getLayout !== 'function') throw new Error('PDF search geometry is unavailable.');

    var hits = await window.__pdfSearch.run(query);
    var requestedPage = Number.isFinite(Number(options.pageIndex)) ? Number(options.pageIndex) : null;
    if (requestedPage != null) hits = hits.filter(function (hit) { return Number(hit.pageIndex) === requestedPage; });
    var pages = Array.from(new Set(hits.map(function (hit) { return Number(hit.pageIndex); }).filter(Number.isFinite)));
    var byPage = {};
    var rectangles = 0;
    for (var i = 0; i < pages.length; i++) {
      var pageIndex = pages[i];
      var layout = await window.__pdfSearchHighlight.getLayout(pageIndex);
      var matches = await window.__pdfSearchHighlight.compute(pageIndex, query);
      if (!layout || !(layout.pageW > 0) || !(layout.pageH > 0)) continue;
      if (Number.isFinite(Number(options.matchIndex))) {
        var wanted = Number(options.matchIndex);
        matches = matches.filter(function (_, index) { return index === wanted; });
      }
      byPage[pageIndex] = [];
      for (var m = 0; m < matches.length; m++) {
        for (var r = 0; r < matches[m].rects.length; r++) {
          var rc = matches[m].rects[r];
          var x0 = layout.pageW * rc.xPct / 100;
          var x1 = x0 + layout.pageW * rc.wPct / 100;
          var top = layout.pageH * rc.yPct / 100;
          var height = layout.pageH * rc.hPct / 100;
          var pad = Math.max(1, height * 0.12);
          byPage[pageIndex].push({
            x0: x0,
            y0: layout.pageH - (top + height + pad),
            x1: x1,
            y1: layout.pageH - (top - pad),
            pageW: layout.pageW,
            pageH: layout.pageH
          });
          rectangles++;
        }
      }
      if (!byPage[pageIndex].length) delete byPage[pageIndex];
    }
    return { query: query, hits: hits, byPage: byPage, rectangles: rectangles };
  }

  async function saveMatches(query, options) {
    options = options || {};
    var source = options.bytes instanceof Uint8Array ? options.bytes : window.__pdfFileBytes;
    if (!(source instanceof Uint8Array) || !source.length) throw new Error('No PDF is loaded.');
    if (typeof window.__pdfBakeRedactionBoxes !== 'function') throw new Error('Redaction box writer is unavailable.');
    setStatus('Building fake redaction…');
    var found = await collectMatches(query, options);
    if (!found.rectangles) throw new Error('No matches found for "' + found.query + '".');
    // Route the unchanged affected pages through the edit/save model first.
    // This makes the fake baseline answer the intended question: what would the
    // editor save if it kept all text and merely painted black boxes above it?
    if (options.throughEditor !== false && window.__pdfJsonPageEditor &&
        typeof window.__pdfJsonPageEditor.enter === 'function') {
      var editor = window.__pdfJsonPageEditor;
      var startPage = Number(window.__currentPageIndex) || 0;
      var pageIndexes = Object.keys(found.byPage).map(Number).filter(Number.isFinite);
      for (var p = 0; p < pageIndexes.length; p++) {
        window.__currentPageIndex = pageIndexes[p];
        await editor.enter();
        if (!editor.state || Number(editor.state.pageIndex) !== pageIndexes[p]) {
          throw new Error('Could not prepare fake edit model for page ' + (pageIndexes[p] + 1) + '.');
        }
        editor.state.dirty = true;
      }
      source = await editor.generatePdf();
      if (typeof editor.acceptSavedPdf === 'function') editor.acceptSavedPdf(source);
      if (typeof editor.exit === 'function') editor.exit();
      window.__PDF_EDIT_MODE_ENABLED = false;
      window.__currentPageIndex = startPage;
    }
    var bytes = await window.__pdfBakeRedactionBoxes(source, found.byPage);
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('Fake redaction save produced no PDF bytes.');
    if (options.apply !== false && typeof window.__pdfApplyUpdatedPdfBytes === 'function') {
      await window.__pdfApplyUpdatedPdfBytes(bytes, 'fake-redacted.pdf');
    }
    setStatus(found.rectangles + ' fake box' + (found.rectangles === 1 ? '' : 'es') + ' saved');
    return {
      bytes: bytes,
      query: found.query,
      matches: found.hits.length,
      rectangles: found.rectangles,
      byPage: found.byPage
    };
  }

  window.__pdfDebugFakeRedact = { collectMatches: collectMatches, saveMatches: saveMatches };

  function syncButton() {
    var button = document.getElementById('dbgFakeRedactBtn');
    if (button) button.disabled = !(window.__pdfFileBytes instanceof Uint8Array && window.__pdfFileBytes.length);
  }
  window.addEventListener('pdfLoaded', syncButton);
  document.addEventListener('DOMContentLoaded', function () {
    var button = document.getElementById('dbgFakeRedactBtn');
    if (button) button.addEventListener('click', async function () {
      var query = window.prompt('Text to cover with fake redaction:', 'Lorem ipsum');
      if (!normalizeQuery(query)) return;
      button.disabled = true;
      try {
        await saveMatches(query, { apply: true });
      } catch (err) {
        setStatus(err && err.message ? err.message : String(err), true);
        console.error('[FakeRedact]', err);
      } finally {
        syncButton();
      }
    });
    syncButton();
  });
})();
