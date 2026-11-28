// inpaint.js — erase the original lettering and reconstruct what was behind it.
//
// This is what makes replacement invisible. A flat colour fill only works on
// perfectly even backgrounds; real photos, scans and gradients need the hole
// filled with something that continues the surroundings. We use a pull-push
// pyramid (Gortler et al.): average the known pixels up a mip chain, then push
// the coarse estimates back down into the holes. It is O(n), handles gradients
// and vignetting naturally, and leaves no seam at the hole boundary. A few
// constrained Jacobi passes afterwards remove the residual blockiness.

/**
 * Mask of every pixel the original text occupies, in source-image space.
 * Each line's ink is mapped back through its crop transform and dilated so
 * antialiased edges and thin serifs are covered too.
 */
export function textMask(w, h, lines, { dilate = 2, only = null, weak = 0.12, reach = 4, image = null } = {}) {
  const mask = new Uint8Array(w * h);
  for (const line of lines) {
    if (only && !only.includes(line)) continue;
    if (image && line.strip.underline) markRuleShadow(mask, image, line, weak);
    const local = lineEraseMask(line, { weak, reach });
    const { strip, crop } = line;
    const { origin, ux, uy } = crop;
    for (let y = 0; y < strip.h; y++) {
      for (let x = 0; x < strip.w; x++) {
        if (!local[y * strip.w + x]) continue;
        // The crop is a rigid transform, so one strip pixel covers ~one source
        // pixel; splat a 2x2 to close gaps from the rotation.
        const px = origin[0] + x * ux[0] + y * uy[0];
        const py = origin[1] + x * ux[1] + y * uy[1];
        for (let dy = 0; dy <= 1; dy++) {
          for (let dx = 0; dx <= 1; dx++) {
            const ix = Math.round(px) + dx, iy = Math.round(py) + dy;
            if (ix >= 0 && iy >= 0 && ix < w && iy < h) mask[iy * w + ix] = 1;
          }
        }
      }
    }
  }
  return dilate > 0 ? dilateMask(mask, w, h, dilate) : mask;
}

/**
 * A scanned underline often carries a faint grey shadow a few pixels below it,
 * outside the detected text box and so outside the strip. Look for it in the
 * source image: rows under the rule whose faint pixels run most of the rule's
 * length are part of the rule, and get erased with it. Requiring a long
 * horizontal run keeps neighbouring letters safe.
 */
function markRuleShadow(mask, image, line, weak) {
  const { strip, crop } = line;
  const u = strip.underline;
  const { origin, ux, uy } = crop;
  const { width: W, height: H, data } = image;
  const tone = lineTone(line);
  const span = Math.abs(tone.paper - tone.dark) || 1;
  const len = u.x1 - u.x0 + 1;
  // Scanned rules often come with a second, very faint line and little
  // end-marks a few pixels lower. Faint rows count only when they run most of
  // the rule's length, so paper noise can't trigger an erase.
  for (let y = u.y0 - 2; y <= u.y1 + 12; y++) {
    const hits = [], faint = [];
    for (let x = u.x0 - 14; x <= u.x1 + 14; x++) {
      const px = Math.round(origin[0] + x * ux[0] + y * uy[0]);
      const py = Math.round(origin[1] + x * ux[1] + y * uy[1]);
      if (px < 0 || py < 0 || px >= W || py >= H) continue;
      const i = (py * W + px) * 4;
      const g = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const cov = tone.dark > tone.paper ? (g - tone.paper) / span : (tone.paper - g) / span;
      if (cov > weak * 0.5) hits.push(py * W + px);
      if (cov > 0.015) faint.push(py * W + px);
    }
    if (hits.length > len * 0.3) for (const i of hits) mask[i] = 1;
    else if (faint.length > len * 0.6) for (const i of faint) mask[i] = 1;
  }
}

function lineTone(line) {
  const { strip } = line;
  const full = strip.inkFull || strip.ink;
  const pv = [], iv = [];
  for (let i = 0; i < full.length; i += 2) (full[i] ? iv : pv).push(strip.gray[i]);
  pv.sort((a, b) => a - b); iv.sort((a, b) => a - b);
  return { paper: pv.length ? pv[pv.length >> 1] : 255, dark: iv.length ? iv[iv.length >> 1] : 0 };
}

/**
 * What to erase for one line, in strip pixels. Hysteresis: everything the
 * ink threshold calls ink, plus any fainter mark (antialias fringe, the grey
 * shadow a scanner leaves under a rule) that lies within `reach` px of it.
 * A binary threshold alone leaves those faint marks behind as ghosts.
 */
