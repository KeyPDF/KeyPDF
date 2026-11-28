// imaging.js — raster preprocessing: gray, threshold, deskew, connected components.

export function imageDataFromSource(src, maxDim = 2600) {
  const w0 = src.naturalWidth || src.width, h0 = src.naturalHeight || src.height;
  const s = Math.min(1, maxDim / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * s)), h = Math.max(1, Math.round(h0 * s));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

export function toGray(id) {
  const { data, width: w, height: h } = id;
  const g = new Float32Array(w * h);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    const a = data[p + 3] / 255;
    // composite onto white so transparent PNG logos behave like paper
    const r = data[p] * a + 255 * (1 - a), gg = data[p + 1] * a + 255 * (1 - a), b = data[p + 2] * a + 255 * (1 - a);
    g[i] = 0.299 * r + 0.587 * gg + 0.114 * b;
  }
  return g;
}

export function histogram(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[Math.max(0, Math.min(255, gray[i] | 0))]++;
  return hist;
}

export function otsu(gray) {
  const hist = histogram(gray), total = gray.length;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

/** true when ink is darker than the background (normal paper). */
export function inkIsDark(gray, w, h) {
  let border = 0, n = 0;
  const step = Math.max(1, Math.floor(Math.min(w, h) / 200));
  for (let x = 0; x < w; x += step) { border += gray[x] + gray[(h - 1) * w + x]; n += 2; }
  for (let y = 0; y < h; y += step) { border += gray[y * w] + gray[y * w + w - 1]; n += 2; }
  const borderMean = border / n;
  let all = 0; for (let i = 0; i < gray.length; i += 7) all += gray[i];
  const mean = all / Math.ceil(gray.length / 7);
  return borderMean >= mean;
}

/** Integral-image adaptive (Bradley) threshold. Returns Uint8Array, 1 = ink. */
export function binarize(gray, w, h, opts = {}) {
  const { mode = 'otsu', invert = false, block = 0, bias = 0.12, manual = null } = opts;
  const ink = new Uint8Array(w * h);
  if (mode === 'adaptive') {
    const S = block > 2 ? block | 0 : Math.max(9, (Math.min(w, h) / 12) | 0) | 1;
    const half = S >> 1;
    const ii = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) { row += gray[y * w + x]; ii[(y + 1) * (w + 1) + x + 1] = ii[y * (w + 1) + x + 1] + row; }
    }
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - half), y1 = Math.min(h - 1, y + half);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - half), x1 = Math.min(w - 1, x + half);
        const cnt = (x1 - x0 + 1) * (y1 - y0 + 1);
        const s = ii[(y1 + 1) * (w + 1) + x1 + 1] - ii[y0 * (w + 1) + x1 + 1] - ii[(y1 + 1) * (w + 1) + x0] + ii[y0 * (w + 1) + x0];
        const local = s / cnt;
        const dark = gray[y * w + x] < local * (1 - bias);
        ink[y * w + x] = (invert ? !dark : dark) ? 1 : 0;
      }
    }
    return ink;
  }
  const t = manual != null ? manual : otsu(gray);
  for (let i = 0; i < ink.length; i++) {
    const dark = gray[i] < t;
    ink[i] = (invert ? !dark : dark) ? 1 : 0;
  }
  return ink;
}

/** Skew estimate by maximising the variance of the horizontal projection. */
export function estimateSkew(ink, w, h, range = 8, step = 0.25) {
  let best = 0, bestScore = -1;
  const sub = Math.max(1, Math.floor(w / 900));
  for (let a = -range; a <= range; a += step) {
    const rad = a * Math.PI / 180, tanA = Math.tan(rad);
    const proj = new Float64Array(h);
    for (let y = 0; y < h; y += sub) {
      for (let x = 0; x < w; x += sub) {
        if (!ink[y * w + x]) continue;
        const yy = (y + (x - w / 2) * tanA) | 0;
        if (yy >= 0 && yy < h) proj[yy]++;
      }
    }
    let m = 0; for (let i = 0; i < h; i++) m += proj[i]; m /= h;
    let v = 0; for (let i = 0; i < h; i++) { const d = proj[i] - m; v += d * d; }
    if (v > bestScore) { bestScore = v; best = a; }
  }
  return best;
}

export function rotateImageData(id, deg) {
  if (Math.abs(deg) < 0.01) return id;
  const rad = deg * Math.PI / 180, { width: w, height: h } = id;
  const c = new OffscreenCanvas(w, h), ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.translate(w / 2, h / 2); ctx.rotate(-rad); ctx.translate(-w / 2, -h / 2);
  const tmp = new OffscreenCanvas(w, h); tmp.getContext('2d').putImageData(id, 0, 0);
  ctx.drawImage(tmp, 0, 0);
  return ctx.getImageData(0, 0, w, h);
}

