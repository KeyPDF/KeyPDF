// ocr.js — PP-OCRv5 detection + recognition through onnxruntime-web.
// We drive the ONNX sessions directly rather than using a wrapper SDK, because
// we need the raw CTC logits: the per-timestep argmax gives each character an
// x-position inside the line, which is what makes glyph cutting possible.

// KeyPDF port: onnxruntime-web and the models are VENDORED (no CDN / hub
// fetches — the app's CSP and offline use both require it).
const VENDOR = new URL('../../vendor/', import.meta.url).href;
const ORT_URL = VENDOR + 'ort/ort.wasm.min.mjs';
const HF = 'https://huggingface.co/monkt/paddleocr-onnx/resolve/main';
// Same layout as the Hugging Face repo; the vendored copy is used first.
const LOCAL = VENDOR + 'te-models';

export const MODELS = {
  det: {
    mobile: { url: `${HF}/detection/v3/det.onnx`, bytes: 2429873, label: 'Detector · PP-OCRv3 mobile (2.4 MB)' },
    server: { url: `${HF}/detection/v5/det.onnx`, bytes: 88030804, label: 'Detector · PP-OCRv5 server (88 MB, best)' },
  },
  rec: {
    english: { url: `${HF}/languages/english/rec.onnx`, dict: `${HF}/languages/english/dict.txt`, bytes: 7830888, label: 'English · PP-OCRv5 (7.8 MB)' },
    latin:   { url: `${HF}/languages/latin/rec.onnx`,   dict: `${HF}/languages/latin/dict.txt`,   bytes: 7900000, label: 'Latin / multi-European' },
    chinese: { url: `${HF}/languages/chinese/rec.onnx`, dict: `${HF}/languages/chinese/dict.txt`, bytes: 9000000, label: 'Chinese + English' },
    korean:  { url: `${HF}/languages/korean/rec.onnx`,  dict: `${HF}/languages/korean/dict.txt`,  bytes: 8500000, label: 'Korean' },
    greek:   { url: `${HF}/languages/greek/rec.onnx`,   dict: `${HF}/languages/greek/dict.txt`,   bytes: 7900000, label: 'Greek' },
    eslav:   { url: `${HF}/languages/eslav/rec.onnx`,   dict: `${HF}/languages/eslav/dict.txt`,   bytes: 7900000, label: 'Cyrillic' },
    arabic:  { url: `${HF}/languages/arabic/rec.onnx`,  dict: `${HF}/languages/arabic/dict.txt`,  bytes: 7900000, label: 'Arabic' },
  },
};

let ort = null;          // the module the CURRENT sessions belong to
let ortCpu = null, ortGpu = null;

// KeyPDF port: two vendored builds. The WebGPU build's own CPU path is ~4.5x
// slower than the plain build (see ocr-engine-paddle.js), so CPU work always
// uses the plain build; the GPU build is only used for WebGPU sessions.
async function loadBuild(kind) {
  if (kind === 'gpu') {
    if (!ortGpu) {
      ortGpu = await import(/* @vite-ignore */ VENDOR + 'ort/ort.webgpu.min.mjs');
      ortGpu.env.wasm.wasmPaths = { mjs: VENDOR + 'ort/ort-wasm-simd-threaded.asyncify.mjs', wasm: VENDOR + 'ort/ort-wasm-simd-threaded.asyncify.wasm' };
      ortGpu.env.webgpu.powerPreference = 'high-performance';
      ortGpu.env.logLevel = 'error';
    }
    return ortGpu;
  }
  if (!ortCpu) {
    ortCpu = await import(/* @vite-ignore */ ORT_URL);
    ortCpu.env.wasm.wasmPaths = VENDOR + 'ort/';
    // threads need cross-origin isolation; without it ORT would stall probing
    ortCpu.env.wasm.numThreads = (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated)
      ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    ortCpu.env.wasm.simd = true;
    ortCpu.env.logLevel = 'error';
  }
  return ortCpu;
}

export async function initRuntime(log = () => {}) {
  log('loading onnxruntime-web…');
  ort = await loadBuild('cpu');
  return ort;
}

