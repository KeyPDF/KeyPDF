const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox']
  });

  const page = await browser.newPage();

  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  await page.goto(indexPath, { waitUntil: 'networkidle0' });

  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  await new Promise(resolve => setTimeout(resolve, 5000));

  //Check fonts map structure
  const fontsMapStructure = await page.evaluate(() => {
    if (typeof window.buildFontMapFromCache !== 'function') {
      return { error: 'buildFontMapFromCache not found' };
    }

    const cache = window.fontCache;
    if (!cache) {
      return { error: 'fontCache not found' };
    }

    const fonts = window.buildFontMapFromCache(cache);

    const result = {
      fontKeys: Object.keys(fonts),
      entries: {}
    };

    for (const [key, entry] of Object.entries(fonts)) {
      result.entries[key] = {
        hasPdf: !!entry.pdf,
        hasTtf: !!(entry.ttf && typeof entry.ttf === 'object'),
        hasType1: !!(entry.type1 && typeof entry.type1 === 'object'),
        hasCff: !!(entry.cff && typeof entry.cff === 'object'),
        hasFontSources: !!entry._fontSources,
        fontSources: entry._fontSources || null,
        ttfType: entry.ttf ? entry.ttf.constructor.name : null,
        type1Type: entry.type1 ? entry.type1.constructor.name : null,
        cffType: entry.cff ? entry.cff.constructor.name : null,
        pdfStandardFallback: entry.pdf ? entry.pdf.standardFallback : null,
        pdfBaseFont: entry.pdf ? entry.pdf.baseFont : null,
        pdfName: entry.pdf ? entry.pdf.name : null
      };
    }

    return result;
  });

  console.log('=== FONTS MAP STRUCTURE ===');
  console.log(JSON.stringify(fontsMapStructure, null, 2));

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
