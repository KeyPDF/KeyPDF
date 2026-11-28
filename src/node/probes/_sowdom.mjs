import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 300000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.__docxToPdf === 'function', { timeout: 30000 });
const out = await page.evaluate(async (b64) => {
  const loadScript = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  if (!window.JSZip) await loadScript('dist/editor/vendor/jszip.min.js');
  if (!window.docx) await loadScript('dist/editor/vendor/docx-preview.min.js');
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const holder = document.createElement('div');
  holder.style.cssText = 'position:absolute;left:-99999px;top:0;';
  document.body.appendChild(holder);
  await window.docx.renderAsync(bytes.buffer, holder, null, {
    className: 'docx', inWrapper: true, breakPages: true,
    ignoreLastRenderedPageBreak: false, experimental: true, useBase64URL: true,
    renderHeaders: true, renderFooters: true
  });
  // find the paragraph containing "Deliverables are"
  const paras = Array.from(holder.querySelectorAll('p,td,div'));
  const p = paras.find(el => /Deliverables are/.test((el.innerText || '').replace(/\s+/g, ' ')));
  if (!p) return 'para not found';
  const dump = [];
  const w2 = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  while (w2.nextNode()) {
    const n = w2.currentNode;
    const r = document.createRange(); r.selectNodeContents(n);
    const rects = r.getClientRects();
    dump.push({ v: JSON.stringify(n.nodeValue.slice(0, 30)), rects: rects.length,
                w: rects.length ? Math.round(rects[0].width * 10) / 10 : 0,
                x: rects.length ? Math.round(rects[0].x * 10) / 10 : 0 });
  }
  return dump.slice(0, 12);
}, readFileSync('/tmp/docx-benchmark/fixtures/common-paper/statement-of-work.docx').toString('base64'));
console.log(JSON.stringify(out, null, 1));
await browser.close();
