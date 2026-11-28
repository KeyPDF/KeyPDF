// Repro probe for the 2026-07-12 live-site reports (desktop):
//  1. fit-width / fit-height shifts the page right
//  2. "+ Empty Page" -> blank page -> "+ Text" insert dead (c(...).style null)
//  3. thumbnail rail (#pageThumbs): scrolling doesn't render thumbs
// Runs against the for-host build (same bytes as keypdf.net). BROWSER=firefox
// switches engine (user is on Firefox).
import puppeteer from 'puppeteer';

const product = process.env.BROWSER === 'firefox' ? 'firefox' : 'chrome';
const url = 'http://localhost:8125/index.html';
const pdf = process.env.PDF || process.env.HOME + '/Downloads/pub2007020.pdf';
const results = [];
const ok = (name, pass, info = '') => { results.push([pass, name]); console.log((pass ? 'PASS' : 'FAIL') + ' ' + name + (info ? ' — ' + info : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  headless: true, browser: product,
  ...(product === 'firefox' ? { executablePath: '/usr/bin/firefox' } : { args: ['--no-sandbox'] }),
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
page.on('dialog', (d) => d.accept());
await page.goto(url, { waitUntil: 'networkidle2', timeout: 90000 });

const input = await page.$('input[type=file]');
await input.uploadFile(pdf);
await sleep(7000);

// ── 1. fit-width / fit-height centering
async function pageGeom() {
  return page.evaluate(() => {
    const wrap = document.getElementById('viewportWrapper');
    const pg = document.querySelector('.pdf-page');
    if (!wrap || !pg) return null;
    const w = wrap.getBoundingClientRect(), p = pg.getBoundingClientRect();
    return { wl: Math.round(w.left), wr: Math.round(w.right), pl: Math.round(p.left), pr: Math.round(p.right), sl: wrap.scrollLeft };
  });
}
for (const mode of ['fit-width', 'fit-height']) {
  await page.evaluate((m) => document.querySelector(`.view-btn[data-pdf-action="${m}"]`)?.click(), mode);
  await sleep(1200);
  const g = await pageGeom();
  const leftGap = g.pl - g.wl, rightGap = g.wr - g.pr;
  const centered = Math.abs(leftGap - rightGap) <= Math.max(30, 0.08 * (g.wr - g.wl));
  ok(`${mode}: page centered`, !!g && centered, JSON.stringify({ leftGap, rightGap, sl: g.sl }));
}

// ── 3. thumbnail rail (#pageThumbs) renders while scrolling
const railInfo = await page.evaluate(async () => {
  const rail = document.getElementById('pageThumbs');
  if (!rail) return { found: false };
  // find the scrollable ancestor
  let sp = rail;
  while (sp && sp !== document.body && sp.scrollHeight <= sp.clientHeight + 4) sp = sp.parentElement;
  const drawn = () => [...rail.querySelectorAll('canvas')].filter((c) => {
    if (!c.width || !c.height) return false;
    try { const d = c.getContext('2d').getImageData(0, 0, Math.min(24, c.width), Math.min(24, c.height)).data;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250)) return true; } catch { return false; }
    return false;
  }).length;
  const before = drawn();
  const scroller = sp && sp !== document.body ? sp : rail;
  scroller.scrollTop = scroller.scrollHeight * 0.6;
  scroller.dispatchEvent(new Event('scroll'));
  await new Promise((r) => setTimeout(r, 6000));
  const after = drawn();
  return { found: true, scroller: scroller.id || scroller.className, before, after, total: rail.querySelectorAll('canvas,img,.thumb,[data-thumb-page]').length };
});
ok('rail: thumbs render after scroll', railInfo.found && (railInfo.after > 0), JSON.stringify(railInfo));

// ── 2. "+ Empty Page" -> insert text
await page.evaluate(() => document.querySelector('[data-pdf-action="new-empty-page"]')?.click());
await sleep(3000);
const afterEmpty = await page.evaluate(() => ({
  pages: document.querySelectorAll('.pdf-page').length,
}));
console.log('after + Empty Page:', JSON.stringify(afterEmpty), 'errors so far:', pageErrors.length);
// scroll to the new last page
await page.evaluate(() => {
  const pages = document.querySelectorAll('.pdf-page');
  pages[pages.length - 1]?.scrollIntoView();
});
await sleep(2000);
// enter edit mode, then insert a text box and click the blank page to place it
await page.evaluate(() => (window.__pdfToggleEditMode || window.__keypdfToggleCanvasEditMode || (() => {}))());
await sleep(4000);
await page.evaluate(() => document.querySelector('.view-btn[data-kp-insert="text"]')?.click());
await sleep(600);
const clickPt = await page.evaluate(() => {
  const pages = document.querySelectorAll('.pdf-page');
  const r = pages[pages.length - 1].getBoundingClientRect();
  return { x: r.left + r.width / 2, y: Math.max(0, Math.min(window.innerHeight - 10, r.top + r.height / 2)) };
});
await page.mouse.click(clickPt.x, clickPt.y);
await sleep(2500);
const inserted = await page.evaluate(() => ({
  editMode: !!window.__PDF_EDIT_MODE_ENABLED,
  editable: document.querySelectorAll('[contenteditable="true"], [contenteditable="plaintext-only"]').length,
}));
ok('blank page: insert text works', inserted.editable > 0, JSON.stringify(inserted));

console.log('\npage errors:', pageErrors.length ? '\n  ' + pageErrors.join('\n  ') : 'none');
await browser.close();
const fails = results.filter((r) => !r[0]).length;
console.log(fails ? `${fails} FAILURES` : 'ALL PASS');