export function lineEraseMask(line, { weak = 0.12, reach = 4 } = {}) {
  const { strip } = line;
  const { w, h, gray } = strip;
  const strong = strip.inkFull || strip.ink;
  let pv = [], iv = [];
  for (let i = 0; i < strong.length; i += 2) (strong[i] ? iv : pv).push(gray[i]);
  pv.sort((a, b) => a - b); iv.sort((a, b) => a - b);
  const paper = pv.length ? pv[pv.length >> 1] : 255, dark = iv.length ? iv[iv.length >> 1] : 0;
  const span = Math.abs(paper - dark) || 1;
  const near = dilateMask(strong, w, h, reach);
  const out = new Uint8Array(w * h);
  const lightInk = dark > paper;
  // Only erase across the letters that were read. Icons, bullets and marks
  // that share the text box but are not part of the text stay put.
  const gl = line.glyphs || [];
  const spanL = gl.length ? Math.max(0, Math.min(...gl.map(g => g.cutX0)) - 3) : 0;
  const spanR = gl.length ? Math.min(w - 1, Math.max(...gl.map(g => g.cutX1)) + 3) : w - 1;
  const u = strip.underline;
  for (let i = 0; i < out.length; i++) {
    const x = i % w, y = (i / w) | 0;
    const onRule = u && y >= u.y0 - 2 && y <= u.y1 + 2 && x >= u.x0 - 2 && x <= u.x1 + 2;
    if (!onRule && (x < spanL || x > spanR)) continue;
    if (strong[i]) { out[i] = 1; continue; }
    if (!near[i]) continue;
    const cov = lightInk ? (gray[i] - paper) / span : (paper - gray[i]) / span;
    if (cov > weak) out[i] = 1;
  }
  return out;
}

/** Mask covering each line's whole box rather than just its ink. */
export function boxMask(w, h, lines, { pad = 1, only = null } = {}) {
  const mask = new Uint8Array(w * h);
  for (const line of lines) {
    if (only && !only.includes(line)) continue;
    const { strip, crop } = line;
    const { origin, ux, uy } = crop;
    for (let y = -pad; y < strip.h + pad; y++) {
      for (let x = -pad; x < strip.w + pad; x++) {
        const ix = Math.round(origin[0] + x * ux[0] + y * uy[0]);
        const iy = Math.round(origin[1] + x * ux[1] + y * uy[1]);
        if (ix >= 0 && iy >= 0 && ix < w && iy < h) mask[iy * w + ix] = 1;
      }
    }
  }
  return mask;
}

export function dilateMask(mask, w, h, r) {
  let cur = mask;
  for (let pass = 0; pass < r; pass++) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (cur[i]) { next[i] = 1; continue; }
        if ((x > 0 && cur[i - 1]) || (x < w - 1 && cur[i + 1]) ||
            (y > 0 && cur[i - w]) || (y < h - 1 && cur[i + w])) next[i] = 1;
      }
    }
    cur = next;
  }
  return cur;
}

/**
 * Fill every masked pixel. Returns a new ImageData.
 * method: 'pyramid' reconstructs gradients and texture-average (default),
 *         'solid'   fills each connected hole with its surrounding median —
 *                   crisper on perfectly flat backgrounds.
 */
