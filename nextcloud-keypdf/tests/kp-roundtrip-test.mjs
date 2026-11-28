import puppeteer from 'puppeteer';
const BASE = 'https://keystock.keypdf.net';
const EDIT = BASE + '/apps/keypdf/edit?file=/keypdf-demo.pdf';

const browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', args: ['--no-sandbox','--disable-setuid-sandbox'] });
const page = await browser.newPage();

async function login() {
  await page.goto(BASE + '/login', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.type('#user', 'admin'); await page.type('#password', 'KeyPDFdemo2026');
  await Promise.all([ page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }), page.click('button[type=submit], #submit-wrapper button') ]);
}
async function openEditor() {
  await page.goto(EDIT, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('keypdf-editor#ed', { timeout: 20000 });
  for (let i=0;i<45;i++){ const s=await page.$eval('#kp-status',e=>e.textContent).catch(()=> ''); if(/Ready — edit/.test(s)) return true; if(/error|failed/i.test(s)) return false; await new Promise(r=>setTimeout(r,1000)); }
  return false;
}

await login();

// --- PASS 1: open, read page count, merge a page, save ---
console.log('open #1:', await openEditor());
const before = await page.evaluate(async () => {
  const kp = document.getElementById('ed');
  const pc = await kp.getPageCount();
  // fetch the same PDF from our Nextcloud endpoint and merge it -> +1 page
  const bytes = new Uint8Array(await fetch(document.getElementById('keypdf-app').dataset.fileUrl, {credentials:'include'}).then(r=>r.arrayBuffer()));
  await kp.merge(bytes);
  const pc2 = await kp.getPageCount();
  return { pcBefore: pc, pcAfterMerge: pc2 };
});
console.log('page counts:', JSON.stringify(before));

// Save via our button
await page.evaluate(() => document.getElementById('kp-save').click());
let s='';
for (let i=0;i<40;i++){ s=await page.$eval('#kp-status',e=>e.textContent).catch(()=> ''); if(/Saved to Nextcloud|Save (failed|error)/i.test(s)) break; await new Promise(r=>setTimeout(r,1000)); }
console.log('save status:', JSON.stringify(s));

// --- PASS 2: reopen fresh and confirm the extra page persisted ---
const reopened = await openEditor();
console.log('open #2:', reopened);
const after = await page.evaluate(async () => {
  const kp = document.getElementById('ed');
  return { pcReopened: await kp.getPageCount() };
});
console.log('reopened page count:', JSON.stringify(after));
console.log(after.pcReopened === before.pcAfterMerge ? '\n✅ EDIT PERSISTED THROUGH NEXTCLOUD (page count survived save+reopen)' : '\n❌ edit did not persist');

await browser.close();
