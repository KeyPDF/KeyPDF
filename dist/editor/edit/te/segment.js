// segment.js — turn a recognized line strip into individual glyph bitmaps.
// The CTC timestep positions give a rough x for each character; we snap those
// boundaries to the emptiest column nearby so cuts land in the inter-letter gap.

import { toGray, binarize, inkIsDark, connectedComponents } from './imaging.js';

export function stripToInk(canvas, opts = {}) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const id = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const gray = toGray(id);
  const dark = opts.invert != null ? !opts.invert : inkIsDark(gray, id.width, id.height);
  const inkFull = binarize(gray, id.width, id.height, { ...opts, invert: !dark });
  // Underlines are decoration, not letters: pull them out before anything is
  // measured or cut, otherwise they fuse into glyphs and drag the baseline.
  const { ink, underline } = removeUnderline(inkFull, id.width, id.height, gray);
  return { ink, inkFull, underline, gray, w: id.width, h: id.height, imageData: id, darkOnLight: dark };
}

/**
 * Find a horizontal rule running under most of the line and remove it.
 * Returns the cleaned ink and { y0, y1, x0, x1 } of the rule (strip px) or null.
 */
export function removeUnderline(inkIn, w, h, gray = null) {
  const ink = inkIn.slice();
  let top = -1, bottom = -1, left = w, right = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!ink[y * w + x]) continue;
    if (top < 0) top = y;
    bottom = y;
    if (x < left) left = x;
    if (x > right) right = x;
  }
  if (top < 0) return { ink, underline: null };
  const extent = right - left + 1, band = bottom - top + 1;
  if (extent < 20 || band < 6) return { ink, underline: null };

  const longest = new Int32Array(h), runL = new Int32Array(h), runR = new Int32Array(h);
  for (let y = top; y <= bottom; y++) {
    let run = 0, best = 0, bl = 0, st = 0;
    for (let x = left; x <= right + 1; x++) {
      if (x <= right && ink[y * w + x]) { if (!run) st = x; run++; }
      else { if (run > best) { best = run; bl = st; } run = 0; }
    }
    longest[y] = best; runL[y] = bl; runR[y] = bl + best - 1;
  }
  // rule rows: one unbroken run over >55% of the line, in the lower part
  const lowStart = top + Math.floor(band * 0.5);
  let y0 = -1, y1 = -1;
  for (let y = bottom; y >= lowStart; y--) {
    const isRule = longest[y] > extent * 0.55;
    if (isRule) { if (y1 < 0) y1 = y; y0 = y; }
    else if (y1 >= 0) break;
  }
  if (y0 < 0) return { ink, underline: null };
  const thick = y1 - y0 + 1;
  if (thick > Math.max(3, band * 0.16)) return { ink, underline: null }; // a bar, not a rule
  let x0 = w, x1 = -1;
  for (let y = y0; y <= y1; y++) { x0 = Math.min(x0, runL[y]); x1 = Math.max(x1, runR[y]); }
  // clear the rule plus a one-pixel antialias fringe
  for (let y = Math.max(0, y0 - 1); y <= Math.min(h - 1, y1 + 1); y++) {
    const rim = y < y0 || y > y1;
    for (let x = x0; x <= x1; x++) {
      if (!rim) { ink[y * w + x] = 0; continue; }
      // fringe rows: only clear pixels with no ink directly beyond them (not a descender)
      const beyond = y < y0 ? y - 1 : y + 1;
      if (beyond < 0 || beyond >= h || !ink[beyond * w + x]) ink[y * w + x] = 0;
    }
  }
  // True centre and thickness from the grey profile: a scanned rule is a
  // soft 2-3 px band, and redrawing it as one hard pixel row looks wrong.
  let cy = (y0 + y1) / 2, th = y1 - y0 + 1;
  if (gray) {
    const rowDark = (y) => {
      let s2 = 0, n = 0;
      for (let x = x0; x <= x1; x += 2) { s2 += gray[y * w + x]; n++; }
      return s2 / n;
    };
    let paper = 0, pn = 0;
    for (const y of [Math.max(0, y0 - 6), Math.min(h - 1, y1 + 6)]) { paper += rowDark(y); pn++; }
    paper /= pn;
    const core = Math.min(...Array.from({ length: y1 - y0 + 1 }, (_, i) => rowDark(y0 + i)));
    const span = Math.max(1, paper - core);
    let mass = 0, moment = 0;
    for (let y = Math.max(0, y0 - 3); y <= Math.min(h - 1, y1 + 3); y++) {
      const dk = Math.max(0, Math.min(1, (paper - rowDark(y)) / span));
      if (dk < 0.08) continue;
      mass += dk; moment += dk * y;
    }
    if (mass > 0) { cy = moment / mass; th = mass; }
  }
  return { ink, underline: { y0, y1, x0, x1, cy, th } };
}

