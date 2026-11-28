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

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90" viewBox="0 0 80 60">' +
  '<rect x="2" y="2" width="76" height="56" fill="#00aa00"/>' +
  '<path d="M40 8 L72 52 L8 52 Z" fill="#ff0000"/></svg>';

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

  console.log('svgToPdfVector loaded?', await page.evaluate(() => typeof window.__svgToPdfVector));

  await page.evaluate(() => window.__pdfSetEditModeActive(true));
  await new Promise(r => setTimeout(r, 4000)); // OCR may run on a scanned page
  const editState = await page.evaluate(() => ({
    boxes: document.querySelectorAll('.json-edit-textbox').length,
    pages: document.querySelectorAll('.json-edit-page').length,
    hasModel: window.__pdfJsonPageEditor && window.__pdfJsonPageEditor.hasModel(),
    active: window.__pdfJsonPageEditor && window.__pdfJsonPageEditor.isActive()
  }));
  console.log('EDIT STATE:', JSON.stringify(editState));

  const added = await page.evaluate((svg) => {
    try {
      const el = window.__pdfJsonPageEditor.addVectorSvgFromText(svg);
      return el ? { ok: true, type: el.type, w: el.width, h: el.height, x: el.x, y: el.y, hasOps: !!el.__vectorOps } : { ok: false, reason: 'returned null' };
    } catch (e) { return { ok: false, reason: e.message }; }
  }, SVG);
  console.log('ADD RESULT:', JSON.stringify(added));

  const overlays = await page.evaluate(() => {
    const w = document.querySelectorAll('.json-edit-image-wrap');
    return { count: w.length, rects: Array.from(w).slice(-3).map(e => { const r = e.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), disp: getComputedStyle(e).display }; }) };
  });
  console.log('OVERLAYS:', JSON.stringify(overlays));

  console.log('\n--- relevant logs ---');
  logs.filter(l => /svg|vector|error|Error|ocr|OCR|fail|Fail/i.test(l)).slice(0, 30).forEach(l => console.log(l));
} catch (e) {
  console.error('FATAL', e.message);
  logs.slice(-20).forEach(l => console.error(l));
} finally {
  await browser.close();
}
