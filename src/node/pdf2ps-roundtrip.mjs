// PDF -> PostScript round-trip fidelity harness.
// For each PDF: load in the editor headlessly, call window.__pdfToPostScript(),
// save the .ps, then gs-render BOTH the original PDF and our .ps at the same
// resolution and block-diff each page. gs is the shared rasteriser (test oracle,
// not shipped) so the diff measures conversion fidelity, not renderer variance.
// Needs no_cache_server on :8000 + puppeteer + gs + python(PIL,numpy).
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';

const DIR = '/home/tim/Downloads/basic pdfs for edit';
const OUT = '/tmp/pdf2ps';
mkdirSync(OUT, { recursive: true });
const files = execSync(`find "${DIR}" -name '*.pdf'`).toString().trim().split('\n');

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--js-flags=--max-old-space-size=2048'], protocolTimeout: 240000 });
const page = await browser.newPage();
page.on('pageerror', e => console.log('  [pageerror]', String(e).slice(0, 200)));
page.on('console', m => { const t = m.text(); if (/pdf-to-postscript|__pdfToPostScript|TypeError|ReferenceError/i.test(t)) console.log('  [page]', t.slice(0, 200)); });
await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2' });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function');

let idx = 0;
for (const pdf of files) {
  idx++;
  const name = pdf.split('/').pop().replace(/[^A-Za-z0-9]+/g, '_');
  try {
    const bytes = Array.from(readFileSync(pdf));
    await page.evaluate(async (b, nm) => { await window.__pdfLoadBytes(new Uint8Array(b), nm); }, bytes, name);
    await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 40000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 2500));
    const res = await page.evaluate(async () => {
      try {
        const u = await window.__pdfToPostScript();
        let bin = ''; const CH = 0x8000; for (let i = 0; i < u.length; i += CH) bin += String.fromCharCode.apply(null, u.subarray(i, i + CH));
        return { ok: true, b64: btoa(bin), len: u.length };
      } catch (e) { return { ok: false, err: e.message + '\n' + (e.stack || '').split('\n').slice(0, 3).join(' | ') }; }
    });
    if (!res.ok) { console.log(`✗ ${name}: EXPORT ERROR ${res.err}`); continue; }
    const psPath = `${OUT}/${name}.ps`;
    writeFileSync(psPath, Buffer.from(res.b64, 'base64'));
    // render both with gs and diff per page
    execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r100 -sDEVICE=png16m -o ${OUT}/${name}_orig_%d.png "${pdf}" 2>/dev/null`);
    execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r100 -sDEVICE=png16m -o ${OUT}/${name}_ps_%d.png ${psPath} 2>/dev/null`);
    const diff = execSync(`python3 /home/tim/Documents/Keypdf\\(wasm-editon\\)\\ copy/src/node/pdf2ps-diff.py ${OUT} ${name}`).toString().trim();
    console.log(`  ${name}  (ps ${res.len}b)  ${diff}`);
  } catch (e) {
    console.log(`✗ ${name}: ${String(e).slice(0, 200)}`);
  }
}
await browser.close();
