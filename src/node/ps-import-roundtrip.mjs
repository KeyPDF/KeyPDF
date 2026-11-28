// Does KeyPDF handle PostScript? KeyPDF renders each .ps to PNG (its own full
// pipeline: PS importer -> PDF -> KeyPDF renderer -> canvas) and we compare that
// against Ghostscript rendering the SAME .ps to PNG (the reference interpreter).
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';

const SRC = process.argv[2] || '/tmp/psexport';
const N = Number(process.argv[3] || 80);
const OUT = '/tmp/psimport';
mkdirSync(OUT, { recursive: true });

const all = execSync(`ls ${SRC}/*.ps 2>/dev/null`).toString().trim().split('\n').filter(Boolean);
const files = all.slice(0, N);

let browser = null, page = null;
async function fresh() {
  if (browser) { try { await browser.close(); } catch (_) {} }
  browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--js-flags=--max-old-space-size=2048'], protocolTimeout: 120000 });
  page = await browser.newPage();
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfPostscriptToPdf === 'function' && typeof window.__pdfLoadBytes === 'function');
}
await fresh();

const results = [];
let n = 0;
for (const ps of files) {
  if (n > 0 && n % 15 === 0) { try { await fresh(); } catch (_) {} }
  n++;
  const id = ps.split('/').pop().replace('.ps', '');
  const rec = { id, status: '', score: null };
  try {
    const text = readFileSync(ps, 'latin1');
    // KeyPDF: import the .ps to a PDF, load it, and read the rendered page canvas.
    const res = await Promise.race([
      page.evaluate(async (t) => {
        try {
          const pdf = await window.__pdfPostscriptToPdf(t);
          await window.__pdfLoadBytes(pdf, 'x.pdf');
          const t0 = Date.now();
          while (!document.querySelector('.pdf-page canvas') && Date.now() - t0 < 20000) await new Promise(r => setTimeout(r, 150));
          await new Promise(r => setTimeout(r, 700));
          const cv = document.querySelector('.pdf-page canvas');
          if (!cv) return { ok: false, err: 'no-canvas' };
          return { ok: true, png: cv.toDataURL('image/png'), w: cv.width, h: cv.height };
        } catch (e) { return { ok: false, err: String(e && e.message || e).slice(0, 80) }; }
      }, text),
      new Promise(r => setTimeout(() => r({ ok: false, err: 'TIMEOUT' }), 45000))
    ]);
    if (!res.ok) { rec.status = 'KP_FAIL'; rec.err = res.err; results.push(rec); console.log(`✗ ${id} KP_FAIL ${res.err}`); continue; }
    writeFileSync(`${OUT}/${id}_kpraw.png`, Buffer.from(res.png.split(',')[1], 'base64'));
    try {
      // gs renders the .ps at its NATURAL page size (r72); then resize KeyPDF's
      // canvas to exactly the gs image dims so the two are aligned for diffing
      // (forcing gs to the canvas size via -g mis-fits and inflates the diff).
      execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=1 -dLastPage=1 -o ${OUT}/${id}_ref_1.png "${ps}" 2>/dev/null`, { timeout: 60000 });
      execSync(`python3 -c "from PIL import Image; r=Image.open('${OUT}/${id}_ref_1.png'); Image.open('${OUT}/${id}_kpraw.png').convert('RGB').resize(r.size).save('${OUT}/${id}_kp_1.png')"`, { timeout: 30000 });
      const out = execSync(`python3 "${process.cwd()}/src/node/pdf2ps-diff.py" ${OUT} ${id} ref kp`).toString().trim();
      const nums = (out.match(/[\d.]+%/g) || []).map(s => parseFloat(s));
      rec.score = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
      rec.status = 'OK'; rec.detail = out;
    } catch (e) { rec.status = 'DIFF_ERR'; rec.err = String(e).slice(0, 60); }
    results.push(rec);
    console.log(`  ${id} ${rec.score != null ? rec.score.toFixed(2) + '%' : rec.status}`);
  } catch (e) { rec.status = 'CRASH'; rec.err = String(e).slice(0, 80); results.push(rec); console.log(`✗ ${id} CRASH`); try { await fresh(); } catch (_) {} }
}
await browser.close();

const scored = results.filter(r => r.score != null).sort((a, b) => b.score - a.score);
const errs = results.filter(r => r.score == null);
const v = scored.map(r => r.score).sort((a, b) => a - b);
const med = v.length ? v[Math.floor(v.length / 2)] : 0, mean = v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
console.log('\n======= KeyPDF-render vs Ghostscript-render (same .ps) =======');
console.log(`files=${results.length} scored=${scored.length} kp_fails=${errs.filter(e => e.status === 'KP_FAIL').length} other=${errs.filter(e => e.status !== 'KP_FAIL').length}`);
console.log(`median=${med.toFixed(2)}% mean=${mean.toFixed(2)}%  <2%=${v.filter(x => x < 2).length} <5%=${v.filter(x => x < 5).length} <10%=${v.filter(x => x < 10).length} <30%=${v.filter(x => x < 30).length} >=30%=${v.filter(x => x >= 30).length}`);
console.log('\nWORST 15:'); scored.slice(0, 15).forEach(r => console.log(`  ${r.id} ${r.score.toFixed(1)}%`));
console.log('\nBEST 10:'); scored.slice(-10).reverse().forEach(r => console.log(`  ${r.id} ${r.score.toFixed(2)}%`));
if (errs.length) { console.log('\nFAILS:'); errs.forEach(r => console.log(`  ${r.id} ${r.status} ${r.err || ''}`)); }
writeFileSync(`${OUT}/report.json`, JSON.stringify(results, null, 1));
