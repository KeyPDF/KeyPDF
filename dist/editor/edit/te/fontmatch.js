// fontmatch.js — identify the typeface instead of tracing it.
//
// This is what Acrobat does: find the real font and use it, so every glyph,
// case and spacing is right. We score candidate fonts against what the image
// shows, using three independent signals:
//   1. width:  each word's ink width implies a font size; for the right font
//              every word implies the SAME size, and it agrees with the size
//              implied by the measured cap height
//   2. height: x-height / cap-height proportion
//   3. shape:  rendered glyphs vs the actual glyph bitmaps (IoU), which is
//              what separates regular from bold and one sans from another
// Tracing stays as the fallback for lettering no candidate explains.

const FS = 'https://cdn.jsdelivr.net/npm/@fontsource';

// Metric-compatible clones of the Office / Windows core fonts come first:
// documents are overwhelmingly set in those.
export const WEB_FONTS = [
  { id: 'carlito', family: 'Carlito', like: 'Calibri' },
  { id: 'caladea', family: 'Caladea', like: 'Cambria' },
  { id: 'arimo', family: 'Arimo', like: 'Arial / Helvetica' },
  { id: 'tinos', family: 'Tinos', like: 'Times New Roman' },
  { id: 'cousine', family: 'Cousine', like: 'Courier New' },
  { id: 'gelasio', family: 'Gelasio', like: 'Georgia' },
  { id: 'open-sans', family: 'Open Sans' },
  { id: 'roboto', family: 'Roboto' },
  { id: 'lato', family: 'Lato' },
  { id: 'source-sans-3', family: 'Source Sans 3' },
  { id: 'noto-sans', family: 'Noto Sans' },
  { id: 'noto-serif', family: 'Noto Serif' },
  { id: 'pt-sans', family: 'PT Sans' },
  { id: 'pt-serif', family: 'PT Serif' },
  { id: 'merriweather', family: 'Merriweather' },
  { id: 'montserrat', family: 'Montserrat' },
  { id: 'poppins', family: 'Poppins' },
  { id: 'inter', family: 'Inter' },
  { id: 'raleway', family: 'Raleway' },
  { id: 'ubuntu', family: 'Ubuntu' },
  { id: 'libre-baskerville', family: 'Libre Baskerville' },
  { id: 'eb-garamond', family: 'EB Garamond' },
  { id: 'playfair-display', family: 'Playfair Display' },
  { id: 'nunito', family: 'Nunito' },
  { id: 'work-sans', family: 'Work Sans' },
  { id: 'fira-sans', family: 'Fira Sans' },
  { id: 'dejavu-sans', family: 'DejaVu Sans', like: 'Verdana' },
];

// Rendered straight from the OS when installed; nothing to download.
export const SYSTEM_FONTS = [
  'Calibri', 'Cambria', 'Candara', 'Corbel', 'Constantia', 'Segoe UI',
  'Arial', 'Arial Narrow', 'Helvetica', 'Helvetica Neue', 'Verdana', 'Tahoma',
  'Trebuchet MS', 'Gill Sans', 'Futura', 'Avenir', 'Avenir Next', 'Optima',
  'Century Gothic', 'Franklin Gothic Medium', 'Lucida Grande',
  'Times New Roman', 'Times', 'Georgia', 'Palatino', 'Book Antiqua',
  'Baskerville', 'Garamond', 'Didot', 'Courier New', 'Menlo', 'American Typewriter',
];

const loaded = new Map();

