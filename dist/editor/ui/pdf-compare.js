/*
 * pdf-compare.js — Compare two PDFs (Acrobat-style "Compare Files").
 *
 *   window.__kpCompare.open()   opens the "Select Files to Compare" dialog
 *
 * Engine: a hidden same-origin iframe running KeyPDF itself, so the open
 * document's global viewer state is never touched. Pages are rendered with
 * the real renderer (renderPdfToImages) and text comes from the editor's own
 * converter (NativePDFWriter + PDFToMakerConverter) as positioned words.
 *
 * Text: word-level diff (patience-style unique-word anchors, Myers inside
 * small gaps) across the selected page ranges, grouped into replaced /
 * inserted / deleted changes. Graphics: per page-pair pixel diff with text
 * masked out, clustered into regions. Results: side-by-side pages with
 * highlights and a clickable change list.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__kpCompare) return;

  // ── styles ────────────────────────────────────────────────────────────────
  function ensureCss() {
    if (document.getElementById('kp-compare-css')) return;
    var st = document.createElement('style');
    st.id = 'kp-compare-css';
    st.textContent = [
      '.kpc-ov{position:fixed;inset:0;z-index:100000;display:flex;justify-content:center;align-items:flex-start;overflow:auto;background:var(--surface,#fff);padding:calc(16px + env(safe-area-inset-top,0px)) 16px calc(16px + env(safe-area-inset-bottom,0px))}',
      '.kpc-dlg{width:min(720px,100%);margin:auto 0;color:var(--text,#1f2937);padding:30px 8px 24px;font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;position:relative}',
      '.kpc-top{position:fixed;top:calc(12px + env(safe-area-inset-top,0px));right:16px;z-index:1}',
      '.kpc-dlg *{box-sizing:border-box;font:inherit}',
      '.kpc-x{position:absolute;right:10px;top:8px;border:0;background:transparent;color:var(--muted,#8a94a6);font-size:22px;cursor:pointer;padding:4px 8px;border-radius:6px}',
      '.kpc-x:hover{background:var(--hover,rgba(15,23,42,.06));color:var(--text,#1f2937)}',
      '.kpc-title{text-align:center;font-size:28px;font-weight:500;margin:4px 0 26px}',
      '.kpc-files{display:flex;align-items:flex-start;justify-content:center;gap:18px;flex-wrap:wrap}',
      '.kpc-slot{display:flex;flex-direction:column;align-items:center;gap:10px;width:210px}',
      '.kpc-slot-label{font-weight:500}',
      '.kpc-thumb{width:190px;height:246px;border:1px solid var(--border,#d9dde3);background:var(--surface-sunken,#f2f4f7);display:flex;align-items:center;justify-content:center;overflow:hidden;cursor:pointer;color:var(--muted,#8a94a6);font-size:13px;text-align:center;padding:8px;border-radius:4px}',
      '.kpc-thumb img{max-width:100%;max-height:100%;box-shadow:0 1px 4px rgba(0,0,0,.2);background:#fff}',
      '.kpc-thumb.drag{border-color:var(--accent,#2f6fe4)}',
      '.kpc-name{max-width:210px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13px}',
      '.kpc-btn{cursor:pointer;border-radius:8px;padding:6px 14px;border:1px solid var(--border,#d9dde3);background:var(--surface-sunken,#eff1f4);color:var(--text,#1f2937)}',
      '.kpc-btn:hover{filter:brightness(1.05)}',
      '.kpc-btn:disabled{opacity:.5;cursor:default}',
      '.kpc-primary{background:var(--accent,#2f6fe4);border-color:var(--accent,#2f6fe4);color:#fff;padding:9px 34px;border-radius:20px;font-weight:600}',
      '.kpc-swap{align-self:center;margin-top:120px;font-size:26px;border:0;background:transparent;color:var(--muted,#8a94a6);cursor:pointer;padding:6px 10px;border-radius:8px}',
      '.kpc-swap:hover{background:var(--hover,rgba(15,23,42,.06));color:var(--text,#1f2937)}',
      '.kpc-row{display:flex;justify-content:center;align-items:center;gap:8px;margin-top:16px}',
      '.kpc-row label{display:flex;align-items:center;gap:8px;cursor:pointer}',
      '.kpc-link{background:transparent;border:0;color:var(--accent,#2f6fe4);cursor:pointer;padding:2px 6px}',
      '.kpc-settings{margin-top:12px;border:1px solid var(--border-soft,#e7eaef);border-radius:10px;padding:12px 14px;background:var(--surface-sunken,#f6f7f9)}',
      '.kpc-settings h4{margin:0 0 6px;font-size:13px;font-weight:600;color:var(--text-3,#64748b)}',
      '.kpc-grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px;margin-bottom:10px}',
      '.kpc-grid2 input[type=text]{width:100%;padding:6px 8px;border:1px solid var(--border,#d9dde3);border-radius:6px;background:var(--surface,#fff);color:var(--text,#1f2937)}',
      '.kpc-settings label{display:flex;align-items:center;gap:8px;margin:4px 0;cursor:pointer}',
      '.kpc-status{text-align:center;color:var(--text-3,#64748b);min-height:20px;margin-top:10px;font-size:13px}',
      '.kpc-err{color:#d33}',
      // results
      '.kpc-res{position:fixed;inset:0;z-index:100000;display:flex;flex-direction:column;background:var(--surface-sunken,#eef0f3);color:var(--text,#1f2937);font:13.5px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}',
      '.kpc-res *{box-sizing:border-box}',
      '.kpc-res button,.kpc-res input,.kpc-res label{font:inherit}',
      '.kpc-res-head{display:flex;align-items:center;gap:12px;padding:10px 14px;padding-top:calc(10px + env(safe-area-inset-top,0px));background:var(--surface,#fff);border-bottom:1px solid var(--border,#d9dde3);flex-wrap:wrap}',
      '.kpc-res-title{font-weight:600;flex:1;min-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.kpc-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:12px;font-size:12px;background:var(--surface-sunken,#eff1f4)}',
      '.kpc-dot{width:9px;height:9px;border-radius:2px;display:inline-block}',
      '.kpc-res-body{flex:1;display:flex;min-height:0}',
      '.kpc-list{width:300px;flex:none;overflow:auto;background:var(--surface,#fff);border-right:1px solid var(--border,#d9dde3)}',
      '.kpc-item{padding:9px 12px;border-bottom:1px solid var(--border-soft,#e7eaef);cursor:pointer}',
      '.kpc-item:hover,.kpc-item.active{background:var(--hover,rgba(47,111,228,.08))}',
      '.kpc-item-h{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--text-3,#64748b);margin-bottom:3px}',
      '.kpc-old{text-decoration:line-through;color:#c0392b;word-break:break-word}',
      '.kpc-new{color:#1e8e3e;word-break:break-word}',
      '.kpc-panes{flex:1;display:flex;min-width:0}',
      '.kpc-pane{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;align-items:center;gap:14px;min-width:0}',
      '.kpc-pane+.kpc-pane{border-left:1px solid var(--border,#d9dde3)}',
      '.kpc-pane-label{position:sticky;top:0;z-index:2;align-self:stretch;text-align:center;font-weight:600;padding:4px;background:var(--surface-sunken,#eef0f3)}',
      '.kpc-page{position:relative;background:#fff;box-shadow:0 1px 6px rgba(0,0,0,.25);flex:none}',
      '.kpc-pane{align-items:safe center}',
      '.kpc-page img{display:block;width:100%;height:100%}',
      '.kpc-page-n{position:absolute;left:-2px;top:-18px;font-size:11px;color:var(--text-3,#64748b)}',
      '.kpc-hl{position:absolute;pointer-events:none;border-radius:2px}',
      '.kpc-hl.del{background:rgba(231,76,60,.28);box-shadow:inset 0 -2px 0 rgba(192,57,43,.9)}',
      '.kpc-hl.ins{background:rgba(46,204,113,.28);box-shadow:inset 0 -2px 0 rgba(30,142,62,.9)}',
      '.kpc-hl.rep{background:rgba(243,156,18,.30);box-shadow:inset 0 -2px 0 rgba(211,84,0,.9)}',
      '.kpc-hl.gfx{background:rgba(52,152,219,.12);border:2px solid rgba(41,128,185,.9)}',
      '.kpc-hl.caret{width:3px!important;background:rgba(30,142,62,.9)}',
      '.kpc-hl.flash{animation:kpcflash 1.2s ease 2}',
      '@keyframes kpcflash{50%{outline:3px solid rgba(47,111,228,.9);outline-offset:2px}}',
      '.kpc-seg{display:inline-flex;border:1px solid var(--border,#d9dde3);border-radius:8px;overflow:hidden}',
      '.kpc-seg button{border:0;background:transparent;color:var(--text,#1f2937);padding:5px 10px;cursor:pointer}',
      '.kpc-seg button+button{border-left:1px solid var(--border,#d9dde3)}',
      '.kpc-seg button.on{background:var(--accent,#2f6fe4);color:#fff}',
      '.kpc-zoom{display:inline-flex;align-items:center;gap:2px;border:1px solid var(--border,#d9dde3);border-radius:8px;padding:1px 4px}',
      '.kpc-zoom button{border:0;background:transparent;color:var(--text,#1f2937);cursor:pointer;padding:3px 8px;border-radius:6px;font-size:15px}',
      '.kpc-zoom button:hover{background:var(--hover,rgba(15,23,42,.06))}',
      '.kpc-zoom span{min-width:48px;text-align:center;font-variant-numeric:tabular-nums}',
      '.kpc-chip input{margin:0}',
      '.kpc-res.hide-rep .t-rep,.kpc-res.hide-ins .t-ins,.kpc-res.hide-del .t-del,.kpc-res.hide-gfx .t-gfx{display:none!important}',
      '.kpc-res[data-view="old"] .kpc-pane[data-side="neu"],.kpc-res[data-view="neu"] .kpc-pane[data-side="old"]{display:none}',
      '.kpc-res[data-view="old"] .kpc-pane,.kpc-res[data-view="neu"] .kpc-pane{border-left:0}',
      '.kpc-empty{padding:30px;text-align:center;color:var(--text-3,#64748b)}',
      '@media (max-width:760px){.kpc-res-body{flex-direction:column}.kpc-list{width:auto;max-height:30vh;border-right:0;border-bottom:1px solid var(--border,#d9dde3)}.kpc-pane{padding:8px}}'
    ].join('\n');
    document.head.appendChild(st);
  }

  // ── engine: hidden KeyPDF instance ───────────────────────────────────────
  var enginePromise = null;
  function engine() {
    if (enginePromise) return enginePromise;
    enginePromise = new Promise(function (resolve, reject) {
      var f = document.createElement('iframe');
      f.setAttribute('aria-hidden', 'true');
      f.tabIndex = -1;
      f.style.cssText = 'position:fixed;left:-20000px;top:0;width:1200px;height:900px;border:0;visibility:hidden;pointer-events:none';
      var url = new URL(location.href);
      url.hash = '';
      url.searchParams.set('kpengine', '1');
      f.src = url.toString();
      var t0 = Date.now();
      f.addEventListener('load', function poll() {
        var w = f.contentWindow;
        if (w && typeof w.renderPdfToImages === 'function' && typeof w.NativePDFWriter === 'function' &&
            typeof w.PDFToMakerConverter === 'function') return resolve(w);
        if (Date.now() - t0 > 90000) return reject(new Error('Comparison engine did not start'));
        setTimeout(poll, 150);
      });
      document.body.appendChild(f);
    });
    enginePromise.catch(function () { enginePromise = null; });
    return enginePromise;
  }
  // one engine call at a time (renderPdfToImages owns the engine's globals)
  var queue = Promise.resolve();
  function serial(fn) {
    var run = queue.then(fn);
    queue = run.catch(function () {});
    return run;
  }
  function toEngineBytes(W, u8) {
    var out = new W.Uint8Array(u8.length); // typed arrays must belong to the engine's realm
    out.set(u8);
    return out;
  }
  // /BrotliDecode documents need the codec's dictionary in the ENGINE (the
  // viewer only loads it for the file it opens itself).
  async function prepare(W, doc) {
    if (doc.__brotliChecked === W) return;
    var br = W.__kpBrotli;
    if (br && typeof br.mentioned === 'function' && br.mentioned(doc.bytes)) await br.init();
    doc.__brotliChecked = W;
  }
  function renderPages(doc, pageNums, scale) {
    return serial(async function () {
      var W = await engine();
      await prepare(W, doc);
      var res = await W.renderPdfToImages(toEngineBytes(W, doc.bytes), { pages: pageNums, format: 'png', outputScale: scale });
      var out = {};
      (res || []).forEach(function (r) { if (r && r.ok !== false && r.dataUrl) out[r.pageIndex] = r.dataUrl; });
      return out;
    });
  }
  async function writerFor(W, doc) {
    if (doc.__writer && doc.__writerRealm === W) return doc.__writer;
    await prepare(W, doc);
    var writer = new W.NativePDFWriter(toEngineBytes(W, doc.bytes));
    await writer.init();
    doc.__writer = writer; doc.__writerRealm = W;
    return writer;
  }
  function pageCount(doc) {
    return serial(async function () {
      var W = await engine();
      var conv = new W.PDFToMakerConverter(await writerFor(W, doc));
      return conv.getPageCount();
    });
  }
  // positioned words of one page: [{t, x, top, w, h}] in points, top-left origin
  function pageWords(doc, pageIndex) {
    return serial(async function () {
      var W = await engine();
      var conv = new W.PDFToMakerConverter(await writerFor(W, doc));
      // text only: skip image decoding (the slow part on photo-heavy pages)
      conv._decodeImageXObjectViaExistingRenderer = async function () { return null; };
      conv._buildImageUrlFromXObject = async function () { return null; };
      await conv.convertPage(pageIndex);
      var pages = conv.getPDFMaker().pages;
      var page = pages[pages.length - 1];
      var out = { width: 612, height: 792, words: [] };
      if (!page) return out;
      out.width = Number(page.width) || 612;
      out.height = Number(page.height) || 792;
      (page.elements || []).forEach(function (el) {
        if (!el || el.type !== 'text' || !el.text || el.__jsonOmitted) return;
        var text = String(el.text);
        var fs = Number(el.fontSize) || 10;
        var adv = Number(el.sourceAdvanceWidth) || text.length * fs * 0.5;
        var re = /\S+/g, m;
        while ((m = re.exec(text))) {
          out.words.push({
            t: m[0],
            x: Number(el.x) + adv * (m.index / text.length),
            w: Math.max(1, adv * (m[0].length / text.length)),
            top: out.height - (Number(el.y) + fs * 0.85),
            h: fs * 1.1
          });
        }
      });
      return out;
    });
  }

  // ── diff ─────────────────────────────────────────────────────────────────
  var norm = function (t) { return t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―]/g, '-'); };
  // Myers O(ND) on a sub-range; returns [[op, aIdx, bIdx]] (op: '=', '-', '+')
  function myers(a, b, a0, a1, b0, b1, out) {
    var n = a1 - a0, m = b1 - b0;
    if (!n && !m) return;
    if (!n) { for (var j = b0; j < b1; j++) out.push(['+', -1, j]); return; }
    if (!m) { for (var i = a0; i < a1; i++) out.push(['-', i, -1]); return; }
    // big unrelated stretch: report as a block replacement instead of O(N*M)
    if (n * m > 4e6) {
      for (var i2 = a0; i2 < a1; i2++) out.push(['-', i2, -1]);
      for (var j2 = b0; j2 < b1; j2++) out.push(['+', -1, j2]);
      return;
    }
    var max = n + m, off = max, v = new Int32Array(2 * max + 2), trace = [];
    var found = false;
    for (var d = 0; d <= max && !found; d++) {
      trace.push(v.slice());
      for (var k = -d; k <= d; k += 2) {
        var x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
        var y = x - k;
        while (x < n && y < m && a[a0 + x] === b[b0 + y]) { x++; y++; }
        v[off + k] = x;
        if (x >= n && y >= m) { found = true; break; }
      }
    }
    // backtrack
    var ops = [], cx = n, cy = m;
    for (var dd = trace.length - 1; dd >= 0; dd--) {
      var vv = trace[dd], kk = cx - cy;
      var prevK = (kk === -dd || (kk !== dd && vv[off + kk - 1] < vv[off + kk + 1])) ? kk + 1 : kk - 1;
      var px = vv[off + prevK], py = px - prevK;
      while (cx > px && cy > py) { ops.push(['=', a0 + cx - 1, b0 + cy - 1]); cx--; cy--; }
      if (dd > 0) {
        if (cx === px) ops.push(['+', -1, b0 + cy - 1]); else ops.push(['-', a0 + cx - 1, -1]);
      }
      cx = px; cy = py;
    }
    for (var o = ops.length - 1; o >= 0; o--) out.push(ops[o]);
  }
  // patience: anchor on tokens unique in both ranges (LIS), recurse between
  function patience(a, b, a0, a1, b0, b1, out, depth) {
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) { out.push(['=', a0, b0]); a0++; b0++; }
    var tail = [];
    while (a1 > a0 && b1 > b0 && a[a1 - 1] === b[b1 - 1]) { a1--; b1--; tail.push(['=', a1, b1]); }
    if (a0 < a1 && b0 < b1) {
      var ca = new Map(), cb = new Map();
      for (var i = a0; i < a1; i++) { var e = ca.get(a[i]); if (e) e.n++; else ca.set(a[i], { n: 1, i: i }); }
      for (var j = b0; j < b1; j++) { var f = cb.get(b[j]); if (f) f.n++; else cb.set(b[j], { n: 1, j: j }); }
      var pairs = [];
      ca.forEach(function (va, key) { var vb = cb.get(key); if (va.n === 1 && vb && vb.n === 1) pairs.push([va.i, vb.j]); });
      if (!pairs.length || depth > 60) {
        myers(a, b, a0, a1, b0, b1, out);
      } else {
        pairs.sort(function (p, q) { return p[0] - q[0]; });
        // LIS on b index
        var tails = [], prev = new Int32Array(pairs.length).fill(-1), tailIdx = [];
        pairs.forEach(function (p, pi) {
          var lo = 0, hi = tails.length;
          while (lo < hi) { var mid = (lo + hi) >> 1; if (tails[mid] < p[1]) lo = mid + 1; else hi = mid; }
          tails[lo] = p[1]; tailIdx[lo] = pi; prev[pi] = lo > 0 ? tailIdx[lo - 1] : -1;
        });
        var lis = [], cur = tailIdx[tails.length - 1];
        while (cur >= 0) { lis.push(pairs[cur]); cur = prev[cur]; }
        lis.reverse();
        var pa = a0, pb = b0;
        lis.forEach(function (p) {
          patience(a, b, pa, p[0], pb, p[1], out, depth + 1);
          out.push(['=', p[0], p[1]]);
          pa = p[0] + 1; pb = p[1] + 1;
        });
        patience(a, b, pa, a1, pb, b1, out, depth + 1);
      }
    } else {
      for (var i3 = a0; i3 < a1; i3++) out.push(['-', i3, -1]);
      for (var j3 = b0; j3 < b1; j3++) out.push(['+', -1, j3]);
    }
    for (var t = tail.length - 1; t >= 0; t--) out.push(tail[t]);
  }
  // group ops into changes; each change: {type, oldIdx:[], newIdx:[], anchorOld, anchorNew}
  function groupChanges(ops) {
    var changes = [], cur = null, lastEqA = -1, lastEqB = -1;
    ops.forEach(function (op) {
      if (op[0] === '=') {
        if (cur) { changes.push(cur); cur = null; }
        lastEqA = op[1]; lastEqB = op[2];
        return;
      }
      if (!cur) cur = { oldIdx: [], newIdx: [], anchorOld: lastEqA, anchorNew: lastEqB };
      if (op[0] === '-') cur.oldIdx.push(op[1]); else cur.newIdx.push(op[2]);
    });
    if (cur) changes.push(cur);
    changes.forEach(function (c) {
      c.type = c.oldIdx.length && c.newIdx.length ? 'rep' : (c.oldIdx.length ? 'del' : 'ins');
    });
    return changes;
  }

  // ── graphics diff (text masked) ──────────────────────────────────────────
  function loadImg(src) {
    return new Promise(function (res, rej) { var im = new Image(); im.onload = function () { res(im); }; im.onerror = rej; im.src = src; });
  }
  async function graphicsDiff(oldUrl, newUrl, oldPage, newPage) {
    if (Math.abs(oldPage.width - newPage.width) > 1 || Math.abs(oldPage.height - newPage.height) > 1) return [];
    var A = await loadImg(oldUrl), B = await loadImg(newUrl);
    var cell = 6; // px of the ~1x render per diff cell
    var gw = Math.ceil(oldPage.width / cell), gh = Math.ceil(oldPage.height / cell);
    function cells(img) {
      var c = document.createElement('canvas'); c.width = gw; c.height = gh;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.fillStyle = '#fff'; x.fillRect(0, 0, gw, gh);
      x.drawImage(img, 0, 0, gw, gh);
      var d = x.getImageData(0, 0, gw, gh).data;
      c.width = 0; c.height = 0;
      return d;
    }
    var da = cells(A), db = cells(B);
    var mask = new Uint8Array(gw * gh);
    // text is compared as text: mask every word box of both pages (dilated a cell)
    [oldPage.words, newPage.words].forEach(function (ws) {
      ws.forEach(function (w) {
        var x0 = Math.max(0, Math.floor(w.x / cell) - 1), x1 = Math.min(gw - 1, Math.ceil((w.x + w.w) / cell) + 1);
        var y0 = Math.max(0, Math.floor(w.top / cell) - 1), y1 = Math.min(gh - 1, Math.ceil((w.top + w.h) / cell) + 1);
        for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) mask[y * gw + x] = 1;
      });
    });
    var hit = new Uint8Array(gw * gh);
    for (var i = 0; i < gw * gh; i++) {
      if (mask[i]) continue;
      var p = i * 4;
      var dv = Math.abs(da[p] - db[p]) + Math.abs(da[p + 1] - db[p + 1]) + Math.abs(da[p + 2] - db[p + 2]);
      if (dv > 60) hit[i] = 1; // ~8% of the full RGB range: visible, not resampling noise
    }
    // connected regions (8-neighbour), bounding boxes in points
    var seen = new Uint8Array(gw * gh), regions = [];
    for (var s = 0; s < gw * gh; s++) {
      if (!hit[s] || seen[s]) continue;
      var stack = [s], minx = gw, miny = gh, maxx = 0, maxy = 0, n = 0;
      seen[s] = 1;
      while (stack.length) {
        var q = stack.pop(), qx = q % gw, qy = (q / gw) | 0; n++;
        if (qx < minx) minx = qx; if (qx > maxx) maxx = qx; if (qy < miny) miny = qy; if (qy > maxy) maxy = qy;
        for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
          var nx = qx + dx, ny = qy + dy;
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          var ni = ny * gw + nx;
          if (hit[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
        }
      }
      if (n >= 2) regions.push({ x: minx * cell, top: miny * cell, w: (maxx - minx + 1) * cell, h: (maxy - miny + 1) * cell });
    }
    return regions;
  }

  // ── page ranges ──────────────────────────────────────────────────────────
  function parseRange(str, count) {
    var out = [];
    String(str || '').split(',').forEach(function (part) {
      var m = part.trim().match(/^(\d+)\s*(?:-\s*(\d+))?$/);
      if (!m) return;
      var a = Math.max(1, +m[1]), b = Math.min(count, m[2] ? +m[2] : +m[1]);
      for (var i = a; i <= b; i++) if (out.indexOf(i) < 0) out.push(i);
    });
    return out.length ? out : Array.from({ length: count }, function (_, i) { return i + 1; });
  }

  // ── dialog ───────────────────────────────────────────────────────────────
  function pickFile() {
    return new Promise(function (resolve) {
      var input = document.createElement('input');
      input.type = 'file';
      input.accept = window.__pdfImportAccept || 'application/pdf,.pdf';
      input.style.cssText = 'position:fixed;left:-9999px';
      input.addEventListener('change', function () { var f = input.files && input.files[0]; input.remove(); resolve(f || null); }, { once: true });
      document.body.appendChild(input);
      input.click();
    });
  }
  async function fileToDoc(file) {
    var bytes = new Uint8Array(await file.arrayBuffer());
    var head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
    if (head.indexOf('%PDF') === -1) {
      if (typeof window.__pdfConvertFileToPdfBytes !== 'function') throw new Error('Not a PDF');
      bytes = await window.__pdfConvertFileToPdfBytes(file);
    }
    return { name: file.name || 'document.pdf', bytes: bytes };
  }
  function currentDoc() {
    var b = window.__pdfFileBytes;
    if (!(b instanceof Uint8Array) || !b.length) return null;
    return { name: window.__currentPdfFileName__ || 'Current document.pdf', bytes: b };
  }

  var state = { old: null, neu: null, textOnly: false, showText: true, showGfx: true, rangeOld: '', rangeNew: '' };

  function open() {
    ensureCss();
    if (!state.old) state.old = currentDoc();
    var ov = document.createElement('div');
    ov.className = 'kpc-ov';
    ov.innerHTML =
      '<div class="kpc-dlg" role="main" aria-label="Compare files">' +
      '<div class="kpc-top"><button class="kpc-btn" type="button" data-k="back">Back to document</button></div>' +
      '<div class="kpc-title">Select Files to Compare</div>' +
      '<div class="kpc-files">' +
      slotHtml('old', 'Old File') +
      '<button class="kpc-swap" type="button" title="Swap files" aria-label="Swap files">⇄</button>' +
      slotHtml('neu', 'New File') +
      '</div>' +
      '<div class="kpc-row"><label><input type="checkbox" data-k="textOnly"> Compare text only</label></div>' +
      '<div class="kpc-row"><button class="kpc-link" type="button" data-k="toggleSettings">⚙ Settings</button></div>' +
      '<div class="kpc-settings" hidden>' +
      '<h4>Compare page range</h4><div class="kpc-grid2">' +
      '<label style="display:block">Old file<input type="text" data-k="rangeOld" placeholder="all pages"></label>' +
      '<label style="display:block">New file<input type="text" data-k="rangeNew" placeholder="all pages"></label></div>' +
      '<h4>Show in report</h4>' +
      '<label><input type="checkbox" data-k="showText"> Text</label>' +
      '<label><input type="checkbox" data-k="showGfx"> Images / graphics</label>' +
      '</div>' +
      '<div class="kpc-row" style="margin-top:18px"><button class="kpc-btn kpc-primary" type="button" data-k="go">Compare</button></div>' +
      '<div class="kpc-status" aria-live="polite"></div>' +
      '</div>';
    document.body.appendChild(ov);
    var $ = function (sel) { return ov.querySelector(sel); };
    var status = function (msg, err) { var s = $('.kpc-status'); s.textContent = msg || ''; s.classList.toggle('kpc-err', !!err); };
    var close = function () { ov.remove(); document.removeEventListener('keydown', onKey, true); };
    var onKey = function (e) { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', onKey, true);
    $('[data-k="back"]').addEventListener('click', close);

    $('[data-k="textOnly"]').checked = state.textOnly;
    $('[data-k="showText"]').checked = state.showText;
    $('[data-k="showGfx"]').checked = state.showGfx;
    $('[data-k="rangeOld"]').value = state.rangeOld;
    $('[data-k="rangeNew"]').value = state.rangeNew;
    ['textOnly', 'showText', 'showGfx'].forEach(function (k) {
      $('[data-k="' + k + '"]').addEventListener('change', function (e) { state[k] = e.target.checked; });
    });
    ['rangeOld', 'rangeNew'].forEach(function (k) {
      $('[data-k="' + k + '"]').addEventListener('input', function (e) { state[k] = e.target.value; });
    });
    $('[data-k="toggleSettings"]').addEventListener('click', function () { var s = $('.kpc-settings'); s.hidden = !s.hidden; });

    function refreshSlot(which) {
      var doc = state[which];
      var slot = $('[data-slot="' + which + '"]');
      slot.querySelector('.kpc-name').textContent = doc ? doc.name : 'No file selected';
      slot.querySelector('.kpc-name').title = doc ? doc.name : '';
      var thumb = slot.querySelector('.kpc-thumb');
      if (!doc) { thumb.innerHTML = 'Click or drop a file'; return; }
      thumb.textContent = 'Loading…';
      var mine = doc;
      renderPages(doc, [1], 0.35).then(function (imgs) {
        if (state[which] !== mine) return;
        var url = imgs[0];
        thumb.innerHTML = url ? '<img alt="">' : 'Preview unavailable';
        if (url) thumb.querySelector('img').src = url;
      }).catch(function () { if (state[which] === mine) thumb.textContent = 'Preview unavailable'; });
    }
    async function choose(which, file) {
      try {
        if (!file) file = await pickFile();
        if (!file) return;
        status('Reading ' + file.name + '…');
        state[which] = await fileToDoc(file);
        status('');
        refreshSlot(which);
      } catch (e) { status('Could not open that file: ' + (e && e.message || e), true); }
    }
    ['old', 'neu'].forEach(function (which) {
      var slot = $('[data-slot="' + which + '"]');
      slot.querySelector('.kpc-change').addEventListener('click', function () { choose(which); });
      var thumb = slot.querySelector('.kpc-thumb');
      thumb.addEventListener('click', function () { choose(which); });
      thumb.addEventListener('dragover', function (e) { e.preventDefault(); thumb.classList.add('drag'); });
      thumb.addEventListener('dragleave', function () { thumb.classList.remove('drag'); });
      thumb.addEventListener('drop', function (e) {
        e.preventDefault(); e.stopPropagation(); thumb.classList.remove('drag');
        var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) choose(which, f);
      });
      refreshSlot(which);
    });
    // a file dropped anywhere else on this screen fills the empty slot (old
    // first) — never the editor's own drop handler, never the browser
    ov.addEventListener('dragover', function (e) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
    ov.addEventListener('drop', function (e) {
      e.preventDefault();
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) choose(!state.old ? 'old' : 'neu', f);
    });
    $('.kpc-swap').addEventListener('click', function () {
      var t = state.old; state.old = state.neu; state.neu = t;
      var r = state.rangeOld; state.rangeOld = state.rangeNew; state.rangeNew = r;
      $('[data-k="rangeOld"]').value = state.rangeOld; $('[data-k="rangeNew"]').value = state.rangeNew;
      refreshSlot('old'); refreshSlot('neu');
    });
    $('[data-k="go"]').addEventListener('click', async function () {
      if (!state.old || !state.neu) { status('Choose both an old and a new file.', true); return; }
      var btn = this;
      btn.disabled = true;
      try {
        var result = await runCompare(state.old, state.neu, status);
        close();
        showResults(result);
      } catch (e) {
        console.error('[Compare]', e);
        status('Compare failed: ' + (e && e.message || e), true);
      } finally { btn.disabled = false; }
    });
  }
  function slotHtml(which, label) {
    return '<div class="kpc-slot" data-slot="' + which + '">' +
      '<div class="kpc-slot-label">' + label + '</div>' +
      '<div class="kpc-thumb" role="button" tabindex="0"></div>' +
      '<div class="kpc-name"></div>' +
      '<button class="kpc-btn kpc-change" type="button">Change File</button></div>';
  }

  // ── run ──────────────────────────────────────────────────────────────────
  // up to this many page pairs get the image/graphics check before results show
  var EAGER_GFX_PAIRS = 40;
  async function runCompare(oldDoc, newDoc, status) {
    status('Starting comparison engine…');
    var nOld = await pageCount(oldDoc), nNew = await pageCount(newDoc);
    var pagesOld = parseRange(state.rangeOld, nOld), pagesNew = parseRange(state.rangeNew, nNew);
    var doText = state.showText, doGfx = state.showGfx && !state.textOnly;
    var res = { old: oldDoc, neu: newDoc, pagesOld: pagesOld, pagesNew: pagesNew, oldPages: {}, newPages: {}, changes: [], gfx: [] };
    // Text only here. Page images are rendered lazily by the results view (a
    // 1,826-page pair rendered up front is gigabytes of PNGs → tab crash).
    async function readDoc(doc, pages, store, label) {
      for (var i = 0; i < pages.length; i++) {
        if (i % 5 === 0) status('Reading ' + label + ' text… page ' + (i + 1) + ' of ' + pages.length);
        store[pages[i]] = await pageWords(doc, pages[i] - 1);
      }
    }
    await readDoc(oldDoc, pagesOld, res.oldPages, 'old file');
    await readDoc(newDoc, pagesNew, res.newPages, 'new file');
    if (doText) {
      status('Comparing text…');
      var flat = function (pages, store) {
        var out = [];
        pages.forEach(function (p) { (store[p].words || []).forEach(function (w) { out.push({ page: p, w: w }); }); });
        return out;
      };
      var A = flat(pagesOld, res.oldPages), B = flat(pagesNew, res.newPages);
      res.wordsOld = A; res.wordsNew = B;
      var ops = [];
      patience(A.map(function (x) { return norm(x.w.t); }), B.map(function (x) { return norm(x.w.t); }), 0, A.length, 0, B.length, ops, 0);
      res.changes = groupChanges(ops);
    }
    res.doGfx = doGfx;
    var pairs = Math.min(pagesOld.length, pagesNew.length);
    // small documents: check every page pair now (one pair rendered at a time);
    // large ones: pairs are checked as they scroll into view (showResults)
    res.gfxLazy = doGfx && pairs > EAGER_GFX_PAIRS;
    if (doGfx && !res.gfxLazy) {
      for (var i = 0; i < pairs; i++) {
        status('Comparing images and graphics… page ' + (i + 1) + ' of ' + pairs);
        var po = res.oldPages[pagesOld[i]], pn = res.newPages[pagesNew[i]];
        if (!po || !pn) continue;
        var io = await renderPages(oldDoc, [pagesOld[i]], 1.5), inw = await renderPages(newDoc, [pagesNew[i]], 1.5);
        var uo = io[pagesOld[i] - 1], un = inw[pagesNew[i] - 1];
        if (!uo || !un) continue;
        var regions = await graphicsDiff(uo, un, po, pn);
        regions.forEach(function (r) { res.gfx.push({ oldPage: pagesOld[i], newPage: pagesNew[i], rect: r }); });
      }
    }
    status('');
    return res;
  }

  // ── results ──────────────────────────────────────────────────────────────
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function snippet(words, idx) {
    var t = idx.map(function (i) { return words[i].w.t; }).join(' ');
    return t.length > 140 ? t.slice(0, 137) + '…' : t;
  }
  function showResults(res) {
    ensureCss();
    var counts = { rep: 0, ins: 0, del: 0 };
    res.changes.forEach(function (c) { counts[c.type]++; });
    var root = document.createElement('div');
    root.className = 'kpc-res';
    // results screen: a stray file drop must not open in the editor behind it
    root.addEventListener('dragover', function (e) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'; });
    root.addEventListener('drop', function (e) { e.preventDefault(); });
    root.innerHTML =
      '<div class="kpc-res-head">' +
      '<div class="kpc-res-title">' + esc(res.old.name) + ' ⇄ ' + esc(res.neu.name) + '</div>' +
      '<span class="kpc-seg" role="group" aria-label="View">' +
      '<button type="button" data-view="both" class="on">Side by side</button><button type="button" data-view="old">Old</button><button type="button" data-view="neu">New</button></span>' +
      '<span class="kpc-zoom"><button type="button" data-z="out" title="Zoom out">−</button><span data-z="pct">100%</span><button type="button" data-z="in" title="Zoom in">+</button><button type="button" data-z="fit" title="Fit width">⤢</button></span>' +
      '<label class="kpc-chip" style="cursor:pointer"><input type="checkbox" data-show="rep" checked><span class="kpc-dot" style="background:#f39c12"></span>' + counts.rep + ' replaced</label>' +
      '<label class="kpc-chip" style="cursor:pointer"><input type="checkbox" data-show="ins" checked><span class="kpc-dot" style="background:#2ecc71"></span>' + counts.ins + ' inserted</label>' +
      '<label class="kpc-chip" style="cursor:pointer"><input type="checkbox" data-show="del" checked><span class="kpc-dot" style="background:#e74c3c"></span>' + counts.del + ' deleted</label>' +
      '<label class="kpc-chip" style="cursor:pointer"><input type="checkbox" data-show="gfx" checked><span class="kpc-dot" style="background:#3498db"></span>' + res.gfx.length + ' image/graphic</label>' +
      '<label class="kpc-chip" style="cursor:pointer"><input type="checkbox" data-k="sync" checked> Sync scroll</label>' +
      '<button class="kpc-btn" type="button" data-k="new">New compare</button>' +
      '<button class="kpc-btn" type="button" data-k="close">Close</button>' +
      '</div>' +
      '<div class="kpc-res-body"><div class="kpc-list"></div>' +
      '<div class="kpc-panes"><div class="kpc-pane" data-side="old"><div class="kpc-pane-label">Old: ' + esc(res.old.name) + '</div></div>' +
      '<div class="kpc-pane" data-side="neu"><div class="kpc-pane-label">New: ' + esc(res.neu.name) + '</div></div></div></div>';
    document.body.appendChild(root);
    var cleanups = [];
    var close = function () { cleanups.forEach(function (fn) { fn(); }); root.remove(); document.removeEventListener('keydown', onKey, true); };
    var onKey = function (e) { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', onKey, true);
    root.querySelector('[data-k="close"]').addEventListener('click', close);
    root.querySelector('[data-k="new"]').addEventListener('click', function () { close(); open(); });

    var paneOld = root.querySelector('[data-side="old"]'), paneNew = root.querySelector('[data-side="neu"]');
    var zoom = 1;
    var pageEls = { old: {}, neu: {} };
    function buildPane(pane, side, pages, store) {
      pages.forEach(function (p) {
        var pg = store[p];
        var el = document.createElement('div');
        el.className = 'kpc-page';
        el.style.width = (pg.width * 1.25 * zoom) + 'px';
        el.dataset.w = pg.width;
        // image comes later (lazy); the box already has the page's shape
        el.innerHTML = '<span class="kpc-page-n">Page ' + p + '</span>';
        el.style.aspectRatio = pg.width + ' / ' + pg.height;
        el.dataset.page = p; el.dataset.side = side; el.dataset.scale = '0';
        pane.appendChild(el);
        pageEls[side][p] = { el: el, pg: pg };
      });
    }
    buildPane(paneOld, 'old', res.pagesOld, res.oldPages);
    buildPane(paneNew, 'neu', res.pagesNew, res.newPages);
    // highlight helper: rect in points -> % of page so it scales with the image
    function addHl(side, page, r, cls, changeId, type) {
      var rec = pageEls[side][page];
      if (!rec) return null;
      var d = document.createElement('div');
      d.className = 'kpc-hl ' + cls + ' t-' + type;
      d.style.left = (r.x / rec.pg.width * 100) + '%';
      d.style.top = (r.top / rec.pg.height * 100) + '%';
      d.style.width = (r.w / rec.pg.width * 100) + '%';
      d.style.height = (r.h / rec.pg.height * 100) + '%';
      d.dataset.change = changeId;
      rec.el.appendChild(d);
      return d;
    }
    // merge a change's consecutive words on the same line into one box
    function boxesFor(words, idx) {
      var boxes = [];
      idx.forEach(function (i) {
        var it = words[i], last = boxes[boxes.length - 1];
        if (last && last.page === it.page && Math.abs(last.top - it.w.top) < it.w.h * 0.5 && it.w.x >= last.x - 1) {
          last.w = Math.max(last.w, it.w.x + it.w.w - last.x);
        } else boxes.push({ page: it.page, x: it.w.x, top: it.w.top, w: it.w.w, h: it.w.h });
      });
      return boxes;
    }
    var list = root.querySelector('.kpc-list');
    var items = [];
    res.changes.forEach(function (c, ci) {
      var id = 't' + ci;
      var oldBoxes = boxesFor(res.wordsOld, c.oldIdx), newBoxes = boxesFor(res.wordsNew, c.newIdx);
      oldBoxes.forEach(function (b) { addHl('old', b.page, b, c.type === 'rep' ? 'rep' : 'del', id, c.type); });
      newBoxes.forEach(function (b) { addHl('neu', b.page, b, c.type === 'rep' ? 'rep' : 'ins', id, c.type); });
      // where an insertion lands in the old file (or a deletion in the new): a caret
      var caret = function (side, words, anchor) {
        if (anchor < 0 || !words[anchor]) return;
        var w = words[anchor];
        addHl(side, w.page, { x: w.w.x + w.w.w, top: w.w.top, w: 1, h: w.w.h }, 'caret', id, c.type);
      };
      if (c.type === 'ins') caret('old', res.wordsOld, c.anchorOld);
      if (c.type === 'del') caret('neu', res.wordsNew, c.anchorNew);
      var pOld = oldBoxes[0] ? oldBoxes[0].page : (res.wordsOld[c.anchorOld] ? res.wordsOld[c.anchorOld].page : null);
      var pNew = newBoxes[0] ? newBoxes[0].page : (res.wordsNew[c.anchorNew] ? res.wordsNew[c.anchorNew].page : null);
      var label = c.type === 'rep' ? 'Replaced' : c.type === 'ins' ? 'Inserted' : 'Deleted';
      items.push({ id: id, type: c.type, html:
        '<div class="kpc-item-h"><span>' + label + ' text</span><span>' + (pOld ? 'old p' + pOld : '') + (pOld && pNew ? ' · ' : '') + (pNew ? 'new p' + pNew : '') + '</span></div>' +
        (c.oldIdx.length ? '<div class="kpc-old">' + esc(snippet(res.wordsOld, c.oldIdx)) + '</div>' : '') +
        (c.newIdx.length ? '<div class="kpc-new">' + esc(snippet(res.wordsNew, c.newIdx)) + '</div>' : '') });
    });
    res.gfx.forEach(function (g, gi) {
      var id = 'g' + gi;
      addHl('old', g.oldPage, g.rect, 'gfx', id, 'gfx');
      addHl('neu', g.newPage, g.rect, 'gfx', id, 'gfx');
      items.push({ id: id, type: 'gfx', html: '<div class="kpc-item-h"><span>Image / graphic changed</span><span>old p' + g.oldPage + ' · new p' + g.newPage + '</span></div>' });
    });
    if (res.pagesOld.length !== res.pagesNew.length) {
      items.unshift({ id: '', html: '<div class="kpc-item-h"><span>Page count differs</span></div><div>' + res.pagesOld.length + ' page(s) compared in the old file, ' + res.pagesNew.length + ' in the new file.</div>' });
    }
    if (res.gfxLazy) {
      items.push({ id: '', html: '<div class="kpc-item-h"><span>Large document</span></div><div>Images and graphics are checked page by page as you scroll; changes found are added to this list.</div>' });
    }
    if (!items.length) list.innerHTML = '<div class="kpc-empty">No differences found.</div>';
    items.forEach(addItem);
    function addItem(it) {
      var d = document.createElement('div');
      d.className = 'kpc-item' + (it.type ? ' t-' + it.type : '');
      d.innerHTML = it.html;
      if (it.id) d.addEventListener('click', function () {
        list.querySelectorAll('.kpc-item.active').forEach(function (x) { x.classList.remove('active'); });
        d.classList.add('active');
        jump(it.id);
      });
      list.appendChild(d);
    }
    var syncing = false;
    function jump(id) {
      syncing = true;
      [paneOld, paneNew].forEach(function (pane) {
        var hl = pane.querySelector('.kpc-hl[data-change="' + id + '"]');
        if (!hl) return;
        var pr = pane.getBoundingClientRect(), hr = hl.getBoundingClientRect();
        pane.scrollTop += hr.top - pr.top - pr.height / 3;
        hl.classList.remove('flash'); void hl.offsetWidth; hl.classList.add('flash');
      });
      setTimeout(function () { syncing = false; }, 120);
    }
    // highlight type toggles (also filter the list)
    root.querySelectorAll('[data-show]').forEach(function (cb) {
      cb.addEventListener('change', function () { root.classList.toggle('hide-' + cb.dataset.show, !cb.checked); });
    });
    // view: side by side / old only / new only
    root.dataset.view = 'both';
    root.querySelectorAll('.kpc-seg [data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        root.querySelectorAll('.kpc-seg [data-view]').forEach(function (x) { x.classList.toggle('on', x === b); });
        var visible = root.dataset.view === 'neu' ? paneNew : paneOld;
        var frac = visible.scrollHeight > visible.clientHeight ? visible.scrollTop / (visible.scrollHeight - visible.clientHeight) : 0;
        root.dataset.view = b.dataset.view;
        // keep the reading position when switching
        [paneOld, paneNew].forEach(function (pn) { pn.scrollTop = frac * Math.max(0, pn.scrollHeight - pn.clientHeight); });
        if (zoom > 1) scheduleSharpen();
      });
    });
    // zoom (buttons, Ctrl/Cmd + wheel, trackpad pinch); keeps the point under view
    var pct = root.querySelector('[data-z="pct"]');
    function setZoom(z, anchorPane, ax, ay) {
      z = Math.max(0.25, Math.min(5, z));
      var panes = [paneOld, paneNew];
      var keep = panes.map(function (pn) {
        var x = ax != null && pn === anchorPane ? ax : pn.clientWidth / 2, y = ay != null && pn === anchorPane ? ay : pn.clientHeight / 2;
        return { pn: pn, x: x, y: y, fx: (pn.scrollLeft + x) / Math.max(1, pn.scrollWidth), fy: (pn.scrollTop + y) / Math.max(1, pn.scrollHeight) };
      });
      zoom = z;
      root.querySelectorAll('.kpc-page').forEach(function (el) { el.style.width = (Number(el.dataset.w) * 1.25 * zoom) + 'px'; });
      pct.textContent = Math.round(zoom * 100) + '%';
      scheduleSharpen();
      syncing = true;
      keep.forEach(function (k) {
        k.pn.scrollLeft = k.fx * k.pn.scrollWidth - k.x;
        k.pn.scrollTop = k.fy * k.pn.scrollHeight - k.y;
      });
      requestAnimationFrame(function () { syncing = false; });
    }
    // ── lazy page images ──────────────────────────────────────────────────
    // Only pages in or near view hold an image (rendered at the resolution the
    // zoom needs); pages far away drop theirs, so memory stays flat however
    // long the documents are.
    var near = new Set(), renderQ = [], rendering = false, gfxDone = {};
    var pairOf = { old: {}, neu: {} };
    res.pagesOld.forEach(function (p, i) { if (i < res.pagesNew.length) pairOf.old[p] = i; });
    res.pagesNew.forEach(function (p, i) { if (i < res.pagesOld.length) pairOf.neu[p] = i; });
    function needScale() { return Math.max(1, Math.min(4, 1.25 * zoom * (window.devicePixelRatio || 1))); }
    function enqueue(el) { if (renderQ.indexOf(el) < 0) renderQ.push(el); pump(); }
    async function pump() {
      if (rendering) return;
      rendering = true;
      try {
        while (renderQ.length && root.isConnected) {
          var el = renderQ.shift();
          if (!near.has(el) || el.offsetParent === null) continue;   // scrolled away / hidden side
          var need = needScale();
          if (Number(el.dataset.scale) >= need * 0.95) continue;
          var side = el.dataset.side, p = Number(el.dataset.page);
          var imgs;
          try { imgs = await renderPages(side === 'old' ? res.old : res.neu, [p], need); } catch (_) { imgs = {}; }
          var url = imgs[p - 1];
          if (!root.isConnected) return;
          if (!url) {
            if (!el.querySelector('.kpc-empty')) el.insertAdjacentHTML('beforeend', '<div class="kpc-empty">Page could not be rendered</div>');
            el.dataset.scale = '99';
            continue;
          }
          if (!near.has(el)) continue;
          var img = el.querySelector('img');
          if (!img) { img = document.createElement('img'); img.alt = ''; el.insertBefore(img, el.firstChild); }
          img.src = url;
          el.dataset.scale = String(need);
          el.__url = url;
          if (res.gfxLazy) checkPair(side, p);
        }
      } finally { rendering = false; }
    }
    function unload(el) {
      var img = el.querySelector('img');
      if (img) img.remove();
      el.__url = null;
      el.dataset.scale = '0';
    }
    // large documents: image/graphics diff of a page pair once both are rendered
    var gfxChip = root.querySelector('[data-show="gfx"]').parentNode;
    async function checkPair(side, p) {
      var i = pairOf[side][p];
      if (i == null || gfxDone[i]) return;
      var eo = pageEls.old[res.pagesOld[i]], en = pageEls.neu[res.pagesNew[i]];
      if (!eo || !en || !eo.el.__url || !en.el.__url) return;
      gfxDone[i] = true;
      var regions = [];
      try { regions = await graphicsDiff(eo.el.__url, en.el.__url, eo.pg, en.pg); } catch (_) {}
      regions.forEach(function (r) {
        var g = { oldPage: res.pagesOld[i], newPage: res.pagesNew[i], rect: r }, id = 'g' + res.gfx.length;
        res.gfx.push(g);
        addHl('old', g.oldPage, r, 'gfx', id, 'gfx');
        addHl('neu', g.newPage, r, 'gfx', id, 'gfx');
        addItem({ id: id, type: 'gfx', html: '<div class="kpc-item-h"><span>Image / graphic changed</span><span>old p' + g.oldPage + ' · new p' + g.newPage + '</span></div>' });
      });
      if (regions.length) {
        var empty = list.querySelector(':scope > .kpc-empty');
        if (empty) empty.remove();
        gfxChip.lastChild.textContent = res.gfx.length + ' image/graphic';
      }
    }
    function distToView(el) {
      var pr = el.parentElement.getBoundingClientRect(), r = el.getBoundingClientRect();
      return Math.abs((r.top + r.bottom) / 2 - (pr.top + pr.bottom) / 2);
    }
    // one observer per pane: the pane is the scroller, so its margin is what
    // "near" means (a viewport-rooted margin would be clipped by the pane)
    function onIntersect(entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { near.add(en.target); if (renderQ.indexOf(en.target) < 0) renderQ.push(en.target); }
        else { near.delete(en.target); unload(en.target); }
      });
      // nearest first: the pages actually on screen render before the margin ones
      renderQ.sort(function (x, y) { return distToView(x) - distToView(y); });
      pump();
    }
    var observers = [paneOld, paneNew].map(function (pane) {
      var o = new IntersectionObserver(onIntersect, { root: pane, rootMargin: '150% 0px 150% 0px' });
      pane.querySelectorAll('.kpc-page').forEach(function (el) { o.observe(el); });
      return o;
    });
    // after zooming settles, re-render the pages in view at the new resolution
    var sharpenTimer = null;
    function scheduleSharpen() {
      clearTimeout(sharpenTimer);
      sharpenTimer = setTimeout(function () {
        near.forEach(function (el) { if (renderQ.indexOf(el) < 0) renderQ.push(el); });
        renderQ.sort(function (x, y) { return distToView(x) - distToView(y); });
        pump();
      }, 350);
    }
    cleanups.push(function () { observers.forEach(function (o) { o.disconnect(); }); renderQ.length = 0; near.clear(); });
    root.querySelector('[data-z="in"]').addEventListener('click', function () { setZoom(zoom * 1.25); });
    root.querySelector('[data-z="out"]').addEventListener('click', function () { setZoom(zoom / 1.25); });
    root.querySelector('[data-z="fit"]').addEventListener('click', function () {
      var pane = root.dataset.view === 'neu' ? paneNew : paneOld;
      var widest = 0;
      root.querySelectorAll('.kpc-page').forEach(function (el) { widest = Math.max(widest, Number(el.dataset.w) || 0); });
      if (widest) setZoom((pane.clientWidth - 32) / (widest * 1.25));
    });
    [paneOld, paneNew].forEach(function (pn) {
      pn.addEventListener('wheel', function (e) {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        var r = pn.getBoundingClientRect();
        setZoom(zoom * Math.exp(-e.deltaY * 0.0025), pn, e.clientX - r.left, e.clientY - r.top);
      }, { passive: false });
    });
    root.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom(zoom * 1.25); }
      else if (e.key === '-') { e.preventDefault(); setZoom(zoom / 1.25); }
      else if (e.key === '0') { e.preventDefault(); setZoom(1); }
    });
    root.tabIndex = -1; root.focus();
    var syncBox = root.querySelector('[data-k="sync"]');
    function syncFrom(src, dst) {
      src.addEventListener('scroll', function () {
        if (syncing || !syncBox.checked) return;
        var max = src.scrollHeight - src.clientHeight, dmax = dst.scrollHeight - dst.clientHeight;
        if (max <= 0 || dmax <= 0) return;
        syncing = true;
        dst.scrollTop = src.scrollTop / max * dmax;
        dst.scrollLeft = src.scrollLeft;
        requestAnimationFrame(function () { syncing = false; });
      });
    }
    syncFrom(paneOld, paneNew); syncFrom(paneNew, paneOld);
  }

  window.__kpCompare = { open: open, _run: async function (o, n, st) { var r = await runCompare(o, n, st || function () {}); showResults(r); return r; }, _diff: function (a, b) { var o = []; patience(a, b, 0, a.length, 0, b.length, o, 0); return groupChanges(o); } };
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest && e.target.closest('[data-kp-compare]');
    if (!t) return;
    e.preventDefault();
    var menu = t.closest('.menu-dropdown');
    if (menu && typeof menu.blur === 'function') menu.blur();
    open();
  });
})();
