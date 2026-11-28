// Enter-in-existing-text repro: click into a middle line of a multi-line
// textbox, press Enter, and measure line tops before/after — do following
// lines move down (same box), does the NEXT box overlap, and what does the
// SAVED pdf look like?
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const PDF = process.argv[2] || '/home/tim/Downloads/untitled-7.pdf';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
const p = await b.newPage();
p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0,150)));
await p.setViewport({ width: 1200, height: 1400, deviceScaleFactor: 1 });
try {
  await p.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 60000 });
  await p.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const by = await fs.readFile(PDF);
  await p.evaluate(async (b64) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, 'doc.pdf');
  }, by.toString('base64'));
  await p.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));
  await p.evaluate(() => window.__pdfSetEditModeActive(true));
  await p.waitForFunction(() => window.__pdfJsonPageEditor?.hasModel?.(), { timeout: 30000 });
  await new Promise(r => setTimeout(r, 1000));

  // Pick the textbox with the most lines; record every line top in it AND the
  // top of the next textbox below it.
  const before = await p.evaluate(() => {
    const boxes = [...document.querySelectorAll('.json-edit-textbox')];
    let best = null, bestN = 0;
    boxes.forEach(b2 => { const n = b2.querySelectorAll('.json-edit-line').length; if (n > bestN) { bestN = n; best = b2; } });
    if (!best) return null;
    best.__probe = true;
    window.__probeBox = best;
    const lines = [...best.querySelectorAll('.json-edit-line')];
    const mid = lines[Math.floor(lines.length / 2)];
    window.__probeMid = mid;
    const r = mid.getBoundingClientRect();
    return {
      nLines: lines.length,
      tops: lines.map(l => Math.round(parseFloat(l.style.top))),
      midIndex: Math.floor(lines.length / 2),
      clickAt: { x: r.x + Math.min(60, r.width / 2), y: r.y + r.height / 2 },
      boxRect: (rr => [rr.x | 0, rr.y | 0, rr.width | 0, rr.height | 0])(best.getBoundingClientRect())
    };
  });
  console.log('before:', JSON.stringify({ nLines: before.nLines, midIndex: before.midIndex, tops: before.tops.slice(0, 12) }));
  // Click into the middle line to start editing, place caret, press Enter.
  await p.mouse.click(before.clickAt.x, before.clickAt.y);
  await new Promise(r => setTimeout(r, 400));
  await p.mouse.click(before.clickAt.x, before.clickAt.y);
  await new Promise(r => setTimeout(r, 400));
  await p.keyboard.press('Enter');
  await new Promise(r => setTimeout(r, 600));
  const after = await p.evaluate(() => {
    const best = window.__probeBox;
    const lines = [...best.querySelectorAll('.json-edit-line')];
    // overlap check: any two lines whose vertical ranges intersect > 40%?
    const rects = lines.map(l => { const r = l.getBoundingClientRect(); return { t: r.y, b: r.y + r.height, x: r.x }; })
      .filter(r => r.b - r.t > 2).sort((a, b2) => a.t - b2.t);
    let overlaps = 0;
    for (let i = 1; i < rects.length; i++) {
      const ov = Math.min(rects[i - 1].b, rects[i].b) - Math.max(rects[i - 1].t, rects[i].t);
      if (ov > (rects[i].b - rects[i].t) * 0.5) overlaps++;
    }
    return { nLines: lines.length, tops: lines.map(l => Math.round(parseFloat(l.style.top))).slice(0, 14), overlappingPairs: overlaps };
  });
  console.log('after :', JSON.stringify(after));
  await p.screenshot({ path: '/tmp/enter_live.png' });
  // Save and render.
  const saved = await p.evaluate(async () => {
    const bb = await window.__pdfJsonPageEditor.generatePdf();
    let s = ''; for (let i = 0; i < bb.length; i++) s += String.fromCharCode(bb[i]);
    return btoa(s);
  });
  await fs.writeFile('/tmp/enter_saved.pdf', Buffer.from(saved, 'base64'));
  console.log('saved bytes', Buffer.from(saved, 'base64').length);
} catch (e) { console.error('FATAL', e.message); }
finally { await b.close(); }
