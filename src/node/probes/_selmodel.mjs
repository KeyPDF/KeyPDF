import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(bytes, 'x.pdf');
}, readFileSync('/tmp/docxbench/out/statement-of-work.pdf').toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
await new Promise(r => setTimeout(r, 3000));
const out = await page.evaluate(() => {
  const p = document.querySelector('.pdf-page');
  const m = p.__pdfTextSelectionModel;
  if (!m) return 'no model';
  const keys = Object.keys(m);
  const c = (m.chars || []).filter(c => c && c.rect)[40];
  const line = (m.lines || [])[2];
  const r = (m.runs || [])[2];
  return { runKeys: r ? Object.keys(r) : null,
           sampleRun: r ? JSON.stringify(r, (k, v) => k === 'chars' ? undefined : v).slice(0, 400) : null,
           nRuns: (m.runs || []).length };
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
