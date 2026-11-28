// Batch SVG import→save fidelity tester.
//   node _svgbatch.mjs file1.svg file2.svg ...   — test the given files
//   node _svgbatch.mjs --all                     — test every *.svg in ~/Downloads
// For each SVG: load a blank PDF, enter edit mode, addVectorSvgFromText, scale
// to the page width (aspect preserved, fits height too), save via the REAL
// generatePdf path, render the PDF with poppler (independent oracle), then
// pixel-diff the placed region against Chrome's own render of the SVG.
// >1% differing pixels = BROKEN (composite ref|pdf|mask saved for diagnosis).
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileP = promisify(execFile);

const URL = 'http://127.0.0.1:8000/';
const BLANK_PDF = '/home/tim/Downloads/untitled-12.pdf';
const OUT = '/tmp/svgbatch';
const DPI_SCALE = 2; // pdftoppm -r 144 => 2 device px per pt
const PAGE_W = 612, PAGE_H = 792;

let files = process.argv.slice(2);
if (files[0] === '--all') {
  const names = (await fs.readdir('/home/tim/Downloads')).filter(n => n.toLowerCase().endsWith('.svg'));
  files = names.map(n => path.join('/home/tim/Downloads', n));
}
if (!files.length) { console.error('no input files'); process.exit(1); }
await fs.mkdir(OUT, { recursive: true });

// Static "why" hints: features the converter knowingly does not support.
function featureHints(svgText) {
  const hints = [];
  if (/<(linear|radial)Gradient/i.test(svgText)) hints.push('gradient');
  if (/<pattern[\s>]/i.test(svgText)) hints.push('pattern');
  if (/<text[\s>]/i.test(svgText)) hints.push('text');
  if (/<image[\s>]/i.test(svgText)) hints.push('embedded-image');
  if (/<filter[\s>]/i.test(svgText)) hints.push('filter');
  if (/<mask[\s>]/i.test(svgText)) hints.push('mask');
  if (/<clipPath[\s>]/i.test(svgText)) hints.push('clipPath');
  if (/<use[\s>]/i.test(svgText)) hints.push('use');
  if (/<style[\s>]/i.test(svgText)) hints.push('css');
  return hints;
}

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1200, height: 1400, deviceScaleFactor: 1 });
const pageErrors = [];
page.on('pageerror', e => pageErrors.push(e.message));
page.on('dialog', d => d.accept().catch(() => {}));
const blankB64 = (await fs.readFile(BLANK_PDF)).toString('base64');

