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
    const rect = layer.getBoundingClientRect();
    return { x: rect.left + rect.width/2, y: rect.top + rect.height/2 };
  });
  await p.mouse.click(clickTarget.x, clickTarget.y);
  await p.waitForFunction(() => !!document.querySelector('.txt-edit-wrap'), { timeout: 10000 });
  await sleep(400);

  const movedCheck = await p.evaluate(() => {
    const ov = document.querySelector('.txt-edit-wrap');
    const container = document.getElementById('outputContainer');
    const lines = (container && container.__pdfTextLines) || [];

    const bounds = ov._overlayBounds || {};
    const overlayLeft = Number(parseFloat(ov.style.left)) || Number(bounds.left) || 0;
    const overlayTop  = Number(parseFloat(ov.style.top))  || Number(bounds.top)  || 0;

    const lineDivs = Array.from(ov.querySelectorAll('.txt-line-wrap[data-line-id]'));
    const results = [];
    let movedCount = 0;
    for (const ld of lineDivs) {
      const lid = ld.dataset.lineId;
      const line = lines.find(l => l && String(l.id) === String(lid));
      if (!line) continue;
      const marginLeft = Number(parseFloat(ld.style.marginLeft)) || 0;
      const lineLeft = overlayLeft + marginLeft;
      const lineTop  = overlayTop + (Number(ld.offsetTop) || 0);
      const dx = lineLeft - (Number(line.left) || 0);
      const dy = lineTop  - (Number(line.top) || 0);
      const moved = Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01;
      if (moved) movedCount++;
      results.push({ lid: lid.slice(-10), lineDotLeft: Number(line.left).toFixed(2), lineDotTop: Number(line.top).toFixed(2), lineLeft: lineLeft.toFixed(2), lineTop: lineTop.toFixed(2), dx: dx.toFixed(3), dy: dy.toFixed(3), moved });
    }
    return { movedCount, total: lineDivs.length, overlayLeft, overlayTop, samples: results.slice(0, 5) };
  });
  console.log(JSON.stringify(movedCheck, null, 2));
  await browser.close();
}
main().catch(e => { console.error(e.stack||e); process.exit(1); });
