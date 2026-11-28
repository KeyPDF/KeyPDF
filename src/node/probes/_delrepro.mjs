import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 500000 });
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 1100, deviceScaleFactor: 2 });
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });
await page.evaluate(async (b64) => {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(bytes, 'v.pdf');
}, readFileSync('/tmp/tut01-clean.pdf').toString('base64'));
await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 });
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(() => {}); });
await page.waitForFunction(() => document.querySelectorAll('.json-page-host .json-edit-textbox').length > 0, { timeout: 480000, polling: 2000 });
await new Promise(r => setTimeout(r, 8000));
// find the word "opportunity" span, click into edit, place caret AFTER first char, delete it
const target = await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span'));
  const s = spans.find(x => /^opportunity/.test((x.textContent || '').trim()));
  if (!s) return null;
  const box = s.closest('.json-edit-textbox');
  const r = s.getBoundingClientRect();
  return { x: r.x + 3, y: r.y + r.height / 2, boxTop: box.getBoundingClientRect().y };
});
console.log('target:', JSON.stringify(target));
// full click to enter edit state
await page.mouse.click(target.x, target.y);
await new Promise(r => setTimeout(r, 800));
await page.mouse.click(target.x, target.y);
await new Promise(r => setTimeout(r, 1200));
const lineShot = async (name) => {
  const b = await page.evaluate(() => {
    const spans = Array.from(document.querySelectorAll('.json-page-host span'));
    const s = spans.find(x => /pportunity/.test((x.textContent || '').trim()));
    if (!s) return null;
    const line = s.closest('.json-edit-line') || s;
    const r = line.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  if (!b) { console.log(name, 'span gone'); return; }
  await page.screenshot({ path: `/tmp/del-${name}.png`, clip: { x: b.x - 10, y: b.y - 14, width: Math.min(1400, b.w + 20), height: b.h + 28 } });
};
await lineShot('before');
// caret after first char 'o' then Backspace... place caret via selection API inside the span text node
await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span'));
  const s = spans.find(x => /^opportunity/.test((x.textContent || '').trim()));
  const tn = Array.from(s.childNodes).find(n => n.nodeType === 3 && /opportunity/.test(n.nodeValue));
  const r = document.createRange(); r.setStart(tn, 1); r.collapse(true);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
});
await page.keyboard.press('Backspace');
await new Promise(r => setTimeout(r, 1500));
await lineShot('after1');
await page.keyboard.press('Backspace'); // wait, first backspace deleted 'o'; now caret at 0... delete forward instead
await new Promise(r => setTimeout(r, 1500));
await lineShot('after2');
const texts = await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span'));
  const s = spans.find(x => /pportunity|portunity/.test((x.textContent || '').trim()));
  return s ? s.textContent : '(gone)';
});
console.log('word now:', JSON.stringify(texts));
await browser.close();
