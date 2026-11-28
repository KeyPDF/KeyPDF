import puppeteer from 'puppeteer';
import fs from 'fs/promises';

const testSignature = process.argv.includes('--signature');
const testRasterImage = process.argv.includes('--image');

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1300, height: 950, deviceScaleFactor: 2 });
page.on('pageerror', error => console.log('PAGEERR', error.message));
page.on('console', message => {
  if (/EmptyPage|SVG|error/i.test(message.text())) console.log('PAGE', message.text());
});

async function snapshot(tag) {
  const result = await page.evaluate(() => {
    const wrap = document.querySelector('.json-edit-image-wrap:not(.locked)');
    const pageElement = document.querySelector('.json-edit-page, .pdf-page');
    if (!wrap || !pageElement) return null;
    const wr = wrap.getBoundingClientRect();
    const pr = pageElement.getBoundingClientRect();
    return {
      wrap: { x: wr.x, y: wr.y, width: wr.width, height: wr.height },
      page: { x: pr.x, y: pr.y, width: pr.width, height: pr.height },
      selected: wrap.classList.contains('selected'),
      zIndex: getComputedStyle(wrap).zIndex,
      inlineSvg: !!wrap.querySelector('.json-edit-vector-holder')?.shadowRoot?.querySelector('svg'),
    };
  });
  if (!result) throw new Error(`${tag}: SVG overlay was not found`);
  const png = await page.screenshot({
    clip: {
      x: result.wrap.x,
      y: result.wrap.y,
      width: result.wrap.width,
      height: result.wrap.height,
    },
  });
  const ink = await page.evaluate(async b64 => {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = `data:image/png;base64,${b64}`;
    });
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] < 200 || pixels[i + 1] < 200 || pixels[i + 2] < 200) dark++;
    }
    return dark;
  }, Buffer.from(png).toString('base64'));
  await fs.writeFile(`/tmp/svg-empty-${tag}.png`, png);
  console.log(tag, JSON.stringify({ ...result, darkPixels: ink }));
  return { ...result, darkPixels: ink };
}

try {
  console.log('opening final.html');
  await page.goto('http://127.0.0.1:8000/final.html', { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForFunction(() => typeof window.__keypdfNewEmptyPage === 'function', { timeout: 60000 });
  if (await page.$('#startPage:not(.hidden)')) {
    await page.click('#spStartBtn');
  }
  console.log('clicking empty page', await page.evaluate(() => ({
    bound: document.querySelector('[data-pdf-action="new-empty-page"]')?.dataset.pdfActionBound,
    load: typeof window.__pdfLoadBytes,
    toggle: typeof window.__pdfToggleEditMode,
  })));
  await page.evaluate(() => {
    const original = window.__pdfLoadBytes;
    window.__emptyProbe = { calls: 0 };
    window.__pdfLoadBytes = async function (...args) {
      window.__emptyProbe.calls++;
      window.__emptyProbe.bytes = args[0]?.length;
      try {
        const value = await original.apply(this, args);
        window.__emptyProbe.resolved = true;
        return value;
      } catch (error) {
        window.__emptyProbe.error = error?.stack || error?.message || String(error);
        throw error;
      }
    };
  });
  await page.click('[data-pdf-action="new-empty-page"]');
  await new Promise(resolve => setTimeout(resolve, 10000));
  console.log('post-click', await page.evaluate(() => ({
    pdfPages: document.querySelectorAll('.pdf-page').length,
    canvas: [...document.querySelectorAll('.pdf-page canvas')].map(c => [c.width, c.height]),
    jsonPage: !!document.querySelector('.json-edit-page'),
    hasModel: window.__pdfJsonPageEditor?.hasModel?.(),
    editMode: window.__PDF_EDIT_MODE_ENABLED,
    output: document.getElementById('output')?.textContent,
    probe: window.__emptyProbe,
  })));
  await page.waitForFunction(() => document.querySelector('.json-edit-page') && window.__pdfJsonPageEditor?.hasModel?.(), { timeout: 10000 });
  console.log('empty page is editable');

  if (testSignature) {
    await page.click('[data-kp-insert="signature"]');
    await page.waitForSelector('.kp-sig-overlay');
    await page.click('.kp-sig-tab[data-tab="type"]');
    await page.type('.kp-sig-typein', 'KeyPDF');
    await page.click('.kp-sig-place');
    console.log('signature placed');
  } else {
    const [chooser] = await Promise.all([
      page.waitForFileChooser({ timeout: 10000 }),
      page.click('[data-kp-insert="image"]'),
    ]);
    await chooser.accept([testRasterImage
      ? '/home/tim/Documents/Keypdf(wasm-editon) copy/logo.png'
      : '/home/tim/Downloads/crescent-moon-svgrepo-com.svg']);
    console.log(testRasterImage ? 'image selected' : 'svg selected');
  }
  await page.waitForSelector('.json-edit-image-wrap:not(.locked)', { timeout: 10000 });
  await new Promise(resolve => setTimeout(resolve, 500));
  const selected = await snapshot('selected');

  await page.mouse.click(selected.page.x + 40, selected.page.y + 40);
  await new Promise(resolve => setTimeout(resolve, 800));
  const deselected = await snapshot('deselected');
  if (deselected.darkPixels < selected.darkPixels * 0.5) {
    throw new Error(`SVG vanished after deselection (${selected.darkPixels} -> ${deselected.darkPixels})`);
  }
  await page.evaluate(() => window.zoomTo(1.1));
  await new Promise(resolve => setTimeout(resolve, 800));
  const zoomed = await snapshot('zoomed');
  if (zoomed.darkPixels < selected.darkPixels * 0.5) {
    throw new Error(`SVG vanished after zoom (${selected.darkPixels} -> ${zoomed.darkPixels})`);
  }
} finally {
  await browser.close();
}
