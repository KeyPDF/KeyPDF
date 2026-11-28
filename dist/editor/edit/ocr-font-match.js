/**
 * ocr-font-match.js — identify the REAL typeface of a scanned page from a
 * curated font library, instead of tracing every glyph from noisy scan pixels.
 *
 * Pipeline (per typeface cluster of OCR lines — see ocr-font-builder.js):
 *   1. Pick RELIABLE words from the recognition (alphanumeric, ≥4 chars, sane
 *      symbol boxes) — these are the specimens everything is measured on.
 *   2. Classify broad style from the scan pixels alone: proportional vs
 *      monospaced (advance variance), upright vs italic (stem shear), regular
 *      vs bold (normalized stroke width). Classification only PRUNES candidates
 *      when it is confident; "unknown" keeps every candidate in play.
 *   3. For each candidate font in the curated library: render each specimen
 *      word at the size that matches the scan's x-height/cap-height, align it
 *      on the scanned baseline, and compare pixels: ink-mask IoU (shape),
 *      natural-width error (metrics), ink-density delta (weight) — with a
 *      small alignment search so a 1-2px tesseract baseline error can't sink
 *      a correct candidate.
 *   4. The best candidate wins only when its score AND its margin over the
 *      best other family clear thresholds. Otherwise the caller falls back to
 *      the traced scan font (ocr-font-builder.js) — an honest Unknown beats a
 *      wrong catalog match.
 *   5. A confident match returns the font's BYTES (registered as a model font
 *      asset by the caller, so the edit DOM and the saved PDF embed the SAME
 *      file) plus fitted global adjustments measured from this scan:
 *      sizeScale (OCR row-height → css/PDF font size), scaleX (horizontal
 *      fit), baseline offset and blur. Word-level residuals are absorbed by
 *      the existing per-word pinning + applySpanWidthCorrection (capped
 *      letter-spacing), so the font's own internal spacing is preserved.
 *
 * Public surface: window.__pdfOcrFontMatch.matchFontForLines(img, W, H, lines)
 *   -> Promise<match|null> where match =
 *   { family, styleName, bytes, confidence, classification, fit:{sizeScale,
 *     scaleX, baselineOffsetEm, blurEm}, score, words, runnerUp }
 *
 * Debug: window.__KP_OCR_FONT_MATCH = false disables matching entirely;
 * window.__KP_OCR_MATCH_DEBUG = true logs the per-candidate score table.
 */
