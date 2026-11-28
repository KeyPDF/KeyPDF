// One-off: judge WHITE-on-transparent SVG art by saving onto a DARK page
// background (editor __bgColor path) and diffing against the SVG composited
// on the same dark color.
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileP = promisify(execFile);
const URL = 'http://127.0.0.1:8000/', BLANK = '/home/tim/Downloads/untitled-12.pdf', OUT = '/tmp/svgbatch';
const BG = '#1a1a3c';
const PAGE_W = 612, PAGE_H = 792, S = 2;
const files = process.argv.slice(2);
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1200, height: 1400, deviceScaleFactor: 1 });
page.on('dialog', d => d.accept().catch(() => {}));
const blankB64 = (await fs.readFile(BLANK)).toString('base64');
for (const file of files) {
  const tag = path.basename(file).replace(/[^\w.-]+/g, '_').replace(/\.svg$/i, '') + '_dark';
  try {
    const svgText = await fs.readFile(file, 'utf8');
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
    await page.evaluate(async (b64) => {
      const bin = atob(b64); const u = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      await window.__pdfLoadBytes(u, 'blank.pdf');
    }, blankB64);
    await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
    await page.evaluate(() => window.__pdfSetEditModeActive(true));
    await page.waitForFunction(() => window.__pdfJsonPageEditor?.hasModel?.(), { timeout: 30000 });
    await new Promise(r => setTimeout(r, 400));
    const rect = await page.evaluate((s, pw, ph, bg) => {
      const el = window.__pdfJsonPageEditor.addVectorSvgFromText(s);
      if (!el) return null;
      const m = 20, ar = el.height / el.width;
      let w = pw - m * 2, h = w * ar;
      if (h > ph - m * 2) { h = ph - m * 2; w = h / ar; }
      el.width = w; el.height = h; el.x = (pw - w) / 2; el.y = (ph - h) / 2;
      window.__pdfJsonPageModel.page.__bgColor = bg; // dark page → white art visible
      return { x: el.x, y: el.y, w, h };
    }, svgText, PAGE_W, PAGE_H, BG);
    if (!rect) { console.log('NO_VECTOR', file); continue; }
    const pdfB64 = await page.evaluate(async () => {
      const bb = await window.__pdfJsonPageEditor.generatePdf();
      let s = ''; for (let i = 0; i < bb.length; i++) s += String.fromCharCode(bb[i]);
      return btoa(s);
    });
    const pdfPath = path.join(OUT, tag + '.pdf');
    await fs.writeFile(pdfPath, Buffer.from(pdfB64, 'base64'));
    await execFileP('pdftoppm', ['-png', '-r', String(72 * S), '-singlefile', pdfPath, path.join(OUT, tag + '_page')]);
    const pngB64 = (await fs.readFile(path.join(OUT, tag + '_page.png'))).toString('base64');
    const diff = await page.evaluate(async (png, svgSrc, r, S2, ph, bg) => {
      const load = src => new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = bad; im.src = src; });
      const sw = Math.round(r.w * S2), sh = Math.round(r.h * S2);
      const sx = Math.round(r.x * S2), sy = Math.round((ph - r.y - r.h) * S2);
      const A = document.createElement('canvas'); A.width = sw; A.height = sh;
      const a = A.getContext('2d', { willReadFrequently: true });
      a.drawImage(await load('data:image/png;base64,' + png), sx, sy, sw, sh, 0, 0, sw, sh);
      const doc = new DOMParser().parseFromString(svgSrc, 'image/svg+xml');
      const root = doc.documentElement;
      const num = v => { const n = parseFloat(v); return isFinite(n) && n > 0 ? n : null; };
      if (!num(root.getAttribute('width')) || !num(root.getAttribute('height'))) {
        const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
        if (vb.length === 4) { root.setAttribute('width', vb[2]); root.setAttribute('height', vb[3]); }
      }
      const B = document.createElement('canvas'); B.width = sw; B.height = sh;
      const b = B.getContext('2d', { willReadFrequently: true });
      b.fillStyle = bg; b.fillRect(0, 0, sw, sh);
      b.drawImage(await load('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(root))), 0, 0, sw, sh);
      const da = a.getImageData(0, 0, sw, sh).data, db = b.getImageData(0, 0, sw, sh).data;
      const at = (d, x, y) => { const i = (y * sw + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
      const delta = (p, q) => Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));
      const nm = (d, x, y, p) => { for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) { const nx = x + ox, ny = y + oy; if (nx >= 0 && ny >= 0 && nx < sw && ny < sh && delta(p, at(d, nx, ny)) <= 48) return true; } return false; };
      let bad = 0, ink = 0;
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        const pa = at(da, x, y), pb = at(db, x, y);
        if (delta(pa, pb) > 48 && !nm(db, x, y, pa) && !nm(da, x, y, pb)) bad++;
        if (delta(pb, [26, 26, 60]) > 48) ink++;
      }
      const C = document.createElement('canvas'); C.width = sw * 2 + 10; C.height = sh;
      const c = C.getContext('2d'); c.fillStyle = '#888'; c.fillRect(0, 0, C.width, C.height);
      c.drawImage(B, 0, 0); c.drawImage(A, sw + 10, 0);
      return { pct: bad / (sw * sh) * 100, inkPct: ink / (sw * sh) * 100, comp: C.toDataURL('image/png').split(',')[1] };
    }, pngB64, svgText, rect, S, PAGE_H, BG);
    await fs.writeFile(path.join(OUT, tag + '_cmp.png'), Buffer.from(diff.comp, 'base64'));
    console.log(`${diff.pct > 1 ? 'BROKEN' : 'OK'}  diff=${diff.pct.toFixed(3)}%  ink=${diff.inkPct.toFixed(1)}%  ${path.basename(file)}`);
  } catch (e) { console.log('ERROR', file, e.message.slice(0, 150)); }
}
await browser.close();
