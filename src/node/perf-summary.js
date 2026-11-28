#!/usr/bin/env node

/**
 * Run performance tests multiple times and summarize results
 */

const { spawn } = require('child_process');
const path = require('path');

function extractTiming(output) {
  const match = output.match(/\[Perf\] Render page took ([\d.]+)ms/);
  if (match) {
    return parseFloat(match[1]);
  }
  return null;
}

function extractFontConversions(output) {
  const matches = output.match(/\[FontCache\]\[KeyFont\] conversion complete: .* \((\d+) bytes\)/g);
  if (!matches) return [];

  return matches.map(m => {
    const sizeMatch = m.match(/\((\d+) bytes\)/);
    return sizeMatch ? parseInt(sizeMatch[1]) : 0;
  });
}

function extractDecodeFilters(output) {
  const matches = output.match(/\[Perf\] DecodeFilters .* took ([\d.]+)ms/g) || [];
  return matches.map(m => {
    const timeMatch = m.match(/([\d.]+)ms/);
    return timeMatch ? parseFloat(timeMatch[1]) : 0;
  });
}

async function runTest(pdfPath, pageNum) {
  return new Promise((resolve, reject) => {
    const args = [
      path.join(__dirname, 'chromium-pdf-to-image.js'),
      pdfPath,
      String(pageNum),
      '--out-dir', '/tmp/perf-test',
      '--dpr', '2'
    ];

    const proc = spawn('node', args, {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', data => { stdout += data.toString(); });
    proc.stderr.on('data', data => { stderr += data.toString(); });

    proc.on('close', code => {
      if (code !== 0) {
        reject(new Error(`Process exited with code ${code}`));
      } else {
        resolve({ stdout, stderr });
      }
    });

    proc.on('error', reject);
  });
}

async function main() {
  const pdfPath = process.argv[2] || '/home/tim/Documents/bugs on pdf js/layout/tracemonkey_freetext-dec.pdf';
  const pageNum = parseInt(process.argv[3]) || 1;
  const runs = parseInt(process.argv[4]) || 5;

  console.log(`\n=== Performance Summary ===`);
  console.log(`PDF: ${path.basename(pdfPath)}`);
  console.log(`Page: ${pageNum}`);
  console.log(`Runs: ${runs}\n`);

  const renderTimes = [];
  let fontBytes = 0;
  let numFonts = 0;
  let decodeFilterTimes = [];

  for (let i = 0; i < runs; i++) {
    process.stdout.write(`Run ${i + 1}/${runs}... `);
    try {
      const { stdout } = await runTest(pdfPath, pageNum);

      const renderTime = extractTiming(stdout);
      if (renderTime !== null) {
        renderTimes.push(renderTime);
        process.stdout.write(`${renderTime.toFixed(2)}ms\n`);
      } else {
        process.stdout.write('(timing not found)\n');
      }

      // Extract font info from first run only
      if (i === 0) {
        const fontSizes = extractFontConversions(stdout);
        numFonts = fontSizes.length;
        fontBytes = fontSizes.reduce((a, b) => a + b, 0);

        decodeFilterTimes = extractDecodeFilters(stdout);
      }
    } catch (err) {
      console.error(`Failed: ${err.message}`);
    }
  }

  if (renderTimes.length === 0) {
    console.error('\nNo valid timing data collected');
    return;
  }

  console.log(`\n--- Render Time Statistics ---`);
  const min = Math.min(...renderTimes);
  const max = Math.max(...renderTimes);
  const avg = renderTimes.reduce((a, b) => a + b, 0) / renderTimes.length;
  const sorted = [...renderTimes].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];

  console.log(`Min:    ${min.toFixed(2)}ms`);
  console.log(`Max:    ${max.toFixed(2)}ms`);
  console.log(`Avg:    ${avg.toFixed(2)}ms`);
  console.log(`Median: ${median.toFixed(2)}ms`);
  console.log(`Range:  ${(max - min).toFixed(2)}ms`);

  if (numFonts > 0) {
    console.log(`\n--- Font Processing ---`);
    console.log(`Fonts converted: ${numFonts}`);
    console.log(`Total font bytes: ${fontBytes.toLocaleString()} (${(fontBytes/1024).toFixed(1)} KB)`);
    console.log(`Avg per font: ${(fontBytes/numFonts).toFixed(0)} bytes`);
  }

  if (decodeFilterTimes.length > 0) {
    console.log(`\n--- Decode Operations ---`);
    const totalDecode = decodeFilterTimes.reduce((a, b) => a + b, 0);
    console.log(`DecodeFilters calls: ${decodeFilterTimes.length}`);
    console.log(`Total decode time: ${totalDecode.toFixed(2)}ms`);
    console.log(`Avg per decode: ${(totalDecode/decodeFilterTimes.length).toFixed(2)}ms`);
  }

  console.log('');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
