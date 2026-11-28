const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

async function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForEnabled(page, selector, timeout = 30000) {
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel);
      return !!el && !el.disabled;
    },
    { timeout },
    selector
  );
}

async function dumpDetectorState(page, label) {
  const state = await page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll('.pdf-textbox-detector-box'));
    const labels = Array.from(document.querySelectorAll('.pdf-textbox-detector-label'));
    const textareas = Array.from(document.querySelectorAll('textarea'));
    const pages = Array.from(document.querySelectorAll('.page-container, .pdf-page, [data-page-number]'));
    const currentPage = window.__currentPageIndex != null ? Number(window.__currentPageIndex) + 1 : null;
    return {
      currentPage,
      boxCount: boxes.length,
      labelCount: labels.length,
      textareaCount: textareas.length,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      boxes: boxes.slice(0, 20).map((el, i) => ({
        i,
        text: (el.textContent || '').trim().slice(0, 120),
        left: el.style.left,
        top: el.style.top,
        width: el.style.width,
        height: el.style.height,
      })),
      labels: labels.slice(0, 20).map((el, i) => ({
        i,
        text: (el.textContent || '').trim().slice(0, 120),
        left: el.style.left,
        top: el.style.top,
      })),
      pagesFound: pages.length,
      pageMetrics: pages.slice(0, 5).map((el, i) => {
        const r = el.getBoundingClientRect();
        return { i, width: r.width, height: r.height, top: r.top };
      }),
    };
  });

  const outPath = `/tmp/${label.replace(/\s+/g, '-').toLowerCase()}.json`;
  fs.writeFileSync(outPath, JSON.stringify(state, null, 2));
  console.log(`\n=== ${label} ===`);
  console.log(`wrote ${outPath}`);
  console.log(JSON.stringify({
    currentPage: state.currentPage,
    boxCount: state.boxCount,
    labelCount: state.labelCount,
    textareaCount: state.textareaCount,
    boxes: state.boxes.slice(0, 6),
  }, null, 2));
}

async function main() {
  const pdfPath = process.argv[2];
  const pageNumber = Number(process.argv[3] || 1);
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    throw new Error(`PDF not found: ${pdfPath || '(missing)'}`);
  }

  const browser = await puppeteer.launch({
    headless: 'new',
    defaultViewport: { width: 1440, height: 2000, deviceScaleFactor: 1 },
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const page = await browser.newPage();
    page.on('console', (msg) => {
      const text = msg.text();
      if (
        text.includes('[TextboxAlign]') ||
        text.includes('Edit Mode') ||
        msg.type() === 'error'
      ) {
        console.log(`[browser:${msg.type()}] ${text}`);
      }
    });
    page.on('pageerror', (err) => {
      console.error('[pageerror]', err);
    });

    await page.goto('http://127.0.0.1:4173/index.html', { waitUntil: 'networkidle2', timeout: 120000 });
    await page.waitForSelector('#file', { timeout: 30000 });
    const fileInput = await page.$('#file');
    if (!fileInput) throw new Error('Could not find #file input');
    await fileInput.uploadFile(path.resolve(pdfPath));
    await waitForEnabled(page, '#pageSel', 120000);
    await wait(3000);

    await page.$eval('#pageJumpInput', (el, value) => {
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, pageNumber);
    await page.click('#pageJumpBtn');
    await wait(5000);

    await page.screenshot({ path: `/tmp/keypdf-page-${pageNumber}-before.png`, fullPage: true });
    await dumpDetectorState(page, 'before detector');

    await page.click('#textBoxDetectorBtn');
    await wait(3000);
    await page.screenshot({ path: `/tmp/keypdf-page-${pageNumber}-detector.png`, fullPage: true });
    await dumpDetectorState(page, 'after detector');

    await page.click('#editModeBtn');
    await wait(4000);
    await page.screenshot({ path: `/tmp/keypdf-page-${pageNumber}-edit.png`, fullPage: true });
    await dumpDetectorState(page, 'after edit mode');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
