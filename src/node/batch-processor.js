const { DiagnosticEngine } = require('./diagnostic-engine');
const { FixEngine } = require('./fix-engine');
const { VisualCompareEngine } = require('./visual-compare');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');

/**
 * Worker Pool for parallel processing
 */
class WorkerPool {
  constructor(size) {
    this.size = size;
    this.queue = [];
    this.active = 0;
    this.results = [];
    this.errors = [];
  }

  enqueue(task) {
    this.queue.push(task);
  }

  async drain(progressCallback) {
    const total = this.queue.length;
    let completed = 0;

    return new Promise((resolve) => {
      const processNext = async () => {
        if (this.queue.length === 0 && this.active === 0) {
          resolve({
            results: this.results,
            errors: this.errors,
            total,
            completed
          });
          return;
        }

        while (this.active < this.size && this.queue.length > 0) {
          const task = this.queue.shift();
          this.active++;

          task()
            .then((result) => {
              this.results.push(result);
              completed++;

              if (progressCallback) {
                progressCallback({
                  completed,
                  total,
                  percentage: (completed / total) * 100,
                  active: this.active,
                  queued: this.queue.length
                });
              }
            })
            .catch((err) => {
              this.errors.push({
                error: err.message,
                stack: err.stack
              });
              completed++;
            })
            .finally(() => {
              this.active--;
              processNext();
            });
        }
      };

      processNext();
    });
  }

  getResults() {
    return this.results;
  }

  getErrors() {
    return this.errors;
  }
}

/**
 * Batch Processor
 * Processes multiple PDFs in parallel with diagnostic and fix capabilities
 */
class BatchProcessor {
  constructor(config = {}) {
    this.workerCount = config.workers || os.cpus().length;
    this.config = config;
    this.diagnosticEngine = new DiagnosticEngine(config.diagnostic || {});
    this.visualCompare = new VisualCompareEngine(config.visualCompare || {});
    this.fixEngine = new FixEngine(config.fixEngine || {});
  }

  /**
   * Process multiple PDFs with optional references
   * @param {Array<object>} jobs - Array of {pdf, reference?, pages?}
   * @param {object} options - {autoFix, validateFix, outputDir, progressCallback}
   * @returns {Promise<object>} Batch results
   */
  async processBatch(jobs, options = {}) {
    const {
      autoFix = true,
      validateFix = true,
      outputDir = './debug-output',
      progressCallback = null
    } = options;

    // Ensure output directory exists
    await fs.mkdir(outputDir, { recursive: true });

    const pool = new WorkerPool(this.workerCount);

    for (const job of jobs) {
      const task = async () => {
        return await this.processJob(job, { autoFix, validateFix, outputDir });
      };
      pool.enqueue(task);
    }

    const poolResult = await pool.drain(progressCallback);

    return {
      jobs: poolResult.results,
      errors: poolResult.errors,
      summary: this._summarizeBatch(poolResult.results),
      completed: poolResult.completed,
      total: poolResult.total
    };
  }

