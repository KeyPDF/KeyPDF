const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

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

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function computeIoU(a, b) {
  const left = Math.max(Number(a.left) || 0, Number(b.left) || 0);
  const top = Math.max(Number(a.top) || 0, Number(b.top) || 0);
  const right = Math.min(Number(a.right) || ((Number(a.left) || 0) + (Number(a.width) || 0)), Number(b.right) || ((Number(b.left) || 0) + (Number(b.width) || 0)));
  const bottom = Math.min(Number(a.bottom) || ((Number(a.top) || 0) + (Number(a.height) || 0)), Number(b.bottom) || ((Number(b.top) || 0) + (Number(b.height) || 0)));
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  const intersection = width * height;
  if (!intersection) return 0;
  const aArea = Math.max(0, (Number(a.width) || 0) * (Number(a.height) || 0));
  const bArea = Math.max(0, (Number(b.width) || 0) * (Number(b.height) || 0));
  const union = aArea + bArea - intersection;
  return union > 0 ? intersection / union : 0;
}

function bestMatches(source, targets) {
  return source.map((item) => {
    let best = null;
    let bestIoU = 0;
    for (const target of targets) {
      const iou = computeIoU(item, target);
      if (iou > bestIoU) {
        bestIoU = iou;
        best = target;
      }
    }
    return {
      source: item,
      target: best,
      iou: bestIoU,
      textExact: best ? normalizeText(item.text) === normalizeText(best.text) : false
    };
  });
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBoxStats(box) {
  if (!box) return '';
  return [
    `id: ${box.id || ''}`,
    `role: ${box.role || box.source || ''}`,
    `left/top: ${Number(box.left || 0).toFixed(2)}, ${Number(box.top || 0).toFixed(2)}`,
    `width/height: ${Number(box.width || 0).toFixed(2)}, ${Number(box.height || 0).toFixed(2)}`,
    `right/bottom: ${Number(box.right || 0).toFixed(2)}, ${Number(box.bottom || 0).toFixed(2)}`,
    `lines: ${Number(box.lineCount || 0)}`
  ].join('\n');
}

function buildHtmlReport(pdfPath, pageNumber, summary, debugToReference, referenceToDebug) {
  const rows = debugToReference
    .slice()
    .sort((a, b) => b.iou - a.iou)
    .map((entry, index) => {
      const debugText = escapeHtml(entry.source && entry.source.text || '');
      const referenceText = escapeHtml(entry.target && entry.target.text || '');
      const debugStats = escapeHtml(formatBoxStats(entry.source));
      const referenceStats = escapeHtml(formatBoxStats(entry.target));
      const status = entry.iou >= 0.5 ? 'matched' : 'weak';
      return `
        <section class="pair ${status}">
          <h2 class="pair-title">Textbox ${index + 1}</h2>
          <div class="pair-head">
            <div>IoU: ${entry.iou.toFixed(3)}</div>
            <div>Text exact: ${entry.textExact ? 'yes' : 'no'}</div>
          </div>
          <div class="pair-grid">
            <article class="card debug">
              <h3>KeyPDF Textbox ${index + 1}</h3>
              <pre class="stats">${debugStats}</pre>
              <pre class="text">${debugText}</pre>
            </article>
            <article class="card reference">
              <h3>pdfplumber Textbox ${index + 1}</h3>
              <pre class="stats">${referenceStats}</pre>
              <pre class="text">${referenceText}</pre>
            </article>
          </div>
        </section>
      `;
    })
    .join('\n');

  const referenceOnly = referenceToDebug
    .filter((entry) => entry.iou < 0.5)
    .slice(0, 20)
    .map((entry) => `
      <article class="card reference">
        <h3>${escapeHtml(entry.source.id || '')}</h3>
        <pre class="stats">${escapeHtml(formatBoxStats(entry.source))}</pre>
        <pre class="text">${escapeHtml(entry.source.text || '')}</pre>
      </article>
    `)
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Debug vs pdfplumber Textboxes</title>
  <style>
    :root {
      --bg: #f5f1e8;
      --ink: #1b1f23;
      --muted: #635b50;
      --debug: #c73e1d;
      --reference: #00798c;
      --line: #d5c8b8;
      --card: #fffdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Georgia, "Iowan Old Style", serif;
      color: var(--ink);
      background: linear-gradient(180deg, #f5f1e8 0%, #efe7da 100%);
    }
    main {
      width: min(1400px, calc(100vw - 32px));
      margin: 24px auto 48px;
    }
    h1, h2, h3 { margin: 0; }
    .summary, .pair, .reference-only {
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 18px;
      box-shadow: 0 10px 30px rgba(80, 60, 30, 0.06);
    }
    .summary {
      margin-bottom: 18px;
    }
    .summary-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 12px;
      margin-top: 14px;
    }
    .metric {
      padding: 10px 12px;
      border: 1px solid var(--line);
      border-radius: 10px;
      background: #fff;
    }
    .metric strong {
      display: block;
      font-size: 1.2rem;
    }
    .pair {
      margin-bottom: 16px;
    }
    .pair-title {
      margin-bottom: 10px;
      font-size: 1.15rem;
      letter-spacing: 0.02em;
    }
    .pair-head {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
      color: var(--muted);
      font-family: "Courier New", monospace;
      font-size: 13px;
    }
    .pair-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 14px;
    }
    .card {
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 14px;
      background: #fff;
    }
    .card.debug h3 { color: var(--debug); }
    .card.reference h3 { color: var(--reference); }
    .stats, .text {
      white-space: pre-wrap;
      word-break: break-word;
      margin: 10px 0 0;
      font-family: "Courier New", monospace;
      font-size: 12px;
      line-height: 1.45;
    }
    .stats {
      color: var(--muted);
      padding-bottom: 10px;
      border-bottom: 1px dashed var(--line);
    }
    .text {
      min-height: 72px;
    }
    .reference-only {
      margin-top: 28px;
    }
    .reference-only-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 14px;
      margin-top: 14px;
    }
    @media (max-width: 960px) {
      .pair-grid {
        grid-template-columns: 1fr;
      }
    }
  </style>