export function inpaint(imageData, mask, { method = 'pyramid', relax = 24, feather = 1 } = {}) {
  const { width: w, height: h } = imageData;
  const out = new ImageData(new Uint8ClampedArray(imageData.data), w, h);
  let holes = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) holes++;
  if (!holes) return out;

  if (method === 'solid') { fillSolid(out, mask, w, h); return out; }

  // ---- pull: build weighted mip pyramid of the known pixels ----
  const levels = [];
  let cw = w, ch = h;
  let col = new Float32Array(w * h * 3);
  let wt = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const known = mask[i] ? 0 : 1;
    wt[i] = known;
    col[i * 3] = imageData.data[i * 4] * known;
    col[i * 3 + 1] = imageData.data[i * 4 + 1] * known;
    col[i * 3 + 2] = imageData.data[i * 4 + 2] * known;
  }
  levels.push({ col, wt, w: cw, h: ch });
  while (cw > 1 || ch > 1) {
    const nw = Math.max(1, cw >> 1), nh = Math.max(1, ch >> 1);
    const ncol = new Float32Array(nw * nh * 3), nwt = new Float32Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        let r = 0, g = 0, b = 0, sw = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const sx = x * 2 + dx, sy = y * 2 + dy;
            if (sx >= cw || sy >= ch) continue;
            const si = sy * cw + sx, ww = wt[si];
            if (ww <= 0) continue;
            r += col[si * 3]; g += col[si * 3 + 1]; b += col[si * 3 + 2]; sw += ww;
          }
        }
        const ni = y * nw + x;
        if (sw <= 0) continue;
        // `col` holds colour premultiplied by weight, and the weight is clamped
        // to 1 — so the colour has to be renormalised to match, or every level
        // up the chain multiplies the brightness by its child count.
        const cw2 = Math.min(1, sw);
        ncol[ni * 3] = (r / sw) * cw2;
        ncol[ni * 3 + 1] = (g / sw) * cw2;
        ncol[ni * 3 + 2] = (b / sw) * cw2;
        nwt[ni] = cw2;
      }
    }
    col = ncol; wt = nwt; cw = nw; ch = nh;
    levels.push({ col, wt, w: cw, h: ch });
  }

  // ---- push: blend coarse estimates down into the unknown pixels ----
  for (let L = levels.length - 2; L >= 0; L--) {
    const fine = levels[L], coarse = levels[L + 1];
    for (let y = 0; y < fine.h; y++) {
      for (let x = 0; x < fine.w; x++) {
        const fi = y * fine.w + x;
        if (fine.wt[fi] >= 1) continue;
        // bilinear sample of the coarse level
        const gx = Math.min(coarse.w - 1, Math.max(0, (x - 0.5) / 2));
        const gy = Math.min(coarse.h - 1, Math.max(0, (y - 0.5) / 2));
        const x0 = Math.floor(gx), y0 = Math.floor(gy);
        const x1 = Math.min(coarse.w - 1, x0 + 1), y1 = Math.min(coarse.h - 1, y0 + 1);
        const tx = gx - x0, ty = gy - y0;
        let r = 0, g = 0, b = 0, sw = 0;
        for (const [cx, cy, ww] of [[x0, y0, (1 - tx) * (1 - ty)], [x1, y0, tx * (1 - ty)], [x0, y1, (1 - tx) * ty], [x1, y1, tx * ty]]) {
          const ci = cy * coarse.w + cx, cwt = coarse.wt[ci];
          if (cwt <= 0) continue;
          const k = ww * cwt;
          r += (coarse.col[ci * 3] / cwt) * k;
          g += (coarse.col[ci * 3 + 1] / cwt) * k;
          b += (coarse.col[ci * 3 + 2] / cwt) * k;
          sw += k;
        }
        if (sw <= 0) continue;
        const a = fine.wt[fi];            // how much real data this pixel has
        const inv = 1 - a;
        fine.col[fi * 3]     += (r / sw) * inv;
        fine.col[fi * 3 + 1] += (g / sw) * inv;
        fine.col[fi * 3 + 2] += (b / sw) * inv;
        fine.wt[fi] = a + inv;
      }
    }
  }

  const base = levels[0];
  const est = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const ww = base.wt[i] || 1;
    est[i * 3] = base.col[i * 3] / ww;
    est[i * 3 + 1] = base.col[i * 3 + 1] / ww;
    est[i * 3 + 2] = base.col[i * 3 + 2] / ww;
  }

  // ---- relax: Jacobi smoothing inside the hole only, boundary pinned ----
  if (relax > 0) {
    const tmp = new Float32Array(est.length);
    const idxs = [];
    for (let i = 0; i < w * h; i++) if (mask[i]) idxs.push(i);
    for (let it = 0; it < relax; it++) {
      tmp.set(est);
      for (const i of idxs) {
        const x = i % w, y = (i / w) | 0;
        let r = 0, g = 0, b = 0, n = 0;
        if (x > 0)     { r += tmp[(i - 1) * 3]; g += tmp[(i - 1) * 3 + 1]; b += tmp[(i - 1) * 3 + 2]; n++; }
        if (x < w - 1) { r += tmp[(i + 1) * 3]; g += tmp[(i + 1) * 3 + 1]; b += tmp[(i + 1) * 3 + 2]; n++; }
        if (y > 0)     { r += tmp[(i - w) * 3]; g += tmp[(i - w) * 3 + 1]; b += tmp[(i - w) * 3 + 2]; n++; }
        if (y < h - 1) { r += tmp[(i + w) * 3]; g += tmp[(i + w) * 3 + 1]; b += tmp[(i + w) * 3 + 2]; n++; }
        if (!n) continue;
        est[i * 3] = r / n; est[i * 3 + 1] = g / n; est[i * 3 + 2] = b / n;
      }
    }
  }

  // ---- composite, feathering the last pixel so there is no hard rim ----
  const soft = feather > 0 ? softness(mask, w, h, feather) : null;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    const a = soft ? soft[i] : 1;
    for (let c = 0; c < 3; c++) {
      const orig = imageData.data[i * 4 + c];
      out.data[i * 4 + c] = est[i * 3 + c] * a + orig * (1 - a);
    }
    out.data[i * 4 + 3] = 255;
  }
  return out;
}

