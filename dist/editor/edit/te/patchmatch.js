// patchmatch.js — content-aware fill without a model.
//
// PatchMatch (Barnes, Shechtman, Finkelstein, Goldman — SIGGRAPH 2009) inside
// the classic image-completion loop (Wexler et al.): the hole is rebuilt from
// real patches of the surrounding background, so paper grain, print texture,
// stripes and photo detail are *copied*, not averaged. No download at all.
//
//   for each scale, coarse to fine:
//     repeat:  1. nearest-neighbour field: for every patch touching the hole,
//                 find the most similar patch of usable background, via
//                 PatchMatch (random init, propagation, random search)
//              2. vote: each hole pixel = average of what the overlapping
//                 matched patches say it should be
//     upsample the result and the field to the next scale
//
// Usable background = not in the hole and not excluded (the caller excludes
// every text pixel on the page, so no other letters are ever copied in).

import { inpaint } from './inpaint.js';

const R = 3;                       // patch radius -> 7x7 patches

/** Downsample image (box) and masks (any-set) by 2. */
function down(img, w, h, hole, excl) {
  const W = Math.max(1, w >> 1), H = Math.max(1, h >> 1);
  const o = new Float32Array(W * H * 3), oh = new Uint8Array(W * H), oe = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0, n = 0, hh = 0, ee = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const sx = Math.min(w - 1, x * 2 + dx), sy = Math.min(h - 1, y * 2 + dy), i = sy * w + sx;
        r += img[i * 3]; g += img[i * 3 + 1]; b += img[i * 3 + 2]; n++;
        hh |= hole[i]; ee |= excl[i];
      }
      const j = y * W + x;
      o[j * 3] = r / n; o[j * 3 + 1] = g / n; o[j * 3 + 2] = b / n;
      oh[j] = hh; oe[j] = ee;
    }
  }
  return { img: o, w: W, h: H, hole: oh, excl: oe };
}

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

