// ocr-te.js — KeyPDF adapter for the GlyphForge (text-edit/) scan-editing engine.
//
// The modules next to this file (fontmatch, segment, imaging, inpaint,
// patchmatch) are copied verbatim from text-edit/src. This adapter only
// translates KeyPDF's OCR line shape (ocr-engine-paddle.js:
//   { text, x0,y0,x1,y1, baselineY, fontHeight, chars:[{text,x0,y0,x1,y1,wordStart,__inkX0,__inkX1}] })
// into text-edit's line shape ({ text, strip, crop, glyphs, metrics }) and
// exposes two services to the classic-script editor:
//
//   window.__kpTE.identifyFonts(img, W, H, lines, traceFn)
//       text-edit's matchStyles(): analyze → group styles → identify each
//       style's real font (trace only when no candidate explains the pixels)
//       → split mixed families. Returns the ocr-font-builder result shape.
//
//   window.__kpTE.erasePatch(img, W, H, lineRect, allRects, { method })
//       text-edit's per-line erase: hysteresis ink mask grown by residual,
//       filled from true background only ('auto' = pull-push vs PatchMatch,
//       tested per line). Returns { x0, y0, w, h, fill, data } in image px.

import { analyzeLine } from './segment.js';
import { toGray, otsu } from './imaging.js';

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

import { stripToInk, cutLine } from './segment.js';
import { matchGroup, tuneFinish } from './fontmatch.js';
import { erasePatch as teErasePatch, allTextMask } from './inpaint.js';
import { OcrEngine, cropQuad } from './ocr.js';
import { classifyLines } from './fontclassify.js';

/* ---------------- candidate fonts (embeddable files only) ---------------- */

// text-edit's WEB_FONTS list, served from files KeyPDF can EMBED on save
// (basettffonts/ or the fonts-main catalog) instead of the @fontsource CDN.
// OS/system fonts are left out: they render in the browser but cannot be
// written into the saved PDF, so a match on one would not survive export.
const FAMILIES = [
  { family: 'Carlito', like: 'Calibri' },
  { family: 'Caladea', like: 'Cambria' },
  { family: 'Arimo', like: 'Arial / Helvetica', base: 'sans/Arimo' },
  { family: 'Tinos', like: 'Times New Roman', base: 'serif/Tinos' },
  { family: 'Cousine', like: 'Courier New' },
  { family: 'Gelasio', like: 'Georgia' },
  { family: 'Open Sans' }, { family: 'Roboto' }, { family: 'Lato' },
  { family: 'Source Sans 3' }, { family: 'Noto Sans' }, { family: 'Noto Serif' },
  { family: 'PT Sans' }, { family: 'PT Serif' }, { family: 'Merriweather' },
  { family: 'Montserrat' }, { family: 'Poppins' }, { family: 'Inter' },
  { family: 'Raleway' }, { family: 'Ubuntu' }, { family: 'Libre Baskerville' },
  { family: 'EB Garamond' }, { family: 'Playfair Display' }, { family: 'Nunito' },
  { family: 'Work Sans' }, { family: 'Fira Sans' },
];

let catalogPromise = null;
function catalog() {
  if (!catalogPromise) {
    catalogPromise = fetch('./fonts-catalog.json').then(r => r.json()).then(list => {
      const m = new Map();
      for (const e of list) m.set(e.family, e);
      return m;
    }).catch(() => new Map());
  }
  return catalogPromise;
}

const BASE_SUFFIX = { '400n': 'Regular', '700n': 'Bold', '400i': 'Italic', '700i': 'BoldItalic' };
let aliasSeq = 0;
const loaded = new Map();

function makeCandidate(f, weight, italic, url) {
  const style = italic ? 'italic' : 'normal';
  const alias = `KPTE ${f.family} ${weight}${italic ? 'i' : ''}`;
  return {
    key: `kp:${f.family}:${weight}:${style}`,
    label: `${f.family} ${weight === 700 ? 'Bold' : 'Regular'}${italic ? ' Italic' : ''}`,
    family: f.family, like: f.like || null, weight, italic, source: 'web',
    cssFamily: `"${alias}"`,
    url,
    bytes: null,
    async load() {
      if (loaded.has(this.key)) return loaded.get(this.key);
      const p = (async () => {
        const res = await fetch(this.url);
        if (!res.ok) return false;
        const buf = await res.arrayBuffer();
        this.bytes = new Uint8Array(buf.slice(0));
        const face = new FontFace(alias, buf, { weight: String(weight), style });
        await face.load();
        document.fonts.add(face);
        return true;
      })().catch(() => false);
      loaded.set(this.key, p);
      return p;
    },
  };
}

