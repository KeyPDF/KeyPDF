// Chromium-backed renderer: run the existing viewer in headless Chromium and
// export pages to PNG/JPEG buffers. This matches browser rendering much closer
// than node-canvas when blend modes/alpha are involved.

const fs = require('fs');
const path = require('path');
const http = require('http');

function contentTypeForPath(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript';
    case '.css':
      return 'text/css';
    case '.wasm':
      return 'application/wasm';
    case '.ttf':
      return 'font/ttf';
    case '.otf':
      return 'font/otf';
    case '.woff':
      return 'font/woff';
    case '.woff2':
      return 'font/woff2';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    default:
      return 'application/octet-stream';
  }
}

function loadPuppeteer() {
  try {
    return require('puppeteer');
  } catch (_err) {
    try {
      return require('puppeteer-core');
    } catch (err) {
      throw new Error('Missing puppeteer. Install puppeteer or puppeteer-core.');
    }
  }
}

function resolveExecutablePath(customPath) {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const envPath =
    process.env.PUPPETEER_EXECUTABLE_PATH ||
    process.env.CHROME_BIN ||
    process.env.CHROMIUM_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function safeResolve(rootDir, urlPath) {
  const cleaned = urlPath.replace(/^[\\/]+/, '');
  const resolved = path.resolve(rootDir, cleaned);
  if (!resolved.startsWith(rootDir)) return null;
  return resolved;
}

async function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    if (!req.url) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    let filePath = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
    filePath = safeResolve(rootDir, decodeURIComponent(filePath));
    if (!filePath) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentTypeForPath(filePath),
      'Cache-Control': 'no-store'
    });
    res.end(data);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}` };
}

function loadPdfBytes(pdfInput) {
  if (pdfInput instanceof Uint8Array) return Buffer.from(pdfInput);
  if (Buffer.isBuffer(pdfInput)) return pdfInput;
  if (typeof pdfInput === 'string') return fs.readFileSync(pdfInput);
  throw new Error('pdfInput must be a file path, Buffer, or Uint8Array.');
}

function dataUrlToBuffer(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const idx = dataUrl.indexOf(',');
  if (idx === -1) return null;
  const b64 = dataUrl.slice(idx + 1);
  return Buffer.from(b64, 'base64');
}

async function convertPdfToImagesChromium(pdfInput, options = {}) {
  const puppeteer = loadPuppeteer();
  const rootDir = path.join(__dirname, '..');
  const pdfBytes = loadPdfBytes(pdfInput);
  const base64 = pdfBytes.toString('base64');
  const fmt = (options.format || 'png').toLowerCase();
  const pages = Array.isArray(options.pages) ? options.pages : undefined;
  const devicePixelRatio = Number.isFinite(options.devicePixelRatio)
    ? options.devicePixelRatio
    : Number(process.env.PDF_DEVICE_PIXEL_RATIO || '') || 1;

  const { server, url } = await startStaticServer(rootDir);
  let browser = null;
  try {
    const executablePath = resolveExecutablePath(options.executablePath);
    if (puppeteer._isPuppeteerCore && !executablePath) {
      throw new Error('puppeteer-core requires an explicit Chromium executablePath (set CHROME_BIN or pass options.executablePath).');
    }
    const launchOptions = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage'
      ]
    };
    if (executablePath) {
      launchOptions.executablePath = executablePath;
    }
    browser = await puppeteer.launch(launchOptions);
    const page = await browser.newPage();

    // Capture console logs from the page
    const consoleLogs = [];
    page.on('console', msg => {
      const type = msg.type();
      const text = msg.text();
      consoleLogs.push({ type, text });
    });
    page.on('pageerror', err => consoleLogs.push({ type: 'pageerror', text: err.message }));
    page.on('requestfailed', req => consoleLogs.push({ type: 'reqfail', text: req.url() + ' ' + (req.failure()?.errorText || '') }));

    await page.setViewport({
      width: 1280,
      height: 1800,
      deviceScaleFactor: Math.max(0.5, devicePixelRatio)
    });
    await page.goto(`${url}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof window.renderPdfToImages === 'function');

    const renderOpts = {
      pages,
      format: fmt,
      collectTrace: !!options.collectTrace,
      outputScale: devicePixelRatio
    };
    if (options.password) {
      renderOpts.password = options.password;
    }
    const rendered = await page.evaluate(async (b64, opts) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      const render = window.renderPdfToImages;
      if (typeof render !== 'function') {
        throw new Error('renderPdfToImages is not available in the viewer');
      }
      const format = (opts && opts.format) ? String(opts.format).toLowerCase() : 'png';
      const mime = (format === 'jpg' || format === 'jpeg') ? 'image/jpeg' : 'image/png';
      const collectTrace = !!(opts && opts.collectTrace);
      if (collectTrace && window.__PDF_ENGINE_TRACE__ && typeof window.__PDF_ENGINE_TRACE__.clear === 'function') {
        window.__PDF_ENGINE_TRACE__.clear();
      }
      const results = await render(bytes, opts || {});

      const sanitize = (value, seen) => {
        if (value == null) return value;
        const t = typeof value;
        if (t === 'string' || t === 'number' || t === 'boolean') return value;
        if (t !== 'object') return String(value);
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        if (value instanceof Uint8Array) {
          return { __type: 'Uint8Array', length: value.length };
        }
        if (value instanceof ArrayBuffer) {
          return { __type: 'ArrayBuffer', byteLength: value.byteLength };
        }
        const isCanvas = value && typeof value.getContext === 'function' &&
          typeof value.width === 'number' && typeof value.height === 'number';
        if (isCanvas) {
          return { __type: 'Canvas', width: value.width, height: value.height };
        }
        const isImage = value && (value.tagName === 'IMG' || (value instanceof Image));
        if (isImage) {
          return {
            __type: 'Image',
            width: value.naturalWidth || value.width || 0,
            height: value.naturalHeight || value.height || 0
          };
        }
        if (value instanceof ImageData) {
          return { __type: 'ImageData', width: value.width, height: value.height };
        }
        if (value instanceof Element) {
          return { __type: 'Element', tagName: value.tagName || 'unknown' };
        }
        if (Array.isArray(value)) {
          return value.map((entry) => sanitize(entry, seen));
        }
        const out = {};
        for (const key of Object.keys(value)) {
          out[key] = sanitize(value[key], seen);
        }
        return out;
      };

      let trace = null;
      let debugInfo = null;
      if (collectTrace) {
        const events = (window.__PDF_ENGINE_TRACE__ && Array.isArray(window.__PDF_ENGINE_TRACE__.events))
          ? window.__PDF_ENGINE_TRACE__.events
          : [];
        const seen = new WeakSet();
        const cleaned = events.map((ev) => sanitize(ev, seen));
        trace = cleaned;

        // Also capture debugInfo array from the main.js module
        // debugInfo is accessed via window.__pdfGetDebugInfo() function
        if (typeof window.__pdfGetDebugInfo === 'function') {
          debugInfo = window.__pdfGetDebugInfo() || [];
        } else {
          debugInfo = [];
        }
      }

      return (results || []).map((r) => {
        return {
          ok: !!(r && r.ok),
          pageIndex: r && r.pageIndex,
          pageNumber: r && r.pageNumber,
          width: r && r.width,
          height: r && r.height,
          error: r && r.error ? String(r.error) : null,
          containerId: r && r.containerId || null,
          dataUrl: r && typeof r.dataUrl === 'string' ? r.dataUrl : null,
          trace,
          debugInfo
        };
      });
    }, base64, renderOpts);

    // Screenshot each rendered page container (captures canvas + DOM text layer)
    const output = [];
    for (const r of rendered) {
      let dataUrl = typeof r.dataUrl === 'string' ? r.dataUrl : null;
      let buffer = dataUrl ? dataUrlToBuffer(dataUrl) : null;
      if (!buffer && r.containerId) {
        // Use page.screenshot with clip to capture at the viewport's deviceScaleFactor
        buffer = await page.screenshot({
          type: fmt === 'jpg' ? 'jpeg' : 'png',
          clip: { x: 0, y: 0, width: r.width || 612, height: r.height || 792 }
        });
        dataUrl = `data:image/${fmt === 'jpg' ? 'jpeg' : 'png'};base64,${buffer.toString('base64')}`;
      }
      output.push({
        ok: !!r.ok && !!(buffer || dataUrl),
        pageIndex: r.pageIndex,
        pageNumber: r.pageNumber,
        width: r.width,
        height: r.height,
        error: r.error || (!buffer && !dataUrl ? 'Rendered page did not provide image data' : null),
        buffer,
        dataUrl,
        trace: r.trace || null,
        debugInfo: r.debugInfo || null,
        consoleLogs: consoleLogs || []
      });
    }
    return output;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (_err) {}
    }
    server.close();
  }
}

