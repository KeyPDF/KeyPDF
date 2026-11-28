// Repro: run the "OCR Text" pipeline (invisible Tr=3 layer + reload), THEN
// enter edit mode. Screenshots before/after -> /tmp/ocrtext-edit-*.png
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const input = process.argv[2] || '/tmp/tut01-clean.pdf';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
  await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'scan.pdf');
  }, readFileSync(input).toString('base64'));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 2500));

  // === OCR Text (same sequence as the pane button, current page) ===
  const ocrRes = await page.evaluate(async () => {
    const editor = window.__pdfJsonPageEditor;
    window.__KEYPDF_VECTOR_OCR = true;
    await editor.enter();
    const result = editor.makeOcrTextSelectable();
    editor.exit();
    const updated = await editor.generatePdf();
    editor.acceptSavedPdf(updated);
    await window.__pdfLoadBytes(updated, 'scan.pdf');
    window.__KEYPDF_VECTOR_OCR = undefined;
    return { count: result && result.count, already: result && result.alreadySelectable };
  });
  console.log('OCR Text:', JSON.stringify(ocrRes));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 3000));
  const viewHost = await page.$('.pdf-page');
  const vb = await viewHost.boundingBox();
  await page.screenshot({ path: '/tmp/ocrtext-edit-view.png', clip: vb });

  // === now enter edit mode ===
  await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(e => { window.__kpEnterErr = String(e); }); });
  await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0 || window.__kpEnterErr, { timeout: 300000, polling: 2000 });
  await new Promise(r => setTimeout(r, 6000));
  const info = await page.evaluate(() => ({
    err: window.__kpEnterErr || null,
    boxes: document.querySelectorAll('.json-page-host .json-edit-textbox').length,
    ocrBoxes: document.querySelectorAll('.json-page-host .json-edit-textbox[data-ocr="1"], .json-page-host .json-edit-textbox.ocr-textbox').length,
  }));
  console.log('edit mode:', JSON.stringify(info));
  const host = await page.$('.json-page-host');
  const hb = await host.boundingBox();
  await page.screenshot({ path: '/tmp/ocrtext-edit-edit.png', clip: hb });
  console.log('screens: /tmp/ocrtext-edit-view.png (after OCR Text) /tmp/ocrtext-edit-edit.png (edit mode)');
} finally { await browser.close(); }
