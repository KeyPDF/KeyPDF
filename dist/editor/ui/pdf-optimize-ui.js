/**
 * pdf-optimize-ui.js — two full-screen tool pages on the pdf-optimize.js
 * engine (window.__pdfOptimize):
 *
 *   window.__kpOptimize.open()          "Reduce File Size" (lossless), also any
 *                                       [data-kp-optimize] click
 *   window.__kpOptimize.openSanitize()  "Remove Hidden Information" (Redact
 *                                       panel), also any [data-kp-sanitize] click
 *
 * Works on the open document (or a picked/dropped file) and shows a report;
 * the result can be opened in the viewer or downloaded.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__kpOptimize) return;

  function ensureCss() {
    if (document.getElementById('kp-optimize-css')) return;
    var st = document.createElement('style');
    st.id = 'kp-optimize-css';
    st.textContent = [
      '.kpo-ov{position:fixed;inset:0;z-index:100000;overflow:auto;background:var(--surface,#fff);color:var(--text,#1f2937);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:calc(16px + env(safe-area-inset-top,0px)) 16px calc(16px + env(safe-area-inset-bottom,0px))}',
      '.kpo-ov *{box-sizing:border-box;font:inherit}',
      '.kpo-top{position:fixed;top:calc(12px + env(safe-area-inset-top,0px));right:16px;z-index:1}',
      '.kpo-dlg{width:min(640px,100%);margin:0 auto;padding:34px 4px 24px}',
      '.kpo-title{text-align:center;font-size:28px;font-weight:500;margin:4px 0 6px}',
      '.kpo-sub{text-align:center;color:var(--text-3,#64748b);margin:0 0 22px}',
      '.kpo-file{display:flex;align-items:center;gap:12px;border:1px dashed var(--border,#d9dde3);border-radius:10px;padding:12px 14px;cursor:pointer}',
      '.kpo-file.drag{border-color:var(--accent,#2f6fe4);background:var(--hover,rgba(47,111,228,.06))}',
      '.kpo-file svg{flex:none;width:30px;height:30px;color:var(--accent,#2f6fe4)}',
      '.kpo-file-name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.kpo-file-meta{color:var(--text-3,#64748b);font-size:13px}',
      '.kpo-file-main{flex:1;min-width:0}',
      '.kpo-h{margin:20px 0 8px;font-size:13px;font-weight:600;color:var(--text-3,#64748b);text-transform:uppercase;letter-spacing:.04em}',
      '.kpo-opts label{display:flex;align-items:flex-start;gap:9px;margin:7px 0;cursor:pointer}',
      '.kpo-opts label input{margin-top:3px}',
      '.kpo-opts small{display:block;color:var(--text-3,#64748b);font-size:12.5px}',
      '@media (max-width:560px){.kpo-dlg{padding-top:44px}}',
      '.kpo-brotli-warn{margin:6px 0 0 26px;padding:8px 10px;border-radius:8px;background:rgba(243,156,18,.12);border:1px solid rgba(211,84,0,.35);font-size:12.5px}',
      '.kpo-removed{margin:12px auto 0;padding:0;list-style:none;max-width:420px}',
      '.kpo-removed li{padding:4px 0;border-bottom:1px solid var(--border-soft,#e7eaef);display:flex;justify-content:space-between;gap:12px}',
      '.kpo-warn{margin-top:14px;padding:10px 12px;border-radius:8px;background:rgba(243,156,18,.12);border:1px solid rgba(211,84,0,.35);font-size:13px}',
      '.kpo-row{display:flex;justify-content:center;gap:10px;margin-top:22px;flex-wrap:wrap}',
      '.kpo-btn{cursor:pointer;border-radius:8px;padding:7px 16px;border:1px solid var(--border,#d9dde3);background:var(--surface-sunken,#eff1f4);color:var(--text,#1f2937)}',
      '.kpo-btn:hover{filter:brightness(1.05)}',
      '.kpo-btn:disabled{opacity:.5;cursor:default}',
      '.kpo-primary{background:var(--accent,#2f6fe4);border-color:var(--accent,#2f6fe4);color:#fff;padding:9px 34px;border-radius:20px;font-weight:600}',
      '.kpo-prog{margin-top:18px;display:none}',
      '.kpo-prog.on{display:block}',
      '.kpo-bar{height:8px;border-radius:4px;background:var(--surface-sunken,#eff1f4);overflow:hidden}',
      '.kpo-bar i{display:block;height:100%;width:0;background:var(--accent,#2f6fe4);transition:width .15s}',
      '.kpo-phase{text-align:center;color:var(--text-3,#64748b);font-size:13px;margin-top:6px}',
      '.kpo-err{margin-top:14px;text-align:center;color:#d33}',
      '.kpo-res{margin-top:22px;border:1px solid var(--border-soft,#e7eaef);border-radius:12px;padding:18px;background:var(--surface-sunken,#f6f7f9)}',
      '.kpo-big{text-align:center;font-size:24px;font-weight:600}',
      '.kpo-big em{font-style:normal;color:#1e8e3e}',
      '.kpo-note{text-align:center;color:var(--text-3,#64748b);font-size:13px;margin-top:4px}',
      '.kpo-tbl{width:100%;border-collapse:collapse;margin-top:14px;font-variant-numeric:tabular-nums}',
      '.kpo-tbl th,.kpo-tbl td{padding:6px 8px;text-align:right;border-bottom:1px solid var(--border-soft,#e7eaef)}',
      '.kpo-tbl th:first-child,.kpo-tbl td:first-child{text-align:left}',
      '.kpo-tbl th{font-weight:600;color:var(--text-3,#64748b);font-size:12.5px}',
      '.kpo-stats{margin-top:12px;color:var(--text-3,#64748b);font-size:13px;text-align:center}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + ' MB';
  }
  function pct(a, b) { return a > 0 ? Math.round(100 - 100 * b / a) : 0; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function currentDoc() {
    var b = window.__pdfFileBytes;
    if (!(b instanceof Uint8Array) || !b.length) return null;
    return { name: window.__currentPdfFileName__ || 'document.pdf', bytes: b, current: true };
  }
  async function readFile(file) {
    var bytes = new Uint8Array(await file.arrayBuffer());
    var isPdf = bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
    if (!isPdf) {
      if (typeof window.__pdfConvertFileToPdfBytes !== 'function') throw new Error('Not a PDF file');
      bytes = await window.__pdfConvertFileToPdfBytes(file);
    }
    return { name: file.name || 'document.pdf', bytes: bytes };
  }
  function outName(name, mode) {
    var base = String(name || 'document.pdf').replace(/\.pdf$/i, '');
    return base + (mode === 'clean' ? '-cleaned.pdf' : '-optimized.pdf');
  }

  var OPTS = [
    ['stripThumbnails', 'Remove page thumbnails', 'Viewers draw their own.'],
    ['stripPrivateData', 'Remove private app data', 'Hidden editing copies saved by Illustrator, InDesign and others.'],
    ['stripJavaScript', 'Remove JavaScript', 'Scripts and auto-run actions. Calculated form fields stop calculating.'],
    ['stripEmbeddedFiles', 'Remove attached files', 'Files attached to the PDF and attachment annotations.'],
    ['stripMetadata', 'Remove XMP metadata', 'Keeps title and author; drops the XML metadata packets.']
  ];
  var BROTLI_WARN = 'Not all PDF viewers support Brotli yet. KeyPDF opens it, but many other readers will show an error. Leave this off for files you send to other people.';
  // clean mode: everything checked by default, like Acrobat's Remove Hidden Information
  var state = { doc: null, brotli: false, opts: null };

  function open(mode) {
    mode = mode === 'clean' ? 'clean' : 'size';
    var clean = mode === 'clean';
    ensureCss();
    if (!window.__pdfOptimize || !window.__pdfPageOps) { alert('This tool is not loaded.'); return; }
    if (!state.opts) { state.opts = {}; OPTS.forEach(function (o) { state.opts[o[0]] = true; }); }
    state.doc = currentDoc();
    var ov = document.createElement('div');
    ov.className = 'kpo-ov';
    ov.innerHTML =
      '<div class="kpo-top"><button class="kpo-btn" type="button" data-k="back">Back to document</button></div>' +
      '<div class="kpo-dlg" role="main" aria-label="' + (clean ? 'Remove hidden information' : 'Reduce file size') + '">' +
      '<div class="kpo-title">' + (clean ? 'Remove Hidden Information' : 'Reduce File Size') + '</div>' +
      '<p class="kpo-sub">' + (clean
        ? 'Removes data that is stored in the file but not shown on the pages. Pages look exactly the same.'
        : 'Lossless: every page looks exactly the same. Runs on your device; the file is never uploaded.') + '</p>' +
      '<div class="kpo-file" tabindex="0" title="Choose another file">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>' +
      '<div class="kpo-file-main"><div class="kpo-file-name"></div><div class="kpo-file-meta"></div></div>' +
      '<button class="kpo-btn" type="button" data-k="pick">Choose file…</button>' +
      '<input type="file" hidden accept="' + esc(window.__pdfImportAccept || '.pdf,application/pdf') + '"></div>' +
      (clean
        ? '<div class="kpo-h">Remove</div><div class="kpo-opts">' +
          OPTS.map(function (o) { return '<label><input type="checkbox" data-opt="' + o[0] + '"><div>' + esc(o[1]) + '<small>' + esc(o[2]) + '</small></div></label>'; }).join('') +
          '<label><input type="checkbox" checked disabled><div>Old versions of the content<small>Earlier copies of edited or deleted text and images left behind by incremental saves. Always removed.</small></div></label>' +
          '</div>'
        : '<div class="kpo-h">Options</div><div class="kpo-opts">' +
          '<label><input type="checkbox" data-k="brotli"><div>Use Brotli compression<small>Usually a few percent smaller.</small></div></label>' +
          '<div class="kpo-brotli-warn" data-k="brotliWarn" hidden>⚠ ' + esc(BROTLI_WARN) + '</div>' +
          '</div>') +
      '<div class="kpo-warn" data-k="warn" hidden></div>' +
      '<div class="kpo-row"><button class="kpo-btn kpo-primary" type="button" data-k="go">' + (clean ? 'Remove' : 'Reduce size') + '</button></div>' +
      '<div class="kpo-prog"><div class="kpo-bar"><i></i></div><div class="kpo-phase"></div></div>' +
      '<div class="kpo-err" hidden></div>' +
      '<div class="kpo-res" hidden></div>' +
      '</div>';
    document.body.appendChild(ov);
    var $ = function (s) { return ov.querySelector(s); };
    var busy = false, result = null;
    var close = function () { if (busy) return; ov.remove(); document.removeEventListener('keydown', onKey, true); };
    var onKey = function (e) { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', onKey, true);
    $('[data-k="back"]').addEventListener('click', close);

    var brotliBox = $('[data-k="brotli"]');
    if (brotliBox) {
      var syncBrotli = function () { $('[data-k="brotliWarn"]').hidden = !state.brotli; };
      brotliBox.checked = state.brotli;
      brotliBox.addEventListener('change', function () { state.brotli = brotliBox.checked; syncBrotli(); });
      syncBrotli();
    }
    ov.querySelectorAll('[data-opt]').forEach(function (cb) {
      var k = cb.getAttribute('data-opt');
      cb.checked = !!state.opts[k];
      cb.addEventListener('change', function () { state.opts[k] = cb.checked; });
    });

    function err(msg) { var e = $('.kpo-err'); e.hidden = !msg; e.textContent = msg || ''; }
    async function refreshFile() {
      var d = state.doc;
      result = null; $('.kpo-res').hidden = true; err('');
      $('.kpo-file-name').textContent = d ? d.name : 'No file selected';
      $('.kpo-file-meta').textContent = d ? fmtSize(d.bytes.length) : 'Click to choose a file, or drop one here';
      $('[data-k="go"]').disabled = !d;
      var warn = $('[data-k="warn"]'); warn.hidden = true;
      if (!d) return;
      var mine = d, notes = [];
      if (d.current && typeof window.__keypdfHasUnsavedChanges === 'function') {
        try { if (window.__keypdfHasUnsavedChanges()) notes.push('You have unsaved edits. Save first; this optimizes the last saved version.'); } catch (_) {}
      }
      try {
        var info = await window.__pdfOptimize.inspect(d.bytes);
        if (state.doc !== mine) return;
        if (info.pages) $('.kpo-file-meta').textContent = fmtSize(d.bytes.length) + ' · ' + info.pages + (info.pages === 1 ? ' page' : ' pages');
        if (info.encrypted) { notes.push('This PDF is protected. Remove its protection first, then reduce its size.'); $('[data-k="go"]').disabled = true; }
        if (info.signed) notes.push('This PDF is digitally signed. Rewriting it invalidates the signature.');
      } catch (_) {}
      if (notes.length) { warn.innerHTML = notes.map(esc).join('<br>'); warn.hidden = false; }
    }
    var input = $('.kpo-file input[type=file]');
    var fileBox = $('.kpo-file');
    fileBox.addEventListener('click', function (e) { if (!busy && e.target !== input) input.click(); });
    input.addEventListener('change', async function () {
      var f = input.files && input.files[0]; input.value = '';
      if (!f) return;
      try { state.doc = await readFile(f); } catch (e) { err(e.message || String(e)); return; }
      refreshFile();
    });
    fileBox.addEventListener('dragover', function (e) { e.preventDefault(); fileBox.classList.add('drag'); });
    fileBox.addEventListener('dragleave', function () { fileBox.classList.remove('drag'); });
    // a file dropped anywhere on this screen is the file to reduce (never the
    // editor's own drop handler behind it, never the browser)
    ov.addEventListener('dragover', function (e) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
    ov.addEventListener('drop', function (e) {
      if (e.defaultPrevented) return;
      e.preventDefault();
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f || busy) return;
      readFile(f).then(function (doc) { state.doc = doc; refreshFile(); }, function (e2) { err(e2.message || String(e2)); });
    });
    fileBox.addEventListener('drop', async function (e) {
      e.preventDefault(); fileBox.classList.remove('drag');
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f || busy) return;
      try { state.doc = await readFile(f); } catch (e2) { err(e2.message || String(e2)); return; }
      refreshFile();
    });

    $('[data-k="go"]').addEventListener('click', async function () {
      var d = state.doc;
      if (!d || busy) return;
      busy = true; err(''); $('.kpo-res').hidden = true;
      var go = $('[data-k="go"]'); go.disabled = true;
      var prog = $('.kpo-prog'); prog.classList.add('on');
      var bar = $('.kpo-bar i'), phase = $('.kpo-phase');
      var PH = { 'Reading document': [0, 5], 'Finding used objects': [5, 15], 'Recompressing streams': [15, 80], 'Merging duplicates': [80, 88], 'Writing': [88, 99], 'Done': [100, 100] };
      try {
        var useBrotli = !clean && state.brotli;
        if (useBrotli && window.__kpBrotli && !window.__kpBrotli.ready) await window.__kpBrotli.init();
        var opts = clean
          ? Object.assign({}, state.opts, { recompress: false, dedupe: false, force: true })
          : { brotli: useBrotli };
        result = await window.__pdfOptimize.optimize(d.bytes, opts, function (p) {
          var r = PH[p.phase] || [0, 0];
          var f = p.total ? p.done / p.total : 0;
          bar.style.width = (r[0] + (r[1] - r[0]) * f).toFixed(1) + '%';
          phase.textContent = p.phase === 'Recompressing streams' ? p.phase + ' (' + p.done + ' / ' + p.total + ')' : p.phase + '…';
        });
        result.doc = d; result.brotli = !!opts.brotli;
        showResult(result);
      } catch (e) {
        err(e.message || String(e));
      } finally {
        busy = false; go.disabled = false; prog.classList.remove('on');
      }
    });

    function showResult(res) {
      var rp = res.report, box = $('.kpo-res');
      var a = rp.originalSize, b = rp.optimizedSize;
      var rows = [['Images', 'images'], ['Fonts', 'fonts'], ['Page content', 'content'], ['Other streams', 'other'], ['Structure', 'structure']];
      var html;
      if (clean) {
        var items = [];
        if (rp.unusedObjects) items.push(['Old versions and unused objects', rp.unusedObjects]);
        if (rp.strippedThumbnails) items.push(['Page thumbnails', rp.strippedThumbnails]);
        if (rp.strippedPrivate) items.push(['Private app data', rp.strippedPrivate]);
        if (rp.strippedJS) items.push(['JavaScript', rp.strippedJS]);
        if (rp.strippedFiles) items.push(['Attached files', rp.strippedFiles]);
        if (rp.strippedMetadata) items.push(['XMP metadata', rp.strippedMetadata]);
        if (!items.length) {
          html = '<div class="kpo-big">Nothing to remove</div><div class="kpo-note">No hidden information of the selected kinds was found.</div>';
          box.innerHTML = html; box.hidden = false; return;
        }
        html = '<div class="kpo-big">Hidden information removed</div>' +
          '<div class="kpo-note">' + fmtSize(a) + ' → ' + fmtSize(b) + '. Pages look exactly the same.</div>' +
          '<ul class="kpo-removed">' + items.map(function (it) { return '<li><span>' + esc(it[0]) + '</span><span>' + it[1] + '</span></li>'; }).join('') + '</ul>';
      } else if (rp.usedOriginal) {
        html = '<div class="kpo-big">Already optimized</div>' +
          '<div class="kpo-note">This file is as small as lossless optimization can make it (' + fmtSize(a) + ').</div>';
      } else {
        html = '<div class="kpo-big">' + fmtSize(a) + ' → ' + fmtSize(b) + ' <em>−' + pct(a, b) + '%</em></div>' +
          '<div class="kpo-note">Every page looks exactly the same.</div>' +
          (res.brotli ? '<div class="kpo-brotli-warn" style="margin:10px 0 0">⚠ ' + esc(BROTLI_WARN) + '</div>' : '') +
          '<table class="kpo-tbl"><thead><tr><th></th><th>Before</th><th>After</th><th>Saved</th></tr></thead><tbody>' +
          rows.map(function (r) {
            var v = rp.breakdown[r[1]];
            if (!v || (!v[0] && !v[1])) return '';
            return '<tr><td>' + r[0] + '</td><td>' + fmtSize(v[0]) + '</td><td>' + fmtSize(v[1]) + '</td><td>' + (v[0] > v[1] ? '−' + pct(v[0], v[1]) + '%' : '—') + '</td></tr>';
          }).join('') + '</tbody></table>';
        var stats = [];
        if (rp.unusedObjects) stats.push(rp.unusedObjects + ' unused object' + (rp.unusedObjects === 1 ? '' : 's') + ' removed');
        if (rp.duplicates) stats.push(rp.duplicates + ' duplicate' + (rp.duplicates === 1 ? '' : 's') + ' merged');
        if (rp.recompressed) stats.push(rp.recompressed + ' stream' + (rp.recompressed === 1 ? '' : 's') + ' recompressed');
        if (rp.strippedThumbnails) stats.push(rp.strippedThumbnails + ' thumbnail' + (rp.strippedThumbnails === 1 ? '' : 's') + ' removed');
        if (rp.strippedPrivate) stats.push('private app data removed');
        stats.push((rp.ms / 1000).toFixed(1) + ' s');
        html += '<div class="kpo-stats">' + esc(stats.join(' · ')) + '</div>';
      }
      html += '<div class="kpo-row">' +
        (rp.usedOriginal && !clean ? '' : '<button class="kpo-btn kpo-primary" type="button" data-k="use">Open ' + (clean ? 'cleaned' : 'optimized') + ' PDF</button>' +
          '<button class="kpo-btn" type="button" data-k="dl">Download</button>') +
        '</div>';
      box.innerHTML = html;
      box.hidden = false;
      var use = box.querySelector('[data-k="use"]'), dl = box.querySelector('[data-k="dl"]');
      if (dl) dl.addEventListener('click', function () {
        var url = URL.createObjectURL(new Blob([res.bytes], { type: 'application/pdf' }));
        var a2 = document.createElement('a');
        a2.href = url; a2.download = outName(res.doc.name, mode);
        document.body.appendChild(a2); a2.click(); a2.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      });
      if (use) use.addEventListener('click', async function () {
        if (typeof window.__pdfLoadBytes !== 'function') return;
        use.disabled = true;
        try {
          await window.__pdfLoadBytes(res.bytes, res.doc.current ? (window.__currentPdfFileName__ || res.doc.name) : outName(res.doc.name, mode));
          busy = false; close();
        } catch (e) { use.disabled = false; err(e.message || String(e)); }
      });
      box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    refreshFile();
  }

  window.__kpOptimize = { open: function () { open('size'); }, openSanitize: function () { open('clean'); } };
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest && e.target.closest('[data-kp-optimize],[data-kp-sanitize]');
    if (!t) return;
    e.preventDefault();
    var menu = t.closest('.menu-dropdown');
    if (menu && typeof menu.blur === 'function') menu.blur();
    open(t.hasAttribute('data-kp-sanitize') ? 'clean' : 'size');
  });
})();