async function convertPdfPagesChromium(pdfPath, pages, options = {}) {
  const pageArray =
    pages == null
      ? undefined
      : Array.isArray(pages)
        ? pages
        : [pages];
  const fmt = options.format || 'png';
  return convertPdfToImagesChromium(pdfPath, { ...options, pages: pageArray, format: fmt });
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    let input = null;
    let format = null;
    let dpr = null;
    let executablePath = null;
    let outputDir = null;
    const pages = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--chrome' || arg === '--executable-path') {
        executablePath = args[i + 1];
        i++;
        continue;
      }
      if (arg.startsWith('--chrome=')) {
        executablePath = arg.split('=')[1] || null;
        continue;
      }
      if (arg.startsWith('--executable-path=')) {
        executablePath = arg.split('=')[1] || null;
        continue;
      }
      if (arg === '--format') {
        format = args[i + 1];
        i++;
        continue;
      }
      if (arg.startsWith('--format=')) {
        format = arg.split('=')[1] || null;
        continue;
      }
      if (arg === '--dpr' || arg === '--device-pixel-ratio') {
        dpr = parseFloat(args[i + 1]);
        i++;
        continue;
      }
      if (arg.startsWith('--dpr=')) {
        dpr = parseFloat(arg.split('=')[1]);
        continue;
      }
      if (arg === '--out-dir' || arg === '--output-dir') {
        outputDir = args[i + 1];
        i++;
        continue;
      }
      if (arg.startsWith('--out-dir=')) {
        outputDir = arg.split('=')[1] || null;
        continue;
      }
      if (arg.startsWith('--output-dir=')) {
        outputDir = arg.split('=')[1] || null;
        continue;
      }
      if (!input && !arg.startsWith('-')) {
        input = arg;
        continue;
      }
      const num = parseInt(arg, 10);
      if (Number.isFinite(num)) {
        pages.push(num);
      }
    }

    if (!input) {
      console.error('Usage: node node/chromium-pdf-to-image.js <pdfPath> [pageNumbers...] --out-dir <dir>');
      console.error('  Options: --chrome <path> --format png|jpg --dpr <number> --out-dir <dir>');
      process.exit(1);
    }
    if (!outputDir) {
      console.error('Error: --out-dir is required. Use a folder like /tmp/debug-<name>.');
      process.exit(1);
    }
    const pageList = pages.length ? pages : undefined;
    const results = await convertPdfPagesChromium(input, pageList, {
      format: format || undefined,
      devicePixelRatio: Number.isFinite(dpr) ? dpr : undefined,
      executablePath: executablePath || undefined
    });
    fs.mkdirSync(outputDir, { recursive: true });
    const base = path.basename(input, path.extname(input)) || 'page';
    for (const r of results) {
      if (!r.ok || !r.buffer) {
        console.error('Failed render', r.pageNumber || r.pageIndex, r.error || 'unknown error');
        continue;
      }
      const outPath = `${base}-page-${r.pageNumber || r.pageIndex + 1}-chromium.png`;
      const fullOutPath = path.join(outputDir, outPath);
      fs.writeFileSync(fullOutPath, r.buffer);
      console.log('Saved', fullOutPath, `${r.width}x${r.height}`);

      // DEBUG: Print ALL console logs
      if (r.consoleLogs && r.consoleLogs.length > 0) {
        console.log(`\n=== CONSOLE LOGS (${r.consoleLogs.length} total) ===`);
        r.consoleLogs.forEach(log => console.log(`[${log.type}] ${log.text}`));
      } else {
        console.log('\n=== NO CONSOLE LOGS CAPTURED ===');
      }
    }
  })().catch(err => {
    console.error('Chromium conversion failed:', err.message);
    process.exit(1);
  });
}

module.exports = { convertPdfToImagesChromium, convertPdfPagesChromium };