export function columnProfile(ink, w, h) {
  const col = new Float32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[y * w + x]) col[x]++;
  return col;
}

export function rowProfile(ink, w, h) {
  const row = new Float32Array(h);
  for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) s += ink[y * w + x]; row[y] = s; }
  return row;
}

/**
 * Vertical metrics for one text line, in strip pixels.
 * Baseline = sharpest drop in ink near the bottom; x-height = sharpest rise
 * in the upper half. Both are seeds the user can nudge in the UI.
 */
export function lineMetrics(ink, w, h) {
  const row = rowProfile(ink, w, h);
  let top = -1, bottom = -1;
  const peak = Math.max(...row);
  const floor = Math.max(1, peak * 0.02);
  for (let y = 0; y < h; y++) if (row[y] > floor) { top = y; break; }
  for (let y = h - 1; y >= 0; y--) if (row[y] > floor) { bottom = y; break; }
  if (top < 0) return { top: 0, bottom: h - 1, baseline: h - 1, xHeightTop: 0, capTop: 0, descBottom: h - 1 };

  // Baseline: largest negative gradient in the lower 60% of the ink band.
  let baseline = bottom, bestDrop = -Infinity;
  const lo = Math.round(top + (bottom - top) * 0.4);
  for (let y = lo; y <= bottom; y++) {
    const drop = row[y] - (row[y + 1] ?? 0);
    if (drop > bestDrop) { bestDrop = drop; baseline = y + 1; }
  }
  // x-height: largest positive gradient in the upper 60%.
  let xHeightTop = top, bestRise = -Infinity;
  const hi = Math.round(top + (bottom - top) * 0.6);
  for (let y = top; y <= hi; y++) {
    const rise = row[y] - (row[y - 1] ?? 0);
    if (rise > bestRise) { bestRise = rise; xHeightTop = y; }
  }
  return { top, bottom, baseline: Math.min(baseline, bottom + 1), xHeightTop, capTop: top, descBottom: bottom };
}

/** Snap a cut to the emptiest column within a window; prefer the middle of a zero run. */
function snapCut(col, guess, window, w) {
  const a = Math.max(1, Math.round(guess - window));
  const b = Math.min(w - 1, Math.round(guess + window));
  if (b <= a) return Math.round(guess);
  let bestRunStart = -1, bestRunLen = 0, runStart = -1;
  for (let x = a; x <= b; x++) {
    if (col[x] === 0) { if (runStart < 0) runStart = x; }
    else if (runStart >= 0) {
      const len = x - runStart;
      if (len > bestRunLen) { bestRunLen = len; bestRunStart = runStart; }
      runStart = -1;
    }
  }
  if (runStart >= 0 && b + 1 - runStart > bestRunLen) { bestRunLen = b + 1 - runStart; bestRunStart = runStart; }
  if (bestRunLen > 0) return bestRunStart + bestRunLen / 2;
  // No empty column (touching letters): take the thinnest bridge, pulled toward
  // the guess. The bias is scaled to the profile so it matters at any ink level.
  let peak = 0;
  for (let x = a; x <= b; x++) if (col[x] > peak) peak = col[x];
  const bias = Math.max(0.02, peak * 0.04);
  let best = Math.round(guess), bestV = Infinity;
  for (let x = a; x <= b; x++) {
    const v = col[x] + Math.abs(x - guess) * bias;
    if (v < bestV) { bestV = v; best = x; }
  }
  return best;
}

