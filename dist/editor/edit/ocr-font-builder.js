/**
 * ocr-font-builder.js — build a real TTF font from the scanned letterforms of an
 * OCR'd page, so edited text renders in the document's OWN (scanned) "font"
 * instead of a Helvetica substitute.
 *
 * Pipeline (all offline, no network):
 *   1. For every tesseract symbol box, separate ink from background with the
 *      line-local Otsu threshold and extract the glyph's binary mask (connected
 *      components clipped to the symbol box, so neighbour bleed is dropped).
 *   2. Group samples by character, filter size/stroke outliers, and pick a
 *      high-resolution sample that agrees with the character's shape medoid.
 *   3. Trace the mask boundary into closed polygon contours (crack-following on
 *      the pixel grid), smooth (Chaikin corner cutting) and simplify
 *      (Visvalingam smallest-triangle removal). Winding comes out naturally
 *      correct for TrueType's nonzero fill after the y-flip into font space.
 *   4. Normalize to 1000 units/em against the line's fontHeight + baseline, so
 *      a run set at the OCR-detected fontSize reproduces the scan's pixel size
 *      and vertical position exactly.
 *   5. Derive advances and side bearings from the scan's observed letter
 *      pairs, regularized toward consistent font metrics so sparse/noisy pair
 *      data cannot create artificial alternating spacing.
 *   6. Assemble the TTF with keyfont's buildTTFFromGlyphRecords (already loaded
 *      globally by dist/keyfont/src/main.js).
 *
 * Public surface: window.__pdfOcrFontBuilder.buildFromRecognition(img, W, H, lines)
 *   img   — ImageData of the OCR source raster (canvas the symbols were boxed on)
 *   lines — the array returned by __pdfOcr.recognizeCanvas (with .chars boxes)
 *   Returns { bytes: Uint8Array (TTF), family, coverage: Set<char>, glyphCount }
 *   or null when the page doesn't yield a usable font.
 */