// Google Fonts file stem ("AbhayaLibre-Bold") -> catalog file record, for the
// font classifier's predictions (its classes ARE these file stems).
let stemMapPromise = null;
function stemMap() {
  if (!stemMapPromise) {
    stemMapPromise = fetch('./fonts-catalog.json').then(r => r.json()).then(list => {
      const m = new Map();
      for (const e of list) for (const f of e.fonts || []) {
        m.set(String(f.file).replace(/\.ttf$/i, ''), { family: e.family, dir: e.dir, weight: f.weight, style: f.style, file: f.file, entry: e });
      }
      return m;
    }).catch(() => new Map());
  }
  return stemMapPromise;
}

// Candidates suggested by the font classifier for one style group: its top
// guesses out of ~3,500 Google Fonts, served by our font server (fonts-main →
// font API). Only widens the search — fontmatch still scores every candidate.
async function classifierCandidates(img, W, H, g, italic) {
  if (window.__KP_FONT_CLASSIFY === false) return [];
  const srcLines = g.lines.map(l => l.src).filter(l => l && Number.isFinite(l.x0) && Number.isFinite(l.y1));
  if (!srcLines.length) return [];
  let preds = [];
  try { preds = await classifyLines(img, W, H, srcLines, { k: 6, maxLines: 3 }); }
  catch (e) { console.warn('[KPTE] font classifier unavailable:', e && e.message); return []; }
  const stems = await stemMap();
  const out = [], seen = new Set();
  for (const p of preds) {
    let rec = stems.get(p.name);
    if (!rec) continue;
    const wantStyle = italic ? 'italic' : 'normal';
    if (rec.style !== wantStyle) {
      // same family/weight in the group's slant, else that slant at any weight
      const fonts = rec.entry.fonts || [];
      const alt = fonts.find(f => f.style === wantStyle && f.weight === rec.weight) || fonts.find(f => f.style === wantStyle);
      if (!alt) continue;
      rec = { family: rec.family, dir: rec.dir, weight: alt.weight, style: alt.style, file: alt.file, entry: rec.entry };
    }
    // a variable file's default instance is what both canvas and save show
    const weight = /\[/.test(rec.file) ? 400 : rec.weight;
    const key = rec.family + ':' + weight + ':' + italic;
    if (seen.has(key)) continue;
    seen.add(key);
    const c = makeCandidate({ family: rec.family }, weight, italic, `./fonts-main/${rec.dir}/${rec.file}`);
    c.classifierProb = p.prob;
    out.push(c);
  }
  return out;
}

const candCache = new Map();
async function buildCandidates(italic) {
  if (candCache.has(italic)) return candCache.get(italic);
  const cat = await catalog();
  const out = [];
  for (const f of FAMILIES) {
    for (const weight of [400, 700]) {
      let url = null;
      if (f.base) {
        url = `./basettffonts/${f.base}-${BASE_SUFFIX[weight + (italic ? 'i' : 'n')]}.ttf`;
      } else {
        const e = cat.get(f.family);
        const pick = e && e.fonts.find(x => x.weight === weight && x.style === (italic ? 'italic' : 'normal'));
        // Variable-only families list one file under weight 400; its default
        // instance is what both the canvas and the saved PDF will show, so it
        // is only offered as the regular weight.
        if (pick && !(weight === 700 && /\[/.test(pick.file))) url = `./fonts-main/${e.dir}/${pick.file}`;
      }
      if (url) out.push(makeCandidate(f, weight, italic, url));
    }
  }
  candCache.set(italic, out);
  return out;
}

/* ---------------- KeyPDF line -> text-edit line ---------------- */

function toTeLine(img, W, H, ln) {
  if (ln && ln.__te) {
    const t = ln.__te;
    const line = { src: ln, text: t.text, strip: t.strip, crop: t.crop, glyphs: t.glyphs, metrics: t.metrics, chars: t.chars };
    line.a = analyzeLine(line);
    return line;
  }
  const chars = (ln.chars || []).filter(c => c && c.text && String(c.text).trim());
  if (!chars.length) return null;
  // The line box comes from CTC frame slices, which can sit inside the real
  // ink; take the union with the measured ink extents before padding.
  let lx0 = ln.x0, lx1 = ln.x1;
  for (const c of chars) {
    if (Number.isFinite(c.__inkX0)) lx0 = Math.min(lx0, c.__inkX0);
    if (Number.isFinite(c.__inkX1)) lx1 = Math.max(lx1, c.__inkX1);
  }
  const pad = Math.max(2, Math.round((ln.y1 - ln.y0) * 0.5));
  const x0 = Math.max(0, Math.floor(lx0 - pad));
  const y0 = Math.max(0, Math.floor(ln.y0 - pad * 0.3));
  const x1 = Math.min(W, Math.ceil(lx1 + pad));
  const y1 = Math.min(H, Math.ceil(ln.y1 + pad * 0.3));
  const w = x1 - x0, h = y1 - y0;
  if (w < 4 || h < 4) return null;
  const cv = new OffscreenCanvas(w, h);
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const id = cx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const s = ((y0 + y) * W + x0) * 4;
    id.data.set(img.data.subarray(s, s + w * 4), y * w * 4);
  }
  cx.putImageData(id, 0, 0);
  const strip = stripToInk(cv, { invert: inkInvertFor(cv) });
  // glyphs: text-edit's own cutter — each boundary snapped to the emptiest
  // ink column near the OCR's character position (KeyPDF's measured ink cell
  // when the engine supplied one, else its CTC frame slice).
  const cutChars = [];
  chars.forEach((c, i) => {
    if (i && c.wordStart) cutChars.push({ ch: ' ' });
    const gx0 = Number.isFinite(c.__inkX0) ? c.__inkX0 : c.x0;
    const gx1 = Number.isFinite(c.__inkX1) ? c.__inkX1 : c.x1;
    cutChars.push({ ch: String(c.text), x0: gx0 - x0, x1: gx1 - x0, xc: (gx0 + gx1) / 2 - x0, prob: 1 });
  });
  const cut = cutLine(strip, cutChars, { snapRatio: 0.35 });
  const glyphs = cut.glyphs;
  if (!glyphs.length) return null;
  const text = cutChars.map(c => c.ch).join('');
  const line = {
    src: ln, text, strip, glyphs,
    crop: { origin: [x0, y0], ux: [1, 0], uy: [0, 1] },
    metrics: cut.metrics,
    chars: chars.map(() => ({ prob: 1 })),
  };
  line.a = analyzeLine(line);
  // Word extents from the INK, not from the per-char cells: CTC cells carry a
  // per-line shift, so a word measured from them came out ~25% short and every
  // candidate font was sized wrong. The OCR knows how many words the line has;
  // the N-1 widest blank column runs inside the ink are the word gaps.
  const texts = text.split(' ').filter(Boolean);
  // cleanly-cut words (text-edit's rule) first; ink gaps when too few survive
  const inkWords = line.a.words.length * 2 >= texts.length ? null : wordsFromInk(strip, texts);
  if (inkWords) {
    line.a.words = inkWords;
    // erase span = the line's true ink, first to last word
    glyphs[0].cutX0 = Math.min(glyphs[0].cutX0, inkWords[0].x0);
    glyphs[glyphs.length - 1].cutX1 = Math.max(glyphs[glyphs.length - 1].cutX1, inkWords[inkWords.length - 1].x1);
  }
  return line;
}

function wordsFromInk(strip, texts) {
  const { ink, w, h } = strip;
  const n = texts.length;
  if (!n) return null;
  const col = new Uint32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[y * w + x]) col[x]++;
  let first = -1, last = -1;
  for (let x = 0; x < w; x++) if (col[x]) { if (first < 0) first = x; last = x; }
  if (first < 0) return null;
  const runs = [];
  for (let x = first; x <= last; x++) {
    if (col[x]) continue;
    let e = x;
    while (e + 1 <= last && !col[e + 1]) e++;
    runs.push({ a: x, b: e, len: e - x + 1 });
    x = e;
  }
  if (runs.length < n - 1) return null;
  const gaps = runs.slice().sort((p, q) => q.len - p.len || p.a - q.a).slice(0, n - 1).sort((p, q) => p.a - q.a);
  // the chosen gaps must actually separate words from letter gaps
  if (n > 1 && runs.length > n - 1) {
    const kept = gaps[gaps.length - 1 - 0] && Math.min(...gaps.map(g => g.len));
    const nextBest = runs.slice().sort((p, q) => q.len - p.len)[n - 1].len;
    if (!(kept > nextBest)) return null; // ambiguous: word count and ink disagree
  }
  const out = [];
  let start = first;
  for (let i = 0; i < n; i++) {
    const end = i < n - 1 ? gaps[i].a - 1 : last;
    out.push({ text: texts[i], x0: start, x1: end + 1, inkW: end + 1 - start });
    if (i < n - 1) start = gaps[i].b + 1;
  }
  return out;
}

