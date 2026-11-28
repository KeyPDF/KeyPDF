import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 400000 });
const page = await browser.newPage();
await page.goto('http://localhost:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
await page.waitForFunction(() => window.__pdfOcrPaddle && window.__pdfOcrFontBuilder, { timeout: 30000 });
const out = await page.evaluate(async (b64) => {
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + b64; });
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const cx = c.getContext('2d');
  cx.drawImage(img, 0, 0);
  const lines = await window.__pdfOcrPaddle.recognizeCanvas(c);
  const imgData = cx.getImageData(0, 0, c.width, c.height);
  const res = window.__pdfOcrFontBuilder.buildFromRecognition(imgData, c.width, c.height, lines);
  if (!res || !res.bytes) return 'no font';
  const bytes = res.bytes;
  // parse: cmap (3,1 fmt4) -> gid for 'm','n'; glyf bbox; hmtx advance
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nt = dv.getUint16(4);
  const tables = {};
  for (let i = 0; i < nt; i++) {
    const o = 12 + i * 16;
    tables[String.fromCharCode(dv.getUint8(o), dv.getUint8(o+1), dv.getUint8(o+2), dv.getUint8(o+3))] = { off: dv.getUint32(o+8), len: dv.getUint32(o+12) };
  }
  const upem = dv.getUint16(tables.head.off + 18);
  const locFmt = dv.getInt16(tables.head.off + 50);
  const cm = tables.cmap.off;
  const ns = dv.getUint16(cm + 2);
  let sub = -1;
  for (let s = 0; s < ns; s++) {
    const pid = dv.getUint16(cm + 4 + s*8), eid = dv.getUint16(cm + 6 + s*8);
    if (pid === 3 && eid === 1) sub = cm + dv.getUint32(cm + 8 + s*8);
  }
  const segX2 = dv.getUint16(sub + 6);
  const endO = sub + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
  const gidFor = (u) => {
    for (let seg = 0; seg < segX2/2; seg++) {
      const end = dv.getUint16(endO + seg*2);
      if (u > end) continue;
      const start = dv.getUint16(startO + seg*2);
      if (u < start) return 0;
      const delta = dv.getInt16(deltaO + seg*2);
      const ro = dv.getUint16(rangeO + seg*2);
      if (ro === 0) return (u + delta) & 0xFFFF;
      const gi = dv.getUint16(rangeO + seg*2 + ro + (u - start)*2);
      return gi ? (gi + delta) & 0xFFFF : 0;
    }
    return 0;
  };
  const info = (ch) => {
    const gid = gidFor(ch.charCodeAt(0));
    const loca = tables.loca.off;
    const g0 = locFmt ? dv.getUint32(loca + gid*4) : dv.getUint16(loca + gid*2) * 2;
    const g1 = locFmt ? dv.getUint32(loca + gid*4 + 4) : dv.getUint16(loca + gid*2 + 2) * 2;
    let bbox = null, ncont = null;
    if (g1 > g0) {
      const go = tables.glyf.off + g0;
      ncont = dv.getInt16(go);
      bbox = [dv.getInt16(go+2), dv.getInt16(go+4), dv.getInt16(go+6), dv.getInt16(go+8)];
    }
    const numH = dv.getUint16(tables.hhea.off + 34);
    const adv = dv.getUint16(tables.hmtx.off + Math.min(gid, numH-1)*4);
    return { gid, ncont, bbox, adv };
  };
  let fb64 = ''; for (let i = 0; i < bytes.length; i += 0x8000) fb64 += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { upem, m: info('m'), n: info('n'), family: res.family, fontB64: btoa(fb64) };
}, readFileSync('/home/tim/.claude/image-cache/07858f34-915a-4f31-a6f3-a9491af9191c/19.png').toString('base64'));
console.log(JSON.stringify({ upem: out.upem, m: out.m, n: out.n }));
writeFileSync('/tmp/scanfont.ttf', Buffer.from(out.fontB64, 'base64'));
await browser.close();
