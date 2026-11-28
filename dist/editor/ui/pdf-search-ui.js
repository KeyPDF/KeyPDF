/*
 * pdf-search-ui.js — search bar + results panel for the PDF viewer.
 * Drives window.__pdfSearch (the indexing engine). Self-contained: injects
 * its own styles and DOM, hooks a header button + Ctrl+F.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.__pdfSearchUI && window.__pdfSearchUI.__installed) return;

  let bar, input, countEl, resultsEl, prevBtn, nextBtn;
  let matches = [];
  let current = -1;
  let debounceTimer = null;
  let activeRunId = 0;
  let lastQuery = '';

  function injectStyles() {
    if (document.getElementById('pdfSearchStyles')) return;
    const css = `
.pdf-search-bar{position:fixed;top:58px;right:18px;z-index:9999;display:flex;flex-direction:column;
  width:360px;max-width:calc(100vw - 32px);background:var(--panel,#fff);color:var(--ink,#111);
  border:1px solid var(--line,#d8dde6);border-radius:10px;box-shadow:0 10px 34px rgba(0,0,0,.18);
  font:13px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow:hidden}
.pdf-search-bar[hidden]{display:none}
.pdf-search-row{display:flex;align-items:center;gap:6px;padding:8px 10px}
.pdf-search-row svg{width:16px;height:16px;flex:0 0 auto;opacity:.6}
.pdf-search-bar input{flex:1 1 auto;min-width:0;border:none;outline:none;background:transparent;
  font:inherit;color:inherit;padding:4px 2px}
.pdf-search-count{flex:0 0 auto;font-size:11px;opacity:.65;white-space:nowrap;min-width:54px;text-align:right}
.pdf-search-btn{flex:0 0 auto;width:26px;height:26px;display:flex;align-items:center;justify-content:center;
  border:1px solid transparent;border-radius:6px;background:transparent;cursor:pointer;color:inherit;font-size:13px}
.pdf-search-btn:hover{background:var(--hover,#f1f3f7)}
.pdf-search-btn:disabled{opacity:.35;cursor:default}
.pdf-search-results{max-height:340px;overflow:auto;border-top:1px solid var(--line,#e3e7ee);display:none}
.pdf-search-results.has-items{display:block}
.pdf-search-item{display:block;width:100%;text-align:left;border:none;background:transparent;cursor:pointer;
  padding:7px 10px;border-bottom:1px solid var(--line,#eef1f5);color:inherit;font:inherit}
.pdf-search-item:hover{background:var(--hover,#f1f3f7)}
.pdf-search-item.active{background:rgba(59,130,246,.16)}
.pdf-search-item .pg{font-size:11px;opacity:.6;margin-bottom:2px}
.pdf-search-item .sn{font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pdf-search-item .sn mark{background:#ffe58a;color:inherit;border-radius:2px;padding:0 1px}
html.theme-dark .pdf-search-bar{background:#1f2430;color:#e7ebf2;border-color:#333a4a}
html.theme-dark .pdf-search-btn:hover,html.theme-dark .pdf-search-item:hover{background:#2a3140}
html.theme-dark .pdf-search-item.active{background:rgba(59,130,246,.28)}
html.theme-dark .pdf-search-item .sn mark{background:#b8860b;color:#fff}
.pdf-search-empty{padding:10px;font-size:12px;opacity:.6}`;
    const style = document.createElement('style');
    style.id = 'pdfSearchStyles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  function build() {
    if (bar) return;
    injectStyles();
    bar = document.createElement('div');
    bar.id = 'pdfSearchBar';
    bar.className = 'pdf-search-bar';
    bar.hidden = true;
    bar.innerHTML = `
      <div class="pdf-search-row">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
        <input id="pdfSearchInput" type="text" placeholder="Find…" autocomplete="off" spellcheck="false" />
        <span id="pdfSearchCount" class="pdf-search-count"></span>
        <button id="pdfSearchPrev" class="pdf-search-btn" title="Previous match (Shift+Enter)" disabled>&#9650;</button>
        <button id="pdfSearchNext" class="pdf-search-btn" title="Next match (Enter)" disabled>&#9660;</button>
        <button id="pdfSearchClose" class="pdf-search-btn" title="Close (Esc)">&#10005;</button>
      </div>
      <div id="pdfSearchResults" class="pdf-search-results"></div>`;
    document.body.appendChild(bar);
    input = bar.querySelector('#pdfSearchInput');
    countEl = bar.querySelector('#pdfSearchCount');
    resultsEl = bar.querySelector('#pdfSearchResults');
    prevBtn = bar.querySelector('#pdfSearchPrev');
    nextBtn = bar.querySelector('#pdfSearchNext');

    input.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(doSearch, 160);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.shiftKey ? gotoRelative(-1) : gotoRelative(1); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    prevBtn.addEventListener('click', () => gotoRelative(-1));
    nextBtn.addEventListener('click', () => gotoRelative(1));
    bar.querySelector('#pdfSearchClose').addEventListener('click', close);
  }

  function setCount(text) { if (countEl) countEl.textContent = text; }

  function renderResults() {
    if (!resultsEl) return;
    if (!matches.length) {
      resultsEl.className = 'pdf-search-results';
      resultsEl.innerHTML = '';
      return;
    }
    const frag = document.createDocumentFragment();
    matches.forEach((m, i) => {
      const btn = document.createElement('button');
      btn.className = 'pdf-search-item' + (i === current ? ' active' : '');
      btn.dataset.idx = String(i);
      const pg = document.createElement('div');
      pg.className = 'pg';
      pg.textContent = m.__overlay ? m.sectionLabel : 'Page ' + m.pageNum;
      const sn = document.createElement('div');
      sn.className = 'sn';
      sn.appendChild(document.createTextNode(m.snippet.head));
      const mk = document.createElement('mark');
      mk.textContent = m.snippet.mid;
      sn.appendChild(mk);
      sn.appendChild(document.createTextNode(m.snippet.tail));
      btn.appendChild(pg);
      btn.appendChild(sn);
      btn.addEventListener('click', () => { current = i; navigateCurrent(); updateActive(); });
      frag.appendChild(btn);
    });
    resultsEl.className = 'pdf-search-results has-items';
    resultsEl.innerHTML = '';
    resultsEl.appendChild(frag);
  }

  function updateActive() {
    if (!resultsEl) return;
    resultsEl.querySelectorAll('.pdf-search-item').forEach((el) => {
      const on = Number(el.dataset.idx) === current;
      el.classList.toggle('active', on);
      if (on) el.scrollIntoView({ block: 'nearest' });
    });
    updateCountLabel(false);
  }

  function updateCountLabel(searching) {
    if (!matches.length) { setCount(searching ? 'searching…' : (lastQuery ? 'no matches' : '')); return; }
    const pos = current >= 0 ? (current + 1) + '/' : '';
    setCount(pos + matches.length + (searching ? '…' : ''));
  }

  // ── Landing-page (start/welcome overlay) find ──────────────────────────
  // With no document open the bar searches the overlay's own text. Matches
  // carry a live Range; navigation selects it (native highlight) and scrolls
  // it into view inside the overlay's scroll container.
  function overlayRoot() {
    const el = document.getElementById('startPage') || document.getElementById('welcomeScreen');
    return el && !el.classList.contains('hidden') && !el.hidden ? el : null;
  }

  function overlaySectionLabel(node) {
    const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    const sec = el && el.closest && el.closest('section');
    const h = sec && sec.querySelector('h2');
    return (h && h.textContent.trim()) || 'This page';
  }

  function collectOverlayMatches(root, needle) {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = n.parentElement;
        if (!p || p.closest('script,style,noscript')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    while ((node = walker.nextNode()) && out.length < 200) {
      const text = node.nodeValue;
      const hay = text.toLowerCase();
      let from = 0, idx;
      while ((idx = hay.indexOf(needle, from)) !== -1 && out.length < 200) {
        from = idx + needle.length;
        const range = document.createRange();
        try { range.setStart(node, idx); range.setEnd(node, idx + needle.length); } catch (_) { continue; }
        if (!range.getClientRects().length) continue; // invisible text
        const s = Math.max(0, idx - 40), e = Math.min(text.length, idx + needle.length + 60);
        out.push({
          __overlay: true,
          range,
          sectionLabel: overlaySectionLabel(node),
          snippet: {
            head: (s > 0 ? '… ' : '') + text.slice(s, idx),
            mid: text.slice(idx, idx + needle.length),
            tail: text.slice(idx + needle.length, e) + (e < text.length ? ' …' : ''),
          },
        });
      }
    }
    return out;
  }

  function navigateOverlayMatch(m) {
    try {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(m.range.cloneRange());
    } catch (_) {}
    const el = m.range.startContainer.parentElement;
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  function clearOverlaySelection() {
    if (matches.length && matches[0] && matches[0].__overlay) {
      try { window.getSelection().removeAllRanges(); } catch (_) {}
    }
  }

  function navigateCurrent() {
    const m = matches[current];
    if (!m) return;
    if (m.__overlay) { navigateOverlayMatch(m); return; }
    if (!window.__pdfSearch) return;
    window.__pdfSearch.goToPage(m.pageNum);
    paintHighlight(m);
  }

  function paintHighlight(m) {
    if (!m || !window.__pdfSearchHighlight) return;
    // Highlight every occurrence on the match's page, emphasizing this one.
    window.__pdfSearchHighlight.show(m.pageIndex, lastQuery, m.offset).catch(() => {});
  }

  function gotoRelative(delta) {
    if (!matches.length) return;
    current = (current + delta + matches.length) % matches.length;
    navigateCurrent();
    updateActive();
  }

  function doSearch() {
    const q = input.value || '';
    lastQuery = q.trim();
    clearOverlaySelection();
    matches = [];
    current = -1;
    // Start/welcome overlay showing: find within the landing page itself.
    const root = overlayRoot();
    if (root) {
      if (!lastQuery) {
        renderResults(); setCount(''); prevBtn.disabled = nextBtn.disabled = true;
        return;
      }
      matches = collectOverlayMatches(root, lastQuery.replace(/\s+/g, ' ').toLowerCase());
      current = matches.length ? 0 : -1;
      prevBtn.disabled = nextBtn.disabled = matches.length === 0;
      renderResults();
      updateCountLabel(false);
      if (matches.length) {
        navigateCurrent();
      } else {
        resultsEl.className = 'pdf-search-results has-items';
        resultsEl.innerHTML = '<div class="pdf-search-empty">No matches found.</div>';
      }
      return;
    }
    if (!window.__pdfSearch) { setCount('unavailable'); return; }
    if (!lastQuery) {
      renderResults(); setCount(''); prevBtn.disabled = nextBtn.disabled = true;
      if (window.__pdfSearchHighlight) window.__pdfSearchHighlight.clear();
      return;
    }
    const runId = ++activeRunId;
    let navigated = false;
    setCount('searching…');
    window.__pdfSearch.run(q, {
      onProgress: ({ matches: found, done }) => {
        if (runId !== activeRunId) return;
        matches = found.slice();
        if (!navigated && matches.length) {
          navigated = true;
          current = 0;
          navigateCurrent();
        }
        prevBtn.disabled = nextBtn.disabled = matches.length === 0;
        renderResults();
        updateCountLabel(!done);
        if (done && !matches.length) {
          resultsEl.className = 'pdf-search-results has-items';
          resultsEl.innerHTML = '<div class="pdf-search-empty">No matches found.</div>';
        }
      },
    });
  }

  function open() {
    build();
    bar.hidden = false;
    input.focus();
    input.select();
  }
  function close() {
    if (!bar) return;
    bar.hidden = true;
    activeRunId++; // cancel any pending render
    clearOverlaySelection();
    if (window.__pdfSearchHighlight) window.__pdfSearchHighlight.clear();
  }
  function toggle() { build(); (bar.hidden ? open : close)(); }

  // Global Ctrl/Cmd+F → open document search (override browser find).
  // On the start/welcome overlay the same bar searches the landing page's own
  // text (sections, features, FAQ) instead of a loaded document.
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      // Only leave Ctrl+F alone while the caret is actually IN editable text —
      // edit mode merely being enabled must not kill document search.
      const a = document.activeElement;
      if (a && (a.isContentEditable || a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && !bar?.contains(a)) return;
      e.preventDefault();
      open();
    }
  });

  // Escape closes the bar no matter where focus is (the input-local handler
  // only covered Esc while typing in the search field). Capture phase: other
  // Escape handlers (menus, edit mode) stop propagation before bubble.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && bar && !bar.hidden) {
      e.preventDefault();
      close();
    }
  }, true);

  // Optional header trigger if a hook element exists.
  document.addEventListener('click', (e) => {
    const t = e.target.closest && e.target.closest('[data-pdf-action="search-text"],#searchTextBtn');
    if (t) { e.preventDefault(); toggle(); }
  });

  window.__pdfSearchUI = {
    __installed: true,
    open, close, toggle,
    // Programmatic search (used by tests): resolves with the match list.
    search(query) {
      build();
      bar.hidden = false;
      input.value = query;
      lastQuery = String(query || '').trim();
      return new Promise((resolve) => {
        if (!window.__pdfSearch) return resolve([]);
        const runId = ++activeRunId;
        window.__pdfSearch.run(query, {
          onProgress: ({ matches: found, done }) => {
            if (runId !== activeRunId) return;
            matches = found.slice();
            prevBtn.disabled = nextBtn.disabled = matches.length === 0;
            if (current < 0 && matches.length) { current = 0; navigateCurrent(); }
            renderResults();
            updateCountLabel(!done);
            if (done) resolve(matches.slice());
          },
        });
      });
    },
  };
})();
