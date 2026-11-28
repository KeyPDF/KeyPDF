const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 1600 });

  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  await page.goto(indexPath, { waitUntil: 'networkidle0' });

  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  await new Promise(resolve => setTimeout(resolve, 5000));

  const outDir = path.join(__dirname, '..', 'tmp-debug');
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  // Take screenshot WITH text overlay
  await page.screenshot({
    path: path.join(outDir, 'with-overlay.png'),
    clip: { x: 0, y: 0, width: 800, height: 600 }
  });

  // Hide all text layers
  await page.evaluate(() => {
    const textElements = document.querySelectorAll('[class*="text"], [class*="overlay"], div, span');
    textElements.forEach(el => {
      const style = window.getComputedStyle(el);
      if (style.fontFamily && style.fontFamily.includes('Inter')) {
        el.style.display = 'none';
      }
    });
  });

  // Take screenshot WITHOUT text overlay (canvas only)
  await page.screenshot({
    path: path.join(outDir, 'canvas-only.png'),
    clip: { x: 0, y: 0, width: 800, height: 600 }
  });

  console.log(`✓ Screenshots saved to ${outDir}/`);
  console.log('  - with-overlay.png: Full rendering with text layers');
  console.log('  - canvas-only.png: Canvas only (no Inter font elements)');
  console.log('\nCompare these images to see if the canvas is rendering correctly.');

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
