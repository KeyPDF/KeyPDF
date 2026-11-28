// Real-UI repro #2: EMPTY-PAGE (canvas-doc / welcome) flow.
// final.html with NO document -> "+ Empty Page" -> "+ Image / SVG" via native
// chooser -> click elsewhere -> watch whether the object survives.
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const HEADED = process.argv.includes('--headed');
const b = await puppeteer.launch({ headless: HEADED ? false : 'new', args: ['--no-sandbox', ...(HEADED ? ['--window-size=1400,1000'] : [])] });
const p = await b.newPage();
await p.setViewport({ width: 1300, height: 950, deviceScaleFactor: 2 });
p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 200)));

async function snap(tag) {
  await p.screenshot({ path: `/tmp/ui2_${tag}.png` });
  const st = await p.evaluate(() => {
    const w = document.querySelector('.json-edit-image-wrap:not(.locked)');
    const canvasDoc = typeof window.__keypdfHasCanvasDoc === 'function' && window.__keypdfHasCanvasDoc();
    if (!w) return { canvasDoc, wrap: null };
    const r = w.getBoundingClientRect();
    const cs = getComputedStyle(w);
    const topEl = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { canvasDoc, wrap: { connected: w.isConnected, z: cs.zIndex, rect: [r.x | 0, r.y | 0, r.width | 0, r.height | 0], top: topEl ? topEl.tagName + '.' + String(topEl.className).split(' ')[0] : null } };
  });
  console.log(tag, JSON.stringify(st));
}

try {
  await p.goto('http://127.0.0.1:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await p.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));

  // Landing page first: "Start using KeyPDF".
  const startBtn = await p.evaluateHandle(() => {
    const els = [...document.querySelectorAll('button, a')];
    return els.find(e => /start using/i.test(e.textContent || '') && e.offsetParent) || null;
  });
  if (startBtn && startBtn.asElement()) { await startBtn.asElement().click(); console.log('clicked Start using KeyPDF'); }
  await new Promise(r => setTimeout(r, 2000));
  await p.screenshot({ path: '/tmp/ui2_start.png' });

  // Click the real "+ Empty Page" button (welcome/no-document state).
  const emptyBtn = await p.evaluateHandle(() => {
    const els = [...document.querySelectorAll('button, .menu-item, [data-pdf-action]')];
    return els.find(e => /empty page/i.test(e.textContent || '') && e.offsetParent) || null;
  });
  if (emptyBtn && emptyBtn.asElement()) { await emptyBtn.asElement().click(); console.log('clicked + Empty Page'); }
  else console.log('NO empty-page button found');
  await new Promise(r => setTimeout(r, 2500));
  await snap('t0_after_empty_page');

  // Now the real "+ Image / SVG" (or mobile Image) button.
  let insBtn = await p.$('[data-kp-insert="image"]');
  const visible = insBtn ? await insBtn.evaluate(e => !!e.offsetParent) : false;
  if (!visible) {
    console.log('insert button hidden — calling __keypdfAddImage() (the UI wiring)');
    const [chooser] = await Promise.all([
      p.waitForFileChooser({ timeout: 10000 }),
      p.evaluate(() => window.__keypdfAddImage()),
    ]);
    await chooser.accept(['/home/tim/Downloads/crescent-moon-svgrepo-com.svg']);
  } else {
    const [chooser] = await Promise.all([
      p.waitForFileChooser({ timeout: 10000 }),
      insBtn.click(),
    ]);
    await chooser.accept(['/home/tim/Downloads/crescent-moon-svgrepo-com.svg']);
  }
  console.log('file chosen');
  await new Promise(r => setTimeout(r, 2000));
  await snap('t1_imported');

  // Click somewhere else on the page.
  const pg = await p.evaluate(() => {
    const el = document.querySelector('.json-edit-page, .canvas-doc-page, .pdf-page');
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  await p.mouse.click(pg.x + pg.w * 0.15, pg.y + pg.h * 0.15);
  await new Promise(r => setTimeout(r, 2000));
  await snap('t2_after_click');

  await p.mouse.click(pg.x - 80, pg.y + 300); // outside the page
  await new Promise(r => setTimeout(r, 2000));
  await snap('t3_after_outside_click');
  if (HEADED) await new Promise(r => setTimeout(r, 6000)); // leave it visible
} catch (e) { console.error('FATAL', e.message); }
finally { await b.close(); }
