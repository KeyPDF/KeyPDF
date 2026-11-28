#!/usr/bin/env node

/**
 * Simple test: check if object 73 entry exists in xref after parsing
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
      res.writeHead(404);
      res.end('Not Found');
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
      'Cache-Control': 'no-store'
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

async function test() {
  console.log('\n=== Checking XRef Entry for Object 73 ===\n');

  const rootDir = path.join(__dirname, '..');
  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';

  const { server, url } = await startServer(rootDir);
  let browser;

  try {
    browser = await puppeteer.launch({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const page = await browser.newPage();
    await page.goto(`${url}/debug.html`, { waitUntil: 'networkidle0' });

    // Upload PDF
    const fileInput = await page.$('input[type="file"]');
    const tmpPath = '/tmp/test-xref-73.pdf';
    fs.copyFileSync(pdfPath, tmpPath);
    await fileInput.uploadFile(tmpPath);

    // Wait for parse
    await new Promise(resolve => setTimeout(resolve, 3000));

    // Check xref entries
    const result = await page.evaluate(() => {
      // Access the xrefEntries Map from the main.js scope
      // It should be accessible via window or global scope
      const xrefEntries = window.xrefEntries || window.__xrefEntries;

      if (!xrefEntries || typeof xrefEntries.get !== 'function') {
        return { error: 'xrefEntries not accessible' };
      }

      const entry73 = xrefEntries.get(73);

      return {
        hasEntry: !!entry73,
        entry: entry73 ? {
          type: entry73.type,
          objStm: entry73.objStm,
          index: entry73.index,
          offset: entry73.offset
        } : null,
        totalEntries: xrefEntries.size,
        // Sample a few entries
        samples: {
          e0: xrefEntries.get(0),
          e1: xrefEntries.get(1),
          e71: xrefEntries.get(71),
          e72: xrefEntries.get(72),
          e73: xrefEntries.get(73),
          e74: xrefEntries.get(74)
        }
      };
    });

    console.log('--- XRef Check Result ---');
    console.log(`Total xref entries: ${result.totalEntries || 'N/A'}`);

    if (result.error) {
      console.log(`❌ Error: ${result.error}`);
    } else {
      console.log(`\n✓ Entry 73 exists: ${result.hasEntry ? 'YES' : 'NO'}`);

      if (result.hasEntry) {
        console.log(`✅ Object 73 found in xref!`);
        console.log(`   Type: ${result.entry.type}`);
        if (result.entry.type === 'compressed') {
          console.log(`   ObjStm: ${result.entry.objStm}`);
          console.log(`   Index: ${result.entry.index}`);
        } else {
          console.log(`   Offset: ${result.entry.offset}`);
        }
      } else {
        console.log(`❌ Object 73 NOT in xref`);
      }

      console.log('\n--- Sample entries ---');
      console.log('Entry 0:', JSON.stringify(result.samples.e0));
      console.log('Entry 1:', JSON.stringify(result.samples.e1));
      console.log('Entry 71:', JSON.stringify(result.samples.e71));
      console.log('Entry 72:', JSON.stringify(result.samples.e72));
      console.log('Entry 73:', JSON.stringify(result.samples.e73));
      console.log('Entry 74:', JSON.stringify(result.samples.e74));
    }

    fs.unlinkSync(tmpPath);
    console.log('\n');

    return result.hasEntry;

  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

test()
  .then(success => process.exit(success ? 0 : 1))
  .catch(err => {
    console.error('\n❌ Test failed:', err.message);
    process.exit(1);
  });