/** 1 deep inside the hole, ramping down over `r` px at its edge. */
function softness(mask, w, h, r) {
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? Infinity : 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (!mask[i]) continue;
    let m = Infinity;
    if (x > 0) m = Math.min(m, d[i - 1] + 1);
    if (y > 0) m = Math.min(m, d[i - w] + 1);
    d[i] = Math.min(d[i], m);
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; if (!mask[i]) continue;
    let m = d[i];
    if (x < w - 1) m = Math.min(m, d[i + 1] + 1);
    if (y < h - 1) m = Math.min(m, d[i + w] + 1);
    d[i] = m;
  }
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = mask[i] ? Math.min(1, d[i] / (r + 1)) : 0;
  return out;
}

/** Flat fill: each connected hole takes the median colour of the ring around it. */
function fillSolid(out, mask, w, h) {
  const ring = dilateMask(mask, w, h, 3);
  const rs = [], gs = [], bs = [];
  for (let i = 0; i < w * h; i++) {
    if (ring[i] && !mask[i]) { rs.push(out.data[i * 4]); gs.push(out.data[i * 4 + 1]); bs.push(out.data[i * 4 + 2]); }
  }
  if (!rs.length) return;
  const med = (a) => { a.sort((x, y) => x - y); return a[a.length >> 1]; };
  const r = med(rs), g = med(gs), b = med(bs);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    out.data[i * 4] = r; out.data[i * 4 + 1] = g; out.data[i * 4 + 2] = b; out.data[i * 4 + 3] = 255;
  }
}

/** Median ink colour of a line, from the pixels its own mask marks as ink. */
export function inkColor(line) {
  const { strip } = line;
  const d = strip.imageData.data;
  const rs = [], gs = [], bs = [];
  for (let i = 0; i < strip.ink.length; i++) {
    if (!strip.ink[i]) continue;
    // Skip edge pixels: antialiasing blends them toward the background.
    const x = i % strip.w, y = (i / strip.w) | 0;
    if (x === 0 || y === 0 || x === strip.w - 1 || y === strip.h - 1) continue;
    if (!strip.ink[i - 1] || !strip.ink[i + 1] || !strip.ink[i - strip.w] || !strip.ink[i + strip.w]) continue;
    rs.push(d[i * 4]); gs.push(d[i * 4 + 1]); bs.push(d[i * 4 + 2]);
  }
  if (!rs.length) { // very thin type: fall back to all ink pixels
    for (let i = 0; i < strip.ink.length; i++) {
      if (!strip.ink[i]) continue;
      rs.push(d[i * 4]); gs.push(d[i * 4 + 1]); bs.push(d[i * 4 + 2]);
    }
  }
  if (!rs.length) return '#000000';
  const med = (a) => { a.sort((x, y) => x - y); return a[a.length >> 1] | 0; };
  const hex = (v) => v.toString(16).padStart(2, '0');
  return '#' + hex(med(rs)) + hex(med(gs)) + hex(med(bs));
}

/** Axis-aligned source-image box around a line's crop, grown by `margin`. */
function lineBox(line, margin, w, h) {
  const { origin, ux, uy } = line.crop;
  const pts = [[0, 0], [line.strip.w, 0], [0, line.strip.h], [line.strip.w, line.strip.h]]
    .map(([x, y]) => [origin[0] + x * ux[0] + y * uy[0], origin[1] + x * ux[1] + y * uy[1]]);
  return {
    x0: Math.max(0, Math.floor(Math.min(...pts.map(p => p[0])) - margin)),
    y0: Math.max(0, Math.floor(Math.min(...pts.map(p => p[1])) - margin)),
    x1: Math.min(w, Math.ceil(Math.max(...pts.map(p => p[0])) + margin)),
    y1: Math.min(h, Math.ceil(Math.max(...pts.map(p => p[1])) + margin)),
  };
}

/**
 * Erase only the given lines. Everything else stays byte-identical to the
 * source, so untouched text keeps its original pixels. Each erased line is
 * inpainted inside a local window (merged where windows overlap), which is
 * both faster and more faithful than one pass over the whole page.
 */