/** 8-connected components via union-find. Returns boxes sorted by area desc. */
export function connectedComponents(ink, w, h, minArea = 2) {
  const labels = new Int32Array(w * h).fill(-1);
  const parent = [];
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x; if (!ink[i]) continue;
      let best = -1;
      for (const [dx, dy] of [[-1, 0], [-1, -1], [0, -1], [1, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w) continue;
        const nl = labels[ny * w + nx]; if (nl < 0) continue;
        if (best < 0) best = nl; else union(best, nl);
      }
      if (best < 0) { best = parent.length; parent.push(best); }
      labels[i] = best;
    }
  }
  const map = new Map(), boxes = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (labels[i] < 0) continue;
    const r = find(labels[i]); labels[i] = r;
    let b = map.get(r);
    if (!b) { b = { x0: x, y0: y, x1: x, y1: y, area: 0, root: r }; map.set(r, b); boxes.push(b); }
    if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x;
    if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
    b.area++;
  }
  return { labels, boxes: boxes.filter(b => b.area >= minArea) };
}

/** Bilinear resample of a 0/1 mask into a Float32 coverage map. */
export function resampleMask(src, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh);
  const sx = sw / dw, sy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const fy0 = y * sy, fy1 = fy0 + sy;
    const y0 = Math.floor(fy0), y1 = Math.min(sh, Math.ceil(fy1));
    for (let x = 0; x < dw; x++) {
      const fx0 = x * sx, fx1 = fx0 + sx;
      const x0 = Math.floor(fx0), x1 = Math.min(sw, Math.ceil(fx1));
      let acc = 0, wgt = 0;
      for (let yy = y0; yy < y1; yy++) {
        const cy = Math.min(fy1, yy + 1) - Math.max(fy0, yy);
        for (let xx = x0; xx < x1; xx++) {
          const cx = Math.min(fx1, xx + 1) - Math.max(fx0, xx);
          const a = cx * cy; acc += src[yy * sw + xx] * a; wgt += a;
        }
      }
      out[y * dw + x] = wgt > 0 ? acc / wgt : 0;
    }
  }
  return out;
}

export function maskToCanvas(mask, w, h, { scale = 1, color = '#111', bg = null } = {}) {
  const c = new OffscreenCanvas(Math.max(1, w * scale), Math.max(1, h * scale));
  const ctx = c.getContext('2d');
  const id = ctx.createImageData(w, h);
  const [r, g, b] = hexToRgb(color);
  for (let i = 0; i < w * h; i++) {
    const v = typeof mask[i] === 'number' ? Math.min(1, Math.max(0, mask[i])) : 0;
    id.data[i * 4] = r; id.data[i * 4 + 1] = g; id.data[i * 4 + 2] = b; id.data[i * 4 + 3] = (v * 255) | 0;
  }
  const t = new OffscreenCanvas(w, h); t.getContext('2d').putImageData(id, 0, 0);
  if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.imageSmoothingEnabled = scale < 1;
  ctx.drawImage(t, 0, 0, c.width, c.height);
  return c;
}

function hexToRgb(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [17, 17, 17];
}

/* ---------------- deskew ---------------- */

/**
 * Text-size blobs: connected components that look like letters (not specks,
 * rules, photos or stamps). Computed on a downsampled copy for speed; boxes
 * are returned in full-resolution coordinates.
 */
export function letterBlobs(gray, w, h, { invert = null } = {}) {
  const s = Math.max(1, Math.ceil(Math.max(w, h) / 1600));
  const dw = Math.ceil(w / s), dh = Math.ceil(h / s);
  const small = s === 1 ? gray : (() => {
    const g = new Float32Array(dw * dh);
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
      let acc = 0, n = 0;
      for (let yy = y * s; yy < Math.min(h, y * s + s); yy++) for (let xx = x * s; xx < Math.min(w, x * s + s); xx++) { acc += gray[yy * w + xx]; n++; }
      g[y * dw + x] = acc / n;
    }
    return g;
  })();
  const dark = invert == null ? inkIsDark(small, dw, dh) : !invert;
  const ink = binarize(small, dw, dh, { mode: 'adaptive', invert: !dark });
  const { boxes } = connectedComponents(ink, dw, dh, 4);
  const hs = boxes.map(b => b.y1 - b.y0 + 1).filter(v => v >= 3).sort((a, b) => a - b);
  const medH = hs.length ? hs[hs.length >> 1] : 8;
  const letters = boxes.filter(b => {
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    return bh >= 3 && bh <= medH * 3 && bw <= medH * 4 && b.area >= 6 && b.area / (bw * bh) > 0.08;
  });
  return { letters: letters.map(b => ({ x0: b.x0 * s, y0: b.y0 * s, x1: (b.x1 + 1) * s, y1: (b.y1 + 1) * s })), scale: s, dark };
}