/* ---------------- text-edit's analyzeAll + groupStyles ---------------- */

function analyzeAll(lines) {
  const ratios = lines.map(l => l.a.capPx / l.a.xPx).filter(r => r > 1.1 && r < 1.9).sort((a, b) => a - b);
  const capOverX = ratios.length ? ratios[ratios.length >> 1] : 1.4;
  for (const l of lines) {
    const a = l.a;
    a.cap = Number.isFinite(a.capPx) ? a.capPx : (Number.isFinite(a.xPx) ? a.xPx * capOverX : NaN);
    a.weightRel = a.stem / a.cap;
    a.italic = a.slant >= 5;
    // text-edit: real text reads at >0.9 confidence; watermarks, bleed-through,
    // logos and seals come back low-contrast or low-confidence.
    l.decor = !(a.n >= 1) || !Number.isFinite(a.cap) || a.contrast < 60 || (l.src && l.src.__te ? a.conf < 0.8 : false);
  }
}

function groupStyles(all) {
  const lines = all.filter(l => !l.decor).sort((a, b) => b.a.n - a.a.n);
  const groups = [];
  for (const l of lines) {
    let best = null, bestD = Infinity;
    for (const g of groups) {
      const dSize = Math.abs(Math.log(l.a.cap / g.cap));
      const dWeight = Number.isFinite(l.a.weightRel) && Number.isFinite(g.weightRel) ? Math.abs(Math.log(l.a.weightRel / g.weightRel)) : 0;
      if (dSize < 0.14 && dWeight < 0.28 && l.a.italic === g.italic) {
        const d = dSize + dWeight;
        if (d < bestD) { bestD = d; best = g; }
      }
    }
    if (!best) {
      best = { id: groups.length, lines: [], cap: l.a.cap, weightRel: l.a.weightRel, italic: l.a.italic };
      groups.push(best);
    }
    best.lines.push(l);
    l.group = best;
    const caps = best.lines.map(x => x.a.cap).sort((a, b) => a - b);
    best.cap = caps[caps.length >> 1];
    const ws = best.lines.map(x => x.a.weightRel).filter(Number.isFinite).sort((a, b) => a - b);
    if (ws.length) best.weightRel = ws[ws.length >> 1];
  }
  const mass = (g) => g.lines.reduce((s, l) => s + l.a.n, 0);
  groups.sort((a, b) => mass(b) - mass(a));
  return groups;
}

