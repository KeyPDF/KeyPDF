import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 540000 });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
  page.on('console', m => { const t = m.text(); if (/recognized|scan font|failed/.test(t)) console.log('[app]', t.slice(0, 100)); });
  page.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 120)));
  await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
  await page.evaluate(async (b64) => {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, 'tut01-clean.pdf');
  }, readFileSync('/tmp/tut01-clean.pdf').toString('base64'));
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
  await new Promise(r => setTimeout(r, 3000));
  await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
  await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 480000, polling: 2000 });
  await new Promise(r => setTimeout(r, 8000));
  await page.evaluate(() => window.__pdfJsonPageEditor.debugOcrCompareMode(true));
  await new Promise(r => setTimeout(r, 8000));
  const host = await page.$('.json-page-host');
  const hb = await host.boundingBox();
  await page.screenshot({ path: '/tmp/vc8-full.png', clip: { x: hb.x, y: hb.y, width: hb.width, height: hb.height } });
  console.log('saved /tmp/vc8-full.png');
} catch (e) {
  console.log('FAIL:', String(e && e.message).slice(0, 200));
} finally {
  await browser.close();
}
