// Edit-mode reflow diff tool.
//
// The editor renders a page two ways: VIEW mode paints the original PDF to a
// <canvas>; EDIT mode tears that down and rebuilds the text as editable DOM
// ("reflow"). They are supposed to look identical. When the layout shifts on
// entering edit mode, this tool measures and visualizes exactly where.
//
// Ground truth here is the engine's OWN view-mode canvas (before reflow) — NOT
// an external renderer. This is the one case where comparing the engine to
// itself is correct, because the bug is the *delta* between the two states.
//
// Produces, all under /tmp/edit-<issue>/:
//   before.png        view-mode screenshot of the page (the reference)
//   after.png         edit-mode screenshot of the same page
//   diff.png          pixelmatch overlay (changed pixels in magenta)
//   heatmap.png       per-pixel difference intensity (blue→red)
//   console.log       all browser console + pageerror output during the run
//   decompressed.pdf  qpdf --qdf expansion of the input for structure inspection
//   metrics.json      ratio, changed-pixel count, pass/fail vs --target
//
// Usage:
//   node node/edit-reflow-cli.mjs <input.pdf> [--page N] [--target 0.01] [--issue name]
//   node node/edit-reflow-cli.mjs "dataset/Foo.pdf" --page 1 --target 0.005
//
// Exit code 0 if ratio <= target, 1 otherwise — so you can loop until it passes.

import puppeteer from 'puppeteer';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const pexec = promisify(execFile);
const URL = 'http://127.0.0.1:8000/';

// ---- args ----
const argv = process.argv.slice(2);
const pdf = argv.find(a => !a.startsWith('--'));
if (!pdf) { console.error('usage: node node/edit-reflow-cli.mjs <input.pdf> [--page N] [--target R] [--issue name]'); process.exit(2); }
const getOpt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const PAGE = Number(getOpt('page', '1'));
const TARGET = Number(getOpt('target', '0.01'));
const issue = getOpt('issue', path.basename(pdf).replace(/[^\w.-]/g, '_').replace(/\.pdf$/i, ''));
const OUT = `/tmp/edit-${issue}`;
await fs.mkdir(OUT, { recursive: true });

// ---- decompressed copy (best-effort) ----
try {
  await pexec('qpdf', ['--qdf', '--object-streams=disable', pdf, path.join(OUT, 'decompressed.pdf')]);
} catch (e) {
  await fs.writeFile(path.join(OUT, 'decompressed.pdf.ERROR.txt'), String(e.stderr || e.message));
}

// ---- drive the editor ----
const logs = [];
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`[pageerror] ${e.message}`));
// deviceScaleFactor renders at 3x so the PNGs are sharp enough to actually read
// the text in before/after/heatmap. The diff ratio is scale-independent (before
// and after share the same scale), so this doesn't affect metrics.
await page.setViewport({ width: 1600, height: 2200, deviceScaleFactor: 3 });

async function shot() {
  const sel = `.pdf-page:nth-of-type(${PAGE}), .pdf-page`;
  const els = await page.$$('.pdf-page');
  const el = els[PAGE - 1] || els[0];
  if (!el) return null;
  const box = await el.boundingBox();
  if (!box || box.width < 5 || box.height < 5) return null;
  return await el.screenshot({ type: 'png' });
}

let beforeBuf, afterBuf;
try {
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });

  const bytes = await fs.readFile(pdf);
  await page.evaluate(async (b64, fn) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, fn);
  }, bytes.toString('base64'), path.basename(pdf));

  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1800));
  beforeBuf = await shot();
  if (!beforeBuf) throw new Error('view-mode page did not render');

  await page.waitForFunction(() => typeof window.__pdfSetEditModeActive === 'function', { timeout: 60000 });
  await page.evaluate(() => window.__pdfSetEditModeActive(true));
  await page.waitForFunction(
    () => document.querySelectorAll('.json-edit-textbox, .custom-textbox-layer').length > 0,
    { timeout: 20000 }
  ).catch(() => logs.push('[warn] no edit-mode textbox layer appeared within 20s'));
  await new Promise(r => setTimeout(r, 2500));
  afterBuf = await shot();
  if (!afterBuf) throw new Error('edit-mode page did not render');
} catch (e) {
  logs.push(`[fatal] ${e.message}`);
  await fs.writeFile(path.join(OUT, 'console.log'), logs.join('\n'));
  await browser.close();
  console.error('FAILED:', e.message, '\nlogs ->', path.join(OUT, 'console.log'));
  process.exit(2);
}
await browser.close();

