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

  // Check font cache entry structure
  const fontStructure = await page.evaluate(() => {
    const cache = window.fontCache;
    if (!cache) return null;

    const result = [];
    for (const [key, entry] of cache.entries()) {
      result.push({
        key,
        hasBytes: {
          ttfBytes: entry.ttfBytes instanceof Uint8Array,
          type1Bytes: entry.type1Bytes instanceof Uint8Array,
          cffBytes: entry.cffBytes instanceof Uint8Array
        },
        hasParsedFonts: {
          ttf: !!(entry.ttf && typeof entry.ttf === 'object'),
          type1: !!(entry.type1 && typeof entry.type1 === 'object'),
          cff: !!(entry.cff && typeof entry.cff === 'object')
        },
        ttfType: entry.ttf ? entry.ttf.constructor.name : null,
        type1Type: entry.type1 ? entry.type1.constructor.name : null,
        cffType: entry.cff ? entry.cff.constructor.name : null,
        hasFontSources: !!entry._fontSources,
        fontSourcesContent: entry._fontSources ? {
          ttf: !!entry._fontSources.ttf,
          type1: !!entry._fontSources.type1,
          cff: !!entry._fontSources.cff
        } : null,
        pdf: {
          exists: !!entry.pdf,
          standardFallback: entry.pdf ? entry.pdf.standardFallback : null
        }
      });
    }
    return result;
  });

  console.log('=== FONT CACHE ENTRY STRUCTURE ===');
  console.log(JSON.stringify(fontStructure, null, 2));

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
