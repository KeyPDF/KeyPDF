#!/usr/bin/env node
/**
 * Test textbox rebuild with the operator modal
 */

const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const http = require('http');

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

  if (!fs.existsSync(pdfPath)) {
    console.error(`PDF not found: ${pdfPath}`);
    process.exit(1);
  }

  console.log(`Testing with PDF: ${pdfPath}\n`);

  const rootDir = path.resolve(__dirname, '..');
  const { server, baseUrl } = await startServer(rootDir);

  const browser = await puppeteer.launch({
    headless: false,
    devtools: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  try {
    const page = await browser.newPage();

    // Collect console logs
    const logs = [];
    page.on('console', (msg) => {
      const text = msg.text();
      logs.push(text);

      // Print debug messages immediately
      if (text.includes('[RebuildDebug]') ||
          text.includes('[TrimDebug]') ||
          text.includes('[BytesPerCharDebug]') ||
          text.includes('[FontRebuildDebug]')) {
        console.log(text);
      }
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

    console.log('\n=== PDF loaded, waiting 2s ===\n');
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Find first textbox layer
    const textboxLayer = await page.$('.custom-textbox-layer[data-line-id]');
    if (!textboxLayer) throw new Error('No textbox found');

    const lineId = await page.evaluate(el => el.dataset.lineId, textboxLayer);
    console.log(`Found textbox with lineId: ${lineId}\n`);

    // Get bounding box and shift+click to open operator modal
    const box = await textboxLayer.boundingBox();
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

    // Edit text: change "twolines" to "twoline"
    const newText = currentText.replace('twolines', 'twoline');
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

    // Get rebuilt operators
    const operators = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.textbox-operator-code'));
      return items.map(el => el.textContent.trim());
    });

    console.log('\n=== Rebuilt Operators ===');
    operators.forEach((op, i) => {
      console.log(`Block ${i + 1}: ${op}`);
    });

    console.log('\n=== All Console Logs ===');
    logs.forEach(log => console.log(log));

    console.log('\n=== Test Complete - Browser will stay open for manual inspection ===');
    console.log('Press Ctrl+C to exit');

    // Keep browser open
    await new Promise(() => {});

  } catch (error) {
    console.error('Error:', error);
    await browser.close();
    server.close();
    process.exit(1);
  }
}

main();