function webCandidate(f, weight, italic) {
  const style = italic ? 'italic' : 'normal';
  const alias = `GFM ${f.family} ${weight}${italic ? 'i' : ''}`;
  return {
    key: `web:${f.id}:${weight}:${style}`,
    label: `${f.family} ${weight === 700 ? 'Bold' : 'Regular'}${italic ? ' Italic' : ''}`,
    family: f.family, like: f.like || null, weight, italic, source: 'web',
    cssFamily: `"${alias}"`,
    url: `${FS}/${f.id}/files/${f.id}-latin-${weight}-${style}.woff2`,
    async load() {
      if (loaded.has(this.key)) return loaded.get(this.key);
      const p = (async () => {
        const face = new FontFace(alias, `url(${this.url})`, { weight: String(weight), style });
        await face.load();
        document.fonts.add(face);
        return true;
      })().catch(() => false);
      loaded.set(this.key, p);
      return p;
    },
  };
}

function systemCandidate(name, weight, italic) {
  return {
    key: `sys:${name}:${weight}:${italic ? 'italic' : 'normal'}`,
    label: `${name} ${weight === 700 ? 'Bold' : 'Regular'}${italic ? ' Italic' : ''}`,
    family: name, like: null, weight, italic, source: 'system',
    cssFamily: `"${name}"`,
    async load() { return true; },
  };
}

/** The platform UI face is always available and maps to SF Pro on macOS. */
function platformCandidate(weight, italic) {
  const style = italic ? 'italic' : 'normal';
  return {
    key: `platform:system-ui:${weight}:${style}`,
    label: `System UI ${weight}${italic ? ' Italic' : ''}`,
    family: 'System UI', like: null, weight, italic, source: 'system',
    cssFamily: 'system-ui',
    async load() { return true; },
  };
}

/**
 * Word — the source of most documents — sets text without ligatures, but
 * browsers apply a font's standard ligatures (fi, fl, and in Calibri even
 * "ti"). A zero-width non-joiner after f and t breaks them without changing
 * any advance, so what we draw matches what the document printed.
 */
export function noLigatures(text) {
  return text.replace(/([ft])(?=[a-zA-Z])/g, '$1\u200c');
}

export function fontCss(c, px) {
  return `${c.italic ? 'italic ' : ''}${c.weight} ${px.toFixed(2)}px ${c.cssFamily}`;
}

let measureCtx = null;
function mctx() {
  if (!measureCtx) measureCtx = new OffscreenCanvas(8, 8).getContext('2d', { willReadFrequently: true });
  return measureCtx;
}

/** A system font is present if it renders differently from both fallbacks. */
export function systemFontInstalled(name) {
  const ctx = mctx();
  const probe = 'mmmmmmmmmmlli1WQ@#';
  const m = (f) => { ctx.font = f; return ctx.measureText(probe).width; };
  const mono = m('72px monospace'), serif = m('72px serif'), sans = m('72px sans-serif');
  return m(`72px "${name}", monospace`) !== mono || m(`72px "${name}", serif`) !== serif || m(`72px "${name}", sans-serif`) !== sans;
}

/**
 * Candidate fonts for one style. `italic` comes from the measured slant of
 * the lettering, so upright text is only compared with upright fonts and
 * slanted text only with italics (every web candidate ships a real italic;
 * system fonts fall back to the browser's oblique where they have none).
 */
export function buildCandidates({ italic = false, extraSystem = [] } = {}) {
  // Include intermediate weights for the native UI face. Product headings
  // commonly use SF Pro 600/800; restricting candidates to 400/700 can reject
  // an otherwise exact match and send a simple heading into the tracer.
  const out = [400, 500, 600, 700, 800, 900].map(w => platformCandidate(w, italic));
  for (const f of WEB_FONTS) for (const w of [400, 700]) out.push(webCandidate(f, w, italic));
  const sys = [...new Set([...SYSTEM_FONTS, ...extraSystem])].filter(systemFontInstalled);
  for (const name of sys) for (const w of [400, 700]) out.push(systemCandidate(name, w, italic));
  return out;
}

/* ---------------- measuring a candidate ---------------- */

function inkBox(c, text, px) {
  const ctx = mctx();
  ctx.font = fontCss(c, px);
  const m = ctx.measureText(noLigatures(text));
  return {
    left: m.actualBoundingBoxLeft, right: m.actualBoundingBoxRight,
    ascent: m.actualBoundingBoxAscent, descent: m.actualBoundingBoxDescent,
    width: m.width,
  };
}

