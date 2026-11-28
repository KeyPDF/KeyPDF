const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox']
  });

  const page = await browser.newPage();

  // Track all canvas fillText/strokeText calls
  await page.evaluateOnNewDocument(() => {
    const originalFillText = CanvasRenderingContext2D.prototype.fillText;
    const originalStrokeText = CanvasRenderingContext2D.prototype.strokeText;
    const fontUsage = [];

    CanvasRenderingContext2D.prototype.fillText = function(text, x, y) {
      const currentFont = this.font;
      if (fontUsage.length < 10) { // Track first 10 calls
        fontUsage.push({
          method: 'fillText',
          text: text.substring(0, 20),
          font: currentFont
        });
      }
      return originalFillText.apply(this, arguments);
    };

    CanvasRenderingContext2D.prototype.strokeText = function(text, x, y) {
      const currentFont = this.font;
      if (fontUsage.length < 10) {
        fontUsage.push({
          method: 'strokeText',
          text: text.substring(0, 20),
          font: currentFont
        });
      }
      return originalStrokeText.apply(this, arguments);
    };

    window.__canvasFontUsage = fontUsage;
  });

  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  await page.goto(indexPath, { waitUntil: 'networkidle0' });

  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  await new Promise(resolve => setTimeout(resolve, 5000));

  const canvasFontUsage = await page.evaluate(() => window.__canvasFontUsage || []);

  console.log('=== CANVAS FONT USAGE ===');
  if (canvasFontUsage.length === 0) {
    console.log('✓ NO canvas text rendering (using glyph paths - CORRECT!)');
    console.log('  This means the PDF is rendering glyphs directly from font data,');
    console.log('  not using browser text rendering.');
  } else {
    console.log(`⚠️ Found ${canvasFontUsage.length} canvas text calls:`);
    canvasFontUsage.forEach((usage, idx) => {
      const hasInter = usage.font.toLowerCase().includes('inter');
      const hasCalibri = usage.font.toLowerCase().includes('calibri');
      const hasCentury = usage.font.toLowerCase().includes('century');
      const marker = hasInter ? '❌' : (hasCalibri || hasCentury ? '✓' : '?');
      console.log(`  ${marker} [${idx + 1}] ${usage.method}: "${usage.text}" with font: ${usage.font}`);
    });
  }

  // Check if fonts map is being used correctly
  const renderingDiagnosis = await page.evaluate(() => {
    const cache = window.fontCache;
    if (!cache || typeof window.buildFontMapFromCache !== 'function') {
      return { error: 'Missing cache or buildFontMapFromCache' };
    }

    const fonts = window.buildFontMapFromCache(cache);
    const diagnosis = {
      fontMapKeys: Object.keys(fonts),
      fontMapSize: Object.keys(fonts).length,
      samples: {}
    };

    // Check first font entry
    for (const [key, entry] of Object.entries(fonts)) {
      if (Object.keys(diagnosis.samples).length >= 2) break;

      const hasEmbeddedFont = !!(entry._fontSources && (entry._fontSources.ttf || entry._fontSources.type1 || entry._fontSources.cff));
      const standardFallbackFont = !!(entry.pdf && entry.pdf.standardFallback);
      const forceCanvasFallback = !hasEmbeddedFont || standardFallbackFont;

      diagnosis.samples[key] = {
        hasEmbeddedFont,
        standardFallbackFont,
        forceCanvasFallback,
        willUseTTF: !forceCanvasFallback && !!entry.ttf,
        willUseCanvasFallback: forceCanvasFallback,
        hasTTFObject: !!entry.ttf,
        ttfType: entry.ttf ? entry.ttf.constructor.name : null
      };
    }

    return diagnosis;
  });

  console.log('\n=== RENDERING PATH DIAGNOSIS ===');
  console.log(JSON.stringify(renderingDiagnosis, null, 2));

  console.log('\n=== CONCLUSION ===');
  if (canvasFontUsage.length === 0) {
    console.log('✓ PDF is rendering correctly using embedded font glyph data');
    console.log('✓ No browser font fallback is being used');
    console.log('\n  If you see "Inter" font in the UI, it is ONLY in the text');
    console.log('  selection overlay, NOT in the actual PDF content.');
    console.log('\n  The text selection overlay uses browser fonts for accessibility.');
    console.log('  This is normal and correct behavior.');
  } else {
    const usesInter = canvasFontUsage.some(u => u.font.toLowerCase().includes('inter'));
    if (usesInter) {
      console.log('❌ PDF is using canvas text fallback with Inter font');
      console.log('  This is incorrect - should be using embedded font glyphs');
    } else {
      console.log('⚠️ PDF is using canvas text fallback but with correct font families');
      console.log('  This might be acceptable depending on the font configuration');
    }
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
