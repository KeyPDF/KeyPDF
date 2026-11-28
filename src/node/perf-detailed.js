#!/usr/bin/env node

/**
 * Detailed performance profiler - shows timeline of operations
 */

const { spawn } = require('child_process');
const path = require('path');

function parseDetailedLogs(output) {
  const lines = output.split('\n');
  const perfEvents = [];
  const fontConversions = [];
  let renderTime = null;

  for (const line of lines) {
    // Extract performance events
    if (line.includes('[Perf]')) {
      const match = line.match(/\[Perf\] (.+) took ([\d.]+)ms/);
      if (match) {
        perfEvents.push({
          operation: match[1],
          time: parseFloat(match[2])
        });

        if (match[1].includes('Render page')) {
          renderTime = parseFloat(match[2]);
        }
      }
    }

    // Extract font conversions
    if (line.includes('[FontCache][KeyFont] converting')) {
      const match = line.match(/converting (\w+) -> (\w+): (.+)/);
      if (match) {
        fontConversions.push({
          from: match[1],
          to: match[2],
          name: match[3]
        });
      }
    }

    if (line.includes('[FontCache][KeyFont] conversion complete')) {
      const match = line.match(/conversion complete: (.+) -> (\w+) \((\d+) bytes\)/);
      if (match && fontConversions.length > 0) {
        const last = fontConversions[fontConversions.length - 1];
        last.bytes = parseInt(match[3]);
      }
    }
  }

  return { perfEvents, fontConversions, renderTime };
}

async function runDetailedTest(pdfPath, pageNum) {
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
    proc.stdout.on('data', data => { stdout += data.toString(); });
    proc.on('close', code => {
      if (code !== 0) {
        reject(new Error(`Process exited with code ${code}`));
      } else {
        resolve(stdout);
      }
    });
    proc.on('error', reject);
  });
}

async function main() {
  const pdfPath = process.argv[2] || '/home/tim/Documents/bugs on pdf js/layout/tracemonkey_freetext-dec.pdf';
  const pageNum = parseInt(process.argv[3]) || 1;

  console.log(`\n=== Detailed Performance Analysis ===`);
  console.log(`PDF: ${path.basename(pdfPath)}`);
  console.log(`Page: ${pageNum}\n`);

  const output = await runDetailedTest(pdfPath, pageNum);
  const { perfEvents, fontConversions, renderTime } = parseDetailedLogs(output);

  // Group performance events by category
  const categories = {};
  for (const event of perfEvents) {
    const category = event.operation.split(' ')[0];
    if (!categories[category]) {
      categories[category] = { count: 0, totalTime: 0, operations: [] };
    }
    categories[category].count++;
    categories[category].totalTime += event.time;
    categories[category].operations.push(event);
  }

  console.log('--- Performance Events by Category ---');
  const sortedCategories = Object.entries(categories)
    .sort((a, b) => b[1].totalTime - a[1].totalTime);

  for (const [category, data] of sortedCategories) {
    console.log(`\n${category}:`);
    console.log(`  Count: ${data.count}`);
    console.log(`  Total: ${data.totalTime.toFixed(2)}ms`);
    console.log(`  Avg:   ${(data.totalTime / data.count).toFixed(2)}ms`);

    if (data.count <= 5) {
      // Show individual operations if there aren't many
      for (const op of data.operations) {
        console.log(`    - ${op.operation}: ${op.time.toFixed(2)}ms`);
      }
    } else {
      // Show min/max for categories with many operations
      const times = data.operations.map(op => op.time);
      console.log(`  Min:   ${Math.min(...times).toFixed(2)}ms`);
      console.log(`  Max:   ${Math.max(...times).toFixed(2)}ms`);
    }
  }

  if (fontConversions.length > 0) {
    console.log(`\n--- Font Conversions (${fontConversions.length}) ---`);

    const totalBytes = fontConversions.reduce((sum, f) => sum + (f.bytes || 0), 0);
    console.log(`Total: ${totalBytes.toLocaleString()} bytes (${(totalBytes/1024).toFixed(1)} KB)`);

    // Show largest fonts
    const sorted = fontConversions
      .filter(f => f.bytes)
      .sort((a, b) => b.bytes - a.bytes);

    console.log(`\nTop 5 largest fonts:`);
    for (let i = 0; i < Math.min(5, sorted.length); i++) {
      const f = sorted[i];
      console.log(`  ${i + 1}. ${f.name}: ${f.bytes.toLocaleString()} bytes (${(f.bytes/1024).toFixed(1)} KB)`);
    }
  }

  if (renderTime !== null) {
    console.log(`\n--- Overall Render Time ---`);
    console.log(`Total: ${renderTime.toFixed(2)}ms`);

    const accountedTime = Object.values(categories).reduce((sum, cat) => sum + cat.totalTime, 0);
    console.log(`Logged operations: ${accountedTime.toFixed(2)}ms (${((accountedTime/renderTime)*100).toFixed(1)}%)`);
    console.log(`Unaccounted time: ${(renderTime - accountedTime).toFixed(2)}ms (${(((renderTime - accountedTime)/renderTime)*100).toFixed(1)}%)`);
  }

  console.log('');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
