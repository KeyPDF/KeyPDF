/*
 * KeyPDF widgets — drop-in UI elements that auto-wire to a <keypdf-editor>.
 *
 * Build a custom KeyPDF UI declaratively, no bridge code:
 *
 *   <script type="module" src="https://keypdf.net/embed/keypdf-embed.js"></script>
 *   <script type="module" src="https://keypdf.net/embed/keypdf-widgets.js"></script>
 *
 *   <keypdf-toolbar    for="ed"></keypdf-toolbar>
 *   <keypdf-open       for="ed">Open PDF</keypdf-open>
 *   <keypdf-undo       for="ed"></keypdf-undo>
 *   <keypdf-redo       for="ed"></keypdf-redo>
 *   <keypdf-save       for="ed" download>Save</keypdf-save>
 *   <keypdf-editor id="ed" no-tools no-thumbnails hide-branding no-download
 *                  style="width:100%;height:80vh"></keypdf-editor>
 *   <keypdf-pagination for="ed"></keypdf-pagination>
 *
 * Each widget finds its editor via for="<editor id>" (or the first
 * <keypdf-editor> on the page), reflects live editor state, and drives the
 * editor through its method API. Theme with CSS vars on any ancestor:
 *   --kp-accent (#2f6fe4)  --kp-fg (#344054)  --kp-bg (#fff)
 *   --kp-border (#e0e5ee)  --kp-radius (9px)  --kp-hover (#f2f5fa)
 *
 * <keypdf-save> emits `keypdf-blob` (detail.blob / detail.url); add the
 * `download` attribute to also trigger a browser download.
 */
