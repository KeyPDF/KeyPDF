import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL = 'http://127.0.0.1:8000/';
const pdf = '/home/tim/Downloads/untitled-5 copy.pdf';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1000, height: 1400, deviceScaleFactor: 2 });
try {
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const bytes = await fs.readFile(pdf);
  await page.evaluate(async (b64, fn) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i); await window.__pdfLoadBytes(u, fn); }, bytes.toString('base64'), 'u.pdf');
  await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));
  await page.evaluate(() => window.__pdfSetEditModeActive(true));
  await new Promise(r => setTimeout(r, 3500));
  const svg = await fs.readFile('/tmp/real.svg', 'utf8');
  await page.evaluate((s) => window.__pdfJsonPageEditor.addVectorSvgFromText(s), svg);
  await new Promise(r => setTimeout(r, 300));
  await page.evaluate(async () => { const b = await window.__pdfJsonPageEditor.generatePdf(); await window.__pdfLoadBytes(b, 'saved.pdf'); });
  await new Promise(r => setTimeout(r, 1500));
  const el = (await page.$$('.pdf-page'))[0];
  await fs.writeFile('/tmp/svg_on_scan.png', await el.screenshot({ type: 'png' }));
  console.log('ok');
} catch (e) { console.error('FATAL', e.message); } finally { await browser.close(); }
