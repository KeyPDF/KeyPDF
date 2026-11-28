// Repro: upload a JPEG, (optionally) enter edit mode, run the real Save; report alerts/errors.
//   node src/node/probes/_jpeg-save.mjs <image> [--edit] [--url=...]
import puppeteer from 'puppeteer';
const args = process.argv.slice(2);
const img = args[0];
const edit = args.includes('--edit');
const url = (args.find(a => a.startsWith('--url=')) || '--url=http://127.0.0.1:2002/final.html').slice(6);
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 600000 });
const p = await b.newPage();
await p.setViewport({ width: 1400, height: 1000 });
const out = [];
p.on('dialog', async d => { out.push('DIALOG: ' + d.message().slice(0, 300)); await d.accept(); });
p.on('pageerror', e => out.push('PAGEERROR: ' + e.message.slice(0, 300)));
p.on('console', m => { if (m.type() === 'error' || /SavePDF|Error saving|generatePdf|failed/i.test(m.text())) out.push('CONSOLE(' + m.type() + '): ' + m.text().slice(0, 300)); });
p.on('requestfailed', r => out.push('REQFAIL: ' + r.url().slice(-80) + ' ' + (r.failure() && r.failure().errorText)));
await p.goto(url, { waitUntil: 'networkidle2', timeout: 90000 });
await p.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
await (await p.$('#file')).uploadFile(img);
await p.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 120000 }).catch(() => out.push('NO PAGE RENDERED'));
await new Promise(r => setTimeout(r, 2500));
if (edit) {
  const t0 = Date.now();
  await p.evaluate(() => { window.__pdfJsonPageEditor.enter().catch(e => console.error('enter failed', e && e.message)); });
  const ok = await p.waitForFunction(() => document.querySelectorAll('.json-edit-textbox, .json-edit-page').length > 0, { timeout: 240000, polling: 500 }).then(() => true, () => false);
  out.push('edit mode ' + (ok ? 'ready' : 'NOT READY') + ' after ' + ((Date.now() - t0) / 1000).toFixed(1) + 's; textboxes=' + await p.evaluate(() => document.querySelectorAll('.json-edit-textbox').length));
  await new Promise(r => setTimeout(r, 1500));
}
const res = await p.evaluate(async () => {
  const btn = document.getElementById('savePdfBtn');
  const st = { hasRunSave: typeof window.__pdfRunSave === 'function', btn: !!btn, btnDisplay: btn && getComputedStyle(btn).display, btnDisabled: btn && btn.disabled };
  // fake native save picker: capture what would be written
  window.__captured = null;
  window.showSaveFilePicker = async (o) => ({ name: (o && o.suggestedName) || 'x.pdf', createWritable: async () => ({ write: async (d) => { window.__captured = (window.__captured || 0) + (d.byteLength || d.length || d.size || 0); }, close: async () => {} }) });
  try { st.result = await window.__pdfRunSave(true); } catch (e) { st.threw = String(e && e.message); }
  st.bytesWritten = window.__captured;
  st.name = window.__currentPdfFileName__;
  return st;
});
out.push('SAVE: ' + JSON.stringify(res));
console.log(out.join('\n'));
await b.close();