const metricCache = new Map();
function candidateMetrics(c) {
  if (metricCache.has(c.key)) return metricCache.get(c.key);
  const H = inkBox(c, 'H', 100).ascent / 100;
  const x = inkBox(c, 'x', 100).ascent / 100;
  const space = inkBox(c, ' ', 100).width / 100;
  const r = { cap: H, xh: x, space };
  metricCache.set(c.key, r);
  return r;
}

const median = (a) => {
  if (!a.length) return NaN;
  const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Cheap, font-intrinsic width score.
 *
 * Each word's ink width implies a font size. For the right font, every word
 * in a line implies the SAME size, whatever its letters — so the spread of
 * implied sizes within a line measures the font, not our measurement noise.
 * (Comparing against the measured cap height instead is swamped by +-1px of
 * baseline error, which at body sizes is bigger than the gap between fonts.)
 */
function scoreCheap(c, group) {
  const cm = candidateMetrics(c);
  if (!(cm.cap > 0.2)) return null;
  const spreads = [], agree = [];
  const perLine = [];
  for (const line of group.lines) {
    const logs = [];
    for (const w of line.words) {
      if (w.text.length < 3 || w.inkW < 8) continue;
      const b = inkBox(c, w.text, 100);
      const iw = b.left + b.right;
      if (iw <= 0) continue;
      logs.push({ v: Math.log((w.inkW / iw) * 100), n: w.text.length });
    }
    const sH = line.capPx / cm.cap;
    if (!logs.length) { perLine.push({ line, size: sH, n: 0 }); continue; }
    const mid = median(logs.map(l => l.v));
    for (const l of logs) spreads.push(Math.abs(l.v - mid));
    const size = Math.exp(mid);
    perLine.push({ line, size, n: logs.length });
    // height agreement, with a tolerance for the +-1px cap measurement
    agree.push(Math.max(0, Math.abs(Math.log(size / sH)) - 1.2 / Math.max(8, line.capPx)));
  }
  if (!spreads.length) return null;
  const widthErr = median(spreads);
  const heightErr = agree.length ? median(agree) : 0;
  let propErr = 0;
  if (group.xOverCap) propErr = Math.abs(Math.log((cm.xh / cm.cap) / group.xOverCap));
  return { widthErr, heightErr, propErr, perLine };
}

let wordCanvas = null;

/** Per-line ink coverage in 0..1, from the grey levels, so antialiasing counts. */
function coverageOf(line) {
  if (line._cov) return line._cov;
  const { gray, inkFull, ink, w, h } = line.ref.strip;
  const full = inkFull || ink;
  const inkV = [], bgV = [];
  for (let i = 0; i < full.length; i += 2) (full[i] ? inkV : bgV).push(gray[i]);
  const paper = median(bgV), dark = median(inkV);
  const span = paper - dark || 1;
  const cov = new Float32Array(w * h);
  for (let i = 0; i < cov.length; i++) cov[i] = Math.min(1, Math.max(0, (paper - gray[i]) / span));
  line._cov = cov;
  return cov;
}

// Ink spread to try: a scan fattens every stroke (dot gain), so a clean
// render must be allowed to thicken before it is compared, or naturally
// heavier fonts win for the wrong reason.
export const SPREADS = [0, 0.7, 1.4];

/**
 * Shape score: render whole words at the fitted size, aligned on the original
 * baseline and left ink edge, and compare coverage with the image pixel for
 * pixel (soft IoU, best of +-1px registration). No per-glyph rescaling, so
 * wrong proportions, weight, spacing and kerning all cost points.
 */
function scoreShape(c, group, perLine, finishes = SPREADS.map(sp => ({ spread: sp, blur: 0 })), kerning = true) {
  const sizeOf = new Map(perLine.map(p => [p.line, p.size]));
  if (!wordCanvas) wordCanvas = new OffscreenCanvas(64, 64);
  const ctx0 = mctx();
  let best = { shape: 0, spread: 0, blur: 0 };
  const perSpread = finishes.map(() => []);
  for (const { line, word } of group.wordSamples) {
    const strip = line.ref.strip;
    const cov = coverageOf(line);
    const base = line.ref.metrics?.baseline ?? strip.h;
    if (!sizeOf.get(line)) continue;
    // Size each word by its own ink width: both ends then line up exactly, and
    // what is left to disagree is the glyph shapes and the spacing inside the
    // word — which is precisely what separates one font from another.
    ctx0.font = fontCss(c, 100);
    ctx0.fontKerning = kerning ? 'normal' : 'none';
    const m0 = ctx0.measureText(noLigatures(word.text));
    ctx0.fontKerning = 'normal';
    const iw0 = m0.actualBoundingBoxLeft + m0.actualBoundingBoxRight;
    if (iw0 <= 0) continue;
    const px = (word.inkW / iw0) * 100;
    // a word implying a size far from its line's is a bad cut, not evidence
    if (Math.abs(Math.log(px / sizeOf.get(line))) > 0.12) continue;
    const pad = 4;
    const x0 = Math.max(0, Math.floor(word.x0 - pad)), x1 = Math.min(strip.w, Math.ceil(word.x1 + pad));
    const W = x1 - x0, H = strip.h;
    if (W < 6) continue;
    if (wordCanvas.width < W || wordCanvas.height < H) { wordCanvas.width = Math.max(W, wordCanvas.width); wordCanvas.height = Math.max(H, wordCanvas.height); }
    const ctx = wordCanvas.getContext('2d', { willReadFrequently: true });
    ctx.font = fontCss(c, px);
    ctx.textBaseline = 'alphabetic';
    ctx.fontKerning = kerning ? 'normal' : 'none';
    const wt = noLigatures(word.text);
    const m = ctx.measureText(wt);
    const ox = word.x0 - x0 + m.actualBoundingBoxLeft;
    finishes.forEach(({ spread: sp, blur }, si) => {
      ctx.clearRect(0, 0, wordCanvas.width, wordCanvas.height);
      ctx.fillStyle = ctx.strokeStyle = '#000';
      ctx.lineJoin = 'round';
      ctx.filter = blur ? `blur(${blur}px)` : 'none';
      ctx.fillText(wt, ox, base);
      if (sp > 0) { ctx.lineWidth = sp; ctx.strokeText(wt, ox, base); }
      ctx.filter = 'none';
      const d = ctx.getImageData(0, 0, W, H).data;
      let bestIoU = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          let mn = 0, mx = 0;
          for (let y = Math.max(0, dy); y < Math.min(H, H + dy); y++) {
            const row = y * strip.w + x0, ry = (y - dy) * W;
            for (let x = Math.max(0, dx); x < Math.min(W, W + dx); x++) {
              const a = d[(ry + x - dx) * 4 + 3] / 255, b = cov[row + x];
              if (a < b) { mn += a; mx += b; } else { mn += b; mx += a; }
            }
          }
          const iou = mx ? mn / mx : 0;
          if (iou > bestIoU) bestIoU = iou;
        }
      }
      perSpread[si].push(bestIoU);
    });
  }
  finishes.forEach((fin, si) => {
    const arr = perSpread[si];
    const v = arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
    if (v > best.shape) best = { shape: v, spread: fin.spread, blur: fin.blur };
  });
  return best;
}

