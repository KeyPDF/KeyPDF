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

    // Print messages related to fonts
    if (text.includes('FontCache') ||
        text.includes('Embedded font') ||
        text.includes('map') ||
        text.includes('FontEmbedder')) {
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

  // Print summary
  console.log('\n=== SUMMARY ===');
  const noMapMessages = consoleMessages.filter(m => m.includes('has no map'));
  if (noMapMessages.length > 0) {
    console.log('❌ Found "no map" warnings:');
    noMapMessages.forEach(m => console.log('  -', m));
  } else {
    console.log('✅ No "no map" warnings found');
  }

  const fontEmbedderMessages = consoleMessages.filter(m => m.includes('FontEmbedder'));
  if (fontEmbedderMessages.length > 0) {
    console.log('\n📦 FontEmbedder messages:');
    fontEmbedderMessages.forEach(m => console.log('  -', m));
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
