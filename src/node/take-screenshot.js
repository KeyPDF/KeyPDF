#!/usr/bin/env node

const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

const PDF_PATH = process.argv[2] || '/home/tim/Documents/pdf tools/issues to fix/works/5.pdf';
const OUTPUT = process.argv[3] || '/tmp/pdf-screenshot.png';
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

  const outputBox = await page.$('#outputContainer');
  await outputBox.screenshot({ path: OUTPUT });

  console.log(`Screenshot saved to: ${OUTPUT}`);
  await browser.close();
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
