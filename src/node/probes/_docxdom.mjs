import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => typeof window.docx !== 'undefined' || true, { timeout: 20000 });
const out = await page.evaluate(async (b64) => {
  // replicate the import's render call
  const loadScript = (src) => new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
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
  const sections = holder.querySelectorAll('.docx-wrapper > section, section.docx');
  const s0 = sections[0], s1 = sections[1];
  const info = (s) => s ? {
    headers: s.querySelectorAll('header').length,
    footers: s.querySelectorAll('footer').length,
    headerText: (s.querySelector('header') || {}).textContent || null,
    footerText: ((s.querySelector('footer') || {}).textContent || '').slice(0, 80) || null
  } : null;
  return { sections: sections.length, first: info(s0), second: info(s1),
           anyHeaderText: Array.from(holder.querySelectorAll('header')).map(h => h.textContent.trim().slice(0, 40)).filter(Boolean).slice(0, 3),
           totalHeaders: holder.querySelectorAll('header').length,
           totalFooters: holder.querySelectorAll('footer').length };
}, readFileSync('/tmp/docx-benchmark/fixtures/uk-gov/model-services-contract.docx').toString('base64'));
console.log(JSON.stringify(out, null, 1));
await browser.close();
