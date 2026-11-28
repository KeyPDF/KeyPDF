const puppeteer = require('puppeteer');
const INDEX = '/home/tim/Documents/Keypdf(wasm-editon)/index.html';
const PDF = '/home/tim/Downloads/basic pdfs for edit/google docs/GOOGLE DOCSONLYTEXT.pdf';
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-web-security','--allow-file-access-from-files'] });
  const p = await browser.newPage();
  await p.setViewport({ width: 1600, height: 1400 });
  p.on('dialog', d => d.accept().catch(() => {}));
  await p.goto('file://' + INDEX, { waitUntil: 'networkidle0' });
  await (await p.$('#file')).uploadFile(PDF);
  await p.waitForFunction(() => !!document.querySelector('#outputContainer canvas'), { timeout: 60000 });
  await p.evaluate(() => document.fonts.ready);
  await sleep(2000);
  await p.evaluate(() => window.__pdfSetEditModeActive(true));
  await p.waitForFunction(() => window.__PDF_EDIT_MODE_ENABLED === true, { timeout: 20000 });
  await sleep(1500);
  const clickTarget = await p.evaluate(() => {
    const layer = document.querySelector('.custom-textbox-layer');
    if (!layer) return null;
    const rect = layer.getBoundingClientRect();
    return { x: rect.left + rect.width/2, y: rect.top + rect.height/2 };
  });
  await p.mouse.click(clickTarget.x, clickTarget.y);
  await p.waitForFunction(() => !!document.querySelector('.txt-edit-wrap'), { timeout: 10000 });
  await sleep(400);

  const domState = await p.evaluate(() => {
    const ov = document.querySelector('.txt-edit-wrap');
    if (!ov) return { error: 'no overlay' };
    function norm(t) { return (t||'').replace(/[\u00AD\u200B]/g,'').replace(/\s+/g,' ').trim(); }
    function isSynthetic(ld) { return ld.dataset.synthetic === 'true' || !ld.dataset.lineId || ld.dataset.lineId === ''; }
    const lineDivs = Array.from(ov.querySelectorAll('.txt-line-wrap[data-line-id]'));
    const saveTextsC = new Map();
    let lastOrig = null;
    for (const ld of lineDivs) {
      const lid = ld.dataset.lineId;
      const cur = norm(ld.textContent || '');
      if (isSynthetic(ld)) {
        if (cur && lastOrig !== null) {
          const prev = saveTextsC.get(lastOrig) || '';
          saveTextsC.set(lastOrig, prev ? prev + ' ' + cur : cur);
        }
      } else { lastOrig = lid; saveTextsC.set(lid, cur); }
    }
    let mismatches = 0;
    const firstMismatches = [];
    for (const [lid, cur] of saveTextsC) {
      const orig = (ov._origTexts && ov._origTexts[lid]) || '';
      if (cur !== orig) {
        mismatches++;
        if (firstMismatches.length < 3) firstMismatches.push({ lid, cur: cur.slice(0,80), orig: orig.slice(0,80) });
      }
    }
    const synth = lineDivs.filter(isSynthetic).length;
    const orig = lineDivs.filter(ld => !isSynthetic(ld)).length;
    return { totalDivs: lineDivs.length, originalDivs: orig, syntheticDivs: synth, saveTextsCount: saveTextsC.size, mismatches, firstMismatches };
  });
  console.log(JSON.stringify(domState, null, 2));
  await browser.close();
}
main().catch(e => { console.error(e.stack||e); process.exit(1); });
