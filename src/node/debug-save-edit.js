// Like debug-save.js but makes a real text edit before saving.
// Compares orig-gs vs saved-gs to measure actual save fidelity (size-matched).
const puppeteer = require('puppeteer');
const fs = require('fs');
const { execFileSync, spawnSync } = require('child_process');
const { VisualCompareEngine } = require('./visual-compare');

const PDF = process.argv[2] || '/home/tim/Downloads/basic pdfs for edit/google docs/GOOGLE DOCSONLYTEXT.pdf';
const OUT = process.argv[3] || '/tmp/debug-save-googledocs-edit';
const INDEX = '/home/tim/Documents/Keypdf(wasm-editon)/index.html';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function gsRender(pdf, out, page) {
  const r = spawnSync('gs', ['-dNOPAUSE','-dBATCH','-sDEVICE=png16m','-r144',`-dFirstPage=${page}`,`-dLastPage=${page}`,`-sOutputFile=${out}`,pdf], { encoding:'utf8' });
  if (r.status !== 0) spawnSync('mutool', ['draw','-o',out,'-r','144',pdf,String(page)]);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-web-security','--allow-file-access-from-files'] });
  const p = await browser.newPage();
  await p.setViewport({ width: 1600, height: 1400 });
  p.on('dialog', d => d.accept().catch(() => {}));
  p.on('console', msg => { if (msg.text().startsWith('[IsolatedEditor]') || msg.text().startsWith('[PdfSaver]')) console.log('[browser]', msg.text()); });

  await p.goto('file://' + INDEX, { waitUntil: 'networkidle0' });
  await (await p.$('#file')).uploadFile(PDF);
  await p.waitForFunction(() => !!document.querySelector('#outputContainer canvas'), { timeout: 60000 });
  await p.evaluate(() => document.fonts.ready);
  await sleep(2000);

  await p.evaluate(() => window.__pdfSetEditModeActive(true));
  await p.waitForFunction(() => window.__PDF_EDIT_MODE_ENABLED === true, { timeout: 20000 });
  await sleep(1500);

  // Click first text layer to open overlay
  const clickTarget = await p.evaluate(() => {
    const layer = document.querySelector('.custom-textbox-layer');
    const rect = layer.getBoundingClientRect();
    return { x: rect.left + rect.width/2, y: rect.top + rect.height/2 };
  });
  await p.mouse.click(clickTarget.x, clickTarget.y);
  await p.waitForFunction(() => !!document.querySelector('.txt-edit-wrap'), { timeout: 10000 });
  await sleep(400);

  // Type a small change at the start of the first line
  await p.keyboard.press('Home');
  await p.keyboard.type('X');  // prepend 'X' to change content
  await sleep(200);

  // Commit
  await p.evaluate(() => { if (typeof window.__pdfCommitActiveTextbox === 'function') window.__pdfCommitActiveTextbox(); });
  await sleep(800);

  const state = await p.evaluate(() => ({
    committed: document.querySelectorAll('.txt-edit-wrap[data-committed-hitbox]').length,
    pending: !!(window.PdfSaver && window.PdfSaver.hasPendingEdits && window.PdfSaver.hasPendingEdits())
  }));
  console.log('After edit commit:', JSON.stringify(state));

  // Save
  await p.evaluate(() => { document.getElementById('savePdfBtn').click(); });
  await sleep(10000);

  const savedArr = await p.evaluate(() => Array.from(window.__pdfFileBytes || []));
  const savedPdf = `${OUT}/saved.pdf`;
  fs.writeFileSync(savedPdf, Buffer.from(savedArr));
  console.log(`Saved: ${savedPdf} (${savedArr.length} bytes)`);

  await browser.close();

  // Render both with gs
  const origPng = `${OUT}/original.png`;
  const savedPng = `${OUT}/saved.png`;
  gsRender(PDF, origPng, 1);
  gsRender(savedPdf, savedPng, 1);

  // Compare
  const engine = new VisualCompareEngine({ pixelThreshold: 0.1 });
  const result = await engine.compareImages(fs.readFileSync(origPng), fs.readFileSync(savedPng));
  fs.writeFileSync(`${OUT}/diff.png`, result.diffImage);
  fs.writeFileSync(`${OUT}/heatmap.png`, result.heatmap);
  for (let i = 0; i < result.zoomCrops.length; i++) fs.writeFileSync(`${OUT}/zoom-${i}.png`, result.zoomCrops[i].buffer);
  fs.writeFileSync(`${OUT}/report.json`, JSON.stringify({ pass: result.match, metrics: result.metrics, classification: result.classification }, null, 2));

  const m = result.metrics;
  console.log(`\norig-vs-saved: ${result.match ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`  SSIM: ${m.ssimScore.toFixed(4)} | pixelDiff: ${m.diffPercentage.toFixed(2)}% (${m.pixelDiffCount}px) | type: ${result.classification.primaryType}`);
  console.log(`  Artifacts: ${OUT}/`);
}
main().catch(e => { console.error(e.stack||e); process.exit(1); });