const results = [];
for (const file of files) {
  const name = path.basename(file);
  const tag = name.replace(/[^\w.-]+/g, '_').replace(/\.svg$/i, '');
  const t0 = Date.now();
  const res = { file: name, status: 'OK', diffPct: null, hints: [], note: '' };
  results.push(res);
  try {
    const svgText = await fs.readFile(file, 'utf8');
    res.hints = featureHints(svgText);
    pageErrors.length = 0;

    // Fresh page load per file for full isolation (in-place reload left the
    // editor waiting forever after the first save).
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
    await page.evaluate(async (b64) => {
      const bin = atob(b64); const u = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      await window.__pdfLoadBytes(u, 'blank.pdf');
    }, blankB64);
    await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
    await page.evaluate(() => window.__pdfSetEditModeActive(true));
    await page.waitForFunction(() => window.__pdfJsonPageEditor && window.__pdfJsonPageEditor.hasModel && window.__pdfJsonPageEditor.hasModel(), { timeout: 30000 });
    await new Promise(r => setTimeout(r, 400));

    // Import + scale to page width (aspect preserved; falls back to height fit).
    const rect = await page.evaluate((s, pw, ph) => {
      const el = window.__pdfJsonPageEditor.addVectorSvgFromText(s);
      if (!el) return null;
      const margin = 20;
      const ar = el.height / el.width;
      let w = pw - margin * 2, h = w * ar;
      if (h > ph - margin * 2) { h = ph - margin * 2; w = h / ar; }
      el.width = w; el.height = h;
      el.x = (pw - w) / 2; el.y = (ph - h) / 2;
      return { x: el.x, y: el.y, w, h };
    }, svgText, PAGE_W, PAGE_H);
    if (!rect) { res.status = 'NO_VECTOR'; res.note = 'converter returned null (raster fallback would be used)'; continue; }

    // Save through the real path.
    const pdfB64 = await page.evaluate(async () => {
      const bb = await window.__pdfJsonPageEditor.generatePdf();
      let s = ''; for (let i = 0; i < bb.length; i++) s += String.fromCharCode(bb[i]);
      return btoa(s);
    });
    const pdfPath = path.join(OUT, tag + '.pdf');
    await fs.writeFile(pdfPath, Buffer.from(pdfB64, 'base64'));

    // Independent render of the saved PDF.
    await execFileP('pdftoppm', ['-png', '-r', String(72 * DPI_SCALE), '-singlefile', pdfPath, path.join(OUT, tag + '_page')]);
    const pagePngB64 = (await fs.readFile(path.join(OUT, tag + '_page.png'))).toString('base64');

    // Crop + reference render + AA-tolerant pixel diff, all in the browser.
    const diff = await page.evaluate(async (pngB64, svgSrc, r, S, pageH) => {
      const loadImg = (src) => new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => bad(new Error('img load failed')); im.src = src; });
      const sw = Math.round(r.w * S), sh = Math.round(r.h * S);
      const sx = Math.round(r.x * S), sy = Math.round((pageH - r.y - r.h) * S);
      const pageImg = await loadImg('data:image/png;base64,' + pngB64);
      const A = document.createElement('canvas'); A.width = sw; A.height = sh;
      const actx = A.getContext('2d', { willReadFrequently: true });
      actx.fillStyle = '#fff'; actx.fillRect(0, 0, sw, sh);
      actx.drawImage(pageImg, sx, sy, sw, sh, 0, 0, sw, sh);
      // Reference: Chrome's own SVG render. Inject numeric width/height when
      // missing (viewBox-only SVGs have zero natural size as <img>).
      let refUrl;
      try {
        const doc = new DOMParser().parseFromString(svgSrc, 'image/svg+xml');
        const root = doc.documentElement;
        if (doc.querySelector('parsererror')) throw new Error('parse');
        const num = v => { const n = parseFloat(v); return isFinite(n) && n > 0 ? n : null; };
        if (!num(root.getAttribute('width')) || !num(root.getAttribute('height'))) {
          const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
          if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { root.setAttribute('width', vb[2]); root.setAttribute('height', vb[3]); }
        }
        refUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(root));
      } catch (_) {
        refUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgSrc);
      }
      const refImg = await loadImg(refUrl);
      const B = document.createElement('canvas'); B.width = sw; B.height = sh;
      const bctx = B.getContext('2d', { willReadFrequently: true });
      bctx.fillStyle = '#fff'; bctx.fillRect(0, 0, sw, sh);
      bctx.imageSmoothingQuality = 'high';
      bctx.drawImage(refImg, 0, 0, sw, sh);
      const da = actx.getImageData(0, 0, sw, sh).data;
      const db = bctx.getImageData(0, 0, sw, sh).data;
      const TH = 48;
      const at = (d, x, y) => { const i = (y * sw + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
      const delta = (p, q) => Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));
      // AA/1px-shift tolerant: a pixel is BROKEN only if nothing within its
      // 3x3 neighborhood in the OTHER image matches it.
      const neighborhoodMatch = (d, x, y, p) => {
        for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
          const nx = x + ox, ny = y + oy;
          if (nx < 0 || ny < 0 || nx >= sw || ny >= sh) continue;
          if (delta(p, at(d, nx, ny)) <= TH) return true;
        }
        return false;
      };
      let bad = 0, inkRef = 0;
      const mask = document.createElement('canvas'); mask.width = sw; mask.height = sh;
      const mctx = mask.getContext('2d'); mctx.fillStyle = '#fff'; mctx.fillRect(0, 0, sw, sh);
      const mdata = mctx.getImageData(0, 0, sw, sh);
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        const pa = at(da, x, y), pb = at(db, x, y);
        if (delta(pa, pb) > TH && !neighborhoodMatch(db, x, y, pa) && !neighborhoodMatch(da, x, y, pb)) {
          bad++;
          const i = (y * sw + x) * 4; mdata.data[i] = 255; mdata.data[i + 1] = 0; mdata.data[i + 2] = 0;
        }
        if (delta(pb, [255, 255, 255]) > TH) inkRef++;
      }
      mctx.putImageData(mdata, 0, 0);
      // Side-by-side composite: reference | saved-pdf | diff mask.
      const C = document.createElement('canvas'); C.width = sw * 3 + 20; C.height = sh;
      const cctx = C.getContext('2d');
      cctx.fillStyle = '#888'; cctx.fillRect(0, 0, C.width, C.height);
      cctx.drawImage(B, 0, 0); cctx.drawImage(A, sw + 10, 0); cctx.drawImage(mask, sw * 2 + 20, 0);
      return { pct: bad / (sw * sh) * 100, inkPct: inkRef / (sw * sh) * 100, composite: C.toDataURL('image/png').split(',')[1] };
    }, pagePngB64, svgText, rect, DPI_SCALE, PAGE_H);

    res.diffPct = Math.round(diff.pct * 1000) / 1000;
    res.inkPct = Math.round(diff.inkPct * 100) / 100;
    if (diff.inkPct < 0.02) { res.status = 'REF_BLANK'; res.note = 'reference render is blank — cannot judge'; }
    else if (diff.pct > 1) res.status = 'BROKEN';
    if (res.status !== 'OK') {
      await fs.writeFile(path.join(OUT, tag + '_diff.png'), Buffer.from(diff.composite, 'base64'));
    }
    if (pageErrors.length) res.note += (res.note ? '; ' : '') + 'pageerror: ' + pageErrors[0];
  } catch (e) {
    res.status = 'ERROR'; res.note = e.message.slice(0, 200);
  }
  console.log(`${res.status.padEnd(10)} ${res.diffPct == null ? '     ' : String(res.diffPct).padStart(7)}%  ${name}  ${res.note}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
await browser.close();
await fs.writeFile(path.join(OUT, 'report.json'), JSON.stringify(results, null, 2));
const broken = results.filter(r => r.status !== 'OK');
console.log(`\n${results.length} tested, ${broken.length} not-OK. Report: ${OUT}/report.json`);
