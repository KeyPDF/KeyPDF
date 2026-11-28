#!/usr/bin/env node

/**
 * Full Puppeteer test for debug.html - shows everything
 */

const puppeteer = require('puppeteer');
const path = require('path');
const http = require('http');
const fs = require('fs');

function startServer(rootDir) {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let filePath = reqUrl.pathname === '/' ? '/debug.html' : reqUrl.pathname;
    const cleaned = decodeURIComponent(filePath).replace(/^[\\/]+/, '');
    const resolved = path.resolve(rootDir, cleaned);

    if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved)) {
      res.writeHead(404);
      res.end('Not Found: ' + filePath);
      return;
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      res.writeHead(403);
      res.end('Directory listing not allowed');
      return;
    }

    const data = fs.readFileSync(resolved);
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
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    res.end(data);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function testDebugHtml() {
  console.log('\n═══════════════════════════════════════════════════════');
  console.log('   Puppeteer Test: debug.html + AAT_page3.pdf');
  console.log('═══════════════════════════════════════════════════════\n');

  const rootDir = path.join(__dirname, '..');
  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';

  if (!fs.existsSync(pdfPath)) {
    console.error('❌ PDF not found:', pdfPath);
    process.exit(1);
  }

  const { server, url } = await startServer(rootDir);
  console.log(`✓ Server started: ${url}`);

  let browser;
  const allLogs = [];
  const errors = [];

  try {
    console.log('\n--- Launching Browser ---');
    browser = await puppeteer.launch({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    console.log('✓ Browser launched');

    const page = await browser.newPage();

    // Capture ALL console output
    page.on('console', msg => {
      const text = msg.text();
      const type = msg.type();
      allLogs.push({ type, text });

      // Show ALL logs in real-time
      console.log(`  [${type}] ${text}`);

      if (type === 'error') {
        errors.push(text);
      }
    });

    console.log('\n--- Loading debug.html ---');
    await page.goto(`${url}/debug.html`, { waitUntil: 'networkidle0' });

    // Enable verbose xref logging and main-thread analyzer fallback
    await page.evaluate(() => {
      window.__PDF_VERBOSE_XREF_MAP__ = true;
      window.__PDF_ALLOW_MAIN_THREAD_ANALYZER_FALLBACK__ = true;
    });

    console.log('✓ debug.html loaded (with analyzer fallback enabled)');

    console.log('\n--- Uploading PDF ---');
    const fileInput = await page.$('input[type="file"]');
    if (!fileInput) {
      throw new Error('File input not found!');
    }

    // Upload PDF
    const tmpPath = '/tmp/puppeteer-test-aat.pdf';
    fs.copyFileSync(pdfPath, tmpPath);
    await fileInput.uploadFile(tmpPath);
    console.log('✓ PDF file uploaded');

    console.log('\n--- Waiting for PDF to parse (5 seconds) ---');
    await new Promise(resolve => setTimeout(resolve, 5000));

    console.log('\n--- Attempting to view Object 73 0 ---');
    const result = await page.evaluate(() => {
      // Check available functions
      const hasShow = typeof window.show === 'function';
      const hasGetObjectByKey = typeof window.getObjectByKey === 'function';

      if (!hasShow && !hasGetObjectByKey) {
        return {
          error: 'Neither show() nor getObjectByKey() found',
          hasShow,
          hasGetObjectByKey
        };
      }

      // Try to show object 73
      if (hasShow) {
        try {
          window.show('73 0');
        } catch (e) {
          return { error: 'show() threw error: ' + e.message };
        }
      }

      // Wait a bit for DOM update
      return new Promise(resolve => {
        setTimeout(() => {
          const $out = document.getElementById('out');
          if (!$out) {
            resolve({ error: 'Output element #out not found' });
            return;
          }

          const content = $out.textContent || '';

          // Check for error message
          if (content.includes('Object 73 0 not found')) {
            resolve({
              success: false,
              error: 'Object 73 0 not found',
              contentPreview: content.substring(0, 100)
            });
            return;
          }

          // Check if object was displayed
          if (content.includes('73 0 obj') || content.includes('9792')) {
            resolve({
              success: true,
              message: 'Object 73 0 displayed successfully!',
              contentPreview: content.substring(0, 200)
            });
            return;
          }

          // Unknown state
          resolve({
            success: false,
            message: 'Unexpected output',
            contentPreview: content.substring(0, 200)
          });
        }, 1000);
      });
    });

    console.log('\n═══════════════════════════════════════════════════════');
    console.log('                    TEST RESULTS');
    console.log('═══════════════════════════════════════════════════════\n');

    if (result.error) {
      console.log('❌ ERROR:', result.error);
    } else if (result.success) {
      console.log('✅ SUCCESS:', result.message);
      console.log('\nContent Preview:');
      console.log('  ', result.contentPreview);
    } else {
      console.log('⚠️  UNCLEAR:', result.message);
      console.log('\nContent Preview:');
      console.log('  ', result.contentPreview);
    }

    // Check for version marker
    console.log('\n--- Checking for Fix Version Marker ---');
    const hasVersionMarker = allLogs.some(log =>
      log.text.includes('PDFAnalyzer') && log.text.includes('ObjStm') && log.text.includes('fix')
    );
    console.log(hasVersionMarker ?
      '✅ Fix version marker found - code is loaded' :
      '❌ Fix version marker NOT found - old code may be cached'
    );

    // Check for ObjStm processing
    console.log('\n--- Checking ObjStm Processing ---');
    const objStmLogs = allLogs.filter(log =>
      log.text.includes('ObjStm decode') || log.text.includes('ObjStm expand')
    );
    console.log(`Found ${objStmLogs.length} ObjStm processing logs`);
    objStmLogs.forEach(log => console.log(`  ${log.text}`));

    // Show all unique log prefixes
    console.log('\n--- Log Summary ---');
    const prefixes = new Set();
    allLogs.forEach(log => {
      const match = log.text.match(/^\[([^\]]+)\]/);
      if (match) prefixes.add(match[1]);
    });
    console.log(`Total logs: ${allLogs.length}`);
    console.log(`Log types: ${Array.from(prefixes).join(', ')}`);

    if (errors.length > 0) {
      console.log('\n--- JavaScript Errors ---');
      errors.slice(0, 5).forEach(err => console.log(`  ${err}`));
    }

    // Clean up
    fs.unlinkSync(tmpPath);

    console.log('\n═══════════════════════════════════════════════════════\n');

    return result.success;

  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

testDebugHtml()
  .then(success => {
    process.exit(success ? 0 : 1);
  })
  .catch(err => {
    console.error('\n❌ Test crashed:', err.message);
    console.error(err.stack);
    process.exit(1);
  });
