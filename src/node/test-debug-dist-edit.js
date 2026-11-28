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

async function main() {
  const pdfPath = process.argv[2];
  if (!pdfPath) {
    throw new Error('Usage: node node/test-debug-dist-edit.js <pdf>');
  }
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`PDF not found: ${pdfPath}`);
  }

  const rootDir = path.resolve(__dirname, '..');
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
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const logs = [];
  page.on('console', async (msg) => {
    let args = [];
    try {
      args = await Promise.all(msg.args().map(async (arg) => {
        try {
          return await arg.jsonValue();
        } catch (_) {
          return String(arg);
        }
      }));
    } catch (_) {}
    logs.push({ type: msg.type(), text: msg.text(), args });
  });
  page.on('pageerror', (err) => logs.push({ type: 'pageerror', text: err.message, args: [] }));
  page.on('requestfailed', (req) => logs.push({
    type: 'reqfail',
    text: `${req.url()} ${req.failure() ? req.failure().errorText : ''}`,
    args: []
  }));

  try {
    await page.setViewport({ width: 1440, height: 1200, deviceScaleFactor: 1 });
    await page.goto(`${baseUrl}/debug.html`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('#file', { timeout: 10000 });
    const fileInput = await page.$('#file');
    await fileInput.uploadFile(path.resolve(pdfPath));
    await page.waitForFunction(
      () => !!document.querySelector('#outputContainer canvas.pdf-main-canvas'),
      { timeout: 30000 }
    );
    await new Promise((resolve) => setTimeout(resolve, 4000));

    const result = await page.evaluate(async (origin) => {
      const recognitionMod = await import(`${origin}/dist/editor/edit-core/textbox-recognition.js`);
      const editMod = await import(`${origin}/dist/editor/edit-core/edit-text.js`);
      const host = document.getElementById('outputContainer');
      if (!host) {
        return { error: 'no outputContainer' };
      }
      const textboxes = recognitionMod.recognizeTextboxesInHost(host) || [];
      if (!textboxes.length) {
        return { error: 'no textboxes found' };
      }
      const textbox = textboxes[0];
      const editorNode = await editMod.openFlowEditor(host, textbox, { textboxKey: 'probe-0' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      const value = String(editorNode && editorNode.value || '');
      const trailingBlock = (value.match(/(?:\n\s*)+$/) || [''])[0];
      return {
        ok: true,
        textboxCount: textboxes.length,
        textbox: {
          left: textbox.left,
          top: textbox.top,
          width: textbox.width,
          height: textbox.height,
          lineCount: textbox.lineCount,
          runIds: Array.isArray(textbox.runIds) ? textbox.runIds.length : 0
        },
        valueLength: value.length,
        newlineCount: (value.match(/\n/g) || []).length,
        trailingNewlineCount: (trailingBlock.match(/\n/g) || []).length,
        textEnd: value.slice(-220),
        tailLines: value.split('\n').slice(-12).map((line) => ({
          raw: line,
          trimmed: line.trim(),
          length: line.length
        }))
      };
    }, baseUrl);

    console.log('=== Dist Edit Result ===');
    console.log(JSON.stringify(result, null, 2));
    console.log('=== Relevant Console Logs ===');
    for (const entry of logs) {
      const text = [entry.text]
        .concat((entry.args || []).map((value) => {
          try {
            return typeof value === 'string' ? value : JSON.stringify(value);
          } catch (_) {
            return String(value);
          }
        }))
        .join(' | ');
      if (/HideLayer|textbox|flow-edit|EditorV2|Preserving source line breaks|pageerror|reqfail/i.test(text)) {
        console.log(`[${entry.type}] ${text}`);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
