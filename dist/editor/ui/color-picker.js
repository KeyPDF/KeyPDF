/* KeyPDF shared color picker — ONE reusable component for every colour control.
 * Usage:  window.__kpColorPicker.open({ anchor, color, onPick, onClose })
 *   anchor  DOM element to position the popover near (optional)
 *   color   current colour as "#rrggbb"
 *   onPick  (hex) => {}  fired when a swatch is clicked or Custom > OK is pressed
 * Two views: a palette grid, and a "CUSTOM" advanced picker (SV square, hue bar,
 * hex + R/G/B inputs, Cancel/OK). Nothing app-specific lives here. */
(function () {
  if (typeof window === 'undefined' || window.__kpColorPicker) return;

  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  function hexToRgb(hex) {
    var h = String(hex || '').replace('#', '').trim();
    if (h.length === 3) h = h.split('').map(function (c) { return c + c; }).join('');
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return [0, 0, 0];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function rgbToHex(r, g, b) {
    var f = function (n) { return ('0' + clamp(Math.round(n), 0, 255).toString(16)).slice(-2); };
    return '#' + f(r) + f(g) + f(b);
  }
  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    var h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60; if (h < 0) h += 360;
    }
    return [h, max ? d / max : 0, max];
  }
  function hsvToRgb(h, s, v) {
    h = ((h % 360) + 360) % 360;
    var c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c, r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; } else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
    return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
  }
  function hslToHex(h, s, l) {
    s /= 100; l /= 100;
    var c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2, r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; } else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
    return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
  }

  // ── Palette: a grayscale row, a vivid-hue row, then tint/shade rows ──
  var GRAYS = ['#000000', '#434343', '#666666', '#7f7f7f', '#999999', '#b7b7b7', '#cccccc', '#d9d9d9', '#efefef', '#f7f7f7', '#ffffff'];
  var HUES = [0, 22, 40, 55, 120, 175, 200, 225, 265, 285, 320];
  var ROWS = [
    { s: 88, l: 50 },  // vivid
    { s: 55, l: 84 },  // lightest tint
    { s: 55, l: 74 },
    { s: 58, l: 62 },
    { s: 70, l: 50 },
    { s: 82, l: 38 },
    { s: 88, l: 26 }   // darkest shade
  ];
  function buildPalette() {
    var rows = [GRAYS.slice()];
    ROWS.forEach(function (r) {
      rows.push(HUES.map(function (h) { return hslToHex(h, r.s, r.l); }));
    });
    return rows;
  }

  function ensureStyles() {
    if (document.getElementById('kpcp-styles')) return;
    var st = document.createElement('style');
    st.id = 'kpcp-styles';
    st.textContent = [
      '.kpcp-pop{position:fixed;z-index:100070;background:#fff;border:1px solid #e2e5ea;border-radius:12px;',
      'box-shadow:0 12px 40px rgba(0,0,0,.24);padding:12px;font:13px/1.4 system-ui,-apple-system,sans-serif;color:#1f2937;user-select:none;}',
      '.kpcp-grid{display:grid;grid-template-columns:repeat(11,20px);gap:4px;}',
      '.kpcp-sw{width:20px;height:20px;border-radius:50%;cursor:pointer;box-shadow:inset 0 0 0 1px rgba(0,0,0,.12);transition:transform .08s;}',
      '.kpcp-sw:hover{transform:scale(1.18);box-shadow:inset 0 0 0 1px rgba(0,0,0,.12),0 0 0 2px rgba(59,130,246,.5);}',
      '.kpcp-sw.sel{box-shadow:inset 0 0 0 1px rgba(0,0,0,.12),0 0 0 2px #2563eb;}',
      '.kpcp-custom{display:flex;align-items:center;gap:8px;margin-top:12px;font-size:12px;font-weight:600;letter-spacing:.03em;color:#6b7280;text-transform:uppercase;}',
      '.kpcp-add{width:26px;height:26px;border-radius:50%;border:1.5px solid #d0d5dd;background:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;color:#374151;}',
      '.kpcp-add:hover{border-color:#2563eb;color:#2563eb;}',
      '.kpcp-adv{width:236px;}',
      '.kpcp-sv{position:relative;width:236px;height:236px;border-radius:8px;cursor:crosshair;overflow:hidden;touch-action:none;}',
      '.kpcp-thumb{position:absolute;width:16px;height:16px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.4),0 1px 3px rgba(0,0,0,.4);transform:translate(-50%,-50%);pointer-events:none;}',
      '.kpcp-huewrap{position:relative;display:flex;align-items:center;gap:10px;margin-top:12px;}',
      '.kpcp-preview{width:34px;height:34px;border-radius:50%;flex:0 0 auto;box-shadow:inset 0 0 0 1px rgba(0,0,0,.15);}',
      '.kpcp-hue{position:relative;flex:1;height:14px;border-radius:8px;cursor:pointer;touch-action:none;',
      'background:linear-gradient(to right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00);}',
      '.kpcp-huethumb{position:absolute;top:50%;width:18px;height:18px;border-radius:50%;background:#fff;border:1px solid rgba(0,0,0,.2);box-shadow:0 1px 4px rgba(0,0,0,.35);transform:translate(-50%,-50%);pointer-events:none;}',
      '.kpcp-fields{display:flex;gap:8px;margin-top:14px;}',
      '.kpcp-field{flex:1;min-width:0;}.kpcp-field.hex{flex:2;}',
      '.kpcp-field label{display:block;font-size:11px;color:#6b7280;margin-bottom:3px;}',
      '.kpcp-field input{width:100%;box-sizing:border-box;height:32px;border:1px solid #d0d5dd;border-radius:7px;padding:0 8px;font-size:13px;color:#1f2937;}',
      '.kpcp-field input:focus{outline:none;border-color:#2563eb;}',
      '.kpcp-btns{display:flex;justify-content:flex-end;gap:10px;margin-top:16px;}',
      '.kpcp-btn{height:38px;padding:0 18px;border-radius:9px;font-size:14px;font-weight:600;cursor:pointer;border:1px solid #d0d5dd;background:#fff;color:#2563eb;}',
      '.kpcp-btn.ok{background:#2563eb;border-color:#2563eb;color:#fff;}',
      '.kpcp-btn:hover{filter:brightness(.97);}',
      /* Dark theme */
      'html.theme-dark .kpcp-pop{background:#1e2530;border-color:#333c48;color:#e5e7eb;box-shadow:0 12px 40px rgba(0,0,0,.5);}',
      'html.theme-dark .kpcp-sw{box-shadow:inset 0 0 0 1px rgba(255,255,255,.14);}',
      'html.theme-dark .kpcp-sw:hover{box-shadow:inset 0 0 0 1px rgba(255,255,255,.14),0 0 0 2px rgba(96,165,250,.7);}',
      'html.theme-dark .kpcp-custom{color:#9aa4b2;}',
      'html.theme-dark .kpcp-add{background:#232b37;border-color:#3a4552;color:#cbd5e1;}',
      'html.theme-dark .kpcp-add:hover{border-color:#60a5fa;color:#60a5fa;}',
      'html.theme-dark .kpcp-preview{box-shadow:inset 0 0 0 1px rgba(255,255,255,.2);}',
      'html.theme-dark .kpcp-field label{color:#9aa4b2;}',
      'html.theme-dark .kpcp-field input{background:#232b37;border-color:#3a4552;color:#e5e7eb;}',
      'html.theme-dark .kpcp-field input:focus{border-color:#60a5fa;}',
      'html.theme-dark .kpcp-btn{background:#232b37;border-color:#3a4552;color:#93c5fd;}',
      'html.theme-dark .kpcp-btn.ok{background:#2563eb;border-color:#2563eb;color:#fff;}'
    ].join('');
    document.head.appendChild(st);
  }

  var state = { pop: null, outside: null, onPick: null };

  function closeAll() {
    if (state.outside) { document.removeEventListener('pointerdown', state.outside, true); state.outside = null; }
    if (state.pop) { state.pop.remove(); state.pop = null; }
  }

  function positionNear(pop, anchor) {
    var pad = 8;
    var pw = pop.offsetWidth, ph = pop.offsetHeight;
    var vw = window.innerWidth, vh = window.innerHeight;
    var left, top;
    if (anchor && anchor.getBoundingClientRect) {
      var r = anchor.getBoundingClientRect();
      left = r.left;
      top = r.bottom + 6;
      if (top + ph > vh - pad) top = Math.max(pad, r.top - ph - 6);
    } else {
      left = (vw - pw) / 2; top = (vh - ph) / 2;
    }
    left = clamp(left, pad, vw - pw - pad);
    top = clamp(top, pad, vh - ph - pad);
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function renderPalette(pop, current, anchor) {
    pop.innerHTML = '';
    var grid = document.createElement('div');
    grid.className = 'kpcp-grid';
    buildPalette().forEach(function (row) {
      row.forEach(function (hex) {
        var sw = document.createElement('button');
        sw.type = 'button';
        sw.className = 'kpcp-sw' + (hex.toLowerCase() === String(current || '').toLowerCase() ? ' sel' : '');
        sw.style.background = hex;
        sw.title = hex;
        sw.addEventListener('click', function () { state.onPick(hex); closeAll(); });
        grid.appendChild(sw);
      });
    });
    pop.appendChild(grid);
    var custom = document.createElement('div');
    custom.className = 'kpcp-custom';
    custom.textContent = 'Custom';
    pop.appendChild(custom);
    var add = document.createElement('button');
    add.type = 'button'; add.className = 'kpcp-add'; add.title = 'Custom color';
    add.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
    add.addEventListener('click', function () { renderAdvanced(pop, current, anchor); positionNear(pop, anchor); });
    pop.appendChild(add);
    positionNear(pop, anchor);
  }

  function renderAdvanced(pop, current, anchor) {
    pop.innerHTML = '';
    var wrap = document.createElement('div'); wrap.className = 'kpcp-adv';
    var rgb = hexToRgb(current); var hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
    var hue = hsv[0], sat = hsv[1], val = hsv[2];

    var sv = document.createElement('div'); sv.className = 'kpcp-sv';
    var svThumb = document.createElement('div'); svThumb.className = 'kpcp-thumb'; sv.appendChild(svThumb);
    wrap.appendChild(sv);

    var huewrap = document.createElement('div'); huewrap.className = 'kpcp-huewrap';
    var preview = document.createElement('div'); preview.className = 'kpcp-preview';
    var hueBar = document.createElement('div'); hueBar.className = 'kpcp-hue';
    var hueThumb = document.createElement('div'); hueThumb.className = 'kpcp-huethumb'; hueBar.appendChild(hueThumb);
    huewrap.appendChild(preview); huewrap.appendChild(hueBar);
    wrap.appendChild(huewrap);

    var fields = document.createElement('div'); fields.className = 'kpcp-fields';
    function field(label, cls) {
      var d = document.createElement('div'); d.className = 'kpcp-field' + (cls ? ' ' + cls : '');
      var l = document.createElement('label'); l.textContent = label; var i = document.createElement('input');
      d.appendChild(l); d.appendChild(i); fields.appendChild(d); return i;
    }
    var hexIn = field('Hex', 'hex'), rIn = field('R'), gIn = field('G'), bIn = field('B');
    wrap.appendChild(fields);

    var btns = document.createElement('div'); btns.className = 'kpcp-btns';
    var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'kpcp-btn'; cancel.textContent = 'Cancel';
    var ok = document.createElement('button'); ok.type = 'button'; ok.className = 'kpcp-btn ok'; ok.textContent = 'OK';
    btns.appendChild(cancel); btns.appendChild(ok);
    wrap.appendChild(btns);
    pop.appendChild(wrap);

    function currentHex() { var c = hsvToRgb(hue, sat, val); return rgbToHex(c[0], c[1], c[2]); }
    function paint() {
      sv.style.background = 'linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, ' + hslToHex(hue, 100, 50) + ')';
      svThumb.style.left = (sat * 100) + '%';
      svThumb.style.top = ((1 - val) * 100) + '%';
      hueThumb.style.left = (hue / 360 * 100) + '%';
      var hex = currentHex(); var c = hexToRgb(hex);
      preview.style.background = hex; svThumb.style.background = hex;
      hexIn.value = hex; rIn.value = c[0]; gIn.value = c[1]; bIn.value = c[2];
    }
    function fromRgbInputs() {
      var c = [clamp(+rIn.value || 0, 0, 255), clamp(+gIn.value || 0, 0, 255), clamp(+bIn.value || 0, 0, 255)];
      var h = rgbToHsv(c[0], c[1], c[2]); hue = h[0] || hue; sat = h[1]; val = h[2]; paint();
    }
    function fromHex() {
      var h = String(hexIn.value || '').replace(/[^0-9a-fA-F]/g, '');
      if (h.length === 3 || h.length === 6) { var c = hexToRgb('#' + h); var v = rgbToHsv(c[0], c[1], c[2]); hue = v[0] || hue; sat = v[1]; val = v[2]; paint(); }
    }
    hexIn.addEventListener('change', fromHex);
    [rIn, gIn, bIn].forEach(function (i) { i.addEventListener('input', fromRgbInputs); });

    function svDrag(e) {
      var r = sv.getBoundingClientRect();
      sat = clamp((e.clientX - r.left) / r.width, 0, 1);
      val = clamp(1 - (e.clientY - r.top) / r.height, 0, 1);
      paint();
    }
    function hueDrag(e) {
      var r = hueBar.getBoundingClientRect();
      hue = clamp((e.clientX - r.left) / r.width, 0, 1) * 360;
      paint();
    }
    function dragify(el, mv) {
      el.addEventListener('pointerdown', function (e) {
        e.preventDefault(); mv(e);
        var move = function (ev) { mv(ev); };
        var up = function () { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); };
        document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
      });
    }
    dragify(sv, svDrag); dragify(hueBar, hueDrag);

    cancel.addEventListener('click', function () { renderPalette(pop, current, anchor); positionNear(pop, anchor); });
    ok.addEventListener('click', function () { state.onPick(currentHex()); closeAll(); });

    paint();
  }

  function open(opts) {
    opts = opts || {};
    closeAll();
    ensureStyles();
    state.onPick = typeof opts.onPick === 'function' ? opts.onPick : function () {};
    var pop = document.createElement('div');
    pop.className = 'kpcp-pop';
    document.body.appendChild(pop);
    state.pop = pop;
    if (opts.advanced) renderAdvanced(pop, opts.color || '#000000', opts.anchor);
    else renderPalette(pop, opts.color || '#000000', opts.anchor);
    state.outside = function (e) { if (state.pop && !state.pop.contains(e.target)) closeAll(); };
    setTimeout(function () { document.addEventListener('pointerdown', state.outside, true); }, 0);
  }

  window.__kpColorPicker = { open: open, close: closeAll, hexToRgb: hexToRgb, rgbToHex: rgbToHex };
})();
