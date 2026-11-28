// Quick test: render PDF, enter edit mode, click first textbox, screenshot
const fs = require('fs');
const path = require('path');
const http = require('http');

function contentTypeForPath(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  const map = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };
  return map[ext] || 'application/octet-stream';
}

function loadPuppeteer() {
  try { return require('puppeteer'); } catch (_) {
    try { return require('puppeteer-core'); } catch (e) { throw new Error('Missing puppeteer'); }
  }
}

function resolveExecutablePath() {
  const envPath = process.env.PUPPETEER_EXECUTABLE_PATH || process.env.CHROME_BIN || process.env.CHROMIUM_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  for (const c of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

(async () => {
  const pdfPath = process.argv[2];
  const outDir = process.argv[3] || '/tmp/test-edit-mode';
  if (!pdfPath) { console.error('Usage: node test-edit-mode.js <pdf> [outDir]'); process.exit(1); }

  fs.mkdirSync(outDir, { recursive: true });
  const rootDir = path.join(__dirname, '..');

  // Static server
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    let filePath = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
    const cleaned = filePath.replace(/^[\\/]+/, '');
    const resolved = path.resolve(rootDir, cleaned);
    if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404); res.end('Not Found'); return;
    }
    res.writeHead(200, { 'Content-Type': contentTypeForPath(resolved), 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(resolved));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;

  const puppeteer = loadPuppeteer();
  const executablePath = resolveExecutablePath();
  const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] };
  if (executablePath) launchOpts.executablePath = executablePath;
  const browser = await puppeteer.launch(launchOpts);
  const page = await browser.newPage();

  const logs = [];
  page.on('console', msg => logs.push({ type: msg.type(), text: msg.text() }));
  page.on('pageerror', err => logs.push({ type: 'pageerror', text: err.message }));
  page.on('requestfailed', req => logs.push({ type: 'reqfail', text: req.url() + ' ' + (req.failure()?.errorText || '') }));

  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await page.goto(`${url}/index.html`, { waitUntil: 'load' });

  // Wait for the viewer to be ready
  await page.waitForFunction(() => document.getElementById('file') !== null, { timeout: 10000 });

  // Hook keyfontConvertFontBytes to capture output
  await page.evaluate(() => {
    const original = window.keyfontConvertFontBytes;
    if (typeof original === 'function') {
      window.keyfontConvertFontBytes = async function(...args) {
        const result = await original.apply(this, args);
        window.__lastConvertedFont = result;
        return result;
      };
    }
  });

  // Upload PDF via file input (triggers the viewer's internal loadPdfFile flow)
  const fileInput = await page.$('#file');
  if (!fileInput) throw new Error('File input #file not found');
  await fileInput.uploadFile(path.resolve(pdfPath));

  // Wait for rendering to complete (pages appear in outputContainer)
  await page.waitForFunction(() => {
    const container = document.getElementById('outputContainer');
    return container && container.children.length > 0 && container.querySelector('canvas') !== null;
  }, { timeout: 30000 });

  // Wait extra for font conversion to complete
  await new Promise(r => setTimeout(r, 3000));

  console.log('PDF loaded and rendered.');

  // 2. Enable edit mode and open first textbox
  const editResult = await page.evaluate(async () => {
    const container = document.getElementById('outputContainer');
    if (!container) return { error: 'no outputContainer' };

    // Create editor instance if needed
    if (!window.editorV2) {
      window.editorV2 = new EditorV2();
      await window.editorV2.initialize(container);
    }
    const editor = window.editorV2;
    if (!editor) return { error: 'no editorV2 instance' };

    // Enable edit mode
    editor.enableEditMode();
    await new Promise(r => setTimeout(r, 500));

    // Get textboxes
    let textboxes = editor.editModeTextboxes || [];
    if (!textboxes.length) {
      editor.captureEditModeTextboxes(true);
      await new Promise(r => setTimeout(r, 300));
      textboxes = editor.editModeTextboxes || [];
    }
    if (!textboxes.length) {
      return {
        error: 'no textboxes found',
        editMode: editor.editMode,
        hasDetector: !!editor.detector,
        containerChildren: container.children.length,
        hasCanvas: !!container.querySelector('canvas')
      };
    }

    console.log(`[test] Found ${textboxes.length} textboxes, opening first one`);
    const tb = textboxes[0];
    await editor.openTextbox(tb);
    await new Promise(r => setTimeout(r, 1500));

    // Get the active EditableTextbox
    const active = editor.activeTextbox;
    if (!active) return { error: 'no active textbox after open', textboxCount: textboxes.length };

    // Check font matching
    const family = active.fontCssFamily || '';
    const weight = active.fontWeight || '400';
    const style = active.fontStyle || 'normal';
    const fontCheckStr = `${style} ${weight} 72px "${family}"`;
    const fontAvailable = document.fonts.check(fontCheckStr);

    return {
      ok: true,
      fontCssFamily: family,
      resolvedFamily: active.getResolvedFontFamily ? active.getResolvedFontFamily() : '',
      fontStyle: style,
      fontWeight: weight,
      fontCheckStr,
      fontAvailable,
      text: active.input ? active.input.value.substring(0, 100) : '',
      canvasFont: active.ctx ? active.ctx.font : '',
      textboxCount: textboxes.length
    };
  });

  console.log('\n=== Edit Mode Result ===');
  console.log(JSON.stringify(editResult, null, 2));

  // 3. Screenshot
  await page.screenshot({ path: path.join(outDir, 'edit-mode.png'), fullPage: false });
  console.log(`\nScreenshot: ${path.join(outDir, 'edit-mode.png')}`);

  // 4. Check all registered FontFace entries
  const fontCheck = await page.evaluate(async () => {
    const allFonts = [];
    for (const f of document.fonts) {
      allFonts.push({ family: f.family, style: f.style, weight: f.weight, status: f.status });
    }
    return { registeredFonts: allFonts };
  });

  console.log('\n=== Registered Fonts ===');
  console.log(JSON.stringify(fontCheck, null, 2));

  // 5. Print relevant console logs
  console.log('\n=== Relevant Console Logs ===');
  for (const l of logs) {
    if (/keyfont|FontFace|FontCache|EditableTextbox|editorv2|font.*setup|resolvedFamily|pageerror|reqfail/i.test(l.text)) {
      console.log(`[${l.type}] ${l.text}`);
    }
  }

  // 6. Extract last converted OTF and test it
  const fontTest = await page.evaluate(async (weight, style) => {
    const lastConv = window.__lastConvertedFont;
    if (!lastConv || !lastConv.bytes) return { error: 'No converted font captured' };

    const otfBytes = lastConv.bytes;
    const testFamily = '__test_z003__';

    // Create a fresh FontFace
    const buf = otfBytes.buffer.slice(otfBytes.byteOffset, otfBytes.byteOffset + otfBytes.byteLength);
    try {
      const testFace = new FontFace(testFamily, buf, { style, weight });
      await testFace.load();
      document.fonts.add(testFace);

      // Test rendering
      const canvas = document.createElement('canvas');
      canvas.width = 600; canvas.height = 80;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#000';
      ctx.textBaseline = 'alphabetic';

      ctx.font = `${style} ${weight} 50px "${testFamily}"`;
      const afterSet1 = ctx.font;
      ctx.fillText('Hello World', 10, 60);

      ctx.font = `${style} ${weight} 50px serif`;
      ctx.fillText('Hello World', 310, 60);

      const d1 = ctx.getImageData(0, 0, 300, 80).data;
      const d2 = ctx.getImageData(300, 0, 300, 80).data;
      let diff = 0;
      for (let i = 0; i < d1.length; i += 4) {
        if (Math.abs(d1[i] - d2[i]) > 30) diff++;
      }

      const otfB64 = btoa(String.fromCharCode.apply(null, otfBytes));

      return {
        otfSize: otfBytes.length,
        testFaceStatus: testFace.status,
        afterSet1,
        pixelDiff: diff,
        totalPixels: d1.length / 4,
        diffPercent: (diff / (d1.length / 4) * 100).toFixed(2),
        fontType: lastConv.fontType,
        outputFormat: lastConv.outputFormat,
        dataUrl: canvas.toDataURL('image/png'),
        otfB64
      };
    } catch (e) {
      return { error: 'FontFace load failed: ' + e.message, otfSize: otfBytes.length };
    }
  }, editResult.fontWeight || '400', editResult.fontStyle || 'normal');

  console.log('\n=== Font Conversion Test ===');
  if (fontTest.error) {
    console.log('ERROR:', fontTest.error);
  } else {
    console.log(`OTF size: ${fontTest.otfSize}, type: ${fontTest.fontType}, format: ${fontTest.outputFormat}`);
    console.log(`Test FontFace status: ${fontTest.testFaceStatus}`);
    console.log(`Canvas font after set: ${fontTest.afterSet1}`);
    console.log(`Pixel diff: ${fontTest.pixelDiff}/${fontTest.totalPixels} (${fontTest.diffPercent}%)`);
    console.log(`Fonts are ${fontTest.pixelDiff > 100 ? 'DIFFERENT' : 'SAME (using fallback)'}`);
  }

  if (fontTest.dataUrl) {
    const buf = Buffer.from(fontTest.dataUrl.split(',')[1], 'base64');
    fs.writeFileSync(path.join(outDir, 'canvas-font-test.png'), buf);
  }
  if (fontTest.otfB64) {
    const otfBuf = Buffer.from(fontTest.otfB64, 'base64');
    fs.writeFileSync(path.join(outDir, 'converted.otf'), otfBuf);
    console.log(`Saved OTF: ${path.join(outDir, 'converted.otf')}`);
  }

  // 7. Weight mismatch check
  if (editResult.ok && fontCheck.registeredFonts) {
    const family = editResult.fontCssFamily;
    const weight = editResult.fontWeight;
    const style = editResult.fontStyle;
    const match = fontCheck.registeredFonts.find(f =>
      f.family === family || f.family === `"${family}"` || `"${f.family}"` === family
    );
    if (match) {
      const weightMatch = match.weight === weight || match.weight === `${weight}`;
      const styleMatch = match.style === style;
      console.log(`\n=== Font Match Analysis ===`);
      console.log(`FontFace: family="${match.family}" weight="${match.weight}" style="${match.style}"`);
      console.log(`Textbox:  family="${family}" weight="${weight}" style="${style}"`);
      console.log(`Weight match: ${weightMatch ? 'YES' : 'NO - MISMATCH!'}`);
      console.log(`Style match:  ${styleMatch ? 'YES' : 'NO - MISMATCH!'}`);
      console.log(`Font available: ${editResult.fontAvailable ? 'YES' : 'NO'}`);
    } else {
      console.log(`\n=== Font Match Analysis ===`);
      console.log(`NO FontFace found matching family "${family}"`);
    }
  }

  await browser.close();
  server.close();
})().catch(err => { console.error(err); process.exit(1); });
