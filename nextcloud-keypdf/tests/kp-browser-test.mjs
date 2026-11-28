import puppeteer from 'puppeteer';

const BASE = 'https://keystock.keypdf.net';
const EDIT = BASE + '/apps/keypdf/edit?file=/keypdf-demo.pdf';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/chromium',
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox'],
});

const page = await browser.newPage();
const notes = [];
page.on('console', m => { const t = m.text(); if (/keypdf|csp|blocked|error|refused|denied/i.test(t)) notes.push('console: ' + t); });
page.on('pageerror', e => notes.push('PAGEERROR: ' + e.message));
page.on('requestfailed', r => { const u = r.url(); if (/keypdf\.net|firestore|apps\/keypdf/.test(u)) notes.push('REQ FAIL ' + u + ' :: ' + (r.failure()?.errorText)); });
page.on('response', r => { const u = r.url(); if (/keypdf\.net\/embed|firestore\.googleapis/.test(u)) notes.push('resp ' + r.status() + ' ' + u); });

// 1) Login
await page.goto(BASE + '/login', { waitUntil: 'networkidle2', timeout: 60000 });
await page.type('#user', 'admin');
await page.type('#password', 'KeyPDFdemo2026');
await Promise.all([
  page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
  page.click('button[type=submit], input[type=submit], #submit-wrapper button'),
]);
console.log('after login URL:', page.url());

// 2) Open editor
await page.goto(EDIT, { waitUntil: 'domcontentloaded', timeout: 60000 });
// wait for keypdf-editor element
await page.waitForSelector('keypdf-editor#ed', { timeout: 20000 });

// 3) Instrument events on the element
await page.evaluate(() => {
  window.__kp = { events: [] };
  const kp = document.getElementById('ed');
  ['keypdf-ready','keypdf-loaded','keypdf-error','keypdf-saved','keypdf-delivered','keypdf-state'].forEach(ev => {
    kp.addEventListener(ev, e => {
      window.__kp.events.push({ ev, detail: (() => { try { const d = e.detail||{}; return { keys:Object.keys(d), message:d.message, size:d.size, hasBlob: !!d.blob }; } catch(_) { return null; } })() });
    });
  });
});

// 4) Poll status text + events up to 45s
let status = '', outcome = 'timeout';
for (let i = 0; i < 45; i++) {
  status = await page.$eval('#kp-status', el => el.textContent).catch(() => '');
  const evs = await page.evaluate(() => window.__kp.events.map(e => e.ev));
  if (/Ready — edit/.test(status)) { outcome = 'loaded'; break; }
  if (/KeyPDF error|failed to start|Could not load/i.test(status)) { outcome = 'blocked_or_error'; break; }
  if (evs.includes('keypdf-error')) { outcome = 'keypdf-error-event'; break; }
  await new Promise(r => setTimeout(r, 1000));
}

const events = await page.evaluate(() => window.__kp.events);
const iframeSrc = await page.$eval('keypdf-editor#ed', el => {
  const f = el.shadowRoot ? el.shadowRoot.querySelector('iframe') : el.querySelector('iframe');
  return f ? f.src : '(no iframe found)';
}).catch(e => '(err ' + e.message + ')');

console.log('\n=== OUTCOME:', outcome, '===');
console.log('status text:', JSON.stringify(status));
console.log('iframe src :', iframeSrc);
console.log('events     :', JSON.stringify(events));
console.log('--- notes ---'); notes.slice(0, 40).forEach(n => console.log(n));

// 5) If loaded: (a) capture programmatic save() return, (b) drive the real Save button.
if (outcome === 'loaded') {
  // (a) programmatic save() — what does it return? does keypdf-saved fire?
  const saveRes = await page.evaluate(async () => {
    const kp = document.getElementById('ed');
    const out = {};
    try {
      const before = window.__kp.events.length;
      const ret = await kp.save();
      out.saveReturn = (ret instanceof Blob)
        ? { isBlob: true, size: ret.size, type: ret.type }
        : (ret == null ? 'null/undefined' : { ctor: ret?.constructor?.name, keys: Object.keys(ret || {}) });
      await new Promise(r => setTimeout(r, 4000));
      out.newEvents = window.__kp.events.slice(before).map(e => e.ev);
      out.savedEvent = window.__kp.events.find(e => e.ev === 'keypdf-saved') || null;
      out.status = document.getElementById('kp-status').textContent;
    } catch (e) { out.error = e.message; }
    return out;
  });
  console.log('\n=== programmatic save() test ===');
  console.log(JSON.stringify(saveRes, null, 2));

  // (b) THE REAL INTEGRATION PATH: click our "Save to Nextcloud" button and
  //     confirm the edited PDF is written back through our app endpoint.
  const btnState = await page.evaluate(() => {
    const b = document.getElementById('kp-save');
    return b ? { exists: true, disabled: b.disabled, text: b.textContent } : { exists: false };
  });
  console.log('\n=== "Save to Nextcloud" button test ===');
  console.log('button state:', JSON.stringify(btnState));
  await page.evaluate(() => document.getElementById('kp-save').click());
  let saveStatus = '';
  for (let i = 0; i < 30; i++) {
    saveStatus = await page.$eval('#kp-status', el => el.textContent).catch(() => '');
    if (/Saved to Nextcloud|Save (failed|error)|HTTP/i.test(saveStatus)) break;
    if (i % 3 === 0) console.log('  ...status:', JSON.stringify(saveStatus));
    await new Promise(r => setTimeout(r, 1000));
  }
  console.log('final status:', JSON.stringify(saveStatus));
  console.log('--- notes (errors) ---');
  notes.filter(n => /PAGEERROR|REQ FAIL|apps\/keypdf/.test(n)).slice(0, 20).forEach(n => console.log(n));
}

await page.screenshot({ path: '/tmp/kp-editor.png', fullPage: false }).catch(()=>{});
await browser.close();