function matchInput(g) {
  const lines = g.lines.map(l => ({ ref: l, capPx: l.a.cap, words: l.a.words }));
  const xo = g.lines.map(l => l.a.xPx / l.a.capPx).filter(r => r > 0.4 && r < 0.95).sort((a, b) => a - b);
  return { lines, samples: [], xOverCap: xo.length ? xo[xo.length >> 1] : null };
}

// text-edit's splitMixedFamilies: re-score each line alone against the
// style's shortlist and move lines that clearly prefer another family out.
async function splitMixedFamilies(g, group, ranked, groups) {
  // top 4 of the group's shortlist: a line must beat the chosen family by
  // 0.08 to move, which the group's 5th-8th choices practically never do —
  // halves the cost of this pass (it was 6s of the 14s edit-mode entry).
  const short = ranked.slice(0, 4).map(r => r.cand);
  const byKey = new Map();
  for (const ln of group.lines) {
    // text-edit's evidence rule, applied BEFORE the (expensive) re-score: a
    // line with fewer than 4 real words can never move, so don't score it.
    if (ln.words.filter(w => w.text.length >= 3).length < 4) continue;
    const r = await matchGroup({ lines: [ln], samples: [], xOverCap: group.xOverCap }, short, { shortlist: short.length });
    const best = r[0];
    const mine = r.find(x => x.cand.key === g.choice.cand.key);
    if (!best || !mine || best.cand.family === g.choice.cand.family) continue;
    const evidence = ln.words.filter(w => w.text.length >= 3).length;
    if (evidence < 4 || best.score - mine.score < 0.08) continue;
    if (!byKey.has(best.cand.key)) byKey.set(best.cand.key, { choice: best, lines: [] });
    byKey.get(best.cand.key).lines.push(ln.ref);
  }
  for (const { choice, lines } of byKey.values()) {
    if (lines.length === g.lines.length) continue;
    g.lines = g.lines.filter(l => !lines.includes(l));
    groups.push({ id: groups.length, lines, cap: g.cap, weightRel: g.weightRel, italic: g.italic, choice });
  }
}