/** Paper and core-ink grey levels of a line. */
function toneOf(line) {
  if (line._tone) return line._tone;
  const { gray, inkFull, ink, w, h } = line.ref.strip;
  const full = inkFull || ink;
  const pv = [], iv = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!full[i]) { pv.push(gray[i]); continue; }
      // core pixels only: antialiased edges would bias the ink tone light
      if (full[i - 1] && full[i + 1] && full[i - w] && full[i + w]) iv.push(gray[i]);
    }
  }
  line._tone = { paper: median(pv), dark: iv.length ? median(iv) : median(pv) - 128 };
  return line._tone;
}

/**
 * Read an OCR strip directly from the working image's integer
 * pixel grid. cropQuad() is ideal for recognition, but its resampling makes
 * edges look softer than the page really is; using that softness to tune the
 * renderer causes edited text to be blurred twice. This measurement remains
 * image- and style-specific—there is no universal sharpening amount.
 */
function nativeFinishSample(line, source) {
  const ref = line?.ref, crop = ref?.crop, strip = ref?.strip;
  if (!source || !crop || !strip) return null;
  const { ux, uy, origin } = crop;
  const cache = ref._nativeFinishSample;
  if (cache && cache.source === source) return cache;
  const { width: sw, height: sh, data } = source;
  const gray = new Float32Array(strip.w * strip.h);
  for (let y = 0; y < strip.h; y++) for (let x = 0; x < strip.w; x++) {
    // Nearest source pixel is intentional: bilinear sampling here is the very
    // blur we are trying not to mistake for softness in the source image.
    const px = Math.max(0, Math.min(sw - 1, Math.round(origin[0] + ux[0] * x + uy[0] * y)));
    const py = Math.max(0, Math.min(sh - 1, Math.round(origin[1] + ux[1] * x + uy[1] * y)));
    const i = (py * sw + px) * 4;
    gray[y * strip.w + x] = .299 * data[i] + .587 * data[i + 1] + .114 * data[i + 2];
  }
  const full = strip.inkFull || strip.ink, paperValues = [], coreValues = [];
  for (let y = 1; y < strip.h - 1; y++) for (let x = 1; x < strip.w - 1; x++) {
    const i = y * strip.w + x;
    if (!full[i]) paperValues.push(gray[i]);
    else if (full[i - 1] && full[i + 1] && full[i - strip.w] && full[i + strip.w]) coreValues.push(gray[i]);
  }
  const paper = median(paperValues);
  const sample = { source, gray, paper, dark: coreValues.length ? median(coreValues) : paper - 128 };
  ref._nativeFinishSample = sample;
  return sample;
}