/** Split [x0,x1) at the k thinnest bridges, keeping them apart. */
function thinnestCuts(col, x0, x1, k, minSep) {
  if (k <= 0) return [];
  const cand = [];
  for (let x = x0 + 1; x < x1 - 1; x++) cand.push({ x, v: col[x] * 2 + col[x - 1] + col[x + 1] });
  cand.sort((a, b) => a.v - b.v || Math.abs(a.x - (x0 + x1) / 2) - Math.abs(b.x - (x0 + x1) / 2));
  const chosen = [];
  for (const c of cand) {
    if (chosen.length >= k) break;
    if (chosen.every(x => Math.abs(x - c.x) >= minSep) && c.x - x0 >= minSep && x1 - c.x >= minSep) chosen.push(c.x);
  }
  // Fall back to even division for anything we could not place.
  while (chosen.length < k) chosen.push(x0 + ((x1 - x0) * (chosen.length + 1)) / (k + 1));
  return chosen.sort((a, b) => a - b);
}

/**
 * Split a line into exactly `n` glyph spans without a recognizer.
 *
 * Connected components alone are not enough: bold or tight type fuses letters
 * into one blob (Georgia 600 turns "HAM" into a single component). So we take
 * the components as anchors, work out how many letters each one is likely to
 * hold from its width, and subdivide only the fused ones at their thinnest
 * bridge — instead of hunting for cuts across the whole line.
 */
export function splitIntoN(ink, w, h, n) {
  const col = columnProfile(ink, w, h);
  let lo = 0, hi = w;
  while (lo < w && col[lo] === 0) lo++;
  while (hi > lo && col[hi - 1] === 0) hi--;
  if (hi <= lo || n <= 1) return [[lo, Math.max(lo + 1, hi)]];

  let comps = geometricGlyphs(ink, w, h).map(c => [c.cutX0, c.cutX1]);
  if (!comps.length) comps = [[lo, hi]];

  // Too many pieces (broken strokes, speckle): merge across the smallest gaps.
  while (comps.length > n) {
    let bi = 0, bg = Infinity;
    for (let i = 1; i < comps.length; i++) {
      const g = comps[i][0] - comps[i - 1][1];
      if (g < bg) { bg = g; bi = i; }
    }
    comps[bi - 1] = [comps[bi - 1][0], comps[bi][1]];
    comps.splice(bi, 1);
  }
  if (comps.length === n) return comps;

  // Too few: distribute the missing letters across the widest components.
  const unit = comps.reduce((a, c) => a + (c[1] - c[0]), 0) / n;
  const want = comps.map(c => Math.max(1, Math.round((c[1] - c[0]) / unit)));
  let total = want.reduce((a, b) => a + b, 0);
  const perLetter = () => comps.map((c, i) => (c[1] - c[0]) / want[i]);
  while (total > n) { // shave the component with the tightest letters
    const pl = perLetter();
    let bi = -1, bv = Infinity;
    for (let i = 0; i < want.length; i++) if (want[i] > 1 && pl[i] < bv) { bv = pl[i]; bi = i; }
    if (bi < 0) break;
    want[bi]--; total--;
  }
  while (total < n) { // give the extra letter to the roomiest component
    const pl = perLetter();
    let bi = 0, bv = -Infinity;
    for (let i = 0; i < want.length; i++) if (pl[i] > bv) { bv = pl[i]; bi = i; }
    want[bi]++; total++;
  }

  const spans = [];
  comps.forEach((c, i) => {
    const k = want[i] - 1;
    if (k <= 0) { spans.push(c); return; }
    const minSep = Math.max(2, (c[1] - c[0]) / (k + 1) * 0.45);
    const cuts = thinnestCuts(col, c[0], c[1], k, minSep);
    const bounds = [c[0], ...cuts, c[1]];
    for (let j = 0; j < bounds.length - 1; j++) spans.push([bounds[j], bounds[j + 1]]);
  });
  return spans;
}

