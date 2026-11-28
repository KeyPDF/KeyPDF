const fs = require('fs');
const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox']
  });

  const page = await browser.newPage();

  // Capture console
  page.on('console', msg => console.log('[CONSOLE]', msg.text()));

  await page.goto('file://' + path.resolve(__dirname, '..', 'index.html'), {
    waitUntil: 'networkidle0'
  });

  // Read the font file
  const fontBytes = fs.readFileSync(path.join(__dirname, '..', 'tmp-fonts', 'TT2.ttf'));

  console.log(`\nTesting KeyFont with TT2.ttf (${fontBytes.length} bytes)...`);

  const result = await page.evaluate(async (bytesArray) => {
    const bytes = new Uint8Array(bytesArray);

    try {
      const converted = await window.keyfontConvertFontBytes(bytes, {
        targetFormat: 'otf',
        inputFormat: 'ttf',
        fileName: 'TT2.ttf'
      });

      return {
        success: true,
        outputLength: converted.bytes ? converted.bytes.length : 0,
        fontType: converted.fontType,
        outputFormat: converted.outputFormat
      };
    } catch (err) {
      return {
        success: false,
        error: err.message,
        stack: err.stack
      };
    }
  }, Array.from(fontBytes));

  console.log('\nResult:', JSON.stringify(result, null, 2));

  await browser.close();
})();