  /**
   * Process a single job (PDF + optional reference)
   * @param {object} job - {pdf, reference?, pages?}
   * @param {object} options - {autoFix, validateFix, outputDir}
   * @returns {Promise<object>} Job result
   */
  async processJob(job, options) {
    const { pdf, reference, pages } = job;
    const { autoFix, validateFix, outputDir } = options;

    const results = [];
    const basename = path.basename(pdf, '.pdf');

    try {
      // Determine pages to process
      const pagesToProcess = pages || await this._getAllPages(pdf);

      for (const pageNum of pagesToProcess) {
        try {
          // 1. Diagnose
          const diagnostic = await this.diagnosticEngine.diagnosePage(
            pdf,
            pageNum,
            reference
          );

          let fixedPdf = null;
          let validationResult = null;

          // 2. Auto-fix if enabled and issues found
          if (autoFix && diagnostic.issues.length > 0) {
            const fixableFixes = diagnostic.issues
              .filter(i => i.fix && i.fix.automated)
              .map(i => i.fix);

            if (fixableFixes.length > 0) {
              const pdfBuffer = await fs.readFile(pdf);
              const fixResult = await this.fixEngine.applyFixes(pdfBuffer, fixableFixes);
              fixedPdf = fixResult.pdfData;

              // 3. Validate fix if enabled
              if (validateFix) {
                validationResult = await this.diagnosticEngine.diagnosePage(
                  fixedPdf,
                  pageNum,
                  reference
                );
              }
            }
          }

          // 4. Save outputs
          await this._saveOutputs(
            pdf,
            fixedPdf,
            diagnostic,
            validationResult,
            pageNum,
            outputDir,
            basename
          );

          results.push({
            pageNum,
            diagnostic,
            validation: validationResult,
            fixApplied: fixedPdf !== null,
            fixSuccess: validationResult
              ? validationResult.issues.length < diagnostic.issues.length
              : null
          });
        } catch (pageErr) {
          results.push({
            pageNum,
            error: pageErr.message,
            stack: pageErr.stack
          });
        }
      }

      return {
        pdf: basename,
        pages: results,
        summary: this._summarizeJob(results)
      };
    } catch (err) {
      return {
        pdf: basename,
        error: err.message,
        stack: err.stack
      };
    }
  }

  /**
   * Sanitize object for JSON serialization (remove circular refs and Buffers)
   */
  _sanitizeForJSON(obj, seen = new WeakSet()) {
    if (obj === null || typeof obj !== 'object') {
      return obj;
    }

    // Handle Buffers - convert to length info
    if (Buffer.isBuffer(obj)) {
      return `<Buffer ${obj.length} bytes>`;
    }

    // Handle circular references
    if (seen.has(obj)) {
      return '<Circular>';
    }
    seen.add(obj);

    // Handle arrays
    if (Array.isArray(obj)) {
      return obj.map(item => this._sanitizeForJSON(item, seen));
    }

    // Handle Canvas and other special objects
    if (obj.constructor && obj.constructor.name === 'Canvas') {
      return {
        __type: 'Canvas',
        width: obj.width,
        height: obj.height
      };
    }

    if (obj.constructor && obj.constructor.name === 'CanvasRenderingContext2D') {
      return '<CanvasRenderingContext2D>';
    }

    // Handle plain objects
    const sanitized = {};
    for (const [key, value] of Object.entries(obj)) {
      // Skip internal properties and functions
      if (key.startsWith('_') || typeof value === 'function') {
        continue;
      }
      sanitized[key] = this._sanitizeForJSON(value, seen);
    }

    return sanitized;
  }

