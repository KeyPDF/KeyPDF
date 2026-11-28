const fs = require('fs');
const path = require('path');
const http = require('http');

function loadPuppeteer() {
  try {
    return require('puppeteer');
  } catch (_) {
    return require('puppeteer-core');
  }
}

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

async function startStaticServer(rootDir) {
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`
  };
}

function usage() {
  console.log('Usage: node node/debug-rebuild-textbox.js <pdfPath> <textboxIndex>');
}

async function main() {
  const pdfPath = process.argv[2];
  const textboxIndex = Number(process.argv[3] || 23);
  if (!pdfPath || !Number.isFinite(textboxIndex) || textboxIndex < 1) {
    usage();
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`PDF not found: ${pdfPath}`);
  }

  const rootDir = path.resolve(__dirname, '..');
  const { server, baseUrl } = await startStaticServer(rootDir);
  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const logs = [];
  page.on('console', (msg) => {
    logs.push(`[${msg.type()}] ${msg.text()}`);
  });

  try {
    await page.setViewport({ width: 1600, height: 1200, deviceScaleFactor: 1 });
    await page.goto(`${baseUrl}/debug.html`, { waitUntil: 'load', timeout: 30000 });
    const fileInput = await page.$('#file');
    if (!fileInput) throw new Error('Could not find #file');
    await fileInput.uploadFile(path.resolve(pdfPath));
    await page.waitForFunction(
      () => {
        const host = document.getElementById('outputContainer');
        return !!(host && Array.isArray(host.__pdfTextLines) && host.__pdfTextLines.length);
      },
      { timeout: 30000 }
    );
    await page.waitForTimeout?.(2500);

    const result = await page.evaluate(async (targetIndex) => {
      const host = document.getElementById('outputContainer');
      const lines = host && Array.isArray(host.__pdfTextLines) ? host.__pdfTextLines : [];
      const line = lines[targetIndex - 1];
      if (!line) {
        return {
          error: `Textbox ${targetIndex} not found`,
          lineCount: lines.length
        };
      }
      const originalText = String(line.text || '');
      const editedText = originalText.slice(0, -1);
      const originalOperators = Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [];
      const originalRuns = Array.isArray(line.runs)
        ? line.runs.map((run) => ({
            text: String(run && run.text || ''),
            font: run && run.font ? String(run.font) : null,
            charSpacing: Number(run && run.charSpacing) || 0,
            wordSpacing: Number(run && run.wordSpacing) || 0
          }))
        : [];
      const rebuilt = typeof host.__pdfRebuildTextboxOperators === 'function'
        ? host.__pdfRebuildTextboxOperators(line.id, editedText)
        : [];
      await new Promise((resolve) => setTimeout(resolve, 500));
      const rebuiltLine = (host.__pdfTextLines || []).find((item) => item && item.id === line.id) || line;
      const layer = document.querySelector(`.custom-rebuilt-textbox-layer[data-line-id="${line.id}"]`);
      return {
        textboxIndex: targetIndex,
        lineId: line.id,
        originalText,
        editedText,
        originalOperators,
        rebuiltOperators: Array.isArray(rebuilt) ? rebuilt.slice() : [],
        originalRuns,
        rebuiltText: String(rebuiltLine.rebuiltText || ''),
        rebuiltGlyphPlacements: Array.isArray(rebuiltLine.rebuiltGlyphPlacements) ? rebuiltLine.rebuiltGlyphPlacements.length : 0,
        layerTag: layer ? layer.tagName : null,
        layerHtml: layer ? layer.outerHTML.slice(0, 800) : null
      };
    }, textboxIndex);

    console.log(JSON.stringify({
      pdfPath: path.resolve(pdfPath),
      textboxIndex,
      result,
      relevantLogs: logs.filter((line) => /Tj skipped|Missing|Rebuild|textbox|glyph/i.test(line)).slice(-200)
    }, null, 2));
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
