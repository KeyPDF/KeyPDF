/**
 * ocr-layout.js — page LAYOUT analysis (zoning) for the OCR pipeline.
 *
 * The missing "Acrobat step": before recognising a single character, classify
 * the page into TEXT zones and NON-TEXT (graphic) zones — icons, logos, photos,
 * QR codes, rules — so the recogniser is only ever pointed at text. Without this
 * the engine reads an icon column as garbage ("00 ie a", "oe Ta") and merges
 * columns into one line. Non-text zones are left as ORIGINAL scan pixels.
 *
 * Pure pixels in, boxes out — no tesseract, no network. Runs on the same OCR
 * raster the recogniser uses.
 *
 * Public surface (window.__pdfOcrLayout):
 *   analyze(imageData, W, H, opts) -> {
 *     graphicZones: [{x0,y0,x1,y1}],   // NON-text regions (canvas px) — mask before OCR
 *     textH,                           // estimated text cap/median glyph height (px)
 *     thresh,                          // Otsu ink threshold used
 *     components                       // (debug) all ink blobs, classified
 *   }
 *   maskGraphics(canvas, zones, opts) -> canvas   // returns a COPY with zones painted out
 */
(function () {
  if (typeof window === "undefined" || window.__pdfOcrLayout) return;

  // Otsu's method on a 256-bin luminance histogram → the threshold that best
  // separates ink from paper. Robust to the paper tint / exposure of a scan.
  function otsu(hist, total) {
    var sum = 0, i;
    for (i = 0; i < 256; i++) sum += i * hist[i];
    var sumB = 0, wB = 0, maxVar = -1, thr = 127;
    for (i = 0; i < 256; i++) {
      wB += hist[i];
      if (wB === 0) continue;
      var wF = total - wB;
      if (wF === 0) break;
      sumB += i * hist[i];
      var mB = sumB / wB;
      var mF = (sum - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; thr = i; }
    }
    return thr;
  }

  function median(arr) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (p, q) { return p - q; });
    var m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  // 8-connected components over the ink mask. Returns blob records with bbox +
  // ink area. Iterative stack (no recursion) so huge blobs can't blow the stack.
  function connectedComponents(ink, W, H) {
    var N = W * H;
    var labels = new Int32Array(N);
    var comps = [];
    var stack = new Int32Array(1024);
    var sp = 0;
    var push = function (p) { if (sp >= stack.length) { var s2 = new Int32Array(stack.length * 2); s2.set(stack); stack = s2; } stack[sp++] = p; };
    for (var start = 0; start < N; start++) {
      if (!ink[start] || labels[start]) continue;
      var id = comps.length + 1;
      var x0 = W, y0 = H, x1 = -1, y1 = -1, area = 0;
      sp = 0; push(start); labels[start] = id;
      while (sp > 0) {
        var p = stack[--sp];
        var px = p % W, py = (p / W) | 0;
        area++;
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
        // 8 neighbours
        var xm = px > 0, xp = px < W - 1, ym = py > 0, yp = py < H - 1;
        if (xm && ink[p - 1] && !labels[p - 1]) { labels[p - 1] = id; push(p - 1); }
        if (xp && ink[p + 1] && !labels[p + 1]) { labels[p + 1] = id; push(p + 1); }
        if (ym && ink[p - W] && !labels[p - W]) { labels[p - W] = id; push(p - W); }
        if (yp && ink[p + W] && !labels[p + W]) { labels[p + W] = id; push(p + W); }
        if (xm && ym && ink[p - W - 1] && !labels[p - W - 1]) { labels[p - W - 1] = id; push(p - W - 1); }
        if (xp && ym && ink[p - W + 1] && !labels[p - W + 1]) { labels[p - W + 1] = id; push(p - W + 1); }
        if (xm && yp && ink[p + W - 1] && !labels[p + W - 1]) { labels[p + W - 1] = id; push(p + W - 1); }
        if (xp && yp && ink[p + W + 1] && !labels[p + W + 1]) { labels[p + W + 1] = id; push(p + W + 1); }
      }
      comps.push({ id: id, x0: x0, y0: y0, x1: x1, y1: y1, area: area,
                   w: x1 - x0 + 1, h: y1 - y0 + 1 });
    }
    return { comps: comps, labels: labels };
  }

  // Group text-sized blobs into horizontal rows by baseline proximity, so a lone
  // blob with no row-mates (an isolated icon) can be told apart from a letter
  // that sits shoulder-to-shoulder with its neighbours.
  function groupRows(comps, textH) {
    var byY = comps.slice().sort(function (a, b) { return (a.y0 + a.y1) - (b.y0 + b.y1); });
    var rows = [];
    var tol = Math.max(3, textH * 0.6);
    byY.forEach(function (c) {
      var cy = (c.y0 + c.y1) / 2;
      var row = null;
      for (var i = rows.length - 1; i >= 0 && i >= rows.length - 4; i--) {
        if (Math.abs(rows[i].cy - cy) <= tol) { row = rows[i]; break; }
      }
      if (!row) { row = { cy: cy, members: [] }; rows.push(row); }
      row.members.push(c);
      // running mean baseline keeps the row centre stable as members join
      row.cy = (row.cy * (row.members.length - 1) + cy) / row.members.length;
    });
    return rows;
  }

  function merge(a, b) {
    return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
             x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
  }
  function overlapsOrNear(a, b, gap) {
    return !(b.x0 - a.x1 > gap || a.x0 - b.x1 > gap || b.y0 - a.y1 > gap || a.y0 - b.y1 > gap);
  }
  // Union graphic boxes that touch / nearly touch into single zones.
  function coalesce(boxes, gap) {
    var out = [];
    boxes.forEach(function (b) {
      var box = { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
      var merged = true;
      while (merged) {
        merged = false;
        for (var i = out.length - 1; i >= 0; i--) {
          if (overlapsOrNear(box, out[i], gap)) { box = merge(box, out[i]); out.splice(i, 1); merged = true; }
        }
      }
      out.push(box);
    });
    return out;
  }

  function analyze(imgData, W, H, opts) {
    opts = opts || {};
    var data = imgData.data;
    var N = W * H;
    // 1. ADAPTIVE (local) binarisation to an ink mask. A designed page is NOT
    //    clean black-on-white — it has coloured panels, gradients and tints that
    //    a single global threshold marks as one huge "ink" blob (which then masks
    //    the whole page). Instead flag a pixel as ink only when it is meaningfully
    //    DARKER than its local neighbourhood mean, computed in O(1) per pixel from
    //    an integral image. This isolates text strokes on any background and
    //    ignores uniform coloured fills. Global Otsu is kept only as a coarse
    //    sanity threshold reported for debugging.
    var lum = new Uint8Array(N);
    var hist = new Float64Array(256);
    for (var i = 0; i < N; i++) {
      var o = i * 4;
      var L = (data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114) | 0;
      lum[i] = L; hist[L]++;
    }
    var thresh = otsu(hist, N);
    // Integral image of luminance ((W+1)*(H+1), row-major, zero border).
    var IW = W + 1;
    var integ = new Float64Array(IW * (H + 1));
    for (var y = 0; y < H; y++) {
      var rowSum = 0;
      var iBase = (y + 1) * IW;
      var aBase = y * IW;
      for (var x = 0; x < W; x++) {
        rowSum += lum[y * W + x];
        integ[iBase + x + 1] = integ[aBase + x + 1] + rowSum;
      }
    }
    var win = Math.max(15, Math.round(Math.min(W, H) / 25)); // local window (~2-3 glyph heights)
    var half = win >> 1;
    var C = (opts.adaptiveC != null) ? opts.adaptiveC : 9;   // darkness margin (0-255)
    var boxMean = function (cx, cy) {
      var x0 = cx - half < 0 ? 0 : cx - half;
      var y0 = cy - half < 0 ? 0 : cy - half;
      var x1 = cx + half >= W ? W - 1 : cx + half;
      var y1 = cy + half >= H ? H - 1 : cy + half;
      var A = integ[y0 * IW + x0];
      var B = integ[y0 * IW + (x1 + 1)];
      var Cc = integ[(y1 + 1) * IW + x0];
      var D = integ[(y1 + 1) * IW + (x1 + 1)];
      return (D - B - Cc + A) / ((x1 - x0 + 1) * (y1 - y0 + 1));
    };
    var ink = new Uint8Array(N);
    for (y = 0; y < H; y++) {
      for (x = 0; x < W; x++) {
        var p = y * W + x;
        ink[p] = (lum[p] < boxMean(x, y) - C) ? 1 : 0;
      }
    }

    // 2. Connected components.
    var cc = connectedComponents(ink, W, H);
    var comps = cc.comps, labels = cc.labels;
    if (!comps.length) return { graphicZones: [], graphicMask: null, textH: 0, thresh: thresh, components: [] };

    // 3. Estimate the text glyph height = median height of "letter-sized" blobs.
    // Ignore speckle (tiny) and huge blobs when estimating so a big logo/photo
    // doesn't drag the estimate up.
    var speckle = Math.max(2, Math.round(Math.min(W, H) * 0.004));
    var heights = [];
    comps.forEach(function (c) {
      if (c.area < speckle * speckle) return;
      if (c.h > H * 0.25) return;
      heights.push(c.h);
    });
    var textH = median(heights) || median(comps.map(function (c) { return c.h; })) || 10;

    // 4. First-pass classification by intrinsic size / shape.
    //    graphic  = far too tall to be text, a big solid fill, or a long thin rule.
    //    speckleY = noise, ignored (neither masked nor OCR'd).
    //    textCand = everything else — decided by row membership in step 5.
    //    Each demotion records c.why for the offline debug visualizer.
    // "tall" must be EXTREME (≥5× body text) — a document title runs 2–4× body
    // and must stay OCR-able (the large-text recovery pass reads it); only true
    // poster/logo letterforms and page-scale graphics exceed 5×.
    var bigH = textH * 5;
    comps.forEach(function (c) {
      var fill = c.area / (c.w * c.h);
      c.kind = "text";
      if (c.area < speckle * speckle) { c.kind = "speckle"; return; }
      if (c.h > bigH) { c.kind = "graphic"; c.why = "tall"; return; }        // taller than any glyph
      // Solid block: sized clearly beyond a glyph AND densely filled. The size
      // gate must sit above DISPLAY text (a bold subtitle 'w' is ~1.5×textH and
      // ~0.55 fill) or bold headline chunks get erased mid-word.
      if (c.w > textH * 2.0 && c.h > textH * 2.0 && fill > 0.6) { c.kind = "graphic"; c.why = "solid"; return; }
      if (c.w > textH * 10 && c.h < textH * 0.4) { c.kind = "graphic"; c.why = "rule"; return; } // horizontal rule
    });

    // 5. Row membership vs GLOBAL text stats. Group text-candidates into rows,
    //    then take the glyph norm from CONFIRMED text rows only (rows with ≥3
    //    similar members — real running text). An ISOLATED blob (alone on its
    //    baseline, big horizontal gap to any neighbour) that is clearly bigger
    //    than that global norm is an icon/logo/bullet, not a letter. Requiring
    //    ISOLATION protects bold in-word letters (which always have a close
    //    neighbour) from being erased — only lone, oversized blobs are demoted.
    var textCands = comps.filter(function (c) { return c.kind === "text"; });
    var rows = groupRows(textCands, textH);
    rows.forEach(function (row) {
      var mem = row.members;
      var medArea = median(mem.map(function (m) { return m.area; }));
      var medH = median(mem.map(function (m) { return m.h; }));
      mem.forEach(function (c) {
        var nearGap = Infinity;
        mem.forEach(function (d) {
          if (d === c) return;
          var g = Math.max(d.x0 - c.x1, c.x0 - d.x1);
          if (g < nearGap) nearGap = g;
        });
        // Only demote a blob whose ink dwarfs its own row-mates (an icon parked
        // on a text line). Row-level ISOLATION rules were removed: a display
        // word's capital ('T' in "Tim R.") lands in a 1-member row and got
        // eaten; truly isolated icons are the CLUSTER pass's job (5.6), which
        // scales its isolation threshold with the blob's own size.
        var oversized = mem.length >= 3 && c.area > medArea * 5 && c.h > medH * 1.6;
        if (oversized) { c.kind = "graphic"; c.why = "oversized"; }
      });
    });

    // 5.5 Graphic enclosure: text-sized ink INSIDE a large graphic's bbox is part
    //     of that graphic (text in a screenshot, labels inside an illustration) —
    //     it must not be OCR'd as page text. Only apply for graphics that are
    //     big but clearly sub-page (a page border/frame component would enclose
    //     everything — skip any bbox covering >40% of the page).
    var pageAreaPx = W * H;
    var enclosers = comps.filter(function (g) {
      if (g.kind !== "graphic") return false;
      var bboxA = g.w * g.h;
      return g.w > textH * 6 && g.h > textH * 6 && bboxA < pageAreaPx * 0.4;
    });
    if (enclosers.length) {
      comps.forEach(function (c) {
        if (c.kind !== "text") return;
        var cx = (c.x0 + c.x1) / 2, cy2 = (c.y0 + c.y1) / 2;
        for (var e = 0; e < enclosers.length; e++) {
          var g = enclosers[e];
          if (cx >= g.x0 && cx <= g.x1 && cy2 >= g.y0 && cy2 <= g.y1) { c.kind = "graphic"; c.why = "enclosed"; return; }
        }
      });
    }

    // 5.6 Icon clusters: a line-art icon is a CLUSTER of thin strokes, each
    //     stroke letter-sized — per-blob rules can't see it. Cluster the
    //     remaining text comps by proximity and demote clusters with an icon
    //     signature: compact (near-square bbox, ≤ a few glyphs wide), few
    //     members, and horizontally ISOLATED from any other text cluster on its
    //     band (a real short word has words/lines nearby; the icon column sits
    //     alone with a wide gutter before its label).
    var candidates = comps.filter(function (c) { return c.kind === "text"; });
    var clusterGap = Math.max(3, Math.round(textH * 0.55));
    var clusters = [];
    candidates.forEach(function (c) {
      var mine = { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, members: [c] };
      var merged = true;
      while (merged) {
        merged = false;
        for (var i = clusters.length - 1; i >= 0; i--) {
          if (overlapsOrNear(mine, clusters[i], clusterGap)) {
            var o = clusters[i];
            mine.x0 = Math.min(mine.x0, o.x0); mine.y0 = Math.min(mine.y0, o.y0);
            mine.x1 = Math.max(mine.x1, o.x1); mine.y1 = Math.max(mine.y1, o.y1);
            mine.members.push.apply(mine.members, o.members);
            clusters.splice(i, 1); merged = true;
          }
        }
      }
      clusters.push(mine);
    });
    clusters.forEach(function (cl) {
      var cw = cl.x1 - cl.x0 + 1, ch = cl.y1 - cl.y0 + 1;
      var aspect = cw / Math.max(1, ch);
      // Horizontal isolation: nearest other cluster overlapping this vertical
      // band (the icon gutter distance). Computed for EVERY cluster — the
      // column detector below needs it for its looser candidate set too.
      var nearest = Infinity;
      clusters.forEach(function (o) {
        if (o === cl) return;
        var vOverlap = Math.min(cl.y1, o.y1) - Math.max(cl.y0, o.y0);
        if (vOverlap < ch * 0.3) return;
        var g = Math.max(o.x0 - cl.x1, cl.x0 - o.x1);
        if (g >= 0 && g < nearest) nearest = g;
      });
      cl.__nearestGap = nearest;
      var compact = aspect < 1.8 && cw <= textH * 4.5 && ch >= textH * 1.1 && ch <= textH * 4.5;
      if (!compact || cl.members.length > 9) return;
      // Fixed isolation bar at 2.2× body text: a display word's neighbour sits a
      // word-space away (gap well under this — "R." beside "Tim" was ~1×textH),
      // while an icon's gutter to its label runs 2.5×+ textH. (An earlier
      // ch-scaled threshold protected "R." but also exempted every large icon.)
      if (nearest > textH * 2.2) {
        cl.members.forEach(function (m) { m.kind = "graphic"; m.why = "iconCluster"; });
        cl.__icon = true;
      }
    });

    // 5.7 Icon COLUMNS. A single icon beside its label is hard to tell from a
    //     short word — but a page never stacks short WORDS in a perfect vertical
    //     column with a wide gutter to the text on every row, while icon lists
    //     (feature bullets, contact rows) do exactly that. Signature: ≥3 compact
    //     clusters, x-aligned, vertically stacked, EACH with a wide gap to the
    //     nearest text on its row. The per-row-gap test keeps list numbers
    //     ("1.", "2.", …) safe — numbers hug their text.
    var colCands = clusters.filter(function (cl) {
      if (cl.__icon) return true; // already-caught icons can seed a column
      var cw = cl.x1 - cl.x0 + 1, ch = cl.y1 - cl.y0 + 1;
      var compactish = (cw / Math.max(1, ch)) < 2.4 && cw <= textH * 4.5 &&
                       ch >= textH * 0.9 && ch <= textH * 4.5;
      if (!compactish || cl.members.length > 12) return false;
      if (cl.__nearestGap > textH * 1.5) return true;
      // Tight-hug SOLID icons (a phone/mail glyph right beside its label) never
      // pass the gap bar — admit small near-square clusters whose ink is DENSE.
      // Density is the discriminator against numbered-list markers ("1.", "2."),
      // which are stroke-drawn and much sparser than a filled icon.
      var fills = cl.members.map(function (m) { return m.area / (m.w * m.h); });
      return (cw / Math.max(1, ch)) < 1.6 && cw <= textH * 2.4 && ch <= textH * 2.4 &&
             cl.members.length <= 9 && median(fills) > 0.45;
    });
    colCands.forEach(function (cl) {
      var col = [cl];
      colCands.forEach(function (o) {
        if (o === cl) return;
        var xAligned = Math.abs(o.x0 - cl.x0) < textH * 1.2;
        var xOverlap = Math.min(o.x1, cl.x1) - Math.max(o.x0, cl.x0);
        if (xAligned && xOverlap > (Math.min(o.x1 - o.x0, cl.x1 - cl.x0)) * 0.4) col.push(o);
      });
      if (col.length < 3) return;
      col.sort(function (a, b) { return a.y0 - b.y0; });
      var stacked = true;
      for (var ci = 1; ci < col.length; ci++) {
        if (col[ci].y0 - col[ci - 1].y1 > textH * 8) { stacked = false; break; }
      }
      if (!stacked) return;
      var medW = median(col.map(function (c2) { return c2.x1 - c2.x0 + 1; }));
      col.forEach(function (c2) {
        c2.__icon = true;
        c2.members.forEach(function (m) { m.kind = "graphic"; m.why = "iconColumn"; });
      });
      // Adopt x-aligned odd-shaped strays into the column: an icon that merged
      // with a stray fleck (wide aspect) or sits closer to its label than the
      // isolation bar still belongs to the column band. Bounded by the column's
      // own width so a real text line can't be adopted.
      clusters.forEach(function (o) {
        if (o.__icon) return;
        var ow = o.x1 - o.x0 + 1, oh = o.y1 - o.y0 + 1;
        if (o.members.length > 14 || oh > textH * 4.5) return;
        if (ow > medW * 2.5) return;
        // The stray must still LOOK like an icon (roughly square) and keep a
        // real gap to its row's text — a text line's first WORD is x-aligned
        // with the column too (same left margin) but is wide and hugs the rest
        // of its line ("Private" at the margin above an icon column).
        if (ow / Math.max(1, oh) >= 2.4) return;
        if (!(o.__nearestGap > textH * 0.8)) return;
        if (Math.abs(o.x0 - cl.x0) >= textH * 1.2) return;
        if (o.y0 < col[0].y0 - textH * 8 || o.y1 > col[col.length - 1].y1 + textH * 8) return;
        o.__icon = true;
        o.members.forEach(function (m) { m.kind = "graphic"; m.why = "iconColumnAdopt"; });
      });
    });

    // 6. INK-LEVEL graphic mask. Masking a graphic's bounding BOX is unsafe —
    //    an outline (a border, a rounded-rect around a tagline) encloses text, so
    //    its box would erase that text. Instead erase only the graphic
    //    components' ACTUAL ink pixels: a border's thin lines vanish, the text
    //    inside stays. Build the pixel mask from the label map, then dilate a few
    //    px so anti-aliased fringes go too.
    var graphicIds = {};
    var nGraphic = 0, graphicInk = 0;
    comps.forEach(function (c) { if (c.kind === "graphic") { graphicIds[c.id] = 1; nGraphic++; graphicInk += c.area; } });
    var totalInk = 0; comps.forEach(function (c) { if (c.kind !== "speckle") totalInk += c.area; });
    // Sanity: only bail if "graphic" swallowed almost ALL the ink (a total
    // classification failure). On a graphics-heavy card a QR + logo + icons can
    // legitimately be the majority of the ink, so this bar is deliberately high.
    if (!nGraphic || (totalInk > 0 && graphicInk / totalInk > 0.88)) {
      return { graphicZones: [], graphicMask: null, textH: textH, thresh: thresh,
               components: comps, _nGraphic: nGraphic, _graphicInkFrac: totalInk ? graphicInk / totalInk : 0 };
    }
    var raw = new Uint8Array(N);
    for (i = 0; i < N; i++) { var lb = labels[i]; if (lb && graphicIds[lb]) raw[i] = 1; }
    // Large graphics get their whole BBOX erased, not just their edge ink: the
    // adaptive threshold only sees a big dark region's EDGES (its interior isn't
    // darker than its local mean), so ink-only erasing leaves the interior — a
    // laptop photo's black body survived as giant blobs. Text inside these
    // bboxes was already demoted by the enclosure rule, so the fill is safe.
    // Page-frame components (bbox ≈ whole page) are excluded — they enclose
    // real text.
    // Gate the fill at the SAME size the enclosure rule used (both dims > 6×
    // textH): only inside those bboxes has enclosed text already been demoted.
    // A smaller gate bbox-filled the footer pill's OUTLINE (125px tall) and
    // erased the live text inside it.
    comps.forEach(function (c) {
      if (c.kind !== "graphic") return;
      if (!(c.w > textH * 6 && c.h > textH * 6)) return;
      if (c.w * c.h > N * 0.4) return;
      for (var fy = c.y0; fy <= c.y1; fy++) {
        var fb = fy * W;
        for (var fx = c.x0; fx <= c.x1; fx++) raw[fb + fx] = 1;
      }
    });
    // Icon clusters get their (small, text-free by construction) cluster bbox
    // filled too — their soft blue-on-blue strokes are only partially caught by
    // the adaptive threshold, and the leftovers still OCR as phantom letters.
    clusters.forEach(function (cl) {
      if (!cl.__icon) return;
      // Generous pad: icons often carry faint decorations (corner brackets,
      // glows) too light for the adaptive threshold to see — they'd survive as
      // ghost strokes that tesseract's own global binarisation CAN see. The
      // cluster is isolated by construction, so padding can't reach real text.
      var ipad = Math.max(4, Math.round(textH * 0.6));
      var cx0 = Math.max(0, cl.x0 - ipad), cy0 = Math.max(0, cl.y0 - ipad);
      var cx1 = Math.min(W - 1, cl.x1 + ipad), cy1 = Math.min(H - 1, cl.y1 + ipad);
      for (var iy = cy0; iy <= cy1; iy++) {
        var ib = iy * W;
        for (var ix = cx0; ix <= cx1; ix++) raw[ib + ix] = 1;
      }
    });
    // Dilate by r (box) so the erase covers each glyph's anti-aliased halo —
    // a faint leftover ring still OCRs as phantom characters.
    var r = Math.max(2, Math.round(textH * 0.18));
    var gmask = new Uint8Array(N);
    for (var yy = 0; yy < H; yy++) {
      for (var xx = 0; xx < W; xx++) {
        if (!raw[yy * W + xx]) continue;
        var ax0 = xx - r < 0 ? 0 : xx - r, ax1 = xx + r >= W ? W - 1 : xx + r;
        var ay0 = yy - r < 0 ? 0 : yy - r, ay1 = yy + r >= H ? H - 1 : yy + r;
        for (var by = ay0; by <= ay1; by++) { var bb = by * W; for (var bx = ax0; bx <= ax1; bx++) gmask[bb + bx] = 1; }
      }
    }
    // Zones (bounding boxes of graphic components) — kept only as a coarse hint
    // for the downstream "drop OCR lines landing in a graphic" safety filter.
    var zones = coalesce(comps.filter(function (c) { return c.kind === "graphic"; }), Math.max(3, Math.round(textH * 0.4)));

    return { graphicZones: zones, graphicMask: gmask, textH: textH, thresh: thresh, components: comps,
             _nGraphic: nGraphic, _graphicInkFrac: totalInk ? graphicInk / totalInk : 0,
             _clusters: clusters };
  }

  // Return a COPY of `canvas` with the graphic INK pixels erased to white, so
  // the recogniser sees clean paper where the icons/logo/QR ink was. Erases only
  // the graphic pixels (from layout.graphicMask), never bounding boxes, so text
  // enclosed by an outline graphic survives. The original canvas (the page
  // raster) is untouched — the graphics stay as real scan pixels in the rebuild.
  function maskGraphics(canvas, layout, opts) {
    opts = opts || {};
    var out = document.createElement("canvas");
    out.width = canvas.width; out.height = canvas.height;
    var ctx = out.getContext("2d");
    if (!ctx) return canvas;
    ctx.drawImage(canvas, 0, 0);
    var gmask = layout && layout.graphicMask;
    if (!gmask) return out;
    var W = canvas.width, H = canvas.height;
    var id;
    try { id = ctx.getImageData(0, 0, W, H); } catch (_) { return out; }
    var d = id.data;
    for (var p = 0, n = W * H; p < n; p++) {
      if (gmask[p]) { var o = p * 4; d[o] = 255; d[o + 1] = 255; d[o + 2] = 255; d[o + 3] = 255; }
    }
    ctx.putImageData(id, 0, 0);
    return out;
  }

  window.__pdfOcrLayout = { analyze: analyze, maskGraphics: maskGraphics };
})();
