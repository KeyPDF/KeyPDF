/* KeyPDF — Signature capture + placement.
   Opens a modal to draw / type / upload a signature (and reuse ones saved in
   localStorage), then drops it onto the current page as a movable, resizable
   image via window.__pdfJsonPageEditor.addSignature(). Signatures the user
   opts to keep are stored as PNG data-URLs under localStorage 'kp_signatures'. */
(function () {
  'use strict';

  var LS_KEY = 'kp_signatures';
  var MAX_SAVED = 12;

  // ── localStorage store ─────────────────────────────────────────────────
  function loadSaved() {
    try {
      var a = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
      return Array.isArray(a) ? a.filter(function (s) { return typeof s === 'string' && s.slice(0, 10) === 'data:image'; }) : [];
    } catch (_) { return []; }
  }
  function persistSaved(arr) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(arr.slice(0, MAX_SAVED))); } catch (_) {}
  }
  function rememberSignature(dataUrl) {
    if (!dataUrl) return;
    var arr = loadSaved();
    if (arr.indexOf(dataUrl) !== -1) return; // exact dupe
    arr.unshift(dataUrl);
    persistSaved(arr);
  }
  function forgetSignature(dataUrl) {
    persistSaved(loadSaved().filter(function (s) { return s !== dataUrl; }));
  }

  // ── state ──────────────────────────────────────────────────────────────
  var built = false, overlay = null, pad = null, pctx = null;
  var tab = 'draw';
  var uploadDataUrl = null;   // upload tab image
  var pickedSaved = null;     // a selected saved-signature data-URL (wins on place)
  var inkColor = '#111111';
  var inkRows = []; // each: { wrap, custom, onChange } — kept in sync by setInk

  // A real signature script font (bundled in the app's Google-fonts catalog),
  // loaded via FontFace so the Type tab looks the same on every OS instead of
  // falling back to whatever ugly system cursive the browser happens to have.
  var SIG_FONT = 'Great Vibes';
  var SIG_STACK = '"Great Vibes","Snell Roundhand","Segoe Script",cursive';
  var sigFontPromise = null;
  function ensureSignatureFont() {
    if (sigFontPromise) return sigFontPromise;
    sigFontPromise = fetch('./fonts-catalog.json')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (cat) {
        var entry = Array.isArray(cat) ? cat.filter(function (e) {
          return e && String(e.family).toLowerCase() === SIG_FONT.toLowerCase();
        })[0] : null;
        if (!entry) throw new Error('no catalog entry');
        var pick = (entry.fonts || []).filter(function (f) { return f.weight === 400 && f.style === 'normal'; })[0]
          || (entry.fonts || [])[0];
        if (!pick) throw new Error('no font file');
        var face = new FontFace(SIG_FONT, "url('./fonts-main/" + entry.dir + "/" + pick.file + "')");
        return face.load().then(function () { document.fonts.add(face); return true; });
      })
      .catch(function () { return false; });
    return sigFontPromise;
  }
  var typeInput = null, galleryEl = null, previewImg = null, uploadEmpty = null;

  var INK_COLORS = ['#111111', '#1d4ed8', '#b91c1c'];

  function ensureStyle() {
    if (document.getElementById('kp-sig-style')) return;
    var css =
      '.kp-sig-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.55);padding:16px;}' +
      '.kp-sig-modal{background:#fff;color:#0f172a;width:min(560px,96vw);max-height:92vh;overflow:auto;border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.35);font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;}' +
      '.kp-sig-head{display:flex;align-items:center;justify-content:space-between;padding:16px 18px 6px;}' +
      '.kp-sig-head h3{margin:0;font-size:17px;font-weight:650;}' +
      '.kp-sig-x{border:0;background:transparent;font-size:22px;line-height:1;cursor:pointer;color:#64748b;padding:2px 6px;border-radius:6px;}' +
      '.kp-sig-x:hover{background:#f1f5f9;}' +
      '.kp-sig-tabs{display:flex;gap:6px;padding:6px 18px 0;}' +
      '.kp-sig-tab{flex:1;padding:8px 6px;border:1px solid #e2e8f0;background:#f8fafc;border-radius:8px;cursor:pointer;font-weight:550;color:#475569;text-align:center;}' +
      '.kp-sig-tab.on{background:#111111;color:#fff;border-color:#111111;}' +
      '.kp-sig-body{padding:14px 18px 4px;}' +
      '.kp-sig-pane{display:none;}' +
      '.kp-sig-pane.on{display:block;}' +
      '.kp-sig-pad-wrap{position:relative;border:1px dashed #cbd5e1;border-radius:10px;background:#fff;background-image:linear-gradient(#eef2f7 1px,transparent 1px);background-size:100% 42px;background-position:0 78%;}' +
      '.kp-sig-pad{display:block;width:100%;height:200px;touch-action:none;cursor:crosshair;border-radius:10px;}' +
      '.kp-sig-hint{position:absolute;left:12px;bottom:8px;color:#94a3b8;font-size:12px;pointer-events:none;}' +
      '.kp-sig-row{display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap;}' +
      '.kp-sig-inks{display:flex;gap:6px;}' +
      '.kp-sig-ink{width:22px;height:22px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px #cbd5e1;cursor:pointer;}' +
      '.kp-sig-ink.on{box-shadow:0 0 0 2px #111;}' +
      '.kp-sig-ink-custom{background:conic-gradient(from 0deg,#ef4444,#f59e0b,#eab308,#22c55e,#06b6d4,#3b82f6,#8b5cf6,#ef4444);position:relative;}' +
      '.kp-sig-ink-custom::after{content:"+";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;font-size:14px;font-weight:700;text-shadow:0 0 2px rgba(0,0,0,.6);}' +
      '.kp-sig-ink-custom.kp-has-color::after{content:"";}' +
      '.kp-sig-btn{border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:8px;padding:8px 12px;cursor:pointer;font-weight:550;}' +
      '.kp-sig-btn:hover{background:#f1f5f9;}' +
      '.kp-sig-typein{width:100%;box-sizing:border-box;padding:14px;font-size:52px;line-height:1.1;font-family:"Great Vibes","Snell Roundhand","Segoe Script",cursive;border:1px solid #cbd5e1;border-radius:10px;text-align:center;color:#111;background:#fff;}' +
      '.kp-sig-uploadbox{border:1px dashed #cbd5e1;border-radius:10px;min-height:180px;display:flex;align-items:center;justify-content:center;text-align:center;color:#64748b;padding:16px;cursor:pointer;background:#fff;}' +
      '.kp-sig-uploadbox img{max-width:100%;max-height:220px;}' +
      '.kp-sig-saved{padding:8px 18px 2px;}' +
      '.kp-sig-saved h4{margin:6px 0;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#94a3b8;}' +
      '.kp-sig-gallery{display:flex;gap:8px;overflow-x:auto;padding-bottom:4px;}' +
      '.kp-sig-chip{position:relative;flex:0 0 auto;width:112px;height:52px;border:1px solid #e2e8f0;border-radius:8px;background:#fff center/contain no-repeat;cursor:pointer;}' +
      '.kp-sig-chip.on{border-color:#111;box-shadow:0 0 0 2px #111;}' +
      '.kp-sig-chip-x{position:absolute;top:-6px;right:-6px;width:18px;height:18px;border-radius:50%;border:0;background:#ef4444;color:#fff;font-size:12px;line-height:16px;cursor:pointer;padding:0;}' +
      '.kp-sig-empty{color:#94a3b8;font-size:13px;padding:4px 0;}' +
      '.kp-sig-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px 18px;flex-wrap:wrap;}' +
      '.kp-sig-remember{display:flex;align-items:center;gap:8px;color:#475569;cursor:pointer;user-select:none;}' +
      '.kp-sig-actions{display:flex;gap:8px;margin-left:auto;}' +
      '.kp-sig-place{background:#111111;color:#fff;border:1px solid #111;}' +
      '.kp-sig-place:hover{background:#000;}' +
      '@media (prefers-color-scheme:dark){.kp-sig-modal{background:#0f172a;color:#e2e8f0;}.kp-sig-tab{background:#1e293b;border-color:#334155;color:#cbd5e1;}.kp-sig-pad-wrap,.kp-sig-uploadbox{border-color:#334155;}.kp-sig-typein{background:#0b1220;color:#e2e8f0;border-color:#334155;}.kp-sig-btn{background:#1e293b;color:#e2e8f0;border-color:#334155;}.kp-sig-chip{background-color:#0b1220;border-color:#334155;}.kp-sig-x:hover,.kp-sig-btn:hover{background:#334155;}}';
    var s = document.createElement('style');
    s.id = 'kp-sig-style';
    s.textContent = css;
    document.head.appendChild(s);
  }

  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }

  // Set the active ink color and reflect it across every ink row (draw + type).
  function setInk(c) {
    inkColor = c;
    var isPreset = INK_COLORS.indexOf(c) !== -1;
    inkRows.forEach(function (r) {
      Array.prototype.forEach.call(r.wrap.querySelectorAll('.kp-sig-ink'), function (d) {
        d.classList.toggle('on', d.dataset.ink === c || (!isPreset && d === r.custom));
      });
      if (!isPreset && r.custom) {
        r.custom.style.background = c;
        r.custom.classList.add('kp-has-color');
      } else if (r.custom) {
        r.custom.style.background = '';
        r.custom.classList.remove('kp-has-color');
      }
      if (typeof r.onChange === 'function') r.onChange(c);
    });
  }

  // Build a color row: the presets + a custom swatch that opens the shared
  // KeyPDF color picker (or a native color input as a fallback).
  function makeInkRow(onChange) {
    var wrap = el('div', 'kp-sig-inks');
    INK_COLORS.forEach(function (c) {
      var dot = el('span', 'kp-sig-ink' + (c === inkColor ? ' on' : ''));
      dot.style.background = c;
      dot.dataset.ink = c;
      dot.addEventListener('click', function () { setInk(c); });
      wrap.appendChild(dot);
    });
    var custom = el('span', 'kp-sig-ink kp-sig-ink-custom');
    custom.dataset.ink = 'custom';
    custom.title = 'Custom color';
    custom.addEventListener('click', function () {
      if (window.__kpColorPicker && typeof window.__kpColorPicker.open === 'function') {
        window.__kpColorPicker.open({ anchor: custom, color: inkColor, onPick: function (hex) { setInk(hex); } });
        return;
      }
      var inp = document.createElement('input');
      inp.type = 'color';
      inp.value = /^#[0-9a-fA-F]{6}$/.test(inkColor) ? inkColor : '#111111';
      inp.style.position = 'fixed';
      inp.style.left = '-9999px';
      document.body.appendChild(inp);
      inp.addEventListener('input', function () { setInk(inp.value); });
      inp.addEventListener('change', function () { inp.remove(); });
      inp.click();
    });
    wrap.appendChild(custom);
    inkRows.push({ wrap: wrap, custom: custom, onChange: onChange });
    return wrap;
  }

  function build() {
    ensureStyle();
    overlay = el('div', 'kp-sig-overlay');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.addEventListener('pointerdown', function (e) { if (e.target === overlay) close(); });

    var modal = el('div', 'kp-sig-modal');
    overlay.appendChild(modal);

    var head = el('div', 'kp-sig-head');
    head.appendChild(el('h3', null, 'Add signature'));
    var x = el('button', 'kp-sig-x', '&times;');
    x.title = 'Close';
    x.addEventListener('click', close);
    head.appendChild(x);
    modal.appendChild(head);

    // Tabs
    var tabs = el('div', 'kp-sig-tabs');
    [['draw', 'Draw'], ['type', 'Type'], ['upload', 'Upload']].forEach(function (t) {
      var b = el('div', 'kp-sig-tab', t[1]);
      b.dataset.tab = t[0];
      b.addEventListener('click', function () { setTab(t[0]); });
      tabs.appendChild(b);
    });
    modal.appendChild(tabs);

    var body = el('div', 'kp-sig-body');
    modal.appendChild(body);

    // Draw pane
    var drawPane = el('div', 'kp-sig-pane');
    drawPane.dataset.pane = 'draw';
    var padWrap = el('div', 'kp-sig-pad-wrap');
    pad = document.createElement('canvas');
    pad.className = 'kp-sig-pad';
    pad.width = 600; pad.height = 200;
    padWrap.appendChild(pad);
    padWrap.appendChild(el('div', 'kp-sig-hint', 'Sign here'));
    drawPane.appendChild(padWrap);
    var drawRow = el('div', 'kp-sig-row');
    drawRow.appendChild(makeInkRow(null));
    var clearBtn = el('button', 'kp-sig-btn', 'Clear');
    clearBtn.addEventListener('click', clearPad);
    drawRow.appendChild(clearBtn);
    drawPane.appendChild(drawRow);
    body.appendChild(drawPane);

    // Type pane
    var typePane = el('div', 'kp-sig-pane');
    typePane.dataset.pane = 'type';
    typeInput = document.createElement('input');
    typeInput.className = 'kp-sig-typein';
    typeInput.type = 'text';
    typeInput.placeholder = 'Your name';
    typeInput.setAttribute('autocomplete', 'off');
    typePane.appendChild(typeInput);
    var typeRow = el('div', 'kp-sig-row');
    typeRow.appendChild(makeInkRow(function (c) { if (typeInput) typeInput.style.color = c; }));
    typePane.appendChild(typeRow);
    body.appendChild(typePane);

    // Upload pane
    var upPane = el('div', 'kp-sig-pane');
    upPane.dataset.pane = 'upload';
    var upBox = el('div', 'kp-sig-uploadbox');
    uploadEmpty = el('div', null, 'Click to choose an image of your signature<br><small>PNG with transparency looks best</small>');
    previewImg = document.createElement('img');
    previewImg.style.display = 'none';
    upBox.appendChild(uploadEmpty);
    upBox.appendChild(previewImg);
    var fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.style.display = 'none';
    upBox.addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      if (!f) return;
      var r = new FileReader();
      r.onload = function () {
        uploadDataUrl = String(r.result || '');
        pickedSaved = null;
        renderGallery();
        if (uploadDataUrl) {
          previewImg.src = uploadDataUrl;
          previewImg.style.display = '';
          uploadEmpty.style.display = 'none';
        }
      };
      r.readAsDataURL(f);
    });
    upPane.appendChild(upBox);
    upPane.appendChild(fileInput);
    body.appendChild(upPane);

    // Saved signatures
    var saved = el('div', 'kp-sig-saved');
    saved.appendChild(el('h4', null, 'Saved signatures'));
    galleryEl = el('div', 'kp-sig-gallery');
    saved.appendChild(galleryEl);
    modal.appendChild(saved);

    // Footer
    var foot = el('div', 'kp-sig-foot');
    var remember = el('label', 'kp-sig-remember');
    var chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = true;
    chk.id = 'kpSigRemember';
    remember.appendChild(chk);
    remember.appendChild(document.createTextNode('Save this signature'));
    foot.appendChild(remember);
    var actions = el('div', 'kp-sig-actions');
    var cancel = el('button', 'kp-sig-btn', 'Cancel');
    cancel.addEventListener('click', close);
    var place = el('button', 'kp-sig-btn kp-sig-place', 'Place signature');
    place.addEventListener('click', doPlace);
    actions.appendChild(cancel);
    actions.appendChild(place);
    foot.appendChild(actions);
    modal.appendChild(foot);

    document.body.appendChild(overlay);
    pctx = pad.getContext('2d');
    wirePad();
    built = true;
  }

  // ── draw pad ───────────────────────────────────────────────────────────
  var drawing = false, last = null, hasInk = false;
  function padPos(e) {
    var r = pad.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) * (pad.width / Math.max(1, r.width)),
      y: (e.clientY - r.top) * (pad.height / Math.max(1, r.height))
    };
  }
  function wirePad() {
    pad.addEventListener('pointerdown', function (e) {
      drawing = true; hasInk = true; last = padPos(e);
      try { pad.setPointerCapture(e.pointerId); } catch (_) {}
      // a dot for taps
      pctx.beginPath(); pctx.fillStyle = inkColor;
      pctx.arc(last.x, last.y, 1.6, 0, Math.PI * 2); pctx.fill();
      pickedSaved = null; renderGallery();
      e.preventDefault();
    });
    pad.addEventListener('pointermove', function (e) {
      if (!drawing) return;
      var p = padPos(e);
      pctx.strokeStyle = inkColor;
      pctx.lineWidth = 3; pctx.lineCap = 'round'; pctx.lineJoin = 'round';
      pctx.beginPath(); pctx.moveTo(last.x, last.y); pctx.lineTo(p.x, p.y); pctx.stroke();
      last = p; e.preventDefault();
    });
    var end = function () { drawing = false; last = null; };
    pad.addEventListener('pointerup', end);
    pad.addEventListener('pointercancel', end);
    pad.addEventListener('pointerleave', end);
  }
  function clearPad() {
    if (pctx) pctx.clearRect(0, 0, pad.width, pad.height);
    hasInk = false;
  }

  // Trim transparent margins so the placed image hugs the ink.
  function trimCanvas(canvas) {
    var w = canvas.width, h = canvas.height;
    var ctx = canvas.getContext('2d');
    var data;
    try { data = ctx.getImageData(0, 0, w, h).data; } catch (_) { return canvas.toDataURL('image/png'); }
    var minX = w, minY = h, maxX = -1, maxY = -1;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 12) {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null; // empty
    var pad2 = 10;
    minX = Math.max(0, minX - pad2); minY = Math.max(0, minY - pad2);
    maxX = Math.min(w - 1, maxX + pad2); maxY = Math.min(h - 1, maxY + pad2);
    var cw = maxX - minX + 1, ch = maxY - minY + 1;
    var out = document.createElement('canvas');
    out.width = cw; out.height = ch;
    out.getContext('2d').drawImage(canvas, minX, minY, cw, ch, 0, 0, cw, ch);
    return out.toDataURL('image/png');
  }

  function renderTyped() {
    var text = (typeInput && typeInput.value || '').trim();
    if (!text) return null;
    var c = document.createElement('canvas');
    c.width = 900; c.height = 260;
    var g = c.getContext('2d');
    g.fillStyle = inkColor;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    var size = 150;
    g.font = size + 'px ' + SIG_STACK;
    // shrink to fit width
    while (size > 24 && g.measureText(text).width > c.width - 60) {
      size -= 6;
      g.font = size + 'px ' + SIG_STACK;
    }
    g.fillText(text, c.width / 2, c.height / 2);
    return trimCanvas(c);
  }

  function currentDataUrl() {
    if (pickedSaved) return pickedSaved;
    if (tab === 'upload') return uploadDataUrl;
    if (tab === 'type') return renderTyped();
    return trimCanvas(pad);
  }

  // ── gallery ────────────────────────────────────────────────────────────
  function renderGallery() {
    if (!galleryEl) return;
    galleryEl.innerHTML = '';
    var arr = loadSaved();
    if (!arr.length) {
      galleryEl.appendChild(el('div', 'kp-sig-empty', 'None yet — check “Save this signature” below to keep one.'));
      return;
    }
    arr.forEach(function (url) {
      var chip = el('div', 'kp-sig-chip' + (url === pickedSaved ? ' on' : ''));
      chip.style.backgroundImage = 'url("' + url + '")';
      chip.title = 'Use this signature';
      chip.addEventListener('click', function () {
        pickedSaved = (pickedSaved === url) ? null : url;
        renderGallery();
      });
      var del = el('button', 'kp-sig-chip-x', '&times;');
      del.title = 'Delete';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        forgetSignature(url);
        if (pickedSaved === url) pickedSaved = null;
        renderGallery();
      });
      chip.appendChild(del);
      galleryEl.appendChild(chip);
    });
  }

  function setTab(next) {
    tab = next;
    pickedSaved = null;
    overlay.querySelectorAll('.kp-sig-tab').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === next); });
    overlay.querySelectorAll('.kp-sig-pane').forEach(function (p) { p.classList.toggle('on', p.dataset.pane === next); });
    renderGallery();
  }

  function doPlace() {
    // For a typed signature, make sure the script font is actually loaded before
    // we rasterize it — otherwise a quick user gets the fallback face baked in.
    if (tab === 'type' && !pickedSaved) {
      ensureSignatureFont().then(finishPlace);
      return;
    }
    finishPlace();
  }

  function finishPlace() {
    var url = currentDataUrl();
    if (!url) {
      alert(tab === 'type' ? 'Type your name first.' : tab === 'upload' ? 'Choose an image first.' : 'Draw your signature first.');
      return;
    }
    var api = window.__pdfJsonPageEditor;
    if (!api || typeof api.addSignature !== 'function') {
      alert('Open a document and enter edit mode first.');
      return;
    }
    var chk = document.getElementById('kpSigRemember');
    if (chk && chk.checked) rememberSignature(url);
    api.addSignature(url);
    close();
  }

  // ── open / close ───────────────────────────────────────────────────────
  function open() {
    if (!built) build();
    ensureSignatureFont(); // warm the script font so the Type tab renders it
    // reset transient state each open
    uploadDataUrl = null;
    pickedSaved = null;
    if (previewImg) { previewImg.style.display = 'none'; previewImg.src = ''; }
    if (uploadEmpty) uploadEmpty.style.display = '';
    clearPad();
    setTab('draw');
    overlay.style.display = 'flex';
    document.addEventListener('keydown', onKey, true);
  }
  function close() {
    if (overlay) overlay.style.display = 'none';
    document.removeEventListener('keydown', onKey, true);
  }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }

  window.__kpSignature = { open: open, close: close };
})();
