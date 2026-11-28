// Visual "is it natural?" harness: BEFORE = untouched scan, AFTER = the state
// after a real one-character edit. Same clip, stacked, for eyeball judgement.
//
//   node src/node/probe-ocr-natural.mjs <pdf> [--surgical] [--word=<text>] [--zoom=3]
//     [--out=/tmp/ocr-natural.png]
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

const raw = process.argv.slice(2);
const flags = raw.filter((a) => a.startsWith('--'));
const inputFile = raw.find((a) => !a.startsWith('--'));
const surgical = flags.includes('--surgical');
const str = (n, d) => (flags.find((f) => f.startsWith(`--${n}=`)) || '').split('=')[1] || d;
const targetWord = str('word', '');
const zoom = Number(str('zoom', '3'));
const out = str('out', '/tmp/ocr-natural.png');
if (!inputFile || !existsSync(inputFile)) {
  console.error('usage: node src/node/probe-ocr-natural.mjs <pdf> [--surgical] [--word=w] [--zoom=3]');
  process.exit(2);
}

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
page.on('console', (m) => { const t = m.text(); if (/KPTE|OcrFontBuilder|text-edit|OCR scan font/.test(t)) console.log('[console] ' + t.slice(0, 600)); });
page.on('pageerror', (e) => console.error(`PAGE ERROR: ${e.message}`));
if (process.env.KP_INIT) await page.evaluateOnNewDocument(process.env.KP_INIT);
if (surgical) await page.evaluateOnNewDocument(() => { window.__KEYPDF_OCR_SURGICAL = true; });

try {
  await page.goto(process.env.KP_URL || 'http://localhost:8000/', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64, name) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, name);
  }, readFileSync(inputFile).toString('base64'), basename(inputFile));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await page.evaluate(async () => { window.__currentPageIndex = 0; await window.__pdfJsonPageEditor.enter(); });
  await page.waitForFunction(() => document.querySelectorAll('.json-edit-textbox[data-ocr="1"]').length > 0, { timeout: 240000 });
  await page.evaluate(async () => { if (document.fonts?.ready) await document.fonts.ready; });
  if (zoom !== 1) {
    await page.evaluate((z) => window.zoomTo(z), zoom);
    await new Promise((r) => setTimeout(r, 1500));
  }

  // Target: a mid-paragraph body word (≥6 chars) — or the requested one.
  const target = await page.evaluate((want) => {
    const spans = [...document.querySelectorAll('.json-edit-textbox[data-ocr="1"] span')];
    let s = want ? spans.find((x) => x.textContent === want) : null;
    if (!s) {
      const candidates = spans.filter((x) => /^[a-z]{6,}$/.test(x.textContent || ''));
      s = candidates[Math.floor(candidates.length / 2)] || candidates[0];
    }
    if (!s) return null;
    s.scrollIntoView({ block: 'center', inline: 'center' });
    return { word: s.textContent, idx: s.dataset.sourceIndex };
  }, targetWord);
  if (!target) throw new Error('no target word');
  await new Promise((r) => setTimeout(r, 800));
  // hide the edit-status toast so it can't pollute the captures
  await page.evaluate(() => {
    const o = document.getElementById('pdfEditModeStatusOverlay');
    if (o) o.classList.remove('active');
  });
  const geo = await page.evaluate((idx) => {
    const s = document.querySelector('.json-edit-textbox[data-ocr="1"] span[data-source-index="' + idx + '"]');
    if (!s) return null;
    const r = s.getBoundingClientRect();
    const lineR = s.closest('.json-edit-line').getBoundingClientRect();
    return {
      click: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
      word: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      line: { top: lineR.top, bottom: lineR.bottom }
    };
  }, target.idx);
  if (!geo) throw new Error('target lost after scroll');

  const DSF = 2, VW = 1500, VH = 1100;
  const clampCrop = (x, y, w, h) => {
    const x0 = Math.max(0, Math.min(VW - 50, x)), y0 = Math.max(0, Math.min(VH - 30, y));
    return `${Math.round(Math.min(w, VW - x0) * DSF)}x${Math.round(Math.min(h, VH - y0) * DSF)}+${Math.round(x0 * DSF)}+${Math.round(y0 * DSF)}`;
  };
  const ctxCrop = clampCrop(geo.word.left - 450, geo.line.top - 120, 980, 290);
  const tightCrop = clampCrop(geo.word.left - 220, geo.line.top - 14, 640, (geo.line.bottom - geo.line.top) + 28);

  writeFileSync('/tmp/_full-before.png', await page.screenshot());
  await page.mouse.click(geo.click.x, geo.click.y);
  await new Promise((r) => setTimeout(r, 400));
  if (flags.includes('--delete')) await page.keyboard.press('Backspace');
  else await page.keyboard.type(str('type', 'x'));
  await new Promise((r) => setTimeout(r, 2500));
  writeFileSync('/tmp/_full-after.png', await page.screenshot());
  console.log(`edited word: "${target.word}" (${flags.includes('--delete') ? 'backspace' : 'typed x'} mid-word), surgical=${surgical}, zoom=${zoom}`);

  const label = (src, crop, text, dst) => {
    execFileSync('magick', [src, '-crop', crop, '+repage', '-bordercolor', 'gray', '-border', '1',
      '-background', 'white', '-splice', '0x26', '-pointsize', '17', '-annotate', '+4+19', text, dst]);
  };
  label('/tmp/_full-before.png', ctxCrop, 'BEFORE (scan, untouched)', '/tmp/_nb.png');
  label('/tmp/_full-after.png', ctxCrop, `AFTER (${flags.includes('--delete') ? 'deleted a char from' : 'typed "x" into'} "${target.word}", ${surgical ? 'surgical' : 'full reveal'})`, '/tmp/_na.png');
  label('/tmp/_full-before.png', tightCrop, 'line BEFORE', '/tmp/_tb.png');
  label('/tmp/_full-after.png', tightCrop, 'line AFTER', '/tmp/_ta.png');
  execFileSync('magick', ['/tmp/_nb.png', '/tmp/_na.png', '/tmp/_tb.png', '/tmp/_ta.png', '-append', out]);
  console.log('wrote ' + out);
} finally {
  await browser.close();
}