/* ---------------- identifyFonts (text-edit matchStyles) ---------------- */

let famSeq = 0;
async function identifyFonts(img, W, H, srcLines, traceFn) {
  if (window.__KP_TE_DEBUG) window.__kpTE._last = { img, W, H, lines: srcLines };
  const teLines = [];
  let tA = performance.now();
  for (const ln of srcLines) {
    let l = null;
    try { l = toTeLine(img, W, H, ln); } catch (_) { l = null; }
    if (l) teLines.push(l);
  }
  if (!teLines.length) return null;
  T('fonts.analyzeLines', tA);
  analyzeAll(teLines);
  const groups = groupStyles(teLines);
  const prior = new Map();
  const matchedGroups = [];
  const log = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    if (g.choice) { matchedGroups.push(g); continue; } // split off below, already chosen
    const group = matchInput(g);
    const baseCands = await buildCandidates(!!g.italic);
    let tc = performance.now();
    const suggested = await classifierCandidates(img, W, H, g, !!g.italic);
    T('fonts.classify', tc);
    const cands = baseCands.concat(suggested.filter(c => !baseCands.some(b => b.key === c.key)));
    let tl = performance.now();
    await Promise.all(cands.map(c => c.load()));
    T('fonts.download', tl); tl = performance.now();
    let ranked = [];
    try { ranked = await matchGroup(group, cands, { prior }); T('fonts.score', tl); } catch (e) { console.warn('[KPTE] match failed:', e && e.message); }
    const best = ranked[0];
    // text-edit's acceptance: a real font only when it genuinely explains the pixels.
    // Also accept when two INDEPENDENT methods agree — the classifier's top
    // guess is the pixel matcher's winner — with a good width fit: on a
    // blurred/noisy scan the true font can rank first yet score below the
    // shape bar (measured: Josefin Sans 0.47, next-best 0.098 score).
    const agreed = !!(best && suggested.length && best.cand.key === suggested[0].key && best.widthErr < 0.08);
    if (best && ((best.shape > 0.55 && best.widthErr < 0.08) || agreed)) {
      g.choice = best;
      g.group = group;
      // tuneFinish (stroke/blur/tone fit) is computed only when a renderer
      // uses it; KeyPDF's DOM renderer does not yet, so it would be 3s wasted.
      g.finish = null;
      const weight = g.lines.reduce((a, l) => a + l.a.n, 0);
      prior.set(best.cand.family, Math.min(1, (prior.get(best.cand.family) || 0) + weight / 150));
      let ts = performance.now();
      if (g.lines.length > 1) { try { await splitMixedFamilies(g, group, ranked, groups); } catch (_) {} }
      T('fonts.splitMixed', ts);
      matchedGroups.push(g);
    }
    log.push({ lines: g.lines.length, cap: Math.round(g.cap), italic: g.italic, accepted: !!g.choice,
      classifier: suggested.map(c => c.label + ' ' + (c.classifierProb * 100).toFixed(0) + '%'),
      chosenFromClassifier: !!(g.choice && suggested.some(c => c.key === g.choice.cand.key)),
      ranked: ranked.slice(0, window.__KP_TE_LOG_ALL ? 999 : 6).map(r => ({ font: r.cand.label, score: +(r.score || 0).toFixed(3),
        shape: +(r.shape || 0).toFixed(3), widthErr: +r.widthErr.toFixed(3), heightErr: +r.heightErr.toFixed(3), propErr: +r.propErr.toFixed(3) })) });
  }
  window.__kpTELog = log;
  console.info('[KPTE] font identification:', log);

  const fonts = [];
  const lineFamilyByLine = new Map();
  const linePxByLine = new Map();
  // matched styles: the real font's bytes + each line's fitted pixel size
  for (const g of matchedGroups) {
    const c = g.choice.cand;
    if (!c.bytes) continue;
    // per-line size from the width fit (text-edit refit uses the same source)
    const sizes = new Map((g.choice.perLine || []).map(p => [p.line.ref, p.size]));
    const family = 'OCRMatch' + c.family.replace(/[^A-Za-z0-9]+/g, '') + (c.weight === 700 ? 'Bold' : '') + (c.italic ? 'Italic' : '') + (++famSeq);
    const ratios = [];
    for (const l of g.lines) {
      lineFamilyByLine.set(l.src, family);
      const px = sizes.get(l);
      if (Number.isFinite(px) && px > 0) {
        linePxByLine.set(l.src, px);
        const fh = Number(l.src.fontHeight) || (l.src.y1 - l.src.y0);
        if (fh > 0) ratios.push(px / fh);
      }
    }
    ratios.sort((a, b) => a - b);
    fonts.push({
      family, bytes: c.bytes, glyphCount: 0, __catalog: true, styleName: c.label,
      sizeScale: ratios.length ? ratios[ratios.length >> 1] : 1,
      blurEm: 0, finish: g.finish || null,
      __teMass: g.lines.reduce((s, l) => s + l.a.n, 0),
    });
  }
  // everything else: traced from the scan (text-edit's fallback)
  const tracedSrc = srcLines.filter(ln => !lineFamilyByLine.has(ln));
  if (tracedSrc.length && typeof traceFn === 'function') {
    let tt = performance.now();
    const traced = traceFn(tracedSrc);
    T('fonts.traceFallback', tt);
    if (traced && Array.isArray(traced.fonts)) {
      for (const f of traced.fonts) fonts.push(f);
      if (traced.lineFamilyByLine) traced.lineFamilyByLine.forEach((fam, ln) => lineFamilyByLine.set(ln, fam));
    }
  }
  if (!fonts.length) return null;
  // primary = the style carrying the most letters
  fonts.sort((a, b) => (b.__teMass || b.glyphCount || 0) - (a.__teMass || a.glyphCount || 0));
  return Object.assign({}, fonts[0], { fonts, lineFamilyByLine, linePxByLine });
}