/**
 * Draw text with a "finish": ink spread (positive thickens with a stroke,
 * negative thins by erasing a band off the outline) and edge blur. Shared by
 * the fitter and by the app's renderer, so what was measured is what is drawn.
 */
/**
 * fillText/strokeText with explicit extra word spacing. Canvas `wordSpacing`
 * is not honoured everywhere (OffscreenCanvas ignores it), so spaces are
 * widened by hand: each run between spaces is drawn at its own x.
 */
function spacedText(ctx, text, x, y, ws, op) {
  text = noLigatures(text);
  if (!ws || text.indexOf(' ') < 0) { ctx[op](text, x, y); return; }
  const parts = text.split(' ');
  const space = ctx.measureText(' ').width + ws;
  let cx = x;
  parts.forEach((p, i) => {
    if (p) ctx[op](p, cx, y);
    cx += ctx.measureText(p).width + (i < parts.length - 1 ? space : 0);
  });
}

export function drawFinished(ctx, text, x, y, opts = {}) {
  const ws = opts.wordSpacing || 0;
  return drawFinishedWith(ctx, (c, op) => spacedText(c, text, x, y, ws, op), opts);
}

/**
 * Apply a finish to anything `paint(ctx, op)` draws, where op is 'fillText'
 * or 'strokeText'. Erosion and blur are applied once to the whole painted run.
 */
