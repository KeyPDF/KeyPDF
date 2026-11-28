const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox']
  });

  const page = await browser.newPage();

  // Capture console for debugging
  page.on('console', msg => {
    const text = msg.text();
    if (text.includes('[FontCache]') || text.includes('ensureBrowserFont')) {
      console.log('[CONSOLE]', text);
    }
  });

  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  await page.goto(indexPath, { waitUntil: 'networkidle0' });

  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  // Wait for PDF to load
  await new Promise(resolve => setTimeout(resolve, 6000));

  // Simulate clicking on a text area to create an overlay
  const result = await page.evaluate(async () => {
    // Find a text element on the page
    const textElements = document.querySelectorAll('[class*="text"]');
    let textClicked = false;

    for (const el of textElements) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        el.click();
        textClicked = true;
        break;
      }
    }

    if (!textClicked) {
      return { error: 'Could not find text element to click' };
    }

    // Wait for overlay to appear
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Get active overlay
    const activeOverlay = window.activeOverlay;
    if (!activeOverlay) {
      return { error: 'No active overlay found' };
    }

    const initialFont = window.getComputedStyle(activeOverlay).fontFamily;

    // Get font dropdown
    const fontSel = document.getElementById('txt-font-family');
    if (!fontSel) {
      return { error: 'Font dropdown not found' };
    }

    // Find Calibri option
    const calibriOption = Array.from(fontSel.options).find(opt =>
      opt.value.includes('Calibri')
    );

    if (!calibriOption) {
      return { error: 'Calibri not found in dropdown' };
    }

    // Select Calibri
    fontSel.value = calibriOption.value;
    fontSel.dispatchEvent(new Event('change'));

    // Wait for font to load and apply
    await new Promise(resolve => setTimeout(resolve, 2000));

    const finalFont = window.getComputedStyle(activeOverlay).fontFamily;

    return {
      success: true,
      initialFont,
      finalFont,
      selectedValue: calibriOption.value,
      fontChanged: initialFont !== finalFont,
      usesCalibri: finalFont.toLowerCase().includes('calibri')
    };
  });

  console.log('\n=== FONT APPLICATION TEST ===');

  if (result.error) {
    console.log('❌ Error:', result.error);
  } else {
    console.log(`Initial font: ${result.initialFont}`);
    console.log(`Selected: ${result.selectedValue}`);
    console.log(`Final font: ${result.finalFont}`);
    console.log(`\nFont changed: ${result.fontChanged ? '✓' : '❌'}`);
    console.log(`Uses Calibri: ${result.usesCalibri ? '✓' : '❌'}`);

    if (result.usesCalibri) {
      console.log('\n✅ SUCCESS: Font selection is working!');
    } else {
      console.log('\n❌ FAILED: Font not applied correctly');
    }
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
