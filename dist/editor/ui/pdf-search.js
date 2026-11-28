/*
 * pdf-search.js — fast full-text search across the loaded PDF.
 *
 * Reuses the viewer's existing per-page text-extraction primitives
 * (window.__pdfMainCtx) so search results match what the renderer draws,
 * including correct ToUnicode/encoding decoding for subset fonts.
 *
 * Strategy: lazy, cached, incremental. The first search streams through the
 * pages building (and caching) a normalized text string per page, yielding to
 * the event loop every CHUNK pages so the UI stays responsive and the first
 * match can be surfaced immediately. Re-searching is instant because page text
 * is cached for the lifetime of the loaded document.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  if (window.__pdfSearch && window.__pdfSearch.__installed) return;

  const FRAME_BUDGET_MS = 24; // yield to the event loop only after this much work
  const PROGRESS_MS = 120;    // throttle onProgress callbacks

  // Fast cooperative yield. setTimeout(0) is clamped to several ms per call in
  // many engines, which dominates the cost of a long scan; a MessageChannel
  // round-trip hands control back to the event loop with far less latency.
  const yieldToEventLoop = (function () {
    if (typeof MessageChannel === 'function') {
      const mc = new MessageChannel();
      let pending = null;
      mc.port1.onmessage = () => { const r = pending; pending = null; if (r) r(); };
      return function () { return new Promise((res) => { pending = res; mc.port2.postMessage(0); }); };
    }
    return function () { return new Promise((res) => setTimeout(res, 0)); };
  })();

  // pageIndex -> { display: string, hay: string }  (hay === display.toLowerCase())
  const textCache = new Map();
  let docToken = null;
  let searchSeq = 0; // bumped to cancel an in-flight search

  function ctx() { return window.__pdfMainCtx || null; }

  function pageCount() {
    const c = ctx();
    return c && Array.isArray(c.pages) ? c.pages.length : 0;
  }

  // Reset the cache when a different document is loaded.
  function ensureDocFresh() {
    const c = ctx();
    if (!c) return false;
    const token = c.loadSessionId;
    if (token !== docToken) {
      textCache.clear();
      docToken = token;
    }
    return true;
  }

  function normalizeForMatch(s) {
    return String(s == null ? '' : s)
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function getPageText(i) {
    if (textCache.has(i)) return textCache.get(i);
    const c = ctx();
    const p = c.pages[i];
    if (!p) { const empty = { display: '', hay: '' }; textCache.set(i, empty); return empty; }
    const key = `${p.num} ${p.gen}`;
    let raw = '';
    try {
      const obj = await c.getObjectByKey(key);
      const cr = await c.getPageContent(obj, false);
      const content = typeof cr === 'string' ? cr : (cr && cr.content) || '';
      let fontCache = null;
      if (typeof c.getOrBuildPageFontCache === 'function') {
        try { fontCache = await c.getOrBuildPageFontCache(obj, key, content); } catch (_) {}
      }
      raw = c.extractTextFromContent(content, fontCache || new Map());
    } catch (_) { raw = ''; }
    const display = normalizeForMatch(raw);
    const entry = { display, hay: display.toLowerCase() };
    textCache.set(i, entry);
    return entry;
  }

  function findAll(hay, needle) {
    const offsets = [];
    if (!needle) return offsets;
    let from = 0, idx;
    while ((idx = hay.indexOf(needle, from)) !== -1) {
      offsets.push(idx);
      from = idx + needle.length;
    }
    return offsets;
  }

  function makeSnippet(display, offset, len) {
    const before = 40, after = 60;
    const start = Math.max(0, offset - before);
    const end = Math.min(display.length, offset + len + after);
    let s = display.slice(start, end);
    const rel = offset - start;
    const head = (start > 0 ? '… ' : '') + s.slice(0, rel);
    const mid = s.slice(rel, rel + len);
    const tail = s.slice(rel + len) + (end < display.length ? ' …' : '');
    return { head, mid, tail };
  }

  /*
   * Run a search. Returns a promise resolving to a flat list of matches:
   *   [{ pageIndex, pageNum, offset, snippet }]
   * Calls opts.onProgress({matches, scanned, total, done}) as it streams.
   */
  async function run(query, opts) {
    opts = opts || {};
    if (!ensureDocFresh()) return [];
    const mySeq = ++searchSeq;
    const needle = normalizeForMatch(query).toLowerCase();
    const total = pageCount();
    const matches = [];
    if (!needle || !total) {
      if (opts.onProgress) opts.onProgress({ matches, scanned: total, total, done: true });
      return matches;
    }
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let lastYield = now();
    let lastProgress = lastYield;
    for (let i = 0; i < total; i++) {
      if (mySeq !== searchSeq) return matches; // cancelled by a newer search
      const { display, hay } = await getPageText(i);
      if (hay) {
        const offsets = findAll(hay, needle);
        for (const off of offsets) {
          matches.push({
            pageIndex: i,
            pageNum: i + 1,
            offset: off,
            snippet: makeSnippet(display, off, needle.length),
          });
        }
      }
      // Time-sliced cooperative yielding: only hand control back to the event
      // loop once we've held it for FRAME_BUDGET_MS. On cached pages the whole
      // scan finishes in a couple of slices, so re-searching is ~instant.
      if (now() - lastYield >= FRAME_BUDGET_MS) {
        if (opts.onProgress && (now() - lastProgress >= PROGRESS_MS)) {
          opts.onProgress({ matches, scanned: i + 1, total, done: false });
          lastProgress = now();
        }
        await yieldToEventLoop();
        if (mySeq !== searchSeq) return matches;
        lastYield = now();
      }
    }
    if (opts.onProgress) opts.onProgress({ matches, scanned: total, total, done: true });
    return matches;
  }

  function goToPage(pageNum) {
    const c = ctx();
    if (!c) return;
    if (typeof window.__pdfGoToPageNumber === 'function'
        && typeof window.__keypdfHasCanvasDoc === 'function'
        && window.__keypdfHasCanvasDoc()) {
      window.__pdfGoToPageNumber(pageNum);
      return;
    }
    if (typeof c.goToPageNumber === 'function') { c.goToPageNumber(pageNum); return; }
    if (typeof window.__pdfGoToPageNumber === 'function') { window.__pdfGoToPageNumber(pageNum); }
  }

  // Raw (un-normalized) page text for export — keeps whatever spacing/line
  // structure the extractor produced, instead of search's collapsed single-line
  // form. Same extraction path as getPageText.
  async function getPageRawText(i) {
    const c = ctx();
    const p = c && c.pages ? c.pages[i] : null;
    if (!p) return '';
    const key = `${p.num} ${p.gen}`;
    try {
      const obj = await c.getObjectByKey(key);
      const cr = await c.getPageContent(obj, false);
      const content = typeof cr === 'string' ? cr : (cr && cr.content) || '';
      let fontCache = null;
      if (typeof c.getOrBuildPageFontCache === 'function') {
        try { fontCache = await c.getOrBuildPageFontCache(obj, key, content); } catch (_) {}
      }
      return c.extractTextFromContent(content, fontCache || new Map()) || '';
    } catch (_) { return ''; }
  }

  // Extract the whole document's text, one entry per page. Yields between pages
  // so a large PDF doesn't freeze the tab. Returns an array of page strings.
  async function extractAllText(opts) {
    opts = opts || {};
    if (!ensureDocFresh()) return [];
    const total = pageCount();
    const pagesText = [];
    for (let i = 0; i < total; i++) {
      pagesText.push(await getPageRawText(i));
      if (opts.onProgress) { try { opts.onProgress({ scanned: i + 1, total }); } catch (_) {} }
      if ((i & 3) === 3) await yieldToEventLoop();
    }
    return pagesText;
  }

  window.__pdfSearch = {
    __installed: true,
    run,
    goToPage,
    extractAllText,
    clearCache() { textCache.clear(); docToken = null; },
    _cacheSize() { return textCache.size; },
  };
})();