(function () {
  if (typeof window === "undefined" || window.__pdfOcrFontMatch) return;

  // ── curated library ───────────────────────────────────────────────────────
  // TTF-only on purpose: matched bytes are embedded by the save path as
  // FontFile2 (TrueType). The Nimbus OTFs ship in the same directory but are
  // CFF — excluded until the writer embeds FontFile3. These faces cover the
  // dominant document families: Arial/Helvetica (Arimo, Liberation Sans),
  // Times (Tinos, Liberation Serif), Courier (Courier Prime, Liberation Mono).
  var CATALOG_BASE = (function () {
    try {
      var cur = document.currentScript && document.currentScript.src;
      if (cur && /edit\/ocr-font-match\.js/.test(cur)) {
        return cur.replace(/dist\/editor\/edit\/ocr-font-match\.js.*$/, "basettffonts/");
      }
    } catch (_) {}
    return "basettffonts/";
  })();

  function face(file, name, design, cls, bold, italic, mono) {
    return { file: file, name: name, design: design, cls: cls, bold: !!bold, italic: !!italic, mono: !!mono };
  }
  var CATALOG = [
    face("sans/Arimo-Regular.ttf", "Arimo", "arial", "sans", 0, 0),
    face("sans/Arimo-Bold.ttf", "Arimo Bold", "arial", "sans", 1, 0),
    face("sans/Arimo-Italic.ttf", "Arimo Italic", "arial", "sans", 0, 1),
    face("sans/Arimo-BoldItalic.ttf", "Arimo Bold Italic", "arial", "sans", 1, 1),
    face("LiberationSans/LiberationSans-Regular.ttf", "Liberation Sans", "arial", "sans", 0, 0),
    face("LiberationSans/LiberationSans-Bold.ttf", "Liberation Sans Bold", "arial", "sans", 1, 0),
    face("LiberationSans/LiberationSans-Italic.ttf", "Liberation Sans Italic", "arial", "sans", 0, 1),
    face("LiberationSans/LiberationSans-BoldItalic.ttf", "Liberation Sans Bold Italic", "arial", "sans", 1, 1),
    face("serif/Tinos-Regular.ttf", "Tinos", "times", "serif", 0, 0),
    face("serif/Tinos-Bold.ttf", "Tinos Bold", "times", "serif", 1, 0),
    face("serif/Tinos-Italic.ttf", "Tinos Italic", "times", "serif", 0, 1),
    face("serif/Tinos-BoldItalic.ttf", "Tinos Bold Italic", "times", "serif", 1, 1),
    face("LiberationSans/LiberationSerif-Regular.ttf", "Liberation Serif", "times", "serif", 0, 0),
    face("LiberationSans/LiberationSerif-Bold.ttf", "Liberation Serif Bold", "times", "serif", 1, 0),
    face("LiberationSans/LiberationSerif-Italic.ttf", "Liberation Serif Italic", "times", "serif", 0, 1),
    face("LiberationSans/LiberationSerif-BoldItalic.ttf", "Liberation Serif Bold Italic", "times", "serif", 1, 1),
    face("mono/CourierPrime-Regular.ttf", "Courier Prime", "courier", "mono", 0, 0, 1),
    face("mono/CourierPrime-Bold.ttf", "Courier Prime Bold", "courier", "mono", 1, 0, 1),
    face("mono/CourierPrime-Italic.ttf", "Courier Prime Italic", "courier", "mono", 0, 1, 1),
    face("mono/CourierPrime-BoldItalic.ttf", "Courier Prime Bold Italic", "courier", "mono", 1, 1, 1),
    face("LiberationSans/LiberationMono-Regular.ttf", "Liberation Mono", "libmono", "mono", 0, 0, 1),
    face("LiberationSans/LiberationMono-Bold.ttf", "Liberation Mono Bold", "libmono", "mono", 1, 0, 1),
    face("LiberationSans/LiberationMono-Italic.ttf", "Liberation Mono Italic", "libmono", "mono", 0, 1, 1),
    face("LiberationSans/LiberationMono-BoldItalic.ttf", "Liberation Mono Bold Italic", "libmono", "mono", 1, 1, 1)
  ];

  // Design lineage groups metric/shape-compatible clones (Tinos ≡ Liberation
  // Serif ≡ Times; Arimo ≡ Liberation Sans ≡ Arial). The confidence margin is
  // measured against the best candidate of a DIFFERENT design: two Times
  // clones agreeing on first place is evidence FOR Times, not ambiguity.
  function designKey(f) { return f.design; }

  // ── tunables (window-overridable for calibration runs) ────────────────────
  function num(name, dflt) {
    var v = typeof window !== "undefined" ? Number(window[name]) : NaN;
    return Number.isFinite(v) ? v : dflt;
  }
  // Calibrated on: real photocopied Times scan (correct: score .86 / iou .91 /
  // widthErr .06 / margin .10), clean Tinos flatten (correct: .97/.998/.03),
  // and a DejaVu Serif negative control (best wrong: iou .95 BUT margin .002
  // and widthErr .21). The tolerant agreement saturates high on clean input,
  // so the decisive "none of the above" evidence is the MARGIN over other
  // designs plus the WIDTH error — a lookalike font still has its own metrics.
  var MIN_WORDS = 4;          // fewer reliable specimens than this -> no match
  var MAX_WORDS = 14;
  var MIN_SCORE = function () { return num("__KP_OCR_MATCH_MIN_SCORE", 0.72); };
  var MIN_IOU = function () { return num("__KP_OCR_MATCH_MIN_IOU", 0.80); };
  var MIN_MARGIN = function () { return num("__KP_OCR_MATCH_MIN_MARGIN", 0.025); };
  var MAX_WIDTH_ERR = function () { return num("__KP_OCR_MATCH_MAX_WIDTH_ERR", 0.10); };

  // ── small helpers ─────────────────────────────────────────────────────────
  function median(arr) {
    if (!arr || !arr.length) return null;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // ── specimen selection ────────────────────────────────────────────────────
  // Reliable words: pure alphanumeric, ≥4 symbols, symbol boxes that look like
  // letters of THIS line (no giant noise boxes), each with line metadata the
  // renderer needs (baseline, x-height, cap-height in canvas px).
  function collectSpecimens(img, W, H, lines) {
    var out = [];
    var otsu = window.__pdfOcrFontBuilder && window.__pdfOcrFontBuilder.__otsuSplit;
    (lines || []).forEach(function (ln, lineIdx) {
      if (!ln || !Array.isArray(ln.chars) || ln.chars.length < 4) return;
      var em = Number(ln.fontHeight) || (ln.y1 - ln.y0);
      if (!(em > 6)) return;
      var split = otsu ? otsu(img, W, H, ln.x0 - 2, ln.y0 - 2, ln.x1 + 2, ln.y1 + 2) : null;
      if (!split || split.contrast < 24) return;
      // Line-level vertical stats from the symbol boxes themselves.
      var xhs = [], caps = [], bases = [];
      ln.chars.forEach(function (c) {
        var t = String(c.text || "");
        var h = c.y1 - c.y0;
        if (!(h > 2)) return;
        if (/^[acemnorsuvwxz]$/.test(t)) { xhs.push(h); bases.push(c.y1); }
        else if (/^[A-Z0-9bdfhiklt]$/.test(t)) { caps.push(h); if (/^[A-Z0-9]$/.test(t)) bases.push(c.y1); }
      });
      var xHeightPx = median(xhs);
      var capHeightPx = median(caps);
      var baselinePx = Number(ln.baselineY);
      if (!Number.isFinite(baselinePx)) baselinePx = median(bases) || ln.y1;
      // Words from tesseract's own segmentation.
      var words = [];
      ln.chars.forEach(function (c) {
        if (c.wordStart || !words.length) words.push([]);
        words[words.length - 1].push(c);
      });
      var lineWordTexts = String(ln.text || "").split(/\s+/).filter(Boolean);
      if (words.length !== lineWordTexts.length) return;
      words.forEach(function (wchars, wi) {
        var text = lineWordTexts[wi];
        if (!/^[A-Za-z0-9]{4,}$/.test(text)) return;
        if (wchars.length !== text.length) return; // symbol/text mismatch = unreliable boxes
        var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, sane = true;
        wchars.forEach(function (c) {
          var h = c.y1 - c.y0, w = c.x1 - c.x0;
          if (!(h > em * 0.15) || h > em * 1.9 || w > em * 2.5) sane = false;
          if (c.x0 < x0) x0 = c.x0;
          if (c.x1 > x1) x1 = c.x1;
          if (c.y0 < y0) y0 = c.y0;
          if (c.y1 > y1) y1 = c.y1;
        });
        if (!sane || !(x1 > x0)) return;
        out.push({
          text: text, lineIdx: lineIdx,
          x0: x0, x1: x1, y0: y0, y1: y1,
          emPx: em, baselinePx: baselinePx,
          xHeightPx: xHeightPx, capHeightPx: capHeightPx,
          split: split, chars: wchars,
          // Longer words with x-height letters are the most discriminative.
          quality: text.length + (/[acemnorsuvwxz]/.test(text) ? 3 : 0)
        });
      });
    });
    // Spread across lines: at most 2 words per line, best-quality first.
    out.sort(function (a, b) { return b.quality - a.quality; });
    var perLine = {}, picked = [];
    out.forEach(function (w) {
      if (picked.length >= MAX_WORDS) return;
      var n = perLine[w.lineIdx] || 0;
      if (n >= 2) return;
      perLine[w.lineIdx] = n + 1;
      picked.push(w);
    });
    return picked;
  }

  // Binary ink mask of one specimen crop (pad included), from the line's Otsu
  // split. Returns {mask, mw, mh, ox, oy, inkX0, inkX1, inkY0, inkY1, area}.
  function specimenMask(img, W, H, spec) {
    var pad = Math.max(2, Math.round(spec.emPx * 0.25));
    var x0 = Math.max(0, Math.floor(spec.x0) - pad);
    var y0 = Math.max(0, Math.floor(spec.y0) - pad);
    var x1 = Math.min(W, Math.ceil(spec.x1) + pad);
    var y1 = Math.min(H, Math.ceil(spec.y1) + Math.round(pad * 1.6)); // descenders
    var mw = x1 - x0, mh = y1 - y0;
    if (mw <= 0 || mh <= 0 || mw * mh > 900000) return null;
    var data = img.data;
    var mask = new Uint8Array(mw * mh);
    var inkX0 = mw, inkX1 = -1, inkY0 = mh, inkY1 = -1, area = 0;
    for (var y = y0; y < y1; y++) {
      var row = y * W * 4;
      for (var x = x0; x < x1; x++) {
        var i = row + x * 4;
        var L = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        var isInk = spec.split.inkBelow ? (L < spec.split.mid) : (L > spec.split.mid);
        if (isInk) {
          var p = (y - y0) * mw + (x - x0);
          mask[p] = 1; area++;
          var px = x - x0, py = y - y0;
          if (px < inkX0) inkX0 = px;
          if (px > inkX1) inkX1 = px;
          if (py < inkY0) inkY0 = py;
          if (py > inkY1) inkY1 = py;
        }
      }
    }
    if (inkX1 < 0 || area < 12) return null;
    return { mask: mask, mw: mw, mh: mh, ox: x0, oy: y0,
             inkX0: inkX0, inkX1: inkX1, inkY0: inkY0, inkY1: inkY1, area: area };
  }

  // ── classification (step 2) ───────────────────────────────────────────────
  // Every measure returns tri-state: true / false / null (unknown). Pruning
  // only acts on confident values.
  function classify(img, W, H, lines, specimens) {
    // Monospaced: coefficient of variation of intra-word char advances.
    var advances = [];
    specimens.forEach(function (spec) {
      for (var i = 0; i + 1 < spec.chars.length; i++) {
        var d = spec.chars[i + 1].x0 - spec.chars[i].x0;
        if (d > spec.emPx * 0.15 && d < spec.emPx * 1.6) advances.push(d / spec.emPx);
      }
    });
    var mono = null;
    if (advances.length >= 12) {
      var mean = advances.reduce(function (a, b) { return a + b; }, 0) / advances.length;
      var sd = Math.sqrt(advances.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / advances.length);
      var cv = mean > 0 ? sd / mean : 1;
      if (cv < 0.11) mono = true;
      else if (cv > 0.22) mono = false;
    }
    // Italic: shear of tall-letter ink (cov(x,y)/var(y), y down — a right-
    // leaning stem gives negative covariance in image coords).
    var extract = window.__pdfOcrFontBuilder && window.__pdfOcrFontBuilder.__extractGlyphMask;
    var shears = [], strokes = [];
    specimens.forEach(function (spec) {
      if (!extract) return;
      spec.chars.forEach(function (c, i) {
        var t = String(c.text || "");
        var isTall = /^[bdfhkltI]$/.test(t);
        var isAlpha = /^[A-Za-z0-9]$/.test(t);
        if (!isAlpha || (shears.length > 40 && strokes.length > 40)) return;
        var s = extract(img, W, H, c, spec.split, [spec.chars[i - 1], spec.chars[i + 1]]);
        if (!s) return;
        // stroke width / ink height (2*area/perimeter approximation)
        var boundary = 0;
        for (var p = 0; p < s.mask.length; p++) {
          if (!s.mask[p]) continue;
          var x = p % s.mw, y = (p / s.mw) | 0;
          if ((x === 0 || !s.mask[p - 1]) || (x === s.mw - 1 || !s.mask[p + 1]) ||
              (y === 0 || !s.mask[p - s.mw]) || (y === s.mh - 1 || !s.mask[p + s.mw])) boundary++;
        }
        var inkH = s.inkY1 - s.inkY0 + 1;
        if (boundary && inkH > 4) strokes.push((2 * s.area / boundary) / inkH);
        if (isTall && inkH > 6) {
          var sx = 0, sy = 0, sxy = 0, syy = 0, n = 0;
          for (p = 0; p < s.mask.length; p++) {
            if (!s.mask[p]) continue;
            x = p % s.mw; y = (p / s.mw) | 0;
            sx += x; sy += y; n++;
          }
          var mx = sx / n, my = sy / n;
          for (p = 0; p < s.mask.length; p++) {
            if (!s.mask[p]) continue;
            x = p % s.mw; y = (p / s.mw) | 0;
            sxy += (x - mx) * (y - my);
            syy += (y - my) * (y - my);
          }
          if (syy > 0) shears.push(-sxy / syy); // positive = right-leaning
        }
      });
    });
    var italic = null;
    var shearMed = median(shears);
    if (shears.length >= 4 && shearMed != null) {
      if (shearMed > 0.16) italic = true;
      else if (shearMed < 0.08) italic = false;
    }
    // Bold: normalized stroke. Regular text runs ~0.16-0.26, bold ~0.30-0.42
    // at scan resolutions; the wide unknown band avoids wrong pruning.
    var bold = null;
    var strokeMed = median(strokes);
    if (strokes.length >= 6 && strokeMed != null) {
      if (strokeMed > 0.34) bold = true;
      else if (strokeMed < 0.24) bold = false;
    }
    return { mono: mono, italic: italic, bold: bold, shear: shearMed, stroke: strokeMed };
  }

  function pruneCatalog(cls) {
    var list = CATALOG.filter(function (f) {
      if (cls.mono === true && !f.mono) return false;
      if (cls.mono === false && f.mono) return false;
      if (cls.italic === true && !f.italic) return false;
      if (cls.italic === false && f.italic) return false;
      if (cls.bold === true && !f.bold) return false;
      if (cls.bold === false && f.bold) return false;
      return true;
    });
    return list.length ? list : CATALOG.slice();
  }

  // ── candidate font loading ────────────────────────────────────────────────
  var fontCache = new Map(); // file -> Promise<{face, family, bytes, metrics}|null>
  var tmpSeq = 0;
  function loadCandidate(f) {
    if (fontCache.has(f.file)) return fontCache.get(f.file);
    var p = (async function () {
      try {
        var res = await fetch(CATALOG_BASE + f.file);
        if (!res.ok) return null;
        var buf = await res.arrayBuffer();
        var family = "__kpOcrCand" + (++tmpSeq);
        var ff = new FontFace(family, buf);
        await ff.load();
        document.fonts.add(ff);
        // Font-normalized vertical metrics at a reference size.
        var REF = 100;
        var cv = document.createElement("canvas");
        var ctx = cv.getContext("2d");
        ctx.font = REF + "px \"" + family + "\"";
        var mx = ctx.measureText("x");
        var mH = ctx.measureText("H");
        var xhRatio = Number(mx.actualBoundingBoxAscent) / REF;
        var capRatio = Number(mH.actualBoundingBoxAscent) / REF;
        if (!(xhRatio > 0.2) || !(capRatio > 0.4)) return null;
        return { def: f, family: family, bytes: new Uint8Array(buf),
                 xhRatio: xhRatio, capRatio: capRatio };
      } catch (err) {
        return null;
      }
    })();
    fontCache.set(f.file, p);
    return p;
  }

  // ── render + compare (step 3) ─────────────────────────────────────────────
  // The render is SUPERSAMPLED (SUP× the scan pixels): a ~19px scan word
  // compared 1:1 against a 19px render is all binarization staircase; at 3×
  // the render keeps its true letterforms and the scan's own noise stops
  // dominating the measurement.
  var SUP = 3;
  var renderCanvas = null;
  function renderWordMask(cand, text, sizePx, padX, padY, wLimit, hLimit) {
    if (!renderCanvas) renderCanvas = document.createElement("canvas");
    var cw = Math.min(4000, Math.ceil(wLimit)), chh = Math.min(900, Math.ceil(hLimit));
    if (renderCanvas.width !== cw) renderCanvas.width = cw;
    if (renderCanvas.height !== chh) renderCanvas.height = chh;
    var ctx = renderCanvas.getContext("2d", { willReadFrequently: true });
    ctx.clearRect(0, 0, cw, chh);
    ctx.font = sizePx + "px \"" + cand.family + "\"";
    ctx.fillStyle = "#000";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(text, padX, padY);
    var id = ctx.getImageData(0, 0, cw, chh);
    var mask = new Uint8Array(cw * chh);
    var inkX0 = cw, inkX1 = -1, inkY0 = chh, inkY1 = -1, area = 0;
    for (var p = 0; p < mask.length; p++) {
      if (id.data[p * 4 + 3] > 100) {
        mask[p] = 1; area++;
        var x = p % cw, y = (p / cw) | 0;
        if (x < inkX0) inkX0 = x;
        if (x > inkX1) inkX1 = x;
        if (y < inkY0) inkY0 = y;
        if (y > inkY1) inkY1 = y;
      }
    }
    if (inkX1 < 0 || area < 8) return null;
    // 1-render-px dilation (~1/3 scan px tolerance per step; radius 2 ≈ 0.7
    // scan px) so the agreement measure forgives sub-pixel edge placement.
    var dil = new Uint8Array(cw * chh);
    var r = 2;
    for (var yy = 0; yy < chh; yy++) {
      for (var xx = 0; xx < cw; xx++) {
        if (!mask[yy * cw + xx]) continue;
        var ax0 = xx - r < 0 ? 0 : xx - r, ax1 = xx + r >= cw ? cw - 1 : xx + r;
        var ay0 = yy - r < 0 ? 0 : yy - r, ay1 = yy + r >= chh ? chh - 1 : yy + r;
        for (var by = ay0; by <= ay1; by++) {
          var bb = by * cw;
          for (var bx = ax0; bx <= ax1; bx++) dil[bb + bx] = 1;
        }
      }
    }
    return { mask: mask, dil: dil, mw: cw, mh: chh, inkX0: inkX0, inkX1: inkX1,
             inkY0: inkY0, inkY1: inkY1, area: area, baselineY: padY };
  }

  // 1-scan-px dilation of a specimen mask (computed lazily, cached on it).
  function scanDilation(scan) {
    if (scan.dil) return scan.dil;
    var mw = scan.mw, mh = scan.mh;
    var dil = new Uint8Array(mw * mh);
    for (var y = 0; y < mh; y++) {
      for (var x = 0; x < mw; x++) {
        if (!scan.mask[y * mw + x]) continue;
        var ax0 = x > 0 ? x - 1 : 0, ax1 = x < mw - 1 ? x + 1 : mw - 1;
        var ay0 = y > 0 ? y - 1 : 0, ay1 = y < mh - 1 ? y + 1 : mh - 1;
        for (var by = ay0; by <= ay1; by++) {
          var bb = by * mw;
          for (var bx = ax0; bx <= ax1; bx++) dil[bb + bx] = 1;
        }
      }
    }
    scan.dil = dil;
    return dil;
  }

  // Tolerant symmetric ink agreement between a scan word and a supersampled
  // render of the same text, after width normalization (the render is scaled
  // horizontally onto the scan's ink width — metric width is scored
  // SEPARATELY, so this stays a pure letterform comparison) and a small
  // dx/dy alignment search (tesseract baselines are 1-2px noisy).
  //   agree = (|scan ∧ dilate(render)| + |render ∧ dilate(scan)|) / (|scan| + |render|)
  function compareMasks(scan, scanBaselineY, rend) {
    var sw = scan.inkX1 - scan.inkX0 + 1;
    var rw = rend.inkX1 - rend.inkX0 + 1;
    if (!(sw > 2) || !(rw > 2)) return null;
    var xScale = rw / sw;               // render px per scan px (width-normalized)
    var baseY = scanBaselineY - scan.oy; // scan-crop baseline row
    var sDil = scanDilation(scan);
    var bx0 = Math.max(0, scan.inkX0 - 2), bx1 = Math.min(scan.mw - 1, scan.inkX1 + 2);
    var by0 = Math.max(0, scan.inkY0 - 2), by1 = Math.min(scan.mh - 1, scan.inkY1 + 2);
    var best = null;
    for (var dy = -6; dy <= 6; dy += 2) {
      for (var dx = -4; dx <= 4; dx += 2) {
        var sHit = 0, rHit = 0, sTot = 0, rTot = 0;
        for (var y = by0; y <= by1; y++) {
          var ry = Math.round(rend.baselineY + (y - baseY) * SUP) + dy;
          var rOk = ry >= 0 && ry < rend.mh;
          var rRow = ry * rend.mw;
          for (var x = bx0; x <= bx1; x++) {
            var sp = y * scan.mw + x;
            var sInk = scan.mask[sp];
            var rx = Math.round(rend.inkX0 + (x - scan.inkX0) * xScale) + dx;
            var inR = rOk && rx >= 0 && rx < rend.mw;
            var rInk = inR ? rend.mask[rRow + rx] : 0;
            var rNear = inR ? rend.dil[rRow + rx] : 0;
            if (sInk) { sTot++; if (rNear) sHit++; }
            if (rInk) { rTot++; if (sDil[sp]) rHit++; }
          }
        }
        var denom = sTot + rTot;
        var agree = denom ? (sHit + rHit) / denom : 0;
        if (!best || agree > best.agree) best = { agree: agree, dy: dy, dx: dx };
      }
    }
    if (!best) return null;
    // ink density (weight proxy) over each ink bbox
    var sDens = scan.area / (sw * (scan.inkY1 - scan.inkY0 + 1));
    var rDens = rend.area / (rw * (rend.inkY1 - rend.inkY0 + 1));
    return { iou: best.agree, widthRatio: (rw / SUP) / sw, densityDelta: rDens - sDens,
             dy: best.dy };
  }

  // Evaluate one candidate over all specimens. A small per-word SIZE search
  // (±7%) absorbs the noise in the scan's measured x-height — a 5% size error
  // at 20px text is a whole pixel and would sink a correct candidate.
  var SIZE_SEARCH = [0.93, 1, 1.075];
  function evaluateCandidate(cand, img, W, H, specimens, masks) {
    var ious = [], wErrs = [], dDeltas = [], sizes = [], widthRatios = [];
    for (var i = 0; i < specimens.length; i++) {
      var spec = specimens[i];
      var scan = masks[i];
      if (!scan) continue;
      // Size from x-height when the word has x-height letters (most stable);
      // else from cap/ascender height.
      var basePx = null;
      if (spec.xHeightPx && /[acemnorsuvwxz]/.test(spec.text)) {
        basePx = spec.xHeightPx / cand.xhRatio;
      } else if (spec.capHeightPx) {
        basePx = spec.capHeightPx / cand.capRatio;
      } else {
        basePx = spec.emPx * 0.72 / cand.capRatio;
      }
      if (!(basePx > 4)) continue;
      var bestCmp = null, bestSize = null;
      for (var si = 0; si < SIZE_SEARCH.length; si++) {
        var sizePx = basePx * SIZE_SEARCH[si];
        var renderPx = sizePx * SUP;
        var padX = Math.round(renderPx * 0.4);
        var padY = Math.round(renderPx * 1.3);
        var rend = renderWordMask(cand, spec.text, renderPx, padX, padY,
          renderPx * (spec.text.length + 2), renderPx * 2.2);
        if (!rend) continue;
        var cmp = compareMasks(scan, spec.baselinePx, rend);
        if (cmp && (!bestCmp || cmp.iou > bestCmp.iou)) { bestCmp = cmp; bestSize = sizePx; }
      }
      if (!bestCmp) continue;
      ious.push(bestCmp.iou);
      widthRatios.push(bestCmp.widthRatio);
      wErrs.push(Math.abs(Math.log(bestCmp.widthRatio)));
      dDeltas.push(bestCmp.densityDelta);
      sizes.push(bestSize / spec.emPx);
    }
    if (ious.length < MIN_WORDS) return null;
    var mIoU = median(ious);
    var mWErr = median(wErrs);
    var mDens = median(dDeltas);
    return {
      cand: cand,
      iou: mIoU,
      widthErr: mWErr,
      densityDelta: mDens,
      // widthRatio>1 ⇒ candidate renders wider than scan ⇒ scaleX<1 to fit.
      scaleX: 1 / (median(widthRatios) || 1),
      sizeScale: median(sizes),
      words: ious.length,
      score: mIoU - 0.55 * mWErr - 0.5 * Math.abs(mDens)
    };
  }

  // ── blur estimate (matches the traced-font path's blurEm meaning) ─────────
  function estimateBlurEm(img, W, H, specimens) {
    var extract = window.__pdfOcrFontBuilder && window.__pdfOcrFontBuilder.__extractGlyphMask;
    if (!extract) return 0;
    var vals = [];
    specimens.slice(0, 6).forEach(function (spec) {
      spec.chars.slice(0, 4).forEach(function (c, i) {
        var s = extract(img, W, H, c, spec.split, [spec.chars[i - 1], spec.chars[i + 1]]);
        if (s && s.softness > 0) vals.push(s.softness / spec.emPx); // px ramp / em px
      });
    });
    return median(vals) || 0;
  }

  // ── main entry ────────────────────────────────────────────────────────────
  var matchSeq = 0;
  async function matchFontForLines(img, W, H, lines) {
    if (typeof window !== "undefined" && window.__KP_OCR_FONT_MATCH === false) return null;
    if (!img || !img.data || !Array.isArray(lines) || !lines.length) return null;
    if (typeof FontFace === "undefined" || !document.fonts) return null;
    var t0 = (typeof performance !== "undefined" ? performance.now() : Date.now());

    var specimens = collectSpecimens(img, W, H, lines);
    if (specimens.length < MIN_WORDS) {
      console.info("[OcrFontMatch] only " + specimens.length + " reliable specimen word(s) — skipping catalog match");
      return null;
    }
    var masks = specimens.map(function (s) { return specimenMask(img, W, H, s); });

    var cls = classify(img, W, H, lines, specimens);
    var candidates = pruneCatalog(cls);
    console.info("[OcrFontMatch] " + specimens.length + " specimen words; classification " +
      JSON.stringify({ mono: cls.mono, italic: cls.italic, bold: cls.bold }) +
      " -> " + candidates.length + "/" + CATALOG.length + " candidates");

    var results = [];
    for (var i = 0; i < candidates.length; i++) {
      var cand = await loadCandidate(candidates[i]);
      if (!cand) continue;
      var r = evaluateCandidate(cand, img, W, H, specimens, masks);
      if (r) results.push(r);
    }
    if (!results.length) return null;
    results.sort(function (a, b) { return b.score - a.score; });
    if (window.__KP_OCR_MATCH_DEBUG) {
      results.forEach(function (r) {
        console.info("[OcrFontMatch]   " + r.cand.def.name + ": score " + r.score.toFixed(3) +
          " (iou " + r.iou.toFixed(3) + ", widthErr " + r.widthErr.toFixed(3) +
          ", densΔ " + r.densityDelta.toFixed(3) + ", scaleX " + r.scaleX.toFixed(3) +
          ", " + r.words + " words)");
      });
    }
    var best = results[0];
    var bestDesign = designKey(best.cand.def);
    var runnerUp = null;
    for (var ri = 1; ri < results.length; ri++) {
      if (designKey(results[ri].cand.def) !== bestDesign) { runnerUp = results[ri]; break; }
    }
    var margin = runnerUp ? best.score - runnerUp.score : 1;
    var pass = best.score >= MIN_SCORE() && best.iou >= MIN_IOU() &&
      margin >= MIN_MARGIN() && best.widthErr <= MAX_WIDTH_ERR();
    var t1 = (typeof performance !== "undefined" ? performance.now() : Date.now());
    console.info("[OcrFontMatch] best: " + best.cand.def.name + " score " + best.score.toFixed(3) +
      " iou " + best.iou.toFixed(3) + " margin " + margin.toFixed(3) +
      (runnerUp ? " (vs " + runnerUp.cand.def.name + ")" : "") +
      " in " + Math.round(t1 - t0) + "ms -> " + (pass ? "MATCH" : "no confident match (traced fallback)"));
    if (!pass) return null;

    // Confidence: score quality and family margin, squashed to (0,1).
    var confidence = Math.max(0, Math.min(1,
      (best.score - MIN_SCORE()) * 2 + (margin - MIN_MARGIN()) * 4 + 0.5));
    var family = "OCRCatalog" + best.cand.def.name.replace(/[^A-Za-z0-9]+/g, "") + (++matchSeq);
    return {
      family: family,
      styleName: best.cand.def.name,
      bytes: best.cand.bytes,
      confidence: confidence,
      classification: cls,
      fit: {
        // css/PDF font size = OCR row height (fontHeight) * sizeScale
        sizeScale: Math.max(0.6, Math.min(1.6, best.sizeScale || 1)),
        // global horizontal fit (reported; per-word width correction applies it)
        scaleX: Math.max(0.85, Math.min(1.15, best.scaleX || 1)),
        baselineOffsetEm: 0,
        blurEm: estimateBlurEm(img, W, H, specimens)
      },
      score: { score: best.score, iou: best.iou, widthErr: best.widthErr,
               densityDelta: best.densityDelta, words: best.words, margin: margin }
    };
  }

  window.__pdfOcrFontMatch = {
    matchFontForLines: matchFontForLines,
    // exposed for probes/calibration
    __collectSpecimens: collectSpecimens,
    __classify: classify,
    __catalog: CATALOG
  };
})();
