#!/usr/bin/env node

/**
 * Test viewing object 73 in debug.html UI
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
                       ext === '.css' ? 'text/css' :
                       ext === '.wasm' ? 'application/wasm' :
                       ext === '.ttf' || ext === '.otf' ? 'font/otf' :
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

async function testObject73InUI() {
  console.log('\n=== Testing Object 73 in debug.html UI ===\n');

  const rootDir = path.join(__dirname, '..');
  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';
  const pdfBytes = fs.readFileSync(pdfPath);

  const { server, url } = await startStaticServer(rootDir);
  let browser;

  try {
    browser = await puppeteer.launch({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const page = await browser.newPage();

    // Listen for console errors
    const errors = [];
    page.on('console', msg => {
      if (msg.type() === 'error') {
        errors.push(msg.text());
      }
    });

    await page.goto(`${url}/debug.html`, { waitUntil: 'networkidle0' });
    console.log('✓ Loaded debug.html');

    // Upload PDF file
    const fileInput = await page.$('input[type="file"]');
    if (!fileInput) {
      throw new Error('File input not found');
    }

    // Write PDF to temp file and upload it
    const tmpPath = '/tmp/test-aat-page3.pdf';
    fs.writeFileSync(tmpPath, pdfBytes);
    await fileInput.uploadFile(tmpPath);

    console.log('✓ Uploaded PDF file');

    // Wait for parsing to complete
    await new Promise(resolve => setTimeout(resolve, 3000));

    console.log('✓ Waiting for PDF parse...');

    // Try to view object 73 0
    const result = await page.evaluate(() => {
      // Try to find and click on object 73 0 link, or call show function directly
      if (typeof window.show === 'function') {
        window.show('73 0');

        // Wait a bit for DOM update
        return new Promise(resolve => {
          setTimeout(() => {
            const $out = document.getElementById('out');
            if (!$out) {
              resolve({ error: 'Output element not found' });
              return;
            }

            const content = $out.textContent;

            if (content.includes('Object 73 0 not found')) {
              resolve({
                success: false,
                errorMessage: 'Object 73 0 not found',
                isNotFoundError: true
              });
            } else if (content.includes('Object 73 0 obj') || content.includes('9792')) {
              resolve({
                success: true,
                message: 'Object 73 0 found and displayed',
                preview: content.substring(0, 100)
              });
            } else {
              resolve({
                success: false,
                message: 'Unexpected content',
                preview: content.substring(0, 200)
              });
            }
          }, 500);
        });
      } else {
        return { error: 'window.show function not found' };
      }
    });

    console.log('\n--- Test Result ---');
    if (result.error) {
      console.log(`❌ Error: ${result.error}`);
    } else if (result.success) {
      console.log('✅ SUCCESS! Object 73 0 is accessible!');
      console.log(`   ${result.message}`);
      console.log(`   Preview: ${result.preview}`);
    } else if (result.isNotFoundError) {
      console.log('❌ FAILED! Object 73 0 NOT FOUND');
      console.log(`   Error: ${result.errorMessage}`);
    } else {
      console.log('⚠️  Unexpected result:');
      console.log(`   ${result.message}`);
      console.log(`   Preview: ${result.preview}`);
    }

    if (errors.length > 0) {
      console.log('\n--- Console Errors ---');
      errors.slice(0, 5).forEach(err => console.log(`  ${err}`));
    }

    // Clean up
    fs.unlinkSync(tmpPath);

    return result;

  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

testObject73InUI()
  .then(result => {
    process.exit(result && result.success ? 0 : 1);
  })
  .catch(err => {
    console.error('Test failed:', err.message);
    process.exit(1);
  });
