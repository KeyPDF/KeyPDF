#!/usr/bin/env node

/**
 * Verify object 73 exists after parsing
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
    let filePath = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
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

async function verifyObject73() {
  console.log('\n=== Verifying Object 73 Exists After Parsing ===\n');

  const rootDir = path.join(__dirname, '..');
  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';
  const pdfBytes = fs.readFileSync(pdfPath);
  const base64 = pdfBytes.toString('base64');

  const { server, url } = await startStaticServer(rootDir);
  let browser;

  try {
    browser = await puppeteer.launch({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const page = await browser.newPage();

    await page.goto(`${url}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof window.renderPdfToImages === 'function');

    console.log('✓ Loaded index.html');

    const result = await page.evaluate(async (b64) => {
      // Decode PDF
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }

      // Parse PDF (this loads the analyzer)
      try {
        await window.renderPdfToImages(bytes, { format: 'png', pages: [1] });
      } catch (e) {
        // May fail to render but should have parsed
      }

      // Check if analyzer/parser has object 73
      // The objects should be in window.__pdfAnalyzer or similar
      let object73Found = false;
      let method = 'unknown';

      // Try different ways to access the parsed objects
      if (window.__pdfAnalyzer && window.__pdfAnalyzer.objects) {
        object73Found = window.__pdfAnalyzer.objects.has(73);
        method = '__pdfAnalyzer.objects';
      } else if (window.pdfAnalyzer && window.pdfAnalyzer.objects) {
        object73Found = window.pdfAnalyzer.objects.has(73);
        method = 'pdfAnalyzer.objects';
      } else if (window.objects && window.objects.has) {
        object73Found = window.objects.has('73 0') || window.objects.has(73);
        method = 'window.objects';
      } else if (typeof window.getObjectByKey === 'function') {
        try {
          const obj = await window.getObjectByKey('73 0');
          object73Found = !!obj;
          method = 'getObjectByKey';
        } catch (e) {
          object73Found = false;
        }
      }

      return {
        object73Found,
        method,
        hasAnalyzer: !!(window.__pdfAnalyzer || window.pdfAnalyzer),
        hasObjects: !!(window.objects),
        hasGetObjectByKey: typeof window.getObjectByKey === 'function'
      };
    }, base64);

    console.log('--- Result ---');
    console.log(`Object 73 found: ${result.object73Found ? '✅ YES' : '❌ NO'}`);
    console.log(`Method used: ${result.method}`);
    console.log(`Has analyzer: ${result.hasAnalyzer}`);
    console.log(`Has objects map: ${result.hasObjects}`);
    console.log(`Has getObjectByKey: ${result.hasGetObjectByKey}`);

    if (result.object73Found) {
      console.log('\n✅ SUCCESS! Object 73 is accessible after parsing!');
      return true;
    } else {
      console.log('\n❌ FAILED! Object 73 was not found.');
      return false;
    }

  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

verifyObject73()
  .then(success => {
    process.exit(success ? 0 : 1);
  })
  .catch(err => {
    console.error('Test failed:', err.message);
    process.exit(1);
  });
