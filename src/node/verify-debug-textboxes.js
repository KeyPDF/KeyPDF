const fs = require('fs');
const path = require('path');
const os = require('os');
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function fetchText(source) {
  if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source);
    if (!response.ok) {
      throw new Error(`Failed to fetch expected file: ${response.status} ${response.statusText}`);
    }
    return await response.text();
  }
  return fs.readFileSync(path.resolve(source), 'utf8');
}

function normalizeTextboxText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .trim();
}

function unescapeTextboxText(text) {
  return String(text || '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function parseTextboxEntries(raw, preferredKind) {
  const text = String(raw || '');
  const entries = [];

  const labeledPattern = /textbox\s*(\d+)\s+(actual|expected)\s+"((?:\\.|[^"\\])*)"/g;
  let match = null;
  while ((match = labeledPattern.exec(text))) {
    if (preferredKind && match[2] !== preferredKind) continue;
    entries.push({
      index: Number(match[1]),
      text: normalizeTextboxText(unescapeTextboxText(match[3])),
      source: match[2]
    });
  }
  if (entries.length) {
    return entries.sort((a, b) => a.index - b.index);
  }

  const plainPattern = /textbox\s*(\d+)\s+"((?:\\.|[^"\\])*)"/g;
  while ((match = plainPattern.exec(text))) {
    entries.push({
      index: Number(match[1]),
      text: normalizeTextboxText(unescapeTextboxText(match[2])),
      source: 'plain'
    });
  }
  return entries.sort((a, b) => a.index - b.index);
}

function compareTextboxLists(actual, expected) {
  const maxLen = Math.max(actual.length, expected.length);
  const mismatches = [];
  for (let i = 0; i < maxLen; i++) {
    const actualItem = actual[i] || null;
    const expectedItem = expected[i] || null;
    const same = !!(
      actualItem &&
      expectedItem &&
      actualItem.text === expectedItem.text
    );
    if (!same) {
      mismatches.push({
        slot: i + 1,
        actual: actualItem ? actualItem.text : null,
        expected: expectedItem ? expectedItem.text : null
      });
    }
  }
  return {
    actualCount: actual.length,
    expectedCount: expected.length,
    match: mismatches.length === 0,
    mismatches
  };
}

function buildComparisonReport(pdfPath, pageNumber, downloadedPath, actual, expected, comparison) {
  const lines = [];
  lines.push(`PDF: ${pdfPath}`);
  lines.push(`Page: ${pageNumber}`);
  lines.push(`Downloaded actual dump: ${downloadedPath}`);
  lines.push(`Actual count: ${comparison.actualCount}`);
  lines.push(`Expected count: ${comparison.expectedCount}`);
  lines.push(`Match: ${comparison.match ? 'yes' : 'no'}`);
  lines.push('');
  if (!comparison.mismatches.length) {
    lines.push('All textboxes matched.');
    return lines.join('\n');
  }
  lines.push('Mismatches:');
  for (const mismatch of comparison.mismatches) {
    lines.push(`textbox${mismatch.slot} actual "${String(mismatch.actual || '')}"`);
    lines.push(`textbox${mismatch.slot} expected "${String(mismatch.expected || '')}"`);
    lines.push('');
  }
  lines.push('Actual parsed textboxes:');
  for (const item of actual) {
    lines.push(`textbox${item.index} "${item.text}"`);
  }
  lines.push('');
  lines.push('Expected parsed textboxes:');
  for (const item of expected) {
    lines.push(`textbox${item.index} "${item.text}"`);
  }
  return lines.join('\n');
}