export async function eraseLines(imageData, lines, { dilate = 2, method = 'pyramid', relax = 24, grain = true, net = null, allText = null } = {}) {
  const { width: w, height: h } = imageData;
  const plate = new ImageData(new Uint8ClampedArray(imageData.data), w, h);
  if (!lines.length) return { plate, mask: new Uint8Array(w * h) };
  // What to erase: the edited lines. A learned fill reproduces whatever
  // context it sees — including the faint rim of old letters — so it gets a
  // wider margin.
  const fill = textMask(w, h, lines, { dilate, image: imageData });
  // What must never be SAMPLED: every text line on the page, edited or not.
  // Otherwise the letters of neighbouring lines bleed into the fill as dark
  // smears. (Decoration such as a faint watermark is background and stays.)
  const exclude = textMask(w, h, allText && allText.length ? allText : lines, { dilate: dilate + 1, image: imageData });
  for (let i = 0; i < fill.length; i++) if (fill[i]) exclude[i] = 1;

  // One region, one solve, for all edited zones at once: the bounding box of
  // every edited line plus a generous margin of background to learn from.
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (const l of lines) {
    const bx = lineBox(l, Math.max(24, l.strip.h * 1.5), w, h);
    x0 = Math.min(x0, bx.x0); y0 = Math.min(y0, bx.y0); x1 = Math.max(x1, bx.x1); y1 = Math.max(y1, bx.y1);
  }
  const bw = x1 - x0, bh = y1 - y0;
  if (bw < 2 || bh < 2) return { plate, mask: fill };
  const cut = (m) => {
    const out = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) out[y * bw + x] = m[(y0 + y) * w + x0 + x];
    return out;
  };
  const sub = new ImageData(bw, bh);
  for (let y = 0; y < bh; y++) {
    const r = ((y0 + y) * w + x0) * 4;
    sub.data.set(imageData.data.subarray(r, r + bw * 4), y * bw * 4);
  }
  const subFill = cut(fill), subEx = cut(exclude);

  let filled;
  {
    // smooth solve with all text as unknown; only background is sampled
    filled = inpaint(sub, subEx, { method, relax });
    if (grain) addGrain(filled, sub, subEx, bw, bh, (x0 * 73856093) ^ (y0 * 19349663));
  }
  // write back only the edited zones — every other pixel stays original
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (!subFill[y * bw + x]) continue;
      const s2 = (y * bw + x) * 4, d = ((y0 + y) * w + x0 + x) * 4;
      plate.data[d] = filled.data[s2]; plate.data[d + 1] = filled.data[s2 + 1]; plate.data[d + 2] = filled.data[s2 + 2];
    }
  }
  return { plate, mask: fill };
}

/** Median paper colour of a line's strip, as [r, g, b]. */
export function paperColor(line) {
  const { strip } = line;
  const d = strip.imageData.data, full = strip.inkFull || strip.ink;
  const rs = [], gs = [], bs = [];
  for (let i = 0; i < full.length; i += 3) {
    if (full[i]) continue;
    rs.push(d[i * 4]); gs.push(d[i * 4 + 1]); bs.push(d[i * 4 + 2]);
  }
  const med = (a) => { a.sort((x, y) => x - y); return a.length ? a[a.length >> 1] : 255; };
  return [med(rs), med(gs), med(bs)];
}

/**
 * Inpainting reconstructs the smooth background, but a scan or photo also has
 * grain, and a perfectly clean patch reads as an edit. Put the grain back:
 * take the high-frequency residual (pixel minus its local mean) of nearby
 * paper and copy it into the hole in small blocks, so the noise keeps its
 * texture and scale rather than becoming synthetic static. Deterministic per
 * window, so re-rendering never makes the grain flicker.
 */
export function addGrain(filled, src, hole, w, h, seed) {
  const B = 6, R = 2;
  // residual of the source = pixel - box mean (radius R), per channel
  const mean = new Float32Array(w * h * 3);
  for (let c = 0; c < 3; c++) {
    const row = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      let acc = 0;
      for (let x = -R; x <= R; x++) acc += src.data[(y * w + Math.min(w - 1, Math.max(0, x))) * 4 + c];
      for (let x = 0; x < w; x++) {
        row[y * w + x] = acc / (2 * R + 1);
        const xo = Math.max(0, x - R), xi = Math.min(w - 1, x + R + 1);
        acc += src.data[(y * w + xi) * 4 + c] - src.data[(y * w + xo) * 4 + c];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -R; y <= R; y++) acc += row[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        mean[(y * w + x) * 3 + c] = acc / (2 * R + 1);
        const yo = Math.max(0, y - R), yi = Math.min(h - 1, y + R + 1);
        acc += row[yi * w + x] - row[yo * w + x];
      }
    }
  }
  // usable source blocks: fully clear of the hole (with a margin)
  const near = dilateMask(hole, w, h, R + 2);
  let clean = [];
  for (let y = 0; y + B <= h; y += 2) {
    for (let x = 0; x + B <= w; x += 2) {
      let ok = true;
      for (let yy = 0; yy < B && ok; yy++) for (let xx = 0; xx < B; xx++) if (near[(y + yy) * w + x + xx]) { ok = false; break; }
      if (ok) clean.push([x, y]);
    }
  }
  if (!clean.length) return;
  // Grain only, never structure: a block that grazes an unedited mark (the
  // edge of another line, a watermark, a stamp) has outlier residuals.
  const res = [];
  for (let i = 0; i < w * h; i += 3) if (!near[i]) res.push(Math.abs(src.data[i * 4] - mean[i * 3]));
  res.sort((a, b) => a - b);
  const sigma = Math.max(0.5, (res[res.length >> 1] || 0) * 1.4826);
  const limit = sigma * 3.5 + 1;
  const quiet = clean.filter(([x, y]) => {
    for (let yy = 0; yy < B; yy++) for (let xx = 0; xx < B; xx++) {
      const i = (y + yy) * w + x + xx;
      for (let c = 0; c < 3; c++) if (Math.abs(src.data[i * 4 + c] - mean[i * 3 + c]) > limit) return false;
    }
    return true;
  });
  if (quiet.length) clean = quiet;
  let st = (seed >>> 0) || 1;
  const rnd = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return st / 4294967296; };
  for (let by = 0; by < h; by += B) {
    for (let bx = 0; bx < w; bx += B) {
      let any = false;
      for (let yy = 0; yy < B && !any; yy++) for (let xx = 0; xx < B; xx++) {
        const x = bx + xx, y = by + yy;
        if (x < w && y < h && hole[y * w + x]) { any = true; break; }
      }
      if (!any) continue;
      const [sx, sy] = clean[(rnd() * clean.length) | 0];
      for (let yy = 0; yy < B; yy++) {
        for (let xx = 0; xx < B; xx++) {
          const x = bx + xx, y = by + yy;
          if (x >= w || y >= h || !hole[y * w + x]) continue;
          const si = (sy + yy) * w + sx + xx, di = y * w + x;
          for (let c = 0; c < 3; c++) {
            const res = src.data[si * 4 + c] - mean[si * 3 + c];
            filled.data[di * 4 + c] = Math.max(0, Math.min(255, filled.data[di * 4 + c] + res));
          }
        }
      }
    }
  }
}