export function drawFinishedWith(ctx, paint, { spread = 0, blur = 0, kerning = true } = {}) {
  ctx.save();
  ctx.filter = 'none';
  ctx.fontKerning = kerning ? 'normal' : 'none';
  const layerFrom = () => {
    const layer = new OffscreenCanvas(ctx.canvas.width, ctx.canvas.height);
    const lc = layer.getContext('2d');
    lc.setTransform(ctx.getTransform());
    lc.font = ctx.font; lc.textBaseline = ctx.textBaseline; lc.fontKerning = ctx.fontKerning;
    lc.fillStyle = lc.strokeStyle = ctx.fillStyle;
    return [layer, lc];
  };
  if (blur) {
    const [layer, lc] = layerFrom();
    drawFinishedWith(lc, paint, { spread, blur: 0, kerning });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.filter = `blur(${blur}px)`;
    ctx.drawImage(layer, 0, 0);
    ctx.restore();
    return;
  }
  if (spread < 0) {
    const [layer, lc] = layerFrom();
    paint(lc, 'fillText');
    lc.globalCompositeOperation = 'destination-out';
    lc.lineJoin = 'round';
    lc.lineWidth = -spread;
    lc.strokeStyle = '#000';
    paint(lc, 'strokeText');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer, 0, 0);
  } else {
    paint(ctx, 'fillText');
    if (spread > 0) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = spread;
      ctx.strokeStyle = ctx.fillStyle;
      paint(ctx, 'strokeText');
    }
  }
  ctx.restore();
}

/** Registration-free statistics of a darkness map (0 = paper, 1 = full ink). */
function inkStats(get, W, H) {
  let area = 0, perim = 0, mid = 0, any = 0;
  const core = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = get(x, y);
      if (v > 0.15) { any++; if (v < 0.85) mid++; }
      if (v > 0.5) {
        area++;
        core.push(v);
        if (x === 0 || y === 0 || x === W - 1 || y === H - 1 ||
            get(x - 1, y) <= 0.5 || get(x + 1, y) <= 0.5 || get(x, y - 1) <= 0.5 || get(x, y + 1) <= 0.5) perim++;
      }
    }
  }
  return { area, perim, mid, any, core };
}

/**
 * Once the font is known, find the "finish" that makes a clean render look
 * like this scan or photo: stroke thickness, edge softness and ink tone.
 *
 * Each is matched with a statistic that does not care about exact glyph
 * registration — a least-squares pixel fit would reward blur simply because
 * blur hides small misalignments, and make crisp text come out soft:
 *   stroke width  = 2 * area / perimeter of the >50% ink
 *   edge softness = share of ink-ish pixels that are mid-tone
 *   ink tone      = median darkness of the core
 */
