#!/usr/bin/env node

const { program } = require('commander');
const { BatchProcessor } = require('./batch-processor');
const { DiagnosticEngine } = require('./diagnostic-engine');
const { VisualCompareEngine } = require('./visual-compare');
const { convertPdfToImagesChromium } = require('./chromium-pdf-to-image');
const fs = require('fs').promises;
const path = require('path');

/**
 * PDF Debug Toolkit CLI
 * Command-line interface for autonomous PDF issue detection and repair
 */

program
  .name('pdf-debug-toolkit')
  .description('Autonomous PDF issue detection and repair toolkit for AI agents')
  .version('1.0.0');

/**
 * Diagnose Command
 * Analyze PDF for rendering issues
 */
program
  .command('diagnose')
  .description('Diagnose PDF rendering issues')
  .argument('<pdf>', 'PDF file to diagnose')
  .option('-r, --reference <image>', 'Reference image for comparison')
  .option('-p, --pages <pages...>', 'Specific pages to check (default: all)', [1])
  .option('-o, --output <dir>', 'Output directory', './debug-output')
  .option('--chrome <path>', 'Chromium executable path (for puppeteer-core)')
  .option('--json-only', 'Output JSON only (no visual artifacts)')
  .action(async (pdf, options) => {
    try {
      if (!options.reference) {
        throw new Error('Reference image is required. Generate it with chromium and pass --reference.');
      }
      const outputDir = path.resolve(options.output);
      const referencePath = path.resolve(options.reference);
      if (!outputDir.startsWith(path.resolve('/tmp/debug-'))) {
        throw new Error('Output directory must be under /tmp/debug-<name>.');
      }
      if (!referencePath.startsWith(outputDir + path.sep)) {
        throw new Error('Reference image must be inside the output directory.');
      }
      await fs.access(referencePath);
      console.log(`Diagnosing: ${pdf}`);

      const processor = new BatchProcessor({
        diagnostic: {
          renderer: 'chromium',
          chromium: { executablePath: options.chrome || undefined }
        }
      });
      const result = await processor.processJob(
        {
          pdf,
          reference: options.reference,
          pages: options.pages.map(Number)
        },
        {
          autoFix: false,
          validateFix: false,
          outputDir: options.output
        }
      );

      if (options.jsonOnly) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        // Show console logs from browser
        if (result.pages && result.pages.length > 0) {
          for (const page of result.pages) {
            if (page.diagnostic && page.diagnostic.consoleLogs && page.diagnostic.consoleLogs.length > 0) {
              console.log(`\n=== Console Logs (Page ${page.pageNum}) ===`);
              for (const log of page.diagnostic.consoleLogs) {
                console.log(`[${log.type}] ${log.text}`);
              }
            }
          }
        }

        console.log('\n=== Diagnostic Summary ===');
        console.log(`PDF: ${result.pdf}`);
        console.log(`Pages analyzed: ${result.summary.totalPages}`);
        console.log(`Pages with issues: ${result.summary.pagesWithIssues}`);
        console.log(`\nOutputs saved to: ${options.output}`);
      }
    } catch (err) {
      console.error('Error:', err.message);
      process.exit(1);
    }
  });

/**
 * Fix Command
 * Diagnose and automatically fix PDF issues
 */
program
  .command('fix')
  .description('Diagnose and automatically fix PDF issues')
  .argument('<pdf>', 'PDF file to fix')
  .option('-r, --reference <image>', 'Reference image for validation')
  .option('-p, --pages <pages...>', 'Specific pages to fix', [1])
  .option('-o, --output <dir>', 'Output directory', './debug-output')
  .option('--chrome <path>', 'Chromium executable path (for puppeteer-core)')
  .option('--no-validate', 'Skip fix validation')
  .action(async (pdf, options) => {
    try {
      console.log(`Fixing: ${pdf}`);

      const processor = new BatchProcessor({
        diagnostic: {
          renderer: 'chromium',
          chromium: { executablePath: options.chrome || undefined }
        }
      });
      const result = await processor.processJob(
        {
          pdf,
          reference: options.reference,
          pages: options.pages.map(Number)
        },
        {
          autoFix: true,
          validateFix: options.validate,
          outputDir: options.output
        }
      );

      console.log('\n=== Fix Summary ===');
      console.log(`PDF: ${result.pdf}`);
      console.log(`Pages processed: ${result.summary.totalPages}`);
      console.log(`Pages with issues: ${result.summary.pagesWithIssues}`);
      console.log(`Pages fixed: ${result.summary.pagesFixed}`);

      if (result.summary.pagesFixed > 0) {
        console.log(`\nFixed PDFs saved to: ${options.output}`);
      }

      if (result.summary.errors > 0) {
        console.warn(`\nWarning: ${result.summary.errors} page(s) had errors`);
      }
    } catch (err) {
      console.error('Error:', err.message);
      process.exit(1);
    }
  });

/**
 * Batch Command
 * Process multiple PDFs in parallel
 */
