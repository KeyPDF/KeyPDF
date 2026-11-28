/**
 * ocr-engine.js — offline OCR for scanned / image-only PDF pages via tesseract.js.
 *
 * Tesseract.js + core WASM + eng traineddata are vendored under
 * dist/editor/vendor/tesseract/ so OCR works with no network. The library is
 * loaded lazily (only the first time a page actually needs OCR) to keep normal
 * startup cheap.
 *
 * Public surface (window.__pdfOcr):
 *   - looksLikeOcrPage(contentString) -> bool
 *       Heuristic: page draws an image and has either no text or only invisible
 *       (text render mode 3) text — i.e. a scan with or without a hidden OCR layer.
 *   - recognizeCanvas(canvas) -> Promise<Array<line>> where line =
 *       { text, x0,y0,x1,y1, baselineY, fontHeight,
 *         chars:[{text,x0,y0,x1,y1}] }
 *       One entry per recognized text LINE (tesseract's own line node), in the
 *       canvas' pixel space (origin top-left). Tracking whole lines removes the
 *       per-line size/baseline jitter; per-character (symbol) boxes are carried
 *       along so each glyph can be positioned exactly on the image downstream.
 *       Lines are stitched into paragraphs by the editor's textbox grouping.
 *   - terminate() -> Promise<void>
 */
