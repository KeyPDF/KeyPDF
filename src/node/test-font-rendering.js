const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();

  // Capture all console messages
  const consoleMessages = [];
  page.on('console', msg => {
    const text = msg.text();
    consoleMessages.push(text);

    // Print font-related messages
    if (text.includes('font') ||
        text.includes('Font') ||
        text.includes('CSS') ||
        text.includes('ttfBytes') ||
        text.includes('Calibri') ||
        text.includes('Century')) {
      console.log('[CONSOLE]', text);
    }
  });

  // Navigate to index.html
  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  console.log('Loading:', indexPath);
  await page.goto(indexPath, { waitUntil: 'networkidle0', timeout: 30000 });

  // Load PDF file
  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  console.log('Loading PDF:', pdfPath);

  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  // Wait for PDF to load and process
  await new Promise(resolve => setTimeout(resolve, 5000));

  // Check what fonts are actually loaded
  const loadedFonts = await page.evaluate(() => {
    const fonts = [];
    if (document.fonts && document.fonts.values) {
      for (const font of document.fonts.values()) {
        fonts.push({
          family: font.family,
          status: font.status,
          weight: font.weight,
          style: font.style
        });
      }
    }
    return fonts;
  });

  console.log('\n=== LOADED FONTS ===');
  loadedFonts.forEach(f => {
    if (f.family.includes('Calibri') ||
        f.family.includes('Century') ||
        f.family.includes('TT')) {
      console.log(`✓ ${f.family} (${f.status}) - weight: ${f.weight}, style: ${f.style}`);
    }
  });

  // Check if font CSS was installed
  const fontCssCheck = await page.evaluate(() => {
    const styles = Array.from(document.styleSheets);
    const fontRules = [];
    for (const sheet of styles) {
      try {
        const rules = Array.from(sheet.cssRules || []);
        for (const rule of rules) {
          if (rule.cssText && rule.cssText.includes('@font-face')) {
            fontRules.push(rule.cssText);
          }
        }
      } catch (e) {}
    }
    return fontRules;
  });

  console.log('\n=== FONT-FACE RULES ===');
  if (fontCssCheck.length > 0) {
    console.log(`Found ${fontCssCheck.length} @font-face rules`);
    fontCssCheck.slice(0, 5).forEach(rule => console.log(rule.substring(0, 100) + '...'));
  } else {
    console.log('❌ No @font-face rules found');
  }

  // Check font cache
  const fontCacheCheck = await page.evaluate(() => {
    if (!window.__pdfGetFontCache) return null;
    try {
      const cache = window.__pdfGetFontCache();
      const entries = [];
      if (cache instanceof Map) {
        for (const [key, value] of cache.entries()) {
          entries.push({
            key,
            hasBytes: !!(value.ttfBytes instanceof Uint8Array && value.ttfBytes.length > 0),
            bytesLength: value.ttfBytes ? value.ttfBytes.length : 0,
            name: value.name,
            baseFont: value.baseFont
          });
        }
      }
      return entries;
    } catch (e) {
      return { error: e.message };
    }
  });

  console.log('\n=== FONT CACHE ===');
  if (fontCacheCheck && Array.isArray(fontCacheCheck)) {
    fontCacheCheck.forEach(entry => {
      console.log(`${entry.key}: hasBytes=${entry.hasBytes}, length=${entry.bytesLength}, name=${entry.name}`);
    });
  } else {
    console.log('Font cache:', JSON.stringify(fontCacheCheck));
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
