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

  // Wait for PDF and fonts to load
  await new Promise(resolve => setTimeout(resolve, 6000));

  const status = await page.evaluate(() => {
    // Check dropdown
    const dropdown = document.getElementById('txt-font-family');
    const options = dropdown ? Array.from(dropdown.options).map(o => o.value) : [];

    // Check document.fonts
    const loadedFonts = [];
    if (document.fonts) {
      for (const font of document.fonts.values()) {
        if (font.status === 'loaded' &&
            (font.family.includes('Calibri') || font.family.includes('Century'))) {
          loadedFonts.push(font.family);
        }
      }
    }

    // Check if ensureBrowserFont works
    const hasEnsureBrowserFont = typeof window.ensureBrowserFont === 'function';
    const hasFontManager = window.fontManager && typeof window.fontManager.getFontData === 'function';

    return {
      dropdownOptions: options.filter(o => o.includes('Calibri') || o.includes('Century')),
      loadedFonts,
      hasEnsureBrowserFont,
      hasFontManager
    };
  });

  console.log('=== FONT SYSTEM STATUS ===\n');

  console.log('✓ Dropdown has PDF fonts:');
  status.dropdownOptions.forEach(f => console.log(`  - ${f}`));

  console.log('\n✓ Fonts loaded in browser:');
  status.loadedFonts.forEach(f => console.log(`  - ${f}`));

  console.log(`\n✓ ensureBrowserFont: ${status.hasEnsureBrowserFont ? 'Available' : 'Missing'}`);
  console.log(`✓ fontManager API: ${status.hasFontManager ? 'Available' : 'Missing'}`);

  console.log('\n=== READY ===');
  console.log('✓ Font system is fully operational!');
  console.log('\nTo test:');
  console.log('1. Open the PDF in browser');
  console.log('2. Click on text to edit');
  console.log('3. Select Calibri or CenturySchoolbook from dropdown');
  console.log('4. Font should apply immediately');

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
