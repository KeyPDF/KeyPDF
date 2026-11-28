/**
 * ocr-engine-paddle.js — PP-OCRv6 recognition engine (ONNX Runtime Web).
 *
 * Runs the vendored PP-OCRv6 small detection (DB) + recognition (CTC) models
 * fully offline via the vendored onnxruntime-web wasm, and synthesizes the
 * EXACT line shape the tesseract engine produces:
 *   { text, x0,y0,x1,y1, baselineY, fontHeight,
 *     chars:[{text,x0,y0,x1,y1,wordStart}] }
 * so every downstream consumer (font matching, texture bake, per-word
 * pinning, surgical erase, OCR Text) works unchanged.
 *
 * Geometry synthesis:
 *  - line boxes come from the DB detector (axis-aligned; document scans);
 *  - CHARACTER x-positions come from the recognizer's own CTC frame
 *    alignment — each decoded character's argmax frame run maps linearly to
 *    x inside the line crop (far more reliable than tesseract's symbol
 *    boxes ever were);
 *  - character y-extents are measured from the line's ink (mid-threshold
 *    between the crop's luminance extremes);
 *  - word starts come from decoded spaces when the model emits them, else
 *    from 2-means clustering of the inter-character gaps (no tuned
 *    thresholds — the gap population separates itself).
 *
 * Selection: window.__KP_OCR_ENGINE === 'paddle' routes __pdfOcr through
 * this engine (see ocr-engine.js); anything else keeps tesseract.
 *
 * Public surface (window.__pdfOcrPaddle):
 *   recognizeCanvas(canvas, opts) -> Promise<lines>   (opts ignored)
 *   terminate() -> Promise<void>
 */
