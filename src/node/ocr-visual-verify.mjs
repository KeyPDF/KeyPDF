// Whole-page OCR reconstruction verification (Tim's criterion):
//   scan render vs product-faithful reconstruction (debugOcrCompareMode)
//   -> tolerant pixel diff must be BELOW 1% of page pixels but ABOVE 0%
//      (0% means the reveal did nothing and you are diffing the scan
//       against itself — the classic false pass).
//
//   node src/node/ocr-visual-verify.mjs <pdf-or-image.pdf> [pageIndex=0]
//
// Writes /tmp/ocrverify-{scan,recon,diff}.png for eyeballing.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { execFileSync } from 'node:child_process';

const input = process.argv[2] || '/tmp/tut01-clean.pdf';
const noCatalog = process.argv.includes('--no-catalog');
const textureMode = process.argv.includes('--texture');

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
  await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64, noCat) => {
    if (noCat) window.__KP_OCR_FONT_MATCH = false;
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'verify.pdf');
  }, readFileSync(input).toString('base64'), noCatalog);
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 3000));
  await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
  await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 480000, polling: 2000 });
  await new Promise(r => setTimeout(r, 8000));
  const host = await page.$('.json-page-host');
  const hb = await host.boundingBox();
  const clip = { x: hb.x, y: hb.y, width: hb.width, height: hb.height };
  // ground truth: the scan (edit mode, nothing revealed)
  await page.screenshot({ path: '/tmp/ocrverify-scan.png', clip });
  // reconstruction: product-faithful reveal
  const revealed = await page.evaluate((tex) => tex ? window.__pdfJsonPageEditor.debugOcrTextureCompareMode(true) : window.__pdfJsonPageEditor.debugOcrCompareMode(true), textureMode);
  await new Promise(r => setTimeout(r, 8000));
  await page.screenshot({ path: '/tmp/ocrverify-recon.png', clip });
  console.log('revealed boxes:', revealed);
} finally { await browser.close(); }

// Calibrated comparator: 1px Gaussian on both sides (kills JPEG/rasterizer
// grain), per-pixel channel-max tolerance 35/255. Calibration: the product's
// TEXTURE reveal (the scan's own pixels re-composited — a perfect
// reconstruction) measures ~0.5% on this comparator, so <1% is a meaningful,
// achievable bar and 0.000% still means "you diffed the scan against itself".
const py = `
from PIL import Image, ImageFilter
import numpy as np
def load(f):
    return np.asarray(Image.open(f).convert('RGB').filter(ImageFilter.GaussianBlur(1.0))).astype(int)
a = load('/tmp/ocrverify-scan.png'); b = load('/tmp/ocrverify-recon.png')
d = np.abs(a - b).max(axis=2)
mask = d > 35
Image.fromarray((mask * 255).astype('uint8')).save('/tmp/ocrverify-diff.png')
print('%.4f' % (100.0 * mask.mean()))
`;
const pct = parseFloat(execFileSync('python3', ['-c', py], { encoding: 'utf8' }).trim());
console.log(`page diff (blur1/tol35 comparator, texture-mode ceiling ~0.5%): ${pct.toFixed(3)}%`);
if (pct === 0) console.log('VERDICT: SUSPICIOUS — 0% means the reveal did nothing');
else if (pct < 1) console.log('VERDICT: PASS (0% < diff < 1%)');
else console.log('VERDICT: FAIL (>= 1%)');
