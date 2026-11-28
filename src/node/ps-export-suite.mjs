// PDF → PostScript export fidelity over a real-world corpus.
// For each PDF: gs renders the ORIGINAL (reference) and gs renders KeyPDF's
// PostScript export, per page, block-diff. gs is the shared rasteriser (oracle),
// so the score measures export fidelity. Emits a ranked worst-first report.
// Needs no_cache_server on :8000 + puppeteer + gs + python(PIL,numpy).
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { execSync } from 'node:child_process';

const DIR = process.env.PS_CORPUS || '/home/tim/Documents/pdf tools/issues to fix/0000';
const OUT = '/tmp/psexport';
const DPI = Number(process.env.PS_DPI || 200); // 72 inflates sub-pixel AA ~3x; 200 measures real content diff
const N = Number(process.argv[2] || 100);
const START = Number(process.argv[3] || 0);
mkdirSync(OUT, { recursive: true });

const files = [];
if (process.env.PS_IDS) {
  // Explicit comma-separated id list (e.g. PS_IDS=98,82,61,36) — targeted re-test.
  for (const tok of process.env.PS_IDS.split(',')) {
    const id = String(parseInt(tok, 10)).padStart(7, '0');
    const p = `${DIR}/${id}.pdf`; if (existsSync(p)) files.push(p);
  }
} else {
  for (let i = START; i < START + N; i++) { const p = `${DIR}/${String(i).padStart(7, '0')}.pdf`; if (existsSync(p)) files.push(p); }
}

// Restart the browser every RESTART_EVERY files — a single page degrades (memory
// from all the image-decode canvases) and later exports start timing out.
const RESTART_EVERY = 15;
let browser = null, page = null;
async function freshBrowser() {
  if (browser) { try { await browser.close(); } catch (_) {} }
  browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--js-flags=--max-old-space-size=2048'], protocolTimeout: 300000 });
  page = await browser.newPage();
  page.on('pageerror', e => {});
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function' && typeof window.__pdfToPostScript === 'function');
}
await freshBrowser();

const results = [];
let __n = 0;
for (const pdf of files) {
  if (__n > 0 && __n % RESTART_EVERY === 0) { try { await freshBrowser(); } catch (_) {} }
  __n++;
  const id = pdf.split('/').pop().replace('.pdf', '');
  const rec = { id, status: '', score: null, err: '' };
  try {
    const bytes = Array.from(readFileSync(pdf));
    const res = await Promise.race([
      page.evaluate(async (b, nm) => {
        try {
          window.__KP_PS_RGBA = true;
          await window.__pdfLoadBytes(new Uint8Array(b), nm);
          await new Promise(r => setTimeout(r, 300));
          const t0 = Date.now();
          while (!document.querySelector('.pdf-page canvas') && Date.now() - t0 < 30000) await new Promise(r => setTimeout(r, 200));
          await new Promise(r => setTimeout(r, 800));
          const u = await window.__pdfToPostScript();
          let s = ''; const CH = 0x8000; for (let i = 0; i < u.length; i += CH) s += String.fromCharCode.apply(null, u.subarray(i, i + CH));
          return { ok: true, b64: btoa(s), len: u.length };
        } catch (e) { return { ok: false, err: (e && e.message || String(e)) }; }
      }, bytes, id),
      new Promise(r => setTimeout(() => r({ ok: false, err: 'TIMEOUT' }), 90000))
    ]);
    if (!res.ok) {
      rec.status = 'EXPORT_ERR'; rec.err = res.err; results.push(rec); console.log(`✗ ${id} EXPORT_ERR ${res.err}`);
      // A TIMEOUT means the in-page evaluate is still HUNG (e.g. an encrypted file
      // that never finishes loading). That poisons the page for every later file
      // ("detached Frame" cascade), so recycle the browser before continuing.
      if (res.err === 'TIMEOUT') { try { await freshBrowser(); } catch (_) {} }
      continue;
    }
    const psPath = `${OUT}/${id}.ps`;
    writeFileSync(psPath, Buffer.from(res.b64, 'base64'));
    try {
      execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r${DPI} -sDEVICE=png16m -dFirstPage=1 -dLastPage=3 -o ${OUT}/${id}_ref_%d.png "${pdf}" 2>/dev/null`, { timeout: 120000 });
      execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r${DPI} -sDEVICE=png16m -dFirstPage=1 -dLastPage=3 -o ${OUT}/${id}_ps_%d.png ${psPath} 2>/dev/null`, { timeout: 120000 });
      const out = execSync(`python3 "${process.cwd()}/src/node/pdf2ps-diff.py" ${OUT} ${id} ref ps`).toString().trim();
      const nums = (out.match(/[\d.]+%/g) || []).map(s => parseFloat(s));
      rec.score = nums.length ? (nums.reduce((a, b) => a + b, 0) / nums.length) : null;
      rec.status = 'OK'; rec.detail = out;
      // ORACLE CONFIDENCE: render the ORIGINAL with poppler too and diff it against
      // gs's render of the original. gs mis-renders some files (e.g. drops spot-colour
      // / Lab content), which inflates the export "error" against a broken reference.
      // Where gs and poppler disagree on the original, the gs reference is untrustworthy
      // → mark unreliable and exclude from the true fidelity median.
      try {
        execSync(`pdftoppm -png -r ${DPI} -f 1 -l 1 "${pdf}" "${OUT}/${id}_poptmp" 2>/dev/null`, { timeout: 60000 });
        const popP = existsSync(`${OUT}/${id}_poptmp-1.png`) ? `${OUT}/${id}_poptmp-1.png` : (existsSync(`${OUT}/${id}_poptmp-01.png`) ? `${OUT}/${id}_poptmp-01.png` : null);
        const gsP = `${OUT}/${id}_ref_1.png`;
        if (popP && existsSync(gsP)) {
          // page-1 whole-image block MAE %, robust (no multi-page pairing needed)
          const oout = execSync(`python3 -c "import sys;from PIL import Image;import numpy as np;a=np.asarray(Image.open('${gsP}').convert('RGB'),float);b=np.asarray(Image.open('${popP}').convert('RGB').resize(Image.open('${gsP}').size),float);print(round(float(np.abs(a-b).mean())/255*100,2))"`).toString().trim();
          rec.oracle = parseFloat(oout);
        } else rec.oracle = null;
      } catch (e) { rec.oracle = null; }
      // Reliable ONLY when we have a poppler comparison AND gs≈poppler on the original.
      // Threshold 4% > the cross-renderer AA floor (~0.4-2.8% observed) but < real gs
      // mis-renders (5-19%). null oracle = unknown → NOT counted reliable.
      rec.oracleReliable = (rec.oracle != null && rec.oracle < 4);
    } catch (e) { rec.status = 'DIFF_ERR'; rec.err = String(e).slice(0, 80); }
    results.push(rec);
    console.log(`  ${id} ${rec.score != null ? rec.score.toFixed(2) + '%' : rec.status} ${rec.detail || ''}`);
  } catch (e) {
    rec.status = 'CRASH'; rec.err = String(e).slice(0, 120); results.push(rec); console.log(`✗ ${id} CRASH ${rec.err}`);
    // Detached frame / target-close = the browser tab died; recycle it so the rest
    // of the run doesn't cascade-fail on a dead page.
    try { await freshBrowser(); } catch (_) {}
  }
}
await browser.close();

