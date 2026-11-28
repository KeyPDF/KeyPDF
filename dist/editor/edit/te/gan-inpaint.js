// Optional compact MI-GAN inpainting. The shipped graph is a weight-only INT8
// conversion and gzip-compressed, so its network/download footprint is 6.0 MB.

import { initRuntime } from './ocr.js';

export const GAN_MODEL = {
  // KeyPDF: vendored next to the OCR models
  local: new URL('../../vendor/te-models/inpaint/migan_256_int8.onnx.gz', import.meta.url).href,
  compressedBytes: 6002201,
  runtimeBytes: 7723675,
  size: 256,
};

let sessionPromise = null;

async function modelBytes(onProgress) {
  const r = await fetch(GAN_MODEL.local);
  if (!r.ok) throw new Error(`Compact AI eraser: HTTP ${r.status}`);
  const total = +(r.headers.get('content-length') || GAN_MODEL.compressedBytes);
  const reader = r.body?.getReader();
  let compressed;
  if (!reader) compressed = new Uint8Array(await r.arrayBuffer());
  else {
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onProgress(Math.min(1, got / total), 'compact AI eraser');
    }
    compressed = new Uint8Array(got); let at = 0;
    for (const chunk of chunks) { compressed.set(chunk, at); at += chunk.length; }
  }
  if (!('DecompressionStream' in globalThis)) throw new Error('This browser cannot unpack the compact AI model');
  onProgress(1, 'unpacking compact AI eraser…');
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function getSession(onProgress = () => {}) {
  if (!sessionPromise) sessionPromise = (async () => {
    // KeyPDF: CPU (plain wasm build). It runs in the background erase
    // workers, where it competes with nothing the user is waiting on.
    const [ort, bytes] = await Promise.all([initRuntime(m => onProgress(0, m)), modelBytes(onProgress)]);
    onProgress(1, 'compiling compact AI eraser…');
    return { ort, session: await ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm'], graphOptimizationLevel: 'all',
    }) };
  })().catch(e => { sessionPromise = null; throw e; });
  return sessionPromise;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * MI-GAN expects uint8 RGB plus an inverse mask (255 keep, 0 fill). The source
 * crop is aspect-fitted into 256² and edge-extended; only requested source
 * pixels are copied back, leaving everything else bit-identical.
 */
export async function ganInpaint(image, mask, { onProgress = () => {} } = {}) {
  const { width: w, height: h, data } = image;
  const N = GAN_MODEL.size, plane = N * N;
  const scale = Math.min(N / w, N / h);
  const dw = w * scale, dh = h * scale;
  const ox = (N - dw) / 2, oy = (N - dh) / 2;
  const rgb = new Uint8Array(3 * plane);
  const keep = new Uint8Array(plane);

  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const inside = x >= ox && x < ox + dw && y >= oy && y < oy + dh;
    const sx = clamp(Math.floor((x - ox) / scale), 0, w - 1);
    const sy = clamp(Math.floor((y - oy) / scale), 0, h - 1);
    const si = sy * w + sx, di = y * N + x;
    rgb[di] = data[si * 4];
    rgb[plane + di] = data[si * 4 + 1];
    rgb[plane * 2 + di] = data[si * 4 + 2];
    keep[di] = inside && mask[si] ? 0 : 255;
  }

  const { ort, session } = await getSession(onProgress);
  const result = await session.run({
    image: new ort.Tensor('uint8', rgb, [1, 3, N, N]),
    mask: new ort.Tensor('uint8', keep, [1, 1, N, N]),
  });
  const pred = result.result.data;
  const out = new ImageData(new Uint8ClampedArray(data), w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const si = y * w + x;
    if (!mask[si]) continue;
    const mx = clamp(Math.round(ox + (x + .5) * scale - .5), 0, N - 1);
    const my = clamp(Math.round(oy + (y + .5) * scale - .5), 0, N - 1);
    const mi = my * N + mx;
    out.data[si * 4] = pred[mi];
    out.data[si * 4 + 1] = pred[plane + mi];
    out.data[si * 4 + 2] = pred[plane * 2 + mi];
  }
  return out;
}

/**
 * KeyPDF: a text line's window is very wide (a full-width line is ~12x wider
 * than tall); fitting it whole into 256² would shrink it ~12x and bring the
 * fill back blurry. Run MI-GAN on square tiles of the window's height along
 * the line instead (overlapping, so every hole pixel gets full context).
 * `mask` = everything unknown (the hole AND other text: never used as context).
 */
export async function ganInpaintTiled(image, mask, opts = {}) {
  const { width: w, height: h } = image;
  const S = Math.min(h, 512);
  if (w <= S * 1.5) return ganInpaint(image, mask, opts);
  const out = new ImageData(new Uint8ClampedArray(image.data), w, h);
  const step = Math.max(1, Math.floor(S * 0.75));
  for (let x0 = 0; x0 < w; x0 += step) {
    const tx0 = Math.min(x0, Math.max(0, w - S)), tw = Math.min(S, w - tx0);
    let any = false;
    const only = opts.only || null;   // only tiles containing these pixels matter
    const tImg = new ImageData(tw, h), tMask = new Uint8Array(tw * h);
    for (let y = 0; y < h; y++) {
      const r = (y * w + tx0) * 4;
      tImg.data.set(image.data.subarray(r, r + tw * 4), y * tw * 4);
      for (let x = 0; x < tw; x++) {
        tMask[y * tw + x] = mask[y * w + tx0 + x];
        if (tMask[y * tw + x] && (!only || only[y * w + tx0 + x])) any = true;
      }
    }
    if (any) {
      const f = await ganInpaint(tImg, tMask, opts);
      for (let y = 0; y < h; y++) for (let x = 0; x < tw; x++) {
        if (!tMask[y * tw + x]) continue;
        const d = (y * w + tx0 + x) * 4, s2 = (y * tw + x) * 4;
        out.data[d] = f.data[s2]; out.data[d + 1] = f.data[s2 + 1]; out.data[d + 2] = f.data[s2 + 2];
      }
    }
    if (tx0 + tw >= w) break;
  }
  return out;
}