async function waitForFile(filePath, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size > 0) return stat;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for downloaded file: ${filePath}`);
}

async function configureDownloads(page, dir) {
  if (typeof page.setDownloadBehavior === 'function') {
    await page.setDownloadBehavior(dir);
    return;
  }
  const client = await page.target().createCDPSession();
  await client.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: dir
  });
}

async function loadPdfAndSelectPage(page, baseUrl, pdfPath, pageNumber) {
  await page.goto(`${baseUrl}/debug.html`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForSelector('#file', { timeout: 10000 });
  const fileInput = await page.$('#file');
  if (!fileInput) throw new Error('Could not find #file input');
  await fileInput.uploadFile(path.resolve(pdfPath));

  await page.waitForFunction(
    () => {
      const pageSel = document.getElementById('pageSel');
      return !!pageSel && pageSel.options && pageSel.options.length > 0;
    },
    { timeout: 30000 }
  );

  await page.$eval('#pageSel', (el, value) => {
    const select = el;
    const requested = String(value);
    const option = Array.from(select.options).find((item) => String(item.value) === requested)
      || Array.from(select.options).find((item) => String(item.textContent || '').trim() === requested);
    if (option) {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, pageNumber);

  await page.$eval('#pageJumpInput', (el, value) => {
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, pageNumber);
  await page.click('#pageJumpBtn');

  await page.waitForFunction(
    (requestedPage) => {
      const current = Number(window.__currentPageIndex);
      if (current === requestedPage - 1) return true;
      const pageSel = document.getElementById('pageSel');
      if (pageSel && String(pageSel.value) === String(requestedPage)) return true;
      if (pageSel) {
        const selected = pageSel.options && pageSel.selectedIndex >= 0
          ? pageSel.options[pageSel.selectedIndex]
          : null;
        if (selected && String(selected.textContent || '').trim() === String(requestedPage)) return true;
      }
      return false;
    },
    { timeout: 10000 },
    pageNumber
  ).catch(() => null);

  await page.waitForFunction(
    () => {
      const out = document.getElementById('outputContainer');
      if (!out) return false;
      if (out.__pdfTextSelectionModel) return true;
      return Array.from(out.children || []).some((node) => node && node.__pdfTextSelectionModel);
    },
    { timeout: 15000 }
  ).catch(() => null);

  await sleep(3000);
}

async function triggerTextboxExport(page) {
  await page.waitForSelector('#copyAllTextboxesBtn', { timeout: 10000 });
  await page.click('#copyAllTextboxesBtn');
  await sleep(300);
  return await page.evaluate(() => {
    if (typeof window.buildDebugDump === 'function') {
      return window.buildDebugDump();
    }
    return null;
  });
}

async function main() {
  const pdfPath = process.argv[2];
  const pageNumber = Number(process.argv[3] || 1);
  const expectedSource = process.argv[4];

  if (!pdfPath || !expectedSource) {
    throw new Error('Usage: node node/verify-debug-textboxes.js <pdf-path> <page-number> <expected-file-or-url>');
  }
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`PDF not found: ${pdfPath}`);
  }
  if (!Number.isFinite(pageNumber) || pageNumber < 1) {
    throw new Error(`Invalid page number: ${process.argv[3]}`);
  }

  const rootDir = path.resolve(__dirname, '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'keypdf-verify-textboxes-'));
  const downloadDir = path.join(tempRoot, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });

  const expectedRaw = await fetchText(expectedSource);
  const expected = parseTextboxEntries(expectedRaw, 'expected');
  if (!expected.length) {
    throw new Error('Expected file did not contain any parseable expected textbox entries.');
  }

  const { server, baseUrl } = await startStaticServer(rootDir);
  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const page = await browser.newPage();
  const logs = [];
  page.on('console', (msg) => logs.push({ type: msg.type(), text: msg.text() }));
  page.on('pageerror', (err) => logs.push({ type: 'pageerror', text: err.message }));
  page.on('requestfailed', (req) => logs.push({
    type: 'requestfailed',
    text: `${req.url()} ${req.failure() ? req.failure().errorText : ''}`
  }));

  try {
    await page.setViewport({ width: 1440, height: 1400, deviceScaleFactor: 1 });
    await configureDownloads(page, downloadDir);
    await loadPdfAndSelectPage(page, baseUrl, pdfPath, pageNumber);

    const pdfBase = path.basename(pdfPath).replace(/\.pdf$/i, '').replace(/[^A-Za-z0-9._-]+/g, '_') || 'document';
    const downloadedFile = path.join(downloadDir, `${pdfBase}-all-textboxes.txt`);

    const exportedDump = await triggerTextboxExport(page);

    let finalActualPath = path.join(tempRoot, path.basename(downloadedFile));
    try {
      await waitForFile(downloadedFile, 8000);
      fs.renameSync(downloadedFile, finalActualPath);
    } catch (_) {
      if (!exportedDump) {
        throw new Error('Copy All Textboxes did not download a file and buildDebugDump() was unavailable.');
      }
      fs.writeFileSync(finalActualPath, String(exportedDump), 'utf8');
    }

    const actualRaw = fs.readFileSync(finalActualPath, 'utf8');
    const actual = parseTextboxEntries(actualRaw, null);
    if (!actual.length) {
      throw new Error('Downloaded textbox dump did not contain any parseable actual textbox entries.');
    }

    const comparison = compareTextboxLists(actual, expected);
    const reportText = buildComparisonReport(pdfPath, pageNumber, finalActualPath, actual, expected, comparison);
    const reportPath = path.join(tempRoot, 'comparison-report.txt');
    const jsonPath = path.join(tempRoot, 'comparison.json');
    fs.writeFileSync(reportPath, reportText);
    fs.writeFileSync(jsonPath, JSON.stringify({
      pdfPath,
      pageNumber,
      actualPath: finalActualPath,
      actual,
      expected,
      comparison,
      logs
    }, null, 2));

    console.log(JSON.stringify({
      match: comparison.match,
      actualCount: comparison.actualCount,
      expectedCount: comparison.expectedCount,
      actualPath: finalActualPath,
      reportPath,
      jsonPath,
      mismatchCount: comparison.mismatches.length
    }, null, 2));

    if (!comparison.match) {
      process.exitCode = 1;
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
