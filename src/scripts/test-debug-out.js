const path = require('path');
const puppeteer = require('puppeteer');
const PDF = process.argv[2] || '/home/tim/Downloads/Simple text to edit.pdf';

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', defaultViewport: { width: 1600, height: 1200 }, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('[pageerror]', e.message));
  page.on('console', m => { if (m.type() === 'error') console.log('[err]', m.text()); });
  await page.goto('http://127.0.0.1:2002/debug.html', { waitUntil: 'networkidle2', timeout: 90000 });
  await page.waitForSelector('#file');
  const input = await page.$('#file');
  await input.uploadFile(path.resolve(PDF));
  // Wait until $out is no longer "Parsing…"
  const finalText = await page.waitForFunction(() => {
    const o = document.getElementById('out');
    if (!o) return false;
    const t = (o.textContent || '').trim();
    return t && t !== 'Parsing…' && !t.startsWith('Decrypting') && t !== 'Pick a PDF file…' && t !== 'Pick a PDF file...' ? t.slice(0, 200) : false;
  }, { timeout: 30000 }).then(h => h.jsonValue()).catch(() => null);
  console.log('[out first 200 chars]', finalText);
  // Also confirm outputContainer has pages.
  const containerInfo = await page.evaluate(() => {
    const c = document.getElementById('outputContainer');
    return { children: c ? c.children.length : 0, firstClass: c && c.firstChild && c.firstChild.className };
  });
  console.log('[outputContainer]', containerInfo);
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
