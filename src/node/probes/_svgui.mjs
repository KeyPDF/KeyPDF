// REAL-UI SVG import repro: headed browser on the user's display, final.html,
// real Edit + "+ Image / SVG" button clicks, real native file chooser.
// Watches the imported object over time, clicks elsewhere, and pixel-samples
// the page screenshot to decide visibility (not just DOM state).
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const HEADED = process.argv.includes('--headed');
const PAGEURL = 'http://127.0.0.1:8000/final.html';
const b = await puppeteer.launch({
  headless: HEADED ? false : 'new',
  args: ['--no-sandbox', ...(HEADED ? ['--window-size=1400,1000'] : [])],
});
const p = await b.newPage();
await p.setViewport({ width: 1300, height: 950, deviceScaleFactor: 2 });
p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 200)));
const pdf = await fs.readFile('/home/tim/Downloads/untitled-12.pdf');

// Ink check: crop the page-area screenshot and count non-white pixels.
async function pageInk(tag) {
  const box = await p.evaluate(() => {
    const el = document.querySelector('.json-edit-page, .pdf-page');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  if (!box) { console.log(tag, 'NO PAGE'); return -1; }
  const shot = await p.screenshot({ clip: { x: box.x, y: box.y, width: box.w, height: box.h } });
  await fs.writeFile(`/tmp/ui_${tag}.png`, shot);
  const ink = await p.evaluate(async (b64) => {
    const img = new Image();
    await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = 'data:image/png;base64,' + b64; });
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const cx = c.getContext('2d'); cx.drawImage(img, 0, 0);
    const d = cx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) n++;
    return Math.round(n / (d.length / 4) * 10000) / 100;
  }, Buffer.from(shot).toString('base64'));
  console.log(tag, 'ink%', ink);
  return ink;
}

try {
  await p.goto(PAGEURL, { waitUntil: 'networkidle2', timeout: 60000 });
  await p.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const ver = await p.evaluate(() => window.__svgToPdfVectorVersion || 'MISSING');
  console.log('converter version:', ver);
  await p.evaluate(async (b64) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, 'untitled-12.pdf');
  }, pdf.toString('base64'));
  await p.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));

  // REAL edit-mode entry: click the Edit button in the right rail.
  const editBtn = await p.evaluateHandle(() => {
    const els = [...document.querySelectorAll('button, .side-tool, [data-pdf-action]')];
    return els.find(e => /^\s*Edit\s*$/i.test(e.textContent || '') && e.offsetParent) || null;
  });
  if (editBtn && editBtn.asElement()) { await editBtn.asElement().click(); console.log('clicked real Edit button'); }
  else { await p.evaluate(() => window.__pdfSetEditModeActive(true)); console.log('fallback: API edit entry'); }
  await p.waitForFunction(() => window.__pdfJsonPageEditor?.hasModel?.(), { timeout: 30000 });
  await new Promise(r => setTimeout(r, 1500));

  // REAL "+ Image / SVG" click with the native file chooser.
  const [chooser] = await Promise.all([
    p.waitForFileChooser({ timeout: 10000 }),
    p.click('[data-kp-insert="image"]'),
  ]);
  await chooser.accept(['/home/tim/Downloads/crescent-moon-svgrepo-com.svg']);
  console.log('file chosen via native chooser');
  await new Promise(r => setTimeout(r, 1200));
  await pageInk('t1_after_upload');

  // Wait — does it vanish on its own?
  await new Promise(r => setTimeout(r, 2500));
  await pageInk('t2_after_wait');

  // Click somewhere else on the page (deselect).
  const pg = await p.evaluate(() => {
    const r = document.querySelector('.json-edit-page, .pdf-page').getBoundingClientRect();
    return { x: r.x, y: r.y };
  });
  await p.mouse.click(pg.x + 50, pg.y + 50);
  await new Promise(r => setTimeout(r, 1000));
  await pageInk('t3_after_click_page');

  // Click OUTSIDE the page (gray area).
  await p.mouse.click(pg.x - 80, pg.y + 400);
  await new Promise(r => setTimeout(r, 1000));
  await pageInk('t4_after_click_outside');

  const wrapState = await p.evaluate(() => {
    const w = document.querySelector('.json-edit-image-wrap:not(.locked)');
    if (!w) return 'NO WRAP';
    const r = w.getBoundingClientRect();
    const cs = getComputedStyle(w);
    return { connected: w.isConnected, z: cs.zIndex, disp: cs.display, vis: cs.visibility, op: cs.opacity, rect: [r.x | 0, r.y | 0, r.width | 0, r.height | 0], holder: !!w.querySelector('.json-edit-vector-holder') };
  });
  console.log('wrap:', JSON.stringify(wrapState));
} catch (e) { console.error('FATAL', e.message); }
finally { await b.close(); }
