// OCR Enter-overlap repro: make a scanned PDF from a PNG, let edit-mode OCR
// it, then press Enter inside an OCR line and measure what overlaps.
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 600000 });
const p = await b.newPage();
p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 150)));
await p.setViewport({ width: 1200, height: 1400, deviceScaleFactor: 1 });
try {
  await p.goto('http://127.0.0.1:8000/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p.waitForFunction(() => window.__pdfMainCtx && typeof window.__pdfMainCtx.loadAnyFile === 'function', { timeout: 60000 });
  // 1) PNG -> image PDF (the app's own import = a real "scan").
  const png = await fs.readFile('/tmp/scan_small.png');
  await p.evaluate(async (b64) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfMainCtx.loadAnyFile(new File([u], 'scan.png', { type: 'image/png' }));
  }, png.toString('base64'));
  await p.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 90000 });
  await new Promise(r => setTimeout(r, 2000));
  // 2) Edit mode -> OCR runs (tesseract, takes a while).
  p.evaluate(() => window.__pdfSetEditModeActive(true)).catch(()=>{}); // OCR runs inside — don't await
  await p.waitForFunction(() => {
    const boxes = document.querySelectorAll('.json-edit-textbox');
    return boxes.length >= 1;
  }, { timeout: 420000 });
  await new Promise(r => setTimeout(r, 3000));
  const before = await p.evaluate(() => {
    const boxes = [...document.querySelectorAll('.json-edit-textbox')];
    const info = boxes.slice(0, 40).map(b2 => ({
      ocr: b2.dataset.ocr || null,
      lines: b2.querySelectorAll('.json-edit-line').length,
      top: Math.round(b2.getBoundingClientRect().y),
    }));
    // pick an OCR box with >2 lines, else the tallest stack of single-line boxes
    let target = boxes.find(b2 => b2.dataset.ocr === '1' && b2.querySelectorAll('.json-edit-line').length > 2)
      || boxes.find(b2 => b2.dataset.ocr === '1') || null;
    if (!target) return { info, target: null };
    window.__probeBox = target;
    const lines = [...target.querySelectorAll('.json-edit-line')];
    const mid = lines[Math.min(1, lines.length - 1)];
    const r = mid.getBoundingClientRect();
    return {
      totalBoxes: boxes.length,
      ocrBoxes: boxes.filter(b2 => b2.dataset.ocr === '1').length,
      linesPerBoxSample: info.slice(0, 12).map(i => i.lines),
      targetLines: lines.length,
      clickAt: { x: r.x + Math.min(60, Math.max(10, r.width / 2)), y: r.y + r.height / 2 },
    };
  });
  console.log('structure:', JSON.stringify(before));
  if (!before.clickAt) throw new Error('no OCR box found');
  // Click into the FIRST SPAN of the target box's first line (precise).
  const spanPt = await p.evaluate(() => {
    const box = window.__probeBox;
    box.scrollIntoView({ block: 'center' });
    const span = box.querySelector('.json-edit-line span');
    const r = span.getBoundingClientRect();
    return { x: r.x + Math.min(20, r.width / 2), y: r.y + r.height / 2 };
  });
  await new Promise(r => setTimeout(r, 300));
  await p.mouse.click(spanPt.x, spanPt.y);
  await new Promise(r => setTimeout(r, 600));
  let focusOk = await p.evaluate(() => window.__probeBox.contains(document.activeElement) || document.activeElement === window.__probeBox);
  if (!focusOk) {
    // Coordinate click missed (tiny OCR text) — activate via dispatched
    // events on the span + explicit caret placement.
    await p.evaluate(() => {
      const box = window.__probeBox;
      const span = box.querySelector('.json-edit-line span');
      const r = span.getBoundingClientRect();
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'].forEach(t => {
        span.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, clientX: r.x + 2, clientY: r.y + r.height / 2, button: 0 }));
      });
      box.focus({ preventScroll: true });
      const tn = span.firstChild || span;
      const sel = getSelection(); const range = document.createRange();
      range.setStart(tn, 0); range.collapse(true);
      sel.removeAllRanges(); sel.addRange(range);
    });
    await new Promise(r => setTimeout(r, 600));
    focusOk = await p.evaluate(() => window.__probeBox.contains(document.activeElement) || document.activeElement === window.__probeBox);
  }
  console.log('focus in box:', focusOk, 'editable:', await p.evaluate(() => window.__probeBox.contentEditable));
  const shotBox = await p.evaluate(() => {
    const r = window.__probeBox.getBoundingClientRect();
    return { x: Math.max(0, r.x - 20), y: Math.max(0, r.y - 10), width: r.width + 60, height: r.height + 80 };
  });
  await p.screenshot({ path: '/tmp/ocr_before_enter.png', clip: shotBox });
  // caret to END of first line so Enter pushes lines below
  await p.keyboard.press('End');
  await new Promise(r => setTimeout(r, 200));
  await p.keyboard.press('Enter');
  await new Promise(r => setTimeout(r, 900));
  await p.screenshot({ path: '/tmp/ocr_after_enter.png', clip: shotBox });
  // Measure overlap across ALL text lines on the page (any box).
  const after = await p.evaluate(() => {
    const allLines = [...document.querySelectorAll('.json-edit-textbox .json-edit-line')];
    const rects = allLines.map(l => { const r = l.getBoundingClientRect(); return { t: r.y, b: r.y + r.height, x: r.x, w: r.width }; })
      .filter(r => r.b - r.t > 2 && r.w > 2).sort((a, b2) => a.t - b2.t);
    let overlaps = 0; const pairs = [];
    for (let i = 1; i < rects.length; i++) {
      const a = rects[i - 1], c = rects[i];
      const xov = Math.min(a.x + a.w, c.x + c.w) - Math.max(a.x, c.x);
      const yov = Math.min(a.b, c.b) - Math.max(a.t, c.t);
      if (xov > 10 && yov > (c.b - c.t) * 0.55) { overlaps++; if (pairs.length < 4) pairs.push([Math.round(a.t), Math.round(c.t)]); }
    }
    return { overlaps, pairs };
  });
  console.log('after Enter:', JSON.stringify(after));
} catch (e) { console.error('FATAL', e.message); }
finally { await b.close(); }