/**
 * Mask of every text line on the page (the "never sample from here" set),
 * built once per read and shared by every per-line erase.
 */
export function allTextMask(w, h, lines, image, dilate = 3) {
  return textMask(w, h, lines, { dilate, image });
}

/**
 * Erase ONE line into a small patch: the line's own region, filled from true
 * background only (every text pixel on the page is excluded from sampling),
 * returning just the pixels to paste. Patches don't depend on the new text —
 * only on which line is edited — so they are computed ahead of time and an
 * edit shows its clean background immediately.
 */
let worker = null, workerSeq = 0;
const pending = new Map();
/** PatchMatch in a module worker, so typing stays smooth while it works. */
function patchInWorker(img, hole, exclude, seed) {
  if (!worker) {
    worker = new Worker(new URL('./patchworker.js', import.meta.url), { type: 'module' });
    worker.onerror = (e) => { for (const [id, p] of pending) { pending.delete(id); p(null, e); } };
    worker.onmessage = (e) => { const p = pending.get(e.data.id); pending.delete(e.data.id); p(e.data.data); };
  }
  const id = ++workerSeq;
  const data = new Uint8ClampedArray(img.data);
  return new Promise((resolve) => {
    pending.set(id, (buf) => resolve(new ImageData(new Uint8ClampedArray(buf), img.width, img.height)));
    worker.postMessage({ id, w: img.width, h: img.height, data: data.buffer, hole, exclude, seed }, [data.buffer]);
  });
}

/**
 * Which fill works for THIS background? Move a copy of the hole onto nearby
 * clean background, fill it with each method, and compare with the real
 * pixels that were there. Smooth reconstruction wins on soft photos and
 * gradients; PatchMatch wins on anything with structure (stripes, textures).
 */