export async function pickBackend() {
  if (typeof window !== 'undefined' && window.__KP_OCR_GPU === false) return ['wasm'];
  // a GPU that already hung/failed in this browser is not retried
  try { if (localStorage.getItem('kp_te_gpu_bad') === '1') return ['wasm']; } catch (_) {}
  const eps = [];
  if (navigator.gpu) {
    try { const a = await navigator.gpu.requestAdapter(); if (a) eps.push('webgpu'); } catch { /* no webgpu */ }
  }
  eps.push('wasm');
  return eps;
}

// GPU init and first runs can HANG rather than fail on some stacks.
function withTimeout(p, ms, what) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timeout after ' + ms + 'ms')), ms))]);
}

/** Prefer a local copy under models/, fall back to the hub. */
async function resolveUrl(url) {
  if (!url.startsWith(HF)) return url;
  const local = LOCAL + url.slice(HF.length);
  try {
    const r = await fetch(local, { method: 'HEAD' });
    if (r.ok) return local;
  } catch { /* not served locally */ }
  return url;
}

async function fetchWithProgress(url, onProgress, label) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
  const total = +(res.headers.get('content-length') || 0);
  if (!res.body || !total) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    onProgress(got / total, label);
  }
  const buf = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  return buf;
}

/** Cache model bytes in the Cache API so a reload is instant. */
async function cachedBytes(url, onProgress, label) {
  url = await resolveUrl(url);
  if (url.startsWith(LOCAL)) return fetchWithProgress(url, onProgress, label + ' (local)');
  try {
    const cache = await caches.open('glyphforge-models-v1');
    const hit = await cache.match(url);
    if (hit) { onProgress(1, label + ' (cached)'); return new Uint8Array(await hit.arrayBuffer()); }
    const bytes = await fetchWithProgress(url, onProgress, label);
    await cache.put(url, new Response(bytes));
    return bytes;
  } catch {
    return fetchWithProgress(url, onProgress, label);
  }
}

export class OcrEngine {
  constructor() {
    this.det = null; this.rec = null; this.charset = null; this.recHeight = 48;
  }

