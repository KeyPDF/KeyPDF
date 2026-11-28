// ROUNDTRIP 2.0 — full pipeline per PDF:
//   PDF --(KeyPDF export)--> PS
//   A = gs renders the ORIGINAL PDF            (reference)
//   B = gs renders the EXPORTED PS             (export fidelity vs A)
//   C = gs renders the RE-IMPORTED PDF         (conversion fidelity vs B)
//   D = KeyPDF renders the re-imported PDF     (viewer-only diagnostic)
// Reports: EXPORT (A vs B), IMPORT (B vs C), FULL (A vs C), DISPLAY (C vs D).
// Needs no_cache_server:8000 + puppeteer + gs + python(PIL,numpy).
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

const DIR = '/home/tim/Documents/pdf tools/issues to fix/0000';
const OUT = '/tmp/rt2';
const N = Number(process.argv[2] || 100);
const START = Number(process.argv[3] || 0);
mkdirSync(OUT, { recursive: true });
const files = [];
for (let i = START; i < START + N; i++) { const p = `${DIR}/${String(i).padStart(7, '0')}.pdf`; if (existsSync(p)) files.push(p); }

let browser = null, page = null;
async function fresh() {
  if (browser) { try { await browser.close(); } catch (_) {} }
  browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--js-flags=--max-old-space-size=2048'], protocolTimeout: 180000 });
  page = await browser.newPage();
  page.on('pageerror', () => {});
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfToPostScript === 'function' && typeof window.__pdfPostscriptToPdf === 'function' && typeof window.__pdfLoadBytes === 'function');
}
await fresh();

function diff(refPng, cmpPng) {
  try {
    const out = execSync(`python3 -c "from PIL import Image;import numpy as np;a=np.asarray(Image.open('${refPng}').convert('RGB')).astype(int);b=np.asarray(Image.open('${cmpPng}').convert('RGB'));b=np.asarray(Image.fromarray(b).resize((a.shape[1],a.shape[0]))).astype(int);d=np.abs(a-b).max(2);print('%.3f'%(100*(d>40).mean()))"`).toString().trim();
    return parseFloat(out);
  } catch (e) { return null; }
}

const results = [];
let n = 0;
for (const pdf of files) {
  if (n > 0 && n % 12 === 0) { try { await fresh(); } catch (_) {} }
  n++;
  const id = pdf.split('/').pop().replace('.pdf', '');
  const rec = { id, exp: null, imp: null, full: null, display: null, status: '' };
  try {
    const bytes = Array.from(readFileSync(pdf));
    const res = await Promise.race([
      page.evaluate(async (b) => {
        try {
          window.__KP_PS_RGBA = true;
          await window.__pdfLoadBytes(new Uint8Array(b), 'x.pdf');
          let t0 = Date.now(); while (!document.querySelector('.pdf-page canvas') && Date.now() - t0 < 30000) await new Promise(r => setTimeout(r, 200));
          await new Promise(r => setTimeout(r, 700));
          const psU8 = await window.__pdfToPostScript();
          let ps = ''; const CH = 0x8000; for (let i = 0; i < psU8.length; i += CH) ps += String.fromCharCode.apply(null, psU8.subarray(i, i + CH));
          // import the PS back and render it in KeyPDF
          const impPdf = await window.__pdfPostscriptToPdf(ps);
          await window.__pdfLoadBytes(impPdf, 'imp.pdf');
          t0 = Date.now(); while (!document.querySelector('.pdf-page canvas') && Date.now() - t0 < 20000) await new Promise(r => setTimeout(r, 200));
          await new Promise(r => setTimeout(r, 700));
          const cv = document.querySelector('.pdf-page canvas');
          let pdfBin = ''; for (let i = 0; i < impPdf.length; i += CH) pdfBin += String.fromCharCode.apply(null, impPdf.subarray(i, i + CH));
          return { ok: true, ps64: btoa(ps), imp64: btoa(pdfBin), kpPng: cv ? cv.toDataURL('image/png') : null };
        } catch (e) { return { ok: false, err: String(e && e.message || e).slice(0, 80) }; }
      }, bytes),
      new Promise(r => setTimeout(() => r({ ok: false, err: 'TIMEOUT' }), 120000))
    ]);
    if (!res.ok) { rec.status = res.err; results.push(rec); console.log(`✗ ${id} ${res.err}`); if (res.err === 'TIMEOUT') { try { await fresh(); } catch (_) {} } continue; }
    const psPath = `${OUT}/${id}.ps`;
    const impPath = `${OUT}/${id}_import.pdf`;
    writeFileSync(psPath, Buffer.from(res.ps64, 'base64'));
    writeFileSync(impPath, Buffer.from(res.imp64, 'base64'));
    if (res.kpPng) writeFileSync(`${OUT}/${id}_D.png`, Buffer.from(res.kpPng.split(',')[1], 'base64'));
    execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=1 -dLastPage=1 -o ${OUT}/${id}_A.png "${pdf}" 2>/dev/null`, { timeout: 60000 });
    execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=1 -dLastPage=1 -o ${OUT}/${id}_B.png "${psPath}" 2>/dev/null`, { timeout: 60000 });
    execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=1 -dLastPage=1 -o ${OUT}/${id}_C.png "${impPath}" 2>/dev/null`, { timeout: 60000 });
    rec.exp = diff(`${OUT}/${id}_A.png`, `${OUT}/${id}_B.png`);
    rec.imp = diff(`${OUT}/${id}_B.png`, `${OUT}/${id}_C.png`);
    rec.full = diff(`${OUT}/${id}_A.png`, `${OUT}/${id}_C.png`);
    if (res.kpPng) rec.display = diff(`${OUT}/${id}_C.png`, `${OUT}/${id}_D.png`);
    rec.status = 'OK'; results.push(rec);
    console.log(`  ${id} exp=${fmt(rec.exp)} import=${fmt(rec.imp)} full=${fmt(rec.full)} display=${fmt(rec.display)}`);
  } catch (e) { rec.status = 'ERR'; results.push(rec); console.log(`✗ ${id} ERR ${String(e).slice(0, 60)}`); try { await fresh(); } catch (_) {} }
}
await browser.close();
function fmt(x) { return x == null ? '—' : x.toFixed(1) + '%'; }
function agg(key) { const v = results.map(r => r[key]).filter(x => x != null).sort((a, b) => a - b); if (!v.length) return 'n/a'; return `median ${v[Math.floor(v.length / 2)].toFixed(2)}% mean ${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2)}%  <2%=${v.filter(x => x < 2).length} <5%=${v.filter(x => x < 5).length} <10%=${v.filter(x => x < 10).length}/${v.length}`; }
console.log('\n================ ROUNDTRIP 2.0 ================');
console.log(`files=${results.length} ok=${results.filter(r => r.status === 'OK').length} errors=${results.filter(r => r.status !== 'OK').length}`);
console.log('EXPORT   (gs: PDF vs PS)      : ' + agg('exp'));
console.log('IMPORT   (gs: PS vs PDF)      : ' + agg('imp'));
console.log('FULL     (gs: PDF vs PDF)     : ' + agg('full'));
console.log('DISPLAY  (KeyPDF vs gs on PDF): ' + agg('display'));
console.log('\nWORST full-roundtrip 15:');
results.filter(r => r.full != null).sort((a, b) => b.full - a.full).slice(0, 15).forEach(r => console.log(`  ${r.id} full=${fmt(r.full)} (exp=${fmt(r.exp)} import=${fmt(r.imp)} display=${fmt(r.display)})`));
writeFileSync(`${OUT}/report.json`, JSON.stringify(results, null, 1));
