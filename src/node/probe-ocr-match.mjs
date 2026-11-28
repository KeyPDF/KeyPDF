// Probe: run the OCR pipeline on a scanned PDF and report what the catalog
// font matcher (ocr-font-match.js) decided, straight from the console logs.
//
//   node src/node/probe-ocr-match.mjs <pdf> [pageIndex=0] [--no-match] [--debug]
//
// --no-match sets window.__KP_OCR_FONT_MATCH=false (traced-font baseline).
// --debug   sets window.__KP_OCR_MATCH_DEBUG=true (per-candidate score table).
import puppeteer from 'puppeteer';
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';

const raw = process.argv.slice(2);
const flags = raw.filter((a) => a.startsWith('--'));
const positional = raw.filter((a) => !a.startsWith('--'));
const inputFile = positional[0];
const pageIndex = Number(positional[1] || 0);
if (!inputFile || !existsSync(inputFile)) {
  console.error('usage: node src/node/probe-ocr-match.mjs <pdf> [pageIndex] [--no-match] [--debug]');
  process.exit(2);
}

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 2100, deviceScaleFactor: 2 });
page.on('console', (msg) => {
  const t = msg.text();
  if (/OcrFontMatch|OcrFontBuilder|JsonPageEditor|OCR/i.test(t)) console.log(`[page] ${t}`);
});
page.on('pageerror', (e) => console.error(`PAGE ERROR: ${e.message}`));

try {
  await page.evaluateOnNewDocument((noMatch, dbg) => {
    if (noMatch) window.__KP_OCR_FONT_MATCH = false;
    if (dbg) window.__KP_OCR_MATCH_DEBUG = true;
  }, flags.includes('--no-match'), flags.includes('--debug'));
  await page.goto('http://localhost:8000/', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64, name) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, name);
  }, readFileSync(inputFile).toString('base64'), basename(inputFile));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  const entered = await page.evaluate(async (idx) => {
    window.__currentPageIndex = idx;
    try { await window.__pdfJsonPageEditor.enter(); return { ok: true }; }
    catch (e) { return { error: e?.message || String(e) }; }
  }, pageIndex);
  if (entered.error) throw new Error(`enter failed: ${entered.error}`);
  await page.waitForFunction(
    () => document.querySelectorAll('.json-edit-textbox[data-ocr="1"]').length > 0,
    { timeout: 240000 }
  );
  const summary = await page.evaluate(() => {
    const spans = [...document.querySelectorAll('.json-edit-textbox[data-ocr="1"] span')];
    const fams = {};
    spans.forEach((s) => {
      const f = s.style.fontFamily || '?';
      fams[f] = (fams[f] || 0) + 1;
    });
    return { ocrSpans: spans.length, families: fams };
  });
  console.log('summary:', JSON.stringify(summary, null, 2));
} finally {
  await browser.close();
}
