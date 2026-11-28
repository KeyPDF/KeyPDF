const path = require('path');
const puppeteer = require('puppeteer');

async function main() {
  const pdfPath = process.argv[2];
  if (!pdfPath) throw new Error('Usage: node scripts/test-pdf-open.js /path/to/file.pdf');

  const browser = await puppeteer.launch({
    headless: 'new',
    defaultViewport: { width: 1440, height: 1200, deviceScaleFactor: 1 },
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const page = await browser.newPage();
    page.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('[Encrypt]') || msg.type() === 'error') {
        console.log(`[browser:${msg.type()}] ${text}`);
      }
    });
    page.on('pageerror', (err) => {
      console.log(`[pageerror] ${err.message}`);
    });

    await page.goto('http://127.0.0.1:4173/index.html', { waitUntil: 'networkidle2', timeout: 120000 });
    await page.waitForSelector('#file', { timeout: 30000 });
    const input = await page.$('#file');
    await input.uploadFile(path.resolve(pdfPath));
    await page.waitForFunction(() => {
      const out = document.getElementById('out');
      return !!out && !!out.textContent && out.textContent.trim().length > 0;
    }, { timeout: 120000 });
    await new Promise((resolve) => setTimeout(resolve, 3000));

    const state = await page.evaluate(() => {
      const out = document.getElementById('out');
      const pageSel = document.getElementById('pageSel');
      const output = document.getElementById('outputContainer');
      return {
        outText: out ? out.textContent : '',
        pageCount: pageSel ? pageSel.options.length : 0,
        pageSelDisabled: pageSel ? !!pageSel.disabled : null,
        renderedPages: output ? output.children.length : 0,
      };
    });
    console.log(JSON.stringify(state, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
