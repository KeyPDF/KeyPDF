// fontclassify.js — suggest the typeface of scanned text from ~3,500 Google
// Fonts (Storia-AI font-classify, MIT; EfficientNet-B3, FP16 ONNX).
//
// The classifier only WIDENS the font matcher's search: its top guesses are
// added as candidates and fontmatch.js still scores every candidate against
// the scanned glyphs, so a wrong guess cannot win over a better-fitting font.
//
// Preprocessing mirrors the upstream inference script exactly: RGB, crop to
// at most 1024 px (top-left), scale so the longer side is `size` (320) keeping
// aspect, pad white (centred), ImageNet mean/std, CHW float32.
//
// Training images are a SHORT phrase (5–30 chars) at 16–96 px on a 256 px
// square, so the crop given to the model is a window of each line about THREE
// text-heights wide (text fills the frame like training). Measured on scans:
// true font in the top 5 for 5/5 fonts at 3x vs 2/5 at 6x; longer windows and
// sliding extra windows along the line both make it worse.
import { initRuntime } from './ocr.js';

const VENDOR = new URL('../../vendor/te-models/fontclass/', import.meta.url).href;
const MODEL_URL = VENDOR + 'model_fp16.onnx';
const NAMES_URL = VENDOR + 'classnames.json';
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

let sessionPromise = null;
function getSession() {
  if (!sessionPromise) sessionPromise = (async () => {
    const [ort, modelBuf, meta] = await Promise.all([
      initRuntime(),
      fetch(MODEL_URL).then((r) => { if (!r.ok) throw new Error('font classifier model: HTTP ' + r.status); return r.arrayBuffer(); }),
      fetch(NAMES_URL).then((r) => { if (!r.ok) throw new Error('font classifier names: HTTP ' + r.status); return r.json(); }),
    ]);
    const session = await ort.InferenceSession.create(new Uint8Array(modelBuf), {
      executionProviders: ['wasm'], graphOptimizationLevel: 'all',
    });
    return { ort, session, names: meta.classnames, size: meta.size || 320 };
  })().catch((e) => { sessionPromise = null; throw e; });
  return sessionPromise;
}

// RGBA crop (x0,y0,w,h of img) -> model input tensor data (Float32Array CHW).
function toInput(img, W, x0, y0, w, h, size) {
  w = Math.min(w, 1024); h = Math.min(h, 1024); // CutMax(1024)
  const src = new OffscreenCanvas(w, h);
  const sctx = src.getContext('2d');
  const id = sctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const s = ((y0 + y) * W + x0) * 4;
    id.data.set(img.data.subarray(s, s + w * 4), y * w * 4);
  }
  sctx.putImageData(id, 0, 0);
  // ResizeWithPad((size,size)), white padding, centred
  const r = size / Math.max(w, h), nw = Math.max(1, Math.floor(w * r)), nh = Math.max(1, Math.floor(h * r));
  const dst = new OffscreenCanvas(size, size);
  const dctx = dst.getContext('2d', { willReadFrequently: true });
  dctx.fillStyle = '#fff'; dctx.fillRect(0, 0, size, size);
  dctx.imageSmoothingEnabled = true; dctx.imageSmoothingQuality = 'high';
  dctx.drawImage(src, Math.floor((size - nw) / 2), Math.floor((size - nh) / 2), nw, nh);
  const px = dctx.getImageData(0, 0, size, size).data, n = size * size;
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    out[i] = (px[i * 4] / 255 - MEAN[0]) / STD[0];
    out[n + i] = (px[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
    out[2 * n + i] = (px[i * 4 + 2] / 255 - MEAN[2]) / STD[2];
  }
  return out;
}

// Training-like window of one OCR line: full line height (+ a little air),
// about three text-heights wide, starting at the line's left ink.
function lineWindow(ln, W, H) {
  const lh = Math.max(4, ln.y1 - ln.y0);
  const padY = Math.round(lh * 0.35), padX = Math.round(lh * 0.5);
  const x0 = Math.max(0, Math.floor(ln.x0 - padX));
  const x1 = Math.min(W, Math.ceil(Math.min(ln.x1 + padX, ln.x0 + lh * 3)));
  const y0 = Math.max(0, Math.floor(ln.y0 - padY));
  const y1 = Math.min(H, Math.ceil(ln.y1 + padY));
  if (x1 - x0 < 8 || y1 - y0 < 6) return null;
  return { x0, y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Classify the typeface of a group of scanned lines (same style).
 * img: {data: RGBA}, W/H: image size, lines: [{x0,y0,x1,y1}] (image px).
 * Returns [{name, prob}] — top `k` Google Fonts file stems, probabilities
 * averaged over up to `maxLines` lines.
 */
export async function classifyLines(img, W, H, lines, { k = 5, maxLines = 3 } = {}) {
  const wins = [];
  // prefer the longest lines (most letters in the window)
  const sorted = lines.slice().sort((a, b) => (b.x1 - b.x0) - (a.x1 - a.x0));
  for (const ln of sorted) {
    const w = lineWindow(ln, W, H);
    if (w) wins.push(w);
    if (wins.length >= maxLines) break;
  }
  if (!wins.length) return [];
  const { ort, session, names, size } = await getSession();
  const sum = new Float64Array(names.length);
  for (const w of wins) {
    const data = toInput(img, W, w.x0, w.y0, w.w, w.h, size);
    const res = await session.run({ input: new ort.Tensor('float32', data, [1, 3, size, size]) });
    const logits = res[session.outputNames[0]].data;
    let max = -Infinity;
    for (let i = 0; i < logits.length; i++) if (logits[i] > max) max = logits[i];
    let z = 0;
    const p = new Float64Array(logits.length);
    for (let i = 0; i < logits.length; i++) { p[i] = Math.exp(logits[i] - max); z += p[i]; }
    for (let i = 0; i < p.length; i++) sum[i] += p[i] / z;
  }
  const idx = Array.from(sum.keys()).sort((a, b) => sum[b] - sum[a]).slice(0, k);
  return idx.map((i) => ({ name: names[i], prob: sum[i] / wins.length }));
}

// for tests: classify an arbitrary RGBA region
export async function classifyRegion(img, W, x0, y0, w, h) {
  const { ort, session, names, size } = await getSession();
  const data = toInput(img, W, x0, y0, w, h, size);
  const res = await session.run({ input: new ort.Tensor('float32', data, [1, 3, size, size]) });
  const logits = Array.from(res[session.outputNames[0]].data);
  const top = logits.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, 5);
  return top.map(([, i]) => names[i]);
}
