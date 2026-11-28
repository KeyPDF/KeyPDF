const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();

  // Capture console with detailed filtering
  page.on('console', msg => {
    const text = msg.text();

    // Show font-related rendering messages
    if (text.includes('[FONT-DEBUG]') ||
        text.includes('activeTtf') ||
        text.includes('activeType1') ||
        text.includes('activeCff') ||
        text.includes('forceCanvasFallback') ||
        text.includes('hasEmbeddedFont') ||
        text.includes('standardFallback') ||
        text.includes('Rendering text string') ||
        text.includes('renderStringToken')) {
      console.log('[DEBUG]', text);
    }
  });

  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  console.log('Loading:', indexPath);
  await page.goto(indexPath, { waitUntil: 'networkidle0', timeout: 30000 });

  // Enable debug flags
  await page.evaluate(() => {
    window.__pdfDebugFonts = true;
    window.__pdfDebugText = true;
  });

  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  console.log('Loading PDF:', pdfPath);

  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  // Wait for rendering
  await new Promise(resolve => setTimeout(resolve, 5000));

  // Check font rendering paths
  const renderInfo = await page.evaluate(() => {
    // Access the last renderStringToken call info if available
    return {
      debugEnabled: window.__pdfDebugFonts || false,
      fontCacheSize: window.fontCache ? window.fontCache.size : 0
    };
  });

  console.log('\n=== RENDER INFO ===');
  console.log(JSON.stringify(renderInfo, null, 2));

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
