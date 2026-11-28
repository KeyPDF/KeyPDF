#!/usr/bin/env node
/**
 * Test textbox rebuild with visual diff comparison
 * Takes screenshots before and after rebuild, compares pixel differences
 */

const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { PNG } = require('pngjs');

function pixelmatch(img1, img2, output, width, height, options = {}) {
  const threshold = options.threshold === undefined ? 0.1 : options.threshold;

  let diff = 0;
  for (let i = 0; i < img1.length; i += 4) {
    const r1 = img1[i];
    const g1 = img1[i + 1];
    const b1 = img1[i + 2];
    const r2 = img2[i];
    const g2 = img2[i + 1];
    const b2 = img2[i + 2];

    const delta = Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2);

    if (delta > threshold * 255 * 3) {
      diff++;
      if (output) {
        output[i] = 255;     // R
        output[i + 1] = 0;   // G
        output[i + 2] = 0;   // B
        output[i + 3] = 255; // A
      }
    } else if (output) {
      output[i] = img1[i];
      output[i + 1] = img1[i + 1];
      output[i + 2] = img1[i + 2];
      output[i + 3] = 255;
    }
  }

  return diff;
}

// Simple static server
async function startServer(rootDir) {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const requestedPath = reqUrl.pathname === '/' ? '/debug.html' : reqUrl.pathname;
    const cleaned = decodeURIComponent(requestedPath).replace(/^[\\/]+/, '');
    const resolved = path.resolve(rootDir, cleaned);

    if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const contentType = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.wasm': 'application/wasm',
      '.ttf': 'font/ttf',
      '.otf': 'font/otf'
    }[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store'
    });
    res.end(fs.readFileSync(resolved));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`
  };
}

async function main() {
  const pdfPath = process.argv[2] || '/home/tim/Downloads/Hello world this is two lines.pdf';
  const requestedFromText = typeof process.argv[3] === 'string' ? process.argv[3] : '';
  const requestedToText = typeof process.argv[4] === 'string' ? process.argv[4] : '';

  if (!fs.existsSync(pdfPath)) {
    console.error(`PDF not found: ${pdfPath}`);
    process.exit(1);
  }

  console.log(`Testing with PDF: ${pdfPath}\n`);

  const rootDir = path.resolve(__dirname, '..');
  const { server, baseUrl } = await startServer(rootDir);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  try {
    const page = await browser.newPage();

    // Collect console logs
    const logs = [];
    page.on('console', (msg) => {
      logs.push(msg.text());
    });

    await page.setViewport({ width: 1600, height: 1200 });
    await page.goto(`${baseUrl}/debug.html`, { waitUntil: 'load', timeout: 30000 });

    // Upload PDF
    const fileInput = await page.$('#file');
    if (!fileInput) throw new Error('Could not find #file input');
    await fileInput.uploadFile(path.resolve(pdfPath));

    // Wait for PDF to load
    await page.waitForFunction(
      () => {
        const host = document.getElementById('outputContainer');
        return !!(host && Array.isArray(host.__pdfTextLines) && host.__pdfTextLines.length);
      },
      { timeout: 30000 }
    );

    console.log('=== PDF loaded, waiting 2s ===\n');
    await new Promise(resolve => setTimeout(resolve, 2000));

    const targetLine = await page.evaluate((needle) => {
      const host = document.getElementById('outputContainer');
      const lines = host && Array.isArray(host.__pdfTextLines) ? host.__pdfTextLines : [];
      const normalizedNeedle = String(needle || '');
      const line = normalizedNeedle
        ? lines.find((item) => item && typeof item.text === 'string' && item.text.includes(normalizedNeedle))
        : lines[0];
      return line ? { id: String(line.id), text: String(line.text || '') } : null;
    }, requestedFromText);
    if (!targetLine || !targetLine.id) {
      throw new Error(requestedFromText
        ? `No textbox found containing "${requestedFromText}"`
        : 'No textbox metadata found');
    }

    const safeLineId = targetLine.id.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const textboxLayer = await page.$(`.custom-textbox-layer[data-line-id="${safeLineId}"]`);
    if (!textboxLayer) throw new Error('No textbox found');

    // Get textbox bounding box for cropped screenshot
    const box = await textboxLayer.boundingBox();
    const padding = 10;
    const clip = {
      x: Math.max(0, box.x - padding),
      y: Math.max(0, box.y - padding),
      width: box.width + padding * 2,
      height: box.height + padding * 2
    };

    // Take BEFORE screenshot (cropped to textbox)
    const beforePath = '/tmp/rebuild-before.png';
    await page.screenshot({ path: beforePath, clip });
    console.log(`📸 BEFORE screenshot saved to ${beforePath} (${clip.width}x${clip.height})\n`);

    const lineId = await page.evaluate(el => el.dataset.lineId, textboxLayer);
    console.log(`Found textbox with lineId: ${lineId}\n`);

    // Get ORIGINAL operators and run data before editing
    const originalData = await page.evaluate((targetLineId) => {
      const host = document.getElementById('outputContainer');
      const lines = host && Array.isArray(host.__pdfTextLines) ? host.__pdfTextLines : [];
      const line = lines.find(l => l.id === targetLineId);
      if (!line) return { operators: [], runs: [] };

      const operators = Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [];
      const runs = Array.isArray(line.runs) ? line.runs.map(r => ({
        fontSize: r.fontSize,
        rawFontSize: r.rawFontSize,
        rawTfFontSize: r.rawTfFontSize,
        font: r.font
      })) : [];

      return { operators, runs };
    }, lineId);

    console.log('\n=== Primary Run Font Data ===');
    if (originalData.runs.length > 0) {
      console.log(JSON.stringify(originalData.runs[0], null, 2));
    }

    const originalOperators = originalData.operators;

    console.log('\n=== Original Operators ===');
    originalOperators.forEach((op, i) => {
      console.log(`${i + 1}: ${op}`);
    });
    console.log();

    // Get click position for modal
    const clickX = box.x + box.width / 2;
    const clickY = box.y + box.height / 2;

    console.log('=== Shift+clicking textbox to open operator modal ===\n');
    await page.keyboard.down('Shift');
    await page.mouse.click(clickX, clickY);
    await page.keyboard.up('Shift');

    // Wait for modal to open
    await page.waitForSelector('#textboxOperatorModal.open', { timeout: 5000 });
    console.log('=== Modal opened ===\n');

    await new Promise(resolve => setTimeout(resolve, 500));

    // Get current text
    const currentText = await page.evaluate(() => {
      const textarea = document.getElementById('textboxOperatorTextarea');
      return textarea ? textarea.value : '';
    });
    console.log(`Current text: "${currentText}"\n`);

    const inferredFromText = requestedFromText || (currentText.includes('test123') ? 'test123' : 'twolines');
    const inferredToText = requestedToText || (inferredFromText === 'test123' ? 'test13' : 'twoline');
    if (!currentText.includes(inferredFromText)) {
      throw new Error(`Target text "${inferredFromText}" not found in textbox content`);
    }

    const newText = currentText.replace(inferredFromText, inferredToText);
    console.log(`Editing to: "${newText}"\n`);

    await page.evaluate((text) => {
      const textarea = document.getElementById('textboxOperatorTextarea');
      if (textarea) {
        textarea.value = text;
      }
    }, newText);

    console.log('=== Clicking "Rebuild Textbox" button ===\n');

    // Find and click the rebuild button
    const clicked = await page.evaluate(() => {
      const btn = document.querySelector('.textbox-operator-rebuild');
      if (!btn) return false;
      btn.click();
      return true;
    });

    if (!clicked) {
      throw new Error('Rebuild button not found!');
    }

    console.log('Button clicked!\n');

    // Wait for rebuild to complete
    await new Promise(resolve => setTimeout(resolve, 1500));

    // Get rebuilt operators for comparison
    const operators = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.textbox-operator-code'));
      return items.map(el => el.textContent.trim());
    });

    console.log('\n=== Rebuilt Operators ===');
    operators.forEach((op, i) => {
      console.log(`${i + 1}: ${op}`);
    });

    // Get line data before closing modal
    const lineData = await page.evaluate((targetLineId) => {
      const host = document.getElementById('outputContainer');
      const lines = host && Array.isArray(host.__pdfTextLines) ? host.__pdfTextLines : [];
      const line = lines.find(l => l.id === targetLineId);
      if (!line) return null;

      return {
        rebuiltText: line.rebuiltText || null,
        rebuiltGlyphCount: Array.isArray(line.rebuiltGlyphPlacements) ? line.rebuiltGlyphPlacements.length : 0,
        originalRuns: Array.isArray(line.runs) ? line.runs.map(r => ({
          text: r.text,
          fontSize: r.fontSize,
          x: r.x,
          y: r.y
        })) : []
      };
    }, lineId);

    console.log('\n=== Line Data ===');
    console.log(JSON.stringify(lineData, null, 2));

    // Close modal and hide original layer to see only rebuilt result
    await page.evaluate((targetLineId) => {
      const modal = document.getElementById('textboxOperatorModal');
      if (modal) modal.classList.remove('open');

      // Hide original layer, show only rebuilt layer
      const originalLayer = document.querySelector(`.custom-textbox-layer[data-line-id="${targetLineId}"]`);
      if (originalLayer) originalLayer.style.display = 'none';
    }, lineId);

    await new Promise(resolve => setTimeout(resolve, 500));

    // Check what layers exist and their rendering method after rebuild
    const layerInfo = await page.evaluate((targetLineId) => {
      const original = document.querySelector(`.custom-textbox-layer[data-line-id="${targetLineId}"]`);
      const rebuilt = document.querySelector(`.custom-rebuilt-textbox-layer[data-line-id="${targetLineId}"]`);
      const canvas = document.querySelector(`.custom-textbox-canvas-layer[data-line-id="${targetLineId}"]`);

      return {
        originalExists: !!original,
        originalDisplay: original ? window.getComputedStyle(original).display : null,
        originalTagName: original ? original.tagName : null,
        originalInner: original ? original.innerHTML.substring(0, 200) : null,

        rebuiltExists: !!rebuilt,
        rebuiltDisplay: rebuilt ? window.getComputedStyle(rebuilt).display : null,
        rebuiltTagName: rebuilt ? rebuilt.tagName : null,
        rebuiltInner: rebuilt ? rebuilt.innerHTML.substring(0, 200) : null,

        canvasExists: !!canvas,
        canvasDisplay: canvas ? window.getComputedStyle(canvas).display : null
      };
    }, lineId);

    console.log('\n=== Layer State After Rebuild ===');
    console.log(JSON.stringify(layerInfo, null, 2));

    // Use same clip region for consistent comparison
    const clipAfter = clip;

    // Take AFTER screenshot with recalculated clip
    const afterPath = '/tmp/rebuild-after.png';
    await page.screenshot({ path: afterPath, clip: clipAfter });
    console.log(`📸 AFTER screenshot saved to ${afterPath} (${clipAfter.width}x${clipAfter.height})\n`);

    // Compare images
    console.log('=== Comparing images ===\n');

    const beforeImg = PNG.sync.read(fs.readFileSync(beforePath));
    const afterImg = PNG.sync.read(fs.readFileSync(afterPath));

    if (beforeImg.width !== afterImg.width || beforeImg.height !== afterImg.height) {
      console.error('Error: Image dimensions do not match!');
      console.log(`Before: ${beforeImg.width}x${beforeImg.height}`);
      console.log(`After: ${afterImg.width}x${afterImg.height}`);
      process.exit(1);
    }

    const diffImg = new PNG({ width: beforeImg.width, height: beforeImg.height });
    const numDiffPixels = pixelmatch(
      beforeImg.data,
      afterImg.data,
      diffImg.data,
      beforeImg.width,
      beforeImg.height,
      { threshold: 0.1 }
    );

    const diffPath = '/tmp/rebuild-diff.png';
    fs.writeFileSync(diffPath, PNG.sync.write(diffImg));

    const totalPixels = beforeImg.width * beforeImg.height;
    const diffPercent = ((numDiffPixels / totalPixels) * 100).toFixed(2);

    console.log('=== Visual Diff Results ===');
    console.log(`Total pixels: ${totalPixels}`);
    console.log(`Different pixels: ${numDiffPixels}`);
    console.log(`Difference: ${diffPercent}%`);
    console.log(`Diff image saved to ${diffPath}\n`);

    // Show relevant logs
    const relevantLogs = logs.filter(log =>
      log.includes('[FontRebuildDebug]') ||
      log.includes('[RebuildDebug]') ||
      log.includes('[BytesPerCharDebug]') ||
      log.includes('[TrimDebug]')
    );

    if (relevantLogs.length > 0) {
      console.log('=== Rebuild Debug Logs ===');
      relevantLogs.forEach(log => console.log(log));
    }

  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
