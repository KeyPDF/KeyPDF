#!/usr/bin/env node

/**
 * Debug script to inspect PDF text rendering output
 *
 * Usage:
 *   node node/debug-text-rendering.js <path-to-pdf>
 *
 * This script:
 * 1. Loads a PDF file in the viewer
 * 2. Waits for rendering to complete
 * 3. Extracts the full outputContainer HTML
 * 4. Analyzes text run statistics (merged vs fragmented)
 * 5. Saves output to tmp/debug-text-rendering-<timestamp>/
 */

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const PDF_PATH = process.argv[2] || '/home/tim/Downloads/sample.pdf';
const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'index.html');
const RUN_STAMP = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const OUT_DIR = path.join(ROOT, 'tmp', `debug-text-rendering-${RUN_STAMP}`);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!fs.existsSync(PDF_PATH)) {
    throw new Error(`Input PDF not found: ${PDF_PATH}`);
  }
  if (!fs.existsSync(INDEX_PATH)) {
    throw new Error(`index.html not found: ${INDEX_PATH}`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('='.repeat(80));
  console.log('PDF Text Rendering Debug Tool');
  console.log('='.repeat(80));
  console.log('[INFO] Input PDF:', PDF_PATH);
  console.log('[INFO] Output dir:', OUT_DIR);
  console.log('[INFO] Timestamp:', RUN_STAMP);
  console.log('='.repeat(80));

  const browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-web-security',
      '--allow-file-access-from-files'
    ]
  });

  let page;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1200 });

    // Log console messages from the browser
    page.on('console', (msg) => {
      const type = msg.type();
      const text = msg.text();
      if (type === 'error' || text.includes('[text-render]') || text.includes('TEXT')) {
        console.log(`[BROWSER ${type.toUpperCase()}] ${text}`);
      }
    });

    // Navigate to the viewer
    console.log('[STEP 1] Loading viewer...');
    await page.goto(`file://${INDEX_PATH}`, { waitUntil: 'networkidle0' });

    // Upload the PDF
    console.log('[STEP 2] Uploading PDF...');
    const fileInput = await page.$('#file');
    if (!fileInput) {
      throw new Error('File input #file not found');
    }
    await fileInput.uploadFile(PDF_PATH);

    // Wait for rendering to complete
    console.log('[STEP 3] Waiting for rendering...');
    await page.waitForFunction(
      () => {
        const canvas = document.querySelector('#outputContainer canvas');
        const textLayer = document.querySelector('#outputContainer .text-layer');
        return !!(canvas && textLayer);
      },
      { timeout: 60000 }
    );

    // Give it a bit more time to ensure all text runs are rendered
    await sleep(2000);

    console.log('[STEP 4] Extracting rendering data...');

    // Extract detailed rendering information
    const renderingData = await page.evaluate(() => {
      const outputContainer = document.getElementById('outputContainer');
      if (!outputContainer) {
        return { error: 'outputContainer not found' };
      }

      // Get full HTML
      const fullHtml = outputContainer.innerHTML;

      // Get text layer
      const textLayer = outputContainer.querySelector('.text-layer');
      const textLayerHtml = textLayer ? textLayer.innerHTML : '';

      // Analyze text runs
      const textRuns = Array.from(outputContainer.querySelectorAll('.text-run'));
      const runStats = textRuns.map((run, index) => {
        const span = run.querySelector('span');
        const transform = run.style.transform || '';
        const matrixMatch = transform.match(/matrix\(([-\d.e, ]+)\)/);
        const matrix = matrixMatch ? matrixMatch[1].split(',').map(v => parseFloat(v.trim())) : null;

        return {
          index,
          text: span ? span.textContent : '',
          sourceText: span ? span.__pdfSourceText : '',
          fontSize: span ? span.style.fontSize : '',
          fontFamily: span ? span.style.fontFamily : '',
          color: span ? span.style.color : '',
          transform: transform,
          matrix: matrix,
          scale: matrix ? Math.round(matrix[0] * 1000) / 1000 : null,
          posX: matrix ? Math.round(matrix[4] * 100) / 100 : null,
          posY: matrix ? Math.round(matrix[5] * 100) / 100 : null,
          width: span ? span.style.width : '',
          height: span ? span.style.height : ''
        };
      });

      // Group runs by line (same Y position)
      const runsByLine = {};
      runStats.forEach(run => {
        const lineKey = run.posY !== null ? Math.round(run.posY) : 'unknown';
        if (!runsByLine[lineKey]) runsByLine[lineKey] = [];
        runsByLine[lineKey].push(run);
      });

      // Calculate statistics
      const totalRuns = runStats.length;
      const totalChars = runStats.reduce((sum, r) => sum + (r.text ? r.text.length : 0), 0);
      const avgCharsPerRun = totalRuns > 0 ? (totalChars / totalRuns).toFixed(2) : 0;
      const singleCharRuns = runStats.filter(r => r.text && r.text.length === 1).length;
      const multiCharRuns = runStats.filter(r => r.text && r.text.length > 1).length;

      // Get unique font sizes (scales)
      const uniqueScales = [...new Set(runStats.map(r => r.scale).filter(s => s !== null))];

      // Get text selection model if available
      const selectionModel = outputContainer.__pdfTextSelectionModel || null;
      const selectionRuns = selectionModel && Array.isArray(selectionModel.runs)
        ? selectionModel.runs.length
        : 0;

      return {
        fullHtml,
        textLayerHtml,
        runStats,
        runsByLine,
        statistics: {
          totalRuns,
          totalChars,
          avgCharsPerRun,
          singleCharRuns,
          multiCharRuns,
          fragmentationRatio: totalRuns > 0 ? (singleCharRuns / totalRuns * 100).toFixed(1) + '%' : '0%',
          linesDetected: Object.keys(runsByLine).length,
          uniqueFontScales: uniqueScales.length,
          fontScales: uniqueScales.sort((a, b) => b - a),
          selectionModelRuns: selectionRuns
        }
      };
    });

    if (renderingData.error) {
      throw new Error(renderingData.error);
    }

    console.log('\n' + '='.repeat(80));
    console.log('TEXT RENDERING STATISTICS');
    console.log('='.repeat(80));
    console.log('Total text runs:        ', renderingData.statistics.totalRuns);
    console.log('Total characters:       ', renderingData.statistics.totalChars);
    console.log('Avg chars per run:      ', renderingData.statistics.avgCharsPerRun);
    console.log('Single-char runs:       ', renderingData.statistics.singleCharRuns);
    console.log('Multi-char runs:        ', renderingData.statistics.multiCharRuns);
    console.log('Fragmentation ratio:    ', renderingData.statistics.fragmentationRatio);
    console.log('Lines detected:         ', renderingData.statistics.linesDetected);
    console.log('Unique font scales:     ', renderingData.statistics.uniqueFontScales);
    console.log('Font scales:            ', renderingData.statistics.fontScales.join(', '));
    console.log('Selection model runs:   ', renderingData.statistics.selectionModelRuns);
    console.log('='.repeat(80));

    // Save full HTML
    const htmlFile = path.join(OUT_DIR, 'outputContainer.html');
    fs.writeFileSync(htmlFile, renderingData.fullHtml, 'utf8');
    console.log('\n[SAVED] Full HTML:', htmlFile);

    // Save text layer HTML
    const textLayerFile = path.join(OUT_DIR, 'textLayer.html');
    fs.writeFileSync(textLayerFile, renderingData.textLayerHtml, 'utf8');
    console.log('[SAVED] Text layer HTML:', textLayerFile);

    // Save run statistics as JSON
    const statsFile = path.join(OUT_DIR, 'runStats.json');
    fs.writeFileSync(statsFile, JSON.stringify(renderingData.runStats, null, 2), 'utf8');
    console.log('[SAVED] Run statistics:', statsFile);

    // Save runs grouped by line
    const lineStatsFile = path.join(OUT_DIR, 'runsByLine.json');
    fs.writeFileSync(lineStatsFile, JSON.stringify(renderingData.runsByLine, null, 2), 'utf8');
    console.log('[SAVED] Runs by line:', lineStatsFile);

    // Save summary statistics
    const summaryFile = path.join(OUT_DIR, 'summary.json');
    fs.writeFileSync(summaryFile, JSON.stringify(renderingData.statistics, null, 2), 'utf8');
    console.log('[SAVED] Summary:', summaryFile);

    // Generate a human-readable report
    const reportLines = [
      '='.repeat(80),
      'PDF TEXT RENDERING DEBUG REPORT',
      '='.repeat(80),
      '',
      `PDF File: ${PDF_PATH}`,
      `Generated: ${new Date().toISOString()}`,
      '',
      '--- STATISTICS ---',
      `Total text runs:         ${renderingData.statistics.totalRuns}`,
      `Total characters:        ${renderingData.statistics.totalChars}`,
      `Average chars per run:   ${renderingData.statistics.avgCharsPerRun}`,
      `Single-character runs:   ${renderingData.statistics.singleCharRuns}`,
      `Multi-character runs:    ${renderingData.statistics.multiCharRuns}`,
      `Fragmentation ratio:     ${renderingData.statistics.fragmentationRatio}`,
      `Lines detected:          ${renderingData.statistics.linesDetected}`,
      `Unique font scales:      ${renderingData.statistics.uniqueFontScales}`,
      `Font scales:             ${renderingData.statistics.fontScales.join(', ')}`,
      '',
      '--- INTERPRETATION ---'
    ];

    // Add interpretation
    const fragRatio = parseFloat(renderingData.statistics.fragmentationRatio);
    if (fragRatio > 50) {
      reportLines.push('⚠️  HIGH FRAGMENTATION: More than 50% of runs contain single characters.');
      reportLines.push('    This suggests text merging is not working effectively.');
      reportLines.push('    Expected: Most runs should contain multiple characters (words).');
    } else if (fragRatio > 20) {
      reportLines.push('⚠️  MODERATE FRAGMENTATION: 20-50% of runs contain single characters.');
      reportLines.push('    Some text merging is happening, but could be improved.');
    } else {
      reportLines.push('✅ LOW FRAGMENTATION: Less than 20% of runs contain single characters.');
      reportLines.push('   Text merging appears to be working well.');
    }

    reportLines.push('');
    reportLines.push('--- SAMPLE RUNS (First 10) ---');
    renderingData.runStats.slice(0, 10).forEach(run => {
      reportLines.push(`Run ${run.index}: "${run.text}" (${run.text.length} chars, scale=${run.scale}, pos=${run.posX},${run.posY})`);
    });

    reportLines.push('');
    reportLines.push('='.repeat(80));
    reportLines.push('Files saved to: ' + OUT_DIR);
    reportLines.push('='.repeat(80));

    const reportFile = path.join(OUT_DIR, 'REPORT.txt');
    fs.writeFileSync(reportFile, reportLines.join('\n'), 'utf8');
    console.log('[SAVED] Report:', reportFile);

    // Take a screenshot
    console.log('\n[STEP 5] Taking screenshot...');
    const screenshotFile = path.join(OUT_DIR, 'screenshot.png');
    await page.screenshot({ path: screenshotFile, fullPage: false });
    console.log('[SAVED] Screenshot:', screenshotFile);

    console.log('\n' + '='.repeat(80));
    console.log('✅ DEBUG COMPLETE');
    console.log('='.repeat(80));
    console.log('Output directory:', OUT_DIR);
    console.log('='.repeat(80));

  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('\n' + '='.repeat(80));
  console.error('❌ DEBUG FAILED');
  console.error('='.repeat(80));
  console.error(err && err.stack ? err.stack : err);
  console.error('='.repeat(80));
  process.exit(1);
});
