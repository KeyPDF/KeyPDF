// Measure main-thread blocking around ONE backspace in an OCR textbox (CPU profile + long tasks).
//   node src/node/probes/_te-lag.mjs <pdf> [--init=js] [--wait=ms-before-edit]
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const pdf = args[0];
const init = (args.find(a => a.startsWith('--init=')) || '').slice(7);
const waitMs = Number((args.find(a => a.startsWith('--wait=')) || '--wait=3000').slice(7));
const url = process.env.KP_URL || 'http://127.0.0.1:2002/final.html';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 600000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 1 });
await page.evaluateOnNewDocument(() => {
  window.__lt = [];
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__lt.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); }).observe({ entryTypes: ['longtask'] }); } catch (_) {}
});
if (init) await page.evaluateOnNewDocument(init);
await page.goto(url, { waitUntil: 'networkidle2', timeout: 90000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
await page.evaluate(async (b64) => { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); await window.__pdfLoadBytes(u, 's.pdf'); }, readFileSync(pdf).toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 2000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => document.querySelectorAll('.json-edit-textbox[data-ocr="1"]').length > 0, { timeout: 480000, polling: 1000 });
await new Promise(r => setTimeout(r, waitMs));
await page.evaluate(() => {
  const spans = [...document.querySelectorAll('.json-edit-textbox[data-ocr="1"] span')];
  const s = spans.filter(x => /^[a-z]{6,}$/.test((x.textContent || '').trim()))[5];
  s.id = '__T'; s.scrollIntoView({ block: 'center' });
});
await new Promise(r => setTimeout(r, 500));
await page.evaluate(() => {
  const s = document.getElementById('__T'); const b = s.closest('.json-edit-textbox');
  const r = s.getBoundingClientRect(); const o = { bubbles: true, clientX: r.x + 4, clientY: r.y + r.height / 2 };
  b.dispatchEvent(new MouseEvent('mousedown', o)); b.dispatchEvent(new MouseEvent('mouseup', o)); b.dispatchEvent(new MouseEvent('click', o));
});
await new Promise(r => setTimeout(r, 800));
await page.evaluate(() => {
  const s = document.getElementById('__T'); (s.closest('[contenteditable="true"]') || s).focus();
  const tn = [...s.childNodes].find(n => n.nodeType === 3); const r = document.createRange(); r.setStart(tn, 3); r.collapse(true);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
});
const cdp = await page.createCDPSession();
await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
const t0 = await page.evaluate(() => { window.__lt = []; return performance.now(); });
await cdp.send('Profiler.start');
const k0 = Date.now();
await page.keyboard.press('Backspace');
const keyMs = Date.now() - k0;
// responsiveness probe: how long until the page answers a trivial evaluate, repeatedly
const pings = [];
for (let i = 0; i < 20; i++) { const a = Date.now(); await page.evaluate(() => 1); pings.push(Date.now() - a); await new Promise(r => setTimeout(r, 250)); }
const { profile } = await cdp.send('Profiler.stop');
const lt = await page.evaluate((t0) => window.__lt.filter(e => e.t >= t0), t0);
const self = new Map(); let tot = 0;
for (const n of profile.nodes) { if (!n.hitCount) continue; tot += n.hitCount; const cf = n.callFrame; const k = `${cf.functionName || '(anon)'} @ ${(cf.url || '').split('/').slice(-2).join('/').split('?')[0]}:${cf.lineNumber + 1}`; self.set(k, (self.get(k) || 0) + n.hitCount); }
console.log('keypress roundtrip ms', keyMs, '| pings ms', pings.join(','));
console.log('long tasks after key:', lt.length, 'total ms', lt.reduce((a, e) => a + e.d, 0), 'max', Math.max(0, ...lt.map(e => e.d)));
console.log('text now:', await page.evaluate(() => (document.getElementById('__T') || {}).textContent));
[...self.entries()].filter(([k]) => !/\(idle\)|\(program\)|\(garbage/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, 18).forEach(([k, v]) => console.log(String(Math.round(v / tot * 100)).padStart(3) + '%  ' + k));
await browser.close();