(function () {
  if (typeof window === 'undefined' || window.__pdfOcrPaddle) return;

  var VENDOR_BASE = (function () {
    try {
      var cur = document.currentScript && document.currentScript.src;
      if (cur && /edit\/ocr-engine-paddle\.js/.test(cur)) {
        return cur.replace(/edit\/ocr-engine-paddle\.js.*$/, 'vendor/');
      }
    } catch (_) {}
    // Must be ABSOLUTE: inside the packed/eval'd hosted bundle there is no
    // script base URL, and dynamic import() of a bare 'dist/...' specifier
    // throws "Failed to resolve module specifier".
    try { return new URL('dist/editor/vendor/', document.baseURI).href; } catch (_) {}
    return 'dist/editor/vendor/';
  })();

  // Model constants from the shipped inference.yml files (properties of the
  // trained models, not per-document tunables).
  var DET_THRESH = 0.2;        // DB probability binarization
  var DET_BOX_THRESH = 0.45;   // mean-prob filter per detected region
  var DET_UNCLIP = 1.4;        // DB unclip ratio
  var DET_LIMIT = 960;         // longest-side input limit (PP standard)
  var REC_H = 48;              // recognizer input height
  var REC_MAX_W = 3200;        // recognizer max input width

  // Runtime tiers, best first — measured on this codebase:
  //   1. WebGPU (jsep build): 10-50x for conv nets — but ONLY when the GPU
  //      actually initializes; the jsep build's CPU path is ~4.5x SLOWER than
  //      the plain build, so it is never used for CPU work.
  //   2. Plain wasm build, multithreaded (needs crossOriginIsolated — the dev
  //      server sends COOP/COEP on editor pages for exactly this).
  //   3. Plain wasm build, single thread (universal).
  // Both the GPU init and the threaded boot can HANG rather than fail on some
  // stacks, and ort's wasm backend boots once per module instance — so each
  // rung gets a watchdog and the next rung boots a FRESH module instance
  // (cache-busted import) to escape a poisoned boot.
  // window.__KP_OCR_GPU = false skips the GPU rung.
  // CPU threads are automatic when the document is cross-origin isolated;
  // window.__KP_OCR_THREADS = false is the explicit opt-out. The watchdog and
  // fresh-module fallback below contain a failed threaded boot, so capable
  // browsers should not be artificially restricted to one core.
  var threadCount = (function () {
    if (typeof window === 'undefined' || window.__KP_OCR_THREADS === false) return 1;
    var isolated = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated === true;
    return isolated ? Math.max(1, Math.min(8, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4) - 1)) : 1;
  })();

  var importSeq = 0;
  function importOrt(kind, threads) {
    var mod = kind === 'gpu' ? 'ort.webgpu.min.mjs' : 'ort.wasm.min.mjs';
    var url = VENDOR_BASE + 'ort/' + mod + (importSeq ? ('?boot=' + importSeq) : '');
    importSeq++;
    return import(url).then(function (ort) {
      ort.env.wasm.wasmPaths = kind === 'gpu'
        // ORT 1.27's WebGPU build expects `webgpuInit`. The legacy .jsep pair
        // exposes only `jsepInit`, making every GPU boot fail even when an
        // adapter exists. Asyncify is the broadly-supported 1.27 companion.
        ? { mjs: VENDOR_BASE + 'ort/ort-wasm-simd-threaded.asyncify.mjs',
            wasm: VENDOR_BASE + 'ort/ort-wasm-simd-threaded.asyncify.wasm' }
        : VENDOR_BASE + 'ort/';
      ort.env.wasm.numThreads = threads;
      if (kind === 'gpu') ort.env.webgpu.powerPreference = 'high-performance';
      return ort;
    });
  }

  function withTimeout(p, ms, what) {
    return Promise.race([p, new Promise(function (_, rej) {
      setTimeout(function () { rej(new Error(what + ' timeout after ' + ms + 'ms')); }, ms);
    })]);
  }

  function bootTier(kind, threads, providers, timeoutMs, label) {
    return importOrt(kind, threads).then(function (ort) {
      var opts = { executionProviders: providers };
      // WebGPU EP serializes session construction. Promise.all makes the second
      // model fail with "another WebGPU EP inference session is being created"
      // even though the adapter and first model initialized correctly.
      var create = ort.InferenceSession.create(VENDOR_BASE + 'ppocr/det.onnx', opts)
        .then(function (det) {
          return ort.InferenceSession.create(VENDOR_BASE + 'ppocr/rec.onnx', opts)
            .then(function (rec) { return [det, rec]; });
        });
      return (timeoutMs ? withTimeout(create, timeoutMs, label) : create)
        .then(function (s) {
          console.info('[PaddleOCR] using ' + label);
          return { ort: ort, det: s[0], rec: s[1], tier: label };
        });
    });
  }

  var sessionsPromise = null;
  var runtimeInfo = {
    tier: 'not-started',
    webgpuAvailable: typeof navigator !== 'undefined' && !!navigator.gpu,
    crossOriginIsolated: typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated === true,
    cpuThreads: threadCount,
    fallbackReason: ''
  };
  function loadSessions() {
    if (sessionsPromise) return sessionsPromise;
    var wantGpu = window.__KP_OCR_GPU !== false &&
      typeof navigator !== 'undefined' && !!navigator.gpu;
    var gpuRung = wantGpu
      ? bootTier('gpu', threadCount, ['webgpu'], 10000, 'WebGPU')
      : Promise.reject(new Error('GPU unavailable/disabled'));
    sessionsPromise = gpuRung.catch(function (err) {
      if (wantGpu) {
        runtimeInfo.fallbackReason = err && err.message ? err.message : String(err);
        console.warn('[PaddleOCR] WebGPU rung failed:', runtimeInfo.fallbackReason);
      } else {
        runtimeInfo.fallbackReason = runtimeInfo.webgpuAvailable
          ? 'WebGPU disabled by window.__KP_OCR_GPU=false'
          : 'navigator.gpu is unavailable in this browser/context';
      }
      var threadedRung = threadCount > 1
        ? bootTier('cpu', threadCount, ['wasm'], 25000, 'CPU wasm, ' + threadCount + ' threads')
        : Promise.reject(new Error('threads unavailable'));
      return threadedRung.catch(function (err2) {
        if (threadCount > 1) console.warn('[PaddleOCR] threaded rung failed:', err2 && err2.message ? err2.message : err2);
        return bootTier('cpu', 1, ['wasm'], 0, 'CPU wasm, single thread');
      });
    }).then(function (booted) {
      runtimeInfo.tier = booted.tier || 'ready';
      return fetch(VENDOR_BASE + 'ppocr/rec_dict.txt').then(function (r) { return r.text(); })
        .then(function (dictText) {
          var dict = dictText.split('\n');
          while (dict.length && dict[dict.length - 1] === '') dict.pop();
          console.info('[PaddleOCR] PP-OCRv6 sessions ready (dict ' + dict.length + ' chars)');
          return { ort: booted.ort, det: booted.det, rec: booted.rec, dict: dict };
        });
    }).catch(function (err) {
      sessionsPromise = null;
      throw err;
    });
    return sessionsPromise;
  }

  // ── detection ─────────────────────────────────────────────────────────────

  function detPreprocess(canvas) {
    var W = canvas.width, H = canvas.height;
    var scale = Math.min(1, DET_LIMIT / Math.max(W, H));
    var w = Math.max(32, Math.round(W * scale / 32) * 32);
    var h = Math.max(32, Math.round(H * scale / 32) * 32);
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    var data = ctx.getImageData(0, 0, w, h).data;
    var n = w * h;
    var input = new Float32Array(3 * n);
    var mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      // img_mode BGR: channel 0 = blue
      input[i] = (data[o + 2] / 255 - mean[0]) / std[0];
      input[n + i] = (data[o + 1] / 255 - mean[1]) / std[1];
      input[2 * n + i] = (data[o] / 255 - mean[2]) / std[2];
    }
    return { input: input, w: w, h: h, sx: W / w, sy: H / h };
  }

  // Connected components over the binarized probability map -> boxes with
  // their mean probability, unclipped by the DB expansion and mapped back to
  // canvas coordinates.
  function detPostprocess(prob, pw, ph, sx, sy) {
    var bin = new Uint8Array(pw * ph);
    for (var i = 0; i < bin.length; i++) bin[i] = prob[i] > DET_THRESH ? 1 : 0;
    var labels = new Int32Array(pw * ph);
    var boxes = [];
    var stack = [];
    var next = 0;
    for (var p = 0; p < bin.length; p++) {
      if (!bin[p] || labels[p]) continue;
      next++;
      var x0 = pw, y0 = ph, x1 = -1, y1 = -1, area = 0, probSum = 0;
      stack.length = 0; stack.push(p); labels[p] = next;
      while (stack.length) {
        var q = stack.pop();
        var qx = q % pw, qy = (q / pw) | 0;
        area++; probSum += prob[q];
        if (qx < x0) x0 = qx; if (qx > x1) x1 = qx;
        if (qy < y0) y0 = qy; if (qy > y1) y1 = qy;
        if (qx > 0 && bin[q - 1] && !labels[q - 1]) { labels[q - 1] = next; stack.push(q - 1); }
        if (qx < pw - 1 && bin[q + 1] && !labels[q + 1]) { labels[q + 1] = next; stack.push(q + 1); }
        if (qy > 0 && bin[q - pw] && !labels[q - pw]) { labels[q - pw] = next; stack.push(q - pw); }
        if (qy < ph - 1 && bin[q + pw] && !labels[q + pw]) { labels[q + pw] = next; stack.push(q + pw); }
      }
      if (area < 12 || probSum / area < DET_BOX_THRESH) continue;
      // DB unclip: expand by area * ratio / perimeter (in prob-map px).
      var bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      var d = (bw * bh * DET_UNCLIP) / (2 * (bw + bh));
      boxes.push({
        x0: Math.max(0, (x0 - d)) * sx,
        y0: Math.max(0, (y0 - d)) * sy,
        x1: Math.min(pw - 1, (x1 + d)) * sx,
        y1: Math.min(ph - 1, (y1 + d)) * sy
      });
    }
    // reading order: rows top-to-bottom, left-to-right within a row band
    boxes.sort(function (a, b) {
      var ah = a.y1 - a.y0, bh2 = b.y1 - b.y0;
      if (Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > Math.min(ah, bh2) * 0.5) return a.x0 - b.x0;
      return (a.y0 + a.y1) - (b.y0 + b.y1);
    });
    return boxes;
  }

  // ── recognition ───────────────────────────────────────────────────────────

  function cropLineTensor(canvas, box) {
    var pad = Math.max(1, Math.round((box.y1 - box.y0) * 0.05));
    var cx0 = Math.max(0, Math.floor(box.x0) - pad);
    var cy0 = Math.max(0, Math.floor(box.y0) - pad);
    var cw = Math.min(canvas.width, Math.ceil(box.x1) + pad) - cx0;
    var chh = Math.min(canvas.height, Math.ceil(box.y1) + pad) - cy0;
    if (cw < 3 || chh < 3) return null;
    var w = Math.max(16, Math.min(REC_MAX_W, Math.round(cw * REC_H / chh)));
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = REC_H;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, cx0, cy0, cw, chh, 0, 0, w, REC_H);
    var data = ctx.getImageData(0, 0, w, REC_H).data;
    var n = w * REC_H;
    var input = new Float32Array(3 * n);
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      input[i] = (data[o + 2] / 255 - 0.5) / 0.5;       // B
      input[n + i] = (data[o + 1] / 255 - 0.5) / 0.5;   // G
      input[2 * n + i] = (data[o] / 255 - 0.5) / 0.5;   // R
    }
    return { input: input, w: w, cropX0: cx0, cropY0: cy0, cropW: cw, cropH: chh };
  }

  // Greedy CTC decode with frame runs. Returns chars with [startFrame,
  // endFrame] per decoded character plus the mean top-1 probability.
  function ctcDecode(logits, T, C, dict) {
    // Space class: character list is [blank] + dict (+ optional ' ').
    var hasSpace = C === dict.length + 2;
    var chars = [];
    var prev = -1;
    var probSum = 0, probN = 0;
    for (var t = 0; t < T; t++) {
      var off = t * C;
      var best = 0, bestV = -Infinity;
      for (var c = 0; c < C; c++) {
        var v = logits[off + c];
        if (v > bestV) { bestV = v; best = c; }
      }
      if (best !== 0) { probSum += bestV; probN++; }
      if (best === prev) {
        if (best !== 0 && chars.length) chars[chars.length - 1].tEnd = t;
        continue;
      }
      prev = best;
      if (best === 0) continue;
      var ch;
      if (hasSpace && best === C - 1) ch = ' ';
      else ch = dict[best - 1] != null ? String(dict[best - 1]) : '';
      chars.push({ ch: ch, tStart: t, tEnd: t });
    }
    return { chars: chars, score: probN ? probSum / probN : 0 };
  }

  // ── geometry synthesis ────────────────────────────────────────────────────

  // Per-character ink y-extents measured from the ORIGINAL canvas: threshold
  // at the midpoint of the line crop's luminance extremes (self-scaling).
  function measureCharVertical(imgData, W, cx0, cx1, cy0, cy1, midLum, inkBelow) {
    var top = -1, bot = -1;
    for (var y = cy0; y < cy1; y++) {
      var row = y * W * 4;
      var hasInk = false;
      for (var x = cx0; x < cx1; x++) {
        var o = row + x * 4;
        var L = 0.299 * imgData[o] + 0.587 * imgData[o + 1] + 0.114 * imgData[o + 2];
        if (inkBelow ? L < midLum : L > midLum) { hasInk = true; break; }
      }
      if (hasInk) { if (top < 0) top = y; bot = y; }
    }
    return top >= 0 ? { y0: top, y1: bot + 1 } : null;
  }

  // 2-means over inter-character gaps: word gaps separate from letter gaps
  // by their own distribution; no fixed threshold.
  function wordStartsFromGaps(charBoxes) {
    var starts = new Array(charBoxes.length).fill(false);
    starts[0] = true;
    if (charBoxes.length < 3) return starts;
    var gaps = [];
    for (var i = 1; i < charBoxes.length; i++) {
      gaps.push(Math.max(0, charBoxes[i].x0 - charBoxes[i - 1].x1));
    }
    var lo = Math.min.apply(null, gaps), hi = Math.max.apply(null, gaps);
    if (!(hi > lo)) return starts;
    var a = lo, b = hi;
    for (var it = 0; it < 12; it++) {
      var sa = 0, ca = 0, sb = 0, cb = 0;
      for (var g = 0; g < gaps.length; g++) {
        if (Math.abs(gaps[g] - a) <= Math.abs(gaps[g] - b)) { sa += gaps[g]; ca++; }
        else { sb += gaps[g]; cb++; }
      }
      if (!ca || !cb) return starts; // one cluster: no word gaps at all
      var na = sa / ca, nb = sb / cb;
      if (na === a && nb === b) break;
      a = na; b = nb;
    }
    var cut = (a + b) / 2;
    for (i = 1; i < charBoxes.length; i++) {
      if (gaps[i - 1] > cut && gaps[i - 1] >= (b + cut) / 2 * 0.5) starts[i] = true;
    }
    return starts;
  }

  // Reconcile the recognizer's emitted spaces with what is actually on paper.
  // PP-OCR sometimes drops ONE space in an otherwise well-spaced line; the old
  // code then skipped gap analysis entirely because it only ran when the model
  // emitted zero spaces. It also occasionally hallucinates spaces inside a
  // blurred word ("su bm is sion"). A true word boundary has BOTH a relatively
  // large CTC gap and blank source-image columns. An under-sized CTC character
  // box can create a large numeric gap inside a word, but those columns still
  // contain the omitted letter ink, so the paper evidence rejects the split.
  //
  // Gap size is normalized by this line's median CTC character width, so the
  // decision scales with tiny body text, headlines, zoom, and scan resolution.
  function reconcileWordStarts(charBoxes, emittedStarts, srcData, W, H, box, midLum, inkBelow) {
    var geometric = wordStartsFromGaps(charBoxes);
    var out = new Array(charBoxes.length).fill(false);
    if (!charBoxes.length) return out;
    out[0] = true;
    if (!srcData || charBoxes.length < 2) {
      for (var f = 1; f < charBoxes.length; f++) {
        out[f] = !!(emittedStarts[f] || geometric[f]);
      }
      return out;
    }

    var blankFractions = [];
    for (var i = 1; i < charBoxes.length; i++) {
      var gx0 = Math.max(0, Math.floor(charBoxes[i - 1].x1));
      var gx1 = Math.min(W, Math.ceil(charBoxes[i].x0));
      var gy0 = Math.max(0, Math.floor(Math.min(
        charBoxes[i - 1].y0, charBoxes[i].y0, box.y0)));
      var gy1 = Math.min(H, Math.ceil(Math.max(
        charBoxes[i - 1].y1, charBoxes[i].y1, box.y1)));
      var cols = Math.max(0, gx1 - gx0), inkCols = 0;
      for (var x = gx0; x < gx1; x++) {
        var hasInk = false;
        for (var y = gy0; y < gy1; y++) {
          var o = (y * W + x) * 4;
          var lum = 0.299 * srcData[o] + 0.587 * srcData[o + 1] + 0.114 * srcData[o + 2];
          if (inkBelow ? lum < midLum : lum > midLum) { hasInk = true; break; }
        }
        if (hasInk) inkCols++;
      }
      blankFractions.push(cols > 0 ? 1 - inkCols / cols : 0);
    }

    var widths = charBoxes.map(function (ch) {
      return Math.max(0.01, Number(ch.x1) - Number(ch.x0));
    }).sort(function (p, q) { return p - q; });
    var medianWidth = widths[widths.length >> 1] || 1;
    for (i = 1; i < charBoxes.length; i++) {
      var gap = Math.max(0, charBoxes[i].x0 - charBoxes[i - 1].x1);
      var blank = blankFractions[i - 1];
      if (emittedStarts[i]) {
        // Preserve Paddle's explicit language-model boundary. Its synthetic CTC
        // boxes can overlap a real tight space ("or attach"), so pixel geometry
        // must not erase an emitted space. Paper evidence is used to ADD missed
        // boundaries and to reject geometry-only false splits.
        out[i] = true;
      } else if (geometric[i]) {
        // Adding a space the recognizer missed requires stronger evidence than
        // retaining one it emitted; this prevents "Ju ly" and "20 12".
        out[i] = gap >= medianWidth * 2.4 && blank >= 0.42;
      }
    }

    return out;
  }

  // Widest run of fully-blank pixel columns between xA and xB inside the
  // line's y-band — the physical width of a candidate inter-word space. The
  // window comes from CTC-quantized char centres, which can land INSIDE the
  // blank itself; the winning run is therefore extended beyond the window
  // while columns stay blank so the space's full paper width is returned.
  function largestBlankRunWidth(srcData, W, H, box, midLum, inkBelow, xA, xB) {
    var y0 = Math.max(0, Math.floor(box.y0)), y1 = Math.min(H, Math.ceil(box.y1));
    var inkCol = function (x) {
      if (x < 0 || x >= W) return true;
      for (var y = y0; y < y1; y++) {
        var o = (y * W + x) * 4;
        var L = 0.299 * srcData[o] + 0.587 * srcData[o + 1] + 0.114 * srcData[o + 2];
        if (inkBelow ? L < midLum : L > midLum) return true;
      }
      return false;
    };
    var lo = Math.max(0, Math.floor(xA)), hi = Math.min(W - 1, Math.ceil(xB));
    var bestS = -1, bestE = -1, runS = -1;
    for (var x = lo; x <= hi; x++) {
      if (!inkCol(x)) {
        if (runS < 0) runS = x;
        if (x === hi && x + 1 - runS > bestE - bestS) { bestS = runS; bestE = x + 1; }
      } else if (runS >= 0) {
        if (x - runS > bestE - bestS) { bestS = runS; bestE = x; }
        runS = -1;
      }
    }
    if (bestS < 0) return 0;
    var guard = Math.ceil(box.x1 - box.x0);
    while (bestS > 0 && !inkCol(bestS - 1) && bestE - bestS < guard) bestS--;
    while (bestE < W && !inkCol(bestE) && bestE - bestS < guard) bestE++;
    return bestE - bestS;
  }

  // Split a detected text line into physical word boxes from vertical paper
  // whitespace. Inter-letter blanks form the narrow cluster; inter-word blanks
  // form the wide cluster. Returning null means the projection is ambiguous and
  // the recognizer's original line read must be kept.
  function paperWordBoxes(srcData, W, H, box, midLum, inkBelow) {
    if (!srcData) return null;
    var y0 = Math.max(0, Math.floor(box.y0)), y1 = Math.min(H, Math.ceil(box.y1));
    var x0 = Math.max(0, Math.floor(box.x0)), x1 = Math.min(W, Math.ceil(box.x1));
    var runs = [], start = -1, firstInk = -1, lastInk = -1;
    for (var x = x0; x <= x1; x++) {
      var hasInk = false;
      if (x < x1) {
        for (var y = y0; y < y1; y++) {
          var o = (y * W + x) * 4;
          var lum = 0.299 * srcData[o] + 0.587 * srcData[o + 1] + 0.114 * srcData[o + 2];
          if (inkBelow ? lum < midLum : lum > midLum) { hasInk = true; break; }
        }
      }
      if (hasInk) {
        if (firstInk < 0) firstInk = x;
        lastInk = x + 1;
        if (start >= 0) {
          if (x > start) runs.push({ x0: start, x1: x, width: x - start });
          start = -1;
        }
      } else if (firstInk >= 0 && x < x1 && start < 0) {
        start = x;
      }
    }
    if (!(lastInk > firstInk) || runs.length < 2) return null;
    var widths = runs.map(function (r) { return r.width; });
    var a = Math.min.apply(null, widths), b = Math.max.apply(null, widths);
    if (!(b > a)) return null;
    for (var it = 0; it < 12; it++) {
      var sa = 0, ca = 0, sb = 0, cb = 0;
      widths.forEach(function (v) {
        if (Math.abs(v - a) <= Math.abs(v - b)) { sa += v; ca++; }
        else { sb += v; cb++; }
      });
      if (!ca || !cb) return null;
      var na = sa / ca, nb = sb / cb;
      if (na === a && nb === b) break;
      a = na; b = nb;
    }
    var narrow = Math.min(a, b), wide = Math.max(a, b);
    // Require a genuine second scale of whitespace. The line-height term keeps
    // isolated wide counters/glyph gaps from becoming word cuts in large type.
    if (wide < narrow * 1.55) return null;
    var cutWidth = Math.max((narrow + wide) / 2, (y1 - y0) * 0.12);
    var cuts = runs.filter(function (r) { return r.width >= cutWidth; });
    if (!cuts.length) return null;
    var words = [], left = firstInk, pendingGap = null;
    cuts.forEach(function (r) {
      var cut = (r.x0 + r.x1) / 2;
      if (cut - left > 2) {
        // gapBefore = the measured blank width of the cut separating this word
        // from the previous one, so callers can weigh each candidate split
        // against the line's confirmed word-space widths.
        words.push({ x0: left, y0: box.y0, x1: cut, y1: box.y1, gapBefore: pendingGap });
        pendingGap = r.width;
      } else {
        pendingGap = Math.max(pendingGap == null ? 0 : pendingGap, r.width);
      }
      left = cut;
    });
    if (lastInk - left > 2) words.push({ x0: left, y0: box.y0, x1: lastInk, y1: box.y1, gapBefore: pendingGap });
    return words.length > 1 ? words : null;
  }

  // ── main ──────────────────────────────────────────────────────────────────

  async function recognizeCanvas(canvas /*, opts */) {
    var env = await loadSessions();
    var ort = env.ort;
    var t0 = performance.now();

    var pre = detPreprocess(canvas);
    var detOut = await env.det.run({
      x: new ort.Tensor('float32', pre.input, [1, 3, pre.h, pre.w])
    });
    var probTensor = detOut[env.det.outputNames[0]];
    var pd = probTensor.dims;
    var pH = pd[pd.length - 2], pW = pd[pd.length - 1];
    var boxes = detPostprocess(probTensor.data, pW, pH, pre.sx * (pre.w / pW), pre.sy * (pre.h / pH));

    // One full-canvas pixel read for ink measurements.
    var srcCtx = canvas.getContext('2d', { willReadFrequently: true });
    var srcData = null;
    try { srcData = srcCtx.getImageData(0, 0, canvas.width, canvas.height).data; } catch (_) {}

    var lines = [];
    // Ink-measured widths of the blank gaps under spaces the model itself
    // emitted, normalized by line height — the page's ground truth for what a
    // real word space looks like at each type size. Used to reject candidate
    // paper splits narrower than any confirmed space (a narrow glyph like "1"
    // is flanked by wide side bearings that otherwise read as word gaps).
    var pageSpaceGapRatios = [];
    // PASS A — recognize every line and measure its confirmed spaces. The
    // whole page's statistics are collected BEFORE any split decision so the
    // gate is order-independent: gating inline meant a page-top line whose
    // CTC dropped every space was judged against a reference built from the
    // one or two lines above it — a single-sample min() — and its REAL word
    // cuts were rejected wholesale, rendering the entire first line as one
    // merged, letter-spread run.
    var pending = [];
    for (var bi = 0; bi < boxes.length; bi++) {
      var box = boxes[bi];
      var crop = cropLineTensor(canvas, box);
      if (!crop) continue;
      var recOut;
      try {
        recOut = await env.rec.run({
          x: new ort.Tensor('float32', crop.input, [1, 3, REC_H, crop.w])
        });
      } catch (err) {
        console.warn('[PaddleOCR] rec failed for a line:', err && err.message ? err.message : err);
        continue;
      }
      var logitsT = recOut[env.rec.outputNames[0]];
      var dims = logitsT.dims; // [1, T, C]
      var T = dims[dims.length - 2], C = dims[dims.length - 1];
      var dec = ctcDecode(logitsT.data, T, C, env.dict);
      if (!dec.chars.length || dec.score < 0.5) continue;

      // Frame -> canvas x mapping (linear across the crop).
      var frameToX = (function (cx0, cw, frames) {
        return function (t) { return cx0 + (t / frames) * cw; };
      })(crop.cropX0, crop.cropW, T);
      // Line-local luminance extremes for ink measurement.
      var midLum = 128, inkBelow = true, paperLum = 255;
      if (srcData) {
        var mn = 255, mx = 0;
        for (var yy = Math.floor(box.y0); yy < Math.ceil(box.y1); yy += 2) {
          var rr = yy * canvas.width * 4;
          for (var xx = Math.floor(box.x0); xx < Math.ceil(box.x1); xx += 2) {
            var oo = rr + xx * 4;
            var L2 = 0.299 * srcData[oo] + 0.587 * srcData[oo + 1] + 0.114 * srcData[oo + 2];
            if (L2 < mn) mn = L2; if (L2 > mx) mx = L2;
          }
        }
        midLum = (mn + mx) / 2;
        // ink = the minority side; letters cover less area than paper
        var below = 0, total = 0;
        for (yy = Math.floor(box.y0); yy < Math.ceil(box.y1); yy += 3) {
          rr = yy * canvas.width * 4;
          for (xx = Math.floor(box.x0); xx < Math.ceil(box.x1); xx += 3) {
            oo = rr + xx * 4;
            L2 = 0.299 * srcData[oo] + 0.587 * srcData[oo + 1] + 0.114 * srcData[oo + 2];
            total++; if (L2 < midLum) below++;
          }
        }
        inkBelow = below <= total / 2;
        paperLum = inkBelow ? mx : mn;
      }

      var paperWords = paperWordBoxes(
        srcData, canvas.width, canvas.height, box, midLum, inkBelow);
      var modelWords = 0, modelInWord = false;
      dec.chars.forEach(function (dc) {
        if (dc.ch === ' ') modelInWord = false;
        else if (!modelInWord) { modelWords++; modelInWord = true; }
      });
      // Measure the physical blank width under every space the model emitted
      // on THIS line: the flanking chars' centres bound the gap, the widest
      // blank column run inside it is the space's true width on paper.
      var modelGapWidths = [];
      if (srcData) {
        for (var mgi = 1; mgi < dec.chars.length - 1; mgi++) {
          if (dec.chars[mgi].ch !== ' ') continue;
          var mgp = dec.chars[mgi - 1], mgn = dec.chars[mgi + 1];
          if (!mgp || !mgn || mgp.ch === ' ' || mgn.ch === ' ') continue;
          var mgpA = Number.isFinite(mgp.__x0) ? mgp.__x0 : frameToX(mgp.tStart);
          var mgpB = Number.isFinite(mgp.__x1) ? mgp.__x1 : frameToX(mgp.tEnd + 1);
          var mgnA = Number.isFinite(mgn.__x0) ? mgn.__x0 : frameToX(mgn.tStart);
          var mgnB = Number.isFinite(mgn.__x1) ? mgn.__x1 : frameToX(mgn.tEnd + 1);
          var mgw = largestBlankRunWidth(
            srcData, canvas.width, canvas.height, box, midLum, inkBelow,
            (mgpA + mgpB) / 2, (mgnA + mgnB) / 2);
          if (mgw > 0) modelGapWidths.push(mgw);
        }
      }
      var lineHpx = Math.max(1, box.y1 - box.y0);
      modelGapWidths.forEach(function (mg) { pageSpaceGapRatios.push(mg / lineHpx); });
      pending.push({
        box: box, dec: dec, frameToX: frameToX,
        midLum: midLum, inkBelow: inkBelow, paperLum: paperLum,
        paperWords: paperWords, modelWords: modelWords,
        modelGapWidths: modelGapWidths, lineHpx: lineHpx
      });
    }

    // PASS B — split-gating, segmented retries and geometry synthesis, each
    // line judged against the FULL page's confirmed-space statistics.
    for (var pi = 0; pi < pending.length; pi++) {
      var P = pending[pi];
      var box = P.box;
      var dec = P.dec;
      var frameToX = P.frameToX;
      var midLum = P.midLum, inkBelow = P.inkBelow;
      var paperLum = Number.isFinite(P.paperLum) ? P.paperLum : (inkBelow ? 255 : 0);
      var paperWords = P.paperWords;
      var modelWords = P.modelWords;
      // The narrowest CONFIRMED space is the floor a genuine missed space must
      // meet: same-line evidence first, then the page's normalized statistics.
      var refSpaceGap = P.modelGapWidths.length
        ? Math.min.apply(null, P.modelGapWidths)
        : (pageSpaceGapRatios.length ? Math.min.apply(null, pageSpaceGapRatios) * P.lineHpx : null);
      if (paperWords && paperWords.length > modelWords) {
        if (refSpaceGap == null) {
          // No confirmed space anywhere on the page: the projection's
          // bimodality alone is not enough evidence to overrule the
          // recognizer ("test123").
          paperWords = null;
        } else {
          var keptWords = [];
          paperWords.forEach(function (pwBox) {
            if (keptWords.length && !(Number(pwBox.gapBefore) >= refSpaceGap)) {
              keptWords[keptWords.length - 1].x1 = pwBox.x1;
            } else {
              keptWords.push(pwBox);
            }
          });
          paperWords = keptWords.length > 1 ? keptWords : null;
        }
      }
      var paperCountAgrees = !!(paperWords && paperWords.length === modelWords);
      var usedSegmentedWords = false;
      if (window.__KP_OCR_DEBUG_WORDS) {
        var wordDebug = {
          rawText: dec.chars.map(function (dc) { return dc.ch; }).join(""),
          modelWords: modelWords,
          paperWords: paperWords || [],
          box: box
        };
        if (!Array.isArray(window.__KP_OCR_WORD_DEBUGS)) window.__KP_OCR_WORD_DEBUGS = [];
        window.__KP_OCR_WORD_DEBUGS.push(wordDebug);
        window.__KP_OCR_LAST_WORDS = wordDebug;
        console.info('[PaddleOCR words]', wordDebug);
      }
      // Retry only when paper exposes MORE words than the model: that is the
      // merged-word failure we are correcting. If projection sees fewer words,
      // its threshold simply missed a tight but valid space; Paddle's emitted
      // language boundary remains the better evidence.
      if (paperWords && paperWords.length > modelWords) {
        var segmentedChars = [], segmentedScore = 0, segmentedCount = 0;
        for (var pwi = 0; pwi < paperWords.length; pwi++) {
          var wordCrop = cropLineTensor(canvas, paperWords[pwi]);
          if (!wordCrop) continue;
          try {
            var wordOut = await env.rec.run({
              x: new ort.Tensor('float32', wordCrop.input, [1, 3, REC_H, wordCrop.w])
            });
            var wordTensor = wordOut[env.rec.outputNames[0]];
            var wordDims = wordTensor.dims;
            var wordT = wordDims[wordDims.length - 2], wordC = wordDims[wordDims.length - 1];
            var wordDec = ctcDecode(wordTensor.data, wordT, wordC, env.dict);
            var wordChars = wordDec.chars.filter(function (wc) { return wc.ch !== ' '; });
            if (!wordChars.length) continue;
            if (segmentedChars.length) segmentedChars.push({ ch: ' ', tStart: 0, tEnd: 0 });
            wordChars.forEach(function (wc) {
              wc.__x0 = wordCrop.cropX0 + (wc.tStart / wordT) * wordCrop.cropW;
              wc.__x1 = wordCrop.cropX0 + ((wc.tEnd + 1) / wordT) * wordCrop.cropW;
              segmentedChars.push(wc);
            });
            segmentedScore += wordDec.score;
            segmentedCount++;
          } catch (wordErr) {
            console.warn('[PaddleOCR] segmented word retry failed:',
              wordErr && wordErr.message ? wordErr.message : wordErr);
          }
        }
        if (segmentedCount === paperWords.length && segmentedChars.length) {
          dec = { chars: segmentedChars, score: segmentedScore / segmentedCount };
          usedSegmentedWords = true;
        }
      }

      var charBoxes = [];
      var textOut = '';
      var lastWasSpace = true;
      var spaceBreaks = [];
      for (var ci = 0; ci < dec.chars.length; ci++) {
        var c = dec.chars[ci];
        if (c.ch === ' ') { lastWasSpace = true; continue; }
        var cxA = Number.isFinite(c.__x0) ? c.__x0 : frameToX(c.tStart);
        var cxB = Number.isFinite(c.__x1) ? c.__x1 : frameToX(c.tEnd + 1);
        var vert = srcData
          ? measureCharVertical(srcData, canvas.width,
              Math.max(0, Math.floor(cxA)), Math.min(canvas.width, Math.ceil(cxB)),
              Math.max(0, Math.floor(box.y0)), Math.min(canvas.height, Math.ceil(box.y1)),
              midLum, inkBelow)
          : null;
        charBoxes.push({
          text: c.ch,
          x0: cxA, x1: cxB,
          y0: vert ? vert.y0 : box.y0,
          y1: vert ? vert.y1 : box.y1,
          wordStart: lastWasSpace
        });
        spaceBreaks.push(lastWasSpace);
        lastWasSpace = false;
      }
      if (!charBoxes.length) continue;
      // Always reconcile model spaces with CTC geometry AND the original paper
      // pixels. Previously geometry ran only when the entire line had no model
      // spaces, so one missed boundary stayed merged forever; blindly trusting
      // emitted spaces also split blurred words into fragments.
      // Agreement between independent paper segmentation and the recognizer's
      // word count is strong evidence: retain those emitted boundaries even if
      // coarse CTC boxes overlap their whitespace. A segmented retry likewise
      // inserts authoritative physical word boundaries.
      var starts = (paperCountAgrees || usedSegmentedWords)
        ? spaceBreaks.slice()
        : reconcileWordStarts(
            charBoxes, spaceBreaks, srcData, canvas.width, canvas.height,
            box, midLum, inkBelow);
      for (ci = 0; ci < charBoxes.length; ci++) charBoxes[ci].wordStart = starts[ci];
      // Measure every char's TRUE INK extents into __inkX0/__inkX1/__inkY0/
      // __inkY1. The CTC frame→x mapping yields narrow, offset slices
      // (~cropW/T wide at a uniform pitch), NOT glyph bounding boxes — the
      // scan-font tracer cropping those slices produced chopped/shifted glyphs
      // (half of one letter plus a sliver of the next). x0/x1 deliberately
      // KEEP the frame slices: the saved text layer's word slots were
      // validated on them (their mid-glyph edges give text extractors larger
      // inter-word gaps; true-ink slots re-merged tight punctuation pairs like
      // "elit, sed" under pdftotext's relative gap threshold). The tracer
      // reads the __ink* channel instead.
      // Method, pure measurement: between each pair of neighbouring chars find
      // the widest blank-column run (the physical separation); where letters
      // touch, fall back to the midpoint of their frame edges. Each char then
      // owns the span between its separations, trimmed to its first/last ink
      // column, and its y-extent is re-measured over the corrected span.
      if (srcData && window.__KP_OCR_REFINE_BOXES !== false) {
        // Blank test for SEPARATIONS compares against PAPER, not the ink/paper
        // midpoint: on upscaled/soft rasters thin horizontals (the top of an
        // 'm' arch) fade above the midpoint, a false "blank" column was found
        // INSIDE the glyph, and the neighbouring char's cell swallowed part of
        // it — the traced glyph then lost an arch. A column only counts as
        // blank when every pixel sits within the paper's own half of the
        // midpoint-to-paper ramp.
        var sepThresh = (midLum + paperLum) / 2;
        var inkCol = function (x) {
          if (x < 0 || x >= canvas.width) return false;
          for (var iy = Math.max(0, Math.floor(box.y0)); iy < Math.min(canvas.height, Math.ceil(box.y1)); iy++) {
            var io = (iy * canvas.width + x) * 4;
            var iL = 0.299 * srcData[io] + 0.587 * srcData[io + 1] + 0.114 * srcData[io + 2];
            if (inkBelow ? iL < sepThresh : iL > sepThresh) return true;
          }
          return false;
        };
        // The CTC frame→x mapping carries a SYSTEMATIC shift per line (up to
        // about one slice width) — with shifted centres the separation scan
        // missed the true inter-glyph gap and the midpoint fallback landed
        // INSIDE a glyph (an 'm' lost its left arch to the neighbouring
        // cell). Estimate the line's shift by sliding all frame boxes over
        // the ink profile to maximize coverage, and search separations from
        // the CORRECTED centres.
        var frameShift = 0;
        (function () {
          var sw = 0;
          for (var fi = 0; fi < charBoxes.length; fi++) sw = Math.max(sw, charBoxes[fi].x1 - charBoxes[fi].x0);
          var maxS = Math.ceil(sw);
          if (!(maxS > 0)) return;
          var lo = Math.max(0, Math.floor(box.x0) - maxS - 2);
          var hi = Math.min(canvas.width, Math.ceil(box.x1) + maxS + 2);
          var colInk = new Uint8Array(Math.max(0, hi - lo));
          for (var cx0 = lo; cx0 < hi; cx0++) colInk[cx0 - lo] = inkCol(cx0) ? 1 : 0;
          var bestScore = -1;
          for (var sh = -maxS; sh <= maxS; sh++) {
            var score = 0;
            for (var fj = 0; fj < charBoxes.length; fj++) {
              var a0 = Math.floor(charBoxes[fj].x0) + sh, a1 = Math.ceil(charBoxes[fj].x1) + sh;
              for (var ax = a0; ax < a1; ax++) {
                var k = ax - lo;
                if (k >= 0 && k < colInk.length && colInk[k]) score++;
              }
            }
            if (score > bestScore || (score === bestScore && Math.abs(sh) < Math.abs(frameShift))) {
              bestScore = score; frameShift = sh;
            }
          }
        })();
        // sepL[i]/sepR[i] bound the separation between char i-1 and char i.
        var sepL = new Array(charBoxes.length), sepR = new Array(charBoxes.length);
        for (ci = 1; ci < charBoxes.length; ci++) {
          var prevC = charBoxes[ci - 1], curC = charBoxes[ci];
          // Scan between the SHIFT-CORRECTED centres, with half a slice width
          // of margin for residual per-char jitter.
          var sliceW = Math.max(prevC.x1 - prevC.x0, curC.x1 - curC.x0, 1);
          var margin = Math.ceil(sliceW / 2);
          var scanL = Math.floor((prevC.x0 + prevC.x1) / 2 + frameShift - margin);
          var scanR = Math.ceil((curC.x0 + curC.x1) / 2 + frameShift + margin);
          // Collect ALL blank runs in the window and pick the one CLOSEST to
          // the window centre (width only breaks ties). With shift-corrected
          // centres the true separation sits near the middle; "widest wins"
          // let a WORD gap poking into the window edge beat the narrow gap of
          // a tight pair ("of") — the pair then collapsed into one cell and a
          // glyph vanished from the traced font.
          var runs = [], runS = -1;
          for (var cx = scanL; cx <= scanR; cx++) {
            if (!inkCol(cx)) {
              if (runS < 0) runS = cx;
              if (cx === scanR) runs.push([runS, cx + 1]);
            } else if (runS >= 0) {
              runs.push([runS, cx]);
              runS = -1;
            }
          }
          var winC = (scanL + scanR) / 2;
          var bestRun = null, bestDist = Infinity;
          for (var ri = 0; ri < runs.length; ri++) {
            var rc = (runs[ri][0] + runs[ri][1]) / 2;
            var dist = Math.abs(rc - winC);
            if (dist < bestDist - 0.5 ||
                (Math.abs(dist - bestDist) <= 0.5 && bestRun && (runs[ri][1] - runs[ri][0]) > (bestRun[1] - bestRun[0]))) {
              bestDist = dist; bestRun = runs[ri];
            }
          }
          if (bestRun) { sepL[ci] = bestRun[0]; sepR[ci] = bestRun[1]; }
          else { var mid = (prevC.x1 + curC.x0) / 2; sepL[ci] = mid; sepR[ci] = mid; }
        }
        for (ci = 0; ci < charBoxes.length; ci++) {
          var cell0 = ci > 0 ? sepR[ci] : Math.floor(box.x0);
          var cell1 = ci + 1 < charBoxes.length ? sepL[ci + 1] : Math.ceil(box.x1);
          if (!(cell1 > cell0)) continue;
          // trim the cell to the glyph's actual ink columns
          var inkA = -1, inkB = -1;
          for (var tx = Math.floor(cell0); tx < Math.ceil(cell1); tx++) {
            if (inkCol(tx)) { if (inkA < 0) inkA = tx; inkB = tx + 1; }
          }
          if (inkA >= 0) {
            charBoxes[ci].__inkX0 = inkA;
            charBoxes[ci].__inkX1 = inkB;
          } else {
            charBoxes[ci].__inkX0 = cell0;
            charBoxes[ci].__inkX1 = cell1;
          }
          var vert2 = measureCharVertical(srcData, canvas.width,
            Math.max(0, Math.floor(charBoxes[ci].__inkX0)), Math.min(canvas.width, Math.ceil(charBoxes[ci].__inkX1)),
            Math.max(0, Math.floor(box.y0)), Math.min(canvas.height, Math.ceil(box.y1)),
            midLum, inkBelow);
          if (vert2) {
            charBoxes[ci].__inkY0 = vert2.y0;
            charBoxes[ci].__inkY1 = vert2.y1;
            // Write the corrected y back: baselineY/fontHeight are medians over
            // these values, and y measured over the frame-slice columns UNDER-
            // measures on long lines (downscaled rec crop → slices land on
            // gaps/partial glyphs) — the line's fontSize then came out ~30%
            // small, words rendered narrower than their slots, and the width
            // correction letter-spread each word wall-to-wall ("merged" look).
            charBoxes[ci].y0 = vert2.y0;
            charBoxes[ci].y1 = vert2.y1;
          }
        }
      }
      // Rebuild the line text from chars + word starts (spaces between words).
      for (ci = 0; ci < charBoxes.length; ci++) {
        if (ci > 0 && charBoxes[ci].wordStart) textOut += ' ';
        textOut += charBoxes[ci].text;
      }
      if (!textOut.trim()) continue;

      // Baseline: median ink bottom of the characters (formula downstream
      // uses too); fontHeight: line ink band height.
      var bottoms = charBoxes.map(function (cb) { return cb.y1; }).sort(function (a2, b2) { return a2 - b2; });
      var baselineY = bottoms[bottoms.length >> 1];
      var tops = charBoxes.map(function (cb) { return cb.y0; }).sort(function (a2, b2) { return a2 - b2; });
      var fontHeight = Math.max(4, baselineY - tops[tops.length >> 1] +
        (box.y1 - baselineY) * 0.6);

      lines.push({
        text: textOut,
        x0: Math.min.apply(null, charBoxes.map(function (cb) { return cb.x0; })),
        y0: box.y0,
        x1: Math.max.apply(null, charBoxes.map(function (cb) { return cb.x1; })),
        y1: box.y1,
        baselineY: baselineY,
        fontHeight: fontHeight,
        chars: charBoxes,
        __paddleScore: dec.score
      });
    }
    // Pool fontHeight across same-size lines. fontHeight's descender term
    // leans on the det box's bottom edge, whose unclip padding varies per
    // line — physically identical lines came out up to ~25% apart, and the
    // justify renderer amplified that into words stretched past their slots
    // (reads as a merged line). The x-height (baseline − median ink top) is
    // det-independent, so lines whose x-heights match are the same type size:
    // give each the median fontHeight of its peers.
    var sizedLines = lines.filter(function (l) { return l.chars && l.chars.length >= 3; });
    sizedLines.forEach(function (l) {
      var tops = l.chars.map(function (c) { return c.y0; }).sort(function (a, b) { return a - b; });
      l.__xh = Math.max(1, l.baselineY - tops[tops.length >> 1]);
    });
    sizedLines.forEach(function (l) {
      var peerFhs = [];
      sizedLines.forEach(function (p) {
        if (p.__xh <= l.__xh * 1.25 && p.__xh >= l.__xh / 1.25) peerFhs.push(p.fontHeight);
      });
      if (peerFhs.length >= 3) {
        peerFhs.sort(function (a, b) { return a - b; });
        l.__pooledFontHeight = peerFhs[peerFhs.length >> 1];
      }
    });
    sizedLines.forEach(function (l) {
      if (Number.isFinite(l.__pooledFontHeight)) l.fontHeight = l.__pooledFontHeight;
    });
    console.info('[PaddleOCR] recognized ' + lines.length + ' line(s) in ' +
      Math.round(performance.now() - t0) + 'ms');
    return lines;
  }

  function terminate() {
    sessionsPromise = null;
    return Promise.resolve();
  }

  window.__pdfOcrPaddle = {
    recognizeCanvas: recognizeCanvas,
    terminate: terminate,
    __loadSessions: loadSessions,
    runtimeInfo: runtimeInfo
  };
})();
