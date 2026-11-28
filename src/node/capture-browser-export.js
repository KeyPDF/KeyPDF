#!/usr/bin/env node

/**
 * Puppeteer script to capture browser SVG export and compare with Node.js rendering
 * Usage: node node/capture-browser-export.js <svg-file>
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

async function captureBrowserExport(svgPath) {
  const svgFullPath = path.resolve(svgPath);
  const svgName = path.basename(svgPath, '.svg');
  const workingDir = path.dirname(svgFullPath);

  console.log('🌐 Launching browser...');
  const browser = await puppeteer.launch({
    headless: false, // Show browser for debugging
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 800 });

  // Navigate to maker.html
  const makerPath = path.resolve(__dirname, '..', 'maker.html');
  console.log(`📄 Opening maker.html: ${makerPath}`);
  await page.goto(`file://${makerPath}`, { waitUntil: 'networkidle0' });

  // Read SVG content
  const svgContent = fs.readFileSync(svgFullPath, 'utf8');
  console.log(`📂 Loading SVG: ${svgPath}`);

  // Inject SVG into the page
  await page.evaluate((svgContent) => {
    // Simulate file upload by directly adding SVG element
    const parser = new DOMParser();
    const svgDoc = parser.parseFromString(svgContent, 'image/svg+xml');
    const svgElement = svgDoc.documentElement;

    // Get the parseSvg function and add to page
    if (window.parseSvg && window.addElement) {
      const result = window.parseSvg(svgElement);
      window.addElement(result);
    }
  }, svgContent);

  // Wait for element to be added
  await new Promise(resolve => setTimeout(resolve, 1000));

  // Take screenshot of the canvas
  const canvasScreenshot = path.join(workingDir, `${svgName}-browser-canvas.png`);
  await page.screenshot({
    path: canvasScreenshot,
    clip: { x: 0, y: 0, width: 800, height: 600 }
  });
  console.log(`📸 Saved canvas screenshot: ${canvasScreenshot}`);

  // Try to export to PDF and capture the result
  await page.evaluate(() => {
    // Check if there's a selected element
    if (window.selectedElement) {
      console.log('Selected element:', window.selectedElement);
    }

    // Get the interactive maker instance
    if (window.interactiveMaker) {
      console.log('Interactive maker found');
      const elements = window.interactiveMaker.elements || [];
      console.log('Elements:', elements.length);
      elements.forEach((el, i) => {
        console.log(`Element ${i}:`, el.type, el);
      });
    }
  });

  // Get debug output
  const debugInfo = await page.evaluate(() => {
    const elements = window.interactiveMaker ? window.interactiveMaker.elements : [];
    return elements.map(el => ({
      type: el.type,
      x: el.x,
      y: el.y,
      width: el.width,
      height: el.height,
      hasSvgElement: !!el.svgElement,
      hasPaths: !!el.paths,
      pathsLength: el.paths ? el.paths.length : 0
    }));
  });

  console.log('\n🔍 Debug Info:');
  console.log(JSON.stringify(debugInfo, null, 2));

  // Export to PDF
  console.log('\n📄 Exporting to PDF...');
  const pdfPath = path.join(workingDir, `${svgName}-browser-export.pdf`);

  await page.evaluate(() => {
    // Trigger export
    if (window.exportPDF) {
      window.exportPDF();
    }
  });

  await new Promise(resolve => setTimeout(resolve, 2000));

  // Save PDF from download
  const client = await page.target().createCDPSession();
  await client.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: workingDir
  });

  console.log('⏳ Waiting for PDF generation...');
  await new Promise(resolve => setTimeout(resolve, 3000));

  console.log('\n✅ Browser capture complete');
  console.log(`   Canvas screenshot: ${canvasScreenshot}`);
  console.log(`   Check downloads folder for PDF`);

  // Keep browser open for manual inspection
  console.log('\n🔍 Browser left open for manual inspection');
  console.log('   Press Ctrl+C to close');

  // Wait indefinitely
  await new Promise(() => {});
}

// CLI
if (require.main === module) {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help') {
    console.log('Usage: node node/capture-browser-export.js <svg-file>');
    console.log('');
    console.log('Captures browser export of SVG for comparison with Node.js rendering');
    console.log('');
    console.log('Example:');
    console.log('  node node/capture-browser-export.js pdf-svgrepo-com.svg');
    process.exit(0);
  }

  const svgPath = args[0];

  if (!fs.existsSync(svgPath)) {
    console.error(`Error: SVG file not found: ${svgPath}`);
    process.exit(1);
  }

  captureBrowserExport(svgPath).catch(err => {
    console.error('Error:', err);
    process.exit(1);
  });
}

module.exports = { captureBrowserExport };
