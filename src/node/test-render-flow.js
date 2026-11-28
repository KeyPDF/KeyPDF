const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox']
  });

  const page = await browser.newPage();

  // Intercept renderStringToken calls
  await page.evaluateOnNewDocument(() => {
    const originalRenderStringToken = window.renderStringToken;
    let callCount = 0;

    window.renderStringToken = function(token, ctx, fontEntry, ...args) {
      if (callCount < 5) { // Log first 5 calls only
        console.log('[RENDER-FLOW]', JSON.stringify({
          call: ++callCount,
          hasFontEntry: !!fontEntry,
          fontEntryKeys: fontEntry ? Object.keys(fontEntry) : null,
          hasPdf: !!(fontEntry && fontEntry.pdf),
          hasTtf: !!(fontEntry && fontEntry.ttf),
          hasType1: !!(fontEntry && fontEntry.type1),
          hasCff: !!(fontEntry && fontEntry.cff),
          hasFontSources: !!(fontEntry && fontEntry._fontSources),
          fontSources: fontEntry && fontEntry._fontSources || null,
          ttfType: fontEntry && fontEntry.ttf ? fontEntry.ttf.constructor.name : null,
          pdfStandardFallback: fontEntry && fontEntry.pdf && fontEntry.pdf.standardFallback
        }, null, 2));
      }

      return originalRenderStringToken?.apply(this, arguments) || 0;
    };
  });

  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  await page.goto(indexPath, { waitUntil: 'networkidle0' });

  // Capture console
  page.on('console', msg => {
    const text = msg.text();
    if (text.includes('[RENDER-FLOW]')) {
      console.log(text);
    }
  });

  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  await new Promise(resolve => setTimeout(resolve, 5000));

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
