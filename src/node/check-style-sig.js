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

  const sigCheck = await p.evaluate(() => {
    const ov = document.querySelector('.txt-edit-wrap');
    if (!ov) return { error: 'no overlay' };

    function lineDivAlignMode(lineDiv) {
      if (!lineDiv) return 'left';
      return String((lineDiv.dataset && lineDiv.dataset.textAlignMode) || (lineDiv.style && lineDiv.style.textAlign) || 'left').toLowerCase() || 'left';
    }
    function extractStyledRuns(ov) {
      const result = [];
      for (const ld of ov.querySelectorAll('.txt-line-wrap[data-line-id]')) {
        const lineId = ld.dataset.lineId;
        const spans = ld.querySelectorAll('span');
        const lineRuns = [];
        for (const span of spans) {
          const text = span.textContent;
          if (!text) continue;
          lineRuns.push({ text, lineId,
            fontFamily: span.style.fontFamily || '',
            fontSize: parseFloat(span.style.fontSize) || 12,
            color: span.style.color || '#000000',
            fontWeight: span.style.fontWeight || 'normal',
            fontStyle: span.style.fontStyle || 'normal',
            textDecoration: span.style.textDecoration || 'none'
          });
        }
        if (!lineRuns.length) lineRuns.push({ text: (ld.textContent||'').trim(), lineId, fontFamily: ld.style.fontFamily||'', fontSize: 12, color: '#000000' });
        result.push(...lineRuns);
      }
      return result;
    }
    function styledRunsSignature(ov) {
      const lineModes = Array.from(ov.querySelectorAll('.txt-line-wrap[data-line-id]')).map(ld => ({ lineId: ld.dataset.lineId||'', textAlign: lineDivAlignMode(ld) }));
      return JSON.stringify({ lineModes, runs: extractStyledRuns(ov).map(r => ({ lineId:r.lineId||'', text:r.text||'', fontFamily:r.fontFamily||'', fontSize:Number(r.fontSize)||0, color:r.color||'', fontWeight:r.fontWeight||'normal', fontStyle:r.fontStyle||'normal', textDecoration:r.textDecoration||'none' })) });
    }

    const origSig = ov._origStyleSignature || '';
    const nowSig = styledRunsSignature(ov);
    const match = origSig === nowSig;

    // Find where they differ
    let firstDiff = -1;
    if (!match) {
      for (let i = 0; i < Math.min(origSig.length, nowSig.length); i++) {
        if (origSig[i] !== nowSig[i]) { firstDiff = i; break; }
      }
    }
    return {
      match,
      origLen: origSig.length,
      nowLen: nowSig.length,
      firstDiff,
      origContext: firstDiff >= 0 ? origSig.slice(Math.max(0,firstDiff-30), firstDiff+50) : '',
      nowContext: firstDiff >= 0 ? nowSig.slice(Math.max(0,firstDiff-30), firstDiff+50) : '',
    };
  });
  console.log(JSON.stringify(sigCheck, null, 2));
  await browser.close();
}
main().catch(e => { console.error(e.stack||e); process.exit(1); });
