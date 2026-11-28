// ps-oracle.mjs — verify KeyPDF's PostScript import against Ghostscript (the
// reference interpreter). For each .ps: gs renders page 1 (ground truth), KeyPDF
// renders it, and we pixel-diff. Ranks worst-first and flags files that render
// (near-)blank in KeyPDF while gs shows content — the "randomly breaks" signature.
//
// Usage: node node/ps-oracle.mjs [corpusDir] [serverUrl]
//   corpusDir default /tmp/pscorpus ; server default http://localhost:8000/
// Requires: gs, puppeteer, and the dev server running.
import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const DIR = process.argv[2] || '/tmp/pscorpus';
const URL = process.argv[3] || 'http://localhost:8000/';
const OUT = '/tmp/ps-oracle'; mkdirSync(OUT, { recursive: true });
const R = 100; // gs render DPI
const files = readdirSync(DIR).filter(f => /\.ps$/i.test(f)).sort();

function pngDims(buf) { return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }; }

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-gpu'], protocolTimeout: 120000 });
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 1800, deviceScaleFactor: 1 });
await page.goto(URL, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => typeof window.__pdfPostscriptToPdf === 'function' && typeof window.__pdfRenderPageImage === 'function' && typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });

const rows = [];
for (const f of files) {
  const name = f.replace(/\.ps$/i, '');
  const gsPng = `${OUT}/${name}.gs.png`;
  let gw = 0, gh = 0, gsOk = false;
  try {
    execFileSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=png16m', '-r' + R, '-dFirstPage=1', '-dLastPage=1', '-o', gsPng, `${DIR}/${f}`], { timeout: 40000, stdio: 'ignore' });
    const b = readFileSync(gsPng); const d = pngDims(b); gw = d.w; gh = d.h; gsOk = gw > 0 && gh > 0;
  } catch (e) { rows.push({ name, err: 'gs failed' }); continue; }
  if (!gsOk) { rows.push({ name, err: 'gs blank' }); continue; }

  let psText; try { psText = readFileSync(`${DIR}/${f}`, 'latin1'); } catch (e) { rows.push({ name, err: 'read' }); continue; }
  const gsDataUrl = 'data:image/png;base64,' + readFileSync(gsPng).toString('base64');

  let r;
  try {
    r = await page.evaluate(async (psText, gsUrl, gw, gh) => {
      let pdf; try { pdf = window.__pdfPostscriptToPdf(psText); } catch (e) { return { err: 'convert:' + (e.message || e) }; }
      const u = pdf instanceof Uint8Array ? pdf : new Uint8Array(pdf || 0);
      if (!u.length) return { err: 'empty pdf' };
      await window.__pdfLoadBytes(u, 'o.pdf');
      await new Promise(r => setTimeout(r, 400));
      const img = await window.__pdfRenderPageImage(1, 2);
      if (!img) return { err: 'render null' };
      // draw both into gw×gh canvases and diff
      const load = src => new Promise(res => { const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = src; });
      const gsImg = await load(gsUrl); if (!gsImg) return { err: 'gs img load' };
      const cg = document.createElement('canvas'); cg.width = gw; cg.height = gh; const xg = cg.getContext('2d'); xg.drawImage(gsImg, 0, 0, gw, gh);
      const ck = document.createElement('canvas'); ck.width = gw; ck.height = gh; const xk = ck.getContext('2d'); xk.fillStyle = '#fff'; xk.fillRect(0, 0, gw, gh); xk.drawImage(img, 0, 0, gw, gh);
      const dg = xg.getImageData(0, 0, gw, gh).data, dk = xk.getImageData(0, 0, gw, gh).data;
      let sum = 0, n = 0, inkG = 0, inkK = 0;
      for (let i = 0; i < dg.length; i += 4 * 7) {
        const a = (dg[i] + dg[i + 1] + dg[i + 2]) / 3, b = (dk[i] + dk[i + 1] + dk[i + 2]) / 3;
        sum += Math.abs(dg[i] - dk[i]) + Math.abs(dg[i + 1] - dk[i + 1]) + Math.abs(dg[i + 2] - dk[i + 2]);
        n++; if (a < 245) inkG++; if (b < 245) inkK++;
      }
      return { mae: sum / (n * 3), inkG: inkG / n, inkK: inkK / n };
    }, psText, gsDataUrl, gw, gh);
  } catch (e) { r = { err: 'eval:' + (e.message || e).slice(0, 60) }; }

  if (r.err) { rows.push({ name, err: r.err }); continue; }
  // blank flag: gs has real ink but keypdf has almost none
  const blank = r.inkG > 0.01 && r.inkK < r.inkG * 0.15;
  rows.push({ name, mae: r.mae, inkG: r.inkG, inkK: r.inkK, blank });
}
await browser.close();

const bad = rows.filter(r => r.err);
const ok = rows.filter(r => !r.err).sort((a, b) => (b.blank - a.blank) || (b.mae - a.mae));
console.log('\n=== PS ORACLE (KeyPDF vs Ghostscript), ' + rows.length + ' files ===');
console.log('worst first (BLANK = renders empty vs gs):\n');
for (const r of ok) console.log((r.blank ? 'BLANK ' : '      ') + r.name.padEnd(14) + ' MAE ' + r.mae.toFixed(1).padStart(6) + '  ink gs ' + (r.inkG * 100).toFixed(1) + '% kp ' + (r.inkK * 100).toFixed(1) + '%');
if (bad.length) { console.log('\nCONVERT/GS ERRORS:'); for (const r of bad) console.log('  ' + r.name + ': ' + r.err); }
const blanks = ok.filter(r => r.blank).length;
console.log('\nsummary: ' + ok.length + ' rendered, ' + blanks + ' BLANK, ' + bad.length + ' errored. median MAE ' + (ok.length ? ok.map(r => r.mae).sort((a, b) => a - b)[ok.length >> 1].toFixed(1) : 'n/a'));
writeFileSync(OUT + '/results.json', JSON.stringify(rows, null, 1));
console.log('gs refs + results.json in ' + OUT);