/* ---------------- erase (text-edit erasePatch) ---------------- */

// rect/others: { x0, y0, x1, y1, text?, chars? } in image px (a KeyPDF OCR
// line, or the union of the words being revealed). Built into text-edit lines
// so the ink mask / exclusion / fill come from the unmodified inpaint.js.
function rectLine(img, W, H, r) {
  const ln = r.chars && r.chars.length ? r : {
    text: r.text || 'x', x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1, baselineY: r.y1,
    chars: [{ text: 'x', x0: r.x0, x1: r.x1, y0: r.y0, y1: r.y1 }],
  };
  return toTeLine(img, W, H, ln);
}

const excludeCache = new WeakMap();
async function erasePatch(img, W, H, target, others, { method = 'auto' } = {}) {
  const line = rectLine(img, W, H, target);
  if (!line) return null;
  let ex = excludeCache.get(others);
  if (!ex) {
    const all = (others || []).map(o => rectLine(img, W, H, o)).filter(Boolean);
    ex = allTextMask(W, H, all, img);
    if (others) excludeCache.set(others, ex);
  }
  const imageData = img instanceof ImageData ? img : new ImageData(new Uint8ClampedArray(img.data), W, H);
  return teErasePatch(imageData, line, ex, { dilate: 2, method, relax: 24, grain: true });
}


/* ---------------- OCR (text-edit's reader: PP-OCRv5, raw CTC) ---------------- */

