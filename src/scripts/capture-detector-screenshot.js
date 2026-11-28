#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const http = require('http');

function contentTypeForPath(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2'
  };
  return map[ext] || 'application/octet-stream';
}

function loadPuppeteer() {
  try {
    return require('puppeteer');
  } catch (_) {
    return require('puppeteer-core');
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startStaticServer(rootDir) {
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
    res.writeHead(200, {
      'Content-Type': contentTypeForPath(resolved),
      'Cache-Control': 'no-store'
    });
    res.end(fs.readFileSync(resolved));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`
      });
    });
  });
}

async function selectPage(page, pageNumber) {
  if (!(pageNumber > 1)) return;
  await page.waitForFunction(
    () => {
      const pageSel = document.getElementById('pageSel');
      return pageSel && pageSel.options && pageSel.options.length > 0;
    },
    { timeout: 30000 }
  );
  await page.evaluate((requestedPage) => {
    const pageSel = document.getElementById('pageSel');
    if (!pageSel) return;
    const wanted = Array.from(pageSel.options).find((option) => {
      const raw = String(option.value || '');
      return raw === String(requestedPage) || raw === String(requestedPage - 1);
    });
    if (!wanted) return;
    pageSel.value = wanted.value;
    pageSel.dispatchEvent(new Event('change', { bubbles: true }));
  }, pageNumber);
  await sleep(1500);
}

async function enableTextboxOverlay(page) {
  await page.waitForSelector('#showTextboxesToggle', { timeout: 30000 });
  const toggleState = await page.$eval('#showTextboxesToggle', (button) => ({
    ariaPressed: button.getAttribute('aria-pressed'),
    text: String(button.textContent || '')
  }));
  const pressed = String(toggleState.ariaPressed || '') === 'true'
    || /hide textboxes/i.test(toggleState.text);
  if (!pressed) {
    await page.click('#showTextboxesToggle');
    await sleep(1200);
  }
}

async function waitForRenderedPage(page) {
  await page.waitForFunction(
    () => {
      const canvases = Array.from(document.querySelectorAll('#outputContainer canvas'));
      return canvases.some((canvas) => canvas.getBoundingClientRect().width > 50 && canvas.getBoundingClientRect().height > 50);
    },
    { timeout: 30000 }
  );
}

async function currentPageClip(page) {
  return page.evaluate(() => {
    const hosts = Array.from(document.querySelectorAll('#outputContainer > *'));
    const currentIndex = Number(window.__currentPageIndex);
    const host = Number.isInteger(currentIndex) && hosts[currentIndex]
      ? hosts[currentIndex]
      : hosts.find((node) => node.querySelector('canvas'));
    if (!host) return null;
    host.scrollIntoView({ block: 'start', inline: 'nearest' });
    const rect = host.getBoundingClientRect();
    return {
      x: Math.max(0, Math.floor(rect.left)),
      y: Math.max(0, Math.floor(rect.top)),
      width: Math.ceil(rect.width),
      height: Math.ceil(rect.height)
    };
  });
}

async function main() {
  const pdfPath = process.argv[2];
  const pageNumber = Number(process.argv[3] || 1);
  const outputPath = process.argv[4] || path.resolve(process.cwd(), `detector-page-${pageNumber}.png`);
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    throw new Error(`PDF not found: ${pdfPath || '(missing)'}`);
  }

  const rootDir = path.resolve(__dirname, '..');
  const { server, baseUrl } = await startStaticServer(rootDir);
  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    headless: true,
    defaultViewport: { width: 1600, height: 2200, deviceScaleFactor: 1 },
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/debug.html`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('#file', { timeout: 30000 });
    const fileInput = await page.$('#file');
    if (!fileInput) throw new Error('Could not find #file');
    await fileInput.uploadFile(path.resolve(pdfPath));
    await waitForRenderedPage(page);
    await selectPage(page, pageNumber);
    await waitForRenderedPage(page);
    await enableTextboxOverlay(page);
    await sleep(1200);

    const clip = await currentPageClip(page);
    if (!clip || !(clip.width > 0 && clip.height > 0)) {
      throw new Error('Could not resolve a visible page clip');
    }
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    await page.screenshot({
      path: outputPath,
      clip
    });
    console.log(outputPath);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exitCode = 1;
});