</head>
<body>
  <main>
    <section class="summary">
      <h1>Debug vs pdfplumber Textbox Comparison</h1>
      <p>${escapeHtml(pdfPath)} | page ${pageNumber}</p>
      <div class="summary-grid">
        <div class="metric"><strong>${summary.debugCount}</strong>Debug boxes</div>
        <div class="metric"><strong>${summary.referenceCount}</strong>pdfplumber boxes</div>
        <div class="metric"><strong>${summary.matchedDebugAt50}</strong>Debug matches @ 0.5</div>
        <div class="metric"><strong>${summary.matchedReferenceAt50}</strong>pdfplumber matches @ 0.5</div>
        <div class="metric"><strong>${summary.debugPrecisionVsReferenceAt50.toFixed(3)}</strong>Precision</div>
        <div class="metric"><strong>${summary.debugRecallVsReferenceAt50.toFixed(3)}</strong>Recall</div>
      </div>
    </section>
    ${rows}
    <section class="reference-only">
      <h2>pdfplumber Boxes Without Strong Debug Match</h2>
      <div class="reference-only-grid">
        ${referenceOnly}
      </div>
    </section>
  </main>
</body>
</html>`;
}

function buildPairRecords(debugToReference, referenceToDebug) {
  const debugBoxes = debugToReference
    .map((entry) => entry && entry.source)
    .filter(Boolean)
    .slice()
    .sort((a, b) => (Number(a.top) - Number(b.top)) || (Number(a.left) - Number(b.left)));
  const referenceBoxes = referenceToDebug
    .map((entry) => entry && entry.source)
    .filter(Boolean)
    .slice()
    .sort((a, b) => (Number(a.top) - Number(b.top)) || (Number(a.left) - Number(b.left)));
  const pairCount = Math.min(debugBoxes.length, referenceBoxes.length);
  const pairs = [];
  for (let index = 0; index < pairCount; index++) {
    const keypdf = debugBoxes[index] || null;
    const reference = referenceBoxes[index] || null;
    const iou = keypdf && reference ? computeIoU(keypdf, reference) : 0;
    const textExact = !!(keypdf && reference && normalizeText(keypdf.text) === normalizeText(reference.text));
    pairs.push({
      pairNumber: index + 1,
      iou,
      textExact,
      keypdf,
      reference
    });
  }
  return {
    pairs,
    keypdfOnly: debugBoxes.slice(pairCount),
    referenceOnly: referenceBoxes.slice(pairCount)
  };
}

function shortenText(value, max = 180) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}

function formatPairBlock(pair) {
  const keypdf = pair.keypdf || null;
  const reference = pair.reference || null;
  const lines = [
    `Textbox ${pair.pairNumber} | IoU=${Number(pair.iou || 0).toFixed(3)} | textExact=${pair.textExact ? 'yes' : 'no'}`,
    `  KeyPDF: ${keypdf ? keypdf.id : 'null'}`,
    `    bounds: ${keypdf ? `${Number(keypdf.left || 0).toFixed(2)}, ${Number(keypdf.top || 0).toFixed(2)}, ${Number(keypdf.width || 0).toFixed(2)}, ${Number(keypdf.height || 0).toFixed(2)}` : 'null'}`,
    `    text: ${keypdf ? shortenText(keypdf.text) : 'null'}`,
    `  pdfplumber: ${reference ? reference.id : 'null'}`,
    `    bounds: ${reference ? `${Number(reference.left || 0).toFixed(2)}, ${Number(reference.top || 0).toFixed(2)}, ${Number(reference.width || 0).toFixed(2)}, ${Number(reference.height || 0).toFixed(2)}` : 'null'}`,
    `    text: ${reference ? shortenText(reference.text) : 'null'}`
  ];
  return lines.join('\n');
}

function formatSingleBoxBlock(label, box, index) {
  return [
    `${label} ${index + 1}`,
    `  id: ${box ? box.id : 'null'}`,
    `  bounds: ${box ? `${Number(box.left || 0).toFixed(2)}, ${Number(box.top || 0).toFixed(2)}, ${Number(box.width || 0).toFixed(2)}, ${Number(box.height || 0).toFixed(2)}` : 'null'}`,
    `  text: ${box ? shortenText(box.text) : 'null'}`
  ].join('\n');
}

function summarizeComparison(debugBoxes, referenceBoxes) {
  const debugToReference = bestMatches(debugBoxes, referenceBoxes);
  const referenceToDebug = bestMatches(referenceBoxes, debugBoxes);
  const matchedDebug = debugToReference.filter((entry) => entry.iou >= 0.5);
  const matchedReference = referenceToDebug.filter((entry) => entry.iou >= 0.5);
  const avgDebugBestIoU = debugToReference.length
    ? debugToReference.reduce((sum, entry) => sum + entry.iou, 0) / debugToReference.length
    : 0;
  const avgReferenceBestIoU = referenceToDebug.length
    ? referenceToDebug.reduce((sum, entry) => sum + entry.iou, 0) / referenceToDebug.length
    : 0;

  return {
    debugCount: debugBoxes.length,
    referenceCount: referenceBoxes.length,
    matchedDebugAt50: matchedDebug.length,
    matchedReferenceAt50: matchedReference.length,
    debugRecallVsReferenceAt50: referenceBoxes.length ? matchedReference.length / referenceBoxes.length : 0,
    debugPrecisionVsReferenceAt50: debugBoxes.length ? matchedDebug.length / debugBoxes.length : 0,
    avgDebugBestIoU,
    avgReferenceBestIoU,
    exactTextMatchesOnDebugBest: debugToReference.filter((entry) => entry.textExact).length,
    unmatchedDebug: debugToReference
      .filter((entry) => entry.iou < 0.5)
      .slice(0, 10)
      .map((entry) => ({
        id: entry.source.id,
        text: entry.source.text,
        bestIoU: entry.iou
      })),
    unmatchedReference: referenceToDebug
      .filter((entry) => entry.iou < 0.5)
      .slice(0, 10)
      .map((entry) => ({
        id: entry.source.id,
        source: entry.source.source,
        text: entry.source.text,
        bestIoU: entry.iou
      })),
    debugToReference,
    referenceToDebug
  };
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

async function loadDebugTextboxes(page, baseUrl, pdfPath, pageNumber) {
  await page.goto(`${baseUrl}/debug.html`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForSelector('#file', { timeout: 10000 });
  const fileInput = await page.$('#file');
  await fileInput.uploadFile(path.resolve(pdfPath));
  await page.waitForFunction(
    () => !!document.querySelector('#outputContainer canvas.pdf-main-canvas'),
    { timeout: 30000 }
  );
  await page.waitForFunction(
    () => {
      const pageSel = document.getElementById('pageSel');
      return pageSel && pageSel.options && pageSel.options.length > 0;
    },
    { timeout: 30000 }
  );

  if (pageNumber > 1) {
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
    await sleep(1200);
  }

  await page.click('#showTextboxesToggle');
  await sleep(1200);

  const details = await page.evaluate(async (origin, requestedPage) => {
    const recognitionMod = await import(`${origin}/dist/editor/edit-core/textbox-recognition.js`);
    const hosts = Array.from(document.querySelectorAll('#outputContainer > *'))
      .filter((node) => node && node.__pdfTextSelectionModel);
    const host = hosts.find((node) => Number(node.__pdfPageData && node.__pdfPageData.pageIndex) === requestedPage - 1)
      || hosts[requestedPage - 1]
      || document.getElementById('outputContainer');
    const textboxes = recognitionMod.recognizeTextboxesInHost(host) || [];
    return {
      pageNumber: requestedPage,
      hostPageIndex: Number(host && host.__pdfPageData && host.__pdfPageData.pageIndex),
      textboxes: textboxes.map((box) => ({
        id: String(box.id || ''),
        role: String(box.role || 'paragraph'),
        text: String(box.text || ''),
        left: Number(box.left) || 0,
        top: Number(box.top) || 0,
        width: Number(box.width) || 0,
        height: Number(box.height) || 0,
        right: Number(box.right) || ((Number(box.left) || 0) + (Number(box.width) || 0)),
        bottom: Number(box.bottom) || ((Number(box.top) || 0) + (Number(box.height) || 0)),
        lineCount: Number(box.lineCount) || 0,
        runIds: Array.isArray(box.runIds) ? box.runIds.slice() : []
      }))
    };
  }, baseUrl, pageNumber);

  return details;
}

function runPdfplumberDetector(rootDir, pdfPath, pageNumber) {
  const scriptPath = path.join(rootDir, 'node', 'pdfplumber-textbox-detect.py');
  const pythonPath = path.join(rootDir, '.venv', 'bin', 'python');
  const proc = spawnSync(pythonPath, [scriptPath, pdfPath, String(pageNumber)], {
    cwd: rootDir,
    encoding: 'utf8'
  });
  if (proc.status !== 0) {
    throw new Error(`pdfplumber detector failed: ${proc.stderr || proc.stdout}`);
  }
  const raw = String(proc.stdout || '');
  const jsonStart = raw.indexOf('{');
  if (jsonStart < 0) {
    throw new Error(`pdfplumber detector returned no JSON: ${raw}`);
  }
  return JSON.parse(raw.slice(jsonStart));
}

async function main() {
  const pdfPath = process.argv[2] || '/home/tim/Documents/pdf tools/issues to fix/works/6.pdf';
  const pageNumber = Number(process.argv[3] || 1);
  const rootDir = path.resolve(__dirname, '..');
  const outDir = path.join(rootDir, 'tmp', `debug-vs-pdfplumber-${Date.now()}`);
  fs.mkdirSync(outDir, { recursive: true });

  if (!fs.existsSync(pdfPath)) {
    throw new Error(`PDF not found: ${pdfPath}`);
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
    const debugResult = await loadDebugTextboxes(page, baseUrl, pdfPath, pageNumber);
    await page.screenshot({ path: path.join(outDir, 'debug-page.png'), fullPage: true });

    const referenceResult = runPdfplumberDetector(rootDir, pdfPath, pageNumber);
    const comparison = summarizeComparison(debugResult.textboxes, referenceResult.textboxes);
    const pairData = buildPairRecords(comparison.debugToReference, comparison.referenceToDebug);
    const pairs = pairData.pairs;
    const reportHtml = buildHtmlReport(
      pdfPath,
      pageNumber,
      comparison,
      comparison.debugToReference,
      comparison.referenceToDebug
    );

    const pairsPath = path.join(outDir, 'pairs.json');
    fs.writeFileSync(path.join(outDir, 'debug-textboxes.json'), JSON.stringify(debugResult, null, 2));
    fs.writeFileSync(path.join(outDir, 'pdfplumber-textboxes.json'), JSON.stringify(referenceResult, null, 2));
    fs.writeFileSync(pairsPath, JSON.stringify({
      pdfPath,
      pageNumber,
      pairCount: pairs.length,
      pairs,
      keypdfOnly: pairData.keypdfOnly,
      referenceOnly: pairData.referenceOnly
    }, null, 2));
    fs.writeFileSync(path.join(outDir, 'browser-console.json'), JSON.stringify(logs, null, 2));
    fs.writeFileSync(path.join(outDir, 'report.html'), reportHtml);
    fs.writeFileSync(path.join(outDir, 'comparison.json'), JSON.stringify({
      pdfPath,
      pageNumber,
      outDir,
      comparison: {
        ...comparison,
        debugToReference: undefined,
        referenceToDebug: undefined
      }
    }, null, 2));

    console.log(JSON.stringify({
      pdfPath,
      pageNumber,
      outDir,
      reportPath: path.join(outDir, 'report.html'),
      pairsPath,
      comparison: {
        ...comparison,
        debugToReference: undefined,
        referenceToDebug: undefined
      }
    }, null, 2));
    console.log('\n=== Side By Side Pairs ===');
    for (const pair of pairs) {
      console.log(formatPairBlock(pair));
      console.log('');
    }
    if (pairData.keypdfOnly.length) {
      console.log('=== KeyPDF Only ===');
      for (let i = 0; i < pairData.keypdfOnly.length; i++) {
        console.log(formatSingleBoxBlock('KeyPDF Extra', pairData.keypdfOnly[i], i));
        console.log('');
      }
    }
    if (pairData.referenceOnly.length) {
      console.log('=== pdfplumber Only ===');
      for (let i = 0; i < pairData.referenceOnly.length; i++) {
        console.log(formatSingleBoxBlock('pdfplumber Extra', pairData.referenceOnly[i], i));
        console.log('');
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
