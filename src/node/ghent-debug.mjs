// ghent-debug.mjs — single-PDF transparency debug for GWG160
// Usage: node src/node/ghent-debug.mjs
// Requires: server on :8000

import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG160_Transp_Basic_BM_DeviceCMYK_Non-knockout_X4.pdf';
const BASE_URL = 'http://127.0.0.1:8000';
const b64 = readFileSync(FILE).toString('base64');

async function testWithFlag(label, flag, value) {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox'],
    protocolTimeout: 120000,
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 900, deviceScaleFactor: 2 });

  const logs = [];
  page.on('console', msg => {
    const t = msg.text();
    if (/\[transp/.test(t)) logs.push(t);
  });
  page.on('pageerror', e => console.error('[PAGEERR]', e.message.slice(0, 120)));

  await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });

  if (flag) await page.evaluate((f, v) => { window[f] = v; }, flag, value);

  await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, 'GWG160.pdf');
  }, b64);

  await page.waitForFunction(
    () => document.querySelectorAll('.pdf-page canvas').length > 0,
    { timeout: 30000 }
  );
  await new Promise(r => setTimeout(r, 2000));

  const result = await page.evaluate(() => {
    const canvas = document.querySelector('.pdf-page canvas');
    if (!canvas) return { error: 'no canvas' };
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    const samples = [];
    for (let row = 0; row < 6; row++) {
      for (let col = 0; col < 6; col++) {
        const x = Math.floor(w * (col + 0.5) / 6);
        const y = Math.floor(h * (row + 0.5) / 6);
        const d = ctx.getImageData(x, y, 1, 1).data;
        samples.push({ x, y, r: d[0], g: d[1], b: d[2], a: d[3] });
      }
    }
    // Count dark/white/color blocks
    let dark = 0, white = 0, color = 0;
    for (const s of samples) {
      const lum = s.r * 0.299 + s.g * 0.587 + s.b * 0.114;
      if (lum < 30) dark++;
      else if (lum > 240) white++;
      else color++;
    }
    return { w, h, dark, white, color, total: samples.length, samples: samples.slice(0, 12) };
  });

  const shot = await page.screenshot();
  await browser.close();
  return { label, result, logs: logs.slice(0, 20), shot };
}

console.log('Testing GWG160 with different rendering paths...\n');

// Test 1: normal path (transparency group path)
const t1 = await testWithFlag('TRANSPARENCY_GROUP_PATH (current)', '__KEYPDF_DEBUG_TRANSP', true);
writeFileSync('/tmp/gwg160-transp.png', t1.shot);
console.log(`\n=== ${t1.label} ===`);
console.log(`Canvas: ${t1.result.w}x${t1.result.h}`);
console.log(`Blocks: dark=${t1.result.dark} white=${t1.result.white} color=${t1.result.color} / ${t1.result.total}`);
if (t1.result.samples) {
  console.log('Samples (top 12):');
  for (const s of t1.result.samples) {
    const lum = Math.round(s.r * 0.299 + s.g * 0.587 + s.b * 0.114);
    console.log(`  (${s.x},${s.y}): rgb(${s.r},${s.g},${s.b}) lum=${lum}`);
  }
}
if (t1.logs.length) {
  console.log('Transp logs:');
  for (const l of t1.logs) console.log(' ', l.slice(0, 200));
}
console.log('Screenshot: /tmp/gwg160-transp.png');

// Test 2: transparency group path but force isolated (no seeding)
const t2 = await testWithFlag('TRANSP_GROUP_ISOLATED (force isolated)', '__KEYPDF_ISOLATE_GROUPS', true);
writeFileSync('/tmp/gwg160-inline.png', t2.shot);
console.log(`\n=== ${t2.label} ===`);
console.log(`Canvas: ${t2.result.w}x${t2.result.h}`);
console.log(`Blocks: dark=${t2.result.dark} white=${t2.result.white} color=${t2.result.color} / ${t2.result.total}`);
if (t2.result.samples) {
  console.log('Samples (top 12):');
  for (const s of t2.result.samples) {
    const lum = Math.round(s.r * 0.299 + s.g * 0.587 + s.b * 0.114);
    console.log(`  (${s.x},${s.y}): rgb(${s.r},${s.g},${s.b}) lum=${lum}`);
  }
}
console.log('Screenshot: /tmp/gwg160-inline.png');
