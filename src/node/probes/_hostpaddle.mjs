// Directly invoke the paddle OCR engine on the for-host build and surface
// the real rejection reason (final.html silences console).
import puppeteer from 'puppeteer';
const base = process.argv[2] || 'http://localhost:8077';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 200000 });
try {
  const page = await browser.newPage();
  page.on('response', r => { if (r.status() >= 400) console.log('HTTP' + r.status(), r.url()); });
  page.on('requestfailed', r => console.log('REQFAIL', r.url(), (r.failure() || {}).errorText));
  await page.goto(base + '/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => window.__pdfOcrPaddle, { timeout: 60000 });
  const out = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 400; c.height = 80;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, 400, 80);
    g.fillStyle = '#000'; g.font = '32px sans-serif'; g.fillText('Hello paddle', 20, 50);
    try {
      const r = await window.__pdfOcrPaddle.recognizeCanvas(c, {});
      return { ok: true, lines: (r && r.length) || 0, first: r && r[0] && r[0].text };
    } catch (e) {
      return { ok: false, err: String(e && e.stack || e).slice(0, 600) };
    }
  });
  console.log(JSON.stringify(out, null, 2));
} finally { await browser.close(); }