  /**
   * Save diagnostic and fix outputs
   */
  async _saveOutputs(originalPdf, fixedPdf, diagnostic, validation, pageNum, outputDir, basename) {
    // Create output directory if it doesn't exist
    await fs.mkdir(outputDir, { recursive: true });

    // Sanitize diagnostic for JSON
    const sanitizedDiagnostic = this._sanitizeForJSON(diagnostic);

    // Save diagnostic JSON
    await fs.writeFile(
      path.join(outputDir, `${basename}-p${pageNum}-diagnostic.json`),
      JSON.stringify(sanitizedDiagnostic, null, 2)
    );

    // Save validation JSON if available
    if (validation) {
      const sanitizedValidation = this._sanitizeForJSON(validation);
      await fs.writeFile(
        path.join(outputDir, `${basename}-p${pageNum}-validation.json`),
        JSON.stringify(sanitizedValidation, null, 2)
      );
    }

    // Save diff image if available
    if (diagnostic.visualComparison?.diffImage) {
      await fs.writeFile(
        path.join(outputDir, `${basename}-p${pageNum}-diff.png`),
        diagnostic.visualComparison.diffImage
      );
    }

    // Save heatmap if available
    if (diagnostic.visualComparison?.heatmap) {
      await fs.writeFile(
        path.join(outputDir, `${basename}-p${pageNum}-heatmap.png`),
        diagnostic.visualComparison.heatmap
      );
    }

    // Save validation diff and heatmap
    if (validation?.visualComparison?.diffImage) {
      await fs.writeFile(
        path.join(outputDir, `${basename}-p${pageNum}-validation-diff.png`),
        validation.visualComparison.diffImage
      );
    }

    if (validation?.visualComparison?.heatmap) {
      await fs.writeFile(
        path.join(outputDir, `${basename}-p${pageNum}-validation-heatmap.png`),
        validation.visualComparison.heatmap
      );
    }

    // Save fixed PDF if available
    if (fixedPdf) {
      await fs.writeFile(
        path.join(outputDir, `${basename}-p${pageNum}-fixed.pdf`),
        fixedPdf
      );
    }

    // Generate validation report comparing before/after
    if (validation && diagnostic) {
      const validationReport = {
        before: {
          issues: diagnostic.issues.length,
          pixelDiff: diagnostic.visualComparison?.metrics.pixelDiffCount || 0,
          diffPercentage: diagnostic.visualComparison?.metrics.diffPercentage || 0
        },
        after: {
          issues: validation.issues.length,
          pixelDiff: validation.visualComparison?.metrics.pixelDiffCount || 0,
          diffPercentage: validation.visualComparison?.metrics.diffPercentage || 0
        },
        improvement: {
          issuesReduced: diagnostic.issues.length - validation.issues.length,
          pixelDiffReduced: (diagnostic.visualComparison?.metrics.pixelDiffCount || 0) -
                           (validation.visualComparison?.metrics.pixelDiffCount || 0),
          percentageReduced: (diagnostic.visualComparison?.metrics.diffPercentage || 0) -
                            (validation.visualComparison?.metrics.diffPercentage || 0),
          fixSuccessful: validation.issues.length < diagnostic.issues.length
        }
      };

      await fs.writeFile(
        path.join(outputDir, `${basename}-p${pageNum}-validation-report.json`),
        JSON.stringify(validationReport, null, 2)
      );
    }
  }

  /**
   * Get all page numbers from PDF
   */
  async _getAllPages(pdfPath) {
    // For now, just return page 1
    // In full implementation, would parse PDF to get page count
    return [1];
  }

  /**
   * Summarize job results
   */
  _summarizeJob(results) {
    const successful = results.filter(r => !r.error);
    const withIssues = successful.filter(r => r.diagnostic && r.diagnostic.issues.length > 0);
    const fixed = successful.filter(r => r.fixApplied && r.fixSuccess);

    return {
      totalPages: results.length,
      successfulPages: successful.length,
      pagesWithIssues: withIssues.length,
      pagesFixed: fixed.length,
      errors: results.filter(r => r.error).length
    };
  }

  /**
   * Summarize batch results
   */
  _summarizeBatch(jobs) {
    const totalJobs = jobs.length;
    const successfulJobs = jobs.filter(j => !j.error).length;
    const totalPages = jobs.reduce((sum, j) => sum + (j.pages?.length || 0), 0);
    const totalIssues = jobs.reduce((sum, j) => {
      if (!j.pages) return sum;
      return sum + j.pages.reduce((s, p) => s + (p.diagnostic?.issues.length || 0), 0);
    }, 0);
    const totalFixed = jobs.reduce((sum, j) => {
      if (!j.pages) return sum;
      return sum + j.pages.filter(p => p.fixApplied && p.fixSuccess).length;
    }, 0);

    return {
      totalJobs,
      successfulJobs,
      failedJobs: totalJobs - successfulJobs,
      totalPages,
      totalIssues,
      totalFixed,
      successRate: totalJobs > 0 ? (successfulJobs / totalJobs) * 100 : 0,
      fixRate: totalIssues > 0 ? (totalFixed / totalIssues) * 100 : 0
    };
  }
}

module.exports = { BatchProcessor, WorkerPool };
