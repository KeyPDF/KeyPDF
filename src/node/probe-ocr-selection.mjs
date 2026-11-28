// Probe: reproduce OCR edit-mode selection granularity + detected ink colours.
//   node src/node/probe-ocr-selection.mjs <pdf> [pageIndex=0]
import puppeteer from 'puppeteer';
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';

const inputFile = process.argv[2];
const pageIndex = Number(process.argv[3] || 0);
if (!inputFile || !existsSync(inputFile)) {
  console.error('usage: node src/node/probe-ocr-selection.mjs <pdf> [pageIndex]');
  process.exit(2);
}

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 2100, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.error(`PAGE ERROR: ${e.message}`));

try {
  await page.goto('http://localhost:8000/', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64, name) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, name);
  }, readFileSync(inputFile).toString('base64'), basename(inputFile));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await page.evaluate(async (idx) => {
    window.__currentPageIndex = idx;
    await window.__pdfJsonPageEditor.enter();
  }, pageIndex);
  await page.waitForFunction(
    () => document.querySelectorAll('.json-edit-textbox[data-ocr="1"]').length > 0,
    { timeout: 240000 }
  );

  // ── colours: per-line detected ink colour distribution ──
  const colors = await page.evaluate(() => {
    const spans = [...document.querySelectorAll('.json-edit-textbox[data-ocr="1"] span')];
    const byColor = {};
    spans.forEach((s) => {
      const c = s.dataset.ocrColor || '?';
      if (!byColor[c]) byColor[c] = { n: 0, sample: (s.textContent || '').slice(0, 24) };
      byColor[c].n++;
    });
    return byColor;
  });
  console.log('ink colours (hex -> span count, sample):');
  Object.entries(colors).sort((a, b) => b[1].n - a[1].n).forEach(([c, v]) =>
    console.log(`  ${c}  x${v.n}  e.g. "${v.sample}"`));

  // ── selection: click to activate a body textbox, drag across ~1.5 words ──
  const target = await page.evaluate(() => {
    // A clean body line: the line (any box) with the most word spans.
    const boxes = [...document.querySelectorAll('.json-edit-textbox[data-ocr="1"]')];
    let best = null;
    boxes.forEach((b) => {
      [...b.querySelectorAll('.json-edit-line')].forEach((line) => {
        const n = [...line.querySelectorAll('span')].filter((s) => (s.textContent || '').length >= 3).length;
        if (!best || n > best.n) best = { n, b, line };
      });
    });
    if (!best || best.n < 5) return null;
    best.b.scrollIntoView({ block: 'center' });
    const spans = [...best.line.querySelectorAll('span')].filter((s) => (s.textContent || '').length >= 3);
    const a1 = spans[1].getBoundingClientRect();
    // end on the NEXT line so the band rendering is exercised across lines
    const lines = [...best.b.querySelectorAll('.json-edit-line')];
    const li = lines.indexOf(best.line);
    const nextLine = lines[li + 1];
    const nextSpans = nextLine ? [...nextLine.querySelectorAll('span')].filter((s) => (s.textContent || '').length >= 3) : [];
    const endSpan = nextSpans[2] || spans[3];
    const a2 = endSpan.getBoundingClientRect();
    return {
      words: [spans[1].textContent, spans[2].textContent, endSpan.textContent],
      x1: a1.left + a1.width * 0.45, y1: a1.top + a1.height / 2,
      x2: a2.left + a2.width * 0.6, y2: a2.top + a2.height / 2
    };
  });
  if (!target) throw new Error('no OCR body textbox found');
  console.log('drag across words:', JSON.stringify(target.words));

  // SINGLE first gesture: press at mid-word-1 and drag to mid-word-3 with NO
  // prior activation click — this is what a user does on a fresh OCR page.
  await page.mouse.move(target.x1, target.y1);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) {
    await page.mouse.move(target.x1 + (target.x2 - target.x1) * (i / 8), target.y1 + (target.y2 - target.y1) * (i / 8));
    await new Promise((r) => setTimeout(r, 30));
  }
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 300));

  const sel = await page.evaluate(() => {
    const s = window.getSelection();
    if (!s || s.rangeCount === 0) return { none: true };
    const text = s.toString();
    const a = s.anchorNode, f = s.focusNode;
    // simulate a copy through the box's copy handler
    let copied = null;
    try {
      const box = document.querySelector('.json-edit-textbox[data-ocr="1"]');
      const ev = new ClipboardEvent('copy', { clipboardData: new DataTransfer(), cancelable: true, bubbles: true });
      (a.nodeType === 3 ? a.parentElement : a).dispatchEvent(ev);
      copied = ev.clipboardData.getData('text/plain') || null;
    } catch (e) { copied = 'copy-sim-failed: ' + e.message; }
    return {
      text,
      copied,
      anchorOffset: s.anchorOffset,
      focusOffset: s.focusOffset,
      anchorText: a && a.textContent,
      focusText: f && f.textContent,
      collapsed: s.isCollapsed
    };
  });
  console.log('selection result:', JSON.stringify(sel, null, 2));

  const bands = await page.evaluate(() =>
    [...document.querySelectorAll('.json-ocr-sel-band')].map((b) => ({
      left: Math.round(parseFloat(b.style.left)), top: Math.round(parseFloat(b.style.top)),
      w: Math.round(parseFloat(b.style.width)), h: Math.round(parseFloat(b.style.height))
    })));
  console.log('selection bands:', JSON.stringify(bands));
  const selRect = await page.evaluate(() => {
    const s = window.getSelection();
    if (!s || !s.rangeCount) return null;
    const r = s.getRangeAt(0).getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  if (selRect) {
    await page.screenshot({
      path: '/tmp/ocr-selection-bands.png',
      clip: { x: Math.max(0, selRect.x - 60), y: Math.max(0, selRect.y - 30),
              width: Math.min(1400, selRect.w + 120), height: selRect.h + 60 }
    });
    console.log('wrote /tmp/ocr-selection-bands.png');
  }
} finally {
  await browser.close();
}