/**
 * Cut a recognized line into glyph instances.
 * `chars` is the CTC output from OcrEngine.recognize (x in strip pixels).
 */
export function cutLine(strip, chars, { snapRatio = 0.35 } = {}) {
  const { ink, w, h } = strip;
  const col = columnProfile(ink, w, h);
  const metrics = lineMetrics(ink, w, h);

  let word = 0;
  const real = [];
  for (const c of chars) {
    if (c.ch === ' ') { if (real.length) word++; continue; }
    real.push({ ...c, word });
  }
  const cuts = new Array(real.length + 1);
  cuts[0] = Math.max(0, real.length ? real[0].x0 : 0);
  cuts[real.length] = Math.min(w, real.length ? real[real.length - 1].x1 : w);
  // The CTC timestep that emits a letter can start inside it (a T's crossbar
  // reaches left of its stem). Grow the outer cuts over contiguous ink so the
  // whole first and last letters are captured — and erased on edit.
  if (real.length) {
    while (cuts[0] > 0 && col[Math.floor(cuts[0]) - 1] > 0) cuts[0] = Math.floor(cuts[0]) - 1;
    while (cuts[real.length] < w && col[Math.ceil(cuts[real.length])] > 0) cuts[real.length] = Math.ceil(cuts[real.length]) + 1;
  }
  for (let i = 1; i < real.length; i++) {
    const guess = (real[i - 1].x1 + real[i].x0) / 2;
    const span = Math.min(real[i - 1].x1 - real[i - 1].x0, real[i].x1 - real[i].x0);
    cuts[i] = snapCut(col, guess, Math.max(2, span * snapRatio), w);
  }

  // Round each boundary once, so neighbouring glyphs share it exactly. Using
  // floor on the left and ceil on the right would widen every cut by up to a
  // pixel on each side, and those overlaps accumulate into visible drift when
  // the line is re-typeset from the resulting advance widths.
  const edge = cuts.map(v => Math.max(0, Math.min(w, Math.round(v))));
  const out = [];
  for (let i = 0; i < real.length; i++) {
    const x0 = edge[i];
    const x1 = edge[i + 1];
    if (x1 - x0 < 1) continue;
    const box = tightBox(ink, w, h, x0, x1);
    if (!box) continue;
    out.push({
      ch: real[i].ch,
      prob: real[i].prob,
      word: real[i].word,
      cutX0: x0, cutX1: x1,
      advance: x1 - x0,
      ...box,
      bmp: cropMask(ink, w, box),
      baseline: metrics.baseline,
      metrics,
    });
  }
  // A space is not part of either neighbouring glyph. The shared CTC cut used
  // above necessarily divides that blank between both glyph cells; leaving it
  // there bakes the word gap into their advances, and the generated font then
  // adds a second synthetic space. Separate it now and retain its measured
  // width for the font's actual space glyph.
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1], cur = out[i];
    if (cur.word === prev.word) continue;
    cur.spaceBefore = Math.max(0, cur.x0 - prev.x1);
    prev.cutX1 = prev.x1;
    cur.cutX0 = cur.x0;
    prev.advance = Math.max(1, prev.cutX1 - prev.cutX0);
    cur.advance = Math.max(1, cur.cutX1 - cur.cutX0);
  }
  return { glyphs: out, metrics, columnProfile: col, cuts };
}

