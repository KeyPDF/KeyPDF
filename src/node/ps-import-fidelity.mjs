// IMPORTER fidelity: does KeyPDF's PS->PDF conversion preserve the page?
// gs renders the .ps AND gs renders KeyPDF's imported PDF — same rasteriser both
// sides, so the diff is pure CONVERSION error (no JPEG/font decoder noise). This
// is the metric to drive: it catches real import bugs, ignores decoder cosmetics.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';

const SRC = process.argv[2] || '/tmp/psexport';
const N = Number(process.argv[3] || 120);
const START = Number(process.argv[4] || 0);
const OUT = '/tmp/psfid';
mkdirSync(OUT, { recursive: true });
const all = execSync(`ls ${SRC}/*.ps 2>/dev/null`).toString().trim().split('\n').filter(Boolean);
const files = all.slice(START, START + N);

let browser = null, page = null;
async function fresh() {
  if (browser) { try { await browser.close(); } catch (_) {} }
  browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--js-flags=--max-old-space-size=2048'], protocolTimeout: 120000 });
  page = await browser.newPage();
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => typeof window.__pdfPostscriptToPdf === 'function');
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
    const r = await Promise.race([
      page.evaluate(async (t) => { try { const u = await window.__pdfPostscriptToPdf(t); let s = ''; const CH = 0x8000; for (let i = 0; i < u.length; i += CH) s += String.fromCharCode.apply(null, u.subarray(i, i + CH)); return { ok: 1, b64: btoa(s) }; } catch (e) { return { ok: 0, err: String(e && e.message || e).slice(0, 80) }; } }, text),
      new Promise(r => setTimeout(() => r({ ok: 0, err: 'TIMEOUT' }), 60000))
    ]);
    if (!r.ok) { rec.status = 'IMPORT_FAIL'; rec.err = r.err; results.push(rec); console.log(`✗ ${id} ${r.err}`); continue; }
    writeFileSync(`${OUT}/${id}.pdf`, Buffer.from(r.b64, 'base64'));
    execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=1 -dLastPage=3 -o ${OUT}/${id}_ref_%d.png "${ps}" 2>/dev/null`, { timeout: 60000 });
    execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=1 -dLastPage=3 -o ${OUT}/${id}_imp_%d.png ${OUT}/${id}.pdf 2>/dev/null`, { timeout: 60000 });
    const out = execSync(`python3 "${process.cwd()}/src/node/pdf2ps-diff.py" ${OUT} ${id} ref imp`).toString().trim();
    const nums = (out.match(/[\d.]+%/g) || []).map(s => parseFloat(s));
    rec.score = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
    rec.status = 'OK'; rec.detail = out;
    results.push(rec);
    console.log(`  ${id} ${rec.score != null ? rec.score.toFixed(2) + '%' : rec.status}`);
  } catch (e) { rec.status = 'ERR'; rec.err = String(e).slice(0, 80); results.push(rec); console.log(`✗ ${id} ERR`); }
}
await browser.close();
const sc = results.filter(r => r.score != null).sort((a, b) => b.score - a.score);
const errs = results.filter(r => r.score == null);
const v = sc.map(r => r.score).sort((a, b) => a - b);
const med = v.length ? v[Math.floor(v.length / 2)] : 0, mean = v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
console.log('\n===== IMPORTER FIDELITY (gs vs gs — real conversion error) =====');
console.log(`scored=${sc.length} fails=${errs.length} median=${med.toFixed(2)}% mean=${mean.toFixed(2)}%  <1%=${v.filter(x => x < 1).length} <2%=${v.filter(x => x < 2).length} <5%=${v.filter(x => x < 5).length} >=10%=${v.filter(x => x >= 10).length}`);
console.log('\nWORST 20 (real bugs to fix):');
sc.slice(0, 20).forEach(r => console.log(`  ${r.id} ${r.score.toFixed(1)}%  ${r.detail || ''}`));
if (errs.length) { console.log('\nFAILS:'); errs.forEach(r => console.log(`  ${r.id} ${r.status} ${r.err || ''}`)); }
writeFileSync(`${OUT}/report.json`, JSON.stringify(results, null, 1));
