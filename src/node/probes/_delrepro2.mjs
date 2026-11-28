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
const t = await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span'));
  const s = spans.find(x => /^opportunity/.test((x.textContent || '').trim()));
  const r = s.getBoundingClientRect();
  return { x: r.x + 4, y: r.y + r.height / 2 };
});
await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span'));
  const s = spans.find(x => /^opportunity/.test((x.textContent || '').trim()));
  const box = s.closest('.json-edit-textbox');
  const r = s.getBoundingClientRect();
  const opts = { bubbles: true, clientX: r.x + 4, clientY: r.y + r.height / 2 };
  box.dispatchEvent(new MouseEvent('mousedown', opts));
  box.dispatchEvent(new MouseEvent('mouseup', opts));
  box.dispatchEvent(new MouseEvent('click', opts));
});
await new Promise(r => setTimeout(r, 1500));
const st = await page.evaluate(() => {
  const active = document.querySelector('.json-edit-textbox-active');
  const spans = Array.from(document.querySelectorAll('.json-page-host span'));
  const s = spans.find(x => /^opportunity/.test((x.textContent || '').trim()));
  const line = s && s.closest('.json-edit-line');
  return { hasActive: !!active, lineEditable: line ? line.getAttribute('contenteditable') : null,
           boxEditable: active ? active.getAttribute('contenteditable') : null,
           focusTag: document.activeElement && document.activeElement.className.slice(0, 40) };
});
console.log('state:', JSON.stringify(st));
// place caret and delete via the focused editable
const ok = await page.evaluate(() => {
  const spans = Array.from(document.querySelectorAll('.json-page-host span'));
  const s = spans.find(x => /^opportunity/.test((x.textContent || '').trim()));
  if (!s) return 'no span';
  const editable = s.closest('[contenteditable="true"]') || s.closest('.json-edit-line') || s;
  editable.focus();
  const tn = Array.from(s.childNodes).find(n => n.nodeType === 3);
  const r = document.createRange(); r.setStart(tn, 1); r.collapse(true);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
  return 'caret set, focus=' + (document.activeElement === editable);
});
console.log(ok);
const shot = async (name) => {
  const b = await page.evaluate(() => {
    const spans = Array.from(document.querySelectorAll('.json-page-host span'));
    const s = spans.find(x => /pportunity/.test((x.textContent || '')));
    if (!s) return null;
    const r = s.getBoundingClientRect();
    return { x: Math.max(0, r.x - 260), y: r.y - 12, w: 620, h: r.height + 24 };
  });
  if (b) await page.screenshot({ path: `/tmp/del2-${name}.png`, clip: { x: b.x, y: b.y, width: b.w, height: b.h } });
};
await shot('before');
await page.keyboard.press('Backspace');
await new Promise(r => setTimeout(r, 1500));
console.log('after 1 del:', await page.evaluate(() => {
  const s = Array.from(document.querySelectorAll('.json-page-host span')).find(x => /pportunity/.test(x.textContent || ''));
  return s ? JSON.stringify(s.textContent) : 'gone';
}));
await shot('after1');
await page.keyboard.press('Backspace');
await new Promise(r => setTimeout(r, 1500));
console.log('after 2 del:', await page.evaluate(() => {
  const s = Array.from(document.querySelectorAll('.json-page-host span')).find(x => /pportunity|ortunity/.test(x.textContent || ''));
  return s ? JSON.stringify(s.textContent) : 'gone';
}));
await shot('after2');
await browser.close();