async function pickFill(sub, hole, blocked, w, h, lineH, seed, grain, relax, aiFill = null) {
  let hx0 = w, hy0 = h, hx1 = -1, hy1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (hole[y * w + x]) {
    if (x < hx0) hx0 = x; if (x > hx1) hx1 = x; if (y < hy0) hy0 = y; if (y > hy1) hy1 = y;
  }
  if (hx1 < 0) return 'pyramid';
  const hh = hy1 - hy0 + 1, hw = hx1 - hx0 + 1;
  // Several spots around the text: one spot can land on background unlike the
  // text's own (a bright band, a dark corner); the sum reflects the whole area.
  const offsets = [[0, -(hh + 8)], [0, hh + 8], [-Math.round(hw / 2), 0], [Math.round(hw / 2), 0],
                   [0, -2 * (hh + 8)], [0, 2 * (hh + 8)], [-Math.round(hw / 3), -(hh + 8)], [Math.round(hw / 3), hh + 8]];
  let eSmooth = 0, ePatch = 0, tests = 0;
  const kept = [];
  for (const [dx, dy] of offsets) {
    if (tests >= 3) break;   // KeyPDF: 3 held-out spots (was 6) — each costs a PatchMatch
    const test = new Uint8Array(w * h);
    let n = 0, clean = 0;
    for (let y = hy0; y <= hy1; y++) for (let x = hx0; x <= hx1; x++) {
      if (!hole[y * w + x]) continue;
      const X = x + dx, Y = y + dy;
      if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
      const j = Y * w + X;
      n++;
      if (blocked[j]) continue;                  // skip what overlaps text; test the rest
      test[j] = 1; clean++;
    }
    if (clean < 50 || clean < n * 0.6) continue;
    const unknown = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) unknown[i] = test[i] | blocked[i];
    const err = (img) => {
      let e = 0;
      for (let i = 0; i < w * h; i++) if (test[i]) e += (Math.abs(img.data[i * 4] - sub.data[i * 4]) + Math.abs(img.data[i * 4 + 1] - sub.data[i * 4 + 1]) + Math.abs(img.data[i * 4 + 2] - sub.data[i * 4 + 2])) / 3;
      return e / clean;
    };
    const smooth = inpaint(sub, unknown, { method: 'pyramid', relax });
    if (grain) addGrain(smooth, sub, unknown, w, h, seed + tests);
    const patch = await patchInWorker(sub, test, unknown, seed + tests);
    const ep = err(patch);
    eSmooth += err(smooth); ePatch += ep; tests++;
    if (aiFill && kept.length < 2) kept.push({ test, unknown, err, ep });
  }
  if (!tests) return 'patch';   // nowhere clean to test: content-aware is the safer bet
  if (!(ePatch < eSmooth)) return 'pyramid';
  // KeyPDF: textured background (PatchMatch beat the smooth fill) — try the
  // MI-GAN eraser on the same held-out spots; it wins only if it's better.
  if (aiFill && kept.length) {
    let eAi = 0, eP = 0;
    for (const k of kept) {
      try {
        const g = await aiFill(sub, k.unknown, { only: k.test });
        eAi += k.err(g); eP += k.ep;
      } catch (_) { return 'patch'; }
    }
    if (eAi < eP) return 'gan';
  }
  return 'patch';
}

export async function erasePatch(imageData, line, exclude, { dilate = 2, method = 'pyramid', relax = 24, grain = true, aiFill = null } = {}) {
  const { width: w, height: h } = imageData;
  const fill = textMask(w, h, [line], { dilate, image: imageData });
  // PatchMatch copies from the surroundings, so give it more background to choose from
  const r = lineBox(line, Math.max(24, line.strip.h * (method === 'pyramid' ? 1.5 : 2.5)), w, h);
  const bw = r.x1 - r.x0, bh = r.y1 - r.y0;
  if (bw < 2 || bh < 2) return null;
  const sub = new ImageData(bw, bh);
  let subFill = new Uint8Array(bw * bh);
  const subOther = new Uint8Array(bw * bh), subEx = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    const row = ((r.y0 + y) * w + r.x0) * 4;
    sub.data.set(imageData.data.subarray(row, row + bw * 4), y * bw * 4);
    for (let x = 0; x < bw; x++) {
      const i = (r.y0 + y) * w + r.x0 + x;
      subFill[y * bw + x] = fill[i];
      subOther[y * bw + x] = !fill[i] && exclude ? exclude[i] : 0;   // other text: never grow into it
    }
  }
  // cover shadows, glows and compression ringing, not just the ink
  // (edge margin grows with the lettering: a shadow's soft tail on 150px type
  // is several pixels wide, on 12px type it is one)
  subFill = growMaskByResidual(sub, subFill, subOther, bw, bh, {
    reach: Math.max(8, Math.round(line.strip.h * 0.3)),
    edge: 1 + Math.round(line.strip.h * 0.02),
  });
  for (let i = 0; i < bw * bh; i++) subEx[i] = subFill[i] | subOther[i];
  const seed = (r.x0 * 73856093) ^ (r.y0 * 19349663);
  if (method === 'auto') method = await pickFill(sub, subFill, subEx, bw, bh, line.strip.h, seed, grain, relax, aiFill);
  let filled, chosen = method;
  if (method === 'patch') {
    // content-aware: rebuild the hole from real background patches (PatchMatch),
    // never copying from any text; it carries the paper's own grain
    filled = await patchInWorker(sub, subFill, subEx, (r.x0 * 73856093) ^ (r.y0 * 19349663));
  } else if (method === 'gan' && aiFill) {
    // Generative fill gets the complete exclusion mask so it cannot use text
    // from neighbouring lines as context.  Only subFill is pasted afterwards.
    filled = await aiFill(sub, subEx);
  } else {
    filled = inpaint(sub, subEx, { method, relax });
    if (grain) addGrain(filled, sub, subEx, bw, bh, (r.x0 * 73856093) ^ (r.y0 * 19349663));
  }
  return { x0: r.x0, y0: r.y0, w: bw, h: bh, fill: subFill, data: filled.data, method: chosen };
}

