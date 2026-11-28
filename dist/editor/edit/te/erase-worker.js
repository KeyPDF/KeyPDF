// erase-worker.js — step 3 of the scan pipeline, OFF the main thread.
//
// recognition → fonts → BACKGROUND CLEANING → ready. Editing must never
// compute an erase: this worker builds ONE text-free "clean plate" of the page
// right after OCR (every text line erased with text-edit's hysteresis ink mask
// and pull-push fill + grain), plus a per-pixel LINE LABEL so the editor can
// reveal any single line by copying its pixels from the plate. Then, still in
// the background, each line is upgraded with text-edit's 'auto' erasePatch
// (smooth vs PatchMatch tested per line) and posted back as it finishes.
import { lineEraseMask, dilateMask, inpaint, addGrain, erasePatch, growMaskByResidual } from './inpaint.js';
import { stripToInk, cutLine } from './segment.js';
import { connectedComponents, toGray, otsu } from './imaging.js';

// Ink polarity by AREA, not by the strip border: in a line of text the ink
// is the minority class of the dark/light split. text-edit's inkIsDark looks
// at the border, which a grown strip crosses through the neighbouring line's
// letters — it then flipped, marked the PAPER as ink and "erased" everything
// but the letters' outlines.
function inkInvertFor(cv) {
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const g = toGray(ctx.getImageData(0, 0, cv.width, cv.height));
  const t = otsu(g);
  let dark = 0;
  for (let i = 0; i < g.length; i++) if (g[i] < t) dark++;
  return dark * 2 > g.length; // dark majority → ink is the LIGHT class
}

import { ganInpaintTiled } from './gan-inpaint.js';

let IMG = null, W = 0, H = 0, LINES = [], RECTS = [], EXCLUDE = null, cancelled = 0;

// A text-edit line for an axis-aligned rect (image px): strip = the rect's
// pixels, one glyph spanning the ink, so lineEraseMask erases the line's ink.
// The word boxes are tight, so the strip is grown by half a line height each
// way (letter bottoms/tops, descenders); only ink BLOBS whose centre lies in
// the line's own band are kept, so a neighbouring line's ink in the grown
// strip is never erased as this line's.
function rectLine(r) {
  const lh = r.y1 - r.y0, grow = lh / 2;
  const x0 = Math.max(0, Math.floor(r.x0)), y0 = Math.max(0, Math.floor(r.y0 - grow));
  const x1 = Math.min(W, Math.ceil(r.x1)), y1 = Math.min(H, Math.ceil(r.y1 + grow));
  const w = x1 - x0, h = y1 - y0;
  if (w < 3 || h < 3) return null;
  const cv = new OffscreenCanvas(w, h);
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const id = cx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const s = ((y0 + y) * W + x0) * 4;
    id.data.set(IMG.data.subarray(s, s + w * 4), y * w * 4);
  }
  cx.putImageData(id, 0, 0);
  const strip = stripToInk(cv, { invert: inkInvertFor(cv) });
  const bandTop = r.y0 - y0, bandBot = r.y1 - y0;
  const full = strip.inkFull || strip.ink;
  const cc = connectedComponents(full, w, h, 1);
  const keep = new Set();
  for (const b of cc.boxes) {
    const cy = (b.y0 + b.y1) / 2;
    if (cy >= bandTop && cy <= bandBot) keep.add(b.root);
  }
  for (let i = 0; i < w * h; i++) {
    if (!full[i]) continue;
    if (!keep.has(cc.labels[i])) { full[i] = 0; if (strip.ink) strip.ink[i] = 0; }
  }
  const cut = cutLine(strip, [{ ch: 'x', x0: 0, x1: w, xc: w / 2, prob: 1 }]);
  return { text: 'x', lh, strip, glyphs: cut.glyphs, metrics: cut.metrics, crop: { origin: [x0, y0], ux: [1, 0], uy: [0, 1] } };
}

let SOLID = [];
let AI_OFF = false, AI_USED = 0, DEBUG = false;
let AI_TRIED = 0, AI_ERR = null;
let QUEUE = [], BUSY = false, RUN = 0, ID = 0, BAND = 0, DONE = new Set();
const PROF = {};
const tm = (k, f) => { const a = performance.now(); const r = f(); PROF[k] = (PROF[k] || 0) + performance.now() - a; return r; };