/**
 * Page skew in degrees (positive = text rises to the right), from letter
 * baselines. Each letter contributes its bottom-centre point; at the true
 * angle those points collapse onto a few horizontal lines, so the histogram
 * of y - x*tan(a) is as peaked as it can be. Coarse-to-fine over +-15 deg.
 */
export function estimateSkewFine(letters, w, h) {
  if (letters.length < 12) return { angle: 0, confidence: 0 };
  const pts = letters.map(b => [(b.x0 + b.x1) / 2 - w / 2, b.y1]);
  const hs = letters.map(b => b.y1 - b.y0).sort((a, b) => a - b);
  const bin = Math.max(1, hs[hs.length >> 1] / 4);
  const score = (deg) => {
    const t = Math.tan(deg * Math.PI / 180);
    const hist = new Map();
    for (const [x, y] of pts) {
      const k = Math.round((y + x * t) / bin);
      hist.set(k, (hist.get(k) || 0) + 1);
    }
    let e = 0;
    for (const v of hist.values()) e += v * v;
    return e;
  };
  let best = 0, bestE = -1, base = score(0);
  for (let d = -15; d <= 15; d += 0.5) { const e = score(d); if (e > bestE) { bestE = e; best = d; } }
  for (const step of [0.1, 0.02]) {
    const c = best;
    for (let d = c - step * 5; d <= c + step * 5; d += step) { const e = score(d); if (e > bestE) { bestE = e; best = d; } }
  }
  return { angle: +best.toFixed(2), confidence: base ? bestE / base : 0 };
}

/** Median colour of the image border — the paper, for filling rotated corners. */
export function borderColor(id) {
  const { data, width: w, height: h } = id;
  const rs = [], gs = [], bs = [];
  const take = (x, y) => { const i = (y * w + x) * 4; rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]); };
  const step = Math.max(1, Math.floor(Math.max(w, h) / 400));
  for (let x = 0; x < w; x += step) { take(x, 0); take(x, h - 1); }
  for (let y = 0; y < h; y += step) { take(0, y); take(w - 1, y); }
  const med = (a) => { a.sort((p, q) => p - q); return a[a.length >> 1]; };
  return `rgb(${med(rs)},${med(gs)},${med(bs)})`;
}

/**
 * Rotate by `deg` about the centre onto a canvas grown to hold the whole
 * rotated page, with corners filled in the paper colour — nothing is cropped.
 */
export function rotateExpand(id, deg) {
  if (Math.abs(deg) < 0.01) return id;
  const rad = deg * Math.PI / 180, { width: w, height: h } = id;
  const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
  const W = Math.ceil(w * cos + h * sin), H = Math.ceil(w * sin + h * cos);
  const src = new OffscreenCanvas(w, h);
  src.getContext('2d').putImageData(id, 0, 0);
  const c = new OffscreenCanvas(W, H), ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = borderColor(id);
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(W / 2, H / 2);
  ctx.rotate(rad);
  ctx.drawImage(src, -w / 2, -h / 2);
  return ctx.getImageData(0, 0, W, H);
}

/* ---------------- upscale ---------------- */

/** Typical letter height in px (median of letter-sized blobs). */
export function textHeight(letters) {
  const hs = letters.map(b => b.y1 - b.y0).sort((a, b) => a - b);
  return hs.length ? hs[hs.length >> 1] : 0;
}

/**
 * Lanczos-3 resize, separable. Sharper than bilinear and without its
 * blur-then-halo look on text edges, which is what the recogniser and the
 * font matcher both key on.
 */
