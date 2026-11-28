/* eslint-disable */
// Automate: open PDF, click last char's line, backspace, trigger save, dump operators.
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const PDF = process.argv[2] || '/home/tim/Downloads/Simple text to edit.pdf';
const URL_BASE = process.argv[3] || 'http://127.0.0.1:2002/index.html';
const OUT = '/tmp/saved-edited.pdf';

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    defaultViewport: { width: 1600, height: 1200, deviceScaleFactor: 1 },
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const page = await browser.newPage();
  const logs = [];
  page.on('console', async (m) => {
    const t = m.text();
    let detail = t;
    if (t.includes('REBUILD-DEBUG') || t.includes('textbox-flow') || t.includes('FALLBACK-PATCH')) {
      try {
        const args = await Promise.all(m.args().map((a) => a.jsonValue().catch(() => null)));
        detail = JSON.stringify(args);
      } catch (_) {}
    }
    logs.push(`[${m.type()}] ${detail}`);
    if (t.includes('REBUILD-DEBUG') || t.includes('textbox-flow') || t.includes('Save') || t.includes('BLOB') || t.includes('OBJURL') || t.includes('FALLBACK-PATCH') || t.includes('matched by') || m.type() === 'error') {
      console.log(`[browser] ${detail.slice(0, 5000)}`);
    }
  });
  page.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));

  // Capture downloads to /tmp
  const client = await page.createCDPSession();
  await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp' });

  await page.goto(URL_BASE, { waitUntil: 'networkidle2', timeout: 120000 });
  await page.waitForSelector('#file', { timeout: 30000 });

  // Patch URL.createObjectURL to capture saved blob.
  await page.evaluateOnNewDocument(() => {
    const origCreate = URL.createObjectURL.bind(URL);
    window.__capturedBlobs = [];
    URL.createObjectURL = function (obj) {
      console.log('[OBJURL-CALL]', typeof obj, obj && obj.constructor && obj.constructor.name, obj && obj.size, obj && obj.type);
      try {
        if (obj && typeof obj.arrayBuffer === 'function') {
          obj.arrayBuffer().then((buf) => {
            const bytes = new Uint8Array(buf);
            window.__capturedBlobs.push(Array.from(bytes));
            console.log('[BLOB-CAPTURED]', bytes.length, 'type=' + (obj.type || '?'));
          }, (err) => console.log('[BLOB-ERR]', String(err)));
        }
      } catch (e) { console.log('[BLOB-HOOK-ERR]', String(e)); }
      return origCreate(obj);
    };
  });
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForSelector('#file', { timeout: 30000 });

  const input = await page.$('#file');
  await input.uploadFile(path.resolve(PDF));
  await page.waitForFunction(() => {
    const out = document.getElementById('outputContainer');
    return out && out.children.length > 0;
  }, { timeout: 60000 });
  await new Promise((r) => setTimeout(r, 4000));

  // Activate Edit Text mode so textboxes get rendered.
  const editClicked = await page.evaluate(() => {
    const btn = document.querySelector('[data-pdf-action="edit-mode"]');
    if (!btn) return false;
    btn.click();
    return true;
  });
  console.log('[test] edit-mode click:', editClicked);
  await new Promise((r) => setTimeout(r, 3000));

  // Find a textbox element and click the very end to place caret, then Backspace.
  const clicked = await page.evaluate(() => {
    const out = document.getElementById('outputContainer');
    if (!out) return { ok: false, reason: 'no outputContainer' };
    // Get the textbox/line elements — they are likely SVG <text> or canvas-overlay divs.
    const lines = out.querySelectorAll('[data-line-id], [data-line-ids]');
    if (!lines.length) {
      // Dump some diagnostics about what's in the container.
      const sample = Array.from(out.querySelectorAll('*')).slice(0, 30).map(el => ({ tag: el.tagName, cls: el.className && el.className.toString().slice(0,60), id: el.id }));
      return { ok: false, reason: 'no lines', children: out.children.length, sample };
    }
    const target = lines[lines.length - 1];
    const r = target.getBoundingClientRect();
    return { ok: true, x: r.right - 2, y: r.top + r.height / 2, lineId: target.getAttribute('data-line-id') || target.getAttribute('data-line-ids'), tag: target.tagName };
  });
  console.log('[test] target line:', clicked);
  if (!clicked.ok) { await browser.close(); throw new Error(clicked.reason); }

  // Click to start editing.
  await page.mouse.click(clicked.x, clicked.y, { count: 2 });
  await new Promise((r) => setTimeout(r, 1000));

  // Wait for overlay to be active.
  const overlayInfo = await page.evaluate(() => {
    const ov = document.querySelector('[contenteditable="true"]');
    if (!ov) return null;
    return { text: ov.textContent, html: ov.innerHTML.slice(0, 200) };
  });
  console.log('[test] overlay:', overlayInfo);

  // Move caret to end and press Backspace.
  await page.keyboard.press('End');
  await new Promise((r) => setTimeout(r, 200));
  await page.keyboard.press('Backspace');
  await new Promise((r) => setTimeout(r, 500));

  // Click outside to commit.
  await page.mouse.click(50, 50);
  await new Promise((r) => setTimeout(r, 800));

  // Trigger save.
  const saveResult = await page.evaluate(() => {
    const btn = document.getElementById('savePdfBtn');
    if (!btn) return { ok: false, reason: 'no savePdfBtn' };
    btn.style.display = 'inline-flex';
    btn.click();
    return { ok: true };
  });
  console.log('[test] save click:', saveResult);

  // Wait for downloaded PDF file
  let foundFile = null;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const candidates = fs.readdirSync('/tmp').filter(f => f.endsWith('.pdf') && f !== path.basename(OUT));
    for (const f of candidates) {
      const fp = `/tmp/${f}`;
      const st = fs.statSync(fp);
      if (Date.now() - st.mtimeMs < 30000 && st.size > 1000) {
        foundFile = fp;
        break;
      }
    }
    if (foundFile) break;
  }
  if (foundFile) {
    fs.copyFileSync(foundFile, OUT);
    console.log('[test] copied', foundFile, '->', OUT, fs.statSync(OUT).size, 'bytes');
  } else {
    console.log('[test] NO DOWNLOADED PDF FOUND');
  }

  // Dump REBUILD-DEBUG lines from logs.
  const debugLines = logs.filter((l) => l.includes('REBUILD-DEBUG'));
  fs.writeFileSync('/tmp/rebuild-debug.log', debugLines.join('\n\n'));
  console.log('[test] wrote /tmp/rebuild-debug.log with', debugLines.length, 'entries');

  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
