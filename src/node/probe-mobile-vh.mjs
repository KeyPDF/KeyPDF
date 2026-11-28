// Mobile bar visibility probe after the 100vh->100dvh fix in final.html.
// Emulation note: puppeteer has no URL bar, so dvh==vh here — this run proves
// the fix causes NO regression; the on-device gain is by dvh semantics.
import puppeteer from 'puppeteer';

const url = 'http://localhost:8123/final.html';
const pdf = process.env.HOME + '/Downloads/EFTA00264371.pdf';
const results = [];
const ok = (name, pass, info = '') => { results.push([pass, name, info]); console.log((pass ? 'PASS' : 'FAIL') + ' ' + name + (info ? ' — ' + info : '')); };

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.emulate({
  viewport: { width: 412, height: 892, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true },
  userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 10 Pro XL) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36',
});
await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });

// .app must resolve dvh (== innerHeight in emulation) and the bar row must sit inside it
const sizing = await page.evaluate(() => {
  const app = document.querySelector('.app');
  const bar = document.querySelector('.mobile-actionbar');
  const b = bar ? bar.getBoundingClientRect() : null;
  return {
    appH: app ? app.getBoundingClientRect().height : -1,
    innerH: window.innerHeight,
    barShown: !!b && getComputedStyle(bar).display !== 'none' && b.height > 30,
    barBottom: b ? Math.round(b.bottom) : -1,
    barTop: b ? Math.round(b.top) : -1,
  };
});
ok('app height == innerHeight (dvh resolves)', Math.abs(sizing.appH - sizing.innerH) <= 1, `${sizing.appH} vs ${sizing.innerH}`);
ok('bar shown pre-doc', sizing.barShown);
ok('bar fully on-screen', sizing.barTop > 0 && sizing.barBottom <= sizing.innerH + 1, `top ${sizing.barTop} bottom ${sizing.barBottom} vh ${sizing.innerH}`);

// load a PDF and re-check with content present
const input = await page.$('#fileInput, input[type=file]');
await input.uploadFile(pdf);
await new Promise(r => setTimeout(r, 6000));
const after = await page.evaluate(() => {
  const bar = document.querySelector('.mobile-actionbar');
  const b = bar.getBoundingClientRect();
  const cats = bar.querySelector('[data-mob-row="cats"]');
  const cs = cats ? getComputedStyle(cats) : null;
  const pill = document.getElementById('mobPagePill');
  const pr = pill ? pill.getBoundingClientRect() : null;
  const pg = document.querySelector('.pdf-page');
  const pgr = pg ? pg.getBoundingClientRect() : null;
  return {
    barBottom: Math.round(b.bottom), barTop: Math.round(b.top), innerH: window.innerHeight,
    catsVisible: !!cs && cs.display !== 'none',
    pillOn: !!pr && pr.height > 10 && pr.bottom <= window.innerHeight,
    pageLeft: pgr ? Math.round(pgr.left) : -1, pageRight: pgr ? Math.round(pgr.right) : -1, vw: window.innerWidth,
  };
});
ok('doc loaded: bar still on-screen', after.barTop > 0 && after.barBottom <= after.innerH + 1, `top ${after.barTop} bottom ${after.barBottom}`);
ok('cats row visible', after.catsVisible);
ok('pill on-screen above bar', after.pillOn);
ok('page horizontally centered', after.pageLeft >= 0 && after.pageRight <= after.vw, `left ${after.pageLeft} right ${after.pageRight} vw ${after.vw}`);

// tap Edit category — bar must swap rows and stay put
await page.tap('.mobile-actionbar [data-mob-cat="edit"]').catch(async () => {
  await page.evaluate(() => document.querySelector('.mobile-actionbar [data-mob-cat="edit"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
});
await new Promise(r => setTimeout(r, 2500));
const edit = await page.evaluate(() => {
  const row = document.querySelector('.mob-row[data-mob-row="edit"]');
  const cs = row ? getComputedStyle(row) : null;
  const b = document.querySelector('.mobile-actionbar').getBoundingClientRect();
  return { editRow: !!cs && cs.display !== 'none', barBottom: Math.round(b.bottom), innerH: window.innerHeight, mode: !!window.__PDF_EDIT_MODE_ENABLED };
});
ok('edit row swapped in', edit.editRow);
ok('edit mode on', edit.mode);
ok('bar anchored after mode swap', edit.barBottom <= edit.innerH + 1, `bottom ${edit.barBottom}`);

await browser.close();
const fails = results.filter(r => !r[0]).length;
console.log(fails ? `\n${fails} FAILURES` : '\nALL PASS');
process.exit(fails ? 1 : 0);
