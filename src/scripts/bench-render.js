// Benchmark: render first N pages of a PDF with KeyPDF vs PDF.js.
// Usage: node scripts/bench-render.js <pdf-path> [pages=50] [scale=1]
const fs = require('fs');
const path = require('path');
const http = require('http');
const puppeteer = require('puppeteer');

const ROOT = path.resolve(__dirname, '..');
const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm',
  '.pdf': 'application/pdf', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2'
};

function startServer(rootDir, port) {
  const srv = http.createServer((req, res) => {
    let urlPath = decodeURIComponent(req.url.split('?')[0]);
    if (urlPath === '/') urlPath = '/index.html';
    const full = path.join(rootDir, urlPath);
    if (!full.startsWith(rootDir)) { res.writeHead(403); return res.end(); }
    fs.stat(full, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Access-Control-Allow-Origin': '*',
      });
      fs.createReadStream(full).pipe(res);
    });
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function benchKeyPdf(browser, pdfBytes, pageCount, scale, baseUrl) {
  const page = await browser.newPage();
  const logs = [];
  page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => logs.push(`[pageerror] ${e.message}`));
  await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle2', timeout: 180000 });
  // Wait for renderPdfToImages to be exposed
  await page.waitForFunction(() => typeof window.renderPdfToImages === 'function', { timeout: 60000 });
  await page.evaluate(async (bytesArr) => {
    window.__benchBytes = new Uint8Array(bytesArr);
  }, Array.from(pdfBytes));
  const result = await page.evaluate(async (count, sc) => {
    window.__PDF_PROFILE = true;
    window.__PDF_RENDER_ANNOTS = false;
    const tStart = performance.now();
    const pages = [];
    for (let i = 1; i <= count; i++) pages.push(i);
    const t0 = performance.now();
    const results = await window.renderPdfToImages(window.__benchBytes, {
      pages,
      outputScale: sc,
      format: 'png'
    });
    const tEnd = performance.now();
    const ok = results.filter(r => r && r.ok !== false).length;
    return {
      engine: 'keypdf',
      rendered: ok,
      requested: count,
      totalMs: tEnd - tStart,
      renderMs: tEnd - t0,
      avgMsPerPage: (tEnd - t0) / count,
      profile: window.__pdfProfStats || null,
      profileInner: window.__pdfProfStats2 || null
    };
  }, pageCount, scale);
  await page.close();
  return { result, logs: logs.slice(0, 40) };
}

async function benchPdfJs(browser, pdfBytes, pageCount, scale, baseUrl) {
  const page = await browser.newPage();
  const logs = [];
  page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => logs.push(`[pageerror] ${e.message}`));
  await page.goto(`${baseUrl}/bench/pdfjs-bench.html`, { waitUntil: 'networkidle2', timeout: 180000 });
  await page.waitForFunction(() => window.__pdfjsReady === true && typeof window.__benchPdfJs === 'function', { timeout: 60000 });
  const result = await page.evaluate(async (bytesArr, count, sc) => {
    const u8 = new Uint8Array(bytesArr);
    return await window.__benchPdfJs(u8, count, sc);
  }, Array.from(pdfBytes), pageCount, scale);
  await page.close();
  // strip perPageMs from the printed output to keep it readable
  const perPage = result.perPageMs;
  delete result.perPageMs;
  return { result, perPage, logs: logs.slice(0, 40) };
}

(async () => {
  const pdfPath = process.argv[2];
  const pageCount = parseInt(process.argv[3] || '50', 10);
  const scale = parseFloat(process.argv[4] || '1');
  if (!pdfPath) { console.error('Usage: node scripts/bench-render.js <pdf> [pages=50] [scale=1]'); process.exit(2); }
  const bytes = fs.readFileSync(pdfPath);
  console.log(`PDF: ${pdfPath}  size=${bytes.length} bytes  pages=${pageCount}  scale=${scale}`);

  const PORT = 4173;
  const srv = await startServer(ROOT, PORT);
  const baseUrl = `http://127.0.0.1:${PORT}`;
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--no-zygote']
  });
  try {
    console.log('\n--- KeyPDF ---');
    const kp = await benchKeyPdf(browser, bytes, pageCount, scale, baseUrl);
    console.log(JSON.stringify(kp.result, null, 2));
    if (process.env.BENCH_VERBOSE) console.log(kp.logs.join('\n'));

    console.log('\n--- PDF.js ---');
    const pj = await benchPdfJs(browser, bytes, pageCount, scale, baseUrl);
    console.log(JSON.stringify(pj.result, null, 2));
    if (process.env.BENCH_VERBOSE) console.log(pj.logs.join('\n'));

    const k = kp.result, p = pj.result;
    console.log('\n--- Summary ---');
    console.log(`KeyPDF : total ${k.totalMs.toFixed(0)} ms,  avg/page ${k.avgMsPerPage.toFixed(1)} ms  (${k.rendered}/${k.requested})`);
    console.log(`PDF.js : total ${p.totalMs.toFixed(0)} ms,  avg/page ${p.avgMsPerPage.toFixed(1)} ms  (${p.rendered}/${p.numPages})`);
    console.log(`Ratio  : KeyPDF is ${(k.avgMsPerPage / p.avgMsPerPage).toFixed(2)}x of PDF.js per-page`);
  } finally {
    await browser.close();
    srv.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
