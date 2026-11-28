const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const puppeteer = require('puppeteer');
const { PNG } = require('pngjs');

const rootDir = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const options = {
    pdf: null,
    page: 1,
    outDir: '/tmp/pdf-formatting-roundtrip',
    dpi: 144,
    maxDiffPercent: 1
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!options.pdf && !arg.startsWith('-')) {
      options.pdf = path.resolve(arg);
    } else if (arg === '--page') {
      options.page = Number(argv[++i]);
    } else if (arg === '--out') {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === '--dpi') {
      options.dpi = Number(argv[++i]);
    } else if (arg === '--max-diff') {
      options.maxDiffPercent = Number(argv[++i]);
    }
  }
  if (!options.pdf) {
    throw new Error('Usage: node node/test-pdf-formatting-roundtrip.js <pdf> [--page N] [--out DIR] [--max-diff PERCENT]');
  }
  return options;
}

function typeForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.js') return 'application/javascript; charset=utf-8';
  if (ext === '.wasm') return 'application/wasm';
  return 'application/octet-stream';
}

async function startServer() {
  const server = http.createServer((request, response) => {
    const requestPath = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const resolved = path.resolve(rootDir, '.' + requestPath);
    if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      response.writeHead(404);
      response.end('Not found');
      return;
    }
    response.writeHead(200, { 'Content-Type': typeForFile(resolved) });
    response.end(fs.readFileSync(resolved));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

function renderPage(pdfPath, pageNumber, outputPrefix, dpi) {
  const result = spawnSync('pdftoppm', [
    '-f', String(pageNumber),
    '-l', String(pageNumber),
    '-png',
    '-r', String(dpi),
    '-singlefile',
    pdfPath,
    outputPrefix
  ], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error('pdftoppm failed: ' + (result.stderr || result.stdout || 'unknown failure'));
  }
  return outputPrefix + '.png';
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(options.pdf)) {
    throw new Error('PDF does not exist: ' + options.pdf);
  }
  fs.mkdirSync(options.outDir, { recursive: true });

  const { server, url } = await startServer();
  let browser;
  try {
    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(url + '/pdf-formatting.html', { waitUntil: 'networkidle0' });
    await (await page.$('#pdfFileInput')).uploadFile(options.pdf);
    await page.waitForFunction(
      () => document.querySelector('#status').textContent.includes('Comparison complete') ||
        document.querySelector('#status').dataset.tone === 'error',
      { timeout: 90000 }
    );
    if (options.page !== 1) {
      await page.$eval('#pageNumber', (control, selectedPage) => {
        control.value = String(selectedPage);
        control.dispatchEvent(new Event('change', { bubbles: true }));
      }, options.page);
      await page.waitForFunction(
        (selectedPage) => document.querySelector('#status').textContent.includes('Comparison complete for page ' + selectedPage) ||
          document.querySelector('#status').dataset.tone === 'error',
        { timeout: 90000 },
        options.page
      );
    }
    const output = await page.evaluate(() => ({
      status: document.querySelector('#status').textContent,
      tone: document.querySelector('#status').dataset.tone,
      model: JSON.parse(document.querySelector('#modelJson').value),
      restoredBytes: Array.from(window.__pdfFormattingLabState.restoredBytes || [])
    }));
    if (output.tone === 'error' || !output.restoredBytes.length) {
      throw new Error(output.status);
    }
    const restoredPdfPath = path.join(options.outDir, 'restored.pdf');
    fs.writeFileSync(restoredPdfPath, Buffer.from(output.restoredBytes));

    const originalPng = renderPage(options.pdf, options.page, path.join(options.outDir, 'original'), options.dpi);
    const restoredPng = renderPage(restoredPdfPath, 1, path.join(options.outDir, 'restored'), options.dpi);
    const original = PNG.sync.read(fs.readFileSync(originalPng));
    const restored = PNG.sync.read(fs.readFileSync(restoredPng));
    if (original.width !== restored.width || original.height !== restored.height) {
      throw new Error('Render dimensions differ: original ' + original.width + 'x' + original.height +
        ', restored ' + restored.width + 'x' + restored.height);
    }
    const pixelmatch = (await import('pixelmatch')).default;
    const diff = new PNG({ width: original.width, height: original.height });
    const diffPixels = pixelmatch(original.data, restored.data, diff.data, original.width, original.height, {
      threshold: 0.1
    });
    const diffPercent = diffPixels / (original.width * original.height) * 100;
    const diffPath = path.join(options.outDir, 'diff.png');
    fs.writeFileSync(diffPath, PNG.sync.write(diff));
    const report = {
      pdf: options.pdf,
      page: options.page,
      dpi: options.dpi,
      threshold: options.maxDiffPercent,
      pass: diffPercent < options.maxDiffPercent,
      diffPixels,
      totalPixels: original.width * original.height,
      diffPercent,
      elementCount: output.model.page.elements.length,
      fonts: ((output.model.assets && output.model.assets.fonts) || []).map((font) => ({
        name: font.name,
        originalType: font.originalType,
        keyfontStatus: font.keyfont.status
      })),
      browserErrors: errors
    };
    fs.writeFileSync(path.join(options.outDir, 'report.json'), JSON.stringify(report, null, 2));
    console.log((report.pass ? 'PASS' : 'FAIL') + ': page ' + options.page +
      ' pixel diff ' + diffPercent.toFixed(3) + '% (' + diffPixels + '/' + report.totalPixels + ')');
    console.log('Artifacts: ' + options.outDir);
    if (!report.pass || errors.length) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
