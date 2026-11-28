import puppeteer from 'puppeteer';
import fs from 'fs/promises';

const URL = 'http://127.0.0.1:8000/';
const pdf = '/home/tim/Downloads/untitled-5 copy.pdf';
const logs = [];
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`[pageerror] ${e.message}`));
await page.setViewport({ width: 1200, height: 1600, deviceScaleFactor: 1 });

const cssClassSvg = await fs.readFile('/tmp/real.svg', 'utf8');

try {
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const bytes = await fs.readFile(pdf);
  await page.evaluate(async (b64, fn) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, fn);
  }, bytes.toString('base64'), 'untitled.pdf');
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));

  // 1. converter on a CSS-class SVG (Illustrator/Figma style)
  const cssConv = await page.evaluate((svg) => {
    const v = window.__svgToPdfVector(svg);
    return v ? { ok: true, ops: v.ops.slice(0, 200) } : { ok: false };
  }, cssClassSvg);
  console.log('CSS-CLASS SVG CONVERT:', JSON.stringify(cssConv));

  await page.evaluate(() => window.__pdfSetEditModeActive(true));
  await new Promise(r => setTimeout(r, 3500));

  // 2. real file-dialog path: intercept the file chooser addImageFromFile opens
  const chooserPromise = page.waitForFileChooser({ timeout: 8000 }).catch(() => null);
  await page.evaluate(() => window.__pdfJsonPageEditor.addImageFromFile());
  const chooser = await chooserPromise;
  console.log('FILE CHOOSER OPENED:', !!chooser);
  if (chooser) {
    await chooser.accept(['/tmp/real.svg']);
    await new Promise(r => setTimeout(r, 1200));
  }
  const afterDialog = await page.evaluate(() => {
    const els = (window.__pdfJsonPageEditor.state.model.page.elements || []);
    const vecs = els.filter(e => e && e.type === 'vector');
    const imgs = els.filter(e => e && e.type === 'image' && e.__imageEdited);
    return { vectors: vecs.length, editedImages: imgs.length, overlays: document.querySelectorAll('.json-edit-image-wrap').length };
  });
  console.log('AFTER FILE DIALOG:', JSON.stringify(afterDialog));

  // 3. save-survival on this scanned page
  const saveCheck = await page.evaluate(async () => {
    const b = await window.__pdfJsonPageEditor.generatePdf();
    await window.__pdfLoadBytes(b, 'saved.pdf');
    await new Promise(r => setTimeout(r, 500));
    const cr = await window.__pdfGetPageContentString(0);
    const c = (cr && cr.content) || '';
    return { len: c.length, hasVectorFill: /\d\.?\d* 0 \d\.?\d* rg|1 0 0 rg|0\.88\d* 0 0\.10\d* rg/.test(c), hasE2001a: c.includes('0.886'), mOps: (c.match(/\bm\b/g)||[]).length, sample: c.slice(0, 60) };
  });
  console.log('SAVE CHECK:', JSON.stringify(saveCheck));

  console.log('\n--- logs ---');
  logs.filter(l => /svg|vector|error|Error|fail|Fail|splice|reconstruct|scan/i.test(l)).slice(0, 30).forEach(l => console.log(l));
} catch (e) {
  console.error('FATAL', e.message);
  logs.slice(-20).forEach(l => console.error(l));
} finally {
  await browser.close();
}