(function () {
  if (typeof window === "undefined" || window.__pdfOcrFontBuilder) return;

  var UPEM = 1000;

  // ── binarization ──────────────────────────────────────────────────────────

  // Otsu threshold over the luminance histogram of a rect; returns the split
  // midpoint (between the two cluster means) and which side is ink (minority).
  // The Paddle engine ships each char's TRUE ink extents in __inkX0/__inkX1/
  // __inkY0/__inkY1; its nominal x0/x1 are CTC frame slices (narrow, offset,
  // uniform pitch) kept for the saved text layer's word-slot geometry. Glyph
  // tracing MUST use the ink extents or every sampled mask is half of one
  // letter plus a sliver of the next. Tesseract symbol boxes lack the channel
  // and pass through unchanged.
  function inkBox(c) {
    if (!c || !Number.isFinite(c.__inkX0) || !Number.isFinite(c.__inkX1)) return c;
    return {
      text: c.text,
      wordStart: c.wordStart,
      x0: c.__inkX0, x1: c.__inkX1,
      y0: Number.isFinite(c.__inkY0) ? c.__inkY0 : c.y0,
      y1: Number.isFinite(c.__inkY1) ? c.__inkY1 : c.y1
    };
  }

  function otsuSplit(img, W, H, bx0, by0, bx1, by1) {
    var x0 = Math.max(0, Math.floor(bx0)), y0 = Math.max(0, Math.floor(by0));
    var x1 = Math.min(W, Math.ceil(bx1)), y1 = Math.min(H, Math.ceil(by1));
    if (x1 <= x0 || y1 <= y0) return null;
    var data = img.data;
    var hist = new Array(256).fill(0);
    var n = 0, x, y, i, L;
    for (y = y0; y < y1; y++) {
      var row = y * W * 4;
      for (x = x0; x < x1; x++) {
        i = row + x * 4;
        L = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
        hist[L]++; n++;
      }
    }
    if (!n) return null;
    var sum = 0, t;
    for (t = 0; t < 256; t++) sum += t * hist[t];
    var sumB = 0, wB = 0, maxVar = -1, thresh = 128;
    for (t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      var wF = n - wB; if (!wF) break;
      sumB += t * hist[t];
      var mB = sumB / wB, mF = (sum - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; thresh = t; }
    }
    var sB = 0, cB = 0, sA = 0, cA = 0;
    for (t = 0; t <= thresh; t++) { sB += t * hist[t]; cB += hist[t]; }
    for (t = thresh + 1; t < 256; t++) { sA += t * hist[t]; cA += hist[t]; }
    var meanBelow = cB ? sB / cB : thresh;
    var meanAbove = cA ? sA / cA : thresh;
    return {
      mid: (meanBelow + meanAbove) / 2,
      inkBelow: cB <= cA, // ink is the minority cluster
      contrast: meanAbove - meanBelow
    };
  }

  // Binary ink mask for one symbol box (small padding), with connected
  // components that don't touch the tight symbol box removed (neighbour glyph
  // bleed inside the padded crop). `neighbors` are the adjacent symbols' tight
  // boxes: ink inside a neighbour's own box is ATTRIBUTED TO THE NEIGHBOUR, so
  // an oversized/overlapping tesseract box (a '9' box spanning "89", a '.' box
  // swallowing the previous letter) doesn't fuse two characters into one glyph.
  function extractGlyphMask(img, W, H, box, split, neighbors) {
    // Generous pad: a slightly-offset symbol box must not slice the glyph's
    // edge off (the connected component keeps its full ink inside the crop).
    var pad = Math.max(2, Math.round((box.y1 - box.y0) * 0.12));
    var x0 = Math.max(0, Math.floor(box.x0) - pad);
    var y0 = Math.max(0, Math.floor(box.y0) - pad);
    var x1 = Math.min(W, Math.ceil(box.x1) + pad);
    var y1 = Math.min(H, Math.ceil(box.y1) + pad);
    var mw = x1 - x0, mh = y1 - y0;
    if (mw <= 0 || mh <= 0 || mw * mh > 400000) return null;
    var data = img.data;
    var mask = new Uint8Array(mw * mh);
    // Signed "inkness" field (positive inside ink, negative outside). Keeping
    // the grayscale distance from the threshold preserves the scan's anti-
    // aliasing, which the sub-pixel upsampler uses to place outline edges
    // BETWEEN pixels — much sharper than tracing the binary staircase.
    var field = new Float32Array(mw * mh);
    var x, y, i, L;
    for (y = y0; y < y1; y++) {
      var row = y * W * 4;
      for (x = x0; x < x1; x++) {
        i = row + x * 4;
        L = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        var v = split.inkBelow ? (split.mid - L) : (L - split.mid);
        field[(y - y0) * mw + (x - x0)] = v;
        if (v > 0) mask[(y - y0) * mw + (x - x0)] = 1;
      }
    }
    // Connected components (4-neighbour); keep only those whose INK sits
    // mostly inside the TIGHT symbol box — a kerned neighbour letter's stem
    // caught by the padding has nearly all its ink in the margin.
    var tx0 = Math.floor(box.x0) - x0, ty0 = Math.floor(box.y0) - y0;
    var tx1 = Math.ceil(box.x1) - x0, ty1 = Math.ceil(box.y1) - y0;
    // Neighbour tight boxes in mask coordinates. A pixel that lies in BOTH our
    // box and a neighbour's is attributed to the box whose centre is closer —
    // exclusive subtraction would strip a glyph whose own box is largely
    // covered by oversized neighbour boxes.
    var nbs = (neighbors || []).filter(Boolean).map(function (nb) {
      return {
        x0: Math.floor(nb.x0) - x0, y0: Math.floor(nb.y0) - y0,
        x1: Math.ceil(nb.x1) - x0, y1: Math.ceil(nb.y1) - y0,
        cx: ((nb.x0 + nb.x1) / 2) - x0, cy: ((nb.y0 + nb.y1) / 2) - y0
      };
    });
    var ourCx = (tx0 + tx1) / 2, ourCy = (ty0 + ty1) / 2;
    var claimedByNeighbor = function (qx, qy) {
      if (!nbs.length) return false;
      var dOurs = (qx - ourCx) * (qx - ourCx) + (qy - ourCy) * (qy - ourCy);
      for (var ni = 0; ni < nbs.length; ni++) {
        var nb = nbs[ni];
        if (qx < nb.x0 || qx >= nb.x1 || qy < nb.y0 || qy >= nb.y1) continue;
        var dNb = (qx - nb.cx) * (qx - nb.cx) + (qy - nb.cy) * (qy - nb.cy);
        if (dNb < dOurs) return true;
      }
      return false;
    };
    var labels = new Int32Array(mw * mh);
    var next = 0;
    var stack = [];
    var comps = [];
    for (var p = 0; p < mask.length; p++) {
      if (!mask[p] || labels[p]) continue;
      next++;
      var comp = { id: next, minX: mw, minY: mh, maxX: -1, maxY: -1, area: 0, inBox: 0 };
      stack.length = 0; stack.push(p); labels[p] = next;
      while (stack.length) {
        var q = stack.pop();
        var qx = q % mw, qy = (q / mw) | 0;
        comp.area++;
        // "Ours" = inside our tight box and not claimed by a closer neighbour.
        if (qx >= tx0 && qx < tx1 && qy >= ty0 && qy < ty1 && !claimedByNeighbor(qx, qy)) comp.inBox++;
        if (qx < comp.minX) comp.minX = qx;
        if (qx > comp.maxX) comp.maxX = qx;
        if (qy < comp.minY) comp.minY = qy;
        if (qy > comp.maxY) comp.maxY = qy;
        if (qx > 0 && mask[q - 1] && !labels[q - 1]) { labels[q - 1] = next; stack.push(q - 1); }
        if (qx < mw - 1 && mask[q + 1] && !labels[q + 1]) { labels[q + 1] = next; stack.push(q + 1); }
        if (qy > 0 && mask[q - mw] && !labels[q - mw]) { labels[q - mw] = next; stack.push(q - mw); }
        if (qy < mh - 1 && mask[q + mw] && !labels[q + mw]) { labels[q + mw] = next; stack.push(q + mw); }
      }
      comps.push(comp);
    }
    if (!comps.length) return null;
    // Core component = the one whose ink is most FULLY claimed by our box
    // (fraction, not absolute count — a big neighbour letter half-inside an
    // oversized box has more claimed pixels than a small true glyph like '.'
    // but a low fraction). Other components are kept if they're clearly ours
    // (mostly-claimed ink) or if they overlap the core in x — multi-part
    // glyphs (i/j dots, accents, a JPEG-split stroke) stack vertically over
    // the core, while a neighbouring letter's ink sits x-disjoint beside it.
    var core = null, coreFrac = -1;
    comps.forEach(function (c) {
      if (c.area < 4 || !c.inBox) return;
      var f = c.inBox / c.area;
      if (f > coreFrac + 1e-9 || (Math.abs(f - coreFrac) < 1e-9 && (!core || c.inBox > core.inBox))) {
        core = c; coreFrac = f;
      }
    });
    if (!core || !core.inBox) return null;
    // Core mostly claimed by neighbours => the box's ink is FUSED with an
    // adjacent letter into one connected blob (scan blur bridging a tight
    // pair, "g."/"y." with a JPEG bridge). Cutting it would mutilate the
    // glyph; skip the sample instead.
    if (coreFrac < 0.6) return null;
    var keep = new Set();
    var contaminated = false;
    comps.forEach(function (c) {
      if (c.area < 2) return;                    // speckle noise
      if (c === core) { keep.add(c.id); return; }
      var ov = Math.min(c.maxX, core.maxX) - Math.max(c.minX, core.minX) + 1;
      var minW = Math.min(c.maxX - c.minX, core.maxX - core.minX) + 1;
      var xOverlapsCore = ov >= Math.max(2, minW * 0.35);
      var frac = c.inBox / c.area;
      // Stacked parts of the same glyph (i/j dots, accents, split strokes)
      // overlap the core in x; x-disjoint ink is only ours when its claim is
      // unequivocal (a second quote of '"') AND commensurate with the core —
      // a big letter beside a tiny dot is the swallowed-neighbour pattern
      // (tesseract '.'-boxes shifted onto "y.") even when fully in the box.
      if (xOverlapsCore) { keep.add(c.id); return; }
      if (frac >= 0.8) {
        var ratio = Math.max(c.area, core.area) / Math.max(1, Math.min(c.area, core.area));
        if (ratio < 4) { keep.add(c.id); return; }
        contaminated = true;
        return;
      }
      // Sizeable x-disjoint ink with an ambiguous claim: tesseract's boxes
      // over/under-cover so badly here that we can't tell whose ink this is
      // ('.'-boxes swallowing the previous letter, '7'/'8' boxes overlapping).
      // Keeping it risks a fused letterform, dropping it risks a mutilated
      // one — reject the sample and let a cleaner occurrence win.
      if (frac >= 0.12 && c.area >= core.area * 0.25) contaminated = true;
    });
    if (contaminated) return null;
    if (!keep.size) return null;
    var inkX0 = mw, inkY0 = mh, inkX1 = -1, inkY1 = -1, area = 0;
    for (p = 0; p < mask.length; p++) {
      if (!labels[p] || !keep.has(labels[p])) {
        // Dropped component (neighbour bleed / speckle): force its field
        // negative so the sub-pixel upsampler doesn't resurrect it.
        if (mask[p]) field[p] = -8;
        mask[p] = 0;
        continue;
      }
      var px = p % mw, py = (p / mw) | 0;
      area++;
      if (px < inkX0) inkX0 = px;
      if (px > inkX1) inkX1 = px;
      if (py < inkY0) inkY0 = py;
      if (py > inkY1) inkY1 = py;
    }
    if (inkX1 < 0 || area < 3) return null;
    // Fused-glyph rejection: when two letters' ink physically TOUCHES (tight
    // kerning + scan blur), dropping the neighbour's component cuts through
    // the shared strokes and leaves a mutilated glyph. A long contact seam
    // between kept ink and dropped ink is the fingerprint — skip the sample
    // (missing one sample is harmless; a wrong letterform is not).
    var dropped = new Uint8Array(mw * mh);
    for (p = 0; p < mask.length; p++) {
      if (labels[p] && !keep.has(labels[p])) dropped[p] = 1;
    }
    var seam = 0;
    for (p = 0; p < mask.length; p++) {
      if (!mask[p]) continue;
      var sx2 = p % mw, sy2 = (p / mw) | 0;
      if ((sx2 > 0 && dropped[p - 1]) || (sx2 < mw - 1 && dropped[p + 1]) ||
          (sy2 > 0 && dropped[p - mw]) || (sy2 < mh - 1 && dropped[p + mw])) seam++;
    }
    if (seam > (inkY1 - inkY0 + 1) * 0.18) return null;
    // Edge softness: how wide the scan's anti-alias ramp is around this glyph
    // (gray pixels per boundary pixel). Drives the display blur that makes
    // revealed text sit in the scan instead of looking laser-crisp on it.
    var grayCount = 0, boundaryCount = 0;
    var grayBand = Math.max(4, split.contrast * 0.3);
    for (p = 0; p < mask.length; p++) {
      var gx2 = p % mw, gy3 = (p / mw) | 0;
      if (Math.abs(field[p]) < grayBand) grayCount++;
      if (!mask[p]) continue;
      if ((gx2 > 0 && !mask[p - 1]) || (gx2 < mw - 1 && !mask[p + 1]) ||
          (gy3 > 0 && !mask[p - mw]) || (gy3 < mh - 1 && !mask[p + mw])) boundaryCount++;
    }
    return {
      mask: mask, field: field, mw: mw, mh: mh,
      softness: boundaryCount ? grayCount / boundaryCount : 0,
      contrast: split.contrast,
      ox: x0, oy: y0,                       // mask origin in canvas px
      inkX0: inkX0, inkY0: inkY0, inkX1: inkX1, inkY1: inkY1,
      area: area,
      __debug: {
        coreFrac: coreFrac, seam: seam,
        comps: comps.map(function (c) {
          return { area: c.area, inBox: c.inBox, x: c.minX + "-" + c.maxX, y: c.minY + "-" + c.maxY, kept: keep.has(c.id) };
        })
      }
    };
  }

  // Upsample the signed inkness field to S× resolution with bilinear
  // interpolation and re-threshold at zero. The binary boundary of the result
  // follows the scan's anti-aliased edge with sub-pixel accuracy (the crack
  // tracer then works on a grid S times finer than the source pixels).
  function upsampleMask(sample, S, edgeLevel) {
    var mw = sample.mw, mh = sample.mh, field = sample.field;
    edgeLevel = Number(edgeLevel) || 0;
    var mw2 = mw * S, mh2 = mh * S;
    var mask2 = new Uint8Array(mw2 * mh2);
    var sampleField = function (fx, fy) {
      // field values live at pixel centers (x+0.5, y+0.5)
      var gx = Math.min(Math.max(fx - 0.5, 0), mw - 1);
      var gy = Math.min(Math.max(fy - 0.5, 0), mh - 1);
      var x0 = Math.floor(gx), y0 = Math.floor(gy);
      var x1 = Math.min(x0 + 1, mw - 1), y1 = Math.min(y0 + 1, mh - 1);
      var tx = gx - x0, ty = gy - y0;
      var a = field[y0 * mw + x0], b = field[y0 * mw + x1];
      var c = field[y1 * mw + x0], d = field[y1 * mw + x1];
      return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
    };
    for (var j = 0; j < mh2; j++) {
      for (var i2 = 0; i2 < mw2; i2++) {
        if (sampleField((i2 + 0.5) / S, (j + 0.5) / S) > edgeLevel) mask2[j * mw2 + i2] = 1;
      }
    }
    return { mask: mask2, mw: mw2, mh: mh2 };
  }

  // ── contour tracing ───────────────────────────────────────────────────────

  // Trace the ink/background boundary of a binary mask into closed polygons.
  // Directed "crack" edges are emitted along pixel borders with ink on the
  // right of the travel direction, then chained preferring right turns (keeps
  // diagonally-touching regions as separate loops). Outer boundaries come out
  // clockwise in image coords (y down); after the y-flip into font space that
  // is exactly TrueType's outer winding, with holes automatically opposite.
  function traceContours(mask, mw, mh) {
    var stride = mw + 1;
    // out[vertexKey] = array of packed target vertex keys
    var out = new Map();
    var addEdge = function (ax, ay, bx, by) {
      var k = ay * stride + ax;
      var arr = out.get(k);
      if (!arr) { arr = []; out.set(k, arr); }
      arr.push(by * stride + bx);
    };
    var at = function (x, y) {
      return x >= 0 && x < mw && y >= 0 && y < mh && mask[y * mw + x];
    };
    for (var y = 0; y < mh; y++) {
      for (var x = 0; x < mw; x++) {
        if (!mask[y * mw + x]) continue;
        if (!at(x, y - 1)) addEdge(x, y, x + 1, y);         // top side, ->
        if (!at(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1); // right side, v
        if (!at(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1); // bottom side, <-
        if (!at(x - 1, y)) addEdge(x, y + 1, x, y);         // left side, ^
      }
    }
    var contours = [];
    out.forEach(function (targets, startKey) {
      while (targets.length) {
        var contour = [];
        var curKey = startKey;
        var target = targets.pop();
        var guard = mw * mh * 4 + 8;
        while (guard-- > 0) {
          var cx = curKey % stride, cy = (curKey / stride) | 0;
          var nx = target % stride, ny = (target / stride) | 0;
          contour.push({ x: cx, y: cy });
          if (target === startKey && contour.length > 1) break;
          // choose next edge from `target`, preferring the RIGHT turn relative
          // to the incoming direction (screen coords, y down: right = cw).
          var nextArr = out.get(target);
          if (!nextArr || !nextArr.length) break; // open chain (shouldn't happen)
          var dx = nx - cx, dy = ny - cy;
          var prefer = [
            (ny + dx) * stride + (nx - dy),  // right turn: (-dy, dx)
            (ny + dy) * stride + (nx + dx),  // straight
            (ny - dx) * stride + (nx + dy)   // left turn: (dy, -dx)
          ];
          var nextTarget = -1, idx = -1;
          for (var pi = 0; pi < 3 && idx < 0; pi++) {
            idx = nextArr.indexOf(prefer[pi]);
            if (idx >= 0) nextTarget = prefer[pi];
          }
          if (idx < 0) { nextTarget = nextArr[nextArr.length - 1]; idx = nextArr.length - 1; }
          nextArr.splice(idx, 1);
          curKey = target;
          target = nextTarget;
        }
        if (contour.length >= 4) contours.push(contour);
      }
    });
    return contours;
  }

  // ── smoothing / simplification ────────────────────────────────────────────

  // Chaikin corner cutting that PRESERVES real corners (sharp turns whose
  // adjacent segments are long enough to be structure, not staircase noise).
  // Uniform Chaikin rounds every stem/serif tip into mush; keeping detected
  // corners exact is what makes the traced glyphs look sharp.
  function chaikinClosed(pts, S) {
    var n = pts.length;
    if (n < 4) return pts.slice();
    var minSeg = 1.1 * (S || 1);
    var isCorner = new Array(n);
    for (var i = 0; i < n; i++) {
      var a = pts[(i + n - 1) % n], b = pts[i], c = pts[(i + 1) % n];
      var v1x = b.x - a.x, v1y = b.y - a.y, v2x = c.x - b.x, v2y = c.y - b.y;
      var l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
      if (!l1 || !l2 || Math.min(l1, l2) <= minSeg) { isCorner[i] = false; continue; }
      var cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
      isCorner[i] = cos < 0.45; // turn sharper than ~63°
    }
    var out = [];
    for (i = 0; i < n; i++) {
      var p = pts[i], q = pts[(i + 1) % n];
      if (isCorner[i]) out.push({ x: p.x, y: p.y });
      out.push({ x: p.x * 0.75 + q.x * 0.25, y: p.y * 0.75 + q.y * 0.25 });
      out.push({ x: p.x * 0.25 + q.x * 0.75, y: p.y * 0.25 + q.y * 0.75 });
    }
    return out;
  }

  // Visvalingam: repeatedly drop the vertex forming the smallest triangle with
  // its neighbours, until every remaining vertex matters more than epsArea
  // (px²) or the point budget is met. O(n²) worst case but n is small.
  function simplifyClosed(pts, epsArea, maxPoints) {
    var p = pts.slice();
    var triArea = function (a, b, c) {
      return Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2;
    };
    while (p.length > 3) {
      var minA = Infinity, minI = -1;
      for (var i = 0; i < p.length; i++) {
        var a = p[(i + p.length - 1) % p.length], b = p[i], c = p[(i + 1) % p.length];
        var ar = triArea(a, b, c);
        if (ar < minA) { minA = ar; minI = i; }
      }
      if (minA > epsArea && p.length <= maxPoints) break;
      if (minA > epsArea * 4) break; // hard stop: don't butcher shape for budget
      p.splice(minI, 1);
    }
    return p;
  }

  // pts are in UPSAMPLED grid coords (S× the mask pixels); divide back to
  // source pixels, then map into font units against the line baseline.
  function contourToFontUnits(pts, sample, u, lsbU, baselineY, S) {
    var inv = 1 / (S || 1);
    return pts.map(function (pt) {
      return {
        x: Math.round((pt.x * inv - sample.inkX0) * u + lsbU),
        y: Math.round((baselineY - (sample.oy + pt.y * inv)) * u)
      };
    });
  }

  // ── aggregation helpers ───────────────────────────────────────────────────

  function median(arr) {
    if (!arr.length) return null;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // Normalize a sample's ink bbox onto a small fixed grid for shape
  // comparison — ASPECT-PRESERVING (uniform scale by the larger dimension,
  // centered). Stretching to a square hid exactly what separates typefaces
  // (letter proportions), making a Courier line look more like a Georgia line
  // than like another Courier line.
  function shapeGrid(sample, N) {
    var g = new Uint8Array(N * N);
    var w = sample.inkX1 - sample.inkX0 + 1;
    var h = sample.inkY1 - sample.inkY0 + 1;
    if (w <= 0 || h <= 0) return g;
    var scale = Math.max(w, h) / N;         // source px per grid cell
    var offX = (N - w / scale) / 2;
    var offY = (N - h / scale) / 2;
    for (var gy = 0; gy < N; gy++) {
      var sy = sample.inkY0 + Math.floor((gy - offY + 0.5) * scale);
      if (sy < sample.inkY0 || sy > sample.inkY1) continue;
      for (var gx = 0; gx < N; gx++) {
        var sx = sample.inkX0 + Math.floor((gx - offX + 0.5) * scale);
        if (sx < sample.inkX0 || sx > sample.inkX1) continue;
        if (sample.mask[sy * sample.mw + sx]) g[gy * N + gx] = 1;
      }
    }
    return g;
  }

  function gridIoU(a, b) {
    var inter = 0, uni = 0;
    for (var i = 0; i < a.length; i++) {
      if (a[i] && b[i]) inter++;
      if (a[i] || b[i]) uni++;
    }
    return uni ? inter / uni : 0;
  }

  // Approximate stroke width from a binary sample, normalized by its ink
  // height.  Area/perimeter is deliberately used instead of a skeleton: it is
  // cheap, stable on small scanned glyphs, and catches the common bad sample
  // where JPEG bloom makes one letter much heavier than all of its siblings.
  function normalizedStroke(sample) {
    var boundary = 0;
    for (var p = 0; p < sample.mask.length; p++) {
      if (!sample.mask[p]) continue;
      var x = p % sample.mw, y = (p / sample.mw) | 0;
      if ((x === 0 || !sample.mask[p - 1]) ||
          (x === sample.mw - 1 || !sample.mask[p + 1]) ||
          (y === 0 || !sample.mask[p - sample.mw]) ||
          (y === sample.mh - 1 || !sample.mask[p + sample.mw])) boundary++;
    }
    var h = sample.inkY1 - sample.inkY0 + 1;
    return boundary && h > 0 ? (2 * sample.area / boundary) / h : 0;
  }

  // Align several occurrences of the same recognized character by their ink
  // boxes and average their signed edge fields. This is a true scan-derived
  // multi-layer glyph: stable strokes survive across samples, while dust,
  // JPEG bloom and a malformed serif from any one occurrence cancel out.
  function consensusSample(best, candidates) {
    if (!best || !Array.isArray(candidates) || candidates.length < 3) return best;
    var refGrid = shapeGrid(best, 24);
    var agreeing = candidates.filter(function (s) {
      return gridIoU(refGrid, shapeGrid(s, 24)) >= 0.56;
    });
    if (agreeing.length < 3) return best;
    var out = Object.assign({}, best);
    out.field = new Float32Array(best.mw * best.mh);
    out.mask = new Uint8Array(best.mw * best.mh);
    var bw = best.inkX1 - best.inkX0 + 1, bh = best.inkY1 - best.inkY0 + 1;
    var contrast = median(agreeing.map(function (s) { return Number(s.contrast) || 1; })) || 1;
    var bilinear = function (s, fx, fy) {
      var x0 = Math.max(0, Math.min(s.mw - 1, Math.floor(fx)));
      var y0 = Math.max(0, Math.min(s.mh - 1, Math.floor(fy)));
      var x1 = Math.min(s.mw - 1, x0 + 1), y1 = Math.min(s.mh - 1, y0 + 1);
      var tx = Math.max(0, Math.min(1, fx - x0)), ty = Math.max(0, Math.min(1, fy - y0));
      var a = s.field[y0 * s.mw + x0], b = s.field[y0 * s.mw + x1];
      var c = s.field[y1 * s.mw + x0], d = s.field[y1 * s.mw + x1];
      return ((a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty) /
        Math.max(1, Number(s.contrast) || 1);
    };
    out.field.fill(-contrast);
    var area = 0;
    for (var y = best.inkY0; y <= best.inkY1; y++) {
      var ny = (y - best.inkY0 + 0.5) / bh;
      for (var x = best.inkX0; x <= best.inkX1; x++) {
        var nx = (x - best.inkX0 + 0.5) / bw;
        var sum = 0;
        agreeing.forEach(function (s) {
          var sw = s.inkX1 - s.inkX0 + 1, sh = s.inkY1 - s.inkY0 + 1;
          sum += bilinear(s, s.inkX0 + nx * sw - 0.5, s.inkY0 + ny * sh - 0.5);
        });
        var p = y * best.mw + x;
        out.field[p] = (sum / agreeing.length) * contrast;
        if (out.field[p] > 0) { out.mask[p] = 1; area++; }
      }
    }
    // A consensus that destroyed most of the glyph indicates bad alignment;
    // retain the medoid rather than emitting a damaged character.
    if (area < best.area * 0.55) return best;
    out.area = area;
    out.contrast = contrast;
    out.softness = median(agreeing.map(function (s) { return Number(s.softness) || 0; })) || best.softness;
    return out;
  }

  function singleCodePoint(text) {
    var a = Array.from(String(text || ""));
    if (a.length !== 1) return null;
    var cp = a[0].codePointAt(0);
    if (!Number.isInteger(cp) || cp <= 32 || (cp >= 0xD800 && cp <= 0xDFFF)) return null;
    return cp;
  }

  // ── main build ────────────────────────────────────────────────────────────

  var fontSeq = 0;

  // Build ONE font from the given subset of lines (a style cluster — see
  // buildFromRecognition below for how pages with several typefaces are
  // split into clusters first).
  function buildSingleFontForLines(img, W, H, lines, buildTTF) {
    var t0 = (typeof performance !== "undefined" ? performance.now() : Date.now());
    if (!Array.isArray(lines) || !lines.length) return null;

    var samplesByChar = new Map(); // char -> [sample]
    var letterGapsU = [];          // (next.x0 - cur.x1) * u over letter pairs
    var wordGapsU = [];            // over word pairs
    var advanceDeltas = new Map(); // char -> [(next.x0 - cur.x0) * u]
    var pairObs = [];              // {a, b, d} ink-x0 deltas over letter pairs
    var wordObs = [];              // {a, b, d} ink-x0 deltas across ONE space
    var totalChars = 0;

    lines.forEach(function (ln) {
      if (!ln || !Array.isArray(ln.chars) || !ln.chars.length) return;
      var fontHeightPx = Number(ln.fontHeight) || (ln.y1 - ln.y0);
      if (!(fontHeightPx > 3)) return;
      var u = UPEM / fontHeightPx;
      var baselineY = ln.baselineY != null ? ln.baselineY : ln.y1;
      // Line-local threshold: pad the line box slightly for stable statistics.
      var split = otsuSplit(img, W, H, ln.x0 - 2, ln.y0 - 2, ln.x1 + 2, ln.y1 + 2);
      if (!split || split.contrast < 24) return; // too flat to separate ink
      var chars = ln.chars.map(inkBox);
      for (var i = 0; i < chars.length; i++) {
        var c = chars[i];
        var cp = singleCodePoint(c.text);
        totalChars++;
        if (cp == null) continue;
        // Skip absurd symbol boxes (recognition noise over images/rules) — a
        // real letter never dwarfs its own line height.
        if ((c.x1 - c.x0) > fontHeightPx * 4 || (c.y1 - c.y0) > fontHeightPx * 2.5) continue;
        var chKey = Array.from(String(c.text))[0];
        var list = samplesByChar.get(chKey);
        if (!list) { list = []; samplesByChar.set(chKey, list); }
        // Cap stored masks per char (memory/CPU on dense pages); pair
        // statistics below still use every occurrence.
        var sample = null;
        if (list.length < 15) {
          sample = extractGlyphMask(img, W, H, c, split, [chars[i - 1], chars[i + 1]]);
          if (sample) {
            sample.char = chKey;
            sample.u = u;
            sample.baselineY = baselineY;
            sample.symX0 = c.x0;
            list.push(sample);
          }
        }
        // Pair statistics with the next symbol on the same line.
        if (i + 1 < chars.length) {
          var nxt = chars[i + 1];
          var gap = nxt.x0 - c.x1;
          if (gap > -fontHeightPx * 0.1 && gap < fontHeightPx * 2) {
            // Word boundaries come from tesseract's own word segmentation
            // (wordStart on the first symbol of each word); a word-final
            // letter's x-delta includes the space and must NOT feed its
            // advance. Geometric threshold only as a legacy fallback.
            var isWordGap = typeof nxt.wordStart === "boolean"
              ? nxt.wordStart
              : gap > fontHeightPx * 0.34;
            var nxtChar = singleCodePoint(nxt.text) != null ? Array.from(String(nxt.text))[0] : null;
            if (isWordGap) {
              wordGapsU.push(gap * u);
              if (nxtChar) wordObs.push({ a: chKey, b: nxtChar, d: (nxt.x0 - c.x0) * u });
            } else {
              letterGapsU.push(Math.max(0, gap) * u);
              var deltas = advanceDeltas.get(chKey);
              if (!deltas) { deltas = []; advanceDeltas.set(chKey, deltas); }
              deltas.push((nxt.x0 - c.x0) * u);
              if (nxtChar) pairObs.push({ a: chKey, b: nxtChar, d: (nxt.x0 - c.x0) * u });
            }
          }
        }
      }
    });

    if (!samplesByChar.size) return null;

    // Style-level stroke norm. Individual letters naturally have different
    // shapes, but area/perimeter normalized by height is stable enough across
    // alphabetic glyphs to identify samples whose scan bloom is conspicuously
    // heavier than the rest of this typeface.
    var styleStrokes = [];
    samplesByChar.forEach(function (sampleList, sampleChar) {
      if (!/^[A-Za-z0-9]$/.test(sampleChar)) return;
      sampleList.forEach(function (sample) {
        var sw = normalizedStroke(sample);
        if (sw > 0) styleStrokes.push(sw);
      });
    });
    var styleStroke = median(styleStrokes) || 0;

    // Constant left side bearing = half the median inter-letter ink gap.
    var halfGapU = median(letterGapsU);
    halfGapU = halfGapU != null ? Math.max(0, Math.min(140, halfGapU / 2)) : 40;
    // Space advance: word gap = rsb + space + lsb ≈ space + 2*halfGap.
    var spaceU = median(wordGapsU);
    spaceU = spaceU != null ? Math.max(150, Math.min(700, spaceU - 2 * halfGapU)) : 278;

    // Pick one representative sample per char + compute its advance.
    var glyphs = []; // {char, cp, path, advance}
    samplesByChar.forEach(function (list, ch) {
      if (!list.length) return; // every sample was rejected as contaminated
      // Baseline sanity: a no-descender letter/digit's ink must END on its
      // line's baseline. A sample whose bottom sits far off (≳7% em) is a
      // damaged crop — cut ink, fused neighbour, wrong row — and if it wins
      // the consensus that glyph JUMPS above/below the line everywhere the
      // font is used. Drop such samples while clean ones exist.
      if (/^[A-Za-z0-9]$/.test(ch) && !/^[gjpqyQ]$/.test(ch)) {
        var baseOk = list.filter(function (s) {
          var botU = (s.baselineY - (s.oy + s.inkY1 + 1)) * s.u;
          return botU > -75 && botU < 90;
        });
        if (baseOk.length) list = baseOk;
      }
      // Size-normalized (em) ink dimensions for outlier rejection. Tesseract
      // symbol boxes are occasionally plain WRONG (an 'e' box sitting on the
      // neighbouring 't', merged two-letter crops), so size filtering alone
      // isn't enough — see the shape consensus below.
      var emH = list.map(function (s) { return (s.inkY1 - s.inkY0 + 1) * s.u; });
      var emW = list.map(function (s) { return (s.inkX1 - s.inkX0 + 1) * s.u; });
      var strokes = list.map(normalizedStroke);
      var mH = median(emH), mW = median(emW);
      var mStroke = median(strokes.filter(function (v) { return v > 0; })) || 0;
      var ok = list.filter(function (s, i) {
        if (list.length < 3) return true;
        var strokeOk = !mStroke || !strokes[i] ||
          Math.abs(strokes[i] - mStroke) <= Math.max(0.025, mStroke * 0.28);
        return Math.abs(emH[i] - mH) <= Math.max(45, mH * 0.16) &&
               Math.abs(emW[i] - mW) <= Math.max(45, mW * 0.20) &&
               strokeOk;
      });
      if (!ok.length) ok = list;
      var best;
      if (ok.length >= 3) {
        // Shape consensus: among the candidates nearest the median size, pick
        // the MEDOID (max mean IoU against the others on a normalized grid).
        // A mislabeled crop disagrees with the majority and never wins.
        var scored = ok.map(function (s, i2) {
          return { s: s, d: Math.abs((s.inkY1 - s.inkY0 + 1) * s.u - mH) + Math.abs((s.inkX1 - s.inkX0 + 1) * s.u - mW) };
        }).sort(function (a, b) { return a.d - b.d; }).slice(0, 12);
        var grids = scored.map(function (e) { return shapeGrid(e.s, 20); });
        var bestScore = -1, medoidIdx = 0;
        for (var a2 = 0; a2 < scored.length; a2++) {
          var acc = 0;
          for (var b2 = 0; b2 < scored.length; b2++) {
            if (a2 !== b2) acc += gridIoU(grids[a2], grids[b2]);
          }
          var mean = acc / Math.max(1, scored.length - 1);
          if (mean > bestScore) { bestScore = mean; medoidIdx = a2; }
        }
        // The medoid establishes the TRUE shape; then take a clean,
        // higher-resolution sample that agrees STRONGLY with it.  The old
        // 0.55 IoU gate occasionally promoted a large display-size glyph with
        // different optical proportions into a body face.  That made a font
        // assembled from individually plausible letters feel incoherent.
        best = scored[medoidIdx].s;
        var bestH = best.inkY1 - best.inkY0;
        for (var c2 = 0; c2 < scored.length; c2++) {
          if (c2 === medoidIdx) continue;
          var candH = scored[c2].s.inkY1 - scored[c2].s.inkY0;
          var strokeA = normalizedStroke(scored[c2].s);
          var strokeB = normalizedStroke(scored[medoidIdx].s);
          var strokeDelta = Math.max(strokeA, strokeB) > 0
            ? Math.abs(strokeA - strokeB) / Math.max(strokeA, strokeB) : 0;
          if (candH > bestH && gridIoU(grids[c2], grids[medoidIdx]) >= 0.68 && strokeDelta <= 0.24) {
            best = scored[c2].s; bestH = candH;
          }
        }
      } else {
        // Too few samples for consensus: take the one closest to median size.
        best = ok.reduce(function (a, b) {
          var da = Math.abs((a.inkY1 - a.inkY0 + 1) * a.u - mH);
          var db = Math.abs((b.inkY1 - b.inkY0 + 1) * b.u - mH);
          return db < da ? b : a;
        });
      }
      best = consensusSample(best, ok);
      var u = best.u;
      // Sub-pixel sharpening: trace on a 2× grid through the bilinearly
      // interpolated inkness field, so edges land where the scan's anti-
      // aliasing says they are, not on the pixel staircase.
      // Larger samples (big headings recovered by the second OCR pass) carry
      // real curve detail — trace them on a finer grid with a bigger point
      // budget instead of collapsing them to the body-text budget.
      var bigSample = Math.max(best.inkX1 - best.inkX0, best.inkY1 - best.inkY0) >= 48;
      var S = bigSample ? 4 : 3;
      // Trace slightly INSIDE the scan's midpoint edge. The visible overlay is
      // blurred afterward to restore the raster AA ramp; tracing at the old
      // midpoint and then blurring counted that fringe twice, making rebuilt
      // text much bolder than untouched scan text. Add a small per-glyph
      // correction when a sample's measured stroke is heavier than its face.
      var bestStroke = normalizedStroke(best);
      var strokeDelta = styleStroke > 0 && bestStroke > 0
        ? (bestStroke - styleStroke) / styleStroke : 0;
      var insetBase = typeof window !== "undefined" && Number.isFinite(Number(window.__KEYPDF_OCR_EDGE_INSET))
        ? Number(window.__KEYPDF_OCR_EDGE_INSET) : 0;
      var insetGain = typeof window !== "undefined" && Number.isFinite(Number(window.__KEYPDF_OCR_EDGE_GAIN))
        ? Number(window.__KEYPDF_OCR_EDGE_GAIN) : 0;
      var insetFrac = insetBase + Math.max(-0.01, Math.min(0.025, strokeDelta * insetGain));
      var edgeLevel = (Number(best.contrast) || 0) * insetFrac;
      var up = upsampleMask(best, S, edgeLevel);
      var raw = traceContours(up.mask, up.mw, up.mh);
      if (!raw.length) return;
      // Smooth in UPSAMPLED-pixel space (area thresholds scale with S²), then
      // map to font units. Two Chaikin passes (corners preserved) — one pass
      // left visible staircase facets that read as "way too sharp" pixel art
      // next to the anti-aliased scan.
      var contours = [];
      var finalBudget = bigSample ? 260 : 150;
      raw.forEach(function (pts) {
        var p = simplifyClosed(pts, 0.6 * S * S, 480);  // strip staircase jags
        p = chaikinClosed(p, S);                         // soften, keep true corners
        p = simplifyClosed(p, 0.22 * S * S, 420);
        p = chaikinClosed(p, S);
        p = simplifyClosed(p, 0.3 * S * S, finalBudget); // collapse the doubled points
        if (p.length < 3) return;
        // lsb 0 here — the per-char side bearing from the least-squares fit
        // below is applied as an x-shift when the records are built.
        contours.push(contourToFontUnits(p, best, u, 0, best.baselineY, S));
      });
      if (!contours.length) return;
      var deltas = advanceDeltas.get(ch) || [];
      var advance = median(deltas);
      var inkWU = (best.inkX1 - best.inkX0 + 1) * u;
      if (advance == null || advance < inkWU * 0.55 || advance > inkWU * 3.5 + 2 * halfGapU) {
        advance = inkWU + 2 * halfGapU;
      }
      var cp = singleCodePoint(ch);
      if (cp == null) return;
      // Baseline snap: each glyph's vertical position came from ITS sample
      // line's tesseract baseline, which jitters a pixel or two — at ~30
      // units/px that bounced letters visibly up and down within a word.
      // Letters that sit ON the baseline get their ink bottom snapped to it
      // (round bottoms overshoot slightly, as real type does); descenders and
      // marks that legitimately float (quotes, dashes) are left alone.
      var DESCENDERS = "gjpqyQçµ,;()[]{}@$§/\\|_";
      var ROUND_BOTTOM = "oceasbdu035689OCGSUQ&";
      if (DESCENDERS.indexOf(ch) === -1) {
        var yBottom = Infinity;
        contours.forEach(function (pts) {
          pts.forEach(function (pt) { if (pt.y < yBottom) yBottom = pt.y; });
        });
        if (Number.isFinite(yBottom)) {
          var expected = ROUND_BOTTOM.indexOf(ch) !== -1 ? -8 : 0;
          var shift = expected - yBottom;
          // Big |shift| means this char doesn't sit on the baseline at all
          // (apostrophe, hyphen, superscript) — trust the trace. Alphanumeric
          // samples that far adrift are DAMAGED and are rejected upstream
          // (baseline-sanity filter in the sample picker), so an unconditional
          // snap here isn't needed — and snapping globally broke the overlay
          // fidelity of home-line reveals (trace-faithful offsets self-cancel
          // over the glyph's own scan line).
          if (shift !== 0 && Math.abs(shift) <= 70) {
            contours.forEach(function (pts) {
              pts.forEach(function (pt) { pt.y += shift; });
            });
          }
        }
      }
      glyphs.push({
        char: ch, cp: cp, contours: contours,
        advance: Math.max(1, Math.round(advance)), inkWU: inkWU,
        // AA ramp width as a fraction of the em (softness is in source px;
        // u = units/px, so px * u / 1000upem = em fraction).
        softnessEm: (best.softness || 0) * u / 1000
      });
    });

    if (glyphs.length < 5) {
      console.info("[OcrFontBuilder] too few traceable glyphs (" + glyphs.length + ") — no scan font");
      return null;
    }
    // Class-height normalization: glyphs traced from different LINES can carry
    // slightly different scales (each line's px→unit mapping depends on its own
    // row metrics, which tesseract sometimes mis-reports) — a 'D' then renders
    // smaller than the 'P' beside it. In real type every capital shares the cap
    // height and every x-height letter shares the x-height, so enforce that:
    // scale each glyph (about the baseline) to its class's median ink height.
    var classOf = function (ch) {
      if (/^[A-Z0-9]$/.test(ch)) return "cap";
      if (/^[acemnorsuvwxz]$/.test(ch)) return "xh";
      if (/^[bdfhiklt]$/.test(ch)) return "asc";
      return null;
    };
    var inkTop = function (g) {
      var top = -Infinity;
      g.contours.forEach(function (pts) { pts.forEach(function (pt) { if (pt.y > top) top = pt.y; }); });
      return top;
    };
    var classHeights = { cap: [], xh: [], asc: [] };
    glyphs.forEach(function (g) {
      var cls = classOf(g.char);
      if (!cls) return;
      var t = inkTop(g);
      if (Number.isFinite(t) && t > 50) classHeights[cls].push(t);
    });
    var classMedian = {};
    Object.keys(classHeights).forEach(function (cls) {
      var a = classHeights[cls].slice().sort(function (p, q) { return p - q; });
      classMedian[cls] = a.length >= 3 ? a[a.length >> 1] : null;
    });
    glyphs.forEach(function (g) {
      var cls = classOf(g.char);
      var target = cls && classMedian[cls];
      if (!target) return;
      var t = inkTop(g);
      if (!Number.isFinite(t) || t <= 50) return;
      var s = target / t;
      // A typeface has a shared cap/x/ascender height.  Keeping the scan's
      // former 18% tolerance encoded row-metric jitter as design, producing
      // the ransom-note rhythm visible when a reconstructed word was typed.
      // Preserve small optical overshoot, but regularize perceptible drift.
      if (Math.abs(1 - s) < 0.055 || s < 0.7 || s > 1.4) return;
      g.contours.forEach(function (pts) {
        pts.forEach(function (pt) { pt.x *= s; pt.y *= s; });
      });
      g.advance = Math.max(1, Math.round(g.advance * s));
      g.inkWU = g.inkWU * s;
    });
    // Coverage gate: the font must cover most of what was recognized, or mixed
    // scan-font/fallback words would look worse than a uniform substitute.
    var covered = new Set(glyphs.map(function (g) { return g.char; }));
    var coveredCount = 0, letterCount = 0;
    lines.forEach(function (ln) {
      (ln && ln.chars || []).forEach(function (c) {
        var a = Array.from(String(c.text || ""));
        if (a.length !== 1 || !a[0].trim()) return;
        letterCount++;
        if (covered.has(a[0])) coveredCount++;
      });
    });
    if (letterCount && coveredCount / letterCount < 0.6) {
      console.info("[OcrFontBuilder] coverage too low (" + Math.round(100 * coveredCount / letterCount) +
        "% of recognized letters) — no scan font");
      return null;
    }

    // ── Least-squares metric fit ────────────────────────────────────────────
    // The pen model for an observed ink-x0 delta between adjacent letters is
    //   d(a→b)     = adv(a) + lsb(b) - lsb(a)              (letter pair)
    //   d(a→ ␣ →b) = adv(a) + adv(space) + lsb(b) - lsb(a) (across one space)
    // Solve per-char advances + side bearings (and the space advance) jointly
    // over all observations with a robust SGD sweep — a constant-lsb model
    // accumulates several % of drift along a line, this one doesn't.
    var charIdx = new Map();
    glyphs.forEach(function (g, i2) { charIdx.set(g.char, i2); });
    var advArr = glyphs.map(function (g) { return g.advance; });
    var lsbArr = glyphs.map(function () { return halfGapU; });
    var advSpace = spaceU + 2 * halfGapU; // pen-model space advance
    var priorAdv = advArr.slice();
    var priorSpace = advSpace;
    var epochs = 40;
    for (var ep = 0; ep < epochs; ep++) {
      var lrA = 0.35 * (1 - ep / epochs) + 0.05;
      var lrL = lrA * 0.5;
      var applyObs = function (o, withSpace) {
        var ia = charIdx.get(o.a), ib = charIdx.get(o.b);
        if (ia == null || ib == null) return;
        var pred = advArr[ia] + (withSpace ? advSpace : 0) + lsbArr[ib] - lsbArr[ia];
        var r = o.d - pred;
        if (r > 90) r = 90; else if (r < -90) r = -90; // robust clamp (kerned/odd pairs)
        advArr[ia] += lrA * r;
        if (withSpace) advSpace += lrA * r * 0.7;
        lsbArr[ib] += lrL * r * 0.5;
        lsbArr[ia] -= lrL * r * 0.5;
      };
      pairObs.forEach(function (o) { applyObs(o, false); });
      wordObs.forEach(function (o) { applyObs(o, true); });
      // The metric system is underdetermined (advance and the two bearings can
      // trade the same error).  Pull it gently toward the observed ink-width
      // priors every epoch. Without this regularizer sparse pairs overfit and
      // produce alternating tight/loose side bearings that no real typeface
      // designer would choose. Word-level width correction still pins rebuilt
      // text to the exact scanned extent.
      for (var gi = 0; gi < lsbArr.length; gi++) {
        advArr[gi] = advArr[gi] * 0.94 + priorAdv[gi] * 0.06;
        lsbArr[gi] = lsbArr[gi] * 0.86 + halfGapU * 0.14;
        if (lsbArr[gi] < -60) lsbArr[gi] = -60;
        if (lsbArr[gi] > 220) lsbArr[gi] = 220;
      }
      advSpace = advSpace * 0.96 + priorSpace * 0.04;
    }
    glyphs.forEach(function (g, i3) {
      var adv = advArr[i3];
      // Sanity clamp against the glyph's own ink width.
      if (!(adv > g.inkWU * 0.5) || !(adv < g.inkWU * 3.5 + 240)) adv = g.advance;
      g.advance = Math.max(1, Math.round(adv));
      g.lsb = Math.round(lsbArr[i3]);
    });
    var spaceAdvance = Math.round(Math.max(120, Math.min(800, advSpace)));

    // Glyph records for keyfont: cubic-path commands at 1000 upem.
    glyphs.sort(function (a, b) { return a.cp - b.cp; });
    var records = [{ name: ".notdef", unicode: null, path: [], advanceWidth: 500 }];
    var cmapPairs = [];
    // Real space glyph so typed spaces measure like the scan's word gaps.
    records.push({ name: "space", unicode: 32, path: [], advanceWidth: spaceAdvance });
    cmapPairs.push({ cp: 32, gid: 1 });
    cmapPairs.push({ cp: 0xA0, gid: 1 });
    glyphs.forEach(function (g) {
      var path = [];
      var shift = Number.isFinite(g.lsb) ? g.lsb : 0;
      g.contours.forEach(function (pts) {
        path.push({ cmd: "M", x: pts[0].x + shift, y: pts[0].y });
        for (var i = 1; i < pts.length; i++) path.push({ cmd: "L", x: pts[i].x + shift, y: pts[i].y });
        path.push({ cmd: "Z" });
      });
      var gid = records.length;
      records.push({
        name: "uni" + g.cp.toString(16).toUpperCase().padStart(4, "0"),
        unicode: g.cp,
        path: path,
        advanceWidth: g.advance
      });
      cmapPairs.push({ cp: g.cp, gid: gid });
    });

    var family = "OCRScanFont" + (++fontSeq);
    var bytes;
    try {
      bytes = buildTTF(records, cmapPairs, family, family);
    } catch (err) {
      console.warn("[OcrFontBuilder] TTF assembly failed:", err && err.message ? err.message : err);
      return null;
    }
    if (!(bytes instanceof Uint8Array) || !bytes.length) return null;
    var t1 = (typeof performance !== "undefined" ? performance.now() : Date.now());
    console.info("[OcrFontBuilder] traced " + glyphs.length + " glyphs from " +
      totalChars + " symbols in " + Math.round(t1 - t0) + "ms");
    // Page-level scan softness (median AA ramp, as a fraction of the em):
    // the editor blurs revealed OCR text by this much so re-typeset words
    // blend with the scan around them instead of looking laser-crisp on it.
    var blurEm = median(glyphs.map(function (g) { return g.softnessEm; }).filter(function (v) { return v > 0; })) || 0;
    return { bytes: bytes, family: family, coverage: covered, glyphCount: glyphs.length, blurEm: blurEm };
  }

  // Per-line shape evidence for typeface clustering: a normalized shape grid
  // for up to 8 distinct characters on the line.
  function collectLineShapeEvidence(img, W, H, ln) {
    if (!ln || !Array.isArray(ln.chars) || !ln.chars.length) return null;
    var fontHeightPx = Number(ln.fontHeight) || (ln.y1 - ln.y0);
    if (!(fontHeightPx > 3)) return null;
    var split = otsuSplit(img, W, H, ln.x0 - 2, ln.y0 - 2, ln.x1 + 2, ln.y1 + 2);
    if (!split || split.contrast < 24) return null;
    var grids = new Map();
    var tightChars = ln.chars.map(inkBox);
    for (var i = 0; i < tightChars.length && grids.size < 16; i++) {
      var c = tightChars[i];
      if (singleCodePoint(c.text) == null) continue;
      var ch = Array.from(String(c.text))[0];
      var existing = grids.get(ch);
      if (existing && existing.length >= 2) continue;
      if ((c.x1 - c.x0) > fontHeightPx * 4 || (c.y1 - c.y0) > fontHeightPx * 2.5) continue;
      var s = extractGlyphMask(img, W, H, c, split, [tightChars[i - 1], tightChars[i + 1]]);
      if (!s) continue;
      // Stroke thickness relative to glyph height (2*area/perimeter ≈ stroke
      // width): separates weights and mono/serif/sans even when the gross
      // shape agrees.
      var inkH = s.inkY1 - s.inkY0 + 1;
      var boundary = 0;
      for (var p2 = 0; p2 < s.mask.length; p2++) {
        if (!s.mask[p2]) continue;
        var bx = p2 % s.mw, by2 = (p2 / s.mw) | 0;
        if ((bx > 0 && !s.mask[p2 - 1]) || (bx < s.mw - 1 && !s.mask[p2 + 1]) ||
            (by2 > 0 && !s.mask[p2 - s.mw]) || (by2 < s.mh - 1 && !s.mask[p2 + s.mw])) boundary++;
      }
      var entry = {
        grid: shapeGrid(s, 18),
        thick: boundary ? (2 * s.area / boundary) / Math.max(1, inkH) : 0
      };
      if (existing) existing.push(entry);
      else grids.set(ch, [entry]);
    }
    return grids.size ? grids : null;
  }

  // Similarity of two lines' typefaces over the characters they share:
  // aspect-preserving shape IoU minus a stroke-thickness mismatch penalty.
  // Up to two samples per char per line — the BEST cross pairing counts, so a
  // single corrupt extraction doesn't poison the character. Null without at
  // least three shared characters of evidence.
  function lineShapeSimilarity(a, b) {
    if (!a || !b) return null;
    var ious = [], thicks = [];
    a.forEach(function (listA, ch) {
      var listB = b.get(ch);
      if (!listB) return;
      var bestIoU = -1, bestThick = 0;
      listA.forEach(function (ea) {
        listB.forEach(function (eb) {
          var v = gridIoU(ea.grid, eb.grid);
          if (v > bestIoU) {
            bestIoU = v;
            var tMax = Math.max(ea.thick, eb.thick);
            bestThick = tMax > 0 ? Math.abs(ea.thick - eb.thick) / tMax : 0;
          }
        });
      });
      if (bestIoU >= 0) { ious.push(bestIoU); thicks.push(bestThick); }
    });
    if (ious.length < 3) return null;
    return median(ious) - 0.8 * median(thicks);
  }

  // A scan can mix typefaces (serif body + sans heading, bold vs regular).
  // One merged font gives every character whichever style won the consensus —
  // visibly wrong for the losing textboxes. Cluster lines by glyph shape
  // (shared-character IoU, union-find) and build a font PER CLUSTER; each
  // line maps to its cluster's family.
  // Cluster lines into typeface groups (shape IoU union-find + pooled merge).
  // Returns [{idxs, chars}] sorted largest-first, every line assigned.
  function computeLineClusters(img, W, H, lines) {
    var evidence = lines.map(function (ln) { return collectLineShapeEvidence(img, W, H, ln); });
    // Union-find over lines; join when shapes clearly agree.
    var parent = lines.map(function (_, i) { return i; });
    var find = function (i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    var union = function (a, b) { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
    // Measured on mixed pages: same-face pairs score 0.78-0.95
    // (aspect-preserving IoU minus thickness penalty), different faces
    // 0.41-0.65 with rare outliers near the top of that range. Pairwise join
    // is STRICT (one noisy high pair would transitively merge two typefaces);
    // the pooled cluster-merge pass below then reabsorbs lines that fell
    // short against every neighbour (75th percentile over many pairs).
    var JOIN = 0.70;
    var MERGE = 0.58;
    var simCache = new Map();
    var simOf = function (a, b) {
      var key = a < b ? a + ":" + b : b + ":" + a;
      if (simCache.has(key)) return simCache.get(key);
      var v = lineShapeSimilarity(evidence[a], evidence[b]);
      simCache.set(key, v);
      return v;
    };
    for (var i = 0; i < lines.length; i++) {
      if (!evidence[i]) continue;
      for (var j = i + 1; j < lines.length; j++) {
        if (!evidence[j] || find(i) === find(j)) continue;
        var sim = simOf(i, j);
        if (sim != null && sim >= JOIN) union(i, j);
      }
    }
    // Pooled merge: two clusters whose cross-pair similarity MEDIAN clears the
    // relaxed threshold are the same typeface.
    var mergePass = function () {
      var roots = new Map();
      lines.forEach(function (_, idx) {
        if (!evidence[idx]) return;
        var r = find(idx);
        if (!roots.has(r)) roots.set(r, []);
        roots.get(r).push(idx);
      });
      var rootList = Array.from(roots.keys());
      for (var a2 = 0; a2 < rootList.length; a2++) {
        for (var b2 = a2 + 1; b2 < rootList.length; b2++) {
          var sims = [];
          roots.get(rootList[a2]).forEach(function (ia) {
            roots.get(rootList[b2]).forEach(function (ib) {
              var v = simOf(ia, ib);
              if (v != null) sims.push(v);
            });
          });
          // 75th percentile: same-face cross pairs are noisy (a corrupt
          // sample tanks individual pairs) but their TOP quartile agrees
          // strongly; different faces never reach the threshold at any
          // quantile.
          if (sims.length) {
            sims.sort(function (x, y) { return x - y; });
            var p75 = sims[Math.min(sims.length - 1, Math.floor(sims.length * 0.75))];
            if (p75 >= MERGE) {
              union(rootList[a2], rootList[b2]);
              return true;
            }
          }
        }
      }
      return false;
    };
    while (mergePass()) { /* repeat until stable */ }
    // Group; lines without evidence join the largest cluster.
    var groups = new Map();
    var charCount = function (ln) { return (ln && ln.chars && ln.chars.length) || 0; };
    lines.forEach(function (ln, idx) {
      if (!evidence[idx]) return;
      var root = find(idx);
      var g = groups.get(root);
      if (!g) { g = { idxs: [], chars: 0 }; groups.set(root, g); }
      g.idxs.push(idx);
      g.chars += charCount(ln);
    });
    var clusters = Array.from(groups.values()).sort(function (a, b) { return b.chars - a.chars; });
    if (!clusters.length) clusters = [{ idxs: lines.map(function (_, k) { return k; }), chars: 1 }];
    lines.forEach(function (ln, idx) {
      if (!evidence[idx]) { clusters[0].idxs.push(idx); clusters[0].chars += charCount(ln); }
    });
    // At most 3 fonts per page; small tail clusters fold into the biggest.
    if (clusters.length > 3) {
      for (var t = 3; t < clusters.length; t++) {
        clusters[0].idxs = clusters[0].idxs.concat(clusters[t].idxs);
      }
      clusters = clusters.slice(0, 3);
    }
    return clusters;
  }

  function resolveBuildTTF() {
    if (typeof window.buildTTFFromGlyphRecords === "function") return window.buildTTFFromGlyphRecords;
    if (typeof buildTTFFromGlyphRecords === "function") return buildTTFFromGlyphRecords;
    return null;
  }

  function assembleResult(fonts, lineFamilyByLine) {
    if (!fonts.length) return null;
    if (fonts.length > 1) {
      console.info("[OcrFontBuilder] page uses " + fonts.length + " typeface cluster(s): " +
        fonts.map(function (f) { return f.family + "(" + f.glyphCount + ")"; }).join(", "));
    }
    // Primary font first (largest built cluster); legacy single-font fields
    // point at it so existing callers keep working.
    return Object.assign({}, fonts[0], {
      fonts: fonts,
      lineFamilyByLine: lineFamilyByLine
    });
  }

  function buildFromRecognition(img, W, H, lines) {
    if (!img || !img.data || !(W > 0) || !(H > 0) || !Array.isArray(lines) || !lines.length) return null;
    var buildTTF = resolveBuildTTF();
    if (!buildTTF) return null;
    var clusters = computeLineClusters(img, W, H, lines);
    var fonts = [];
    var lineFamilyByLine = new Map();
    clusters.forEach(function (cl) {
      var subset = cl.idxs.map(function (k) { return lines[k]; });
      var res = buildSingleFontForLines(img, W, H, subset, buildTTF);
      if (!res) return;
      fonts.push(res);
      cl.idxs.forEach(function (k) { lineFamilyByLine.set(lines[k], res.family); });
    });
    return assembleResult(fonts, lineFamilyByLine);
  }

  // Trace-quality score for a set of OCR lines, in [0,1]. Tracing individual
  // letterforms needs enough source pixels per glyph and clean ink separation;
  // below that the glyphs distort ("boncing eloscdy") and a clean font reads far
  // better. Driven by the source glyph height (px) and the line ink contrast —
  // both cheap and directly predictive of trace fidelity.
  function traceQualityForLines(img, W, H, lines) {
    if (!Array.isArray(lines) || !lines.length) return 0;
    var heights = [], contrasts = [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!ln) continue;
      var fh = Number(ln.fontHeight) || (ln.y1 - ln.y0);
      if (fh > 0) heights.push(fh);
      var sp = otsuSplit(img, W, H, ln.x0 - 2, ln.y0 - 2, ln.x1 + 2, ln.y1 + 2);
      if (sp && isFinite(sp.contrast)) contrasts.push(sp.contrast);
    }
    if (!heights.length) return 0;
    var mh = median(heights) || 0;
    var mc = contrasts.length ? (median(contrasts) || 0) : 128;
    // Height score: ~0 below 14px, ~1 at/above 30px (linear between). x-height
    // is ~half the font box, so 14px box ≈ 7px x-height — mush for tracing.
    var hScore = Math.max(0, Math.min(1, (mh - 14) / (30 - 14)));
    // Contrast score: otsu inter-class contrast; <28 is very flat ink.
    var cScore = Math.max(0, Math.min(1, (mc - 24) / (90 - 24)));
    var q = 0.75 * hScore + 0.25 * cScore;
    if (typeof window !== "undefined" && window.__KP_OCR_QUALITY_DEBUG) {
      console.info("[OcrFontBuilder] trace quality: medHeightPx=" + Math.round(mh) +
        " medContrast=" + Math.round(mc) + " hScore=" + hScore.toFixed(2) +
        " cScore=" + cScore.toFixed(2) + " -> q=" + q.toFixed(2));
    }
    return q;
  }

  // OPT-IN catalog variant: per typeface cluster, try to IDENTIFY the real
  // font from the curated library (ocr-font-match.js) and use its actual
  // bytes; fall back to tracing when the match isn't confident. The match
  // carries a fitted sizeScale (OCR row height -> font size) the consumer
  // applies per line.
  //
  // TRACING IS THE PRODUCT DEFAULT — reconstructing the document's OWN
  // letterforms from the scan is the point of the feature; substituting a
  // bundled lookalike is what every other OCR tool does (Tim, 2026-07-28).
  // Set window.__KP_OCR_FONT_MATCH = true to enable catalog substitution.
  // text-edit (GlyphForge) engine, loaded on demand as an ES module.
  var teModulePromise = null;
  function loadTextEditEngine() {
    if (typeof window === "undefined") return Promise.resolve(null);
    if (window.__kpTE) return Promise.resolve(window.__kpTE);
    if (!teModulePromise) {
      var url;
      try { url = new URL("dist/editor/edit/te/ocr-te.js", document.baseURI).href; }
      catch (_) { url = "dist/editor/edit/te/ocr-te.js"; }
      teModulePromise = import(url).then(function () { return window.__kpTE || null; })
        .catch(function (e) { console.warn("[OcrFontBuilder] text-edit engine unavailable:", e && e.message); return null; });
    }
    return teModulePromise;
  }

  async function buildFromRecognitionAsync(img, W, H, lines) {
    if (!img || !img.data || !(W > 0) || !(H > 0) || !Array.isArray(lines) || !lines.length) return null;
    // DEFAULT (ported from text-edit): identify each text style's REAL font
    // from the pixels and use it; trace a font from the scan only for styles
    // no candidate explains. window.__KP_OCR_FONT_MATCH = false = trace only.
    if (!(typeof window !== "undefined" && window.__KP_OCR_FONT_MATCH === false)) {
      var te = await loadTextEditEngine();
      if (te && typeof te.identifyFonts === "function") {
        try {
          var teRes = await te.identifyFonts(img, W, H, lines, function (subset) {
            return buildFromRecognition(img, W, H, subset);
          });
          if (teRes) return teRes;
        } catch (e) {
          console.warn("[OcrFontBuilder] text-edit font identification failed; tracing:", e && e.message);
        }
      }
      return buildFromRecognition(img, W, H, lines);
    }
    var forced = (typeof window !== "undefined" && window.__KP_OCR_FONT_MATCH === true);
    var autoOn = !(typeof window !== "undefined" && window.__KP_OCR_AUTO_FONT === false);
    var matcher = (typeof window !== "undefined" && window.__pdfOcrFontMatch) ? window.__pdfOcrFontMatch : null;

    // Default (traced) path — used when tracing is reliable, i.e. the scan has
    // enough resolution/contrast for faithful letterform reconstruction. This
    // keeps tracing as the product default on good scans (Tim, 2026-07-28).
    if (!forced) {
      var q = traceQualityForLines(img, W, H, lines);
      var THRESHOLD = 0.5;
      if (!autoOn || q >= THRESHOLD || !matcher) {
        return buildFromRecognition(img, W, H, lines);
      }
      // Poor trace quality: prefer a CLEAN font so edited text is legible
      // instead of the mangled traced glyphs. Try to identify the real typeface
      // per cluster; if every cluster is confidently matched, use those crisp
      // fonts. Otherwise bail to null so the caller falls back to its clean
      // substitute font (Helvetica) for the whole page — readable beats garbled.
      var buildTTF0 = resolveBuildTTF();
      if (!buildTTF0) return buildFromRecognition(img, W, H, lines);
      var clusters0 = computeLineClusters(img, W, H, lines);
      var fonts0 = [];
      var lineFamily0 = new Map();
      var allMatched = true;
      for (var i0 = 0; i0 < clusters0.length; i0++) {
        var cl0 = clusters0[i0];
        var subset0 = cl0.idxs.map(function (k) { return lines[k]; });
        var m0 = null;
        try { m0 = await matcher.matchFontForLines(img, W, H, subset0); }
        catch (e0) { console.warn("[OcrFontBuilder] catalog match failed:", e0 && e0.message); }
        if (m0 && m0.bytes) {
          fonts0.push({ family: m0.family, bytes: m0.bytes, glyphCount: 0,
            blurEm: (m0.fit && m0.fit.blurEm) || 0, sizeScale: (m0.fit && m0.fit.sizeScale) || 1,
            __catalog: true, styleName: m0.styleName });
          for (var k0 = 0; k0 < cl0.idxs.length; k0++) lineFamily0.set(lines[cl0.idxs[k0]], m0.family);
        } else {
          allMatched = false;
        }
      }
      if (allMatched && fonts0.length) {
        console.info("[OcrFontBuilder] low trace quality (q=" + q.toFixed(2) +
          "): using catalog-matched clean fonts for all " + fonts0.length + " cluster(s)");
        return assembleResult(fonts0, lineFamily0);
      }
      console.info("[OcrFontBuilder] low trace quality (q=" + q.toFixed(2) +
        ") and no full catalog match: using clean substitute font for legibility");
      return null; // caller uses its clean substitute font (readable, not garbled)
    }

    // forced (window.__KP_OCR_FONT_MATCH === true): always try catalog match.
    if (!matcher) return buildFromRecognition(img, W, H, lines);
    var buildTTF = resolveBuildTTF();
    if (!buildTTF) return null;
    var clusters = computeLineClusters(img, W, H, lines);
    var fonts = [];
    var lineFamilyByLine = new Map();
    for (var ci = 0; ci < clusters.length; ci++) {
      var cl = clusters[ci];
      var subset = cl.idxs.map(function (k) { return lines[k]; });
      var match = null;
      try { match = await matcher.matchFontForLines(img, W, H, subset); }
      catch (err) { console.warn("[OcrFontBuilder] catalog match failed:", err && err.message); }
      var res;
      if (match && match.bytes) {
        res = {
          family: match.family,
          bytes: match.bytes,
          glyphCount: 0,
          blurEm: (match.fit && match.fit.blurEm) || 0,
          sizeScale: (match.fit && match.fit.sizeScale) || 1,
          __catalog: true,
          styleName: match.styleName
        };
        console.info("[OcrFontBuilder] cluster " + ci + " matched catalog font " + match.styleName);
      } else {
        res = buildSingleFontForLines(img, W, H, subset, buildTTF);
      }
      if (!res) continue;
      fonts.push(res);
      for (var ki = 0; ki < cl.idxs.length; ki++) lineFamilyByLine.set(lines[cl.idxs[ki]], res.family);
    }
    return assembleResult(fonts, lineFamilyByLine);
  }

  window.__pdfOcrFontBuilder = {
    buildFromRecognition: buildFromRecognition,
    buildFromRecognitionAsync: buildFromRecognitionAsync,
    loadTextEditEngine: loadTextEditEngine,
    computeLineClusters: computeLineClusters,
    // exposed for probes
    __traceContours: traceContours,
    __simplifyClosed: simplifyClosed,
    __extractGlyphMask: extractGlyphMask,
    __collectLineShapeEvidence: collectLineShapeEvidence,
    __lineShapeSimilarity: lineShapeSimilarity,
    __otsuSplit: otsuSplit
  };
})();