export function lanczosResize(id, dw, dh) {
  const { width: sw, height: sh, data } = id;
  const A = 3;
  const sinc = (x) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  const kernel = (x) => (Math.abs(x) < A ? sinc(x) * sinc(x / A) : 0);
  const weights = (srcN, dstN) => {
    const scale = srcN / dstN, support = A * Math.max(1, scale), out = [];
    for (let i = 0; i < dstN; i++) {
      const center = (i + 0.5) * scale - 0.5;
      const lo = Math.max(0, Math.floor(center - support)), hi = Math.min(srcN - 1, Math.ceil(center + support));
      const ws = [];
      let sum = 0;
      for (let j = lo; j <= hi; j++) {
        const wv = kernel((j - center) / Math.max(1, scale));
        ws.push(wv); sum += wv;
      }
      out.push({ lo, ws: ws.map(v => v / sum) });
    }
    return out;
  };
  const wx = weights(sw, dw), wy = weights(sh, dh);
  const tmp = new Float32Array(dw * sh * 3);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < dw; x++) {
      const { lo, ws } = wx[x];
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < ws.length; k++) {
        const i = (y * sw + lo + k) * 4, wv = ws[k];
        r += data[i] * wv; g += data[i + 1] * wv; b += data[i + 2] * wv;
      }
      const o = (y * dw + x) * 3;
      tmp[o] = r; tmp[o + 1] = g; tmp[o + 2] = b;
    }
  }
  const out = new ImageData(dw, dh);
  for (let y = 0; y < dh; y++) {
    const { lo, ws } = wy[y];
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < ws.length; k++) {
        const i = ((lo + k) * dw + x) * 3, wv = ws[k];
        r += tmp[i] * wv; g += tmp[i + 1] * wv; b += tmp[i + 2] * wv;
      }
      const o = (y * dw + x) * 4;
      out.data[o] = r; out.data[o + 1] = g; out.data[o + 2] = b; out.data[o + 3] = 255;
    }
  }
  return out;
}

/** Unsharp mask: out = in + amount * (in - blur(in)), box blur of `radius`. */
export function unsharp(id, amount = 0.5, radius = 1) {
  const { width: w, height: h, data } = id;
  const out = new ImageData(new Uint8ClampedArray(data), w, h);
  const r = radius;
  for (let c = 0; c < 3; c++) {
    const blurH = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let acc = 0, n = 0;
      for (let d = -r; d <= r; d++) { const xx = x + d; if (xx < 0 || xx >= w) continue; acc += data[(y * w + xx) * 4 + c]; n++; }
      blurH[y * w + x] = acc / n;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let acc = 0, n = 0;
      for (let d = -r; d <= r; d++) { const yy = y + d; if (yy < 0 || yy >= h) continue; acc += blurH[yy * w + x]; n++; }
      const i = (y * w + x) * 4;
      out.data[i + c] = data[i + c] + amount * (data[i + c] - acc / n);
    }
  }
  return out;
}

/* ---------------- orientation + mapping back ---------------- */

/** Exact quarter-turn rotation (a pixel permutation, no resampling). k = 0..3 clockwise. */
export function rotate90(id, k) {
  k = ((k % 4) + 4) % 4;
  if (!k) return id;
  const { width: w, height: h, data } = id;
  const W = k % 2 ? h : w, H = k % 2 ? w : h;
  const out = new ImageData(W, H);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let X, Y;
      if (k === 1) { X = h - 1 - y; Y = x; } else if (k === 2) { X = w - 1 - x; Y = h - 1 - y; } else { X = y; Y = w - 1 - x; }
      const si = (y * w + x) * 4, di = (Y * W + X) * 4;
      out.data[di] = data[si]; out.data[di + 1] = data[si + 1]; out.data[di + 2] = data[si + 2]; out.data[di + 3] = data[si + 3];
    }
  }
  return out;
}

/** Lanczos-3 resize that respects alpha (premultiplied), for pasting patches back. */
export function lanczosResizeRGBA(id, dw, dh) {
  const { width: w, height: h, data } = id;
  const pre = new ImageData(w, h), al = new ImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const a = data[i * 4 + 3] / 255;
    pre.data[i * 4] = data[i * 4] * a; pre.data[i * 4 + 1] = data[i * 4 + 1] * a; pre.data[i * 4 + 2] = data[i * 4 + 2] * a; pre.data[i * 4 + 3] = 255;
    al.data[i * 4] = al.data[i * 4 + 1] = al.data[i * 4 + 2] = data[i * 4 + 3]; al.data[i * 4 + 3] = 255;
  }
  const P = lanczosResize(pre, dw, dh), A = lanczosResize(al, dw, dh);
  const out = new ImageData(dw, dh);
  for (let i = 0; i < dw * dh; i++) {
    const a = A.data[i * 4];
    const inv = a > 0 ? 255 / a : 0;
    out.data[i * 4] = P.data[i * 4] * inv; out.data[i * 4 + 1] = P.data[i * 4 + 1] * inv; out.data[i * 4 + 2] = P.data[i * 4 + 2] * inv; out.data[i * 4 + 3] = a;
  }
  return out;
}
