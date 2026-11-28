/* KeyPDF vector object editor — select / move / rotate / delete individual
 * vector graphics (paths) in a PDF.
 *
 * A "vector object" is one painted path in a page content stream: its
 * construction ops (m,l,c,v,y,re,h) through its paint op (S,s,f,F,B,b and star
 * variants).
 * We parse the DECODED content stream, track the graphics-state CTM (q/Q + cm)
 * so each object gets a device/page-space bounding box, and record the byte
 * range of the object so we can rewrite it:
 *   delete → remove those bytes;
 *   move   → wrap them in `q <translate> … Q` (translate computed via inverse
 *            CTM so it moves by the requested page-space delta);
 *   rotate → wrap in `q <rotate about centre> … Q`.
 * The rewritten stream is saved with NativePDFWriter and re-applied. */
(function () {
  if (typeof window === 'undefined' || window.__pdfVectorEditor) return;

  function mul(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  }
  function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }

  var CONSTRUCT = { m: 2, l: 2, c: 6, v: 4, y: 4, re: 4, h: 0 };
  var PAINT = { S: 1, s: 1, f: 1, F: 1, 'f*': 1, B: 1, 'B*': 1, b: 1, 'b*': 1, n: 1 };

  // Parse a decoded content-stream string into painted vector objects.
  // Returns [{ index, ctm, bbox:{x0,y0,x1,y1}, paint, clip, byteStart, byteEnd }].
  function parseVectorObjects(content) {
    var objs = [];
    var ctm = [1, 0, 0, 1, 0, 0];
    var stack = [];
    var nums = [], numStart = -1;
    var pathActive = false, pathStart = -1, pts = [], sawClip = false, isText = 0;
    var re = /(-?\d*\.?\d+(?:[eE][-+]?\d+)?)|([A-Za-z]+\*?|"|')|(\/[^\s\/<>\[\]()]+)|(\((?:[^()\\]|\\.)*\)|<[0-9A-Fa-f\s]*>)|(<<|>>|\[|\])/g;
    var m;
    while ((m = re.exec(content))) {
      if (m[1] !== undefined) { if (!nums.length) numStart = m.index; nums.push(parseFloat(m[1])); continue; }
      if (m[3] !== undefined || m[4] !== undefined || m[5] !== undefined) { nums = []; continue; } // name / string / bracket
      var op = m[2];
      if (op === 'BT') { isText++; nums = []; continue; }
      if (op === 'ET') { if (isText) isText--; nums = []; continue; }
      if (op === 'q') { stack.push(ctm.slice()); nums = []; continue; }
      if (op === 'Q') { if (stack.length) ctm = stack.pop(); nums = []; continue; }
      if (op === 'cm') { if (nums.length >= 6) ctm = mul(ctm, nums.slice(-6)); nums = []; continue; }
      if (isText) { nums = []; continue; } // ignore path ops inside text objects
      if (op === 'W' || op === 'W*') { sawClip = true; nums = []; continue; }
      if (Object.prototype.hasOwnProperty.call(CONSTRUCT, op)) {
        if (!pathActive) { pathActive = true; pathStart = (numStart >= 0 ? numStart : m.index); pts = []; sawClip = false; }
        var a = nums;
        if (op === 'm' || op === 'l') { pts.push([a[a.length - 2], a[a.length - 1]]); }
        else if (op === 'c') { pts.push([a[a.length - 6], a[a.length - 5]], [a[a.length - 4], a[a.length - 3]], [a[a.length - 2], a[a.length - 1]]); }
        else if (op === 'v' || op === 'y') { pts.push([a[a.length - 4], a[a.length - 3]], [a[a.length - 2], a[a.length - 1]]); }
        else if (op === 're') { var x = a[a.length - 4], y = a[a.length - 3], w = a[a.length - 2], h = a[a.length - 1]; pts.push([x, y], [x + w, y], [x + w, y + h], [x, y + h]); }
        nums = []; continue;
      }
      if (Object.prototype.hasOwnProperty.call(PAINT, op)) {
        if (pathActive) {
          var byteEnd = m.index + op.length;
          var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (var i = 0; i < pts.length; i++) { var d = apply(ctm, pts[i][0], pts[i][1]); if (d[0] < minX) minX = d[0]; if (d[0] > maxX) maxX = d[0]; if (d[1] < minY) minY = d[1]; if (d[1] > maxY) maxY = d[1]; }
          if (isFinite(minX) && op !== 'n') { // 'n' = no-op (clip only) → not a visible object
            objs.push({
              index: objs.length, ctm: ctm.slice(),
              bbox: { x0: minX, y0: minY, x1: maxX, y1: maxY },
              paint: op, clip: sawClip, byteStart: pathStart, byteEnd: byteEnd
            });
          }
          pathActive = false; pts = []; sawClip = false;
        }
        nums = []; continue;
      }
      // any other operator (color, line width, gs, etc.)
      nums = [];
    }
    return objs;
  }

  function invert(m) {
    var a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5];
    var det = a * d - b * c; if (!det) return null;
    return [d / det, -b / det, -c / det, a / det, (-d * e + c * f) / det, (b * e - a * f) / det];
  }
  function translate(x, y) { return [1, 0, 0, 1, x, y]; }
  // Transform to insert (as `<T> cm`) around an object's ops so the RENDERED
  // object moves by (dx,dy) in page space. T = ctmLinear^-1 · (dx,dy).
  function moveTransform(ctm, dx, dy) {
    var inv = invert(ctm) || [1, 0, 0, 1, 0, 0];
    return translate(inv[0] * dx + inv[2] * dy, inv[1] * dx + inv[3] * dy);
  }
  // Rotate the rendered object by theta (radians) about device-space (cx,cy).
  // T = ctm^-1 · [translate(c)·rotate·translate(-c)] · ctm.
  function rotateTransform(ctm, theta, cx, cy) {
    var cos = Math.cos(theta), sin = Math.sin(theta);
    var rot = [cos, sin, -sin, cos, 0, 0];
    var rDev = mul(mul(translate(cx, cy), rot), translate(-cx, -cy));
    var inv = invert(ctm) || [1, 0, 0, 1, 0, 0];
    return mul(mul(inv, rDev), ctm);
  }
  function fmt(m) { return m.map(function (n) { return (Math.round(n * 10000) / 10000); }).join(' '); }

  // Produce the new content string for an edit on `obj`.
  function editContent(content, obj, op) {
    if (op.type === 'delete') return content.slice(0, obj.byteStart) + content.slice(obj.byteEnd);
    var T;
    if (op.type === 'move') T = moveTransform(obj.ctm, op.dx || 0, op.dy || 0);
    else if (op.type === 'rotate') {
      var cx = (obj.bbox.x0 + obj.bbox.x1) / 2, cy = (obj.bbox.y0 + obj.bbox.y1) / 2;
      T = rotateTransform(obj.ctm, op.theta || 0, cx, cy);
    } else return content;
    return content.slice(0, obj.byteStart) + '\nq ' + fmt(T) + ' cm\n' +
      content.slice(obj.byteStart, obj.byteEnd) + '\nQ\n' + content.slice(obj.byteEnd);
  }

  // Apply an edit to the vector object at `objIndex` on `pageIndex` and save.
  async function applyEdit(pageIndex, objIndex, op) {
    if (typeof window.__pdfGetPageContentString !== 'function' || typeof window.__pdfSetPageContent !== 'function') return false;
    var pc = await window.__pdfGetPageContentString(pageIndex);
    if (!pc || !pc.content) return false;
    var objs = parseVectorObjects(pc.content);
    var obj = objs[objIndex];
    if (!obj) return false;
    var newContent = editContent(pc.content, obj, op);
    var bytes = window.__pdfFileBytes;
    if (!(bytes instanceof Uint8Array)) return false;
    var out = await window.__pdfSetPageContent(bytes, pageIndex, newContent);
    if (!(out instanceof Uint8Array) || out === bytes) return false;
    if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') await window.__pdfApplyUpdatedPdfBytes(out, window.__currentPdfFileName__ || 'edited.pdf');
    return true;
  }

  // Apply edits to MANY objects in one content rewrite. edits = [{index, op}].
  // Objects are processed by DESCENDING byteStart so each edit's byte insertion/
  // removal never shifts the offsets of the not-yet-processed (earlier) objects.
  async function applyEdits(pageIndex, edits) {
    if (typeof window.__pdfGetPageContentString !== 'function' || typeof window.__pdfSetPageContent !== 'function') return false;
    var pc = await window.__pdfGetPageContentString(pageIndex);
    if (!pc || !pc.content) return false;
    var objs = parseVectorObjects(pc.content);
    var list = edits.map(function (e) { return { obj: objs[e.index], op: e.op }; }).filter(function (x) { return x.obj; });
    if (!list.length) return false;
    list.sort(function (a, b) { return b.obj.byteStart - a.obj.byteStart; });
    var content = pc.content;
    list.forEach(function (x) { content = editContent(content, x.obj, x.op); });
    var bytes = window.__pdfFileBytes;
    if (!(bytes instanceof Uint8Array)) return false;
    var out = await window.__pdfSetPageContent(bytes, pageIndex, content);
    if (!(out instanceof Uint8Array) || out === bytes) return false;
    if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') await window.__pdfApplyUpdatedPdfBytes(out, window.__currentPdfFileName__ || 'edited.pdf');
    return true;
  }

  // ── Interactive UI ────────────────────────────────────────────────────────
  var STATE = { active: false, page: 0, objs: [], selected: [], drag: null, busy: false };

  function ensureStyles() {
    if (document.getElementById('kp-vec-styles')) return;
    var st = document.createElement('style'); st.id = 'kp-vec-styles';
    st.textContent =
      'html.kp-vec-mode .pdf-page canvas{cursor:default;}' +
      '.kp-vec-box{position:absolute;z-index:60;box-sizing:border-box;border:1px solid rgba(37,99,235,.55);' +
      'background:rgba(37,99,235,.06);cursor:move;pointer-events:auto;}' +
      '.kp-vec-box:hover{border-color:#2563eb;background:rgba(37,99,235,.12);}' +
      '.kp-vec-box.sel{border:1.5px solid #2563eb;background:rgba(37,99,235,.14);}' +
      '.kp-vec-knob{position:absolute;left:50%;top:-26px;width:14px;height:14px;margin-left:-7px;border-radius:50%;' +
      'background:#fff;border:2px solid #2563eb;cursor:grab;pointer-events:auto;}' +
      '.kp-vec-knob:before{content:"";position:absolute;left:50%;top:14px;width:2px;height:12px;background:#2563eb;transform:translateX(-50%);}' +
      '.kp-vec-hint{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:100060;background:#111827;color:#fff;' +
      'font:12px system-ui,sans-serif;padding:7px 14px;border-radius:20px;box-shadow:0 4px 16px rgba(0,0,0,.3);pointer-events:none;}';
    document.head.appendChild(st);
  }
  function pageMainCanvas(pageEl) { return pageEl && (pageEl.querySelector('canvas.pdf-main-canvas') || pageEl.querySelector('canvas')); }
  function currentPageEl() {
    var idx = Number(window.__currentPageIndex) || 0;
    var el = document.querySelector('.pdf-page[data-page-index="' + idx + '"]');
    if (el) { STATE.page = idx; return el; }
    // fallback: page whose box crosses viewport centre
    var best = null, bestD = Infinity, mid = window.innerHeight / 2;
    Array.prototype.forEach.call(document.querySelectorAll('.pdf-page'), function (pg) {
      var r = pg.getBoundingClientRect(); var d = Math.abs((r.top + r.bottom) / 2 - mid);
      if (d < bestD) { bestD = d; best = pg; }
    });
    if (best) STATE.page = Number(best.dataset.pageIndex) || 0;
    return best;
  }
  function pageScale(pageEl) {
    var canvas = pageMainCanvas(pageEl); if (!canvas) return { S: 1, ph: 0, offX: 0, offY: 0 };
    var cr = canvas.getBoundingClientRect(), pr = pageEl.getBoundingClientRect();
    var pw = parseFloat(canvas.style.width) || canvas.width, ph = parseFloat(canvas.style.height) || canvas.height;
    var S = pw ? cr.width / pw : 1; if (!(S > 0)) S = 1;
    return { S: S, ph: ph, offX: (cr.left - pr.left) / S, offY: (cr.top - pr.top) / S };
  }
  function positionBox(box, bbox, pageEl) {
    var m = pageScale(pageEl);
    box.style.left = (m.offX + Math.min(bbox.x0, bbox.x1)) + 'px';
    box.style.top = (m.offY + (m.ph - Math.max(bbox.y0, bbox.y1))) + 'px';
    box.style.width = Math.abs(bbox.x1 - bbox.x0) + 'px';
    box.style.height = Math.abs(bbox.y1 - bbox.y0) + 'px';
  }
  function clearOverlays() { Array.prototype.forEach.call(document.querySelectorAll('.kp-vec-box'), function (n) { n.remove(); }); }
  function isSel(i) { return STATE.selected.indexOf(i) >= 0; }
  function allBoxes() { return Array.prototype.slice.call(document.querySelectorAll('.kp-vec-box')); }
  function selectedBoxes() { return allBoxes().filter(function (b) { return isSel(b.__objIndex); }); }
  function ensureHint() {
    if (!STATE.active) { var h0 = document.getElementById('kpVecHint'); if (h0) h0.remove(); return; }
    var h = document.getElementById('kpVecHint');
    if (!h) { h = document.createElement('div'); h.id = 'kpVecHint'; h.className = 'kp-vec-hint'; document.body.appendChild(h); }
    h.textContent = STATE.selected.length
      ? (STATE.selected.length + ' selected · drag to move · knob to rotate · Delete to remove · Esc to clear')
      : 'Click a shape · Shift-click or drag a box to select several';
  }
  // The rotate knob sits on the first (lowest-index) selected box; rotating it
  // turns every selected shape about its own centre.
  function applyKnob() {
    Array.prototype.forEach.call(document.querySelectorAll('.kp-vec-knob'), function (k) { k.remove(); });
    if (!STATE.selected.length) return;
    var first = STATE.selected.slice().sort(function (a, b) { return a - b; })[0];
    var box = allBoxes().filter(function (b) { return b.__objIndex === first; })[0];
    if (box) { var knob = document.createElement('div'); knob.className = 'kp-vec-knob'; box.appendChild(knob); }
  }
  // Update .sel classes + knob for the current selection without recreating the
  // boxes (so a drag target isn't destroyed mid-gesture).
  function applyMarks() {
    allBoxes().forEach(function (b) { b.classList.toggle('sel', isSel(b.__objIndex)); });
    applyKnob(); ensureHint();
  }

  async function refresh() {
    if (!STATE.active) return;
    clearOverlays();
    var pageEl = currentPageEl(); if (!pageEl) return;
    if (getComputedStyle(pageEl).position === 'static') pageEl.style.position = 'relative';
    STATE.objs = await window.__pdfVectorEditor.listForPage(STATE.page);
    var m = pageScale(pageEl);
    var pwPx = parseFloat(pageMainCanvas(pageEl).style.width) || 1;
    STATE.objs.forEach(function (obj, i) {
      // Skip full-page background fills (a shape covering ~the whole page is
      // almost always the page background, not an editable object).
      var wFrac = Math.abs(obj.bbox.x1 - obj.bbox.x0) / pwPx;
      var hFrac = Math.abs(obj.bbox.y1 - obj.bbox.y0) / (m.ph || 1);
      if (wFrac > 0.92 && hFrac > 0.92) return;
      var box = document.createElement('div'); box.className = 'kp-vec-box' + (isSel(i) ? ' sel' : '');
      box.__objIndex = i;
      positionBox(box, obj.bbox, pageEl);
      pageEl.appendChild(box);
    });
    applyKnob();
    ensureHint();
  }

  function screenDeltaToPage(dxScreen, dyScreen, pageEl) {
    var m = pageScale(pageEl);
    return { dx: dxScreen / m.S, dy: -dyScreen / m.S }; // page y up → screen down inverts
  }

  // Snapshot a shape's pixels from the page canvas so we can drag the ACTUAL
  // shape live (not just an outline). Returns the source rect in canvas device
  // pixels + a canvas holding the cropped shape.
  var GHOST_PAD = 8; // points/logical-px of margin captured around a shape so a
  // stroke's halo (which paints beyond the geometry bbox) moves with the ghost
  // AND is fully covered at the origin.
  function makeGhost(pageEl, obj, pad) {
    var canvas = pageMainCanvas(pageEl); if (!canvas) return null;
    var pw = parseFloat(canvas.style.width) || canvas.width;
    var ph = parseFloat(canvas.style.height) || canvas.height;
    var sxDev = canvas.width / pw, syDev = canvas.height / ph;
    pad = pad || 0;
    var bx0 = Math.min(obj.bbox.x0, obj.bbox.x1) - pad, bx1 = Math.max(obj.bbox.x0, obj.bbox.x1) + pad;
    var by0 = Math.min(obj.bbox.y0, obj.bbox.y1) - pad, by1 = Math.max(obj.bbox.y0, obj.bbox.y1) + pad;
    var srcX = bx0 * sxDev, srcY = (ph - by1) * syDev, srcW = (bx1 - bx0) * sxDev, srcH = (by1 - by0) * syDev;
    if (srcW < 1 || srcH < 1) return null;
    var g = document.createElement('canvas'); g.width = Math.round(srcW); g.height = Math.round(srcH);
    // Clamp the source rect to the canvas, offsetting the destination so the
    // padded capture still aligns when the shape sits near a page edge.
    var sX = srcX, sY = srcY, sW = srcW, sH = srcH, dx = 0, dy = 0;
    if (sX < 0) { dx = -sX * (g.width / srcW); sW += sX; sX = 0; }
    if (sY < 0) { dy = -sY * (g.height / srcH); sH += sY; sY = 0; }
    if (sX + sW > canvas.width) sW = canvas.width - sX;
    if (sY + sH > canvas.height) sH = canvas.height - sY;
    try { if (sW > 0 && sH > 0) g.getContext('2d').drawImage(canvas, sX, sY, sW, sH, dx, dy, sW * (g.width / srcW), sH * (g.height / srcH)); } catch (_) { return null; }
    return { canvas: g, srcX: srcX, srcY: srcY, srcW: srcW, srcH: srcH, pad: pad };
  }
  function sampleBg(pageEl, g) {
    var canvas = pageMainCanvas(pageEl); if (!canvas) return null;
    try {
      var ctx = canvas.getContext('2d');
      var x = Math.max(0, Math.min(canvas.width - 1, Math.round(g.srcX - 5)));
      var y = Math.max(0, Math.min(canvas.height - 1, Math.round(g.srcY + g.srcH / 2)));
      var d = ctx.getImageData(x, y, 1, 1).data;
      if (d[3] < 8) return null;
      return 'rgb(' + d[0] + ',' + d[1] + ',' + d[2] + ')';
    } catch (_) { return null; }
  }
  // Turn the selection box into a live ghost of the shape and cover the original
  // spot with the sampled background, so a drag looks like lifting the shape.
  function startGhost(box, pageEl, obj) {
    var pad = GHOST_PAD;
    var g = makeGhost(pageEl, obj, pad); if (!g) return null;
    // The ghost canvas is the shape + `pad` margin; place it offset by -pad so it
    // extends beyond the box edges and carries the full stroke halo.
    g.canvas.style.cssText = 'position:absolute;left:' + (-pad) + 'px;top:' + (-pad) + 'px;' +
      'width:calc(100% + ' + (2 * pad) + 'px);height:calc(100% + ' + (2 * pad) + 'px);pointer-events:none;';
    box.appendChild(g.canvas);
    box.style.background = 'transparent';
    box.style.borderStyle = 'dashed';
    var cover = null;
    var col = sampleBg(pageEl, g);
    if (col) {
      // Cover the origin over the SAME padded region so no stroke halo is left.
      cover = document.createElement('div'); cover.className = 'kp-vec-cover';
      cover.style.cssText = 'position:absolute;z-index:59;pointer-events:none;background:' + col + ';' +
        'left:' + (parseFloat(box.style.left) - pad) + 'px;top:' + (parseFloat(box.style.top) - pad) + 'px;' +
        'width:' + (parseFloat(box.style.width) + pad * 2) + 'px;height:' + (parseFloat(box.style.height) + pad * 2) + 'px;';
      pageEl.appendChild(cover);
    }
    return { ghost: g.canvas, cover: cover };
  }
  function endGhost(refs) {
    if (!refs) return;
    if (refs.ghost && refs.ghost.parentNode) refs.ghost.remove();
    if (refs.cover && refs.cover.parentNode) refs.cover.remove();
  }
  // Freeze the visible page canvases under a body-level snapshot so the re-render
  // after an edit doesn't flash the "Reloading…" placeholder ("odd reload").
  function freezeCanvas() {
    var overlays = [];
    Array.prototype.forEach.call(document.querySelectorAll('.pdf-page'), function (pg) {
      var canvas = pageMainCanvas(pg); if (!canvas || !canvas.width) return;
      var r = pg.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight || r.width < 2) return;
      var snap;
      try { snap = document.createElement('canvas'); snap.width = canvas.width; snap.height = canvas.height; snap.getContext('2d').drawImage(canvas, 0, 0); } catch (_) { return; }
      snap.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;z-index:99990;pointer-events:none;';
      document.body.appendChild(snap); overlays.push(snap);
    });
    return function () { overlays.forEach(function (o) { o.remove(); }); };
  }
  async function waitForRendered() {
    for (var i = 0; i < 40; i++) {
      var pending = false;
      Array.prototype.forEach.call(document.querySelectorAll('.pdf-page'), function (pg) {
        var r = pg.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight) return;
        if (pg.dataset && pg.dataset.renderState && pg.dataset.renderState !== 'rendered') pending = true;
        else if (!pageMainCanvas(pg)) pending = true;
      });
      if (!pending) break;
      await new Promise(function (res) { setTimeout(res, 50); });
    }
    await new Promise(function (res) { requestAnimationFrame(function () { requestAnimationFrame(res); }); });
  }

  // Apply `op` to EVERY selected object in one content rewrite (move all by the
  // same page delta, rotate each about its own centre, or delete all).
  async function commit(op) {
    if (STATE.busy || !STATE.selected.length) return;
    STATE.busy = true;
    var sel = STATE.selected.slice();
    try {
      var ok = await applyEdits(STATE.page, sel.map(function (i) { return { index: i, op: op }; }));
      if (ok) {
        var unfreeze = freezeCanvas();
        try {
          if (typeof window.__pdfRerenderForEditModeChange === 'function') { try { await window.__pdfRerenderForEditModeChange(); } catch (_) {} }
          await waitForRendered();
          if (op.type === 'delete') STATE.selected = [];
          await refresh();
        } finally { unfreeze(); }
      }
    } finally { STATE.busy = false; }
  }

  // Pointer handling (capture-phase so it beats text selection).
  function onDown(e) {
    if (!STATE.active || e.button !== 0) return;
    var t = e.target;
    // Rotate knob → rotate every selected shape.
    if (t && t.classList && t.classList.contains('kp-vec-knob')) {
      var pageElK = currentPageEl();
      var r = t.parentNode.getBoundingClientRect();
      var boxesK = selectedBoxes();
      var ghostsK = boxesK.map(function (b) { b.style.transformOrigin = 'center center'; return startGhost(b, pageElK, STATE.objs[b.__objIndex]); });
      STATE.drag = { mode: 'rotate', cx: r.left + r.width / 2, cy: r.top + r.height / 2, startAng: Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)), boxes: boxesK, live: 0, ghosts: ghostsK };
      e.preventDefault(); e.stopPropagation(); return;
    }
    if (t && t.classList && t.classList.contains('kp-vec-box')) {
      var idx = t.__objIndex;
      if (e.shiftKey) { // toggle in the multi-selection, no drag
        var p = STATE.selected.indexOf(idx);
        if (p >= 0) STATE.selected.splice(p, 1); else STATE.selected.push(idx);
        applyMarks(); e.preventDefault(); e.stopPropagation(); return;
      }
      // Plain click on an unselected box → select only it. On an already-selected
      // box → keep the whole selection (so you can drag the group).
      if (!isSel(idx)) STATE.selected = [idx];
      applyMarks();
      var pageEl2 = currentPageEl();
      var boxes2 = selectedBoxes();
      var ghosts2 = boxes2.map(function (b) { return startGhost(b, pageEl2, STATE.objs[b.__objIndex]); });
      STATE.drag = { mode: 'move', x: e.clientX, y: e.clientY, boxes: boxes2, pageEl: pageEl2, moved: false, ghosts: ghosts2 };
      e.preventDefault(); e.stopPropagation(); return;
    }
    // Empty page area → rubber-band select (Shift adds to the current selection).
    var pg = t && t.closest && t.closest('.pdf-page');
    if (pg) {
      var rub = document.createElement('div'); rub.className = 'kp-vec-rubber';
      rub.style.cssText = 'position:fixed;border:1px solid #2563eb;background:rgba(37,99,235,.12);z-index:100050;pointer-events:none;left:' + e.clientX + 'px;top:' + e.clientY + 'px;';
      document.body.appendChild(rub);
      STATE.drag = { mode: 'rubber', x: e.clientX, y: e.clientY, rub: rub, additive: e.shiftKey };
      e.preventDefault(); e.stopPropagation();
    }
  }
  function onMove(e) {
    if (!STATE.drag) return;
    var d = STATE.drag;
    if (d.mode === 'move') {
      var dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
      d.boxes.forEach(function (b) { b.style.transform = 'translate(' + dx + 'px,' + dy + 'px)'; });
    } else if (d.mode === 'rotate') {
      var ang = Math.atan2(e.clientY - d.cy, e.clientX - d.cx);
      d.live = ang - d.startAng;
      d.boxes.forEach(function (b) { b.style.transform = 'rotate(' + (d.live * 180 / Math.PI) + 'deg)'; });
    } else if (d.mode === 'rubber') {
      var x = Math.min(e.clientX, d.x), y = Math.min(e.clientY, d.y);
      d.rub.style.left = x + 'px'; d.rub.style.top = y + 'px';
      d.rub.style.width = Math.abs(e.clientX - d.x) + 'px'; d.rub.style.height = Math.abs(e.clientY - d.y) + 'px';
    }
    e.preventDefault(); e.stopPropagation();
  }
  async function onUp(e) {
    if (!STATE.drag) return;
    var d = STATE.drag; STATE.drag = null;
    if (d.ghosts) d.ghosts.forEach(endGhost);
    if (d.boxes) d.boxes.forEach(function (b) { b.style.transform = ''; b.style.background = ''; b.style.borderStyle = ''; });
    if (d.mode === 'move' && d.moved) {
      var pg = d.pageEl || currentPageEl();
      var delta = screenDeltaToPage(e.clientX - d.x, e.clientY - d.y, pg);
      if (Math.abs(delta.dx) > 0.5 || Math.abs(delta.dy) > 0.5) await commit({ type: 'move', dx: delta.dx, dy: delta.dy });
    } else if (d.mode === 'rotate' && Math.abs(d.live) > 0.01) {
      await commit({ type: 'rotate', theta: -d.live }); // screen CW → PDF-space negative
    } else if (d.mode === 'rubber') {
      var rr = d.rub.getBoundingClientRect(); d.rub.remove();
      var picked = d.additive ? STATE.selected.slice() : [];
      var tiny = rr.width < 3 && rr.height < 3; // a plain click clears selection
      if (!tiny) {
        allBoxes().forEach(function (b) {
          var br = b.getBoundingClientRect();
          if (br.left < rr.right && br.right > rr.left && br.top < rr.bottom && br.bottom > rr.top) {
            if (picked.indexOf(b.__objIndex) < 0) picked.push(b.__objIndex);
          }
        });
      }
      STATE.selected = picked; applyMarks();
    }
    e.preventDefault(); e.stopPropagation();
  }
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('pointermove', onMove, true);
  document.addEventListener('pointerup', onUp, true);
  document.addEventListener('keydown', function (e) {
    if (!STATE.active) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && STATE.selected.length) { e.preventDefault(); e.stopPropagation(); commit({ type: 'delete' }); }
    else if (e.key === 'Escape' && STATE.selected.length) { e.preventDefault(); STATE.selected = []; refresh(); }
  }, true);
  window.addEventListener('scroll', function () { if (STATE.active && !STATE.drag) refresh(); }, true);

  function setActive(on) {
    STATE.active = !!on;
    document.documentElement.classList.toggle('kp-vec-mode', STATE.active);
    ensureStyles();
    if (STATE.active) { STATE.selected = []; refresh(); }
    else { STATE.selected = []; clearOverlays(); var h = document.getElementById('kpVecHint'); if (h) h.remove(); }
    return STATE.active;
  }

  window.__pdfVectorEditor = {
    parse: parseVectorObjects,
    setActive: setActive,
    toggle: function () { return setActive(!STATE.active); },
    isActive: function () { return STATE.active; },
    refresh: refresh,
    listForPage: async function (pageIndex) {
      if (typeof window.__pdfGetPageContentString !== 'function') return [];
      var pc = await window.__pdfGetPageContentString(pageIndex);
      return pc && pc.content ? parseVectorObjects(pc.content) : [];
    },
    editContent: editContent,
    applyEdit: applyEdit
  };
})();
