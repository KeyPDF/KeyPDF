import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => window.__pdfOcrPaddle, { timeout: 30000 });
console.log(JSON.stringify(await page.evaluate(() => ({
  isolated: typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated,
  gpu: !!navigator.gpu,
  cores: navigator.hardwareConcurrency
}))));
// boot the sessions and read runtimeInfo
const info = await page.evaluate(async () => {
  try { await window.__pdfOcrPaddle.__loadSessions(); } catch (e) { return 'boot ERR: ' + e.message; }
  const ri = window.__pdfOcrPaddle.runtimeInfo;
  return typeof ri === 'function' ? ri() : ri;
});
console.log('runtimeInfo:', JSON.stringify(info));
await browser.close();
