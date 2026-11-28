#!/usr/bin/env node

/**
 * Debug test with network request logging to identify 404 errors
 */

const puppeteer = require('puppeteer');
const path = require('path');
const http = require('http');
const fs = require('fs');

function startServer(rootDir) {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let filePath = reqUrl.pathname === '/' ? '/debug.html' : reqUrl.pathname;
    const cleaned = decodeURIComponent(filePath).replace(/^[\\\/]+/, '');
    const resolved = path.resolve(rootDir, cleaned);

    if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved)) {
      console.log(`❌ 404: ${filePath}`);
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

    console.log(`✓ 200: ${filePath}`);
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

async function testWithNetworkLog() {
  console.log('\n═══════════════════════════════════════════════════════');
  console.log('   Network Request Debug Test');
  console.log('═══════════════════════════════════════════════════════\n');

  const rootDir = path.join(__dirname, '..');
  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';

  if (!fs.existsSync(pdfPath)) {
    console.error('❌ PDF not found:', pdfPath);
    process.exit(1);
  }

  const { server, url } = await startServer(rootDir);
  console.log(`Server started: ${url}\n`);

  let browser;
  const networkRequests = [];
  const failedRequests = [];

  try {
    browser = await puppeteer.launch({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const page = await browser.newPage();

    // Track all network requests
    page.on('request', request => {
      networkRequests.push({
        url: request.url(),
        method: request.method(),
        resourceType: request.resourceType()
      });
    });

    page.on('requestfailed', request => {
      failedRequests.push({
        url: request.url(),
        failure: request.failure()
      });
    });

    page.on('response', response => {
      if (response.status() === 404) {
        console.log(`\n🔴 404 Response: ${response.url()}`);
      }
    });

    console.log('--- Loading debug.html ---\n');
    await page.goto(`${url}/debug.html`, { waitUntil: 'networkidle0' });
    console.log('\n✓ debug.html loaded\n');

    // Upload PDF
    const fileInput = await page.$('input[type="file"]');
    if (!fileInput) {
      throw new Error('File input not found!');
    }

    const tmpPath = '/tmp/puppeteer-test-aat.pdf';
    fs.copyFileSync(pdfPath, tmpPath);
    await fileInput.uploadFile(tmpPath);
    console.log('✓ PDF file uploaded\n');

    await new Promise(resolve => setTimeout(resolve, 3000));

    console.log('\n═══════════════════════════════════════════════════════');
    console.log('                  NETWORK ANALYSIS');
    console.log('═══════════════════════════════════════════════════════\n');

    console.log(`Total requests: ${networkRequests.length}`);
    console.log(`Failed requests: ${failedRequests.length}\n`);

    if (failedRequests.length > 0) {
      console.log('--- Failed Requests ---');
      failedRequests.forEach(req => {
        console.log(`  ❌ ${req.url}`);
        console.log(`     Reason: ${req.failure?.errorText || 'unknown'}`);
      });
    }

    console.log('\n--- All Requests (by type) ---');
    const byType = {};
    networkRequests.forEach(req => {
      const type = req.resourceType;
      if (!byType[type]) byType[type] = [];
      const filename = req.url.split('/').pop().split('?')[0] || req.url;
      byType[type].push(filename);
    });

    Object.keys(byType).sort().forEach(type => {
      console.log(`\n${type}:`);
      byType[type].forEach(file => console.log(`  - ${file}`));
    });

    // Check if pdfanalyzer.js was loaded
    const pdfAnalyzerLoaded = networkRequests.some(req =>
      req.url.includes('pdfanalyzer.js')
    );
    console.log(`\n\n🔍 pdfanalyzer.js loaded: ${pdfAnalyzerLoaded ? '✅ YES' : '❌ NO'}`);

    // Clean up
    fs.unlinkSync(tmpPath);

    console.log('\n═══════════════════════════════════════════════════════\n');

  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

testWithNetworkLog()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('\n❌ Test crashed:', err.message);
    console.error(err.stack);
    process.exit(1);
  });