function tightBox(ink, w, h, x0, x1) {
  let ix0 = Infinity, ix1 = -Infinity, iy0 = Infinity, iy1 = -Infinity, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = x0; x < x1; x++) {
      if (!ink[y * w + x]) continue;
      n++;
      if (x < ix0) ix0 = x;
      if (x > ix1) ix1 = x;
      if (y < iy0) iy0 = y;
      if (y > iy1) iy1 = y;
    }
  }
  if (!n) return null;
  return { x0: ix0, y0: iy0, x1: ix1 + 1, y1: iy1 + 1, pixels: n };
}

function cropMask(ink, w, box) {
  const bw = box.x1 - box.x0, bh = box.y1 - box.y0;
  const m = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) m[y * bw + x] = ink[(box.y0 + y) * w + box.x0 + x];
  return { data: m, w: bw, h: bh };
}

/**
 * Model-free segmentation: connected components merged into glyph clusters.
 * Used for stylised lettering, logos and any region the user labels by hand,
 * where the recognizer has no useful opinion.
 */
export function geometricGlyphs(ink, w, h, { minArea = 6, mergeGapRatio = 0.12 } = {}) {
  const { boxes } = connectedComponents(ink, w, h, minArea);
  if (!boxes.length) return [];
  const heights = boxes.map(b => b.y1 - b.y0).sort((a, b) => a - b);
  const medH = heights[heights.length >> 1] || 1;
  // Merge components whose x-ranges overlap (accents, dots, split strokes).
  const items = boxes.map(b => ({ ...b, members: [b] }));
  items.sort((a, b) => a.x0 - b.x0);
  const merged = [];
  for (const it of items) {
    const last = merged[merged.length - 1];
    const gap = last ? it.x0 - last.x1 : Infinity;
    const overlap = last ? Math.min(last.x1, it.x1) - Math.max(last.x0, it.x0) : -1;
    const shouldMerge = last && (overlap > Math.min(last.x1 - last.x0, it.x1 - it.x0) * 0.55 || gap < -medH * mergeGapRatio);
    if (shouldMerge) {
      last.x0 = Math.min(last.x0, it.x0); last.x1 = Math.max(last.x1, it.x1);
      last.y0 = Math.min(last.y0, it.y0); last.y1 = Math.max(last.y1, it.y1);
      last.area += it.area; last.members.push(it);
    } else merged.push({ ...it });
  }
  const metrics = lineMetrics(ink, w, h);
  return merged.map(b => ({
    ch: '', prob: 0,
    cutX0: b.x0, cutX1: b.x1, advance: b.x1 - b.x0,
    x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, pixels: b.area,
    bmp: cropMask(ink, w, b),
    baseline: metrics.baseline, metrics,
  }));
}

/** Group boxes into text lines by vertical overlap — used by manual mode. */
export function groupIntoLines(boxes, tolerance = 0.5) {
  const sorted = boxes.slice().sort((a, b) => a.y0 - b.y0);
  const lines = [];
  for (const b of sorted) {
    const bh = b.y1 - b.y0;
    let line = null;
    for (const l of lines) {
      const ov = Math.min(l.y1, b.y1) - Math.max(l.y0, b.y0);
      if (ov > bh * tolerance) { line = l; break; }
    }
    if (!line) { line = { y0: b.y0, y1: b.y1, items: [] }; lines.push(line); }
    line.y0 = Math.min(line.y0, b.y0); line.y1 = Math.max(line.y1, b.y1);
    line.items.push(b);
  }
  for (const l of lines) l.items.sort((a, b) => a.x0 - b.x0);
  return lines;
}

const CAP_CHARS = /^[A-HK-PR-Z0-9]$/;      // flat-topped, on the baseline (no J, Q)
const X_CHARS = /^[acemnorsuvwxz]$/;

/**
 * Size, weight and word geometry for one read line, all label-aware: the cap
 * height comes from glyphs the recognizer says are capitals, so an all-caps
 * heading is no longer mistaken for a lowercase line with a huge x-height.
 */