(function () {
  if (typeof window === 'undefined' || window.__pdfOcr) return;

  // Resolve the vendor directory relative to THIS script so it works regardless
  // of where the host page lives.
  var VENDOR_BASE = (function () {
    try {
      var cur = document.currentScript && document.currentScript.src;
      // Only derive from currentScript when this file is loaded standalone —
      // inside a bundle the regex wouldn't match and returning the bundle URL
      // unchanged pointed tesseract at a nonsense path.
      if (cur && /edit\/ocr-engine\.js/.test(cur)) return cur.replace(/edit\/ocr-engine\.js.*$/, 'vendor/tesseract/');
    } catch (_) {}
    return 'dist/editor/vendor/tesseract/';
  })();

  var libPromise = null;
  function loadLibrary() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (libPromise) return libPromise;
    libPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = VENDOR_BASE + 'tesseract.min.js';
      s.async = true;
      s.onload = function () {
        if (window.Tesseract) resolve(window.Tesseract);
        else reject(new Error('tesseract.min.js loaded but window.Tesseract is missing'));
      };
      s.onerror = function () { reject(new Error('Failed to load vendored tesseract.min.js')); };
      document.head.appendChild(s);
    });
    return libPromise;
  }

  var workerPromise = null;
  function getWorker() {
    if (workerPromise) return workerPromise;
    workerPromise = loadLibrary().then(function (Tesseract) {
      // Point every asset at the vendored copies for fully-offline operation.
      return Tesseract.createWorker('eng', 1 /* OEM_LSTM_ONLY */, {
        workerPath: VENDOR_BASE + 'worker.min.js',
        corePath: VENDOR_BASE + 'core/',
        langPath: VENDOR_BASE + 'lang/',
        gzip: true,
        legacyCore: false,
        legacyLang: false,
        cacheMethod: 'none'
      });
    }).catch(function (err) {
      workerPromise = null;
      throw err;
    });
    return workerPromise;
  }

  function looksLikeOcrPage(contentString) {
    var s = String(contentString || '');
    if (!s) return false;
    var hasImage = /\bDo\b/.test(s) || /\bBI\b[\s\S]*?\bEI\b/.test(s);
    if (!hasImage) return false;
    var hasTextOps = /\b(?:Tj|TJ|'|")\b/.test(s);
    if (!hasTextOps) return true; // image with no text at all -> scan
    // Text present: treat as OCR page only if it is rendered invisibly
    // (Tr mode 3 = invisible, the standard hidden OCR layer).
    return /(^|[^0-9.])3\s+Tr\b/.test(s);
  }

  // True when EVERY text show op on the page draws invisibly (Tr 3) — the
  // shape of a hidden OCR layer over a scan (our "OCR Text" output, or a
  // third-party searchable scan). Walks the operator stream tracking Tr
  // through q/Q so a visible stamp anywhere on the page returns false.
  // Errs toward false: a visible show op under Tr != 3 always disqualifies.
  function pageTextAllInvisible(contentString) {
    var s = String(contentString || '');
    if (!s) return false;
    // Strip literal strings (two passes cover one nesting level, the common
    // case) and hex strings so quote/q/Q characters INSIDE text operands
    // can't be misread as operators.
    s = s.replace(/\((?:\\[\s\S]|[^\\()])*\)/g, '()');
    s = s.replace(/\((?:\\[\s\S]|[^\\()])*\)/g, '()');
    s = s.replace(/<[0-9A-Fa-f\s]*>/g, '<>');
    var tokRe = /-?\d*\.?\d+|\b(?:q|Q|Tr|Tj|TJ)\b|'|"/g;
    var m, tr = 0, stack = [], lastNum = null, shows = 0;
    while ((m = tokRe.exec(s))) {
      var t = m[0];
      if (t === 'q') { stack.push(tr); lastNum = null; }
      else if (t === 'Q') { tr = stack.length ? stack.pop() : tr; lastNum = null; }
      else if (t === 'Tr') { if (lastNum != null) tr = lastNum; lastNum = null; }
      else if (t === 'Tj' || t === 'TJ' || t === "'" || t === '"') {
        if (tr !== 3) return false;
        shows++; lastNum = null;
      }
      else lastNum = Number(t);
    }
    return shows > 0;
  }

  // Build a line from a tesseract LINE node directly — we track whole lines, not
  // individual words. Tesseract already gives the recognized line text (with its
  // own word spacing), the line bbox, an authoritative baseline, and row metrics
  // (row_height / ascenders / descenders). Using these instead of re-deriving
  // geometry from word boxes removes per-word size/baseline jitter at the source.
  function buildLine(tessLine) {
    if (!tessLine || !tessLine.bbox) return null;
    var conf = Number(tessLine.confidence);
    if (Number.isFinite(conf) && conf < 30) return null; // drop low-confidence noise
    var text = String(tessLine.text == null ? '' : tessLine.text).replace(/\s+/g, ' ').trim();
    if (!text) return null;
    var b = tessLine.bbox;
    var row = tessLine.rowAttributes || {};
    var descenders = Number(row.descenders) || 0;
    var fontHeight = Number(row.row_height) || (b.y1 - b.y0);
    var baselineY;
    if (tessLine.baseline && tessLine.baseline.has_baseline && typeof tessLine.baseline.y0 === 'number') {
      baselineY = tessLine.baseline.y0;
    } else {
      baselineY = b.y1 - descenders;
    }
    // Per-character boxes (tesseract symbols, under each word) so each glyph can
    // be mapped to its exact x on the image. Spaces between words are not
    // symbols; the x-gap reproduces them downstream.
    var chars = [];
    (tessLine.words || []).forEach(function (w) {
      var firstInWord = true;
      (w && w.symbols || []).forEach(function (s) {
        if (!s || !s.bbox) return;
        var st = String(s.text == null ? '' : s.text);
        if (!st || !st.trim()) return;
        // wordStart marks the first symbol of each word so downstream consumers
        // (the scan-font builder's advance estimation) can tell inter-letter
        // gaps from word gaps without guessing geometrically.
        chars.push({ text: st, x0: s.bbox.x0, y0: s.bbox.y0, x1: s.bbox.x1, y1: s.bbox.y1, wordStart: firstInWord });
        firstInWord = false;
      });
    });
    chars.sort(function (a, b2) { return a.x0 - b2.x0; });
    return {
      text: text,
      x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1,
      baselineY: baselineY,
      fontHeight: fontHeight,
      chars: chars
    };
  }

  function collectLines(data) {
    var lines = [];
    if (Array.isArray(data && data.blocks)) {
      data.blocks.forEach(function (blk) {
        (blk.paragraphs || []).forEach(function (par) {
          (par.lines || []).forEach(function (line) {
            var built = buildLine(line);
            if (built) lines.push(built);
          });
        });
      });
    }
    // Fallback for older shapes that expose a flat lines array.
    if (!lines.length && Array.isArray(data && data.lines)) {
      data.lines.forEach(function (line) {
        var built = buildLine(line);
        if (built) lines.push(built);
      });
    }
    return lines;
  }

  // opts.psm: optional tesseract page-segmentation mode for THIS call only
  // (e.g. "7" = treat the image as a single text line — used by the large-
  // text recovery pass, whose giant glyphs AUTO/block segmentation drops as
  // non-text). The worker's default (SINGLE_BLOCK, "6") is restored after.
  // PP-OCRv6 (ocr-engine-paddle.js) is the MAIN engine whenever its module is
  // loaded; tesseract remains the error fallback and the explicit opt-out
  // (window.__KP_OCR_ENGINE = 'tesseract').
  function paddleActive() {
    return window.__KP_OCR_ENGINE !== 'tesseract' && window.__pdfOcrPaddle &&
      typeof window.__pdfOcrPaddle.recognizeCanvas === 'function';
  }
  // text-edit (GlyphForge) reader — PP-OCRv5 via raw CTC — is the DEFAULT:
  // window.__KP_OCR_ENGINE = 'paddle' / 'tesseract' opts out. Failures fall
  // back to PP-OCRv6, then tesseract.
  var teEngineUsed = false;
  function teActive() {
    return window.__KP_OCR_ENGINE !== 'paddle' && window.__KP_OCR_ENGINE !== 'tesseract';
  }
  var teLoad = null;
  function loadTE() {
    if (window.__kpTE) return Promise.resolve(window.__kpTE);
    if (!teLoad) {
      var url;
      try { url = new URL('dist/editor/edit/te/ocr-te.js', document.baseURI).href; }
      catch (_) { url = 'dist/editor/edit/te/ocr-te.js'; }
      teLoad = import(url).then(function () { return window.__kpTE; });
      teLoad.catch(function () { teLoad = null; });
    }
    return teLoad;
  }
  if (typeof window !== 'undefined') {
    window.__pdfOcrActiveEngine = function () {
      if (teActive() && teEngineUsed) return 'text-edit (PP-OCRv5)';
      return paddleActive() ? 'paddle' : 'tesseract';
    };
  }

  function recognizeCanvas(canvas, opts) {
    if (teActive()) {
      return loadTE().then(function (te) {
        if (!te || typeof te.recognizeCanvas !== 'function') throw new Error('text-edit engine missing');
        return te.recognizeCanvas(canvas).then(function (lines) { teEngineUsed = true; return lines; });
      }).catch(function (err) {
        console.warn('[OCR] text-edit engine failed; falling back:', err && err.message ? err.message : err);
        return recognizeCanvasFallback(canvas, opts);
      });
    }
    return recognizeCanvasFallback(canvas, opts);
  }

  function recognizeCanvasFallback(canvas, opts) {
    // Paddle ignores psm (its detector handles display-size text natively).
    if (paddleActive()) {
      return window.__pdfOcrPaddle.recognizeCanvas(canvas, opts).catch(function (err) {
        console.warn('[OCR] Paddle engine failed; falling back to tesseract:',
          err && err.message ? err.message : err);
        return recognizeCanvasTesseract(canvas, opts);
      });
    }
    return recognizeCanvasTesseract(canvas, opts);
  }

  function recognizeCanvasTesseract(canvas, opts) {
    var psm = opts && opts.psm != null ? String(opts.psm) : null;
    return getWorker().then(function (worker) {
      var run = function () { return worker.recognize(canvas, {}, { blocks: true, text: false }); };
      if (!psm) return run();
      return worker.setParameters({ tessedit_pageseg_mode: psm })
        .then(run)
        .then(function (res) {
          return worker.setParameters({ tessedit_pageseg_mode: "6" }).then(function () { return res; });
        }, function (err) {
          return worker.setParameters({ tessedit_pageseg_mode: "6" }).then(function () { throw err; });
        });
    }).then(function (res) {
      return collectLines(res && res.data);
    });
  }

  function terminate() {
    if (!workerPromise) return Promise.resolve();
    var p = workerPromise;
    workerPromise = null;
    return p.then(function (w) { return w.terminate(); }).catch(function () {});
  }

  window.__pdfOcr = {
    looksLikeOcrPage: looksLikeOcrPage,
    pageTextAllInvisible: pageTextAllInvisible,
    recognizeCanvas: recognizeCanvas,
    terminate: terminate
  };
})();