export function tuneFinish(result, group, source = null) {
  const c = result.cand;
  const sizeOf = new Map(result.perLine.map(p => [p.line, p.size]));
  const ctx0 = mctx();
  const spreads = [-1.0, -0.7, -0.45, -0.2, 0, 0.3, 0.6, 0.9];
  const blurs = [0, 0.25, 0.5, 0.75, 1.0, 1.4];
  // Alpha level-set slopes: below 1 softens, above 1 sharpens. The winning
  // value is measured per style from this image; none is a global default.
  const edgeGains = [0.75, 1, 1.25, 1.6, 2.0, 2.5];
  const scan = { area: 0, perim: 0, mid: 0, any: 0, core: [] };
  const rend = new Map();
  const add = (acc, st) => { acc.area += st.area; acc.perim += st.perim; acc.mid += st.mid; acc.any += st.any; for (const v of st.core) acc.core.push(v); };
  const key = (sp, bl, gain = 1) => sp + '|' + bl + '|' + gain;
  const edgeLevel = (alpha, gain) => Math.max(0, Math.min(1, (alpha - .5) * gain + .5));
  const samples = group.wordSamples.slice(0, 16);
  let used = 0;
  for (const { line, word } of samples) {
    const strip = line.ref.strip;
    const native = nativeFinishSample(line, source);
    const { paper, dark } = native || toneOf(line);
    const sourceGray = native?.gray || strip.gray;
    const span = paper - dark || 1;
    const base = line.ref.metrics?.baseline ?? strip.h;
    if (!sizeOf.get(line)) continue;
    ctx0.font = fontCss(c, 100);
    const m0 = ctx0.measureText(noLigatures(word.text));
    const iw0 = m0.actualBoundingBoxLeft + m0.actualBoundingBoxRight;
    if (iw0 <= 0) continue;
    const px = (word.inkW / iw0) * 100;
    if (Math.abs(Math.log(px / sizeOf.get(line))) > 0.12) continue;
    const pad = 4;
    const x0 = Math.max(0, Math.floor(word.x0 - pad)), x1 = Math.min(strip.w, Math.ceil(word.x1 + pad));
    const W = x1 - x0, H = strip.h;
    if (W < 6) continue;
    used++;
    add(scan, inkStats((x, y) => (paper - sourceGray[y * strip.w + x0 + x]) / span, W, H));
    const cv = new OffscreenCanvas(W, H);
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.font = fontCss(c, px);
    ctx.textBaseline = 'alphabetic';
    const m = ctx.measureText(noLigatures(word.text));
    const ox = word.x0 - x0 + m.actualBoundingBoxLeft;
    for (const sp of spreads) {
      for (const bl of blurs) {
        ctx.clearRect(0, 0, W, H);
        ctx.fillStyle = '#000';
        drawFinished(ctx, word.text, ox, base, { spread: sp, blur: bl });
        const d = ctx.getImageData(0, 0, W, H).data;
        for (const gain of edgeGains) {
          const k = key(sp, bl, gain);
          if (!rend.has(k)) rend.set(k, { area: 0, perim: 0, mid: 0, any: 0, core: [] });
          add(rend.get(k), inkStats((x, y) => edgeLevel(d[(y * W + x) * 4 + 3] / 255, gain), W, H));
        }
      }
    }
  }
  if (!used || !scan.perim) return { spread: 0, blur: 0, hScale: 1, strength: 1 };
  const strokeOf = (a) => (2 * a.area) / Math.max(1, a.perim);
  const softOf = (a) => a.mid / Math.max(1, a.any);
  const coreOf = (a) => median(a.core);
  const sStroke = strokeOf(scan), sSoft = softOf(scan), sCore = coreOf(scan);
  // 1. thickness, judged crisp
  let bestSp = 0, e1 = Infinity;
  for (const sp of spreads) {
    const e = Math.abs(strokeOf(rend.get(key(sp, 0, 1))) - sStroke);
    if (e < e1) { e1 = e; bestSp = sp; }
  }
  // 2. Match the final edge response at that thickness. Blur and level-set
  // contrast are searched together because a soft scan and a crisp screenshot
  // have different image-formation curves even when their fonts are identical.
  let bestBl = 0, bestGain = 1, e2 = Infinity;
  for (const bl of blurs) for (const gain of edgeGains) {
    const e = Math.abs(softOf(rend.get(key(bestSp, bl, gain))) - sSoft);
    // Tiny tie-breaks prefer less processing when two responses are equivalent.
    const score = e + bl * .002 + Math.abs(Math.log(gain)) * .001;
    if (score < e2) { e2 = score; bestBl = bl; bestGain = gain; }
  }
  // blur is only ever a fraction of a stroke; never let it exceed that
  const blurLimit = Math.max(0, sStroke * 0.3);
  if (bestBl > blurLimit) {
    bestBl = blurs.filter(bl => bl <= blurLimit).at(-1) ?? 0;
    let gainError = Infinity;
    for (const gain of edgeGains) {
      const e = Math.abs(softOf(rend.get(key(bestSp, bestBl, gain))) - sSoft);
      if (e < gainError) { gainError = e; bestGain = gain; }
    }
  }
  // 3. tone
  const selected = rend.get(key(bestSp, bestBl, bestGain)) || rend.get(key(bestSp, bestBl, 1));
  const rCore = coreOf(selected) || 1;
  const strength = Math.max(0.35, Math.min(1.15, sCore / rCore));
  // Kerning: Word leaves it off by default, typeset text has it on. Ask the image.
  const kOn = scoreShape(c, group, result.perLine, [{ spread: bestSp, blur: bestBl }], true).shape;
  const kOff = scoreShape(c, group, result.perLine, [{ spread: bestSp, blur: bestBl }], false).shape;
  return {
    spread: bestSp, blur: bestBl, edgeGain: bestGain, hScale: 1, strength, kerning: kOn >= kOff,
    kernOn: +kOn.toFixed(3), kernOff: +kOff.toFixed(3),
    scanStroke: +sStroke.toFixed(2), renderStroke: +strokeOf(rend.get(key(bestSp, bestBl))).toFixed(2),
    scanSoft: +sSoft.toFixed(3), renderSoft: +softOf(selected).toFixed(3),
  };
}