export function analyzeLine(line) {
  const gl = line.glyphs || [];
  const base = line.metrics?.baseline ?? line.strip.h;
  const caps = [], xs = [];
  for (const g of gl) {
    const top = base - g.y0;
    if (CAP_CHARS.test(g.ch)) caps.push(top);
    else if (X_CHARS.test(g.ch)) xs.push(top);
  }
  const med = (a) => { const q = a.slice().sort((p, r) => p - r); return q.length ? q[q.length >> 1] : NaN; };
  const capPx = caps.length ? med(caps) : NaN;
  const xPx = xs.length ? med(xs) : NaN;

  // stroke weight: 2 x area / perimeter is the mean stroke width of thin
  // shapes, and — unlike run lengths — is not thrown by crossbars and bowls
  const { ink, w } = line.strip;
  let area = 0, perim = 0;
  for (const g of gl) {
    for (let y = g.y0; y < g.y1; y++) {
      for (let x = g.x0; x < g.x1; x++) {
        const i = y * w + x;
        if (!ink[i]) continue;
        area++;
        if (!ink[i - 1] || !ink[i + 1] || !ink[i - w] || !ink[i + w]) perim++;
      }
    }
  }
  const stem = perim ? (2 * area) / perim : NaN;

  // words: ink extent of each run of glyphs between spaces
  const words = [];
  const text = line.text || '';
  const wordTexts = text.split(' ').filter(Boolean);
  const byWord = new Map();
  for (const g of gl) {
    if (!byWord.has(g.word)) byWord.set(g.word, []);
    byWord.get(g.word).push(g);
  }
  for (const [wi, list] of byWord) {
    const t = wordTexts[wi];
    if (!t || list.length !== t.length) continue; // only words cut cleanly
    const x0 = Math.min(...list.map(g => g.x0)), x1 = Math.max(...list.map(g => g.x1));
    words.push({ text: t, inkW: x1 - x0, x0, x1 });
  }

  // contrast: how far the ink sits from the paper (watermarks are faint)
  const g2 = line.strip.gray, full = line.strip.inkFull || ink;
  const inkV = [], bgV = [];
  for (let i = 0; i < full.length; i += 3) (full[i] ? inkV : bgV).push(g2[i]);
  const contrast = inkV.length && bgV.length ? Math.abs(med(bgV) - med(inkV)) : 0;

  const conf = line.chars?.length ? line.chars.reduce((a, c) => a + (c.prob || 0), 0) / line.chars.length : 0;
  const slant = estimateSlant(line.strip.ink, w, gl, base);
  return { capPx, xPx, stem, words, contrast, conf, n: gl.length, slant };
}

/**
 * Slant of the lettering in degrees (positive = leaning right, i.e. italic).
 * Shear the ink back by trial angles; at the true slant every stem becomes
 * vertical, so the column profile is sharpest (maximum sum of squares).
 * Uses the line's own glyphs, so it needs no font and no training.
 */
export function estimateSlant(ink, w, gl, base) {
  if (!gl.length) return 0;
  const pts = [];
  for (const g of gl) {
    for (let y = g.y0; y < g.y1; y++) for (let x = g.x0; x < g.x1; x++) if (ink[y * w + x]) pts.push(x, base - y);
  }
  if (pts.length < 80) return 0;
  const step = Math.max(1, Math.floor(pts.length / 2 / 6000)) * 2;   // subsample big lines
  const score = (deg) => {
    const t = Math.tan(deg * Math.PI / 180);
    const col = new Map();
    for (let i = 0; i < pts.length; i += step) {
      const k = Math.round(pts[i] - pts[i + 1] * t);
      col.set(k, (col.get(k) || 0) + 1);
    }
    let e = 0;
    for (const v of col.values()) e += v * v;
    return e;
  };
  let best = 0, bestE = -1;
  for (let d = -20; d <= 26; d += 2) { const e = score(d); if (e > bestE) { bestE = e; best = d; } }
  for (let d = best - 1.5; d <= best + 1.5; d += 0.5) { const e = score(d); if (e > bestE) { bestE = e; best = d; } }
  return best;
}