// ---- diff + heatmap ----
function cropTo(p, w, h) {
  if (p.width === w && p.height === h) return p;
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = (p.width * y + x) << 2, d = (w * y + x) << 2;
    out.data[d] = p.data[s]; out.data[d+1] = p.data[s+1]; out.data[d+2] = p.data[s+2]; out.data[d+3] = p.data[s+3];
  }
  return out;
}
const A = PNG.sync.read(Buffer.from(beforeBuf)), B = PNG.sync.read(Buffer.from(afterBuf));
const w = Math.min(A.width, B.width), h = Math.min(A.height, B.height);
const a = cropTo(A, w, h), b = cropTo(B, w, h);
const diff = new PNG({ width: w, height: h });
const changed = pixelmatch(a.data, b.data, diff.data, w, h, { threshold: 0.1, diffColor: [255, 0, 255] });

// heatmap: per-pixel color distance, normalized, mapped blue→green→red
const heat = new PNG({ width: w, height: h });
let maxd = 1;
const dist = new Float32Array(w * h);
for (let i = 0; i < w * h; i++) {
  const o = i << 2;
  const dr = a.data[o] - b.data[o], dg = a.data[o+1] - b.data[o+1], db = a.data[o+2] - b.data[o+2];
  const d = Math.sqrt(dr*dr + dg*dg + db*db);
  dist[i] = d; if (d > maxd) maxd = d;
}
for (let i = 0; i < w * h; i++) {
  const t = dist[i] / maxd, o = i << 2;
  // simple jet-ish ramp
  const r = Math.max(0, Math.min(255, 255 * (t - 0.5) * 2));
  const g = Math.max(0, Math.min(255, 255 * (1 - Math.abs(t - 0.5) * 2)));
  const bl = Math.max(0, Math.min(255, 255 * (0.5 - t) * 2));
  heat.data[o] = r; heat.data[o+1] = g; heat.data[o+2] = bl; heat.data[o+3] = 255;
}

const ratio = +(changed / (w * h)).toFixed(5);
await fs.writeFile(path.join(OUT, 'before.png'), PNG.sync.write(a));
await fs.writeFile(path.join(OUT, 'after.png'), PNG.sync.write(b));
await fs.writeFile(path.join(OUT, 'diff.png'), PNG.sync.write(diff));
await fs.writeFile(path.join(OUT, 'heatmap.png'), PNG.sync.write(heat));
await fs.writeFile(path.join(OUT, 'console.log'), logs.join('\n'));
const metrics = {
  pdf, page: PAGE, target: TARGET, ratio, changedPixels: changed, totalPixels: w * h,
  pass: ratio <= TARGET, sizeBefore: [A.width, A.height], sizeAfter: [B.width, B.height],
  errors: logs.filter(l => /\[pageerror\]|\[error\]|\[fatal\]/.test(l)).slice(0, 10),
};
await fs.writeFile(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 2));

console.log(JSON.stringify(metrics, null, 2));
console.log(`\nartifacts -> ${OUT}`);
console.log(metrics.pass ? `PASS (ratio ${(ratio*100).toFixed(2)}% <= target ${(TARGET*100).toFixed(2)}%)`
                         : `FAIL (ratio ${(ratio*100).toFixed(2)}% > target ${(TARGET*100).toFixed(2)}%)`);
process.exit(metrics.pass ? 0 : 1);
