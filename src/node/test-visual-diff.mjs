// Capture our engine render and compare with GS for GWG010
import puppeteer from 'puppeteer';
import { PNG } from 'pngjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const PDF_PATH = '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG010_CMYK_OP_x3.pdf';
const GS_CACHE = '/tmp/ghent-gs-cache';
const OUT_DIR = '/tmp/visual-diff-test';

mkdirSync(OUT_DIR, { recursive: true });

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    userDataDir: '/tmp/kp-visdiff',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    protocolTimeout: 60000,
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1800, height: 1400, deviceScaleFactor: 2 });
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });

  const b64 = readFileSync(PDF_PATH).toString('base64');
  await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, 'GWG010.pdf');
  }, b64);

  await page.waitForFunction(
    () => document.querySelectorAll('.pdf-page canvas').length > 0,
    { timeout: 30000 }
  );

  // Wait for render to settle
  let prev = null;
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 600));
    const cur = await page.evaluate(() => {
      const c = document.querySelector('.pdf-page canvas');
      return c ? c.toDataURL('image/png') : null;
    });
    if (!cur) continue;
    if (prev === cur) break;
    prev = cur;
  }

  // Get canvas info
  const info = await page.evaluate(() => {
    const c = document.querySelector('.pdf-page canvas');
    const allCanvases = document.querySelectorAll('canvas');
    return {
      canvasW: c ? c.width : 0,
      canvasH: c ? c.height : 0,
      canvasCount: allCanvases.length,
      iccLookupSet: typeof window.__kpCmykIccLookup === 'function',
      cmykTest: typeof window.__kpCmykIccLookup === 'function'
        ? window.__kpCmykIccLookup(1, 0, 0, 0).map(v => Math.round(v * 255))
        : null,
    };
  });
  console.log('Canvas info:', info);

  // Save our render
  const b64img = prev.replace(/^data:image\/png;base64,/, '');
  const ourBuf = Buffer.from(b64img, 'base64');
  writeFileSync(join(OUT_DIR, 'our-render.png'), ourBuf);
  console.log('Saved our render to', join(OUT_DIR, 'our-render.png'));

  // Also take a full page screenshot for context
  const screenshot = await page.screenshot({ fullPage: false });
  writeFileSync(join(OUT_DIR, 'screenshot.png'), screenshot);
  console.log('Saved screenshot to', join(OUT_DIR, 'screenshot.png'));

  // Load GS reference
  const gsPath = join(GS_CACHE, 'GWG010_CMYK_OP_x3-gs.png');
  const gsBuf = readFileSync(gsPath);
  writeFileSync(join(OUT_DIR, 'gs-ref.png'), gsBuf);
  console.log('Saved GS ref to', join(OUT_DIR, 'gs-ref.png'));

  // Pixel diff
  const refPng = PNG.sync.read(gsBuf);
  const ourPng = PNG.sync.read(ourBuf);
  console.log(`GS size: ${refPng.width}x${refPng.height}`);
  console.log(`Our size: ${ourPng.width}x${ourPng.height}`);

  // Compute diff at ref scale
  function resizePng(src, dstW, dstH) {
    const dst = new PNG({ width: dstW, height: dstH });
    dst.data = Buffer.alloc(dstW * dstH * 4);
    const xRatio = src.width / dstW;
    const yRatio = src.height / dstH;
    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(src.height - 1, Math.floor(y * yRatio));
      for (let x = 0; x < dstW; x++) {
        const sx = Math.min(src.width - 1, Math.floor(x * xRatio));
        const si = (sy * src.width + sx) * 4;
        const di = (y * dstW + x) * 4;
        dst.data[di] = src.data[si];
        dst.data[di+1] = src.data[si+1];
        dst.data[di+2] = src.data[si+2];
        dst.data[di+3] = 255;
      }
    }
    return dst;
  }

  const our = (ourPng.width !== refPng.width || ourPng.height !== refPng.height)
    ? resizePng(ourPng, refPng.width, refPng.height)
    : ourPng;

  writeFileSync(join(OUT_DIR, 'our-resized.png'), PNG.sync.write(our));

  const PIX_TOLERANCE = 12;
  const total = refPng.width * refPng.height;
  let diffCount = 0;
  const diffImg = new PNG({ width: refPng.width, height: refPng.height });
  diffImg.data = Buffer.alloc(total * 4);

  // Also track color distribution of diffs
  let sumDr = 0, sumDg = 0, sumDb = 0;

  for (let i = 0; i < total; i++) {
    const ri = i * 4;
    const dr = Math.abs(refPng.data[ri] - our.data[ri]);
    const dg = Math.abs(refPng.data[ri+1] - our.data[ri+1]);
    const db = Math.abs(refPng.data[ri+2] - our.data[ri+2]);
    const isDiff = dr > PIX_TOLERANCE || dg > PIX_TOLERANCE || db > PIX_TOLERANCE;
    if (isDiff) {
      diffCount++;
      sumDr += dr; sumDg += dg; sumDb += db;
      diffImg.data[ri] = 255; diffImg.data[ri+1] = 0; diffImg.data[ri+2] = 0; diffImg.data[ri+3] = 255;
    } else {
      diffImg.data[ri] = Math.round(refPng.data[ri] * 0.3);
      diffImg.data[ri+1] = Math.round(refPng.data[ri+1] * 0.3);
      diffImg.data[ri+2] = Math.round(refPng.data[ri+2] * 0.3);
      diffImg.data[ri+3] = 255;
    }
  }

  writeFileSync(join(OUT_DIR, 'diff.png'), PNG.sync.write(diffImg));
  const diffPct = (diffCount / total) * 100;
  console.log(`\nDiff: ${diffPct.toFixed(3)}% (${diffCount} pixels)`);
  if (diffCount > 0) {
    console.log(`Avg diff per diff pixel: R=${(sumDr/diffCount).toFixed(1)} G=${(sumDg/diffCount).toFixed(1)} B=${(sumDb/diffCount).toFixed(1)}`);
  }

  // Sample some diff pixel locations
  console.log('\nSample diff pixel comparisons (ref vs our):');
  let shown = 0;
  for (let i = 0; i < total && shown < 10; i++) {
    const ri = i * 4;
    const dr = Math.abs(refPng.data[ri] - our.data[ri]);
    const dg = Math.abs(refPng.data[ri+1] - our.data[ri+1]);
    const db = Math.abs(refPng.data[ri+2] - our.data[ri+2]);
    if (dr > PIX_TOLERANCE || dg > PIX_TOLERANCE || db > PIX_TOLERANCE) {
      const x = i % refPng.width, y = Math.floor(i / refPng.width);
      console.log(`  (${x},${y}): ref=[${refPng.data[ri]},${refPng.data[ri+1]},${refPng.data[ri+2]}] our=[${our.data[ri]},${our.data[ri+1]},${our.data[ri+2]}]`);
      shown++;
    }
  }

  console.log('\nDiff images saved to', OUT_DIR);
  await browser.close();
})().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
