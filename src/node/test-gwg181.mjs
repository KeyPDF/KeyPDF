// Visual diff diagnostic for GWG181 (16-bit CMYK images)
import puppeteer from 'puppeteer';
import { PNG } from 'pngjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const PDF_PATH = '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG181_16Bit_DeviceCMYK_x4.pdf';
const GS_REF = '/tmp/ghent-gs-cache/GWG181_16Bit_DeviceCMYK_x4-gs.png';
const OUT_DIR = '/tmp/gwg181-diff';
mkdirSync(OUT_DIR, { recursive: true });

const browser = await puppeteer.launch({
  headless: 'new',
  userDataDir: '/tmp/kp-gwg181',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  protocolTimeout: 60000,
});
const page = await browser.newPage();
await page.setViewport({ width: 1800, height: 1400, deviceScaleFactor: 2 });
page.on('console', msg => { if (msg.type() === 'error') console.error('[BROWSER]', msg.text()); });
await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 30000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });

const b64 = readFileSync(PDF_PATH).toString('base64');
await page.evaluate(async (b64) => {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(u, 'GWG181.pdf');
}, b64);

await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 30000 });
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

const info = await page.evaluate(() => ({
  iccSet: typeof window.__kpCmykIccLookup === 'function',
  canvases: document.querySelectorAll('canvas').length,
  cW: document.querySelector('.pdf-page canvas')?.width,
  cH: document.querySelector('.pdf-page canvas')?.height,
}));
console.log('Info:', info);

const ourBuf = Buffer.from(prev.replace(/^data:image\/png;base64,/, ''), 'base64');
writeFileSync(join(OUT_DIR, 'our-render.png'), ourBuf);

const gsBuf = readFileSync(GS_REF);
writeFileSync(join(OUT_DIR, 'gs-ref.png'), gsBuf);

// Pixel diff
const refPng = PNG.sync.read(gsBuf);
const ourPng = PNG.sync.read(ourBuf);
console.log(`GS: ${refPng.width}x${refPng.height}, Our: ${ourPng.width}x${ourPng.height}`);

function resizePng(src, dstW, dstH) {
  const dst = new PNG({ width: dstW, height: dstH });
  dst.data = Buffer.alloc(dstW * dstH * 4);
  const xR = src.width/dstW, yR = src.height/dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(src.height-1, Math.floor(y*yR));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(src.width-1, Math.floor(x*xR));
      const si = (sy*src.width+sx)*4, di = (y*dstW+x)*4;
      dst.data[di]=src.data[si]; dst.data[di+1]=src.data[si+1];
      dst.data[di+2]=src.data[si+2]; dst.data[di+3]=255;
    }
  }
  return dst;
}

const our = (ourPng.width!==refPng.width||ourPng.height!==refPng.height)
  ? resizePng(ourPng, refPng.width, refPng.height) : ourPng;
writeFileSync(join(OUT_DIR, 'our-resized.png'), PNG.sync.write(our));

const PIX_TOLERANCE = 12;
const total = refPng.width * refPng.height;
let diffCount = 0;
const diffImg = new PNG({ width: refPng.width, height: refPng.height });
diffImg.data = Buffer.alloc(total * 4);

let shown = 0;
for (let i = 0; i < total; i++) {
  const ri = i*4;
  const dr = Math.abs(refPng.data[ri]-our.data[ri]);
  const dg = Math.abs(refPng.data[ri+1]-our.data[ri+1]);
  const db = Math.abs(refPng.data[ri+2]-our.data[ri+2]);
  const isDiff = dr>PIX_TOLERANCE||dg>PIX_TOLERANCE||db>PIX_TOLERANCE;
  if (isDiff) {
    diffCount++;
    diffImg.data[ri]=255; diffImg.data[ri+1]=0; diffImg.data[ri+2]=0; diffImg.data[ri+3]=255;
    if (shown < 10) {
      const x = i%refPng.width, y = Math.floor(i/refPng.width);
      console.log(`  diff (${x},${y}): ref=[${refPng.data[ri]},${refPng.data[ri+1]},${refPng.data[ri+2]}] our=[${our.data[ri]},${our.data[ri+1]},${our.data[ri+2]}]`);
      shown++;
    }
  } else {
    diffImg.data[ri]=Math.round(refPng.data[ri]*0.3);
    diffImg.data[ri+1]=Math.round(refPng.data[ri+1]*0.3);
    diffImg.data[ri+2]=Math.round(refPng.data[ri+2]*0.3);
    diffImg.data[ri+3]=255;
  }
}
writeFileSync(join(OUT_DIR, 'diff.png'), PNG.sync.write(diffImg));
console.log(`\nDiff: ${((diffCount/total)*100).toFixed(3)}% (${diffCount} / ${total} pixels)`);
console.log(`Saved to ${OUT_DIR}`);
await browser.close();