/**
 * Rank candidates for one style group. Returns [{cand, score, shape, widthErr, perLine}] best first.
 * `prior` maps a family name to a bonus: documents rarely mix families, so a
 * family that already fits the body is the likely answer for the headings too.
 */
export async function matchGroup(group, candidates, { onProgress = () => {}, shortlist = 8, prior = null } = {}) {
  // the longest cleanly-cut words carry the most evidence
  const ws = [];
  for (const line of group.lines) for (const word of line.words) if (word.text.length >= 3) ws.push({ line, word });
  ws.sort((a, b) => b.word.text.length - a.word.text.length);
  // spread the sample across lines so one long line cannot dominate
  const perLineCap = Math.max(4, Math.ceil(48 / Math.max(1, group.lines.length)));
  const taken = new Map();
  group.wordSamples = ws.filter(({ line }) => {
    const k = taken.get(line) || 0;
    if (k >= perLineCap) return false;
    taken.set(line, k + 1);
    return true;
  }).slice(0, 48);

  const ranked = [];
  let done = 0;
  const batch = 12;
  for (let i = 0; i < candidates.length; i += batch) {
    const part = candidates.slice(i, i + batch);
    const ok = await Promise.all(part.map(c => c.load()));
    part.forEach((c, k) => {
      if (!ok[k]) return;
      const s = scoreCheap(c, group);
      if (s) ranked.push({ cand: c, ...s, cheap: s.widthErr * 6 + s.heightErr * 2 + s.propErr * 2 - (prior?.get(c.family) || 0) * 0.05 });
    });
    done += part.length;
    onProgress(done / candidates.length);
  }
  ranked.sort((a, b) => a.cheap - b.cheap);
  // The cheap cut saves time on the blind candidate list; candidates the font
  // classifier suggested already carry image evidence, so they always get the
  // full shape score (at most a handful).
  const top = ranked.slice(0, shortlist);
  for (const r of ranked.slice(shortlist)) if (r.cand.classifierProb != null) top.push(r);
  for (const r of top) {
    const sh = scoreShape(r.cand, group, r.perLine);
    r.shape = sh.shape;
    r.spread = sh.spread;
    // Base rate: most documents are set in Office's core fonts, whose metric
    // clones carry `like`. A small nudge, only enough to break near-ties.
    const baseRate = r.cand.like ? 0.008 : 0;
    // Classifier evidence on the SAME scale as the document prior (0.04):
    // breaks near-ties between look-alikes, can't override a clear pixel win.
    r.score = r.shape - r.widthErr * 3 - r.heightErr * 1.5 - r.propErr * 0.5 + baseRate + (prior?.get(r.cand.family) || 0) * 0.04
      + (r.cand.classifierProb || 0) * 0.04;
  }
  top.sort((a, b) => b.score - a.score);
  return top;
}

/** Font-space measurements used to place a line exactly over the original. */
export function layoutFor(c, text, px) {
  const b = inkBox(c, text, px);
  const spaces = (text.match(/ /g) || []).length;
  return { inkLeft: b.left, inkRight: b.right, advance: b.width, spaces, ascent: b.ascent, descent: b.descent };
}
