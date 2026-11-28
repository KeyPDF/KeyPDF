/*
 * pdf-search-highlight.js — draw highlight boxes over matched text on a page.
 *
 * The search engine (pdf-search.js) only yields page text strings. To paint a
 * highlight we need glyph positions, so this module runs a focused PDF text
 * state-machine over a SINGLE page's content stream (the one we navigated to),
 * pulling glyph advance widths from each font's /Widths (simple) or /W
 * (CID/Type0) so the boxes line up with the rendered glyphs. It never parses
 * the whole file, so it stays fast even on large books.
 *
 * Output rectangles are expressed as percentages of the page box, so they line
 * up regardless of the current zoom level.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  if (window.__pdfSearchHighlight && window.__pdfSearchHighlight.__installed) return;

  const layoutCache = new Map(); // `${docToken}:${pageIndex}` -> layout
  function ctx() { return window.__pdfMainCtx || null; }
  function docToken() { const c = ctx(); return c ? c.loadSessionId : null; }

  // ---- tiny matrix helpers (PDF row-vector convention: p' = p * M) ----------
  const I = [1, 0, 0, 1, 0, 0];
  // Compose: apply A first, then B.
  function mul(A, B) {
    return [
      A[0] * B[0] + A[1] * B[2],
      A[0] * B[1] + A[1] * B[3],
      A[2] * B[0] + A[3] * B[2],
      A[2] * B[1] + A[3] * B[3],
      A[4] * B[0] + A[5] * B[2] + B[4],
      A[4] * B[1] + A[5] * B[3] + B[5],
    ];
  }

  // ---- PDF dict plumbing -----------------------------------------------------
  function balancedDict(text, start) {
    if (start < 0 || text.slice(start, start + 2) !== '<<') return '';
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '<' && text[i + 1] === '<') { depth++; i++; }
      else if (text[i] === '>' && text[i + 1] === '>') { depth--; i++; if (depth === 0) return text.slice(start, i + 1); }
    }
    return text.slice(start);
  }
  function balancedArray(text, start) {
    if (start < 0 || text[start] !== '[') return '';
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '[') depth++;
      else if (text[i] === ']') { depth--; if (depth === 0) return text.slice(start, i + 1); }
    }
    return text.slice(start);
  }
  async function gob(key) { const c = ctx(); return c ? c.getObjectByKey(key) : null; }
  function bodyOf(o) { if (!o) return ''; const d = o.dict || '', r = o.raw || ''; return r.length > d.length ? r : (d || r); }

  async function resolveNamedDict(containerText, name) {
    // Returns the dict/array body for /name, following one indirect ref.
    const ref = containerText.match(new RegExp('/' + name + '\\s+(\\d+)\\s+(\\d+)\\s+R'));
    if (ref) return bodyOf(await gob(ref[1] + ' ' + ref[2]));
    const at = containerText.indexOf('/' + name);
    if (at < 0) return '';
    const dictAt = containerText.indexOf('<<', at);
    const arrAt = containerText.indexOf('[', at);
    // pick whichever delimiter comes first after the name (and is reasonably close)
    if (dictAt >= 0 && (arrAt < 0 || dictAt < arrAt)) return balancedDict(containerText, dictAt);
    if (arrAt >= 0) return balancedArray(containerText, arrAt);
    return '';
  }

  function parseNumberList(arrText) {
    const out = [];
    const re = /-?\d+(?:\.\d+)?/g; let m;
    while ((m = re.exec(arrText))) out.push(parseFloat(m[0]));
    return out;
  }

  // Parse a /W array (CID widths): supports "c [w...]" and "cFirst cLast w".
  function parseCidWidths(wText) {
    const map = new Map();
    // tokenize into numbers and bracket groups
    const re = /\[([^\]]*)\]|(-?\d+(?:\.\d+)?)/g;
    const toks = []; let m;
    while ((m = re.exec(wText))) toks.push(m[1] != null ? { arr: parseNumberList(m[1]) } : { n: parseFloat(m[2]) });
    let i = 0;
    while (i < toks.length) {
      if (toks[i].n != null && toks[i + 1] && toks[i + 1].arr) {
        const c = toks[i].n; const arr = toks[i + 1].arr;
        for (let k = 0; k < arr.length; k++) map.set(c + k, arr[k]);
        i += 2;
      } else if (toks[i].n != null && toks[i + 1] && toks[i + 1].n != null && toks[i + 2] && toks[i + 2].n != null) {
        const a = toks[i].n, b = toks[i + 1].n, w = toks[i + 2].n;
        for (let c = a; c <= b; c++) map.set(c, w);
        i += 3;
      } else { i++; }
    }
    return map;
  }

  // Build glyph-advance metrics straight from the renderer's own pre-parsed font
  // objects (the values in the page font cache). This mirrors renderStringToken's
  // getPdfAdvanceWidth/mapCidForCode exactly, so the boxes line up with the
  // painted glyphs (re-parsing /Widths by hand drifts — e.g. wrong default width).
  function metricsFromFontCache(fontCache) {
    const out = new Map();
    if (!fontCache || !fontCache.forEach) return out;
    fontCache.forEach((f, key) => { out.set(key, metricForFont(f)); });
    return out;
  }

  function metricForFont(f) {
    const isComposite = !!(f && f.isComposite);
    const bytesPerChar = (f && Number.isFinite(f.bytesPerChar)) ? f.bytesPerChar : (isComposite ? 2 : 1);
    const widths = f && f.widths;
    const firstChar = (f && Number.isFinite(f.firstChar)) ? f.firstChar : null;
    const missingWidth = (f && Number.isFinite(f.missingWidth)) ? f.missingWidth : null;
    const defaultWidth = (f && Number.isFinite(f.defaultWidth)) ? f.defaultWidth : null;
    const cidMap = f && f.cidMap;
    const cidIdentity = !f || f.cidMapIsIdentity !== false;

    function mapCid(code) {
      if (!isComposite || cidIdentity || !cidMap) return code;
      if (typeof Map !== 'undefined' && cidMap instanceof Map) { const v = cidMap.get(code); return Number.isFinite(v) ? v : code; }
      if (Array.isArray(cidMap) || typeof cidMap.length === 'number') { const v = cidMap[code]; return Number.isFinite(v) ? v : code; }
      if (typeof cidMap === 'object') { const v = cidMap[code]; return Number.isFinite(v) ? v : code; }
      return code;
    }
    function lookup(src, idx) {
      if (!src) return null;
      if (typeof Map !== 'undefined' && src instanceof Map) { const v = src.get(idx); return Number.isFinite(v) ? v : null; }
      if (Array.isArray(src)) { const v = src[idx]; return Number.isFinite(v) ? v : null; }
      if (typeof src === 'object') { const v = src[idx]; return Number.isFinite(v) ? v : null; }
      return null;
    }
    function raw(code) {
      const cid = mapCid(code);
      let r = null;
      // composite /W nested-array form: [c1 [w...] c2 [w...]]
      if (isComposite && Array.isArray(widths)) {
        for (let i = 0; i < widths.length; i += 2) {
          const s = widths[i], wa = widths[i + 1];
          if (Number.isFinite(s) && Array.isArray(wa) && cid >= s && cid < s + wa.length) {
            const w = wa[cid - s]; if (Number.isFinite(w)) { r = w; break; }
          }
        }
        if (r == null && defaultWidth != null) r = defaultWidth;
      } else if (Array.isArray(widths) && firstChar != null) {
        r = lookup(widths, cid - firstChar);
      } else if (widths) {
        r = lookup(widths, cid);
      }
      if (r == null && missingWidth != null) r = missingWidth;
      if (r == null) r = isComposite ? (defaultWidth != null ? defaultWidth : 1000) : 0;
      return r;
    }
    return { composite: isComposite, bytesPerChar, widthEm(code) { return (raw(code) || 0) / 1000; } };
  }

  // ---- the per-page layout ---------------------------------------------------
  async function buildLayout(pageIndex) {
    const c = ctx();
    const p = c.pages[pageIndex];
    if (!p) return null;
    const key = `${p.num} ${p.gen}`;
    const pageObj = await gob(key);
    const box = (await c.getPageBox(key)) || [0, 0, 612, 792];
    const mbX0 = box[0], mbY1 = box[3];
    const pageW = (box[2] - box[0]) || 612, pageH = (box[3] - box[1]) || 792;
    const cr = await c.getPageContent(pageObj, false);
    const content = typeof cr === 'string' ? cr : (cr && cr.content) || '';
    let fontCache = new Map();
    if (typeof c.getOrBuildPageFontCache === 'function') {
      try { fontCache = await c.getOrBuildPageFontCache(pageObj, key, content) || fontCache; } catch (_) {}
    }
    const metrics = metricsFromFontCache(fontCache);
    const tokens = c.tokenizePdf(content);

    let CTM = I.slice();
    const gStack = [];
    let Tm = I.slice(), Tlm = I.slice();
    let Tc = 0, Tw = 0, Th = 1, TL = 0, Ts = 0, fs = 0, renderMode = 0;
    let fontKey = null;

    // chars[] holds one entry per output character with its box (or null for gaps)
    const chars = [];
    const num = (t) => (t && t.type === 'number') ? Number(t.value) : Number(t && t.value);

    function show(tok) {
      const fontObj = fontKey != null ? fontCache.get(fontKey) : null;
      const met = (fontKey != null && metrics.get(fontKey)) || null;
      const bpc = met ? met.bytesPerChar : ((fontObj && fontObj.isComposite) ? 2 : 1);
      const bytes = c.bytesFromToken(tok);
      // NOTE: invisible text (Tr 3, and clip-mode Tr 7) is INCLUDED in the
      // highlight geometry. Scanned PDFs carry their entire searchable text as an
      // invisible Tr-3 OCR layer positioned over the page image — that is exactly
      // the text the search results match, so its glyph boxes must be placed too,
      // or a scanned document highlights nothing. (Search extraction never
      // filtered on render mode; the highlight builder used to, which left search
      // hits with no on-page box.)
      for (let i = 0; i + (bpc - 1) < bytes.length; i += bpc) {
        let code = 0;
        for (let k = 0; k < bpc; k++) code = (code << 8) | bytes[i + k];
        const chunk = bytes.subarray ? bytes.subarray(i, i + bpc) : bytes.slice(i, i + bpc);
        let uni = '';
        try { uni = c.decodeWithFont(chunk, fontObj) || ''; } catch (_) { uni = ''; }
        const w0 = met ? met.widthEm(code) : 0.5;
        // glyph origin + box in device (user) space
        const param = [fs * Th, 0, 0, fs, 0, Ts];
        const Trm = mul(mul(param, Tm), CTM);
        const ox = Trm[4], oy = Trm[5];
        const Lh = Trm[3]; // device units per text-space em, vertical
        const advX = Trm[0] * w0; // device width of this glyph
        let box = null;
        if (uni && /\S/.test(uni)) {
          const topUser = oy + 0.80 * Lh;
          const h = Math.abs(Lh) * 1.0;
          const leftPx = ox - mbX0;
          const topPx = mbY1 - topUser;
          box = { left: leftPx, top: topPx, w: Math.abs(advX), h };
        }
        const nfc = uni.normalize ? uni.normalize('NFC') : uni;
        if (nfc.length === 0) { /* still advance below */ }
        for (const chh of nfc) chars.push({ c: chh, box });
        // advance text matrix
        const isSpace = (bpc === 1 && code === 32);
        const tx = (w0 * fs + Tc + (isSpace ? Tw : 0)) * Th;
        Tm = mul([1, 0, 0, 1, tx, 0], Tm);
      }
    }

    let st = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type !== 'operator') { st.push(t); continue; }
      const op = t.value;
      const n = st.length;
      switch (op) {
        // q/Q save/restore the WHOLE graphics state, text state included
        // (Tc, Tw, Tz, TL, Ts, Tr, Tf) — restoring only the CTM drifts the
        // boxes on PDFs that set text state inside q…Q.
        case 'q': gStack.push({ CTM: CTM.slice(), Tc, Tw, Th, TL, Ts, fs, renderMode, fontKey }); break;
        case 'Q': {
          const g = gStack.pop();
          if (g) { CTM = g.CTM; Tc = g.Tc; Tw = g.Tw; Th = g.Th; TL = g.TL; Ts = g.Ts; fs = g.fs; renderMode = g.renderMode; fontKey = g.fontKey; }
          break;
        }
        case 'cm': if (n >= 6) CTM = mul([num(st[n - 6]), num(st[n - 5]), num(st[n - 4]), num(st[n - 3]), num(st[n - 2]), num(st[n - 1])], CTM); break;
        case 'BT': Tm = I.slice(); Tlm = I.slice(); break;
        case 'ET': break;
        case 'Td': if (n >= 2) { Tlm = mul([1, 0, 0, 1, num(st[n - 2]), num(st[n - 1])], Tlm); Tm = Tlm.slice(); } break;
        case 'TD': if (n >= 2) { TL = -num(st[n - 1]); Tlm = mul([1, 0, 0, 1, num(st[n - 2]), num(st[n - 1])], Tlm); Tm = Tlm.slice(); } break;
        case 'Tm': if (n >= 6) { Tlm = [num(st[n - 6]), num(st[n - 5]), num(st[n - 4]), num(st[n - 3]), num(st[n - 2]), num(st[n - 1])]; Tm = Tlm.slice(); } break;
        case 'T*': Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); Tm = Tlm.slice(); break;
        case 'TL': if (n >= 1) TL = num(st[n - 1]); break;
        case 'Tc': if (n >= 1) Tc = num(st[n - 1]); break;
        case 'Tw': if (n >= 1) Tw = num(st[n - 1]); break;
        case 'Tz': if (n >= 1) Th = num(st[n - 1]) / 100; break;
        case 'Ts': if (n >= 1) Ts = num(st[n - 1]); break;
        case 'Tr': if (n >= 1) renderMode = num(st[n - 1]); break;
        case 'Tf': if (n >= 2) { const ft = st[n - 2]; fontKey = String(ft && ft.value).replace(/^\//, ''); fs = num(st[n - 1]); } break;
        case 'Tj': { const s = st[n - 1]; if (s && (s.type === 'string' || s.type === 'hexstring')) show(s); break; }
        case "'": { Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); Tm = Tlm.slice(); const s = st[n - 1]; if (s && (s.type === 'string' || s.type === 'hexstring')) show(s); break; }
        case '"': { if (n >= 3) { Tw = num(st[n - 3]); Tc = num(st[n - 2]); } Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); Tm = Tlm.slice(); const s = st[n - 1]; if (s && (s.type === 'string' || s.type === 'hexstring')) show(s); break; }
        case 'TJ': {
          const arr = st[n - 1];
          if (arr && arr.type === 'array') {
            for (const el of arr.value) {
              if (el && (el.type === 'string' || el.type === 'hexstring')) show(el);
              else if (el && el.type === 'number') { const tx = (-Number(el.value) / 1000) * fs * Th; Tm = mul([1, 0, 0, 1, tx, 0], Tm); }
            }
          }
          break;
        }
        default: break;
      }
      st = [];
    }

    // Build normalized string + parallel box list (collapse whitespace).
    let norm = '', boxes = [], prevSpace = true;
    for (const ch of chars) {
      if (/\s/.test(ch.c)) {
        if (!prevSpace) { norm += ' '; boxes.push(null); prevSpace = true; }
      } else { norm += ch.c; boxes.push(ch.box); prevSpace = false; }
    }
    // trim trailing space
    while (norm.endsWith(' ')) { norm = norm.slice(0, -1); boxes.pop(); }
    return { pageW, pageH, norm, hay: norm.toLowerCase(), boxes };
  }

  async function getLayout(pageIndex) {
    const cacheKey = `${docToken()}:${pageIndex}`;
    if (layoutCache.has(cacheKey)) return layoutCache.get(cacheKey);
    let layout = null;
    try { layout = await buildLayout(pageIndex); } catch (e) { layout = null; }
    layoutCache.set(cacheKey, layout);
    return layout;
  }

  // Group a match's glyph boxes into per-line rectangles (in page %).
  function rectsForMatch(layout, startIdx, len) {
    const got = [];
    for (let i = startIdx; i < startIdx + len; i++) {
      const b = layout.boxes[i];
      if (b) got.push(b);
    }
    if (!got.length) return [];
    got.sort((a, b) => (a.top - b.top) || (a.left - b.left));
    const lines = [];
    for (const b of got) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(b.top - last.top0) <= Math.max(2, last.h0 * 0.6)) {
        last.left = Math.min(last.left, b.left);
        last.right = Math.max(last.right, b.left + b.w);
        last.top = Math.min(last.top, b.top);
        last.bottom = Math.max(last.bottom, b.top + b.h);
      } else {
        lines.push({ left: b.left, right: b.left + b.w, top: b.top, bottom: b.top + b.h, top0: b.top, h0: b.h });
      }
    }
    return lines.map((l) => ({
      xPct: (l.left / layout.pageW) * 100,
      yPct: (l.top / layout.pageH) * 100,
      wPct: ((l.right - l.left) / layout.pageW) * 100,
      hPct: ((l.bottom - l.top) / layout.pageH) * 100,
    }));
  }

  // Compute all match rectangles on a page for a query.
  // Returns [{ offset, rects:[{xPct,yPct,wPct,hPct}] }]
  async function compute(pageIndex, query) {
    const layout = await getLayout(pageIndex);
    if (!layout || !layout.hay) return [];
    const needle = String(query || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!needle) return [];
    const out = [];
    let from = 0, idx;
    while ((idx = layout.hay.indexOf(needle, from)) !== -1) {
      out.push({ offset: idx, rects: rectsForMatch(layout, idx, needle.length) });
      from = idx + needle.length;
    }
    return out;
  }

  // ---- overlay rendering -----------------------------------------------------
  function ensureStyles() {
    if (document.getElementById('pdfSearchHlStyles')) return;
    const s = document.createElement('style');
    s.id = 'pdfSearchHlStyles';
    s.textContent = `
.pdf-search-hl-layer{position:absolute;inset:0;pointer-events:none;z-index:6}
.pdf-search-hl{position:absolute;background:rgba(255,213,0,.38);outline:1px solid rgba(214,158,0,.85);
  border-radius:2px;box-shadow:0 0 0 1px rgba(255,255,255,.25) inset;transition:background .15s}
.pdf-search-hl.active{background:rgba(255,141,0,.5);outline-color:rgba(200,80,0,.95)}`;
    document.head.appendChild(s);
  }

  function pageDivFor(pageIndex) {
    return document.querySelector(`.pdf-page[data-page-index="${pageIndex}"]`)
      || (function () {
        const c = ctx(); if (!c || !c.pages[pageIndex]) return null;
        const p = c.pages[pageIndex];
        return document.querySelector(`[data-page-key="${p.num} ${p.gen}"]`);
      })();
  }

  function clear(pageIndex) {
    const sel = (pageIndex == null) ? '.pdf-search-hl-layer'
      : `.pdf-page[data-page-index="${pageIndex}"] .pdf-search-hl-layer`;
    document.querySelectorAll(sel).forEach((el) => el.remove());
  }

  async function waitForPageDiv(pageIndex, timeoutMs) {
    const t0 = Date.now();
    for (;;) {
      const div = pageDivFor(pageIndex);
      if (div && (div.querySelector('canvas') || div.dataset.renderState === 'rendered')) return div;
      if (Date.now() - t0 > (timeoutMs || 6000)) return div || null;
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  // Highlight `query` on `pageIndex`; emphasize the match at activeOffset.
  async function show(pageIndex, query, activeOffset) {
    ensureStyles();
    clear();
    const matches = await compute(pageIndex, query);
    if (!matches.length) return 0;
    const div = await waitForPageDiv(pageIndex, 6000);
    if (!div) return matches.length;
    if (getComputedStyle(div).position === 'static') div.style.position = 'relative';
    const layer = document.createElement('div');
    layer.className = 'pdf-search-hl-layer';
    for (const m of matches) {
      const isActive = (activeOffset == null) ? (m === matches[0]) : (m.offset === activeOffset);
      for (const r of m.rects) {
        const d = document.createElement('div');
        d.className = 'pdf-search-hl' + (isActive ? ' active' : '');
        d.style.left = r.xPct + '%';
        d.style.top = r.yPct + '%';
        d.style.width = r.wPct + '%';
        d.style.height = r.hPct + '%';
        layer.appendChild(d);
      }
    }
    div.appendChild(layer);
    return matches.length;
  }

  window.__pdfSearchHighlight = { __installed: true, show, clear, compute, getLayout };
})();
