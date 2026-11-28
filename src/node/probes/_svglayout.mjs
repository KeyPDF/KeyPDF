// Does adding an SVG disturb the EXISTING page content?
// Render the original page, add an SVG + save, render the saved page, then
// pixel-diff everywhere EXCEPT the SVG's own rectangle. Any nonzero diff
// outside that rect = the import broke existing layout.
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileP = promisify(execFile);
const PDF = process.argv[2] || '/home/tim/Downloads/untitled-7.pdf';
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const p = await b.newPage();
await p.setViewport({ width: 1200, height: 1400, deviceScaleFactor: 1 });
const svg = await fs.readFile('/home/tim/Downloads/crescent-moon-svgrepo-com.svg', 'utf8');
try {
  await p.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 60000 });
  await p.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 60000 });
  const by = await fs.readFile(PDF);
  await p.evaluate(async (b64) => {
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, 'doc.pdf');
  }, by.toString('base64'));
  await p.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 60000 });
  await new Promise(r => setTimeout(r, 1500));
  await p.evaluate(() => window.__pdfSetEditModeActive(true));
  await p.waitForFunction(() => window.__pdfJsonPageEditor?.hasModel?.(), { timeout: 30000 });
  await new Promise(r => setTimeout(r, 800));
  // Place the SVG mid-page (overlapping text on purpose).
  const rect = await p.evaluate((s) => {
    const el = window.__pdfJsonPageEditor.addVectorSvgFromText(s);
    if (!el) return null;
    el.width = 180; el.height = 180; el.x = 220; el.y = 300;
    return { x: el.x, y: el.y, w: el.width, h: el.height };
  }, svg);
  const saved = await p.evaluate(async () => {
    const bb = await window.__pdfJsonPageEditor.generatePdf();
    let s = ''; for (let i = 0; i < bb.length; i++) s += String.fromCharCode(bb[i]);
    return btoa(s);
  });
  await fs.writeFile('/tmp/layout_after.pdf', Buffer.from(saved, 'base64'));
  await fs.writeFile('/tmp/layout_before.pdf', by);
  await execFileP('pdftoppm', ['-png', '-r', '144', '-f', '1', '-l', '1', '-singlefile', '/tmp/layout_before.pdf', '/tmp/layout_before']);
  await execFileP('pdftoppm', ['-png', '-r', '144', '-f', '1', '-l', '1', '-singlefile', '/tmp/layout_after.pdf', '/tmp/layout_after']);
  console.log('svg rect (pt):', JSON.stringify(rect));
} catch (e) { console.error('FATAL', e.message); }
finally { await b.close(); }