function medianColor(img, unknown, w, h) {
  const rs = [], gs = [], bs = [];
  for (let i = 0; i < w * h; i++) {
    if (unknown[i]) continue;
    rs.push(img.data[i * 4]); gs.push(img.data[i * 4 + 1]); bs.push(img.data[i * 4 + 2]);
  }
  const med = (a) => { if (!a.length) return 255; a.sort((x, y) => x - y); return a[a.length >> 1]; };
  return [med(rs), med(gs), med(bs)];
}

// text-edit's pull-push fill (text excluded from sampling), with its Jacobi
// smoothing run only over THIS line's pixels — the neighbours' text in the
// window is never written back, so relaxing it too was wasted time.
function smoothFill(sub, unknown, hole, w, h) {
  const out = inpaint(sub, unknown, { method: 'pyramid', relax: 0 });
  const d = out.data, idx = [];
  for (let i = 0; i < w * h; i++) if (hole[i]) idx.push(i);
  const tmp = new Float32Array(w * h * 3);
  for (let it = 0; it < 24; it++) {
    for (const i of idx) { tmp[i * 3] = d[i * 4]; tmp[i * 3 + 1] = d[i * 4 + 1]; tmp[i * 3 + 2] = d[i * 4 + 2]; }
    for (const i of idx) {
      const x = i % w, y = (i / w) | 0;
      let r = 0, g = 0, b = 0, n = 0;
      const add = (j) => { if (hole[j]) { r += tmp[j * 3]; g += tmp[j * 3 + 1]; b += tmp[j * 3 + 2]; } else { r += d[j * 4]; g += d[j * 4 + 1]; b += d[j * 4 + 2]; } n++; };
      if (x > 0) add(i - 1); if (x < w - 1) add(i + 1); if (y > 0) add(i - w); if (y < h - 1) add(i + w);
      if (n) { d[i * 4] = r / n; d[i * 4 + 1] = g / n; d[i * 4 + 2] = b / n; }
    }
  }
  return out;
}

function solidOrInpaint(sub, hole, blocked, w, h) {
  let hx0 = w, hy0 = h, hx1 = -1, hy1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (hole[y * w + x]) {
    if (x < hx0) hx0 = x; if (x > hx1) hx1 = x; if (y < hy0) hy0 = y; if (y > hy1) hy1 = y;
  }
  if (hx1 < 0) return 'solid';
  const hh = hy1 - hy0 + 1, hw = hx1 - hx0 + 1;
  // the same probe spots text-edit's pickFill uses (above, below, beside)
  const offsets = [[0, -(hh + 8)], [0, hh + 8], [-Math.round(hw / 2), 0], [Math.round(hw / 2), 0]];
  let eSolid = 0, eSmooth = 0, tests = 0;
  for (const [dx, dy] of offsets) {
    const test = new Uint8Array(w * h);
    let n = 0, clean = 0;
    for (let y = hy0; y <= hy1; y++) for (let x = hx0; x <= hx1; x++) {
      if (!hole[y * w + x]) continue;
      const X = x + dx, Y = y + dy;
      if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
      n++;
      const j = Y * w + X;
      if (blocked[j]) continue;
      test[j] = 1; clean++;
    }
    if (!clean || clean * 2 < n) continue; // mostly text there: not a fair test
    const unknown = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) unknown[i] = test[i] | blocked[i];
    const c = medianColor(sub, unknown, w, h);
    const sm = inpaint(sub, unknown, { method: 'pyramid', relax: 0 });
    let a = 0, b = 0;
    for (let i = 0; i < w * h; i++) {
      if (!test[i]) continue;
      for (let ch = 0; ch < 3; ch++) {
        const v = sub.data[i * 4 + ch];
        a += Math.abs(v - c[ch]);
        b += Math.abs(v - sm.data[i * 4 + ch]);
      }
    }
    eSolid += a / clean; eSmooth += b / clean; tests++;
  }
  if (!tests) return 'inpaint';
  return eSolid <= eSmooth ? 'solid' : 'inpaint';
}

