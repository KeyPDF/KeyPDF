const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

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

  await new Promise(resolve => setTimeout(resolve, 3000));

  // Get font bytes and convert them
  const result = await page.evaluate(async () => {
    const cache = window.fontCache;
    if (!cache) return { error: 'No cache' };

    const results = [];

    for (const [key, entry] of cache.entries()) {
      if (entry.ttfBytes instanceof Uint8Array && entry.ttfBytes.length > 0) {
        try {
          // Convert with KeyFont
          const converted = await window.keyfontConvertFontBytes(entry.ttfBytes, {
            targetFormat: 'otf',
            inputFormat: 'ttf',
            fileName: `${key}.ttf`
          });

          results.push({
            key,
            name: entry.name || key,
            originalLength: entry.ttfBytes.length,
            convertedLength: converted.bytes ? converted.bytes.length : 0,
            originalBytes: Array.from(entry.ttfBytes.slice(0, 100)), // First 100 bytes
            convertedBytes: converted.bytes ? Array.from(converted.bytes.slice(0, 100)) : [],
            fullConverted: converted.bytes ? Array.from(converted.bytes) : []
          });
        } catch (err) {
          results.push({
            key,
            error: err.message
          });
        }
      }
    }

    return results;
  });

  console.log('=== KEYFONT CONVERSION RESULTS ===');

  const outDir = path.join(__dirname, '..', 'tmp-fonts');
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  for (const r of result) {
    if (r.error) {
      console.log(`❌ ${r.key}: ${r.error}`);
      continue;
    }

    console.log(`\n${r.key} (${r.name}):`);
    console.log(`  Original: ${r.originalLength} bytes`);
    console.log(`  Converted: ${r.convertedLength} bytes`);
    console.log(`  Original header: ${r.originalBytes.slice(0, 4).map(b => b.toString(16).padStart(2, '0')).join(' ')}`);
    console.log(`  Converted header: ${r.convertedBytes.slice(0, 4).map(b => b.toString(16).padStart(2, '0')).join(' ')}`);

    // Save converted font
    const filename = `${r.key.replace(/[^a-zA-Z0-9]/g, '-')}-converted.otf`;
    const filepath = path.join(outDir, filename);
    fs.writeFileSync(filepath, new Uint8Array(r.fullConverted));
    console.log(`  Saved to: ${filename}`);
  }

  await browser.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
