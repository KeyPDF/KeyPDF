const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 1600, deviceScaleFactor: 2 });

  // Capture all console messages
  const consoleMessages = [];
  page.on('console', msg => {
    const text = msg.text();
    consoleMessages.push(text);

    // Print font-related and rendering messages
    if (text.includes('font') ||
        text.includes('Font') ||
        text.includes('render') ||
        text.includes('canvas') ||
        text.includes('text') ||
        text.includes('[KeyFont]') ||
        text.includes('Calibri') ||
        text.includes('Century') ||
        text.includes('Inter')) {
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

  // Wait for PDF to load and render
  await new Promise(resolve => setTimeout(resolve, 5000));

  // Take screenshot of rendered PDF
  const outDir = path.join(__dirname, '..', 'tmp-debug');
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const screenshotPath = path.join(outDir, 'pdf-render.png');
  await page.screenshot({ path: screenshotPath, fullPage: true });
  console.log(`\n✓ Screenshot saved to: ${screenshotPath}`);

  // Check what fonts are being used in canvas rendering
  const canvasInfo = await page.evaluate(() => {
    const results = {
      canvasElements: [],
      textLayers: [],
      fontFamilyStyles: [],
      computedFonts: []
    };

    // Find all canvas elements
    const canvases = document.querySelectorAll('canvas');
    canvases.forEach((canvas, idx) => {
      results.canvasElements.push({
        index: idx,
        width: canvas.width,
        height: canvas.height,
        id: canvas.id,
        className: canvas.className
      });
    });

    // Find text layers (overlays)
    const textLayers = document.querySelectorAll('[class*="text"], [class*="overlay"]');
    textLayers.forEach((layer, idx) => {
      const computed = window.getComputedStyle(layer);
      results.textLayers.push({
        index: idx,
        className: layer.className,
        fontFamily: computed.fontFamily,
        fontSize: computed.fontSize,
        color: computed.color
      });
    });

    // Get all elements with font-family styles
    const allElements = document.querySelectorAll('*');
    const fontFamilies = new Set();
    allElements.forEach(el => {
      const computed = window.getComputedStyle(el);
      if (computed.fontFamily && computed.fontFamily !== '') {
        fontFamilies.add(computed.fontFamily);
      }
    });
    results.fontFamilyStyles = Array.from(fontFamilies);

    // Check specific text content areas
    const textContainers = document.querySelectorAll('div, span, p');
    textContainers.forEach(el => {
      if (el.textContent && el.textContent.trim().length > 0) {
        const computed = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          results.computedFonts.push({
            text: el.textContent.substring(0, 50),
            fontFamily: computed.fontFamily,
            fontSize: computed.fontSize
          });
        }
      }
    });

    return results;
  });

  console.log('\n=== CANVAS ELEMENTS ===');
  console.log(`Found ${canvasInfo.canvasElements.length} canvas elements:`);
  canvasInfo.canvasElements.forEach(c => {
    console.log(`  Canvas ${c.index}: ${c.width}x${c.height}, id="${c.id}", class="${c.className}"`);
  });

  console.log('\n=== TEXT LAYERS ===');
  console.log(`Found ${canvasInfo.textLayers.length} text layer elements:`);
  canvasInfo.textLayers.forEach(t => {
    console.log(`  Layer ${t.index}: class="${t.className}", font="${t.fontFamily}", size="${t.fontSize}"`);
  });

  console.log('\n=== ALL FONT FAMILIES IN USE ===');
  canvasInfo.fontFamilyStyles.forEach(f => {
    const isInter = f.toLowerCase().includes('inter');
    const isCalibri = f.toLowerCase().includes('calibri');
    const isCentury = f.toLowerCase().includes('century');
    const marker = isInter ? '❌' : (isCalibri || isCentury ? '✓' : '');
    console.log(`  ${marker} ${f}`);
  });

  console.log('\n=== COMPUTED FONTS ON TEXT ELEMENTS ===');
  const fontUsage = {};
  canvasInfo.computedFonts.forEach(item => {
    const family = item.fontFamily.split(',')[0].trim().replace(/['"]/g, '');
    fontUsage[family] = (fontUsage[family] || 0) + 1;
  });

  Object.entries(fontUsage).sort((a, b) => b[1] - a[1]).forEach(([family, count]) => {
    const isInter = family.toLowerCase().includes('inter');
    const isCalibri = family.toLowerCase().includes('calibri');
    const isCentury = family.toLowerCase().includes('century');
    const marker = isInter ? '❌' : (isCalibri || isCentury ? '✓' : '');
    console.log(`  ${marker} ${family}: ${count} elements`);
  });

  // Check what's actually in the font cache
  const fontCacheInfo = await page.evaluate(() => {
    const cache = window.fontCache;
    if (!cache) return { error: 'No font cache found' };

    const entries = [];
    if (cache instanceof Map) {
      for (const [key, value] of cache.entries()) {
        entries.push({
          key,
          name: value.name,
          baseFont: value.baseFont,
          hasTtfBytes: !!(value.ttfBytes instanceof Uint8Array && value.ttfBytes.length > 0),
          ttfBytesLength: value.ttfBytes ? value.ttfBytes.length : 0,
          hasType1Bytes: !!(value.type1Bytes instanceof Uint8Array && value.type1Bytes.length > 0),
          hasCffBytes: !!(value.cffBytes instanceof Uint8Array && value.cffBytes.length > 0)
        });
      }
    }
    return { entries };
  });

  console.log('\n=== FONT CACHE ===');
  if (fontCacheInfo.entries) {
    fontCacheInfo.entries.forEach(entry => {
      const types = [];
      if (entry.hasTtfBytes) types.push(`TTF:${entry.ttfBytesLength}b`);
      if (entry.hasType1Bytes) types.push('Type1');
      if (entry.hasCffBytes) types.push('CFF');
      console.log(`  ${entry.key}: ${entry.name || entry.baseFont} [${types.join(', ')}]`);
    });
  } else {
    console.log('  Error:', fontCacheInfo.error);
  }

  console.log('\n=== SUMMARY ===');
  const hasInter = canvasInfo.fontFamilyStyles.some(f => f.toLowerCase().includes('inter'));
  const hasCalibri = canvasInfo.fontFamilyStyles.some(f => f.toLowerCase().includes('calibri'));
  const hasCentury = canvasInfo.fontFamilyStyles.some(f => f.toLowerCase().includes('century'));

  if (hasInter) {
    console.log('❌ Inter font detected in use');
  }
  if (hasCalibri || hasCentury) {
    console.log('✓ PDF fonts (Calibri/Century) detected in use');
  }
  if (!hasInter && !hasCalibri && !hasCentury) {
    console.log('⚠️ Neither Inter nor PDF fonts detected - check font families list above');
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