function buildPlate(rects) {
  SOLID = [];
  const label = new Uint16Array(W * H);        // 0 = not text, k+1 = line k
  const owner = new Float32Array(W * H);       // distance of the pixel to its line's centre
  RECTS = rects;
  LINES = tm('rectLine', () => rects.map(r => { try { return rectLine(r); } catch (_) { return null; } }));
  // per-line erase masks (text-edit lineEraseMask + dilate 2), local windows
  const D = 2;
  LINES.forEach((line, k) => {
    if (!line || !line.glyphs.length) return;
    const { w, h } = line.strip;
    const local = lineEraseMask(line, { weak: 0.12, reach: 4 });
    const pw = w + 2 * D, ph = h + 2 * D;
    const padded = new Uint8Array(pw * ph);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (local[y * w + x]) padded[(y + D) * pw + x + D] = 1;
    const grown = dilateMask(padded, pw, ph, D);
    const [ox, oy] = line.crop.origin;
    const lab = RECTS[k].k + 1;
    const cy = (RECTS[k].y0 + RECTS[k].y1) / 2;
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      if (!grown[y * pw + x]) continue;
      const X = ox + x - D, Y = oy + y - D;
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
      // lines' grown strips overlap: a contested pixel belongs to the line
      // whose centre is NEAREST (not whichever line was processed last)
      const i = Y * W + X, dist = Math.abs(Y - cy);
      if (label[i] && owner[i] <= dist) continue;
      label[i] = lab; owner[i] = dist;
    }
  });
  // never SAMPLE from any text pixel (text-edit's allTextMask, dilated once more)
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < mask.length; i++) mask[i] = label[i] ? 1 : 0;
  EXCLUDE = tm('exclude', () => dilateMask(mask, W, H, 1));
  // fill each line in a local window (text-edit eraseLines: bbox + margin)
  const plate = new Uint8ClampedArray(IMG.data);
  LINES.forEach((line, k) => {
    if (!line || !RECTS[k].own) return;
    const lab = RECTS[k].k + 1;
    const [ox, oy] = line.crop.origin;
    // background margin: half the text height around the (already grown)
    // strip — enough real paper to sample; bigger windows only added the
    // neighbouring lines' (excluded) text and multiplied the work.
    const m = Math.max(8, Math.round(line.lh * 0.5));
    const bx0 = Math.max(0, ox - m), by0 = Math.max(0, oy - m);
    const bx1 = Math.min(W, ox + line.strip.w + m), by1 = Math.min(H, oy + line.strip.h + m);
    const bw = bx1 - bx0, bh = by1 - by0;
    if (bw < 2 || bh < 2) return;
    const sub = new ImageData(bw, bh);
    const subEx = new Uint8Array(bw * bh);
    let any = false;
    for (let y = 0; y < bh; y++) {
      const row = ((by0 + y) * W + bx0);
      sub.data.set(IMG.data.subarray(row * 4, (row + bw) * 4), y * bw * 4);
      for (let x = 0; x < bw; x++) { subEx[y * bw + x] = EXCLUDE[row + x]; if (label[row + x] === lab) any = true; }
    }
    if (!any) return;
    let hole = new Uint8Array(bw * bh);
    const other = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const L = label[(by0 + y) * W + bx0 + x];
      if (L === lab) hole[y * bw + x] = 1; else if (L) other[y * bw + x] = 1;
    }
    // text-edit's growMaskByResidual: also erase what the text did AROUND its
    // ink — JPEG ringing, shadows, glows — judged against the surrounding
    // background's own noise, never growing into another line's text.

    // Solid or not? Decided by the page itself, no threshold: hide real
    // background the shape of this line's text, fill it flat (median of the
    // text-free samples) and smooth (pull-push), keep whichever reproduces the
    // hidden pixels better. Text is never a sample in either.
    const kind = tm('decide', () => solidOrInpaint(sub, hole, subEx, bw, bh));
    SOLID[k] = kind === 'solid';
    const addToHole = (li) => {
      if (other[li]) return;
      hole[li] = 1; subEx[li] = 1;
      const x = li % bw, y = (li / bw) | 0;
      label[(by0 + y) * W + bx0 + x] = lab;
    };
    // Erase EVERY pixel near the text that differs from the background by
    // more than the background's own noise — the letters' faintest
    // anti-aliased/JPEG fringe included, which the ink mask's 12% cut left
    // behind as ghost outlines. Background = the flat paper colour (solid) or
    // one quick smooth estimate from the text-free samples (otherwise); noise
    // = 3·robust σ of the same samples against it. No tuned threshold.
    {
      const est = kind === 'solid' ? null : inpaint(sub, subEx, { method: 'pyramid', relax: 0 });
      const c = kind === 'solid' ? medianColor(sub, subEx, bw, bh) : null;
      const devAt = (i) => {
        const r = est ? est.data[i * 4] : c[0], g = est ? est.data[i * 4 + 1] : c[1], bl = est ? est.data[i * 4 + 2] : c[2];
        return Math.max(Math.abs(sub.data[i * 4] - r), Math.abs(sub.data[i * 4 + 1] - g), Math.abs(sub.data[i * 4 + 2] - bl));
      };
      const dev = [];
      for (let i = 0; i < bw * bh; i += 2) if (!subEx[i]) dev.push(devAt(i));
      dev.sort((a2, b2) => a2 - b2);
      const thr = 3 * 1.4826 * (dev.length ? dev[dev.length >> 1] : 0);
      const near = dilateMask(hole, bw, bh, Math.max(2, Math.round(line.lh * 0.08)));
      for (let i = 0; i < bw * bh; i++) if (near[i] && !hole[i] && devAt(i) > thr) addToHole(i);
    }
    let filled;
    if (kind === 'solid') {
      const c = medianColor(sub, subEx, bw, bh);
      filled = new ImageData(new Uint8ClampedArray(sub.data), bw, bh);
      for (let i = 0; i < bw * bh; i++) if (subEx[i]) { filled.data[i * 4] = c[0]; filled.data[i * 4 + 1] = c[1]; filled.data[i * 4 + 2] = c[2]; }
    } else {
      filled = tm('smooth', () => smoothFill(sub, subEx, hole, bw, bh));
      tm('grain', () => addGrain(filled, sub, subEx, bw, bh, (bx0 * 73856093) ^ (by0 * 19349663)));
      PROF.px = (PROF.px || 0) + bw * bh;
    }
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const i = (by0 + y) * W + bx0 + x;
      if (label[i] !== lab) continue;
      const s = (y * bw + x) * 4;
      plate[i * 4] = filled.data[s]; plate[i * 4 + 1] = filled.data[s + 1]; plate[i * 4 + 2] = filled.data[s + 2];
    }
  });
  return { plate, label };
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === 'plate') {
    const run = ++cancelled;
    AI_OFF = !!msg.aiOff; AI_USED = 0; DEBUG = !!msg.debug; DONE = new Set(); QUEUE = [];
    W = msg.W; H = msg.H;
    IMG = new ImageData(new Uint8ClampedArray(msg.data), W, H);
    const t0 = performance.now();
    const { plate, label } = buildPlate(msg.rects);
    self.postMessage({ type: 'plate', id: msg.id, band: msg.band, plate: plate.buffer, label: label.buffer, ms: Math.round(performance.now() - t0),
      solid: SOLID.filter(Boolean).length, lines: RECTS.filter(r => r.own).length, prof: Object.fromEntries(Object.entries(PROF).map(([k, v]) => [k, Math.round(v)])) },
      [plate.buffer, label.buffer]);
    // The expensive upgrade (smooth vs PatchMatch vs MI-GAN, tested per
    // line) runs ON DEMAND for lines the user edits — text-edit's model: the
    // prepared plate shows at once, the upgrade replaces it when ready.
    QUEUE = []; RUN = run; ID = msg.id; BAND = msg.band;
  } else if (msg.type === 'refine') {
    if (msg.id !== ID) return;
    for (const gk of msg.ks) {
      const k = RECTS.findIndex(r => r.own && r.k === gk);
      if (k >= 0 && !DONE.has(k) && !QUEUE.includes(k)) QUEUE.push(k);
    }
    if (!BUSY) drainRefine();
  } else if (msg.type === 'cancel') {
    cancelled++;
  }
};

