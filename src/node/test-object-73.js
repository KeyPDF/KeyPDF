#!/usr/bin/env node

/**
 * Test if object 73 0 can be viewed in debug interface
 */

const puppeteer = require('puppeteer');
const path = require('path');
const http = require('http');
const fs = require('fs');

function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    if (!req.url) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    let filePath = reqUrl.pathname === '/' ? '/debug.html' : reqUrl.pathname;
    const cleaned = filePath.replace(/^[\\/]+/, '');
    const resolved = path.resolve(rootDir, cleaned);

    if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const data = fs.readFileSync(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const contentType = ext === '.html' ? 'text/html' :
                       ext === '.js' ? 'application/javascript' :
                       ext === '.wasm' ? 'application/wasm' :
                       'application/octet-stream';

    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(data);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function testObject73() {
  console.log('\n=== Testing Object 73 0 Resolution ===\n');

  const rootDir = path.join(__dirname, '..');
  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';

  const { server, url } = await startStaticServer(rootDir);
  let browser;

  try {
    browser = await puppeteer.launch({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const page = await browser.newPage();

    // Capture console messages
    const consoleMessages = [];
    page.on('console', msg => {
      consoleMessages.push(`[${msg.type()}] ${msg.text()}`);
    });

    await page.goto(`${url}/debug.html`, { waitUntil: 'networkidle0' });

    console.log('✓ Loaded debug.html');

    // Load the PDF
    const pdfBytes = fs.readFileSync(pdfPath);
    const base64 = pdfBytes.toString('base64');

    await page.evaluate(async (b64) => {
      // Decode base64
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }

      // Call the PDF parsing function directly
      if (typeof window.parsePdfFromBytes === 'function') {
        await window.parsePdfFromBytes(bytes);
      } else if (typeof window.handleFileBytes === 'function') {
        await window.handleFileBytes(bytes, 'AAT_page3.pdf');
      } else {
        throw new Error('PDF parsing function not found');
      }
    }, base64);

    // Wait for PDF to be parsed
    await page.waitForTimeout(2000);

    console.log('✓ PDF loaded');

    // Try to view object 73 0
    const result = await page.evaluate(async () => {
      // Check if showObject function exists
      if (typeof window.showObject !== 'function') {
        return { error: 'showObject function not found' };
      }

      // Try to show object 73 0
      await window.showObject('73 0');

      // Check the output element
      const $out = document.getElementById('out');
      if (!$out) {
        return { error: 'Output element not found' };
      }

      const content = $out.textContent;

      // Check if it shows "not found" error
      if (content.includes('not found')) {
        return {
          success: false,
          error: content,
          isNotFoundError: true
        };
      }

      // Check if it shows object content
      if (content.includes('Object 73 0 obj')) {
        return {
          success: true,
          content: content.substring(0, 200)
        };
      }

      return {
        success: false,
        content: content.substring(0, 200)
      };
    });

    console.log('\n--- Test Result ---');
    if (result.error) {
      console.log(`❌ Error: ${result.error}`);
    } else if (result.success) {
      console.log('✅ Object 73 0 found and displayed!');
      console.log(`Content preview: ${result.content}`);
    } else if (result.isNotFoundError) {
      console.log('❌ Object 73 0 NOT FOUND error:');
      console.log(`   ${result.error}`);
    } else {
      console.log('⚠️  Unexpected result:');
      console.log(`   ${result.content}`);
    }

    // Show relevant console messages
    const relevantLogs = consoleMessages.filter(msg =>
      msg.includes('Object') || msg.includes('73') || msg.includes('ObjStm')
    );

    if (relevantLogs.length > 0) {
      console.log('\n--- Relevant Console Logs ---');
      relevantLogs.slice(0, 10).forEach(log => console.log(log));
    }

  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

testObject73().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
