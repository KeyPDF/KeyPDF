// Smoke-test the for-host build's OCR path with tesseract PRUNED:
// serve for-host on :8077, load a scan, enter edit mode, expect paddle boxes.
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
try {
  const page = await browser.newPage();
  const notFound = [];
  page.on('response', r => { if (r.status() === 404) notFound.push(r.url()); });
  await page.goto('http://localhost:8077/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const b64 = readFileSync('/tmp/tut01-clean.pdf').toString('base64');
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'scan.pdf');
  }, b64);
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 2500));
  await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
  await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 300000, polling: 2000 });
  const info = await page.evaluate(() => ({
    boxes: document.querySelectorAll('.json-page-host .json-edit-textbox').length,
    paddle: !!window.__pdfOcrPaddle,
    tesseractLoaded: !!window.Tesseract,
    sampleText: (document.querySelector('.json-page-host .json-edit-textbox') || {}).textContent?.slice(0, 60)
  }));
  console.log('OCR result:', JSON.stringify(info));
  console.log('404s:', notFound.length ? notFound.join('\n') : 'none');
} finally { await browser.close(); }