/** One scale of image completion. `img` is modified in place (hole pixels only). */
function completeLevel(L, nnfIn, iters, rand) {
  const { img, w, h, hole, excl } = L;
  // source centres: whole patch inside the image and entirely usable background
  const bad = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) bad[i] = hole[i] | excl[i];
  // integral image of "bad" for O(1) patch validity
  const ii = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += bad[y * w + x]; ii[(y + 1) * (w + 1) + x + 1] = ii[y * (w + 1) + x + 1] + row; }
  }
  const okSrc = (x, y) => {
    if (x < R || y < R || x >= w - R || y >= h - R) return false;
    const x0 = x - R, y0 = y - R, x1 = x + R + 1, y1 = y + R + 1;
    return ii[y1 * (w + 1) + x1] - ii[y0 * (w + 1) + x1] - ii[y1 * (w + 1) + x0] + ii[y0 * (w + 1) + x0] === 0;
  };
  const srcList = [];
  for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) if (okSrc(x, y)) srcList.push(y * w + x);
  if (!srcList.length) return null;

  // targets: patch centres whose patch touches the hole
  const touch = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!hole[y * w + x]) continue;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const X = x + dx, Y = y + dy;
      if (X >= 0 && Y >= 0 && X < w && Y < h) touch[Y * w + X] = 1;
    }
  }
  const targets = [];
  for (let i = 0; i < w * h; i++) if (touch[i]) targets.push(i);

  // nearest-neighbour field: target centre -> source centre (flat index)
  const nnf = new Int32Array(w * h).fill(-1);
  const dist = new Float32Array(w * h).fill(Infinity);
  const d2 = (t, s, cap) => {
    const tx = t % w, ty = (t / w) | 0, sx = s % w, sy = (s / w) | 0;
    let sum = 0, n = 0;
    for (let dy = -R; dy <= R; dy++) {
      const Ty = ty + dy;
      if (Ty < 0 || Ty >= h) continue;
      for (let dx = -R; dx <= R; dx++) {
        const Tx = tx + dx;
        if (Tx < 0 || Tx >= w) continue;
        const a = (Ty * w + Tx) * 3, b = ((sy + dy) * w + sx + dx) * 3;
        const e0 = img[a] - img[b], e1 = img[a + 1] - img[b + 1], e2 = img[a + 2] - img[b + 2];
        sum += e0 * e0 + e1 * e1 + e2 * e2; n++;
      }
      if (sum > cap * n) return Infinity;  // early out
    }
    return n ? sum / n : Infinity;
  };
  const tryCand = (t, s) => {
    if (s < 0) return;
    const sx = s % w, sy = (s / w) | 0;
    if (!okSrc(sx, sy)) return;
    const d = d2(t, s, dist[t]);
    if (d < dist[t]) { dist[t] = d; nnf[t] = s; }
  };
  for (const t of targets) {
    if (nnfIn && nnfIn[t] >= 0) tryCand(t, nnfIn[t]);
    tryCand(t, srcList[(rand() * srcList.length) | 0]);
  }

  const maxR = Math.max(w, h);
  for (let it = 0; it < iters; it++) {
    // --- PatchMatch: alternate scan direction each pass ---
    for (let pass = 0; pass < 2; pass++) {
      const fwd = (it + pass) % 2 === 0;
      const dir = fwd ? -1 : 1;
      for (let k = 0; k < targets.length; k++) {
        const t = targets[fwd ? k : targets.length - 1 - k];
        const tx = t % w, ty = (t / w) | 0;
        // propagation: a neighbour's match, shifted by one, is a good guess
        const nx = tx + dir, ny = ty + dir;
        if (nx >= 0 && nx < w) { const s = nnf[ty * w + nx]; if (s >= 0) tryCand(t, s - dir); }
        if (ny >= 0 && ny < h) { const s = nnf[ny * w + tx]; if (s >= 0) tryCand(t, s - dir * w); }
        // random search around the current best, at shrinking radii
        for (let rad = maxR; rad >= 1; rad >>= 1) {
          const b = nnf[t];
          if (b < 0) { tryCand(t, srcList[(rand() * srcList.length) | 0]); continue; }
          const bx = b % w, by = (b / w) | 0;
          const cx = Math.round(bx + (rand() * 2 - 1) * rad), cy = Math.round(by + (rand() * 2 - 1) * rad);
          if (cx >= 0 && cy >= 0 && cx < w && cy < h) tryCand(t, cy * w + cx);
        }
      }
    }
    // --- vote: every hole pixel takes the mean of what its patches propose ---
    const acc = new Float32Array(w * h * 3), wsum = new Float32Array(w * h);
    for (const t of targets) {
      const s = nnf[t];
      if (s < 0) continue;
      const tx = t % w, ty = (t / w) | 0, sx = s % w, sy = (s / w) | 0;
      for (let dy = -R; dy <= R; dy++) {
        const Ty = ty + dy;
        if (Ty < 0 || Ty >= h) continue;
        for (let dx = -R; dx <= R; dx++) {
          const Tx = tx + dx;
          if (Tx < 0 || Tx >= w) continue;
          const i = Ty * w + Tx;
          if (!hole[i]) continue;
          const b = ((sy + dy) * w + sx + dx) * 3;
          acc[i * 3] += img[b]; acc[i * 3 + 1] += img[b + 1]; acc[i * 3 + 2] += img[b + 2]; wsum[i]++;
        }
      }
    }
    for (let i = 0; i < w * h; i++) {
      if (!hole[i] || !wsum[i]) continue;
      img[i * 3] = acc[i * 3] / wsum[i]; img[i * 3 + 1] = acc[i * 3 + 1] / wsum[i]; img[i * 3 + 2] = acc[i * 3 + 2] / wsum[i];
    }
    // distances are stale after the vote changed the targets
    for (const t of targets) if (nnf[t] >= 0) dist[t] = d2(t, nnf[t], Infinity);
  }
  return nnf;
}

/**
 * Fill `hole` (1 = fill) in `imageData` from background that is neither hole
 * nor `exclude` (1 = never copy from here). Returns a new ImageData.
 */
