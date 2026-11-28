import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 1.5 });
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(bytes, 'table.pdf');
}, readFileSync('/home/tim/Downloads/basic pdfs for edit/GOOGLE DOCS TABLE.pdf').toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox, .json-page-host .json-edit-table-cell, .json-page-host [class*=table]').length > 0, { timeout: 200000, polling: 1000 });
await new Promise(r => setTimeout(r, 3000));
const out = await page.evaluate(() => {
  const grids = window.__pdfDetectTableGrids ? window.__pdfDetectTableGrids() : [];
  const host = document.querySelector('.json-page-host');
  return {
    grids: grids.length,
    gridInfo: grids.slice(0, 3).map(g => ({ rows: (g.rows || g.cells || []).length, keys: Object.keys(g).slice(0, 10) })),
    tableCells: host.querySelectorAll('[class*=table-cell], [data-table-cell]').length,
    classes: Array.from(new Set(Array.from(host.querySelectorAll('*')).map(e => e.className).filter(c => typeof c === 'string' && /table/i.test(c)))).slice(0, 5)
  };
});
console.log(JSON.stringify(out, null, 1));
const host = await page.$('.json-page-host');
const hb = await host.boundingBox();
await page.screenshot({ path: '/tmp/realtbl.png', clip: { x: hb.x, y: hb.y, width: Math.min(1400, hb.width), height: Math.min(900, hb.height) } });
console.log('shot saved');
await browser.close();
