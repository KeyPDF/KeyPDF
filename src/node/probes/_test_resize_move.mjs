import puppeteer from 'puppeteer';
import fs from 'fs/promises';

const URL = 'http://127.0.0.1:8000/';
const pdf = '/home/tim/Downloads/0000070.pdf';
const logs = [];
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`[pageerror] ${e.message}`));
await page.setViewport({ width: 1400, height: 1800, deviceScaleFactor: 1 });

function approx(a, b, tol = 2) { return Math.abs(a - b) <= tol; }

try {
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const bytes = await fs.readFile(pdf);
  await page.evaluate(async (b64, fn) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, fn);
  }, bytes.toString('base64'), 'test.pdf');
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));

  await page.evaluate(() => window.__pdfSetEditModeActive(true));
  await page.waitForFunction(() => document.querySelectorAll('.json-edit-textbox').length > 0, { timeout: 20000 });
  await new Promise(r => setTimeout(r, 1500));

  // Add a fresh textbox at a known spot
  await page.evaluate(() => { window.__pdfJsonPageEditor.addTextBoxAt(120, 120); });
  await new Promise(r => setTimeout(r, 600));

  // Grab the freshly added box (last json-edit-textbox that says "New text")
  const boxSel = await page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll('.json-edit-textbox'));
    const b = boxes.reverse().find(x => /New text/.test(x.textContent || ''));
    if (!b) return null;
    b.setAttribute('data-testbox', '1');
    return true;
  });
  if (!boxSel) throw new Error('no fresh textbox found');

  const rectOf = () => page.evaluate(() => {
    const b = document.querySelector('[data-testbox="1"]');
    const r = b.getBoundingClientRect();
    return { left: r.left, top: r.top, w: r.width, h: r.height,
             editing: b.dataset.editing === '1', transform: b.style.transform || '' };
  });

  // hover to reveal grip
  async function hoverBox() {
    const r = await rectOf();
    await page.mouse.move(r.left + r.w / 2, r.top + r.h / 2);
    await new Promise(res => setTimeout(res, 150));
  }

  async function drag(x0, y0, x1, y1) {
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps);
      await new Promise(res => setTimeout(res, 12));
    }
    await page.mouse.up();
    await new Promise(res => setTimeout(res, 250));
  }

  const results = {};

  // 1. RIGHT EDGE -> width only
  await hoverBox();
  let r0 = await rectOf();
  await drag(r0.left + r0.w - 1, r0.top + r0.h / 2, r0.left + r0.w - 1 + 40, r0.top + r0.h / 2);
  let r1 = await rectOf();
  results.rightEdge = { dW: +(r1.w - r0.w).toFixed(1), dH: +(r1.h - r0.h).toFixed(1),
    dLeft: +(r1.left - r0.left).toFixed(1), pass: approx(r1.w - r0.w, 40, 6) && approx(r1.h, r0.h) && approx(r1.left, r0.left) };

  // 2. BOTTOM EDGE -> height only
  await hoverBox();
  r0 = await rectOf();
  await drag(r0.left + r0.w / 2, r0.top + r0.h - 1, r0.left + r0.w / 2, r0.top + r0.h - 1 + 30);
  r1 = await rectOf();
  results.bottomEdge = { dW: +(r1.w - r0.w).toFixed(1), dH: +(r1.h - r0.h).toFixed(1),
    pass: approx(r1.h - r0.h, 30, 6) && approx(r1.w, r0.w) };

  // 3. SE CORNER -> both
  await hoverBox();
  r0 = await rectOf();
  await drag(r0.left + r0.w - 1, r0.top + r0.h - 1, r0.left + r0.w - 1 + 25, r0.top + r0.h - 1 + 20);
  r1 = await rectOf();
  results.seCorner = { dW: +(r1.w - r0.w).toFixed(1), dH: +(r1.h - r0.h).toFixed(1),
    pass: approx(r1.w - r0.w, 25, 8) && approx(r1.h - r0.h, 20, 8) };

  // Blur the box so it leaves edit mode -> body drag moves.
  await page.evaluate(() => { const b = document.querySelector('[data-testbox="1"]'); if (b) b.blur(); document.body.focus(); });
  await new Promise(res => setTimeout(res, 300));
  // re-tag in case commit rebuilt the box
  await page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll('.json-edit-textbox'));
    const b = boxes.reverse().find(x => /New text/.test(x.textContent || ''));
    if (b) b.setAttribute('data-testbox', '1');
  });
  const editingNow = await page.evaluate(() => document.querySelector('[data-testbox="1"]').dataset.editing === '1');
  results.blurredBeforeMove = { editing: editingNow, pass: editingNow === false };

  // 4. BODY DRAG -> move (no size change)
  await hoverBox();
  r0 = await rectOf();
  await drag(r0.left + r0.w / 2, r0.top + r0.h / 2, r0.left + r0.w / 2 + 60, r0.top + r0.h / 2 + 45);
  r1 = await rectOf();
  results.bodyMove = { dLeft: +(r1.left - r0.left).toFixed(1), dTop: +(r1.top - r0.top).toFixed(1),
    dW: +(r1.w - r0.w).toFixed(1), dH: +(r1.h - r0.h).toFixed(1),
    pass: approx(r1.left - r0.left, 60, 8) && approx(r1.top - r0.top, 45, 8) && approx(r1.w, r0.w, 2) && approx(r1.h, r0.h, 2) };

  // 5. BODY CLICK -> enters edit
  r0 = await rectOf();
  await page.mouse.move(r0.left + r0.w / 2, r0.top + r0.h / 2);
  await page.mouse.down();
  await page.mouse.up();
  await new Promise(res => setTimeout(res, 250));
  r1 = await rectOf();
  results.bodyClickEdits = { editing: r1.editing, pass: r1.editing === true };

  console.log('RESULTS:\n' + JSON.stringify(results, null, 2));
  const allPass = Object.values(results).every(x => x.pass);
  console.log(allPass ? '\nALL PASS ✓' : '\nSOME FAILED ✗');
} catch (e) {
  console.error('FATAL', e.message);
  logs.slice(-20).forEach(l => console.error(l));
} finally {
  await browser.close();
}
