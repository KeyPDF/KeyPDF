#!/usr/bin/env node

/**
 * Comprehensive timing - measures EVERYTHING from page load to final output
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

async function measureEverything(pdfPath) {
  const TOTAL_START = Date.now();
  console.log(`\n=== COMPREHENSIVE TIMING ANALYSIS ===`);
  console.log(`PDF: ${path.basename(pdfPath)}\n`);

  const rootDir = path.join(__dirname, '..');
  const pdfBytes = fs.readFileSync(pdfPath);
  const base64 = pdfBytes.toString('base64');

  const serverStart = Date.now();
  const { server, url } = await startStaticServer(rootDir);
  console.log(`✓ Server startup: ${Date.now() - serverStart}ms`);

  let browser;
  try {
    const browserStart = Date.now();
    browser = await puppeteer.launch({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    console.log(`✓ Browser launch: ${Date.now() - browserStart}ms`);

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 2 });

    const navStart = Date.now();
    await page.goto(`${url}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof window.renderPdfToImages === 'function');
    console.log(`✓ Page load + wait for ready: ${Date.now() - navStart}ms`);

    // Inject comprehensive timing into the page
    await page.evaluate(() => {
      window.__TIMING = {
        start: performance.now(),
        marks: []
      };

      window.__mark = (label) => {
        const now = performance.now();
        window.__TIMING.marks.push({ label, time: now, delta: now - window.__TIMING.start });
      };
    });

    console.log(`\n--- Browser-side timing ---`);

    const renderStart = Date.now();
    const timing = await page.evaluate(async (b64) => {
      window.__mark('START');

      // Decode base64
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      window.__mark('PDF bytes decoded');

      // Render
      const results = await window.renderPdfToImages(bytes, { format: 'png', outputScale: 2 });
      window.__mark('renderPdfToImages complete');

      return {
        marks: window.__TIMING.marks,
        totalMs: performance.now() - window.__TIMING.start
      };
    }, base64);

    const nodeRenderTime = Date.now() - renderStart;

    console.log(`Browser reports ${timing.totalMs.toFixed(2)}ms total`);
    console.log(`\nTimeline:`);
    for (let i = 0; i < timing.marks.length; i++) {
      const mark = timing.marks[i];
      const prev = i > 0 ? timing.marks[i-1] : { time: 0 };
      const delta = mark.time - prev.time;
      console.log(`  ${mark.label.padEnd(30)} @ ${mark.delta.toFixed(2)}ms (+${delta.toFixed(2)}ms)`);
    }

    console.log(`\nNode.js measured render: ${nodeRenderTime}ms`);
    console.log(`Discrepancy: ${Math.abs(nodeRenderTime - timing.totalMs).toFixed(2)}ms`);

    const TOTAL_TIME = Date.now() - TOTAL_START;
    console.log(`\n⏱️  TOTAL END-TO-END: ${TOTAL_TIME}ms (${(TOTAL_TIME/1000).toFixed(2)}s)`);

  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

const pdfPath = process.argv[2] || '/home/tim/Documents/bugs on pdf js/layout/tracemonkey_freetext-dec.pdf';
measureEverything(pdfPath).catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
