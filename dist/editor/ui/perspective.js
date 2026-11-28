// perspective.js — "Fix perspective": drag four handles onto the
// corners of the document in a photo/scan, Apply, and the page is replaced by
// a perspective-corrected version (the chosen quad stretched to the full page).
// window.__kpPerspective.open()
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__kpPerspective) return;

  function currentPageDiv() {
    var idx = Number(window.__currentPageIndex);
    if (!Number.isFinite(idx) || idx < 0) idx = 0;
    return document.querySelector('.pdf-page[data-page-index="' + idx + '"]') || document.querySelector('.pdf-page');
  }

  // Homography mapping (x,y) in the unit output square's pixel space to the
  // source quad: solve the 8 unknowns from the 4 correspondences.
  function homography(src, dst) {
    var A = [], b = [];
    for (var i = 0; i < 4; i++) {
      var x = src[i][0], y = src[i][1], u = dst[i][0], v = dst[i][1];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    // Gaussian elimination with partial pivoting
    for (var c = 0; c < 8; c++) {
      var p = c;
      for (var r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      var t = A[c]; A[c] = A[p]; A[p] = t; var tb = b[c]; b[c] = b[p]; b[p] = tb;
      if (Math.abs(A[c][c]) < 1e-12) return null;
      for (var r2 = c + 1; r2 < 8; r2++) {
        var f = A[r2][c] / A[c][c];
        for (var k = c; k < 8; k++) A[r2][k] -= f * A[c][k];
        b[r2] -= f * b[c];
      }
    }
    var h = new Array(8);
    for (var i2 = 7; i2 >= 0; i2--) {
      var sum = b[i2];
      for (var k2 = i2 + 1; k2 < 8; k2++) sum -= A[i2][k2] * h[k2];
      h[i2] = sum / A[i2][i2];
    }
    return h;
  }

  function warp(srcCanvas, quadPx, outW, outH) {
    var sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
    var sw = srcCanvas.width, sh = srcCanvas.height;
    var sd = sctx.getImageData(0, 0, sw, sh).data;
    var H = homography([[0, 0], [outW, 0], [outW, outH], [0, outH]], quadPx);
    if (!H) throw new Error('Those 4 points do not form a usable shape.');
    var out = new ImageData(outW, outH), od = out.data;
    for (var y = 0; y < outH; y++) {
      for (var x = 0; x < outW; x++) {
        var den = H[6] * x + H[7] * y + 1;
        var u = (H[0] * x + H[1] * y + H[2]) / den;
        var v = (H[3] * x + H[4] * y + H[5]) / den;
        var o = (y * outW + x) * 4;
        if (u < 0 || v < 0 || u > sw - 1 || v > sh - 1) { od[o] = od[o + 1] = od[o + 2] = 255; od[o + 3] = 255; continue; }
        var x0 = u | 0, y0 = v | 0, x1 = Math.min(sw - 1, x0 + 1), y1 = Math.min(sh - 1, y0 + 1);
        var fx = u - x0, fy = v - y0;
        var i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4, i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
        for (var c = 0; c < 3; c++) {
          od[o + c] = (sd[i00 + c] * (1 - fx) + sd[i10 + c] * fx) * (1 - fy) + (sd[i01 + c] * (1 - fx) + sd[i11 + c] * fx) * fy;
        }
        od[o + 3] = 255;
      }
    }
    return out;
  }

  async function deflate(bytes) {
    var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // One page, MediaBox = the ORIGINAL page size in points, image lossless.
  async function singleImagePagePdf(imageData, pageW, pageH) {
    var w = imageData.width, h = imageData.height, px = imageData.data;
    var rgb = new Uint8Array(w * h * 3);
    for (var i = 0, j = 0; i < px.length; i += 4, j += 3) { rgb[j] = px[i]; rgb[j + 1] = px[i + 1]; rgb[j + 2] = px[i + 2]; }
    var z = await deflate(rgb);
    var enc = new TextEncoder();
    var content = enc.encode('q ' + pageW.toFixed(3) + ' 0 0 ' + pageH.toFixed(3) + ' 0 0 cm /Im0 Do Q\n');
    var parts = [], offsets = [], len = 0;
    function push(b) { parts.push(b); len += b.length; }
    push(enc.encode('%PDF-1.7\n'));
    var objs = [
      enc.encode('<< /Type /Catalog /Pages 2 0 R >>'),
      enc.encode('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
      enc.encode('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageW.toFixed(3) + ' ' + pageH.toFixed(3) + '] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>'),
      [enc.encode('<< /Type /XObject /Subtype /Image /Width ' + w + ' /Height ' + h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ' + z.length + ' >>\nstream\n'), z, enc.encode('\nendstream')],
      [enc.encode('<< /Length ' + content.length + ' >>\nstream\n'), content, enc.encode('endstream')]
    ];
    objs.forEach(function (o, k) {
      offsets.push(len);
      push(enc.encode((k + 1) + ' 0 obj\n'));
      (Array.isArray(o) ? o : [o]).forEach(push);
      push(enc.encode('\nendobj\n'));
    });
    var xref = len;
    var x = 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
    offsets.forEach(function (off) { x += String(off).padStart(10, '0') + ' 00000 n \n'; });
    x += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    push(enc.encode(x));
    var out = new Uint8Array(len), at = 0;
    parts.forEach(function (b) { out.set(b, at); at += b.length; });
    return out;
  }

  async function replacePage(pageIndex, pagePdf) {
    var api = window.__pdfPageOps;
    var src = window.__pdfFileBytes;
    if (!api || typeof api.buildCustomPdf !== 'function' || !(src instanceof Uint8Array)) throw new Error('Page tools unavailable.');
    var total = await api.getPageCount(src);
    var plan = [];
    for (var i = 0; i < total; i++) plan.push(i === pageIndex ? { pdfIndex: 1, pageNumber: 0 } : { pdfIndex: 0, pageNumber: i });
    var merged = await api.buildCustomPdf([src, pagePdf], plan);
    await window.__pdfLoadBytes(merged, window.__currentPdfFileName__ || 'document.pdf');
    window.__pdfHasUnsavedStructuralChanges = true;
    if (typeof window.__pdfGoToPageNumber === 'function') window.__pdfGoToPageNumber(pageIndex + 1);
  }

  var active = null;

  async function open() {
    if (active) return;
    if ((window.__PDF_EDIT_MODE_ENABLED === true || window.__PDF_JSON_EDIT_MODE_ACTIVE === true) &&
        typeof window.__pdfSetEditModeActive === 'function') {
      await window.__pdfSetEditModeActive(false); // commits edits first
    }
    var pageDiv = currentPageDiv();
    if (!pageDiv || !pageDiv.__pdfPageData) { alert('Open a page first.'); return; }
    var pageIndex = Number(pageDiv.dataset.pageIndex) || 0;

    // The overlay lives on <body> in SCREEN space, tracking the page's
    // on-screen rectangle. Inside the page it inherited the page's CSS scale
    // (handles shrank to a few px when zoomed out — impossible on a phone) and
    // the page's own touch handling (scroll / long-press selection) took the
    // touches before the handles did on Android.
    var ov = document.createElement('div');
    ov.className = 'kp-persp-overlay';
    ov.style.cssText = 'position:fixed;z-index:9999;pointer-events:none;';
    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none;');
    var shade = document.createElementNS(svgNS, 'path');
    shade.setAttribute('fill', 'rgba(15,23,42,.35)');
    shade.setAttribute('fill-rule', 'evenodd');
    var accent = getComputedStyle(document.documentElement).getPropertyValue('--active').trim() || '#2f6fe4';
    var poly = document.createElementNS(svgNS, 'polygon');
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', accent);
    poly.setAttribute('stroke-width', '2');
    svg.appendChild(shade); svg.appendChild(poly); ov.appendChild(svg);
    // corners: TL, TR, BR, BL in 0..1 page space
    var pts = [[0.04, 0.04], [0.96, 0.04], [0.96, 0.96], [0.04, 0.96]];
    var dragging = -1;
    var handles = pts.map(function (_, i) {
      // 44px touch target (finger size) around a 22px visible dot
      var h = document.createElement('div');
      h.title = ['Top-left', 'Top-right', 'Bottom-right', 'Bottom-left'][i] + ' corner';
      h.style.cssText = 'position:absolute;width:44px;height:44px;margin:-22px 0 0 -22px;display:flex;align-items:center;justify-content:center;cursor:grab;touch-action:none;pointer-events:auto;-webkit-tap-highlight-color:transparent;';
      var dot = document.createElement('div');
      dot.style.cssText = 'width:22px;height:22px;border-radius:50%;background:#fff;border:3px solid ' + accent + ';box-shadow:0 1px 5px rgba(0,0,0,.45);box-sizing:border-box;pointer-events:none;';
      h.appendChild(dot);
      ov.appendChild(h);
      h.addEventListener('pointerdown', function (e) {
        e.preventDefault(); e.stopPropagation();
        try { h.setPointerCapture(e.pointerId); } catch (_) {}
        dragging = i;
        h.style.cursor = 'grabbing';
        dot.style.transform = 'scale(1.25)';
        var move = function (ev) {
          ev.preventDefault();
          var r = pageRect();
          pts[i] = [Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height))];
          paint();
        };
        var up = function () {
          dragging = -1;
          h.style.cursor = 'grab';
          dot.style.transform = '';
          h.removeEventListener('pointermove', move);
          h.removeEventListener('pointerup', up);
          h.removeEventListener('pointercancel', up);
        };
        h.addEventListener('pointermove', move);
        h.addEventListener('pointerup', up);
        h.addEventListener('pointercancel', up);
      });
      // Older Android WebViews: keep the browser from scrolling mid-drag.
      h.addEventListener('touchstart', function (e) { e.preventDefault(); }, { passive: false });
      h.addEventListener('touchmove', function (e) { e.preventDefault(); }, { passive: false });
      return h;
    });
    function pageRect() { return pageDiv.getBoundingClientRect(); }
    function paint() {
      var r = pageRect();
      ov.style.left = r.left + 'px'; ov.style.top = r.top + 'px';
      ov.style.width = r.width + 'px'; ov.style.height = r.height + 'px';
      svg.setAttribute('viewBox', '0 0 ' + r.width + ' ' + r.height);
      var P = pts.map(function (p) { return [p[0] * r.width, p[1] * r.height]; });
      poly.setAttribute('points', P.map(function (p) { return p.join(','); }).join(' '));
      shade.setAttribute('d', 'M0,0H' + r.width + 'V' + r.height + 'H0Z M' + P.map(function (p) { return p.join(','); }).join(' L') + 'Z');
      handles.forEach(function (h, i) { h.style.left = P[i][0] + 'px'; h.style.top = P[i][1] + 'px'; });
    }
    document.body.appendChild(ov);
    // follow the page while the viewer scrolls / zooms
    var raf = 0, lastKey = '';
    (function track() {
      var r = pageRect(), key = [r.left, r.top, r.width, r.height].map(Math.round).join(',');
      if (key !== lastKey) { lastKey = key; paint(); }
      raf = requestAnimationFrame(track);
    })();

    // Theme-aware (KeyPDF's --surface-2/--text/--active switch with
    // html.theme-dark); scoped + !important so the app's button rules can't win.
    if (!document.getElementById('kp-persp-css')) {
      var st = document.createElement('style');
      st.id = 'kp-persp-css';
      st.textContent =
        '.kp-persp-bar{position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom, 0px));transform:translateX(-50%);z-index:10000;display:flex;gap:8px;align-items:center;' +
        'background:var(--surface-2,#fff)!important;color:var(--text,#1f2937)!important;border:1px solid var(--border,#d9dde3);border-radius:10px;padding:8px 10px;box-shadow:0 6px 24px rgba(0,0,0,.3);font:13px system-ui,-apple-system,"Segoe UI",sans-serif}' +
        '.kp-persp-bar{width:max-content;max-width:calc(100vw - 32px);box-sizing:border-box}' +
        '.kp-persp-bar span{color:var(--text,#1f2937)!important;margin-right:6px;flex:1 1 auto;min-width:0;line-height:1.35}' +
        '.kp-persp-bar button{flex:0 0 auto}' +
        // phones: sit above the bottom tool bar
        '@media (max-width:760px){.kp-persp-bar{bottom:calc(96px + env(safe-area-inset-bottom, 0px))}}' +
        '.kp-persp-bar button{font:inherit!important;border-radius:7px!important;padding:6px 13px!important;cursor:pointer;border:1px solid var(--border,#d9dde3)!important;' +
        'background:var(--surface-sunken,#eff1f4)!important;color:var(--text,#1f2937)!important}' +
        '.kp-persp-bar button.kp-persp-apply{background:var(--active,#2f6fe4)!important;border-color:var(--active,#2f6fe4)!important;color:#fff!important}' +
        '.kp-persp-bar button:disabled{opacity:.6;cursor:default}';
      document.head.appendChild(st);
    }
    var bar = document.createElement('div');
    bar.className = 'kp-persp-bar';
    bar.innerHTML = '<span>Drag the corners onto the page’s edges</span>';
    var apply = document.createElement('button');
    apply.textContent = 'Apply';
    apply.className = 'kp-persp-apply';
    var cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    bar.appendChild(cancel); bar.appendChild(apply);
    document.body.appendChild(bar);

    function close() {
      window.removeEventListener('resize', paint);
      cancelAnimationFrame(raf);
      ov.remove(); bar.remove(); active = null;
    }
    cancel.addEventListener('click', function () { window.__kpAfterPerspective = null; close(); });
    apply.addEventListener('click', async function () {
      apply.disabled = cancel.disabled = true;
      apply.textContent = 'Fixing…';
      try {
        var pd = pageDiv.__pdfPageData;
        var W = Number(pd.width) || 612, Hh = Number(pd.height) || 792;
        var je = window.__pdfJsonPageEditor;
        if (!je || typeof je.renderPageRaster !== 'function') throw new Error('Renderer unavailable.');
        // enough pixels for small print, within canvas limits
        var scale = Math.max(1, Math.min(4, 3300 / Math.max(W, Hh)));
        var src = await je.renderPageRaster(pd, W, Hh, scale);
        if (!src || !src.width) throw new Error('Could not render the page.');
        var quad = pts.map(function (p) { return [p[0] * src.width, p[1] * src.height]; });
        // The document's own proportions come from the quad (as scanner apps
        // do): width = longer of top/bottom edges, height = longer of the
        // sides. Stretching it to the old page's shape distorted its width.
        var d = function (a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); };
        var outW = Math.max(1, Math.round(Math.max(d(quad[0], quad[1]), d(quad[3], quad[2]))));
        var outH = Math.max(1, Math.round(Math.max(d(quad[0], quad[3]), d(quad[1], quad[2]))));
        var out = warp(src, quad, outW, outH);
        // same pixels-per-point as the render, so the page keeps its scale
        var pdf = await singleImagePagePdf(out, outW / scale, outH / scale);
        close();
        await replacePage(pageIndex, pdf);
        // one-shot follow-up (e.g. "Before scanning" → scan the fixed page)
        var after = window.__kpAfterPerspective;
        window.__kpAfterPerspective = null;
        if (typeof after === 'function') { try { await after(); } catch (_) {} }
      } catch (err) {
        alert('Fix perspective failed: ' + (err && err.message || err));
        apply.disabled = cancel.disabled = false;
        apply.textContent = 'Apply';
      }
    });
    window.addEventListener('resize', paint);
    paint();
    active = { close: close, pts: pts, apply: function () { apply.click(); } };
    return active;
  }

  window.__kpPerspective = { open: open, _warp: warp, _homography: homography };
})();