// text-edit defaults: first detector + first language in its model lists.
let enginePromise = null;
function engine() {
  if (!enginePromise) {
    const e = new OcrEngine();
    enginePromise = e.load({ detKey: 'mobile', recKey: 'english' }).then(() => e);
    enginePromise.catch(() => { enginePromise = null; });
  }
  return enginePromise;
}

// KeyPDF line shape (what ocr-engine-paddle.js produced):
//   { text, x0,y0,x1,y1, baselineY, fontHeight,
//     chars:[{text,x0,y0,x1,y1,wordStart,__inkX0,__inkX1,__inkY0,__inkY1}] }
// built from text-edit's readQuad(): cropQuad → recognize → stripToInk →
// cutLine (CTC positions snapped to ink gaps), mapped back to image px.
const T = (k, t0) => { (window.__kpTiming ||= {})[k] = ((window.__kpTiming[k] || 0) + (performance.now() - t0)); };
async function recognizeCanvas(canvas) {
  let t0 = performance.now();
  const eng = await engine();
  T('ocr.loadModels', t0); t0 = performance.now();
  const W = canvas.width, H = canvas.height;
  const imageData = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
  const quads = await eng.detect(imageData);
  window.__kpTEEngine = { backend: eng.detBackend === eng.recBackend ? eng.detBackend : `det:${eng.detBackend} rec:${eng.recBackend}` };
  T('ocr.detect', t0); t0 = performance.now();
  (window.__kpTiming ||= {}).ocrBackend = eng.backend + ' isolated=' + (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated);
  const out = [];
  for (const q of quads) {
    const crop = cropQuad(imageData, q.poly, 3);
    if (crop.canvas.width < 6 || crop.canvas.height < 6) continue;
    let res;
    try { res = await eng.recognize(crop.canvas); } catch (_) { continue; }
    if (!res || !res.chars || !res.chars.length || !res.text.trim()) continue;
    const strip = stripToInk(crop.canvas, { invert: inkInvertFor(crop.canvas) });
    const cut = cutLine(strip, res.chars, { snapRatio: 0.35 });
    if (!cut.glyphs.length) continue;
    const { origin, ux, uy } = crop;
    const map = (x, y) => [origin[0] + x * ux[0] + y * uy[0], origin[1] + x * ux[1] + y * uy[1]];
    const bbox = (x0, y0, x1, y1) => {
      const pts = [map(x0, y0), map(x1, y0), map(x0, y1), map(x1, y1)];
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    };
    const base = cut.metrics.baseline;
    let prevWord = -1;
    const chars = cut.glyphs.map((g) => {
      const cell = bbox(g.cutX0, g.y0, g.cutX1, g.y1);
      const ink = bbox(g.x0, g.y0, g.x1, g.y1);
      const c = {
        text: g.ch, x0: cell.x0, x1: cell.x1, y0: ink.y0, y1: ink.y1,
        wordStart: prevWord !== -1 && g.word !== prevWord,
        __inkX0: ink.x0, __inkX1: ink.x1, __inkY0: ink.y0, __inkY1: ink.y1,
        __prob: g.prob,
      };
      prevWord = g.word;
      return c;
    });
    let text = '';
    chars.forEach((c, i) => { text += (i && c.wordStart ? ' ' : '') + c.text; });
    const box = bbox(0, 0, strip.w, strip.h);
    const mid = map(strip.w / 2, base);
    const baselineY = mid[1];
    const tops = chars.map(c => c.y0).sort((a, b) => a - b);
    const fontHeight = Math.max(4, baselineY - tops[tops.length >> 1] + (box.y1 - baselineY) * 0.6);
    out.push({
      text,
      x0: Math.min(...chars.map(c => Math.min(c.x0, c.__inkX0))),
      y0: box.y0,
      x1: Math.max(...chars.map(c => Math.max(c.x1, c.__inkX1))),
      y1: box.y1,
      baselineY, fontHeight, chars,
      __teAngle: q.angle, __teScore: q.score,
      // text-edit's own measurements (rotated crop, strip, cut glyphs), used
      // as-is by identifyFonts instead of re-deriving them axis-aligned
      __te: { crop, strip, glyphs: cut.glyphs, metrics: cut.metrics, text: res.text, chars: res.chars },
    });
  }
  T('ocr.recognize+cut', t0);
  return out;
}

window.__kpTE = { recognizeCanvas,  identifyFonts, erasePatch, buildCandidates, toTeLine };
