/*
 * docx-import.js — Word (.docx) import support.
 *
 * Strategy: render the .docx with docx-preview (faithful paginated HTML/CSS
 * layout), then walk the rendered DOM and emit a *text-based* PDF with the
 * in-house engine (PDFMaker + PDFGenerator) using the measured on-screen
 * geometry, via the NativePdfBuilder shim. Because we lay the document out
 * ourselves the resulting PDF carries clean, positioned text runs — so the
 * existing editor opens it with the same editing tools, and edits land
 * precisely (we already know the layout instead of reverse-engineering it
 * from an arbitrary PDF).
 *
 * Exposes:  window.__docxToPdf(file) -> Promise<Uint8Array>
 *           window.__isDocxFile(file) -> boolean
 */
(function () {
  'use strict';

  var PX_TO_PT = 72 / 96;          // CSS px (96dpi) -> PDF pt (72dpi)

  // Current vertical slice being emitted, in px relative to the section top.
  // docx-preview renders documents with no explicit page breaks as one tall
  // section, so we slice that section into page-height bands ourselves. An
  // element belongs to the band when its top falls inside it (assign-by-top
  // avoids drawing the same element on two pages); its on-page Y is shifted by
  // the band's top. Default band covers everything (single-page sections).
  var BAND = { top: 0, bot: Infinity };
  function bandY(topPx) {
    if (topPx < BAND.top || topPx >= BAND.bot) return null;
    return (topPx - BAND.top) * (BAND.yScale || 1) + (BAND.offset || 0);
  }
  function bandH(hPx) {
    return hPx * (BAND.yScale || 1);
  }
  // Per-section header/footer replication. docx-preview emits <header>/<footer>
  // ONCE per section, but a section that overflows into many pages must repeat
  // them on EVERY page (Word semantics). The flow passes skip hf subtrees
  // (HF_PASS false) and dedicated per-band passes re-draw them with a BAND
  // remap that pins the header at its natural top offset and the footer at the
  // page bottom. Sections with no own header/footer INHERIT the previous
  // section's (Word's default inheritance, which docx-preview does not apply).
  var HF = { hdr: null, ftr: null };
  var HF_PASS = false;
  function inHeaderFooter(el) {
    if (HF_PASS) return false;
    return !!(el && el.closest && el.closest('header,footer'));
  }
  // Vendored locally (dist/editor/vendor/) — CDN loading was blocked by the
  // hosted CSP (script-src 'self') and broke DOCX import offline.
  var CDN = {
    jszip: './dist/editor/vendor/jszip.min.js',
    docxPreview: './dist/editor/vendor/docx-preview.min.js'
  };

  var DOCX_EMBEDDED_FONTS = new Map();

  function safePdfName(value) {
    var s = String(value || 'Font').replace(/[^A-Za-z0-9_]+/g, '');
    if (!s) s = 'Font';
    if (!/^[A-Za-z]/.test(s)) s = 'F' + s;
    return s.slice(0, 80);
  }

  function firstCssFamily(value) {
    var s = String(value || '').trim();
    if (!s) return '';
    var parts = s.match(/"[^"]+"|'[^']+'|[^,]+/g) || [s];
    return String(parts[0] || '').trim().replace(/^['"]|['"]$/g, '');
  }

  function embeddedFontKey(family) {
    return firstCssFamily(family).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function normalizeFontStyleName(style) {
    var s = String(style || 'normal').toLowerCase();
    if (s === 'bolditalic' || s === 'bold-italic' || s === 'bold italic') return 'boldItalic';
    if (s === 'bold') return 'bold';
    if (s === 'italic' || s === 'oblique') return 'italic';
    return 'regular';
  }

  function styleAttrsForEmbeddedFont(style) {
    style = normalizeFontStyleName(style);
    return {
      weight: style === 'bold' || style === 'boldItalic' ? '700' : '400',
      style: style === 'italic' || style === 'boldItalic' ? 'italic' : 'normal'
    };
  }

  function parseAttrs(xml) {
    var attrs = {};
    String(xml || '').replace(/([\w:.-]+)="([^"]*)"/g, function (_m, k, v) {
      attrs[k] = v;
      return _m;
    });
    return attrs;
  }

  function resolveDocxTarget(target) {
    var t = String(target || '').replace(/\\/g, '/');
    if (!t) return '';
    if (t.indexOf('/') === 0) return t.slice(1);
    return 'word/' + t.replace(/^\.\//, '');
  }

  function cloneBytes(bytes) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  // ODTTF deobfuscation (ECMA-376): the first 32 bytes of an embedded font are
  // XORed with the 16 GUID bytes of w:fontKey in REVERSE order. Without this
  // every embedded font is garbage — FontFace rejects it (DOM measures with a
  // fallback face) and the PDF embed fails to Helvetica, so DOM positions and
  // PDF glyph widths disagree and adjacent runs overlap.
  function looksLikeSfnt(b) {
    if (!b || b.length < 4) return false;
    var tag = (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
    return tag === 0x00010000 || tag === 0x4F54544F /* OTTO */ ||
           tag === 0x74727565 /* true */ || tag === 0x74797031 /* typ1 */;
  }

  function deobfuscateOdttf(bytes, fontKey) {
    var hex = String(fontKey || '').replace(/[{}\-]/g, '');
    if (hex.length !== 32 || !(bytes instanceof Uint8Array) || bytes.length < 32) return bytes;
    if (looksLikeSfnt(bytes)) return bytes; // already a plain font, don't corrupt it
    var key = [];
    for (var i = 0; i < 16; i++) key.push(parseInt(hex.substr(i * 2, 2), 16));
    if (key.some(function (b) { return !(b >= 0); })) return bytes;
    key.reverse();
    var out = new Uint8Array(cloneBytes(bytes)); // cloneBytes returns an ArrayBuffer
    for (var j = 0; j < 32; j++) out[j] ^= key[j % 16];
    return out;
  }

  async function parseDocxEmbeddedFonts(buf) {
    var result = new Map();
    try {
      if (!window.JSZip) return result;
      var zip = await window.JSZip.loadAsync(buf);
      var fontTable = zip.file('word/fontTable.xml');
      var relsEntry = zip.file('word/_rels/fontTable.xml.rels');
      if (!fontTable || !relsEntry) return result;
      var xml = await fontTable.async('string');
      var relsXml = await relsEntry.async('string');
      var rels = {};
      relsXml.replace(/<Relationship\b([^>]*)\/?>/g, function (_m, rawAttrs) {
        var attrs = parseAttrs(rawAttrs);
        if (attrs.Id && attrs.Target) rels[attrs.Id] = resolveDocxTarget(attrs.Target);
        return _m;
      });
      var styleByTag = {
        embedRegular: 'regular',
        embedBold: 'bold',
        embedItalic: 'italic',
        embedBoldItalic: 'boldItalic'
      };
      var fontRe = /<w:font\b([^>]*)>([\s\S]*?)<\/w:font>/g;
      var fm;
      while ((fm = fontRe.exec(xml)) !== null) {
        var fontAttrs = parseAttrs(fm[1]);
        var family = fontAttrs['w:name'] || fontAttrs.name;
        if (!family) continue;
        var familyKey = embeddedFontKey(family);
        if (!familyKey) continue;
        var styles = result.get(familyKey);
        if (!styles) {
          styles = { family: family, styles: {} };
          result.set(familyKey, styles);
        }
        String(fm[2] || '').replace(/<w:(embedRegular|embedBold|embedItalic|embedBoldItalic)\b([^>]*)\/?>/g, function (_em, tag, rawAttrs) {
          var attrs = parseAttrs(rawAttrs);
          var rid = attrs['r:id'] || attrs.id;
          var target = rels[rid];
          var entry = target && zip.file(target);
          if (!entry) return _em;
          styles.styles[styleByTag[tag]] = { target: target, entry: entry, fontKey: attrs['w:fontKey'] || attrs.fontKey || '' };
          return _em;
        });
      }
      var count = 0;
      var keys = Array.from(result.keys());
      for (var i = 0; i < keys.length; i++) {
        var bucket = result.get(keys[i]);
        var styleNames = Object.keys(bucket.styles);
        for (var j = 0; j < styleNames.length; j++) {
          var styleName = styleNames[j];
          var rec = bucket.styles[styleName];
          var bytes = await rec.entry.async('uint8array');
          if (/\.odttf$/i.test(rec.target) || rec.fontKey) bytes = deobfuscateOdttf(bytes, rec.fontKey);
          var assetName = safePdfName('Docx' + bucket.family + styleName);
          bucket.styles[styleName] = {
            family: bucket.family,
            style: styleName,
            name: assetName,
            bytes: bytes
          };
          count++;
        }
      }
      console.log('[docx-import] embedded font programs:', count);
    } catch (e) {
      console.warn('[docx-import] embedded font parse failed:', e && e.message ? e.message : e);
    }
    return result;
  }

  async function registerDocxEmbeddedFonts(fonts) {
    if (!fonts || !fonts.size || typeof FontFace !== 'function' || !document.fonts) return;
    var loads = [];
    fonts.forEach(function (bucket) {
      Object.keys(bucket.styles || {}).forEach(function (styleName) {
        var rec = bucket.styles[styleName];
        if (!rec || !(rec.bytes instanceof Uint8Array)) return;
        var attrs = styleAttrsForEmbeddedFont(styleName);
        try {
          var face = new FontFace(bucket.family, cloneBytes(rec.bytes), {
            weight: attrs.weight,
            style: attrs.style
          });
          document.fonts.add(face);
          loads.push(face.load().catch(function () { return null; }));
        } catch (e) { /* ignore invalid font */ }
      });
    });
    if (loads.length) await Promise.all(loads);
  }

  function resolveEmbeddedDocxFont(family, style) {
    var key = embeddedFontKey(family);
    var bucket = key && DOCX_EMBEDDED_FONTS && DOCX_EMBEDDED_FONTS.get(key);
    if (!bucket) return null;
    var styles = bucket.styles || {};
    var requested = normalizeFontStyleName(style);
    return styles[requested] || (requested === 'boldItalic' && (styles.bold || styles.italic)) ||
      styles.regular || styles.bold || styles.italic || styles.boldItalic || null;
  }

  // ── In-house writer ─────────────────────────────────────────────────────────
  // The in-house engine (PDFMaker + PDFGenerator) builds the imported PDF — the
  // same engine the editor saves with. NativePdfBuilder mimics the small drawing
  // surface this file uses, converting top-left / y-down point space to PDF's
  // bottom-left / y-up space, then emits bytes via PDFGenerator (real
  // Type1/embedded fonts and image XObjects — no external dependency).
  function nativeWriterAvailable() {
    return typeof window.PDFMaker === 'function' &&
      typeof window.PDFGenerator === 'function';
  }

  // Map docx-import's (family token, style token) to a standard-14 BaseFont,
  // matching what jsPDF resolves these to.
  function stdFontName(family, style) {
    var fam = String(family || 'helvetica').toLowerCase();
    var st = String(style || 'normal').toLowerCase();
    if (fam.indexOf('courier') !== -1 || fam.indexOf('mono') !== -1) {
      if (st === 'bolditalic') return 'Courier-BoldOblique';
      if (st === 'bold') return 'Courier-Bold';
      if (st === 'italic') return 'Courier-Oblique';
      return 'Courier';
    }
    if (fam.indexOf('times') !== -1 || fam.indexOf('serif') !== -1) {
      if (st === 'bolditalic') return 'Times-BoldItalic';
      if (st === 'bold') return 'Times-Bold';
      if (st === 'italic') return 'Times-Italic';
      return 'Times-Roman';
    }
    if (st === 'bolditalic') return 'Helvetica-BoldOblique';
    if (st === 'bold') return 'Helvetica-Bold';
    if (st === 'italic') return 'Helvetica-Oblique';
    return 'Helvetica';
  }

  function NativePdfBuilder(wPt, hPt) {
    this.maker = new window.PDFMaker();
    this.maker.createPage(wPt, hPt); // becomes maker.currentPage
    this._h = hPt;                   // current page height for the y-flip
    this._font = 'Helvetica';
    this._displayFont = 'Helvetica';
    this._embeddedFont = null;
    this._fontSize = 12;
    this._textColor = [0, 0, 0];     // PDF 0..1 RGB
    this._fillColor = [0, 0, 0];
  }
  // jsPDF: addPage([w, h], orientation)
  NativePdfBuilder.prototype.addPage = function (size) {
    var w = (size && size[0]) || this._h;
    var h = (size && size[1]) || this._h;
    this.maker.createPage(w, h);
    this._h = h;
  };
  NativePdfBuilder.prototype.setFont = function (name, style) {
    var embedded = resolveEmbeddedDocxFont(name, style);
    if (embedded) {
      this._font = embedded.name;
      this._displayFont = embedded.family || firstCssFamily(name) || embedded.name;
      this._embeddedFont = embedded;
      return;
    }
    this._font = stdFontName(name, style);
    this._displayFont = firstCssFamily(name) || this._font;
    this._embeddedFont = null;
  };
  NativePdfBuilder.prototype.setFontSize = function (pt) { this._fontSize = pt; };
  NativePdfBuilder.prototype.setTextColor = function (r, g, b) {
    this._textColor = [(r || 0) / 255, (g || 0) / 255, (b || 0) / 255];
  };
  NativePdfBuilder.prototype.setFillColor = function (r, g, b) {
    this._fillColor = [(r || 0) / 255, (g || 0) / 255, (b || 0) / 255];
  };
  // jsPDF: text(str, x, yBaseline, opts) — y is the alphabetic baseline (y-down).
  NativePdfBuilder.prototype.text = function (str, x, yBaseline, jsOpts, fitWPt) {
    // No `width` → PDFGenerator won't re-wrap; this file already splits lines.
    var opts = {
      font: this._font,
      fontWeight: this._embeddedFont && (this._embeddedFont.style === 'bold' || this._embeddedFont.style === 'boldItalic') ? '700' : '',
      fontStyle: this._embeddedFont && (this._embeddedFont.style === 'italic' || this._embeddedFont.style === 'boldItalic') ? 'italic' : '',
      fontSize: this._fontSize,
      color: this._textColor.slice(),
      align: 'left'
    };
    if (Number.isFinite(fitWPt) && fitWPt > 0 && String(str).trim().length > 2) {
      // Fit the run to its DOM-measured width so adjacent runs keep their
      // real gaps in the saved PDF (word fusing like "executingthis" came
      // from font-metric drift overrunning the next run's start).
      opts.sourceAdvanceWidth = fitWPt;
      opts.__fitWidth = true;
      opts.__noWrapExport = true;
    }
    if (this._embeddedFont && this._embeddedFont.bytes instanceof Uint8Array) {
      opts.displayFontName = this._displayFont;
      opts.sourcePdfFontMetrics = {
        embeddedFont: {
          type: 'truetype',
          name: this._embeddedFont.name,
          bytes: this._embeddedFont.bytes
        }
      };
    }
    this.maker.addTextElement(str, x, this._h - yBaseline, opts);
  };
  // jsPDF: rect(x, yTop, w, h, style) — 'F' fill, 'S' stroke (y-down top-left).
  NativePdfBuilder.prototype.rect = function (x, yTop, w, h, style) {
    var s = String(style || 'S');
    this.maker.addRectangle(x, this._h - (yTop + h), w, h, {
      fillColor: s.indexOf('F') !== -1 || s.indexOf('D') !== -1 ? this._fillColor.slice() : null,
      strokeColor: s.indexOf('S') !== -1 ? [0, 0, 0] : null
    });
  };
  // Ballot box ☐ / ☑ / ☒ (U+2610-2612) as vector strokes — the standard-14
  // fonts can't encode them (they printed as junk like "~2"). Box in y-down
  // top-left points.
  NativePdfBuilder.prototype.checkbox = function (ch, x, yTop, size, rgb) {
    var col = rgb || this._textColor.slice();
    var lw = Math.max(0.5, size * 0.07);
    var y0 = this._h - (yTop + size);
    this.maker.addRectangle(x, y0, size, size, { strokeColor: col, lineWidth: lw });
    if (ch === '\u2611') {
      this.maker.addLine(x + size * 0.2, y0 + size * 0.5, x + size * 0.42, y0 + size * 0.25, { strokeColor: col, lineWidth: lw * 1.4 });
      this.maker.addLine(x + size * 0.42, y0 + size * 0.25, x + size * 0.82, y0 + size * 0.8, { strokeColor: col, lineWidth: lw * 1.4 });
    } else if (ch === '\u2612') {
      this.maker.addLine(x + size * 0.2, y0 + size * 0.2, x + size * 0.8, y0 + size * 0.8, { strokeColor: col, lineWidth: lw * 1.2 });
      this.maker.addLine(x + size * 0.2, y0 + size * 0.8, x + size * 0.8, y0 + size * 0.2, { strokeColor: col, lineWidth: lw * 1.2 });
    }
  };
  // jsPDF: addImage(data, fmt, xLeft, yTop, w, h) (y-down top-left).
  NativePdfBuilder.prototype.addImage = function (data, fmt, xLeft, yTop, w, h) {
    this.maker.addImageElement(data, xLeft, this._h - (yTop + h), w, h, {});
  };
  // Decode a data/blob URL to a fully-loaded <canvas>. Returns null on failure.
  function urlToCanvas(url) {
    return new Promise(function (res) {
      var img = new Image();
      img.onload = function () {
        var w = img.naturalWidth || img.width;
        var h = img.naturalHeight || img.height;
        if (!w || !h) return res(null);
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        try { c.getContext('2d').drawImage(img, 0, 0); res(c); }
        catch (e) { res(null); }
      };
      img.onerror = function () { res(null); };
      img.src = url;
    });
  }
  NativePdfBuilder.prototype.generate = async function () {
    // Replace every image's data-URL with a pre-decoded <canvas> so PDFGenerator
    // reads pixels synchronously (avoids the data-URL load race) and drop any
    // image that fails to decode rather than letting it abort the page.
    var embedded = 0, dropped = 0;
    for (var pi = 0; pi < this.maker.pages.length; pi++) {
      var page = this.maker.pages[pi];
      var kept = [];
      for (var ei = 0; ei < page.elements.length; ei++) {
        var el = page.elements[ei];
        if (el.type === 'image' && typeof el.data === 'string') {
          var canvas = await urlToCanvas(el.data);
          if (!canvas) { dropped++; continue; }
          el.data = canvas;
          embedded++;
        }
        kept.push(el);
      }
      page.elements = kept;
    }
    console.log('[docx-import] native writer: embedded ' + embedded + ' image(s), dropped ' + dropped);
    return new window.PDFGenerator().generate(this.maker);
  };

  function isDocxFile(file) {
    if (!file) return false;
    var name = (file.name || '').toLowerCase();
    return name.endsWith('.docx') ||
      file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[data-src="' + src + '"]');
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve();
        existing.addEventListener('load', function () { resolve(); });
        existing.addEventListener('error', function () { reject(new Error('Failed to load ' + src)); });
        return;
      }
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.dataset.src = src;
      s.addEventListener('load', function () { s.dataset.loaded = '1'; resolve(); });
      s.addEventListener('error', function () { reject(new Error('Failed to load ' + src)); });
      document.head.appendChild(s);
    });
  }

  async function ensureLibs() {
    if (!window.JSZip) await loadScript(CDN.jszip);
    if (!window.docx || typeof window.docx.renderAsync !== 'function') await loadScript(CDN.docxPreview);
    if (!nativeWriterAvailable()) throw new Error('PDF writer (PDFMaker/PDFGenerator) is not available');
    if (!window.docx || typeof window.docx.renderAsync !== 'function') throw new Error('docx-preview failed to load');
  }

  // ── tiny progress toast ──
  function showStatus(text) {
    var el = document.getElementById('__docxImportStatus');
    if (!el) {
      el = document.createElement('div');
      el.id = '__docxImportStatus';
      el.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:10001;' +
        'padding:10px 16px;border-radius:8px;font:600 13px system-ui,sans-serif;' +
        'background:rgba(38,43,53,0.96);color:#fff;box-shadow:0 10px 30px rgba(0,0,0,0.35);';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.style.display = 'block';
  }
  function hideStatus() {
    var el = document.getElementById('__docxImportStatus');
    if (el) el.style.display = 'none';
  }

  function mapFontFamily(family) {
    var f = (family || '').toLowerCase();
    if (f.indexOf('mono') !== -1 || f.indexOf('courier') !== -1 || f.indexOf('consol') !== -1) return 'courier';
    if (f.indexOf('times') !== -1 || f.indexOf('serif') !== -1 && f.indexOf('sans') === -1 ||
        f.indexOf('georgia') !== -1 || f.indexOf('cambria') !== -1 || f.indexOf('garamond') !== -1) return 'times';
    return 'helvetica';
  }

  function fontStyle(weight, italic) {
    var bold = false;
    if (typeof weight === 'string') bold = (weight === 'bold' || weight === 'bolder' || parseInt(weight, 10) >= 600);
    else bold = Number(weight) >= 600;
    if (bold && italic) return 'bolditalic';
    if (bold) return 'bold';
    if (italic) return 'italic';
    return 'normal';
  }

  function parseColor(c) {
    if (!c) return [0, 0, 0];
    var hex = String(c).trim().replace(/^#/, '');
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16)
      ];
    }
    var m = c.match(/rgba?\(([^)]+)\)/);
    if (m) {
      var p = m[1].split(',').map(function (v) { return parseFloat(v); });
      if (p.length >= 3) {
        // treat fully transparent text as black so it stays visible/editable
        if (p.length >= 4 && p[3] === 0) return [0, 0, 0];
        return [p[0], p[1], p[2]];
      }
    }
    return [0, 0, 0];
  }

  // Walk a page element and draw each text run line-by-line into the PDF page.
  function drawTextNodes(pdf, pageEl, pageRect, scale) {
    var walker = document.createTreeWalker(pageEl, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        // Whitespace-only nodes ARE the inter-run word spaces in docx-preview
        // output (Word puts the space in its own run). Rejecting them wrote no
        // space glyph at run boundaries, so extraction joined the words
        // ("Deliverablesare") whenever the position gap was tight. Accept them
        // when they occupy real width (layout space), reject pure formatting
        // newlines (zero-width rects are filtered below).
        if (!node.nodeValue.trim() && !/[ \u00a0\t]/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        var p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (inHeaderFooter(p)) return NodeFilter.FILTER_REJECT;
        // ToC page numbers are re-laid (right-aligned + dot leader) by
        // drawTocLeaders; don't draw them at their broken DOM position too.
        if (p.dataset && p.dataset.kpTocNum) return NodeFilter.FILTER_REJECT;
        var st = window.getComputedStyle(p);
        if (st.display === 'none' || st.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    var node;
    while ((node = walker.nextNode())) {
      var parent = node.parentElement;
      var style = window.getComputedStyle(parent);
      var fontSizePx = parseFloat(style.fontSize) || 12;
      var fontSizePt = fontSizePx * PX_TO_PT * scale;
      var color = parseColor(style.color);

      pdf.setFont(style.fontFamily, fontStyle(style.fontWeight, style.fontStyle === 'italic'));
      pdf.setFontSize(fontSizePt);
      pdf.setTextColor(color[0], color[1], color[2]);

      // text-decoration doesn't inherit into computed child styles — it
      // propagates at paint time. Walk up to the paragraph looking for
      // underline / line-through so <u>/<s> runs actually get their lines.
      var deco = null;
      for (var anc = parent; anc && anc !== pageEl; anc = anc.parentElement) {
        var line = (window.getComputedStyle(anc).textDecorationLine || '');
        if (line.indexOf('underline') !== -1 || line.indexOf('line-through') !== -1) {
          deco = {
            underline: line.indexOf('underline') !== -1,
            strike: line.indexOf('line-through') !== -1,
            color: color
          };
          break;
        }
        var ad = window.getComputedStyle(anc).display;
        if (ad !== 'inline' && anc !== parent) break; // stop at the block box
      }

      var range = document.createRange();
      range.selectNodeContents(node);
      var rects = range.getClientRects();
      if (!rects.length) continue;

      var text = node.nodeValue;
      if (/[\u2610-\u2612]/.test(text)) {
        // Draw each ballot box at its measured slot; the rest of the run
        // (normally empty — Word puts the box in its own run) as text.
        var boxRange = document.createRange();
        for (var ci = 0; ci < text.length; ci++) {
          if (!/[\u2610-\u2612]/.test(text[ci])) continue;
          boxRange.setStart(node, ci);
          boxRange.setEnd(node, ci + 1);
          var br = boxRange.getClientRects()[0];
          if (!br) continue;
          var bTop = bandY(br.top - pageRect.top);
          if (bTop === null) continue;
          bTop += shiftFor(br.top - pageRect.top);
          var bSize = Math.min(br.width, fontSizePx) * 0.82;
          var bx = br.left - pageRect.left + (br.width - bSize) / 2;
          var by = bTop + Math.min(br.height, fontSizePx) * 0.8 - bSize; // sit on the baseline
          try { pdf.checkbox(text[ci], bx * PX_TO_PT * scale, by * PX_TO_PT * scale, bSize * PX_TO_PT * scale); } catch (e) { /* skip */ }
        }
        text = text.replace(/[\u2610-\u2612]/g, ' ');
        if (!text.trim()) continue;
      }
      if (!text.trim()) {
        // inter-run space: draw a single space glyph at its measured slot
        if (rects[0].width < 0.5) continue;
        placeLine(pdf, ' ', rects[0], pageRect, fontSizePx, scale, null);
        continue;
      }

      // Word/LibreOffice make a heading clear (drop below) a floating image
      // once the wrapped column text reaches the image's bottom. docx-preview's
      // column wrapping is often ~one line shorter, so it leaves such a heading
      // stranded in the right column beside the image. Detect a heading that
      // straddles a float's bottom edge and re-place it full-width below the
      // image, matching Word. (Sub-headings higher up the float stay beside it.)
      var clearTopRel = headingFloatClearTop(parent, rects[0], pageRect);
      if (clearTopRel !== null) {
        placeClearedHeading(pdf, node, text, clearTopRel, pageRect, fontSizePx, scale);
        continue;
      }

      if (rects.length === 1) {
        placeLine(pdf, text, rects[0], pageRect, fontSizePx, scale, deco);
      } else {
        // Wrapped run: group characters into visual lines by their measured
        // top so each line is positioned exactly where it renders on screen.
        var lines = groupCharsIntoLines(node, text);
        for (var li = 0; li < lines.length; li++) {
          placeLine(pdf, lines[li].text, lines[li].rect, pageRect, fontSizePx, scale, deco);
        }
      }
    }
  }

  // If `parent`'s heading sits in a float's right column straddling the float's
  // bottom edge, return the page-relative top it should clear to (just below the
  // image); otherwise null. Left margin is taken from the float's own left,
  // which matches the body margin for square-wrap art anchored at the margin.
  function headingFloatClearTop(parent, rect, pageRect) {
    if (!CURRENT_IMAGE_RECTS || !CURRENT_IMAGE_RECTS.length) return null;
    var block = parent.closest && parent.closest('p,h1,h2,h3,h4,h5,h6');
    if (!block) return null;
    var isHeading = /^H[1-6]$/i.test(block.tagName) ||
      /\bdocx_heading[1-6]\b/i.test(String(block.className || ''));
    if (!isHeading) return null;
    var topRel = rect.top - pageRect.top;
    var leftRel = rect.left - pageRect.left;
    var lh = rect.height || 20;
    for (var i = 0; i < CURRENT_IMAGE_RECTS.length; i++) {
      var img = CURRENT_IMAGE_RECTS[i];
      if (!img || img.isHeaderOrFooter || img.inline) continue;
      var imgBottom = img.top + img.height;
      var imgRight = img.left + img.width;
      var inRightColumn = leftRel >= imgRight - 30 && leftRel > img.left + 5;
      var straddlesBottom = topRel >= imgBottom - 1.5 * lh && topRel <= imgBottom + 0.5 * lh;
      // Leave a one-line gap below the image (≈ Word's distB bottom wrap margin)
      // so the cleared heading isn't jammed against the artwork.
      if (inRightColumn && straddlesBottom) return imgBottom + lh;
    }
    return null;
  }

  // Draw a heading (possibly wrapped) starting at the cleared full-width
  // position: left margin = the straddled float's left, top = `clearTopRel`.
  function placeClearedHeading(pdf, node, text, clearTopRel, pageRect, fontSizePx, scale) {
    var leftPx = 0;
    for (var i = 0; i < CURRENT_IMAGE_RECTS.length; i++) {
      var img = CURRENT_IMAGE_RECTS[i];
      if (img && !img.isHeaderOrFooter) { leftPx = img.left; break; }
    }
    var range = document.createRange();
    range.selectNodeContents(node);
    var rects = range.getClientRects();
    var lineCount = rects.length || 1;
    var lineStep = lineCount > 1 ? (rects[rects.length - 1].top - rects[0].top) / (lineCount - 1) : (fontSizePx * 1.2);
    var lines = lineCount === 1 ? [text] : groupCharsIntoLines(node, text).map(function (l) { return l.text; });
    var headingTopRel = rects.length ? (rects[0].top - pageRect.top) : clearTopRel;
    // The cleared heading moves with whatever pushes already apply at its
    // original position (e.g. the float's re-inserted top margin).
    var headingShift = shiftFor(headingTopRel);
    for (var li = 0; li < lines.length; li++) {
      var sy = bandY(clearTopRel + li * lineStep);
      if (sy === null) continue;
      var baselinePx = sy + headingShift + fontSizePx * 0.8;
      try {
        pdf.text(lines[li].replace(/^\s+/, ''), leftPx * PX_TO_PT * scale, baselinePx * PX_TO_PT * scale, { baseline: 'alphabetic' });
      } catch (e) { /* skip */ }
    }
    // Push everything that originally followed this heading down by exactly how
    // far the heading itself moved, so the original heading→paragraph spacing is
    // preserved (don't add an extra line — that opens a too-large gap).
    registerPush(headingTopRel + 1, clearTopRel - headingTopRel);
  }

  // Split a wrapped text node into visual lines. We assign each character to a
  // line by the *cumulative prefix* rect — range(0..i+1).getClientRects() — and
  // take its last fragment's top. This is monotonic and robust: a single-char
  // range that straddles a wrap boundary returns a union box (double height)
  // via getBoundingClientRect, which silently shifts a character to the wrong
  // line and splits words. The prefix method never does that.
  function groupCharsIntoLines(node, text) {
    var pr = document.createRange();
    pr.setStart(node, 0);
    var cr = document.createRange();
    var lines = [];
    var cur = null;
    var lastTop = null;
    for (var i = 0; i < text.length; i++) {
      pr.setEnd(node, i + 1);
      var prects = pr.getClientRects();
      if (!prects.length) { if (cur) cur.text += text[i]; continue; }
      var top = prects[prects.length - 1].top;
      if (lastTop === null || top - lastTop > 1) {
        // New visual line begins at this character; capture its own left edge.
        cr.setStart(node, i);
        cr.setEnd(node, i + 1);
        var cboxes = cr.getClientRects();
        var box = cboxes.length ? cboxes[cboxes.length - 1] : prects[prects.length - 1];
        cur = { top: top, rect: box, text: '', start: i };
        lines.push(cur);
        lastTop = top;
      }
      cur.text += text[i];
    }
    // Widen each line's rect from its first character to the whole visual
    // line, so placeLine's fit-to-width sees the real measured advance (with
    // only the first glyph's width the fit was rejected and wrapped lines
    // overran their cell/column in the PDF font).
    for (var li = 0; li < lines.length && window.__KP_DOCX_LINE_FIT !== false; li++) {
      var ln = lines[li];
      var end = ln.start + ln.text.replace(/\s+$/, '').length;
      if (end <= ln.start) continue;
      var lr = document.createRange();
      lr.setStart(node, ln.start);
      lr.setEnd(node, end);
      var frs = lr.getClientRects();
      var left = Infinity, right = -Infinity;
      for (var fi = 0; fi < frs.length; fi++) {
        var fr = frs[fi];
        if (Math.abs(fr.top - ln.rect.top) > Math.max(2, ln.rect.height / 2)) continue;
        if (fr.left < left) left = fr.left;
        if (fr.right > right) right = fr.right;
      }
      if (right > left) {
        ln.rect = { left: ln.rect.left, top: ln.rect.top, height: ln.rect.height,
                    width: right - ln.rect.left, right: right, bottom: ln.rect.bottom };
      }
    }
    return lines;
  }

  // docx-preview drops the square-wrap margins (distT/distB/distL/distR) Word
  // leaves around a floating image. ≈0.2in ≈ 20px is the common template value;
  // we re-insert it above the image so body text isn't flush against the art.
  var IMG_WRAP_GAP = 20;

  // Cumulative vertical pushes for the current page, each {from, by} in
  // section-relative px: every line at/below `from` is shifted down by `by`.
  // Used to (a) re-insert a float's dropped top margin and (b) drop content
  // below a heading that was cleared past a float — these compose by summing.
  function shiftFor(topRel) {
    var p = BAND.pushes;
    if (!p) return 0;
    var s = 0;
    for (var i = 0; i < p.length; i++) if (topRel >= p[i].from) s += p[i].by;
    return s;
  }
  function registerPush(fromPx, byPx) {
    if (!(byPx > 0)) return;
    if (!BAND.pushes) BAND.pushes = [];
    BAND.pushes.push({ from: fromPx, by: byPx });
  }

  function placeLine(pdf, text, rect, pageRect, fontSizePx, scale, deco) {
    if (!text) return;
    var topRel = rect.top - pageRect.top;
    var sy = bandY(topRel);
    if (sy === null) return;
    sy += shiftFor(topRel);
    var xPx = rect.left - pageRect.left;
    xPx = adjustLineXForDocxImageWrap(xPx, rect.top - pageRect.top, rect.height);
    var xPt = xPx * PX_TO_PT * scale;
    // Baseline ≈ top of line box + ascent (~0.8em for typical Latin fonts).
    var baselinePx = sy + Math.min(rect.height, fontSizePx) * 0.8;
    var yPt = baselinePx * PX_TO_PT * scale;
    // Keep any leading space as a real character. docx-preview splits a Word run
    // into adjacent spans (e.g. "Lorem" + " ipsum") and the inter-word space
    // lands at the start of the following span; the measured rect.left already
    // includes it, so drawing the text verbatim positions it correctly AND
    // leaves a real space in the PDF. Stripping it (the old behaviour) made the
    // editor's text reconstruction fuse the words into one ("Loremipsum").
    try {
      pdf.text(text, xPt, yPt, { baseline: 'alphabetic' }, rect.width * PX_TO_PT * scale);
    } catch (e) { /* skip unrenderable run */ }
    if (deco && (deco.underline || deco.strike)) {
      var thick = Math.max(0.6, fontSizePx * 0.06);
      var wPt = rect.width * PX_TO_PT * scale;
      try {
        pdf.setFillColor(deco.color[0], deco.color[1], deco.color[2]);
        if (deco.underline) {
          pdf.rect(xPt, (baselinePx + fontSizePx * 0.08) * PX_TO_PT * scale, wPt, thick * PX_TO_PT * scale, 'F');
        }
        if (deco.strike) {
          pdf.rect(xPt, (baselinePx - fontSizePx * 0.27) * PX_TO_PT * scale, wPt, thick * PX_TO_PT * scale, 'F');
        }
      } catch (e) { /* ignore */ }
    }
  }

  var CURRENT_IMAGE_RECTS = [];

  // Lines that already received an edge gutter this band, keyed by quantized
  // line top: EVERY later fragment on the same visual line must shift by the
  // same amount, or the un-shifted continuation collides with the shifted
  // head ("...small in si|The next category...").
  var GUTTER_LINES = {};

  function adjustLineXForDocxImageWrap(xPx, yPx, lineHeightPx) {
    if (!CURRENT_IMAGE_RECTS || !CURRENT_IMAGE_RECTS.length) return xPx;
    var midY = yPx + (lineHeightPx || 0) / 2;
    var lineKey = Math.round(yPx / 4);
    for (var i = 0; i < CURRENT_IMAGE_RECTS.length; i++) {
      var img = CURRENT_IMAGE_RECTS[i];
      if (!img || img.isHeaderOrFooter || img.inline) continue;
      if (midY < img.top || midY > img.top + img.height) continue;
      var right = img.left + img.width;
      // docx-preview can drop Word's square-wrap distance and place the text
      // exactly on the image edge. Restore a modest Word-like gutter.
      if (Math.abs(xPx - right) <= 3) {
        GUTTER_LINES[lineKey] = 24;
        return right + 24;
      }
      if (xPx > right) {
        if (GUTTER_LINES[lineKey]) return xPx + GUTTER_LINES[lineKey];
        if (xPx - right <= 90) { GUTTER_LINES[lineKey] = 24; return xPx + 24; }
      }
    }
    return xPx;
  }

  // Rasterize an <img> (blob: or data:) through a canvas so jsPDF can embed it
  // regardless of how docx-preview chose to reference the image.
  function imgToDataURL(img) {
    try {
      var w = img.naturalWidth || img.width;
      var h = img.naturalHeight || img.height;
      if (!w || !h) return null;
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      return c.toDataURL('image/png');
    } catch (e) { return null; }
  }

  function isTransparentColor(c) {
    if (!c || c === 'transparent') return true;
    var m = c.match(/rgba?\(([^)]+)\)/);
    if (m) {
      var p = m[1].split(',');
      return p.length >= 4 && parseFloat(p[3]) === 0;
    }
    return false;
  }

  // Solid background fills (e.g. the footer bar / colored blocks) that
  // docx-preview renders as styled elements rather than images — and element
  // borders (heading rules, boxed runs, paragraph side borders).
  function drawElementBackgrounds(pdf, pageEl, pageRect, scale) {
    var all = pageEl.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var tag = el.tagName;
      if (tag === 'IMG' || tag === 'SVG' || tag === 'svg') continue;
      if (inHeaderFooter(el)) continue;
      var st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      // A wrapped INLINE element's bounding rect is the union of its line
      // fragments — painting that one box smeared a two-word highlight across
      // two full-width lines. Paint each client rect (line fragment) instead.
      var isInline = st.display.indexOf('inline') === 0 && tag !== 'TD' && tag !== 'TH';
      var rects = isInline ? el.getClientRects() : [el.getBoundingClientRect()];
      if (!rects.length) continue;
      if (!isTransparentColor(st.backgroundColor)) {
        var col = parseColor(st.backgroundColor);
        // Skip pure white — the page is already white, no need to paint it.
        if (!(col[0] >= 252 && col[1] >= 252 && col[2] >= 252)) {
          for (var ri = 0; ri < rects.length; ri++) {
            var r = rects[ri];
            if (r.width < 1 || r.height < 1) continue;
            var sy = bandY(r.top - pageRect.top);
            if (sy === null) continue;
            try {
              pdf.setFillColor(col[0], col[1], col[2]);
              pdf.rect(
                (r.left - pageRect.left) * PX_TO_PT * scale,
                sy * PX_TO_PT * scale,
                r.width * PX_TO_PT * scale,
                bandH(r.height) * PX_TO_PT * scale, 'F');
            } catch (e) { /* ignore */ }
          }
        }
      }
      // border-collapse: adjacent cells SHARE one painted border, but both
      // report it in computed style — drawing all four sides of every cell
      // doubles each interior line. Interior cells draw only bottom + right.
      var skip = null;
      if ((tag === 'TD' || tag === 'TH') && el.closest) {
        var tbl = el.closest('table');
        if (tbl && window.getComputedStyle(tbl).borderCollapse === 'collapse') {
          var tr2 = tbl.getBoundingClientRect();
          var cr2 = rects[0];
          skip = {
            top: cr2.top - tr2.top > 2,
            left: cr2.left - tr2.left > 2
          };
        }
      }
      drawElementBorders(pdf, st, rects, pageRect, scale, skip);
    }
  }

  // Word borders docx-preview expresses as CSS: heading bottom rules, the
  // "text in a box" run, right/left paragraph borders, table lines. Each side
  // is drawn as a thin filled rect along the fragment edge.
  function drawElementBorders(pdf, st, rects, pageRect, scale, skip) {
    var sides = [
      { w: parseFloat(st.borderTopWidth), s: st.borderTopStyle, c: st.borderTopColor, side: 'top' },
      { w: parseFloat(st.borderBottomWidth), s: st.borderBottomStyle, c: st.borderBottomColor, side: 'bottom' },
      { w: parseFloat(st.borderLeftWidth), s: st.borderLeftStyle, c: st.borderLeftColor, side: 'left' },
      { w: parseFloat(st.borderRightWidth), s: st.borderRightStyle, c: st.borderRightColor, side: 'right' }
    ];
    if (skip) {
      if (skip.top) sides[0].w = 0;
      if (skip.left) sides[2].w = 0;
    }
    for (var si = 0; si < sides.length; si++) {
      var b = sides[si];
      if (!(b.w >= 0.5) || !b.s || b.s === 'none' || b.s === 'hidden' || isTransparentColor(b.c)) continue;
      var col = parseColor(b.c);
      for (var ri = 0; ri < rects.length; ri++) {
        var r = rects[ri];
        if (r.width < 1 && r.height < 1) continue;
        var x = r.left - pageRect.left, w = r.width, h = b.w;
        var topRel;
        if (b.side === 'top') { topRel = r.top - pageRect.top; }
        else if (b.side === 'bottom') { topRel = r.bottom - pageRect.top - b.w; }
        else { // left/right: vertical strip
          topRel = r.top - pageRect.top;
          w = b.w; h = r.height;
          if (b.side === 'right') x = r.right - pageRect.left - b.w;
        }
        var sy = bandY(topRel);
        if (sy === null) continue;
        try {
          pdf.setFillColor(col[0], col[1], col[2]);
          pdf.rect(
            x * PX_TO_PT * scale,
            sy * PX_TO_PT * scale,
            (b.side === 'top' || b.side === 'bottom' ? w : b.w) * PX_TO_PT * scale,
            (b.side === 'top' || b.side === 'bottom' ? b.w : bandH(h)) * PX_TO_PT * scale, 'F');
        } catch (e) { /* ignore */ }
      }
    }
  }

  // Rasterize an inline <svg> (decorative shapes like the corner squares /
  // footer triangles) so it can be embedded losslessly-enough into the PDF.
  function svgToDataURL(svg) {
    return new Promise(function (res) {
      try {
        var r = svg.getBoundingClientRect();
        var w = Math.max(1, Math.round(r.width));
        var h = Math.max(1, Math.round(r.height));
        var clone = svg.cloneNode(true);
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('width', w);
        clone.setAttribute('height', h);
        var str = new XMLSerializer().serializeToString(clone);
        var img = new Image();
        img.onload = function () {
          try {
            var c = document.createElement('canvas');
            c.width = w; c.height = h;
            c.getContext('2d').drawImage(img, 0, 0, w, h);
            res({ url: c.toDataURL('image/png'), rect: r });
          } catch (e) { res(null); }
        };
        img.onerror = function () { res(null); };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(str);
      } catch (e) { res(null); }
    });
  }

  function urlToDataURL(url) {
    return new Promise(function (res) {
      try {
        var img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function () {
          try {
            var c = document.createElement('canvas');
            c.width = img.naturalWidth || 1;
            c.height = img.naturalHeight || 1;
            c.getContext('2d').drawImage(img, 0, 0);
            res(c.toDataURL('image/png'));
          } catch (e) { res(null); }
        };
        img.onerror = function () { res(null); };
        img.src = url;
      } catch (e) { res(null); }
    });
  }

  // CSS background-images on positioned elements (e.g. the corner-square motif).
  async function drawBackgroundImages(pdf, pageEl, pageRect, scale) {
    var all = pageEl.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.tagName === 'IMG') continue;
      var st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      if (inHeaderFooter(el)) continue;
      var bi = st.backgroundImage;
      if (!bi || bi === 'none') continue;
      var m = bi.match(/url\(["']?([^"')]+)["']?\)/);
      if (!m) continue; // skip gradients / non-url backgrounds
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      var sy = bandY(r.top - pageRect.top);
      if (sy === null) continue;
      var dataUrl = await urlToDataURL(m[1]);
      if (!dataUrl) continue;
      try {
        pdf.addImage(dataUrl, 'PNG',
          (r.left - pageRect.left) * PX_TO_PT * scale,
          sy * PX_TO_PT * scale,
          r.width * PX_TO_PT * scale,
          bandH(r.height) * PX_TO_PT * scale);
      } catch (e) { /* ignore */ }
    }
  }

  async function drawSvgs(pdf, pageEl, pageRect, scale) {
    var svgs = pageEl.querySelectorAll('svg');
    for (var i = 0; i < svgs.length; i++) {
      if (inHeaderFooter(svgs[i])) continue;
      var r0 = svgs[i].getBoundingClientRect();
      if (!r0.width || !r0.height) continue;
      var sy = bandY(r0.top - pageRect.top);
      if (sy === null) continue;
      var out = await svgToDataURL(svgs[i]);
      if (!out || !out.url) continue;
      try {
        pdf.addImage(out.url, 'PNG',
          (out.rect.left - pageRect.left) * PX_TO_PT * scale,
          sy * PX_TO_PT * scale,
          out.rect.width * PX_TO_PT * scale,
          bandH(out.rect.height) * PX_TO_PT * scale);
      } catch (e) { /* ignore */ }
    }
  }

  function collectImageRects(pageEl, pageRect) {
    var imgs = pageEl.querySelectorAll('img');
    var rects = [];
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      var r = img.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      var adj = adjustDocxImageRect({
        left: r.left - pageRect.left,
        top: r.top - pageRect.top,
        width: r.width,
        height: r.height
      }, pageRect);
      if (!adj.isHeaderOrFooter) {
        var sy = bandY(adj.top);
        if (sy === null) {
          rects.push(null);
          continue;
        }
        adj.top = sy;
      }
      rects.push(adj);
    }
    return rects;
  }

  function adjustDocxImageRect(rect, pageRect) {
    var pageHeightPx = BAND.pageHeight || pageRect.height;
    var out = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      isHeaderOrFooter: false,
      // Small in-line art (the green dot, tiny icons) is part of the text
      // flow, NOT a float: it must not trigger the float wrap-gap push or
      // the edge gutter (it shoved whole lines down/right for a 14px dot).
      inline: rect.width < 40 || rect.height < 40
    };
    // docx-preview 0.3.x commonly loses the horizontal offset for floating
    // header artwork and leaves it at the left margin. If a large decorative
    // image appears in the page header area at the left margin, pin it to the
    // page's right edge, which matches Word/LibreOffice for the brochure
    // template and avoids shifting the main content.
    if (out.top < 180 && out.left < 160 && out.width >= 100 && out.height >= 100) {
      out.left = Math.max(0, pageRect.width - out.width);
      out.top = 0;
      out.isHeaderOrFooter = true;
    }
    // Full-width footer/banner art is decorative and should not affect text
    // wrap repair.
    if (out.width >= pageRect.width * 0.85) {
      out.left = 0;
      out.top = Math.max(0, pageHeightPx - out.height);
      out.isHeaderOrFooter = true;
    }
    return out;
  }

  function drawImages(pdf, pageEl, pageRect, scale) {
    var imgs = pageEl.querySelectorAll('img');
    var rectIndex = 0;
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      var r = img.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      var adj = CURRENT_IMAGE_RECTS && CURRENT_IMAGE_RECTS[rectIndex]
        ? CURRENT_IMAGE_RECTS[rectIndex]
        : adjustDocxImageRect({
          left: r.left - pageRect.left,
          top: r.top - pageRect.top,
          width: r.width,
          height: r.height
        }, pageRect);
      rectIndex++;
      if (!adj) continue;
      var drawTop = adj.top;
      var gap = 0;
      if (!adj.isHeaderOrFooter) {
        var sy = bandY(adj.top);
        if (sy === null) continue;
        drawTop = sy;
        // Re-insert the float's dropped top wrap margin: draw the image a margin
        // lower and push the text at/below it down the same amount, so the
        // paragraph above gets the gap Word leaves and the wrapped column stays
        // aligned to the image. Skip images already at the page top.
        var sectionTop = r.top - pageRect.top;
        if (sectionTop > 40 && !adj.inline) {
          gap = IMG_WRAP_GAP;
          registerPush(sectionTop, gap);
        }
      }
      var dataUrl = imgToDataURL(img);
      if (!dataUrl) continue;
      try {
        pdf.addImage(dataUrl, 'PNG',
          adj.left * PX_TO_PT * scale,
          (drawTop + gap) * PX_TO_PT * scale,
          adj.width * PX_TO_PT * scale,
          bandH(adj.height) * PX_TO_PT * scale);
      } catch (e) { /* ignore bad image */ }
    }
  }

  // Authoritative page size straight from the .docx XML (twips → pt, 20 twips = 1pt).
  async function readDocxPageSize(buf) {
    try {
      if (!window.JSZip) return null;
      var zip = await window.JSZip.loadAsync(buf);
      var entry = zip.file('word/document.xml');
      if (!entry) return null;
      var xml = await entry.async('string');
      var wm = xml.match(/<w:pgSz\b[^>]*\bw:w="(\d+)"/);
      var hm = xml.match(/<w:pgSz\b[^>]*\bw:h="(\d+)"/);
      if (!wm || !hm) return null;
      var bgm = xml.match(/<w:background\b[^>]*\bw:color="([0-9A-Fa-f]{6})"/);
      return {
        wPt: parseInt(wm[1], 10) / 20,
        hPt: parseInt(hm[1], 10) / 20,
        backgroundColor: bgm ? bgm[1] : null
      };
    } catch (e) { return null; }
  }

  function paintPageBackground(pdf, wPt, hPt, backgroundColor) {
    if (!backgroundColor) return;
    var col = parseColor(backgroundColor);
    try {
      pdf.setFillColor(col[0], col[1], col[2]);
      pdf.rect(0, 0, wPt, hPt, 'F');
    } catch (e) { /* non-fatal; content can still render */ }
  }

  // <img> elements load asynchronously; wait so geometry + rasterization work.
  function waitForImages(root) {
    var imgs = Array.prototype.slice.call(root.querySelectorAll('img'));
    return Promise.all(imgs.map(function (img) {
      if (img.complete && img.naturalWidth) return Promise.resolve();
      return new Promise(function (res) {
        img.addEventListener('load', res, { once: true });
        img.addEventListener('error', res, { once: true });
      });
    }));
  }

  function normalizeDocxFloatingArtwork(root) {
    var pages = root.querySelectorAll('.docx-wrapper > section, section.docx');
    for (var p = 0; p < pages.length; p++) {
      var page = pages[p];
      var pageRect = page.getBoundingClientRect();
      if (!pageRect.width || !pageRect.height) continue;
      page.style.position = page.style.position || 'relative';
      var imgs = page.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        var r = img.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        var left = r.left - pageRect.left;
        var top = r.top - pageRect.top;
        var isHeaderArt = top < 80 && left > 70 && left < 130 && r.width >= 100 && r.height >= 100;
        var isFooterArt = top > pageRect.height - 320 && r.width >= pageRect.width * 0.85;
        if (!isHeaderArt && !isFooterArt) continue;

        var holder = img.parentElement;
        img.style.position = 'absolute';
        img.style.margin = '0';
        img.style.zIndex = '0';
        img.style.width = r.width + 'px';
        img.style.height = r.height + 'px';
        if (isHeaderArt) {
          img.style.left = 'auto';
          img.style.right = '0px';
          img.style.top = '0px';
          var header = img.closest && img.closest('header');
          if (header) {
            header.style.position = 'absolute';
            header.style.left = '0px';
            header.style.right = '0px';
            header.style.top = '0px';
            header.style.height = '0px';
            header.style.margin = '0px';
            header.style.padding = '0px';
          }
          if (holder) {
            holder.style.height = '0px';
            holder.style.minHeight = '0px';
            holder.style.margin = '0px';
            holder.style.padding = '0px';
          }
        } else if (isFooterArt) {
          var footer = img.closest && img.closest('footer');
          if (footer) {
            footer.style.position = 'absolute';
            footer.style.left = '0px';
            footer.style.right = '0px';
            footer.style.bottom = '0px';
            footer.style.height = r.height + 'px';
            footer.style.margin = '0px';
            footer.style.padding = '0px';
          }
          img.style.left = '0px';
          img.style.right = 'auto';
          img.style.bottom = '0px';
          if (holder) {
            holder.style.height = '0px';
            holder.style.minHeight = '0px';
            holder.style.margin = '0px';
            holder.style.padding = '0px';
          }
        }
      }
    }
  }

  function textContentOf(el) {
    return (el && (el.innerText || el.textContent) || '').replace(/\s+/g, ' ').trim();
  }

  // ── List markers ───────────────────────────────────────────────────────────
  // docx-preview numbers lists via ::before pseudo-elements with CSS counters.
  // Pseudo-elements have no text nodes, so the TreeWalker never saw them and
  // every bullet/number vanished from the PDF. Re-evaluate the counters in
  // document order and draw each marker at the ::before position.
  function decodeCssString(s) {
    return String(s || '').replace(/\\([0-9a-fA-F]{1,6})\s?/g, function (_m, hex) {
      var code = parseInt(hex, 16);
      return code ? String.fromCodePoint(code) : '';
    }).replace(/\\(.)/g, '$1');
  }

  function formatCounter(n, style) {
    n = Math.max(0, n | 0);
    var s = String(style || 'decimal').toLowerCase();
    if (s.indexOf('roman') !== -1) {
      var romans = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
        [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
      var out = ''; var v = Math.max(1, n);
      for (var i = 0; i < romans.length; i++) while (v >= romans[i][0]) { out += romans[i][1]; v -= romans[i][0]; }
      return s.indexOf('upper') === 0 ? out.toUpperCase() : out;
    }
    if (s.indexOf('alpha') !== -1 || s.indexOf('latin') !== -1) {
      var ch = String.fromCharCode(96 + Math.max(1, ((n - 1) % 26) + 1));
      return s.indexOf('upper') === 0 ? ch.toUpperCase() : ch;
    }
    return String(n);
  }

  // Word bullet glyphs live in symbol-font PUA slots; map the common ones to
  // Unicode so any embedded/standard PDF font can show them.
  function mapSymbolMarker(text, fontFamily) {
    var out = '';
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      var base = (c >= 0xF000 && c <= 0xF0FF) ? c - 0xF000 : c;
      // Map to WinAnsi-safe glyphs: list docs without embedded fonts render
      // with standard-14 faces, where ●/○/▪ are missing (drew tofu
      // dashes over the text in Google-Docs-exported files).
      if (base === 0xB7 || base === 0x25CF || base === 0x2022) out += '•';
      else if (base === 0x25CB || base === 0x25E6) out += 'o';
      else if (base === 0xA7 || base === 0x25AA || base === 0x25A0) out += '•';
      else if (base === 0xD8) out += '>';
      else if (base === 0xFC) out += '✓';
      else out += text[i];
    }
    if (!out.trim() && /symbol|wingding/i.test(String(fontFamily || ''))) return '•';
    return out;
  }

  function applyCounterDirective(counters, directive, isIncrement) {
    var d = String(directive || '').trim();
    if (!d || d === 'none') return;
    var re = /([\w-]+)(?:\s+(-?\d+))?/g;
    var m;
    while ((m = re.exec(d)) !== null) {
      var name = m[1];
      var val = m[2] !== undefined ? parseInt(m[2], 10) : (isIncrement ? 1 : 0);
      if (isIncrement) counters[name] = (counters[name] || 0) + val;
      else counters[name] = val;
    }
  }

  function evalBeforeContent(content, counters) {
    var out = '';
    var re = /"((?:[^"\\]|\\.)*)"|counters?\(\s*([\w-]+)\s*(?:,\s*"((?:[^"\\]|\\.)*)"\s*)?(?:,\s*([\w-]+)\s*)?\)/g;
    var m;
    while ((m = re.exec(content)) !== null) {
      if (m[1] !== undefined) out += decodeCssString(m[1]);
      else out += formatCounter(counters[m[2]] || 0, m[4] || m[3]);
    }
    return out;
  }

  // ── ToC dot leaders ────────────────────────────────────────────────────────
  // Word ToC entries use a right tab stop with a dot leader ("Title ..... 8").
  // docx-preview drops the tab stop: the number lands right after the title
  // with no dots. Re-lay each docx_toc paragraph: page number right-aligned at
  // the paragraph's right edge, dot leader filling the gap. The number's text
  // node is marked so drawTextNodes skips it.
  var __tocMeasCtx = null;
  function measureTextPx(text, style, fontSizePx) {
    if (!__tocMeasCtx) __tocMeasCtx = document.createElement('canvas').getContext('2d');
    __tocMeasCtx.font = (style.fontStyle === 'italic' ? 'italic ' : '') +
      (parseInt(style.fontWeight, 10) >= 600 ? '700 ' : '') +
      fontSizePx + 'px ' + style.fontFamily;
    return __tocMeasCtx.measureText(text).width;
  }

  function drawTocLeaders(pdf, pageEl, pageRect, scale) {
    var tocs = pageEl.querySelectorAll('p[class*="docx_toc"]');
    for (var i = 0; i < tocs.length; i++) {
      var para = tocs[i];
      var textNodes = [];
      var tw = document.createTreeWalker(para, NodeFilter.SHOW_TEXT);
      var tn;
      while ((tn = tw.nextNode())) if (tn.nodeValue.trim()) textNodes.push(tn);
      if (textNodes.length < 2) continue;
      var numNode = textNodes[textNodes.length - 1];
      if (!/^\s*\d+\s*$/.test(numNode.nodeValue)) continue;
      var numText = numNode.nodeValue.trim();
      numNode.parentElement.dataset.kpTocNum = '1';
      var rg = document.createRange();
      rg.selectNodeContents(numNode);
      var numRects = rg.getClientRects();
      if (!numRects.length) continue;
      var numRect = numRects[0];
      // Title end: rightmost text fragment on the number's line (excl. number).
      var titleRight = null;
      for (var t = 0; t < textNodes.length - 1; t++) {
        rg.selectNodeContents(textNodes[t]);
        var rr = rg.getClientRects();
        for (var q = 0; q < rr.length; q++) {
          if (Math.abs(rr[q].top - numRect.top) > 3) continue;
          if (titleRight === null || rr[q].right > titleRight) titleRight = rr[q].right;
        }
      }
      if (titleRight === null) titleRight = numRect.left;
      var topRel = numRect.top - pageRect.top;
      var sy = bandY(topRel);
      if (sy === null) continue;
      sy += shiftFor(topRel);
      var numStyle = window.getComputedStyle(numNode.parentElement);
      var fontSizePx = parseFloat(numStyle.fontSize) || 16;
      var baselinePx = sy + Math.min(numRect.height, fontSizePx) * 0.8;
      var paraRect = para.getBoundingClientRect();
      var rightEdge = paraRect.right - (parseFloat(window.getComputedStyle(para).paddingRight) || 0) - pageRect.left;
      var numW = measureTextPx(numText, numStyle, fontSizePx);
      var numX = rightEdge - numW;
      var col = parseColor(numStyle.color);
      pdf.setFont(numStyle.fontFamily, fontStyle(numStyle.fontWeight, numStyle.fontStyle === 'italic'));
      pdf.setFontSize(fontSizePx * PX_TO_PT * scale);
      pdf.setTextColor(col[0], col[1], col[2]);
      try {
        pdf.text(numText, numX * PX_TO_PT * scale, baselinePx * PX_TO_PT * scale, { baseline: 'alphabetic' });
      } catch (e) { /* skip */ }
      // Dot leader between title end and the number.
      var gapStart = (titleRight - pageRect.left) + 6;
      var gapEnd = numX - 6;
      if (gapEnd - gapStart > 8) {
        var dotAdv = Math.max(2, measureTextPx('. ', numStyle, fontSizePx));
        var count = Math.floor((gapEnd - gapStart) / dotAdv);
        if (count > 0) {
          var dots = new Array(count + 1).join('. ').replace(/\s+$/, '');
          try {
            pdf.text(dots, gapStart * PX_TO_PT * scale, baselinePx * PX_TO_PT * scale, { baseline: 'alphabetic' });
          } catch (e) { /* skip */ }
        }
      }
    }
  }

  function drawListMarkers(pdf, pageEl, pageRect, scale) {
    var counters = {};
    var all = pageEl.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var st = window.getComputedStyle(el);
      if (st.display === 'none') continue;
      applyCounterDirective(counters, st.counterReset, false);
      var bef = window.getComputedStyle(el, '::before');
      var content = bef.content;
      if (!content || content === 'none' || content === 'normal') continue;
      // Counter state must advance on EVERY marker in flow order, even ones
      // whose band is a different page — so do this before the band check.
      applyCounterDirective(counters, bef.counterIncrement, true);
      var marker = mapSymbolMarker(evalBeforeContent(content, counters).replace(/[\t\s]+$/, ''), bef.fontFamily);
      if (!marker) continue;
      // First visible text of the item gives the marker its line (top + size).
      var tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      var tn = tw.nextNode();
      while (tn && !tn.nodeValue.trim()) tn = tw.nextNode();
      var lineRect = null;
      if (tn) {
        var rg = document.createRange();
        rg.selectNodeContents(tn);
        var rr = rg.getClientRects();
        if (rr.length) lineRect = rr[0];
      }
      var elRect = el.getBoundingClientRect();
      if (!lineRect) lineRect = elRect;
      var topRel = lineRect.top - pageRect.top;
      var sy = bandY(topRel);
      if (sy === null) continue;
      sy += shiftFor(topRel);
      var fontPx = parseFloat(bef.fontSize) || parseFloat(st.fontSize) || 16;
      // Right-align the marker so it ENDS just before the first text glyph —
      // measuring its own width. Deriving x from indents alone put markers on
      // top of the text when docx-preview expressed the hang via padding.
      var markerW = measureTextPx(marker, bef, fontPx);
      var xPx = lineRect.left - pageRect.left - markerW - 6;
      var ti = parseFloat(st.textIndent) || 0;
      if (ti < 0) {
        var hangX = elRect.left + (parseFloat(st.paddingLeft) || 0) + ti - pageRect.left;
        // Use the hanging-indent slot when it's sane (left of the text but not
        // colliding with it); otherwise keep the measured right-aligned spot.
        if (hangX + markerW <= lineRect.left - pageRect.left - 2) xPx = hangX;
      }
      if (xPx < 0) xPx = Math.max(0, lineRect.left - pageRect.left - markerW - 2);
      var col = parseColor(bef.color && bef.color !== 'rgba(0, 0, 0, 0)' ? bef.color : st.color);
      pdf.setFont(/symbol|wingding/i.test(bef.fontFamily) ? st.fontFamily : bef.fontFamily,
        fontStyle(bef.fontWeight, bef.fontStyle === 'italic'));
      pdf.setFontSize(fontPx * PX_TO_PT * scale);
      pdf.setTextColor(col[0], col[1], col[2]);
      var baselinePx = sy + Math.min(lineRect.height, fontPx) * 0.8;
      try {
        pdf.text(marker, xPx * PX_TO_PT * scale, baselinePx * PX_TO_PT * scale, { baseline: 'alphabetic' });
      } catch (e) { /* skip */ }
    }
  }

  function findLateHeadingBreaks(pageEl, pageRect, pageHeightPx) {
    var breaks = [];
    if (!pageEl || !pageRect || !pageHeightPx) return breaks;
    var article = pageEl.querySelector('article') || pageEl;
    var articleRect = article.getBoundingClientRect();
    var targetTop = Math.max(0, articleRect.top - pageRect.top);
    var headings = pageEl.querySelectorAll('p, h1, h2, h3, h4, h5, h6');
    for (var i = 0; i < headings.length; i++) {
      var el = headings[i];
      var txt = textContentOf(el);
      if (!txt) continue;
      var cls = String(el.className || '');
      var isHeading = /^H[1-6]$/i.test(el.tagName) || /\bdocx_heading[1-6]\b/.test(cls);
      if (!isHeading) continue;
      var levelMatch = String(el.tagName || '').match(/^H([1-6])$/i) || cls.match(/\bdocx_heading([1-6])\b/i);
      var level = levelMatch ? parseInt(levelMatch[1], 10) : 6;
      var r = el.getBoundingClientRect();
      var top = r.top - pageRect.top;
      // Word/LibreOffice keeps late headings with following content instead of
      // leaving the heading stranded above the footer. docx-preview emits one
      // tall section, so introduce a body band break before such headings.
      if (top > pageHeightPx * 0.65 && top < pageHeightPx) {
        var breakTop = Math.max(0, top - 10);
        if (breakTop > 0) breaks.push({ top: breakTop, offset: targetTop + 10, level: level });
      }
    }
    breaks.sort(function (a, b) { return a.top - b.top; });
    var collapsed = [];
    var cluster = null;
    var flush = function () {
      if (cluster && cluster.best) collapsed.push(cluster.best);
      cluster = null;
    };
    for (var bi = 0; bi < breaks.length; bi++) {
      var br = breaks[bi];
      if (!cluster || br.top >= cluster.start + pageHeightPx) {
        flush();
        cluster = { start: br.top, best: br };
        continue;
      }
      var bestLevel = Number(cluster.best.level) || 6;
      var curLevel = Number(br.level) || 6;
      // Prefer the highest-level heading in a late-page cluster (H1 before H2).
      // If headings have the same level, break at the later one so content that
      // still fits on the current page is not prematurely pushed forward.
      if (curLevel < bestLevel || (curLevel === bestLevel && br.top > cluster.best.top)) {
        cluster.best = br;
      }
    }
    flush();
    return collapsed;
  }

  // Word paragraphs/styles can force a page break (w:pageBreakBefore — e.g.
  // this demo's Heading1 style). docx-preview translates it to CSS
  // break-before, which is inert in a continuous flow, so without honoring it
  // four Word pages compressed into two. Every such element becomes a HARD
  // band cut (unlike the positional late-heading heuristic).
  function findForcedPageBreaks(pageEl, pageRect) {
    var breaks = [];
    if (!pageEl || !pageRect) return breaks;
    var article = pageEl.querySelector('article') || pageEl;
    var articleRect = article.getBoundingClientRect();
    var targetTop = Math.max(0, articleRect.top - pageRect.top);
    var els = pageEl.querySelectorAll('p, h1, h2, h3, h4, h5, h6, table, div');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var st = window.getComputedStyle(el);
      var bb = st.breakBefore || st.pageBreakBefore || '';
      if (bb !== 'page' && bb !== 'always' && bb !== 'left' && bb !== 'right') continue;
      if (el.tagName !== 'TABLE' && !textContentOf(el)) continue;
      var top = el.getBoundingClientRect().top - pageRect.top;
      // The document's very first element starting a "new" page is a no-op.
      if (top < targetTop + 8) continue;
      breaks.push({ top: Math.max(0, top - 6), offset: targetTop + 10 });
    }
    return breaks;
  }

  function makePageBands(renderedHpx, pageHeightPx, customBreaks) {
    var breaks = (customBreaks || []).map(function (v) {
      return typeof v === 'number' ? { top: v, offset: 0 } : v;
    }).filter(function (v) {
      return v && v.top > 1 && v.top < renderedHpx - 1;
    }).sort(function (a, b) { return a.top - b.top; });
    // Dedupe cuts landing at (nearly) the same flow position — a forced break
    // and the late-heading heuristic often nominate the same heading.
    var cuts = [];
    for (var i = 0; i < breaks.length; i++) {
      if (cuts.length && breaks[i].top - cuts[cuts.length - 1].top < 4) continue;
      cuts.push(breaks[i]);
    }
    // Fill each segment between consecutive cuts with page-height bands; the
    // band that STARTS at a cut carries that cut's offset (top-margin shim).
    // This replaces the old one-band-per-break loop, which silently DROPPED
    // any break landing inside the page-height window after a previous break
    // (short forced-break sections lost their page).
    var bands = [];
    var t = 0;
    for (var ci = 0; ci <= cuts.length; ci++) {
      var end = ci < cuts.length ? cuts[ci].top : Math.max(renderedHpx, pageHeightPx);
      var first = ci > 0;
      // Ignore a sub-line tail: hf reserves shrink the band height slightly,
      // and a document that exactly filled one page then spilled 2-6px of
      // nothing onto a spurious second page.
      var tailEps = Math.max(4, pageHeightPx * 0.015);
      while (t < end - tailEps) {
        bands.push({ top: t, bot: Math.min(end, t + pageHeightPx), offset: first ? (cuts[ci - 1].offset || 0) : 0 });
        t += pageHeightPx;
        first = false;
      }
      t = end;
    }
    return bands.length ? bands : [{ top: 0, bot: pageHeightPx }];
  }

  async function docxToPdf(file) {
    HF.hdr = null; HF.ftr = null; HF_PASS = false;
    showStatus('Loading Word importer…');
    await ensureLibs();
    showStatus('Reading document…');
    var buf = await file.arrayBuffer();
    // jsZip consumes the buffer; keep a copy for docx-preview.
    var truePage = await readDocxPageSize(buf.slice(0));
    DOCX_EMBEDDED_FONTS = await parseDocxEmbeddedFonts(buf.slice(0));
    await registerDocxEmbeddedFonts(DOCX_EMBEDDED_FONTS);

    // Offscreen render target.
    var holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-100000px;top:0;background:#fff;';
    document.body.appendChild(holder);

    try {
      showStatus('Laying out pages…');
      await window.docx.renderAsync(buf, holder, null, {
        className: 'docx',
        inWrapper: true,
        breakPages: true,
        // Respect Word's rendered page-break hints so the document paginates
        // into real pages (otherwise it renders as one giant section).
        ignoreLastRenderedPageBreak: false,
        experimental: true,
        useBase64URL: true,
        renderHeaders: true,
        renderFooters: true
      });
      // docx-preview applies `hyphens:auto` + `overflow-wrap:break-word` to text
      // spans, so Chromium hyphenates/breaks words mid-word (e.g. "tin-cidunt",
      // "in-sitam") that Word/LibreOffice keep whole — this is the main source
      // of wrong line breaks. Word only hyphenates when the document opts in
      // (w:autoHyphenation), which the common templates do not. Force wrapping
      // to occur at spaces only so our measured line breaks match Word.
      var wrapFix = document.createElement('style');
      wrapFix.textContent =
        '.docx-wrapper, .docx-wrapper * {' +
        '  -webkit-hyphens: none !important;' +
        '  hyphens: none !important;' +
        '  overflow-wrap: normal !important;' +
        '  word-break: normal !important;' +
        '}';
      holder.appendChild(wrapFix);
      if (document.fonts && document.fonts.ready) {
        try { await document.fonts.ready; } catch (e) { /* continue with fallback metrics */ }
      }
      await waitForImages(holder);
      normalizeDocxFloatingArtwork(holder);

      // docx-preview wraps each rendered page in a <section> inside .docx-wrapper.
      var pageEls = holder.querySelectorAll('.docx-wrapper > section');
      if (!pageEls.length) pageEls = holder.querySelectorAll('section.docx');
      if (!pageEls.length) throw new Error('No pages were produced from the document.');

      var pdf = null;
      var pageNo = 0;

      for (var p = 0; p < pageEls.length; p++) {
        var pageEl = pageEls[p];
        var pageRect = pageEl.getBoundingClientRect();
        var renderedWpx = pageRect.width;
        var renderedHpx = pageRect.height;

        // True page size from the docx XML wins; scale the rendered geometry to
        // it so positions stay correct no matter how docx-preview sized the box.
        var wPt = (truePage && truePage.wPt) || renderedWpx * PX_TO_PT || 595.28;
        var hPt = (truePage && truePage.hPt) || renderedHpx * PX_TO_PT || 841.89;
        var scale = renderedWpx > 0 ? (wPt / (renderedWpx * PX_TO_PT)) : 1;

        // docx-preview doesn't paginate documents that flow by overflow (no
        // explicit page breaks): it emits one tall section. Slice it into
        // page-height bands so we produce real, correctly-sized pages.
        var bandHpx = (PX_TO_PT * scale) > 0 ? (hPt / (PX_TO_PT * scale)) : renderedHpx;

        // Capture this section's header/footer for per-page replication —
        // inheriting the previous section's when absent (Word semantics that
        // docx-preview does not apply).
        var hdrEl = pageEl.querySelector('header');
        var ftrEl = pageEl.querySelector('footer');
        if (hdrEl && hdrEl.getBoundingClientRect().height > 0) {
          var hr = hdrEl.getBoundingClientRect();
          HF.hdr = { el: hdrEl, rect: pageRect, topRel: hr.top - pageRect.top, botRel: hr.bottom - pageRect.top };
        }
        if (ftrEl && ftrEl.getBoundingClientRect().height > 0) {
          var fr = ftrEl.getBoundingClientRect();
          HF.ftr = { el: ftrEl, rect: pageRect, topRel: fr.top - pageRect.top, botRel: fr.bottom - pageRect.top,
                     fromBottom: pageRect.height - (fr.top - pageRect.top) };
        }
        // Reserve header/footer space on EVERY page of a split section, and
        // start the flow bands below this section's own header.
        var pad = window.getComputedStyle(pageEl);
        var padTop = parseFloat(pad.paddingTop) || 0;
        var padBot = parseFloat(pad.paddingBottom) || 0;
        var contentTopY = HF.hdr ? Math.max(HF.hdr.botRel, padTop * 0.5) : padTop;
        var ftrReserve = HF.ftr ? Math.max(HF.ftr.fromBottom, padBot * 0.5) : padBot;
        var bodyTop = (hdrEl && HF.hdr && HF.hdr.el === hdrEl) ? HF.hdr.botRel : 0;
        var bodyBot = (ftrEl && HF.ftr && HF.ftr.el === ftrEl) ? (renderedHpx - HF.ftr.fromBottom) : renderedHpx;
        var effHpx = Math.max(bandHpx * 0.35, bandHpx - contentTopY - ftrReserve);

        // docx-preview splits at Word's OWN page-break markers, so a multi-
        // section document's section = one Word page. Browser layout runs
        // 10-35% taller than Word's, spilling a few lines onto a spurious
        // extra page (17 pages for a 10-page contract). When the overflow is
        // moderate, COMPRESS the section's Y mapping to fit one page — glyph
        // sizes stay, only the leading tightens back to Word's.
        var contentSpan = Math.max(1, bodyBot - bodyTop);
        var availSpan = Math.max(1, bandHpx - contentTopY - ftrReserve);
        // Cap 1.5, A/B'd on the corpus: 1.4 lost four exact page-count matches
        // (professional/cloud-svc/dpa sections render at 1.4-1.5x) to gain one
        // page on Series Seed (whose page markers are stale — a known miss).
        var singleSqueeze = pageEls.length > 1 && contentSpan > availSpan && contentSpan <= availSpan * 1.5;
        var pageBands;
        if (singleSqueeze) {
          pageBands = [{ top: bodyTop, bot: bodyBot, offset: 0, yScale: availSpan / contentSpan, squeezed: true }];
        } else {
          pageBands = makePageBands(
            Math.max(bodyBot - bodyTop, 1),
            effHpx,
            truePage && pageEls.length === 1
              ? findForcedPageBreaks(pageEl, pageRect).concat(findLateHeadingBreaks(pageEl, pageRect, effHpx))
                  .map(function (b) { var o = typeof b === 'number' ? { top: b, offset: 0 } : b; o.top -= bodyTop; return o; })
              : []
          ).map(function (b) { b.top += bodyTop; b.bot += bodyTop; return b; });
        }

        var drawHFPass = async function (hf, isFooter) {
          if (!hf) return;
          var sv = { top: BAND.top, bot: BAND.bot, offset: BAND.offset, yScale: BAND.yScale };
          HF_PASS = true;
          BAND.yScale = 1;
          BAND.top = hf.topRel;
          BAND.bot = hf.botRel;
          BAND.offset = isFooter ? (bandHpx - hf.fromBottom) : hf.topRel;
          try {
            drawElementBackgrounds(pdf, hf.el, hf.rect, scale);
            drawTextNodes(pdf, hf.el, hf.rect, scale);
          } catch (e) { /* keep the page */ }
          HF_PASS = false;
          BAND.top = sv.top; BAND.bot = sv.bot; BAND.offset = sv.offset; BAND.yScale = sv.yScale;
        };

        for (var s = 0; s < pageBands.length; s++) {
          pageNo++;
          showStatus('Converting page ' + pageNo + '…');
          BAND.top = pageBands[s].top;
          BAND.bot = pageBands[s].bot;
          BAND.yScale = pageBands[s].yScale || 1;
          // Every page's content starts below the (possibly inherited) header.
          BAND.offset = pageBands[s].squeezed
            ? contentTopY
            : (pageBands[s].offset || 0) + (s === 0
              ? (bodyTop > 0 ? bodyTop : Math.max(0, contentTopY - padTop))
              : contentTopY);
          BAND.firstBodyPage = pageNo === 1;
          BAND.pageHeight = bandHpx;
          BAND.pushes = [];

          if (!pdf) {
            pdf = new NativePdfBuilder(wPt, hPt);
          } else {
            pdf.addPage([wPt, hPt], wPt > hPt ? 'landscape' : 'portrait');
          }
          paintPageBackground(pdf, wPt, hPt, truePage && truePage.backgroundColor);

          // Paint back-to-front: fills, background images, vector shapes,
          // raster images, then text on top.
          CURRENT_IMAGE_RECTS = collectImageRects(pageEl, pageRect);
          GUTTER_LINES = {};
          drawElementBackgrounds(pdf, pageEl, pageRect, scale);
          await drawBackgroundImages(pdf, pageEl, pageRect, scale);
          await drawSvgs(pdf, pageEl, pageRect, scale);
          drawImages(pdf, pageEl, pageRect, scale);
          drawTocLeaders(pdf, pageEl, pageRect, scale);
          drawTextNodes(pdf, pageEl, pageRect, scale);
          drawListMarkers(pdf, pageEl, pageRect, scale);
          await drawHFPass(HF.hdr, false);
          await drawHFPass(HF.ftr, true);
          // Yield so the status toast can paint on large documents.
          await new Promise(function (r) { setTimeout(r, 0); });
        }
      }
      HF.hdr = null; HF.ftr = null;
      BAND.top = 0; BAND.bot = Infinity; BAND.offset = 0; BAND.yScale = 1; BAND.firstBodyPage = false; BAND.pageHeight = null; CURRENT_IMAGE_RECTS = [];

      return await pdf.generate();
    } finally {
      document.body.removeChild(holder);
      hideStatus();
    }
  }

  // Convert + hand off to the existing PDF pipeline.
  async function importDocxFile(file) {
    try {
      var bytes = await docxToPdf(file);
      var pdfName = (file.name || 'document.docx').replace(/\.docx$/i, '.pdf');
      if (typeof window.__pdfLoadBytes === 'function') {
        // Word is paragraph-flow: let edit mode collapse each column into one
        // reflowing textbox (multi-column docs still split per column upstream).
        window.__pdfParagraphSourceHint = true;
        await window.__pdfLoadBytes(bytes, pdfName);
        // Mark provenance so the editor/UI can tell this came from Word.
        window.__pdfImportedFromDocx = true;
      } else {
        throw new Error('PDF loader (window.__pdfLoadBytes) is not available.');
      }
    } catch (err) {
      hideStatus();
      console.error('[docx-import]', err);
      alert('Could not import the Word document:\n' + (err && err.message ? err.message : err));
    }
  }

  window.__isDocxFile = isDocxFile;
  window.__docxToPdf = docxToPdf;
  window.__importDocxFile = importDocxFile;
})();
