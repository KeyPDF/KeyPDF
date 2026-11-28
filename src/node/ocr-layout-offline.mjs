// ocr-layout-offline.mjs — run the OCR layout analyzer (ocr-layout.js) offline
// against a PNG of the OCR raster, and write a classification visualization.
// This gives a ~2s iteration loop on the zoning classifier instead of a ~60s
// puppeteer round-trip. The analyzer is pure pixels-in/boxes-out, so results
// match the browser exactly for the same raster.
//
// Usage: node src/node/ocr-layout-offline.mjs <raster.png> [outPrefix=/tmp/layout]
//   writes <outPrefix>_vis.png    — graphic ink tinted red, text comps boxed green
//          <outPrefix>_masked.png — what tesseract would see (graphic ink erased)
// and prints a classification summary.
import { readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import vm from 'node:vm';

const SRC = process.argv[2] || '/tmp/ocr_raw_input.png';
const OUT = process.argv[3] || '/tmp/layout';

// Load the analyzer with a shim window (document is only used by maskGraphics,
// which we don't call here).
const code = readFileSync(new URL('../../dist/editor/edit/ocr-layout.js', import.meta.url), 'utf8');
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const layoutApi = sandbox.window.__pdfOcrLayout;
if (!layoutApi) { console.error('analyzer did not load'); process.exit(1); }

const png = PNG.sync.read(readFileSync(SRC));
const { width: W, height: H, data } = png;
const t0 = Date.now();
const layout = layoutApi.analyze({ data }, W, H);
const ms = Date.now() - t0;

const kinds = {};
(layout.components || []).forEach((c) => { kinds[c.kind] = (kinds[c.kind] || 0) + 1; });
let graphicInk = 0, textInk = 0;
(layout.components || []).forEach((c) => {
  if (c.kind === 'graphic') graphicInk += c.area;
  else if (c.kind === 'text') textInk += c.area;
});
console.log(`analyze ${W}x${H} in ${ms}ms | textH=${Math.round(layout.textH)} | kinds=${JSON.stringify(kinds)}` +
  ` | graphicInkFrac=${(graphicInk / Math.max(1, graphicInk + textInk)).toFixed(3)} | mask=${layout.graphicMask ? 'yes' : 'NO (bailed)'}`);

// Visualization: red tint where graphicMask, green boxes around text comps.
const vis = new PNG({ width: W, height: H });
data.copy(vis.data);
const gm = layout.graphicMask;
if (gm) {
  for (let p = 0; p < W * H; p++) {
    if (gm[p]) { const o = p * 4; vis.data[o] = 255; vis.data[o + 1] = Math.min(120, vis.data[o + 1]); vis.data[o + 2] = Math.min(120, vis.data[o + 2]); }
  }
}
const box = (c, r, g, b) => {
  for (let x = c.x0; x <= c.x1; x++) {
    for (const y of [c.y0, c.y1]) { if (y < 0 || y >= H || x < 0 || x >= W) continue; const o = (y * W + x) * 4; vis.data[o] = r; vis.data[o + 1] = g; vis.data[o + 2] = b; }
  }
  for (let y = c.y0; y <= c.y1; y++) {
    for (const x of [c.x0, c.x1]) { if (y < 0 || y >= H || x < 0 || x >= W) continue; const o = (y * W + x) * 4; vis.data[o] = r; vis.data[o + 1] = g; vis.data[o + 2] = b; }
  }
};
(layout.components || []).forEach((c) => { if (c.kind === 'text') box(c, 0, 170, 0); });
writeFileSync(`${OUT}_vis.png`, PNG.sync.write(vis));

// Masked view = what tesseract receives.
const masked = new PNG({ width: W, height: H });
data.copy(masked.data);
if (gm) {
  for (let p = 0; p < W * H; p++) {
    if (gm[p]) { const o = p * 4; masked.data[o] = 255; masked.data[o + 1] = 255; masked.data[o + 2] = 255; }
  }
}
writeFileSync(`${OUT}_masked.png`, PNG.sync.write(masked));
console.log(`wrote ${OUT}_vis.png + ${OUT}_masked.png`);

// --json [x0 y0 x1 y1]: dump graphic components (with their demotion rule tag)
// inside an optional region, for tracing WHY a specific area was masked.
const ji = process.argv.indexOf('--json');
if (ji !== -1) {
  const [rx0, ry0, rx1, ry1] = process.argv.slice(ji + 1, ji + 5).map(Number);
  const hasR = Number.isFinite(rx0);
  const rows = (layout.components || []).filter((c) => c.kind === 'graphic' &&
    (!hasR || (c.x1 >= rx0 && c.x0 <= rx1 && c.y1 >= ry0 && c.y0 <= ry1)))
    .map((c) => ({ why: c.why || '?', x0: c.x0, y0: c.y0, w: c.w, h: c.h, area: c.area }));
  console.log(JSON.stringify(rows, null, 1));
}
