#!/usr/bin/env node
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const http = require('http');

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
    const contentType = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(resolved));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function main() {
  const pdfPath = '/home/tim/Downloads/Hello world this is two lines.pdf';
  const rootDir = path.resolve(__dirname, '..');
  const { server, baseUrl } = await startServer(rootDir);
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });

  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/debug.html`, { waitUntil: 'load' });
    const fileInput = await page.$('#file');
    await fileInput.uploadFile(path.resolve(pdfPath));
    await page.waitForFunction(() => {
      const host = document.getElementById('outputContainer');
      return !!(host && Array.isArray(host.__pdfTextLines) && host.__pdfTextLines.length);
    }, { timeout: 30000 });

    const info = await page.evaluate(() => {
      const host = document.getElementById('outputContainer');
      const fontCache = host.__pdfFontCache;
      const lines = host.__pdfTextLines;
      const line = lines[0];
      const run = line && line.runs && line.runs[0];

      return {
        cacheType: fontCache instanceof Map ? 'Map' : (typeof fontCache === 'object' ? 'Object' : typeof fontCache),
        cacheKeys: fontCache instanceof Map ? Array.from(fontCache.keys()) : Object.keys(fontCache || {}),
        runFontName: run && run.font,
        sampleEntry: fontCache instanceof Map
          ? (fontCache.size > 0 ? fontCache.get(Array.from(fontCache.keys())[0]) : null)
          : (fontCache && Object.keys(fontCache)[0] ? fontCache[Object.keys(fontCache)[0]] : null)
      };
    });

    console.log('Font Cache Info:');
    console.log('  Type:', info.cacheType);
    console.log('  Keys:', info.cacheKeys);
    console.log('  Run font name:', info.runFontName);
    console.log('\nSample entry structure:');
    console.log(JSON.stringify(info.sampleEntry, null, 2));

  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
