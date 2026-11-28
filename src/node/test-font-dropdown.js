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

  // Wait for PDF to load and fonts to populate
  await new Promise(resolve => setTimeout(resolve, 6000));

  // Check font dropdown options
  const dropdownFonts = await page.evaluate(() => {
    const select = document.getElementById('txt-font-family');
    if (!select) return { error: 'Font dropdown not found' };

    const options = Array.from(select.options).map(opt => ({
      value: opt.value,
      text: opt.textContent
    }));

    return { options };
  });

  console.log('=== FONT DROPDOWN ===');
  console.log(`Found ${dropdownFonts.options.length} font options:\n`);

  const pdfFonts = dropdownFonts.options.filter(opt =>
    opt.value.includes('Calibri') ||
    opt.value.includes('Century') ||
    opt.value.includes('TT2') ||
    opt.value.includes('TT4') ||
    opt.value.includes('OYOJDU') ||
    opt.value.includes('WZZSSZ')
  );

  if (pdfFonts.length > 0) {
    console.log('✓ PDF fonts in dropdown:');
    pdfFonts.forEach(f => console.log(`  - ${f.text} (${f.value})`));
  } else {
    console.log('❌ No PDF fonts found in dropdown');
    console.log('\nAll options:');
    dropdownFonts.options.forEach(f => console.log(`  - ${f.text}`));
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
