/**
 * pdf-to-docx.js — export the open PDF as a Word (.docx) document.
 *
 * Rebuilds logical structure from each page's TEXT SELECTION MODEL (runs with
 * text, x/y, font, size): runs -> visual lines -> paragraphs (vertical-gap +
 * indent grouping), styled w:r runs (font, size, bold/italic, color where
 * known), page size from the PDF page, explicit page breaks between pages.
 *
 * Images: real PDF image XObjects (JPEG / PNG) are extracted from each page's
 * content stream via window.tokenizeContent + window.preparePageImageResources
 * (both exposed by images.js), then embedded as absolutely-positioned VML
 * shapes at their correct PDF coordinates.
 *
 * Exposes: window.__pdfToDocx() -> Promise<Uint8Array>  (the .docx bytes)
 * Limitations (v2): tables come out as plain paragraphs; vector graphics are
 * not exported (only raster XObject images).
 */
(function () {
  if (typeof window === 'undefined' || window.__pdfToDocx) return;

  function xmlEsc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/[ --]/g, '');
  }

  function median(a) {
    if (!a.length) return 0;
    var s = a.slice().sort(function (x, y) { return x - y; });
    return s[s.length >> 1];
  }

  // Group one page's runs into visual lines, lines into paragraphs.
  function pageParagraphs(model) {
    var runs = (model.runs || []).filter(function (r) {
      return r && typeof r.text === 'string' && /\S/.test(r.text) && r.rect;
    });
    if (!runs.length) return [];
    var heights = runs.map(function (r) { return r.rect.height || 10; });
    var medH = median(heights) || 10;
    var lines = [];
    runs.slice().sort(function (a, b) {
      var dy = (a.rect.top || 0) - (b.rect.top || 0);
      if (Math.abs(dy) > medH * 0.5) return dy;
      return (a.rect.left || 0) - (b.rect.left || 0);
    }).forEach(function (r) {
      var last = lines[lines.length - 1];
      if (last && Math.abs((r.rect.top || 0) - last.top) <= medH * 0.5) {
        last.runs.push(r);
        last.top = Math.min(last.top, r.rect.top);
        last.bottom = Math.max(last.bottom, r.rect.bottom);
        last.left = Math.min(last.left, r.rect.left);
        last.right = Math.max(last.right, r.rect.right);
      } else {
        lines.push({ top: r.rect.top, bottom: r.rect.bottom, left: r.rect.left, right: r.rect.right, runs: [r] });
      }
    });
    lines.forEach(function (l) { l.runs.sort(function (a, b) { return a.rect.left - b.rect.left; }); });

    var gaps = [];
    for (var i = 1; i < lines.length; i++) {
      var g = lines[i].top - lines[i - 1].bottom;
      if (g >= 0) gaps.push(g);
    }
    var medGap = median(gaps);
    var paras = [];
    lines.forEach(function (l, li) {
      var prev = li > 0 ? lines[li - 1] : null;
      var gap = prev ? l.top - prev.bottom : Infinity;
      var newPara = !prev || gap > Math.max(medGap * 1.9 + 1, (l.bottom - l.top) * 0.65);
      if (newPara || !paras.length) paras.push({ lines: [] });
      paras[paras.length - 1].lines.push(l);
    });
    var pw = Number(model.pageWidth) || 612;
    paras.forEach(function (p) {
      var left = Math.min.apply(null, p.lines.map(function (l) { return l.left; }));
      var right = Math.max.apply(null, p.lines.map(function (l) { return l.right; }));
      var lm = left, rm = pw - right;
      p.align = (lm > pw * 0.15 && Math.abs(lm - rm) < pw * 0.06) ? 'center' : 'left';
      p.indentPt = Math.max(0, left - pw * 0.1);
    });
    return paras;
  }

  function runProps(r) {
    var fname = String(r.fontDisplayName || r.font || '');
    var bold = /bold|black|heavy|-bd\b/i.test(fname);
    var italic = /italic|oblique|-it\b/i.test(fname);
    var base = fname.replace(/^[A-Z]{6}\+/, '').split(/[-,]/)[0].trim() || 'Calibri';
    var sizePt = Number(r.fontSize) || Math.round(((r.rect && r.rect.height) || 11) * 0.92);
    sizePt = Math.max(6, Math.min(72, Math.round(sizePt)));
    return { bold: bold, italic: italic, family: base, szHalf: sizePt * 2 };
  }

  function paraXml(p) {
    var out = ['<w:p><w:pPr>'];
    if (p.pageBreakBefore) out.push('<w:pageBreakBefore/>');
    if (p.align === 'center') out.push('<w:jc w:val="center"/>');
    if (p.indentPt > 2 && p.align !== 'center') {
      out.push('<w:ind w:left="' + Math.round(p.indentPt * 20) + '"/>');
    }
    out.push('</w:pPr>');
    p.lines.forEach(function (l, li) {
      l.runs.forEach(function (r, ri) {
        var rp = runProps(r);
        var prevR = ri > 0 ? l.runs[ri - 1] : (li > 0 ? p.lines[li - 1].runs[p.lines[li - 1].runs.length - 1] : null);
        var text = r.text;
        if (prevR && !/\s$/.test(prevR.text) && !/^\s/.test(text)) {
          var gapPt = ri > 0 ? (r.rect.left - l.runs[ri - 1].rect.right) : 999;
          if (gapPt > ((r.rect.height || 10) * 0.14)) text = ' ' + text;
        }
        out.push('<w:r><w:rPr>' +
          '<w:rFonts w:ascii="' + xmlEsc(rp.family) + '" w:hAnsi="' + xmlEsc(rp.family) + '"/>' +
          (rp.bold ? '<w:b/>' : '') + (rp.italic ? '<w:i/>' : '') +
          '<w:sz w:val="' + rp.szHalf + '"/><w:szCs w:val="' + rp.szHalf + '"/>' +
          '</w:rPr><w:t xml:space="preserve">' + xmlEsc(text) + '</w:t></w:r>');
      });
    });
    out.push('</w:p>');
    return out.join('');
  }

  // ---------- image helpers ----------

  function dataUrlToBytes(dataUrl) {
    var text = String(dataUrl || '');
    var comma = text.indexOf(',');
    if (comma < 0) return new Uint8Array(0);
    var b64 = text.slice(comma + 1);
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Extract real image XObjects from a page using the existing images.js APIs.
  // Returns [{left, top, width, height, dataUrl}] in PDF points (top-left origin).
  async function extractPageImages(pageData) {
    if (!pageData) return [];
    var tokenize = window.tokenizeContent;
    var prepareResources = window.preparePageImageResources;
    if (typeof tokenize !== 'function' || typeof prepareResources !== 'function') return [];
    var content = typeof pageData.content === 'string' ? pageData.content : '';
    if (!content) return [];
    var tokens;
    try { tokens = tokenize(content); } catch (e) { return []; }
    if (!Array.isArray(tokens) || !tokens.length) return [];
    var helper;
    try { helper = await prepareResources(pageData, null); } catch (e) { return []; }
    if (!helper || typeof helper.decodeXObject !== 'function') return [];

    var pageH = Number(pageData.height) || 792;
    var ctmStack = [];
    var ctm = [1, 0, 0, 1, 0, 0];
    var images = [];
    var seen = new Set();

    function multiply(a, b) {
      return [
        a[0]*b[0] + a[2]*b[1],
        a[1]*b[0] + a[3]*b[1],
        a[0]*b[2] + a[2]*b[3],
        a[1]*b[2] + a[3]*b[3],
        a[0]*b[4] + a[2]*b[5] + a[4],
        a[1]*b[4] + a[3]*b[5] + a[5]
      ];
    }

    function placementFromCTM(matrix) {
      var pts = [
        {x: matrix[4],              y: matrix[5]},
        {x: matrix[0]+matrix[4],    y: matrix[1]+matrix[5]},
        {x: matrix[2]+matrix[4],    y: matrix[3]+matrix[5]},
        {x: matrix[0]+matrix[2]+matrix[4], y: matrix[1]+matrix[3]+matrix[5]}
      ];
      var left   = Math.min(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
      var right  = Math.max(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
      var bottom = Math.min(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
      var topPdf = Math.max(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
      return {
        left:   Math.round(left   * 100) / 100,
        top:    Math.round((pageH - topPdf) * 100) / 100,
        width:  Math.round(Math.max(1, right - left)   * 100) / 100,
        height: Math.round(Math.max(1, topPdf - bottom) * 100) / 100
      };
    }

    for (var i = 0; i < tokens.length; i++) {
      var tok = tokens[i];
      if (!tok) continue;
      // tokenizeContent tokens from images.js have {type, value} or {op, args} shape
      var op = tok.op || (tok.type === 'operator' ? tok.value : null);
      var args = tok.args;

      if (op === 'q') {
        ctmStack.push(ctm.slice());
      } else if (op === 'Q') {
        ctm = ctmStack.length ? ctmStack.pop() : [1, 0, 0, 1, 0, 0];
      } else if (op === 'cm') {
        var m = Array.isArray(args) ? args.slice(0, 6).map(Number) : null;
        if (m && m.length === 6) ctm = multiply(ctm, m);
      } else if (op === 'Do') {
        var name = Array.isArray(args) ? args[0] : null;
        if (!name) continue;
        var decoded;
        try { decoded = await helper.decodeXObject(name); } catch (e) { continue; }
        if (!decoded || !decoded.el) continue;
        var pl = placementFromCTM(ctm);
        if (pl.width < 2 || pl.height < 2) continue;
        var key = decoded.key + ':' + pl.left + ':' + pl.top;
        if (seen.has(key)) continue;
        seen.add(key);
        // Get PNG data URL from the decoded element (canvas or img)
        var dataUrl = '';
        var el = decoded.el;
        if (typeof el.toDataURL === 'function') {
          try { dataUrl = el.toDataURL('image/png'); } catch (e) {}
        } else if (el.tagName === 'IMG') {
          var tmpC = document.createElement('canvas');
          tmpC.width  = el.naturalWidth  || el.width  || 1;
          tmpC.height = el.naturalHeight || el.height || 1;
          var tmpCtx = tmpC.getContext('2d');
          if (tmpCtx) { try { tmpCtx.drawImage(el, 0, 0); dataUrl = tmpC.toDataURL('image/png'); } catch (e) {} }
        }
        if (!dataUrl) continue;
        images.push({ left: pl.left, top: pl.top, width: pl.width, height: pl.height, dataUrl: dataUrl });
      }
    }
    return images;
  }

  // Build a VML absolutely-positioned image shape (Word 97-2019 compatible).
  function imageShapeXml(img, rId, pageIndex, imgIndex) {
    var x = (img.left || 0).toFixed(2);
    var y = (img.top  || 0).toFixed(2);
    var w = Math.max(1, img.width  || 1).toFixed(2);
    var h = Math.max(1, img.height || 1).toFixed(2);
    var id = 'kp_img_' + (pageIndex + 1) + '_' + (imgIndex + 1);
    return (
      '<w:r><w:pict>' +
      '<v:shape id="' + id + '" type="#_x0000_t75" stroked="false" filled="true"' +
      ' style="position:absolute;margin-left:' + x + 'pt;margin-top:' + y + 'pt;' +
      'width:' + w + 'pt;height:' + h + 'pt;' +
      'z-index:' + (500 + pageIndex * 10000 + imgIndex) + ';' +
      'mso-position-horizontal:absolute;mso-position-horizontal-relative:page;' +
      'mso-position-vertical:absolute;mso-position-vertical-relative:page;' +
      'mso-wrap-style:none">' +
      '<v:imagedata r:id="' + xmlEsc(rId) + '" o:title="' + id + '"/>' +
      '</v:shape>' +
      '</w:pict></w:r>'
    );
  }

  // ---------- page model ----------

  function findPageDiv(n) {
    var divs = document.querySelectorAll('.pdf-page');
    for (var i = 0; i < divs.length; i++) {
      var d = divs[i];
      if (parseInt(d.dataset.pageIndex || '-1', 10) === n - 1 &&
          d.__pdfTextSelectionModel && d.querySelector('canvas')) {
        return d;
      }
    }
    return null;
  }

  async function ensurePageDiv(n) {
    var ready = findPageDiv(n);
    if (ready) return ready;
    if (typeof window.__pdfGoToPageNumber === 'function') window.__pdfGoToPageNumber(n);
    var deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      var d = findPageDiv(n);
      if (d) return d;
      await new Promise(function (r) { setTimeout(r, 150); });
    }
    return null;
  }

  // ---------- main export ----------

  async function pdfToDocx() {
    if (!window.JSZip) {
      await new Promise(function (res, rej) {
        var s = document.createElement('script');
        s.src = './dist/editor/vendor/jszip.min.js';
        s.onload = res; s.onerror = rej;
        document.head.appendChild(s);
      });
    }
    var pageCount = typeof window.__pdfGetPageCount === 'function' ? Number(window.__pdfGetPageCount()) : 0;
    if (!pageCount) throw new Error('No document open');

    var body = [];
    var pgW = 12240, pgH = 15840;

    // Media files: {filename -> Uint8Array}, relationships: [{rId, target}]
    var mediaFiles = {};
    var mediaRels = [];
    var rIdCounter = 2; // rId1 reserved for styles

    // VML shapetype definition (needed once for v:shape type="#_x0000_t75").
    var shapeTypeDef = '<w:p><w:r><w:pict>' +
      '<v:shapetype id="_x0000_t75" coordsize="21600,21600" o:spt="75" o:preferrelative="t" path="m@4@5l@4@11@9@11@9@5xe" filled="f" stroked="f">' +
      '<v:stroke joinstyle="miter"/>' +
      '<v:formulas><v:f eqn="if lineDrawn pixelLineWidth 0"/><v:f eqn="sum @0 1 0"/><v:f eqn="sum 0 0 @1"/><v:f eqn="prod @2 1 2"/><v:f eqn="prod @3 21600 pixelWidth"/><v:f eqn="prod @3 21600 pixelHeight"/><v:f eqn="sum @0 0 1"/><v:f eqn="prod @6 1 2"/><v:f eqn="prod @7 21600 pixelWidth"/><v:f eqn="prod @7 21600 pixelHeight"/></v:formulas>' +
      '<v:path o:extrusionok="f" gradientshapeok="t" o:connecttype="rect"/>' +
      '<o:lock v:ext="edit" aspectratio="t"/>' +
      '</v:shapetype>' +
      '</w:pict></w:r></w:p>';
    body.push(shapeTypeDef);

    for (var n = 1; n <= pageCount; n++) {
      var div = await ensurePageDiv(n);
      if (!div) continue;

      var model = div.__pdfTextSelectionModel;
      var pageData = div.__pdfPageData || null;

      if (n === 1) {
        pgW = Math.round((Number(model.pageWidth)  || 612) * 20);
        pgH = Math.round((Number(model.pageHeight) || 792) * 20);
      }

      // Extract real image XObjects from the page content stream.
      var pageImages = [];
      if (pageData) {
        try { pageImages = await extractPageImages(pageData); } catch (e) {}
      }

      var paras = pageParagraphs(model);
      if (n > 1 && paras.length) paras[0].pageBreakBefore = true;

      // Emit images as a single paragraph of VML shapes (before text, so text
      // flows on top in Word's z-order).
      if (pageImages.length) {
        var imgShapes = pageImages.map(function (img, idx) {
          var rId = 'rId' + (rIdCounter++);
          var fname = 'image-' + n + '-' + (idx + 1) + '.png';
          mediaFiles['word/media/' + fname] = dataUrlToBytes(img.dataUrl);
          mediaRels.push({ rId: rId, target: 'media/' + fname });
          return imageShapeXml(img, rId, n - 1, idx);
        }).join('');
        body.push('<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>' + imgShapes + '</w:p>');
      }

      paras.forEach(function (p) { body.push(paraXml(p)); });
    }

    var hasMedia = mediaRels.length > 0;

    // Relationship entries string for document.xml.rels
    var relEntries = '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>';
    if (hasMedia) {
      relEntries += mediaRels.map(function (r) {
        return '<Relationship Id="' + r.rId + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="' + r.target + '"/>';
      }).join('');
    }

    var documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document' +
      ' xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas"' +
      ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"' +
      ' xmlns:o="urn:schemas-microsoft-com:office:office"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
      ' xmlns:v="urn:schemas-microsoft-com:vml"' +
      ' xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
      ' xmlns:w10="urn:schemas-microsoft-com:office:word"' +
      ' mc:Ignorable="w14 w15">' +
      '<w:body>' + body.join('') +
      '<w:sectPr><w:pgSz w:w="' + pgW + '" w:h="' + pgH + '"/>' +
      '<w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0"/>' +
      '</w:sectPr>' +
      '</w:body></w:document>';

    var stylesXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:name w:val="Normal"/><w:qFormat/>' +
      '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="22"/></w:rPr>' +
      '</w:style></w:styles>';

    var zip = new window.JSZip();
    zip.file('[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml"  ContentType="application/xml"/>' +
      (hasMedia ? '<Default Extension="png" ContentType="image/png"/>' : '') +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml"   ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '</Types>');
    zip.file('_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>');
    zip.file('word/document.xml', documentXml);
    zip.file('word/styles.xml', stylesXml);
    zip.file('word/_rels/document.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      relEntries +
      '</Relationships>');
    if (hasMedia) {
      for (var fname in mediaFiles) {
        zip.file(fname, mediaFiles[fname]);
      }
    }
    return await zip.generateAsync({ type: 'uint8array' });
  }

  window.__pdfToDocx = pdfToDocx;

  function bindDocxExport() {
    document.querySelectorAll('[data-menu-action="export-docx"]').forEach(function (el) {
      if (el.dataset.kpDocxBound === '1') return;
      el.dataset.kpDocxBound = '1';
      el.addEventListener('click', async function (ev) {
        ev.preventDefault();
        try {
          var bytes = await pdfToDocx();
          var name = (window.__currentPdfFileName__ || 'document.pdf').replace(/\.pdf$/i, '') + '.docx';
          var blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = name;
          a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
        } catch (e) {
          alert('DOCX export failed: ' + (e && e.message ? e.message : e));
        }
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindDocxExport);
  else bindDocxExport();
})();
