// Batch visual verifier for OCR font reconstruction (PP-OCRv6 engine).
// For each PDF: load in final.html, enter edit mode (runs OCR + scan-font
// trace), reveal all OCR boxes (reconstruction visible instead of scan ink),
// then save a zoomed close-up screenshot + report which font family is active.
//
//   node src/node/ocr-font-verify.mjs <pdf> [<pdf> ...]
//
// Screenshots land in /tmp/ocrverify-<name>.png — open and judge letterforms.
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: node src/node/ocr-font-verify.mjs <pdf> [...]');
  process.exit(2);
}

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 480000 });
try {
  for (const file of files) {
    const stem = basename(file).replace(/\.pdf$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-');
    const shot = `/tmp/ocrverify-${stem}.png`;
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
      const logs = [];
      page.on('console', m => { const t = m.text(); if (/scan font|OcrFontBuilder|coverage/.test(t)) logs.push(t.slice(0, 120)); });
      await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
      await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
      await page.evaluate(async (b64) => {
        const bin = atob(b64); const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await window.__pdfLoadBytes(bytes, 'verify.pdf');
      }, readFileSync(file).toString('base64'));
      await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
      await new Promise(r => setTimeout(r, 3000));
      await page.evaluate(() => window.__pdfJsonPageEditor.enter());
      await page.waitForFunction(() => {
        const h = document.querySelector('.json-page-host');
        return h && h.querySelectorAll('span').length > 20;
      }, { timeout: 420000 });
      await new Promise(r => setTimeout(r, 6000));
      await page.evaluate(() => { if (typeof window.debugRevealAllOcr === 'function') window.debugRevealAllOcr(); });
      await new Promise(r => setTimeout(r, 4000));
      const info = await page.evaluate(() => {
        const spans = Array.from(document.querySelectorAll('.json-page-host span')).filter(s => (s.textContent || '').trim().length > 12);
        const fams = new Map();
        spans.forEach(s => { const f = getComputedStyle(s).fontFamily.split(',')[0]; fams.set(f, (fams.get(f) || 0) + 1); });
        const faces = Array.from(document.fonts).map(f => f.family).filter(f => /Ocr|Scan/i.test(f));
        // Pick the densest body-text span for the screenshot anchor.
        const anchor = spans.sort((a, b) => (b.textContent.length - a.textContent.length))[0] || null;
        const rect = anchor ? anchor.getBoundingClientRect() : null;
        return { families: Array.from(fams.entries()).sort((a, b) => b[1] - a[1]).slice(0, 4), faces, spanCount: spans.length,
                 anchor: rect ? { x: rect.x, y: rect.y } : null };
      });
      await page.evaluate(() => { document.body.style.zoom = '2.4'; });
      await new Promise(r => setTimeout(r, 1500));
      const host = await page.$('.json-page-host');
      const hb = host ? await host.boundingBox() : null;
      if (hb) {
        const y = info.anchor ? Math.max(hb.y, info.anchor.y * 2.4 - 80) : hb.y + hb.height * 0.15;
        await page.screenshot({ path: shot, clip: { x: hb.x + 10, y, width: Math.min(1400, hb.width - 20), height: 430 } });
      }
      console.log(JSON.stringify({ file: basename(file), shot, spanCount: info.spanCount, families: info.families, tracedFaces: info.faces, logs }));
    } catch (err) {
      console.log(JSON.stringify({ file: basename(file), error: String(err && err.message || err).slice(0, 140) }));
    } finally {
      await page.close().catch(() => {});
    }
  }
} finally {
  await browser.close();
}
