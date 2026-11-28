#!/usr/bin/env node

const puppeteer = require('puppeteer');
const path = require('path');

const PDF_PATH = process.argv[2] || '/home/tim/Documents/pdf tools/issues to fix/works/5.pdf';
const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'index.html');

async function main() {
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1400, deviceScaleFactor: 1 });
  await page.goto(`file://${INDEX_PATH}`, { waitUntil: 'networkidle0' });

  const fileInput = await page.$('#file');
  await fileInput.uploadFile(PDF_PATH);

  await page.waitForFunction(() => !!document.querySelector('#outputContainer canvas'), { timeout: 60000 });
  await new Promise(r => setTimeout(r, 2000));

  const dims = await page.evaluate(() => {
    const wrapper = document.getElementById('viewportWrapper');
    const container = document.getElementById('outputContainer');
    const canvas = document.querySelector('#outputContainer canvas');

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      wrapper: wrapper ? {
        clientWidth: wrapper.clientWidth,
        clientHeight: wrapper.clientHeight,
        scrollWidth: wrapper.scrollWidth,
        scrollHeight: wrapper.scrollHeight,
        padding: window.getComputedStyle(wrapper).padding,
        rect: wrapper.getBoundingClientRect()
      } : null,
      container: container ? {
        offsetWidth: container.offsetWidth,
        offsetHeight: container.offsetHeight,
        transform: container.style.transform,
        computedTransform: window.getComputedStyle(container).transform,
        rect: container.getBoundingClientRect()
      } : null,
      canvas: canvas ? {
        width: canvas.width,
        height: canvas.height,
        styleWidth: canvas.style.width,
        styleHeight: canvas.style.height,
        rect: canvas.getBoundingClientRect()
      } : null,
      zoom: typeof window.getPDFZoom === 'function' ? window.getPDFZoom() : null
    };
  });

  console.log(JSON.stringify(dims, null, 2));
  await browser.close();
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