async function drainRefine() {
  BUSY = true;
  const run = RUN;
  while (QUEUE.length && run === cancelled) {
    const k = QUEUE.shift();
    DONE.add(k);
    const line = LINES[k];
    if (!line || SOLID[k]) continue; // flat background: the solid fill is already exact
    try {
      const p = await erasePatch(IMG, line, EXCLUDE, { dilate: 2, method: 'auto', relax: 24, grain: true,
        aiFill: AI_OFF ? null : async (img, mask, o) => {
          AI_TRIED++;
          try { return await ganInpaintTiled(img, mask, o || {}); }
          catch (e) { AI_ERR = String(e && e.message || e).slice(0, 200); throw e; }
        } });
      if (run !== cancelled) break;
      if (p) {
        const data = new Uint8ClampedArray(p.data);
        self.postMessage({ type: 'refined', id: ID, band: BAND, k: RECTS[k].k, x0: p.x0, y0: p.y0, w: p.w, h: p.h, fill: p.fill, data: data.buffer, method: p.method, aiTried: AI_TRIED, aiErr: AI_ERR }, [data.buffer]);
      }
    } catch (err) {
      self.postMessage({ type: 'refineError', id: ID, band: BAND, message: String(err && (err.stack || err.message) || err).slice(0, 400) });
    }
  }
  BUSY = false;
}