// report
const scored = results.filter(r => r.score != null).sort((a, b) => b.score - a.score);
const errs = results.filter(r => r.score == null);
const vals = scored.map(r => r.score);
const med = vals.length ? vals.sort((a, b) => a - b)[Math.floor(vals.length / 2)] : 0;
console.log('\n================ SUMMARY ================');
console.log(`files=${results.length} scored=${scored.length} errors=${errs.length}`);
console.log(`median=${med.toFixed(2)}%  under2%=${vals.filter(v => v < 2).length}  under5%=${vals.filter(v => v < 5).length}  over20%=${vals.filter(v => v > 20).length}`);
// TRUE fidelity over files where the gs oracle agrees with poppler on the original.
const reliable = scored.filter(r => r.oracleReliable);
const unreliable = scored.filter(r => !r.oracleReliable);
const rvals = reliable.map(r => r.score).sort((a, b) => a - b);
const rmed = rvals.length ? rvals[Math.floor(rvals.length / 2)] : 0;
console.log(`\n--- ORACLE-RELIABLE ONLY (gs≈poppler on original): ${reliable.length} files ---`);
console.log(`median=${rmed.toFixed(2)}%  under2%=${rvals.filter(v => v < 2).length}  under1%=${rvals.filter(v => v < 1).length}  under0.5%=${rvals.filter(v => v < 0.5).length}`);
console.log(`ORACLE-UNRELIABLE (gs mis-renders original, score is against a broken ref): ${unreliable.length}`);
unreliable.slice(0, 12).forEach(r => console.log(`  ${r.id}  score ${r.score.toFixed(2)}%  gs-vs-poppler ${r.oracle != null ? r.oracle.toFixed(1) + '%' : '?'}`));
console.log('\nWORST 25 (reliable oracle only):');
reliable.slice(0, 25).forEach(r => console.log(`  ${r.id}  ${r.score.toFixed(2)}%  oracle ${r.oracle != null ? r.oracle.toFixed(1) : '?'}%  ${r.detail || ''}`));
console.log('\nERRORS:');
errs.forEach(r => console.log(`  ${r.id}  ${r.status}  ${r.err}`));
writeFileSync(`${OUT}/report.json`, JSON.stringify(results, null, 1));
