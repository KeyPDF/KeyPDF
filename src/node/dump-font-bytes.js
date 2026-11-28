const fs = require('fs');
const puppeteer = require('puppeteer');
const path = require('path');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();

  // Navigate to index.html
  const indexPath = 'file://' + path.resolve(__dirname, '..', 'index.html');
  await page.goto(indexPath, { waitUntil: 'networkidle0', timeout: 30000 });

  // Load PDF file
  const pdfPath = '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf';
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(pdfPath);

  // Wait for PDF to load
  await new Promise(resolve => setTimeout(resolve, 5000));

  // Extract font bytes
  const fontData = await page.evaluate(() => {
    const result = {};

    // Get font cache
    const cache = window.fontCache;
    if (cache) {
      try {
        if (cache instanceof Map) {
          for (const [key, value] of cache.entries()) {
            if (value.ttfBytes instanceof Uint8Array) {
              result[key] = {
                bytes: Array.from(value.ttfBytes),
                name: value.name || key
              };
            }
          }
        } else if (typeof cache === 'object') {
          for (const [key, value] of Object.entries(cache)) {
            if (value.ttfBytes instanceof Uint8Array) {
              result[key] = {
                bytes: Array.from(value.ttfBytes),
                name: value.name || key
              };
            }
          }
        }
      } catch (e) {
        console.error('Error accessing font cache:', e);
      }
    }

    return result;
  });

  console.log('\n=== FONT BYTES EXTRACTED ===');
  const outDir = path.join(__dirname, '..', 'tmp-fonts');
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  for (const [key, data] of Object.entries(fontData)) {
    const bytes = new Uint8Array(data.bytes);
    const filename = `${key.replace(/\//g, '-')}.ttf`;
    const filepath = path.join(outDir, filename);
    fs.writeFileSync(filepath, bytes);
    console.log(`✓ Wrote ${filename} (${bytes.length} bytes)`);

    // Check if it's a valid TTF header
    if (bytes.length >= 4) {
      const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
      console.log(`  Header: "${header}" (hex: ${Array.from(bytes.slice(0, 4)).map(b => b.toString(16).padStart(2, '0')).join(' ')})`);
    }
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