program
  .command('batch')
  .description('Process multiple PDFs in parallel')
  .argument('<config>', 'JSON config file with batch jobs')
  .option('-w, --workers <n>', 'Number of parallel workers', String(require('os').cpus().length))
  .option('-o, --output <dir>', 'Output directory', './debug-output')
  .option('--chrome <path>', 'Chromium executable path (for puppeteer-core)')
  .action(async (configPath, options) => {
    try {
      console.log(`Loading batch config: ${configPath}`);

      const configData = await fs.readFile(configPath, 'utf8');
      const config = JSON.parse(configData);

      const processor = new BatchProcessor({
        workers: parseInt(options.workers),
        diagnostic: {
          renderer: 'chromium',
          chromium: { executablePath: options.chrome || undefined }
        }
      });

      console.log(`Processing ${config.jobs.length} PDFs with ${options.workers} workers...\n`);

      const results = await processor.processBatch(config.jobs, {
        autoFix: config.autoFix !== false,
        validateFix: config.validateFix !== false,
        outputDir: options.output,
        progressCallback: (progress) => {
          const pct = progress.percentage.toFixed(1);
          process.stdout.write(`\rProgress: ${progress.completed}/${progress.total} (${pct}%) `);
        }
      });

      console.log('\n\n=== Batch Processing Complete ===');
      console.log(`Total jobs: ${results.summary.totalJobs}`);
      console.log(`Successful: ${results.summary.successfulJobs}`);
      console.log(`Failed: ${results.summary.failedJobs}`);
      console.log(`Total pages: ${results.summary.totalPages}`);
      console.log(`Total issues found: ${results.summary.totalIssues}`);
      console.log(`Total issues fixed: ${results.summary.totalFixed}`);
      console.log(`Success rate: ${results.summary.successRate.toFixed(1)}%`);
      console.log(`Fix rate: ${results.summary.fixRate.toFixed(1)}%`);

      if (results.errors.length > 0) {
        console.warn(`\nErrors encountered: ${results.errors.length}`);
        results.errors.forEach((err, idx) => {
          console.warn(`  ${idx + 1}. ${err.error}`);
        });
      }

      console.log(`\nOutputs saved to: ${options.output}`);
    } catch (err) {
      console.error('Error:', err.message);
      process.exit(1);
    }
  });

/**
 * Compare Command
 * Compare two PDFs or PDF vs image
 */
program
  .command('compare')
  .description('Compare two PDFs or PDF vs image')
  .argument('<actual>', 'Actual PDF/image')
  .argument('<reference>', 'Reference PDF/image')
  .option('-p, --page <n>', 'Page number (for PDFs)', '1')
  .option('-o, --output <file>', 'Output diff image path')
  .option('--chrome <path>', 'Chromium executable path (for puppeteer-core)')
  .action(async (actual, reference, options) => {
    try {
      console.log(`Comparing: ${actual} vs ${reference}`);

      const pageNum = parseInt(options.page);

      // Render both to images if PDFs
      const actualImg = await renderToImage(actual, pageNum, {
        executablePath: options.chrome || undefined
      });
      const refImg = await renderToImage(reference, pageNum, {
        executablePath: options.chrome || undefined
      });

      // Compare
      const compareEngine = new VisualCompareEngine();
      const result = await compareEngine.compareImages(actualImg, refImg);

      console.log('\n=== Comparison Results ===');
      console.log(`Match: ${result.match ? 'YES' : 'NO'}`);
      console.log(`Pixel difference: ${result.metrics.diffPercentage.toFixed(2)}%`);
      console.log(`SSIM score: ${result.metrics.ssimScore.toFixed(4)}`);
      console.log(`Classification: ${result.classification.primaryType}`);
      console.log(`Confidence: ${result.classification.confidence.toFixed(2)}`);
      console.log(`Diff regions: ${result.regions.length}`);

      if (options.output) {
        await fs.writeFile(options.output, result.diffImage);
        console.log(`\nDiff image saved to: ${options.output}`);
      }
    } catch (err) {
      console.error('Error:', err.message);
      process.exit(1);
    }
  });

/**
 * Info Command
 * Display toolkit information
 */
program
  .command('info')
  .description('Display toolkit information and available fix strategies')
  .action(() => {
    console.log('\n=== PDF Debug Toolkit ===');
    console.log('Version: 1.0.0');
    console.log('\nAvailable Fix Strategies:');
    console.log('  - adjust_spacing: Fix zero-width character spacing issues');
    console.log('  - substitute_font: Embed fallback fonts for missing glyphs');
    console.log('  - fix_colorspace: Convert color spaces (CMYK→RGB)');
    console.log('  - reencode_image: Replace failed compression with FlateDecode');
    console.log('  - simplify_path: Simplify complex vector paths');
    console.log('  - rebuild_xref: Rebuild cross-reference table');
    console.log('\nIssue Detection Patterns:');
    console.log('  - SPACING_ZERO_WIDTH: Zero-width characters causing overlap');
    console.log('  - MISSING_GLYPH: Glyphs not found in embedded fonts');
    console.log('  - COLORSPACE_DECODE_FAIL: Color space conversion errors');
    console.log('  - IMAGE_DECODE_FAIL: Image decoding failures');
    console.log('  - VECTOR_PATH_ERROR: Vector path drawing errors');
    console.log('  - XREF_PARSE_ERROR: Cross-reference table corruption');
    console.log('\nFor help: pdf-debug-toolkit --help');
    console.log('For command help: pdf-debug-toolkit <command> --help\n');
  });

/**
 * Helper: Render file to image
 */
async function renderToImage(filePath, pageNum, chromiumOptions = {}) {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.pdf') {
    const results = await convertPdfToImagesChromium(filePath, {
      pages: [pageNum],
      ...chromiumOptions
    });
    if (!results || results.length === 0) {
      throw new Error(`Failed to render PDF: ${filePath}`);
    }
    return results[0].buffer;
  } else {
    // Assume it's already an image
    return await fs.readFile(filePath);
  }
}

// Parse command line
program.parse();
