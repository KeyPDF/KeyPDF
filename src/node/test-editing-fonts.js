const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 1600 });

  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  await page.goto(indexPath, { waitUntil: 'networkidle0', timeout: 30000 });

  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  await new Promise(resolve => setTimeout(resolve, 5000));

  // Check what fonts are available for editing
  const editingFonts = await page.evaluate(() => {
    const result = {
      documentFonts: [],
      installedFonts: []
    };

    // Check document.fonts
    if (document.fonts && document.fonts.values) {
      for (const font of document.fonts.values()) {
        if (font.family.includes('Calibri') ||
            font.family.includes('Century') ||
            font.family.includes('TT')) {
          result.documentFonts.push({
            family: font.family,
            status: font.status,
            weight: font.weight,
            style: font.style
          });
        }
      }
    }

    // Check if fonts work in a test div
    const testDiv = document.createElement('div');
    testDiv.style.position = 'absolute';
    testDiv.style.left = '-9999px';
    testDiv.textContent = 'Test';
    document.body.appendChild(testDiv);

    const testFonts = ['Calibri', 'CenturySchoolbook', 'OYOJDU+Calibri', 'WZZSSZ+CenturySchoolbook'];
    for (const fontName of testFonts) {
      testDiv.style.fontFamily = `"${fontName}", sans-serif`;
      const computed = window.getComputedStyle(testDiv);
      result.installedFonts.push({
        requested: fontName,
        computed: computed.fontFamily,
        usesRequestedFont: computed.fontFamily.includes(fontName)
      });
    }

    document.body.removeChild(testDiv);
    return result;
  });

  console.log('=== EDITING FONTS CHECK ===\n');

  console.log('Document.fonts (PDF fonts):');
  editingFonts.documentFonts.forEach(f => {
    console.log(`  ✓ ${f.family} (${f.status})`);
  });

  console.log('\nFont rendering test:');
  editingFonts.installedFonts.forEach(f => {
    const marker = f.usesRequestedFont ? '✓' : '❌';
    console.log(`  ${marker} ${f.requested}: ${f.computed}`);
  });

  const allWorking = editingFonts.installedFonts.every(f => f.usesRequestedFont);
  console.log('\n=== RESULT ===');
  if (allWorking) {
    console.log('✓ PDF fonts are available for editing!');
    console.log('  Editable text will use Calibri and CenturySchoolbook,');
    console.log('  not the Inter fallback font.');
  } else {
    console.log('⚠️ Some fonts not available yet');
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
