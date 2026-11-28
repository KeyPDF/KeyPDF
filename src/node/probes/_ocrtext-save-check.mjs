// OCR Text -> edit -> type an edit -> save. Verify the saved PDF has a SINGLE
// invisible text layer (no doubled words in extraction) and stays selectable.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

  // OCR Text
  const b64u = await page.evaluate(async () => {
    const editor = window.__pdfJsonPageEditor;
    window.__KEYPDF_VECTOR_OCR = true;
    await editor.enter();
    editor.makeOcrTextSelectable();
    editor.exit();
    const updated = await editor.generatePdf();
    editor.acceptSavedPdf(updated);
    await window.__pdfLoadBytes(updated, 'scan.pdf');
    window.__KEYPDF_VECTOR_OCR = undefined;
    let s = ''; const chunk = 0x8000;
    for (let i = 0; i < updated.length; i += chunk) s += String.fromCharCode.apply(null, updated.subarray(i, i + chunk));
    return btoa(s);
  });
  writeFileSync('/tmp/ocrtext-step1.pdf', Buffer.from(b64u, 'base64'));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 3000));

  // enter edit (re-OCR path), append text to the first box, save
  await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(e => { window.__kpEnterErr = String(e); }); });
  await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0 || window.__kpEnterErr, { timeout: 300000, polling: 2000 });
  await new Promise(r => setTimeout(r, 6000));
  const saved = await page.evaluate(async () => {
    const editor = window.__pdfJsonPageEditor;
    const model = window.__pdfJsonPageModel;
    const el = (model.page.elements || []).find(e => e && e.type === 'text' && e.__ocr && /shareholders/i.test(String(e.text || '')));
    const flags = {
      selectable: !!model.page.__ocrSelectableText,
      fromEmbedded: !!model.page.__ocrFromEmbeddedLayer,
      omittedOld: (model.page.elements || []).filter(e => e && e.type === 'text' && e.__jsonOmitted && !e.__ocr).length,
      already: editor.makeOcrTextSelectable()
    };
    const out = await editor.generatePdf();
    let s = ''; const chunk = 0x8000;
    for (let i = 0; i < out.length; i += chunk) s += String.fromCharCode.apply(null, out.subarray(i, i + chunk));
    return { b64: btoa(s), flags, foundEl: !!el };
  });
  writeFileSync('/tmp/ocrtext-step2.pdf', Buffer.from(saved.b64, 'base64'));
  console.log('flags:', JSON.stringify(saved.flags));
} finally { await browser.close(); }

for (const f of ['/tmp/ocrtext-step1.pdf', '/tmp/ocrtext-step2.pdf']) {
  const txt = execFileSync('pdftotext', [f, '-'], { encoding: 'utf8' });
  const n = (txt.match(/shareholders/gi) || []).length;
  const words = txt.split(/\s+/).filter(Boolean).length;
  console.log(`${f}: "shareholders" x${n}, ${words} words total`);
}