export function patchMatchFill(imageData, hole, exclude = null, { seed = 1 } = {}) {
  const { width: w, height: h, data } = imageData;
  const excl = exclude ? exclude : new Uint8Array(w * h);
  const img0 = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { img0[i * 3] = data[i * 4]; img0[i * 3 + 1] = data[i * 4 + 1]; img0[i * 3 + 2] = data[i * 4 + 2]; }

  // pyramid until the hole is small relative to the patch
  const levels = [{ img: img0, w, h, hole, excl }];
  while (levels.length < 6) {
    const L = levels[levels.length - 1];
    if (Math.min(L.w, L.h) < 4 * (2 * R + 1)) break;
    levels.push(down(L.img, L.w, L.h, L.hole, L.excl));
  }

  // coarsest: start from a smooth fill (a good first guess for PatchMatch)
  const top = levels[levels.length - 1];
  {
    const tmp = new ImageData(top.w, top.h);
    for (let i = 0; i < top.w * top.h; i++) {
      tmp.data[i * 4] = top.img[i * 3]; tmp.data[i * 4 + 1] = top.img[i * 3 + 1]; tmp.data[i * 4 + 2] = top.img[i * 3 + 2]; tmp.data[i * 4 + 3] = 255;
    }
    const known = new Uint8Array(top.w * top.h);
    for (let i = 0; i < known.length; i++) known[i] = top.hole[i] | top.excl[i];
    const sm = inpaint(tmp, known, { method: 'pyramid', relax: 8, feather: 0 });
    for (let i = 0; i < top.w * top.h; i++) {
      if (!top.hole[i]) continue;
      top.img[i * 3] = sm.data[i * 4]; top.img[i * 3 + 1] = sm.data[i * 4 + 1]; top.img[i * 3 + 2] = sm.data[i * 4 + 2];
    }
  }

  const rand = rng(seed);
  let nnf = null;
  for (let li = levels.length - 1; li >= 0; li--) {
    const L = levels[li];
    const iters = li === 0 ? 3 : li === levels.length - 1 ? 8 : 5;
    nnf = completeLevel(L, nnf, iters, rand) || nnf;
    if (li === 0) {
      // Final pass: voting averages overlapping patches, which smooths away
      // the paper's grain. Copy each hole pixel straight from the centre of
      // its best-matching patch instead, so the real grain comes through.
      if (nnf) {
        for (let i = 0; i < L.w * L.h; i++) {
          if (!L.hole[i] || nnf[i] < 0) continue;
          const s2 = nnf[i];
          L.img[i * 3] = L.img[s2 * 3]; L.img[i * 3 + 1] = L.img[s2 * 3 + 1]; L.img[i * 3 + 2] = L.img[s2 * 3 + 2];
        }
      }
      break;
    }
    // upsample this level's fill and field to seed the finer level
    const F = levels[li - 1];
    for (let y = 0; y < F.h; y++) {
      for (let x = 0; x < F.w; x++) {
        const i = y * F.w + x;
        if (!F.hole[i]) continue;
        const cx = Math.min(L.w - 1, x >> 1), cy = Math.min(L.h - 1, y >> 1), c = cy * L.w + cx;
        F.img[i * 3] = L.img[c * 3]; F.img[i * 3 + 1] = L.img[c * 3 + 1]; F.img[i * 3 + 2] = L.img[c * 3 + 2];
      }
    }
    if (nnf) {
      const up = new Int32Array(F.w * F.h).fill(-1);
      for (let y = 0; y < F.h; y++) for (let x = 0; x < F.w; x++) {
        const cx = Math.min(L.w - 1, x >> 1), cy = Math.min(L.h - 1, y >> 1), s = nnf[cy * L.w + cx];
        if (s < 0) continue;
        const sx = (s % L.w) * 2 + (x & 1), sy = ((s / L.w) | 0) * 2 + (y & 1);
        if (sx < F.w && sy < F.h) up[y * F.w + x] = sy * F.w + sx;
      }
      nnf = up;
    }
  }

  const out = new ImageData(new Uint8ClampedArray(data), w, h);
  for (let i = 0; i < w * h; i++) {
    if (!hole[i]) continue;
    out.data[i * 4] = img0[i * 3]; out.data[i * 4 + 1] = img0[i * 3 + 1]; out.data[i * 4 + 2] = img0[i * 3 + 2];
  }
  return out;
}
