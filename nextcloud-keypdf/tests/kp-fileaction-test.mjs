import puppeteer from 'puppeteer';
const BASE = 'https://keystock.keypdf.net';
const browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', args: ['--no-sandbox','--disable-setuid-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 900 });

await page.goto(BASE + '/login', { waitUntil: 'networkidle2', timeout: 60000 });
await page.type('#user', 'admin');
await page.type('#password', 'KeyPDFdemo2026');
await Promise.all([ page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }), page.click('button[type=submit], #submit-wrapper button') ]);

await page.goto(BASE + '/apps/files/', { waitUntil: 'networkidle2', timeout: 60000 });
await new Promise(r => setTimeout(r, 4000));

// Is the legacy file action registered?
const reg = await page.evaluate(() => {
  const out = { hasOCAFiles: !!(window.OCA && OCA.Files), hasFileActions: !!(window.OCA && OCA.Files && OCA.Files.fileActions), keypdf: false, names: [] };
  try {
    const fa = OCA.Files.fileActions;
    const actions = fa.actions && fa.actions['application/pdf'] ? Object.keys(fa.actions['application/pdf']) : [];
    out.names = actions;
    out.keypdf = actions.includes('keypdfEdit');
    out.default = fa.defaults ? fa.defaults['application/pdf'] : null;
  } catch (e) { out.err = e.message; }
  return out;
});
console.log('file action registration:', JSON.stringify(reg, null, 2));

// Try to actually open the row menu and look for "Edit with KeyPDF"
const menuText = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('[data-cy-files-list-row-name], tr[data-file], .files-list__row')];
  return { rowCount: rows.length, sample: rows.slice(0,5).map(r => (r.getAttribute('data-file')||r.textContent||'').trim().slice(0,30)) };
});
console.log('files list:', JSON.stringify(menuText));

await page.screenshot({ path: '/tmp/kp-files.png' });

// Directly navigate to editor and screenshot it rendered
await page.goto(BASE + '/apps/keypdf/edit?file=/keypdf-demo.pdf', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForSelector('keypdf-editor#ed', { timeout: 20000 });
for (let i=0;i<40;i++){ const s=await page.$eval('#kp-status',e=>e.textContent).catch(()=> ''); if(/Ready — edit/.test(s)) break; await new Promise(r=>setTimeout(r,1000)); }
await new Promise(r => setTimeout(r, 3000));
await page.screenshot({ path: '/tmp/kp-editor-full.png' });
console.log('editor screenshot saved');
await browser.close();