(function () {
  'use strict';
  if (typeof customElements === 'undefined' || customElements.get('keypdf-toolbar')) return;

  // ── Shared stylesheet (injected once) ──
  var CSS = '' +
    'keypdf-toolbar,keypdf-pagination{display:inline-flex;gap:6px;align-items:center;' +
      'font-family:Inter,system-ui,sans-serif;flex-wrap:wrap}' +
    '.kpw-btn{display:inline-flex;align-items:center;gap:7px;cursor:pointer;' +
      'border:1px solid var(--kp-border,#e0e5ee);background:var(--kp-bg,#fff);' +
      'color:var(--kp-fg,#344054);border-radius:var(--kp-radius,9px);' +
      'padding:8px 12px;font-size:13.5px;line-height:1;transition:background .12s,border-color .12s,color .12s;' +
      'user-select:none;white-space:nowrap}' +
    '.kpw-btn:hover:not([disabled]){background:var(--kp-hover,#f2f5fa)}' +
    '.kpw-btn[disabled]{opacity:.42;cursor:default}' +
    '.kpw-btn.kpw-on{background:color-mix(in srgb,var(--kp-accent,#2f6fe4) 14%,#fff);' +
      'border-color:color-mix(in srgb,var(--kp-accent,#2f6fe4) 40%,#fff);color:var(--kp-accent,#2f6fe4);font-weight:600}' +
    '.kpw-primary{background:var(--kp-accent,#2f6fe4);border-color:var(--kp-accent,#2f6fe4);color:#fff;font-weight:600}' +
    '.kpw-primary:hover:not([disabled]){filter:brightness(.96);background:var(--kp-accent,#2f6fe4)}' +
    'keypdf-pagination .kpw-label{font-size:13px;color:var(--kp-fg,#344054);min-width:64px;text-align:center;font-variant-numeric:tabular-nums}' +
    'keypdf-pagination input.kpw-page{width:52px;padding:6px 6px;font-size:13px;text-align:center;' +
      'border:1px solid var(--kp-border,#e0e5ee);border-radius:var(--kp-radius,9px);color:var(--kp-fg,#344054)}';
  (function injectCss() {
    var s = document.createElement('style'); s.id = 'kpw-style'; s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  })();

  var TOOL_LABELS = {
    edit: 'Edit', annotate: 'Annotate', redact: 'Redact',
    forms: 'Forms', pages: 'Pages', protect: 'Protect'
  };

  // Resolve the editor element this widget targets and run cb(editor) once it
  // exists (retries briefly for widgets that connect before the editor).
  function withEditor(widget, cb) {
    var id = widget.getAttribute('for') || widget.getAttribute('editor');
    var tries = 0;
    (function find() {
      var ed = id ? document.getElementById(id) : document.querySelector('keypdf-editor');
      if (ed && typeof ed.ready === 'function') { widget._editor = ed; cb(ed); return; }
      if (tries++ < 100) setTimeout(find, 50);
    })();
  }

  // Subscribe a widget to live editor state; render() runs on every change and
  // once immediately with the current cached state.
  function bindState(widget, render) {
    withEditor(widget, function (ed) {
      widget._onState = function () { try { render(ed, ed.state || {}); } catch (_) {} };
      ed.addEventListener('keypdf-state', widget._onState);
      widget._onState();
    });
  }
  function unbind(widget) {
    if (widget._editor && widget._onState) widget._editor.removeEventListener('keypdf-state', widget._onState);
  }
  function mkBtn(label, cls) {
    var b = document.createElement('button');
    b.className = 'kpw-btn' + (cls ? ' ' + cls : '');
    b.type = 'button'; b.textContent = label;
    return b;
  }

  // ── <keypdf-toolbar> : tool category buttons, active reflects editor.tool ──
  customElements.define('keypdf-toolbar', class extends HTMLElement {
    connectedCallback() {
      if (this._init) return; this._init = true;
      var tools = (this.getAttribute('tools') || 'edit,annotate,redact,forms,pages,protect')
        .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      var self = this; this._btns = {};
      tools.forEach(function (t) {
        var b = mkBtn(self.getAttribute('label-' + t) || TOOL_LABELS[t] || t);
        b.onclick = function () { if (self._editor) self._editor.setTool(t); };
        self._btns[t] = b; self.appendChild(b);
      });
      bindState(this, function (ed, s) {
        Object.keys(self._btns).forEach(function (t) {
          self._btns[t].classList.toggle('kpw-on', s.tool === t);
          self._btns[t].disabled = !s.hasDoc;
        });
      });
    }
    disconnectedCallback() { unbind(this); }
  });

  // ── <keypdf-pagination> : ‹  [page] / N  › ──
  customElements.define('keypdf-pagination', class extends HTMLElement {
    connectedCallback() {
      if (this._init) return; this._init = true;
      var self = this;
      this._prev = mkBtn('‹'); this._next = mkBtn('›');
      this._input = document.createElement('input');
      this._input.className = 'kpw-page'; this._input.type = 'number'; this._input.min = '1'; this._input.value = '1';
      this._total = document.createElement('span'); this._total.className = 'kpw-label'; this._total.textContent = '/ –';
      this._prev.onclick = function () { self._go((self._page || 1) - 1); };
      this._next.onclick = function () { self._go((self._page || 1) + 1); };
      this._input.onchange = function () { self._go(parseInt(self._input.value, 10)); };
      this.append(this._prev, this._input, this._total, this._next);
      bindState(this, function (ed, s) {
        self._page = s.page || 1; self._count = s.pageCount || 0;
        if (document.activeElement !== self._input) self._input.value = String(self._page);
        self._total.textContent = '/ ' + (self._count || '–');
        self._prev.disabled = !s.hasDoc || self._page <= 1;
        self._next.disabled = !s.hasDoc || self._page >= self._count;
        self._input.disabled = !s.hasDoc;
      });
    }
    _go(n) {
      if (!this._editor || !this._count) return;
      n = Math.max(1, Math.min(this._count, Number(n) || 1));
      this._editor.goToPage(n);
    }
    disconnectedCallback() { unbind(this); }
  });

  // ── <keypdf-open> : file picker → editor.load() ──
  customElements.define('keypdf-open', class extends HTMLElement {
    connectedCallback() {
      if (this._init) return; this._init = true;
      var self = this;
      var b = mkBtn(this.textContent.trim() || 'Open PDF', this.hasAttribute('primary') ? 'kpw-primary' : '');
      this.textContent = ''; this.appendChild(b);
      var file = document.createElement('input'); file.type = 'file';
      file.accept = this.getAttribute('accept') || 'application/pdf'; file.hidden = true;
      this.appendChild(file);
      b.onclick = function () { file.click(); };
      file.onchange = function () {
        var f = file.files[0]; if (!f || !self._editor) return;
        self._editor.load(f).then(function () {
          self.dispatchEvent(new CustomEvent('keypdf-opened', { detail: { name: f.name }, bubbles: true }));
        });
        file.value = '';
      };
      withEditor(this, function () {});
    }
  });

  // ── <keypdf-save> : editor.save() → keypdf-blob (+ optional download) ──
  customElements.define('keypdf-save', class extends HTMLElement {
    connectedCallback() {
      if (this._init) return; this._init = true;
      var self = this;
      var b = mkBtn(this.textContent.trim() || 'Save', this.hasAttribute('secondary') ? '' : 'kpw-primary');
      this.textContent = ''; this.appendChild(b); this._btn = b;
      b.onclick = function () {
        if (!self._editor) return;
        var label = b.textContent; b.disabled = true; b.textContent = self.getAttribute('saving-label') || 'Saving…';
        self._editor.save({ name: self.getAttribute('filename') || undefined }).then(function (blob) {
          var url = URL.createObjectURL(blob);
          self.dispatchEvent(new CustomEvent('keypdf-blob', { detail: { blob: blob, url: url, name: blob.name }, bubbles: true }));
          if (self.hasAttribute('download')) {
            var a = document.createElement('a'); a.href = url; a.download = blob.name || 'edited.pdf'; a.click();
          }
        }).catch(function (e) {
          self.dispatchEvent(new CustomEvent('keypdf-error', { detail: { error: e && e.message }, bubbles: true }));
        }).then(function () { b.disabled = false; b.textContent = label; });
      };
      bindState(this, function (ed, s) { b.disabled = !s.hasDoc; });
    }
    disconnectedCallback() { unbind(this); }
  });

  // ── <keypdf-undo> / <keypdf-redo> : enabled from editor state ──
  function historyWidget(name, method, stateKey, label) {
    customElements.define(name, class extends HTMLElement {
      connectedCallback() {
        if (this._init) return; this._init = true;
        var self = this;
        var b = mkBtn(this.textContent.trim() || label); this.textContent = ''; this.appendChild(b);
        b.onclick = function () { if (self._editor) self._editor[method](); };
        bindState(this, function (ed, s) { b.disabled = !s[stateKey]; });
      }
      disconnectedCallback() { unbind(this); }
    });
  }
  historyWidget('keypdf-undo', 'undo', 'canUndo', '↺ Undo');
  historyWidget('keypdf-redo', 'redo', 'canRedo', '↻ Redo');
})();