/** Paste patches onto a copy of the original. */
export function applyPatches(imageData, patches) {
  const { width: w, height: h } = imageData;
  const plate = new ImageData(new Uint8ClampedArray(imageData.data), w, h);
  const mask = new Uint8Array(w * h);
  for (const p of patches) {
    if (!p) continue;
    for (let y = 0; y < p.h; y++) {
      for (let x = 0; x < p.w; x++) {
        const k = y * p.w + x;
        if (!p.fill[k]) continue;
        const i = (p.y0 + y) * w + p.x0 + x;
        mask[i] = 1;
        plate.data[i * 4] = p.data[k * 4]; plate.data[i * 4 + 1] = p.data[k * 4 + 1]; plate.data[i * 4 + 2] = p.data[k * 4 + 2];
      }
    }
  }
  return { plate, mask };
}

/**
 * Grow an erase mask to cover everything the text did to the image, not just
 * its ink: drop shadows, glows, outlines, JPEG ringing around sharp edges.
 *
 * Estimate the background with the text removed, then measure how far each
 * pixel near the text deviates from that estimate, relative to the natural
 * texture level of the surroundings. Deviations that are coherent AND touch
 * the text are part of it; they join the mask, and the estimate is redone.
 * Real photo detail next to the letters is no more "deviant" than photo
 * detail anywhere else, so it stays.
 */
export function growMaskByResidual(img, fill, exclude, w, h, { reach = 12, iters = 2, k = 3, edge = 1 } = {}) {
  let mask = fill.slice();
  // Brightness AND colour: JPEG stores colour at half resolution, so strong
  // lettering leaves a colour-only fringe (e.g. pink next to dark green) that
  // a brightness test cannot see.
  const chans = [
    (d, i) => 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2],          // Y
    (d, i) => -0.169 * d[i * 4] - 0.331 * d[i * 4 + 1] + 0.5 * d[i * 4 + 2],           // Cb
    (d, i) => 0.5 * d[i * 4] - 0.419 * d[i * 4 + 1] - 0.081 * d[i * 4 + 2],            // Cr
  ];
  const orMask = (a, b2) => { const o = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) o[i] = a[i] | (b2 ? b2[i] : 0); return o; };
  const blurIn = (e, hole, r = 3) => {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let acc = 0, n = 0;
      for (let d = -r; d <= r; d++) { const X = x + d; if (X < 0 || X >= w || !hole[y * w + X]) continue; acc += e[y * w + X]; n++; }
      tmp[y * w + x] = n ? acc / n : 0;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let acc = 0, n = 0;
      for (let d = -r; d <= r; d++) { const Y = y + d; if (Y < 0 || Y >= h || !hole[Y * w + x]) continue; acc += tmp[Y * w + x]; n++; }
      out[y * w + x] = n ? acc / n : 0;
    }
    return out;
  };
  // Predict a region from OUTSIDE it (so a shadow cannot predict itself) and
  // return per-channel, locally averaged signed errors: a shadow, glow or
  // colour fringe is a coherent shift, photo texture averages out.
  const errors = (hole) => {
    const B = inpaint(img, orMask(hole, exclude), { method: 'pyramid', relax: 12, feather: 0 });
    return chans.map(f => {
      const e = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) e[i] = hole[i] ? f(img.data, i) - f(B.data, i) : 0;
      return blurIn(e, hole);
    });
  };
  for (let it = 0; it < iters; it++) {
    const d1 = dilateMask(mask, w, h, reach), d2 = dilateMask(d1, w, h, reach);
    const e1 = errors(d1), e2 = errors(d2);
    // per-channel noise level from the control ring, farther out
    const thr = e2.map((e, c) => {
      const v = [];
      for (let i = 0; i < w * h; i += 2) if (d2[i] && !d1[i] && !(exclude && exclude[i])) v.push(Math.abs(e[i]));
      v.sort((x, y) => x - y);
      const sigma = v.length ? v[v.length >> 1] * 1.4826 : 3;
      return Math.max(c === 0 ? 5 : 3, k * sigma);
    });
    const deviant = (j) => Math.abs(e1[0][j]) >= thr[0] || Math.abs(e1[1][j]) >= thr[1] || Math.abs(e1[2][j]) >= thr[2];
    const next = mask.slice();
    const q = [];
    for (let i = 0; i < w * h; i++) if (mask[i]) q.push(i);
    let added = 0;
    while (q.length) {
      const i = q.pop(), x = i % w, y = (i / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const j = Y * w + X;
        if (next[j] || !d1[j] || (exclude && exclude[j]) || !deviant(j)) continue;
        next[j] = 1; added++; q.push(j);
      }
    }
    mask = next;
    if (!added) break;
  }
  return dilateMask(mask, w, h, edge);
}