  async load({ detKey = 'mobile', recKey = 'english', onProgress = () => {} } = {}) {
    await initRuntime((m) => onProgress(0, m));
    const eps = await pickBackend();
    this.backend = eps[0];
    const d = MODELS.det[detKey], r = MODELS.rec[recKey];

    const [detBytes, recBytes, dictText] = await Promise.all([
      cachedBytes(d.url, onProgress, 'detector'),
      cachedBytes(r.url, onProgress, 'recognizer'),
      resolveUrl(r.dict).then(u => fetch(u)).then(x => x.text()),
    ]);

    this.bytes = { det: detBytes, rec: recBytes };
    onProgress(1, 'compiling graphs…');
    const cpuOpts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    let gpuOk = false;
    if (eps[0] === 'webgpu') {
      try {
        const g = await withTimeout(loadBuild('gpu'), 10000, 'webgpu module');
        const gopts = { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' };
        this.det = await withTimeout(g.InferenceSession.create(detBytes, gopts), 10000, 'webgpu det');
        this.rec = await withTimeout(g.InferenceSession.create(recBytes, gopts), 10000, 'webgpu rec');
        this.detOrt = this.recOrt = g;
        this.detBackend = this.recBackend = 'webgpu';
        gpuOk = true;
      } catch (e) {
        console.warn('[te-ocr] WebGPU unavailable (' + (e && e.message) + '); using CPU');
        try { localStorage.setItem('kp_te_gpu_bad', '1'); } catch (_) {}
      }
    }
    if (!gpuOk) {
      const c = await loadBuild('cpu');
      this.det = await c.InferenceSession.create(detBytes, cpuOpts);
      this.rec = await c.InferenceSession.create(recBytes, cpuOpts);
      this.detOrt = this.recOrt = c;
      this.detBackend = this.recBackend = 'wasm';
    }
    this.backend = this.detBackend;

    // Paddle CTC layout: index 0 is blank, dictionary follows, trailing space.
    const lines = dictText.replace(/\r/g, '').split('\n');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    this.charset = ['', ...lines, ' '];
    this.recKey = recKey; this.detKey = detKey;
    return this;
  }

  get ready() { return !!(this.det && this.rec); }

  /**
   * Run a model; if WebGPU fails at inference time, rebuild that model on WASM
   * and retry. Some ops only fail when executed, not when the session is
   * created — e.g. the PP-OCRv5 server detector's MaxPool with ceil_mode,
   * which ORT's WebGPU kernel does not implement yet.
   */
  async runSafe(which, feeds) {
    try {
      const p = this[which].run(feeds);
      return await (this[which + 'Backend'] === 'webgpu' ? withTimeout(p, 12000, which + ' webgpu run') : p);
    } catch (e) {
      if (this[which + 'Backend'] === 'wasm') throw e;
      // A GPU that hangs or fails once is not worth keeping for either model.
      console.warn(`${which}: WebGPU run failed (${e.message}); switching OCR to CPU`);
      try { localStorage.setItem('kp_te_gpu_bad', '1'); } catch (_) {}
      const c = await loadBuild('cpu');
      for (const m of ['det', 'rec']) {
        if (this[m + 'Backend'] !== 'webgpu') continue;
        this[m] = await c.InferenceSession.create(this.bytes[m], { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        this[m + 'Ort'] = c;
        this[m + 'Backend'] = 'wasm';
      }
      this.backend = this.detBackend === this.recBackend ? this.detBackend : `det:${this.detBackend} rec:${this.recBackend}`;
      this.onBackendChange?.(this.backend);
      // feeds were built with the other module's Tensor class: rebuild them
      const f2 = {};
      for (const [k, t] of Object.entries(feeds)) f2[k] = new c.Tensor(t.type, t.data, t.dims);
      return this[which].run(f2);
    }
  }

  /** Run DBNet. Returns quads in source-image pixel coordinates. */
  async detect(imageData, { limit = 960, boxThresh = 0.5, mapThresh = 0.3, unclip = 1.7 } = {}) {
    const { width: W, height: H } = imageData;
    const scale = Math.min(limit / Math.max(W, H), 2);
    const w = Math.max(32, Math.round(W * scale / 32) * 32);
    const h = Math.max(32, Math.round(H * scale / 32) * 32);
    const c = new OffscreenCanvas(w, h), ctx = c.getContext('2d', { willReadFrequently: true });
    const tmp = new OffscreenCanvas(W, H);
    tmp.getContext('2d').putImageData(imageData, 0, 0);
    ctx.drawImage(tmp, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;

    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    const input = new Float32Array(3 * w * h);
    for (let i = 0, p = 0; i < w * h; i++, p += 4) {
      input[i]             = (px[p]     / 255 - mean[0]) / std[0];
      input[w * h + i]     = (px[p + 1] / 255 - mean[1]) / std[1];
      input[2 * w * h + i] = (px[p + 2] / 255 - mean[2]) / std[2];
    }
    const name = this.det.inputNames[0];
    const out = await this.runSafe('det', { [name]: new this.detOrt.Tensor('float32', input, [1, 3, h, w]) });
    const probTensor = out[this.det.outputNames[0]];
    const prob = probTensor.data;
    const dims = probTensor.dims;
    const ph = dims.length === 4 ? dims[2] : h;
    const pw = dims.length === 4 ? dims[3] : w;

    const bin = new Uint8Array(pw * ph);
    for (let i = 0; i < bin.length; i++) bin[i] = prob[i] > mapThresh ? 1 : 0;

    const quads = [];
    for (const comp of labelComponents(bin, pw, ph, 12)) {
      let s = 0;
      for (const i of comp.pixels) s += prob[i];
      const score = s / comp.pixels.length;
      if (score < boxThresh) continue;
      const rect = expandRect(minAreaRect(convexHull(comp.points)), unclip);
      const sx = W / pw, sy = H / ph;
      quads.push({ score, angle: rect.angle, poly: rect.corners.map(([x, y]) => [x * sx, y * sy]) });
    }
    quads.sort((a, b) => {
      const ay = Math.min(...a.poly.map(p => p[1])), by = Math.min(...b.poly.map(p => p[1]));
      const ah = Math.max(...a.poly.map(p => p[1])) - ay;
      if (Math.abs(ay - by) > ah * 0.5) return ay - by;
      return Math.min(...a.poly.map(p => p[0])) - Math.min(...b.poly.map(p => p[0]));
    });
    return quads;
  }

  /**
   * Recognize one upright line strip.
   * Returns { text, chars:[{ch, prob, t, xc, x0, x1}] } with x in strip pixels.
   */
  async recognize(stripCanvas) {
    const H = this.recHeight;
    const target = Math.max(8, Math.round(stripCanvas.width * H / stripCanvas.height));
    const w = Math.min(2400, target);
    const c = new OffscreenCanvas(w, H), ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, H);
    ctx.drawImage(stripCanvas, 0, 0, w, H);
    const px = ctx.getImageData(0, 0, w, H).data;
    const input = new Float32Array(3 * w * H);
    for (let i = 0, p = 0; i < w * H; i++, p += 4) {
      input[i]             = (px[p]     / 255 - 0.5) / 0.5;
      input[w * H + i]     = (px[p + 1] / 255 - 0.5) / 0.5;
      input[2 * w * H + i] = (px[p + 2] / 255 - 0.5) / 0.5;
    }
    const name = this.rec.inputNames[0];
    const out = await this.runSafe('rec', { [name]: new this.recOrt.Tensor('float32', input, [1, 3, H, w]) });
    const t = out[this.rec.outputNames[0]];
    const T = t.dims[1], C = t.dims[2], data = t.data;

    // This export already ends in a softmax; applying another one flattens
    // every confidence to ~1/C. Detect which kind of output we have.
    let rowSum = 0;
    for (let k = 0; k < C; k++) rowSum += data[k];
    const isProb = Math.abs(rowSum - 1) < 0.02 && data[0] >= 0;

    const chars = [];
    let prev = -1;
    for (let i = 0; i < T; i++) {
      const off = i * C;
      let best = 0, mx = -Infinity;
      for (let k = 0; k < C; k++) { const v = data[off + k]; if (v > mx) { mx = v; best = k; } }
      let prob = mx;
      if (!isProb) {
        let sum = 0;
        for (let k = 0; k < C; k++) sum += Math.exp(data[off + k] - mx);
        prob = 1 / sum;
      }
      if (best !== 0 && best !== prev) {
        const ch = this.charset[best];
        if (ch) chars.push({ ch, prob, t: i, code: best });
      }
      prev = best;
    }

    // Map CTC timesteps onto strip x: each timestep covers width/T of the crop,
    // and boundaries sit midway between consecutive emissions.
    const stepX = stripCanvas.width / T;
    for (const ch of chars) ch.xc = (ch.t + 0.5) * stepX;
    for (let i = 0; i < chars.length; i++) {
      const p = chars[i - 1], n = chars[i + 1];
      chars[i].x0 = p ? (p.xc + chars[i].xc) / 2 : Math.max(0, chars[i].xc - stepX * 1.5);
      chars[i].x1 = n ? (n.xc + chars[i].xc) / 2 : Math.min(stripCanvas.width, chars[i].xc + stepX * 1.5);
    }
    // leading/trailing spaces carry no ink and would shift the layout origin
    while (chars.length && chars[0].ch === ' ') chars.shift();
    while (chars.length && chars[chars.length - 1].ch === ' ') chars.pop();
    return { text: chars.map(c => c.ch).join(''), chars, timesteps: T, stepX };
  }
}

/* ---------- geometry helpers ---------- */

function labelComponents(bin, w, h, minPixels) {
  const seen = new Uint8Array(w * h), comps = [];
  const stack = new Int32Array(w * h);
  for (let i = 0; i < bin.length; i++) {
    if (!bin[i] || seen[i]) continue;
    let sp = 0;
    stack[sp++] = i; seen[i] = 1;
    const pixels = [], points = [];
    while (sp) {
      const p = stack[--sp];
      pixels.push(p);
      const x = p % w, y = (p / w) | 0;
      points.push([x, y]);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (bin[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
    }
    if (pixels.length >= minPixels) comps.push({ pixels, points });
  }
  return comps;
}

function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/** Rotating calipers minimum-area rectangle. */
function minAreaRect(hull) {
  if (hull.length < 3) {
    const xs = hull.map(p => p[0]), ys = hull.map(p => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    return { corners: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], angle: 0, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  }
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const cos = Math.cos(-ang), sin = Math.sin(-ang);
    let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
    for (const p of hull) {
      const x = p[0] * cos - p[1] * sin, y = p[0] * sin + p[1] * cos;
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;
    }
    const area = (maxx - minx) * (maxy - miny);
    if (!best || area < best.area) best = { area, ang, minx, maxx, miny, maxy };
  }
  const { ang, minx, maxx, miny, maxy } = best;
  const cos = Math.cos(ang), sin = Math.sin(ang);
  const un = (x, y) => [x * cos - y * sin, x * sin + y * cos];
  let corners = [un(minx, miny), un(maxx, miny), un(maxx, maxy), un(minx, maxy)];
  let w = maxx - minx, h = maxy - miny, angle = ang;
  if (h > w) { // keep the long edge horizontal
    corners = [corners[3], corners[0], corners[1], corners[2]];
    const t = w; w = h; h = t;
    angle = ang + Math.PI / 2;
  }
  while (angle > Math.PI / 2) angle -= Math.PI;
  while (angle < -Math.PI / 2) angle += Math.PI;
  const cc = un((minx + maxx) / 2, (miny + maxy) / 2);
  return { corners, angle, w, h, cx: cc[0], cy: cc[1] };
}

function expandRect(r, ratio) {
  const area = r.w * r.h, peri = 2 * (r.w + r.h);
  const d = peri > 0 ? (area * ratio) / peri : 0;
  const w = r.w + 2 * d, h = r.h + 2 * d;
  const cos = Math.cos(r.angle), sin = Math.sin(r.angle);
  const pt = (dx, dy) => [r.cx + dx * cos - dy * sin, r.cy + dx * sin + dy * cos];
  return { ...r, w, h, corners: [pt(-w / 2, -h / 2), pt(w / 2, -h / 2), pt(w / 2, h / 2), pt(-w / 2, h / 2)] };
}

/** Sample an upright strip out of a rotated quad in the source image. */
export function cropQuad(imageData, poly, pad = 2) {
  const [p0, p1, p2, p3] = poly;
  const w = Math.round(Math.max(Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), Math.hypot(p2[0] - p3[0], p2[1] - p3[1])));
  const h = Math.round(Math.max(Math.hypot(p3[0] - p0[0], p3[1] - p0[1]), Math.hypot(p2[0] - p1[0], p2[1] - p1[1])));
  const W = Math.max(4, w + pad * 2), H = Math.max(4, h + pad * 2);
  const src = new OffscreenCanvas(imageData.width, imageData.height);
  src.getContext('2d').putImageData(imageData, 0, 0);
  const out = new OffscreenCanvas(W, H), ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  const ux = [(p1[0] - p0[0]) / (w || 1), (p1[1] - p0[1]) / (w || 1)];
  const uy = [(p3[0] - p0[0]) / (h || 1), (p3[1] - p0[1]) / (h || 1)];
  const ox = p0[0] - pad * ux[0] - pad * uy[0];
  const oy = p0[1] - pad * ux[1] - pad * uy[1];
  const inv = invert2x3(ux[0], ux[1], uy[0], uy[1], ox, oy);
  ctx.setTransform(inv.a, inv.b, inv.c, inv.d, inv.e, inv.f);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return { canvas: out, pad, origin: [ox, oy], ux, uy };
}

function invert2x3(a, b, c, d, e, f) {
  const det = a * d - b * c || 1e-9;
  return { a: d / det, b: -b / det, c: -c / det, d: a / det, e: (c * f - d * e) / det, f: (b * e - a * f) / det };
}
