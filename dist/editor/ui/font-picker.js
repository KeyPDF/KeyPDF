// Rich font picker for the Text Box panel.
//
// Restores the "many fonts with previews" dropdown that was lost when the old
// rich editor was removed. It wraps the existing <select id="txt-font-family">
// (kept as the model-binding source of truth — both main.js and
// json-page-editor.js listen to its `change` event) in a custom dropdown that
// lists:
//   1. fonts actually embedded in the loaded PDF (so the picker matches the
//      imported document), and
//   2. the full Google Fonts catalog (fonts-catalog.json, ~2000 families),
// each rendered with a live preview taken from the pre-built sprite sheet
// (font-previews.webp + font-previews.json). Selecting a family writes the
// family name into the <select> and dispatches `change`, so the existing save
// pipeline embeds it via fonts-main/ exactly as before.
(function () {
  'use strict';

  var SELECT_ID = 'txt-font-family';
  var PREVIEW_META_URL = './font-previews.json';
  var CATALOG_URL = './fonts-catalog.json';
  var TILE_DISPLAY_H = 24; // px — height a preview tile renders at in the list

  // Build-script normalisation: strip every non-alphanumeric, lowercase.
  function norm(s) { return String(s || '').replace(/[^a-z0-9]+/gi, '').toLowerCase(); }

  // Base-font options carry CSS stacks ("Arimo, Arial, sans-serif"); reduce to
  // the first family for preview lookup and a readable label. Catalog/PDF
  // values are already bare family names and pass through unchanged.
  function firstFamily(value) {
    return String(value || '').split(',')[0].replace(/^[\s"']+|[\s"']+$/g, '') || String(value || '');
  }

  var previewMeta = null;       // { image, width, height, tileWidth, tileHeight, fonts:{key:{x,y,w,h}} }
  var catalogFamilies = [];     // sorted display names
  var catalogMap = null;        // Map(family.toLowerCase() -> catalog entry)
  var dataPromise = null;
  var faceCache = {};           // family-key -> Promise<bool> (FontFace registration)
  var catalogRowsBuilt = false;

  function loadData() {
    if (dataPromise) return dataPromise;
    dataPromise = Promise.all([
      fetch(PREVIEW_META_URL).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
      fetch(CATALOG_URL).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
    ]).then(function (res) {
      previewMeta = res[0];
      var catalog = res[1];
      var map = new Map();
      var fams = [];
      if (Array.isArray(catalog)) {
        catalog.forEach(function (e) {
          if (e && e.family) {
            fams.push(String(e.family));
            map.set(String(e.family).toLowerCase(), e);
          }
        });
      }
      fams.sort(function (a, b) {
        var la = a.toLowerCase(), lb = b.toLowerCase();
        return la < lb ? -1 : la > lb ? 1 : 0;
      });
      catalogFamilies = fams;
      catalogMap = map;
    });
    return dataPromise;
  }

  // Paint `family`'s sprite tile onto a preview element, or fall back to
  // rendering the family name in that font (matches json-page-editor's
  // syncVisibleFontPicker fallback styling).
  function applyPreview(el, family) {
    var tile = previewMeta && previewMeta.fonts ? previewMeta.fonts[norm(family)] : null;
    if (tile && previewMeta.tileHeight) {
      var scale = TILE_DISPLAY_H / previewMeta.tileHeight;
      el.classList.remove('fallback');
      el.textContent = '';
      el.style.backgroundImage = "url('./" + previewMeta.image + "')";
      el.style.backgroundSize = (previewMeta.width * scale) + 'px ' + (previewMeta.height * scale) + 'px';
      el.style.backgroundPosition = '-' + (tile.x * scale) + 'px -' + (tile.y * scale) + 'px';
      el.style.width = (tile.w * scale) + 'px';
    } else {
      el.classList.add('fallback');
      el.style.backgroundImage = '';
      el.style.backgroundPosition = '';
      el.style.width = '';
      el.style.fontFamily = '"' + String(family).replace(/"/g, '\\"') + '", sans-serif';
      el.textContent = family;
    }
  }

  // Register a browser FontFace for a catalog family so both edit pipelines
  // render the real glyphs immediately (the JSON editor also does this on
  // change, but the canvas path does not — and the closed-button fallback
  // text benefits too).
  function ensureFontFace(family) {
    var key = norm(family);
    if (faceCache[key]) return faceCache[key];
    faceCache[key] = loadData().then(function () {
      if (typeof FontFace !== 'function' || !document.fonts || !catalogMap) return false;
      var entry = catalogMap.get(String(family).toLowerCase());
      if (!entry) return false;
      var pick = (entry.fonts || []).find(function (f) { return f.weight === 400 && f.style === 'normal'; })
        || (entry.fonts || []).find(function (f) { return f.style === 'normal'; })
        || (entry.fonts || [])[0];
      if (!pick) return false;
      return fetch('./fonts-main/' + entry.dir + '/' + pick.file)
        .then(function (r) { return r.ok ? r.arrayBuffer() : null; })
        .then(function (buf) {
          if (!buf) return false;
          var face = new FontFace(family, buf, { style: 'normal', weight: '400' });
          return face.load().then(function (f) { document.fonts.add(f); return true; });
        })
        .catch(function () { return false; });
    });
    return faceCache[key];
  }

  // Mirror the old populatePdfFonts(): list real fonts the loaded PDF embeds.
  function collectPdfFonts() {
    var caches = [];
    if (window.fontCache) caches.push(window.fontCache);
    if (window.__pdfFontCachesByPage instanceof Map) {
      window.__pdfFontCachesByPage.forEach(function (c) { if (c && c !== window.fontCache) caches.push(c); });
    }
    var seen = {};
    var out = [];
    caches.forEach(function (cache) {
      var entries = cache instanceof Map ? Array.from(cache.entries()) : Object.entries(cache || {});
      entries.forEach(function (pair) {
        var key = pair[0], entry = pair[1];
        if (!entry) return;
        var fontName = entry.name || entry.baseFont || key;
        if (/^[A-Z]{6}\+/.test(String(fontName)) || /^[A-Z]{6}\+/.test(String(entry.baseFont || '')) || /^[A-Z]{6}\+/.test(String(key))) return;
        var clean = String(fontName).replace(/^[A-Z]{6}\+/, '');
        var hasData = (entry.ttfBytes && entry.ttfBytes.length) || (entry.type1Bytes && entry.type1Bytes.length) || (entry.cffBytes && entry.cffBytes.length);
        if (hasData && clean && !seen[clean]) { seen[clean] = 1; out.push(clean); }
      });
    });
    out.sort();
    return out;
  }

  function injectStyles() {
    if (document.getElementById('font-picker-styles')) return;
    var s = document.createElement('style');
    s.id = 'font-picker-styles';
    s.textContent = [
      '.font-picker-search{width:100%;height:28px;box-sizing:border-box;margin:0 0 4px;padding:0 8px;',
      'border:1px solid var(--border,#d0d5dd);border-radius:4px;font-size:12px;outline:none;}',
      '.font-picker-search:focus{border-color:var(--brand,#5e84df);}',
      '.font-picker-group{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;',
      'color:var(--muted-2,#98a2b3);padding:6px 6px 2px;pointer-events:none;}',
      '.font-picker-empty{font-size:12px;color:var(--muted-2,#98a2b3);padding:8px 6px;}'
    ].join('');
    document.head.appendChild(s);
  }

  function build() {
    var select = document.getElementById(SELECT_ID);
    if (!select || select.closest('.font-picker')) return; // missing or already wrapped

    // The options already in the <select> are the bundled standard families
    // (their values are CSS stacks understood by both edit pipelines without
    // any FontFace loading). Capture them before we add catalog options.
    var baseOptions = Array.prototype.map.call(select.options, function (o) {
      return { value: o.value, label: o.textContent || firstFamily(o.value) };
    });

    injectStyles();

    var picker = document.createElement('div');
    picker.className = 'font-picker';
    select.parentNode.insertBefore(picker, select);
    picker.appendChild(select);

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'font-picker-button';
    var current = document.createElement('span');
    current.className = 'font-picker-current fallback';
    var caret = document.createElement('span');
    caret.className = 'font-picker-caret';
    caret.textContent = '▾';
    button.appendChild(current);
    button.appendChild(caret);

    var list = document.createElement('div');
    list.className = 'font-picker-list';
    var search = document.createElement('input');
    search.type = 'text';
    search.className = 'font-picker-search';
    search.placeholder = 'Search fonts…';
    var rows = document.createElement('div');
    rows.className = 'font-picker-rows';
    list.appendChild(search);
    list.appendChild(rows);

    picker.appendChild(button);
    picker.appendChild(list);

    function setCurrent(family) {
      applyPreview(current, firstFamily(family || select.value || ''));
    }

    // `value` is what gets written into the <select> (a bare family name for
    // catalog/PDF fonts, or a CSS stack for standard fonts); `label` is the
    // family used for the preview/sprite and the visible text.
    function makeRow(value, label) {
      var fam = label || firstFamily(value);
      var row = document.createElement('div');
      row.className = 'font-picker-option';
      row.dataset.value = value;
      row.dataset.search = (fam + ' ' + value).toLowerCase();
      row.setAttribute('role', 'option');
      var preview = document.createElement('span');
      preview.className = 'font-picker-preview';
      applyPreview(preview, fam);
      row.appendChild(preview);
      row.addEventListener('mousedown', function (e) {
        e.preventDefault(); // keep the editing overlay/selection alive
        choose(value);
      });
      return row;
    }

    function group(label) {
      var g = document.createElement('div');
      g.className = 'font-picker-group';
      g.textContent = label;
      return g;
    }

    function choose(value) {
      ensureOption(value);
      select.value = value;
      // Apply immediately so the model updates (canvas/text falls back to a
      // system font until the real glyphs arrive).
      select.dispatchEvent(new Event('change', { bubbles: true }));
      setCurrent(value);
      closeList();
      // Catalog fonts load asynchronously; re-apply once the FontFace is ready
      // so the on-screen text actually re-renders in the chosen font instead
      // of silently staying on the fallback ("switching does nothing").
      ensureFontFace(value).then(function (loaded) {
        if (loaded && select.value === value) {
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
    }

    function ensureOption(family) {
      var has = Array.prototype.some.call(select.options, function (o) { return o.value === family; });
      if (!has) {
        var opt = document.createElement('option');
        opt.value = family;
        opt.textContent = family;
        select.appendChild(opt);
      }
    }

    // The PDF-embedded group is rebuilt each open (the cache grows as pages
    // render); the catalog group is large and built once.
    var pdfGroupEls = [];
    function refreshPdfGroup() {
      pdfGroupEls.forEach(function (el) { if (el.parentNode) el.parentNode.removeChild(el); });
      pdfGroupEls = [];
      // Restore any static rows we hid last time — the document's font set can
      // change between opens, so re-show before re-hiding the current dupes.
      Array.prototype.forEach.call(rows.querySelectorAll('.font-picker-option[data-pdf-dup]'), function (r) {
        r.style.display = '';
        r.removeAttribute('data-pdf-dup');
      });
      var fonts = collectPdfFonts();
      if (!fonts.length) return;
      var header = group('In this document');
      rows.insertBefore(header, rows.firstChild);
      pdfGroupEls.push(header);
      var anchor = header;
      var pdfSet = {};
      fonts.forEach(function (fam) {
        pdfSet[String(fam).toLowerCase()] = 1;
        var row = makeRow(fam, fam);
        rows.insertBefore(row, anchor.nextSibling);
        pdfGroupEls.push(row);
        anchor = row;
      });
      // A doc font also present under Standard / All fonts would read as a
      // duplicate name — hide those static copies while it's in this group.
      Array.prototype.forEach.call(rows.querySelectorAll('.font-picker-option'), function (r) {
        if (pdfGroupEls.indexOf(r) !== -1) return; // never hide the doc-group rows
        if (pdfSet[firstFamily(r.dataset.value || '').toLowerCase()]) {
          r.style.display = 'none';
          r.setAttribute('data-pdf-dup', '1');
        }
      });
    }

    function buildStaticRows() {
      if (catalogRowsBuilt) return;
      catalogRowsBuilt = true;
      var frag = document.createDocumentFragment();
      // One family = one row. A name shown under Standard must not repeat under
      // All fonts, and the catalog itself can carry the same family twice.
      var shown = {};
      if (baseOptions.length) {
        frag.appendChild(group('Standard'));
        baseOptions.forEach(function (o) {
          var label = firstFamily(o.value);
          var k = String(label).toLowerCase();
          if (shown[k]) return;
          shown[k] = 1;
          frag.appendChild(makeRow(o.value, label));
        });
      }
      // Fonts installed on THIS device (Local Font Access API — Chromium only,
      // on demand + a one-time permission prompt). Lets the user edit with any
      // system font, not just the bundled + Google catalog ones.
      if (typeof window.queryLocalFonts === 'function') {
        frag.appendChild(group('System fonts'));
        var loadRow = document.createElement('div');
        loadRow.className = 'font-picker-option font-picker-sysload';
        loadRow.setAttribute('role', 'option');
        loadRow.dataset.search = 'load use device system installed fonts';
        loadRow.style.cssText = 'cursor:pointer;font-size:12px;color:var(--brand,#5e84df);padding:6px;';
        loadRow.textContent = '+ Use fonts installed on this device';
        loadRow.addEventListener('mousedown', function (e) {
          e.preventDefault();
          loadRow.textContent = 'Loading…';
          Promise.resolve()
            .then(function () { return window.queryLocalFonts(); })
            .then(function (list) {
              var seen = {}, fams = [];
              // Keep each family's FontData so the editor can read its real bytes
              // (FontData.blob()) and EMBED the face on save, not just display it.
              window.__kpLocalFonts = window.__kpLocalFonts || new Map();
              (list || []).forEach(function (f) {
                var fam = f && f.family;
                if (!fam) return;
                var key = fam.toLowerCase();
                var upright = !/bold|italic|oblique|black|thin|light|medium|semi|condensed/i.test(String(f.style || f.fullName || ''));
                if (upright || !window.__kpLocalFonts.has(key)) window.__kpLocalFonts.set(key, f);
                if (!seen[key]) { seen[key] = 1; fams.push(fam); }
              });
              fams.sort(function (a, b) { return a.localeCompare(b); });
              var f2 = document.createDocumentFragment();
              fams.forEach(function (fam) {
                // Skip families already listed above (Standard / this document).
                if (rows.querySelector('.font-picker-option[data-value="' + cssEscape(fam) + '"]')) return;
                f2.appendChild(makeRow(fam, fam));
              });
              if (!f2.childNodes.length) { loadRow.textContent = 'No additional fonts found'; return; }
              loadRow.replaceWith(f2);
            })
            .catch(function (err) {
              loadRow.textContent = (err && err.name === 'SecurityError') ? 'Permission denied' : 'Could not load device fonts';
            });
        });
        frag.appendChild(loadRow);
      }
      frag.appendChild(group('All fonts'));
      catalogFamilies.forEach(function (fam) {
        var k = String(fam).toLowerCase();
        if (shown[k]) return;
        shown[k] = 1;
        frag.appendChild(makeRow(fam, fam));
      });
      rows.appendChild(frag);
    }

    var openOnce = false;
    function openList() {
      picker.classList.add('open');
      loadData().then(function () {
        if (!openOnce) { buildStaticRows(); openOnce = true; }
        refreshPdfGroup();
        setCurrent(select.value);
        filter(search.value);
        // bring the active row into view
        var active = rows.querySelector('.font-picker-option[data-value="' + cssEscape(select.value) + '"]');
        if (active) active.scrollIntoView({ block: 'nearest' });
      });
      setTimeout(function () { search.focus(); search.select(); }, 0);
    }
    function closeList() { picker.classList.remove('open'); }

    function cssEscape(v) { return String(v).replace(/"/g, '\\"'); }

    function filter(q) {
      var needle = String(q || '').trim().toLowerCase();
      var headers = rows.querySelectorAll('.font-picker-group');
      var i;
      for (i = 0; i < headers.length; i++) headers[i].style.display = needle ? 'none' : '';
      var opts = rows.querySelectorAll('.font-picker-option');
      var visible = 0;
      for (i = 0; i < opts.length; i++) {
        // Keep rows we hid as duplicates of a "In this document" font hidden,
        // even while searching, so a family never appears twice.
        var show = (!needle || opts[i].dataset.search.indexOf(needle) !== -1)
          && !opts[i].hasAttribute('data-pdf-dup');
        opts[i].style.display = show ? '' : 'none';
        if (show) visible++;
      }
      var empty = rows.querySelector('.font-picker-empty');
      if (!visible) {
        if (!empty) { empty = document.createElement('div'); empty.className = 'font-picker-empty'; empty.textContent = 'No fonts match.'; rows.appendChild(empty); }
        empty.style.display = '';
      } else if (empty) {
        empty.style.display = 'none';
      }
    }

    button.addEventListener('click', function (e) {
      e.preventDefault();
      if (picker.classList.contains('open')) closeList(); else openList();
    });
    search.addEventListener('input', function () { filter(search.value); });
    search.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeList(); } });

    // Close when interacting outside the picker.
    document.addEventListener('mousedown', function (e) {
      if (picker.classList.contains('open') && !picker.contains(e.target)) closeList();
    });

    // Reflect programmatic / external value changes (e.g. selecting a text box
    // calls ensureCurrentFontOption -> sets select.value).
    select.addEventListener('change', function () { setCurrent(select.value); });

    // Initialise the closed button from whatever is currently selected. Use the
    // text fallback immediately (applyPreview degrades gracefully without the
    // catalog) and DON'T pull the ~500KB catalog/preview JSON on the boot
    // critical path — defer it to idle so it doesn't compete with the app
    // bundle/wasm download (matters a lot over a slow link / tunnel). openList()
    // also triggers loadData(), so the picker is never shown without its data.
    setCurrent(select.value);
    (function warmCatalogOnIdle() {
      var warm = function () { loadData().then(function () { setCurrent(select.value); }); };
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(warm, { timeout: 6000 });
      else setTimeout(warm, 2500);
    })();

    // Panels that set select.value without dispatching `change` (e.g. main.js's
    // syncCanvasPropertiesPanel) call this to refresh the closed button.
    window.__pdfFontPicker = window.__pdfFontPicker || {};
    window.__pdfFontPicker.refreshCurrent = function () { setCurrent(select.value); };

    // Add a user-uploaded font as a selectable row under an "Imported" group.
    var importedHeader = null;
    window.__pdfFontPicker.addCustomFont = function (family) {
      if (!family) return;
      var value = String(family);
      if (rows.querySelector('.font-picker-option[data-value="' + cssEscape(value) + '"]')) {
        setCurrent(value);
        return;
      }
      if (!importedHeader) {
        importedHeader = group('Imported');
        rows.insertBefore(importedHeader, rows.firstChild);
      }
      var row = makeRow(value, firstFamily(value));
      rows.insertBefore(row, importedHeader.nextSibling);
      setCurrent(value);
    };
  }

  window.__pdfFontPicker = window.__pdfFontPicker || {};
  window.__pdfFontPicker.rebuild = build;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', build);
  } else {
    build();
  }
})();
