#!/usr/bin/env node

/**
 * Performance test for PDF rendering
 * Measures total time and breaks down key phases
 */

const puppeteer = require('puppeteer');
const path = require('path');

async function measurePerformance(pdfPath, pageNumber = 1) {
  const startTotal = Date.now();
  console.log(`\n=== Performance Test: ${path.basename(pdfPath)} (Page ${pageNumber}) ===\n`);

  let browser;
  try {
    // 1. Browser launch
    const startBrowser = Date.now();
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const browserTime = Date.now() - startBrowser;
    console.log(`✓ Browser launch: ${browserTime}ms`);

    const page = await browser.newPage();

    // Track console logs with timing
    const perfLogs = [];
    page.on('console', msg => {
      const text = msg.text();
      if (text.includes('[Perf]') || text.includes('took')) {
        perfLogs.push(text);
      }
    });

    // 2. Page navigation
    const startNav = Date.now();
    const distPath = path.resolve(__dirname, '../dist');
    const fileUrl = `file://${distPath}/index.html`;
    await page.goto(fileUrl, { waitUntil: 'networkidle0' });
    const navTime = Date.now() - startNav;
    console.log(`✓ Page navigation: ${navTime}ms`);

    // 3. PDF loading and rendering
    const startRender = Date.now();
    const absolutePdfPath = path.resolve(pdfPath);

    await page.evaluate(async (pdfPath, pageNum) => {
      // Wait for the editor to be available
      while (!window.editorInstance) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      const startLoad = performance.now();
      await window.editorInstance.loadPDF(pdfPath, pageNum);
      const loadTime = performance.now() - startLoad;
      console.log(`[Perf] PDF load + render: ${loadTime.toFixed(2)}ms`);
    }, absolutePdfPath, pageNumber);

    const renderTime = Date.now() - startRender;
    console.log(`✓ PDF processing total: ${renderTime}ms`);

    // 4. Wait for rendering to complete
    await page.waitForTimeout(500);

    const totalTime = Date.now() - startTotal;

    console.log(`\n--- Breakdown ---`);
    console.log(`Browser startup: ${browserTime}ms (${((browserTime/totalTime)*100).toFixed(1)}%)`);
    console.log(`Page navigation: ${navTime}ms (${((navTime/totalTime)*100).toFixed(1)}%)`);
    console.log(`PDF processing:  ${renderTime}ms (${((renderTime/totalTime)*100).toFixed(1)}%)`);
    console.log(`\n⏱️  TOTAL TIME: ${totalTime}ms\n`);

    if (perfLogs.length > 0) {
      console.log(`--- Detailed Performance Logs ---`);
      perfLogs.forEach(log => console.log(log));
    }

  } catch (error) {
    console.error('Error during performance test:', error);
    throw error;
  } finally {
    if (browser) {
      await browser.close();
    }
  }
}

// Run the test
const pdfPath = process.argv[2] || '/home/tim/Documents/bugs on pdf js/layout/tracemonkey_freetext-dec.pdf';
const pageNumber = parseInt(process.argv[3]) || 1;

measurePerformance(pdfPath, pageNumber).catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
