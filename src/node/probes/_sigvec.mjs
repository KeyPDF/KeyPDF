// Vector-signature e2e: draw strokes in the real modal + type a name, place
// both, verify the model elements are TRUE VECTOR, save, render with poppler.
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const p = await b.newPage();
await p.setViewport({ width: 1200, height: 1400, deviceScaleFactor: 1 });
p.on('pageerror', e => console.log('PAGEERR', e.message.slice(0, 200)));
p.on('dialog', d => { console.log('DIALOG:', d.message()); d.accept().catch(() => {}); });
const pdf = await fs.readFile('/home/tim/Downloads/untitled-12.pdf');
try {
  await p.goto('http://127.0.0.1:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await p.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  await p.evaluate(async (b64) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, 't.pdf');
  }, pdf.toString('base64'));
  await p.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));
  await p.evaluate(() => window.__pdfSetEditModeActive(true));
  await p.waitForFunction(() => window.__pdfJsonPageEditor?.hasModel?.(), { timeout: 30000 });
  await new Promise(r => setTimeout(r, 500));

  // ── DRAW: open modal, scribble on the pad with the mouse, place.
  await p.evaluate(() => window.__kpSignature.open());
  await p.waitForSelector('.kp-sig-pad', { visible: true });
  const pad = await p.$('.kp-sig-pad');
  const pb = await pad.boundingBox();
  await p.mouse.move(pb.x + 40, pb.y + 90);
  await p.mouse.down();
  // a loopy "signature" squiggle
  for (let i = 0; i <= 60; i++) {
    const t = i / 60;
    const x = pb.x + 40 + t * (pb.width - 80);
    const y = pb.y + 90 + Math.sin(t * Math.PI * 4) * 35 - t * 20;
    await p.mouse.move(x, y);
  }
  await p.mouse.up();
  // second stroke: a crossing line
  await p.mouse.move(pb.x + 60, pb.y + 130); await p.mouse.down();
  await p.mouse.move(pb.x + pb.width - 70, pb.y + 60, { steps: 12 }); await p.mouse.up();
  await p.click('.kp-sig-place');
  await new Promise(r => setTimeout(r, 700));
  const drawEl = await p.evaluate(() => {
    const els = window.__pdfJsonPageModel.page.elements;
    const el = els[els.length - 1];
    return { type: el.type, sig: !!el.__signature, ops: (el.__vectorOps || '').length, w: el.width | 0, h: el.height | 0 };
  });
  console.log('drawn signature element:', JSON.stringify(drawEl));

  // ── TYPE: open modal, type tab, enter a name, place.
  await p.evaluate(() => window.__kpSignature.open());
  await p.waitForSelector('.kp-sig-tab[data-tab="type"]', { visible: true });
  await p.click('.kp-sig-tab[data-tab="type"]');
  await p.type('.kp-sig-typein', 'Tim Keypdf');
  await p.click('.kp-sig-place');
  await new Promise(r => setTimeout(r, 2500));
  const typeEl = await p.evaluate(() => {
    const els = window.__pdfJsonPageModel.page.elements;
    const el = els[els.length - 1];
    return { type: el.type, sig: !!el.__signature, ops: (el.__vectorOps || '').length, isImage: el.type === 'image' };
  });
  console.log('typed signature element:', JSON.stringify(typeEl));

  await p.screenshot({ path: '/tmp/sig_editor.png' });
  const saved = await p.evaluate(async () => {
    const bb = await window.__pdfJsonPageEditor.generatePdf();
    let s = ''; for (let i = 0; i < bb.length; i++) s += String.fromCharCode(bb[i]);
    return btoa(s);
  });
  await fs.writeFile('/tmp/sig_saved.pdf', Buffer.from(saved, 'base64'));
  console.log('saved bytes', Buffer.from(saved, 'base64').length);
} catch (e) { console.error('FATAL', e.message); }
finally { await b.close(); }
