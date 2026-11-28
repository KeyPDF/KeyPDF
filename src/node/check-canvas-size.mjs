import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { basename } from 'node:path';

const GS_CACHE = '/tmp/ghent-gs-cache';
const FILES = [
  '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG010_CMYK_OP_x3.pdf',
  '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-FontSupport/5_Font_Substitution_x3/GWG050_Font_Substitution_x3.pdf',
  '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG181_16Bit_DeviceCMYK_x4.pdf',
];

const browser = await puppeteer.launch({
  headless: 'new', userDataDir: '/tmp/kp-size-check',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  protocolTimeout: 60000,
});

for (const file of FILES) {
  const name = basename(file, '.pdf');
  const gsPath = `${GS_CACHE}/${name}-gs.png`;
  const gsImg = PNG.sync.read(readFileSync(gsPath));
  
  // Try different viewport widths
  for (const vpW of [gsImg.width, gsImg.width + 20]) {
    const page = await browser.newPage();
    await page.setViewport({ width: vpW, height: gsImg.height + 300, deviceScaleFactor: 1 });
    await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 20000 });
    await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 10000 });
    
    const b64 = readFileSync(file).toString('base64');
    await page.evaluate(async (b64, nm) => {
      const bin = atob(b64);
      const u = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      await window.__pdfLoadBytes(u, nm);
    }, b64, name + '.pdf');
    
    await page.waitForFunction(() => document.querySelectorAll('.pdf-page canvas').length > 0, { timeout: 20000 });
    await new Promise(r => setTimeout(r, 2000));
    
    const info = await page.evaluate(() => {
      const c = document.querySelector('.pdf-page canvas');
      if (!c) return null;
      return { w: c.width, h: c.height, cssW: c.style.width, cssH: c.style.height };
    });
    
    console.log(`${name}: GS=${gsImg.width}x${gsImg.height} VP=${vpW} Canvas=${info?.w}x${info?.h}`);
    await page.close();
  }
}

await browser.close();
