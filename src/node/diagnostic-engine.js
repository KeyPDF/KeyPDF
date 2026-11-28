const { convertPdfToImages, getTraceData } = require('./pdf-to-image');
const { convertPdfToImagesChromium } = require('./chromium-pdf-to-image');
const { VisualCompareEngine } = require('./visual-compare');
const { ReferenceRenderer } = require('./reference-renderer');
const fs = require('fs').promises;
const { PNG } = require('pngjs');

/**
 * Issue detection patterns
 * Maps trace anomalies to known issue types
 */
const ISSUE_PATTERNS = {
  SPACING_ZERO_WIDTH: {
    name: 'SPACING_ZERO_WIDTH',
    detect: (trace) => trace.subsystem === 'text' && trace.data?.width === 0,
    classify: 'spacing',
    severity: 'high',
    fix: 'adjust_spacing',
    description: 'Character has zero width, causing text overlap',
    codeReference: { file: 'dist/editor/text/text.js', line: 2459, function: 'parseCFFCharString' }
  },

  MISSING_GLYPH: {
    name: 'MISSING_GLYPH',
    detect: (trace) => trace.subsystem === 'text' && trace.stage === 'glyph-lookup' && !trace.ok,
    classify: 'glyph',
    severity: 'critical',
    fix: 'substitute_font',
    description: 'Glyph not found in font, needs fallback',
    codeReference: { file: 'dist/editor/text/text.js', line: 1247, function: 'drawCFFText' }
  },

  COLORSPACE_DECODE_FAIL: {
    name: 'COLORSPACE_DECODE_FAIL',
    detect: (trace) => trace.subsystem === 'image' && trace.stage === 'colorspace' && !trace.ok,
    classify: 'color',
    severity: 'high',
    fix: 'fix_colorspace',
    description: 'Color space conversion failed',
    codeReference: { file: 'dist/editor/images/images.js', line: 137, function: 'formatColorSpaceDetails' }
  },

  IMAGE_DECODE_FAIL: {
    name: 'IMAGE_DECODE_FAIL',
    detect: (trace) => trace.subsystem === 'image' && trace.stage === 'decode' && !trace.ok,
    classify: 'image',
    severity: 'critical',
    fix: 'reencode_image',
    description: 'Image decoder failed, possibly corrupt data',
    codeReference: { file: 'dist/editor/images/images.js', line: 27, function: 'decodeCcitt' }
  },

  VECTOR_PATH_ERROR: {
    name: 'VECTOR_PATH_ERROR',
    detect: (trace) => trace.subsystem === 'vector' && trace.stage === 'path' && !trace.ok,
    classify: 'vector',
    severity: 'medium',
    fix: 'simplify_path',
    description: 'Vector path drawing failed',
    codeReference: { file: 'dist/editor/graphics/vector.js', line: 291, function: 'pushVectorResult' }
  },

  XREF_PARSE_ERROR: {
    name: 'XREF_PARSE_ERROR',
    detect: (trace) => trace.subsystem === 'xref' && !trace.ok,
    classify: 'structure',
    severity: 'critical',
    fix: 'rebuild_xref',
    description: 'XRef table parsing failed',
    codeReference: { file: 'dist/editor/core/pdfanalyzer.js', line: 0, function: 'AdvancedPDFAnalyzer' }
  }
};

/**
 * Diagnostic Engine
 * Collects trace data, analyzes anomalies, and generates structured reports
 */
class DiagnosticEngine {
  constructor(config = {}) {
    this.config = config;
    this.visualCompare = new VisualCompareEngine(config.visualCompare || {});
    this.referenceRenderer = new ReferenceRenderer();
    this.autoGenerateReference = config.autoGenerateReference !== false; // Default: true
    this.renderer = config.renderer || 'chromium';
    this.chromiumOptions = config.chromium || {};
  }

  /**
   * Diagnose a PDF page
   * @param {string|Buffer} pdfPath - Path to PDF or PDF buffer
   * @param {number} pageNumber - 1-based page number
   * @param {string|Buffer} referenceImage - Optional reference image path or buffer
   *                                        If null and autoGenerateReference=true, uses PDF.js
   * @returns {Promise<DiagnosticReport>}
   */
  async diagnosePage(pdfPath, pageNumber, referenceImage = null) {
    const startTime = Date.now();

    // Ensure we have a path string
    const pdfPathStr = typeof pdfPath === 'string' ? pdfPath : '/tmp/temp.pdf';
    if (Buffer.isBuffer(pdfPath)) {
      await fs.writeFile(pdfPathStr, pdfPath);
    }

    // Enable all debug flags
    const enableTrace = this.config.enableAllTrace !== false;

    // Render page and collect trace data
    let renderResult;
    const renderPageWithOptions = async (extraOptions = {}) => {
      const renderOptions = {
        pages: [pageNumber],
        collectTrace: enableTrace,
        ...extraOptions
      };
      if (this.renderer === 'chromium') {
        return convertPdfToImagesChromium(pdfPathStr, {
          ...renderOptions,
          ...this.chromiumOptions
        });
      }
      return convertPdfToImages(pdfPathStr, renderOptions);
    };
    try {
      renderResult = await renderPageWithOptions();
    } catch (err) {
      return this._errorReport(pdfPathStr, pageNumber, err);
    }

    if (!renderResult || renderResult.length === 0) {
      return this._errorReport(pdfPathStr, pageNumber, new Error('No render result'));
    }

    let pageResult = renderResult[0];
    const duration = Date.now() - startTime;

    // Collect trace events
    const trace = (pageResult && pageResult.trace) ||
      (getTraceData ? getTraceData() : { text: [], image: [], vector: [], xref: [] });

    // Analyze trace for anomalies
    const anomalies = this.analyzeTraceEvents(trace);

    // Visual comparison - auto-generate reference if needed
    let visualComparison = null;
    let refBuffer = null;
    let referenceSource = 'none';

    if (referenceImage) {
      // Use provided reference
      refBuffer = typeof referenceImage === 'string'
        ? await fs.readFile(referenceImage)
        : referenceImage;
      referenceSource = 'provided';
    } else if (this.autoGenerateReference) {
      // Auto-generate reference using PDF.js (trusted engine)
      try {
        console.log('[DiagnosticEngine] Generating reference using PDF.js (trusted engine)...');
        refBuffer = await this.referenceRenderer.renderPage(pdfPathStr, pageNumber, 2.0);
        referenceSource = 'pdfjs';
        console.log('[DiagnosticEngine] ✓ Reference generated successfully');
      } catch (err) {
        console.warn('[DiagnosticEngine] Failed to generate PDF.js reference:', err.message);
        console.warn('[DiagnosticEngine] Continuing with trace-only analysis...');
      }
    }

    if (refBuffer) {
      if (this.renderer === 'chromium' && pageResult?.buffer) {
        const rerendered = await this._rerenderToReferenceScale({
          pdfPath: pdfPathStr,
          pageNumber,
          referenceBuffer: refBuffer,
          currentPageResult: pageResult,
          renderPageWithOptions
        });
        if (rerendered) {
          renderResult = [rerendered];
          pageResult = rerendered;
        }
      }
      visualComparison = await this.visualCompare.compareImages(
        pageResult.buffer,
        refBuffer
      );
      visualComparison.referenceSource = referenceSource;
    }

    // Correlate visual issues with trace anomalies
    const issues = this.correlateIssues(visualComparison, anomalies);

    // Generate report
    return {
      pdfPath: pdfPathStr,
      pageNumber,
      timestamp: new Date().toISOString(),
      rendering: {
        success: pageResult.ok !== false,
        duration,
        canvas: {
          width: pageResult.width,
          height: pageResult.height,
          drawCalls: pageResult.canvas?.__drawCount || {}
        }
      },
      trace: this._groupTraceBySubsystem(trace),
      debugInfo: pageResult.debugInfo || [],
      consoleLogs: pageResult.consoleLogs || [],
      anomalies,
      visualComparison,
      issues,
      summary: this._summarizeIssues(issues)
    };
  }

  async _rerenderToReferenceScale({ pdfPath, pageNumber, referenceBuffer, currentPageResult, renderPageWithOptions }) {
    let actualPng;
    let referencePng;
    try {
      actualPng = PNG.sync.read(currentPageResult.buffer);
      referencePng = PNG.sync.read(referenceBuffer);
    } catch (_err) {
      return null;
    }

    if (!actualPng.width || !actualPng.height || !referencePng.width || !referencePng.height) {
      return null;
    }
    if (actualPng.width === referencePng.width && actualPng.height === referencePng.height) {
      return null;
    }

    const scaleX = referencePng.width / actualPng.width;
    const scaleY = referencePng.height / actualPng.height;
    const avgScale = (scaleX + scaleY) / 2;
    const ratioDelta = Math.abs(scaleX - scaleY);

    // Only rerender when the mismatch looks like a uniform DPI scaling issue.
    if (!(avgScale > 1.1 && avgScale < 4 && ratioDelta < 0.02)) {
      return null;
    }

    try {
      const rerendered = await renderPageWithOptions({ devicePixelRatio: avgScale });
      if (rerendered && rerendered[0] && rerendered[0].buffer) {
        return rerendered[0];
      }
    } catch (err) {
      console.warn(`[DiagnosticEngine] Failed to rerender page ${pageNumber} of ${pdfPath} at DPR ${avgScale.toFixed(3)}: ${err.message}`);
    }
    return null;
  }

  /**
   * Analyze trace events to find anomalies
   * @param {Array|object} traceEvents
   * @returns {Array<Anomaly>}
   */
  analyzeTraceEvents(traceEvents) {
    const anomalies = [];
    let events = [];

    // Handle both array and object with subsystem properties
    if (Array.isArray(traceEvents)) {
      events = traceEvents;
    } else if (traceEvents && typeof traceEvents === 'object') {
      events = [
        ...(traceEvents.text || []),
        ...(traceEvents.image || []),
        ...(traceEvents.vector || []),
        ...(traceEvents.xref || [])
      ];
    }

    // Check each event against known patterns
    for (const event of events) {
      for (const [patternName, pattern] of Object.entries(ISSUE_PATTERNS)) {
        if (pattern.detect(event)) {
          anomalies.push({
            id: `anomaly-${anomalies.length + 1}`,
            subsystem: event.subsystem,
            type: patternName,
            severity: pattern.severity,
            location: {
              pageIndex: event.pageIndex,
              objId: event.objId,
              coordinates: event.position || null
            },
            details: event.data || event,
            traceEvent: event,
            pattern
          });
        }
      }

      // Additional heuristic checks
      if (event.subsystem === 'text') {
        // Check for suspicious advance widths
        if (event.data?.adv && event.data.adv > event.data.unitsPerEm * 1.5) {
          anomalies.push({
            id: `anomaly-${anomalies.length + 1}`,
            subsystem: 'text',
            type: 'SUSPICIOUS_ADVANCE',
            severity: 'medium',
            location: {
              pageIndex: event.pageIndex,
              objId: event.objId
            },
            details: event.data,
            traceEvent: event,
            pattern: {
              description: 'Advance width exceeds expected bounds',
              classify: 'spacing'
            }
          });
        }
      }
    }

    return anomalies;
  }

  /**
   * Correlate visual differences with trace anomalies
   * @param {ComparisonResult} visualDiff
   * @param {Array<Anomaly>} traceAnomalies
   * @returns {Array<Issue>}
   */
  correlateIssues(visualDiff, traceAnomalies) {
    const issues = [];

    // If visual diff is within tolerance, skip creating issues
    if (visualDiff && visualDiff.match) {
      return issues;
    }

    // If no visual diff, only report trace anomalies
    if (!visualDiff) {
      return traceAnomalies.map((anomaly, idx) => ({
        id: `issue-${idx + 1}`,
        type: anomaly.pattern?.classify || 'unknown',
        severity: anomaly.severity,
        root_cause: anomaly.pattern?.description || 'Trace anomaly detected',
        location: anomaly.location,
        anomalies: [anomaly.id],
        visualEvidence: null,
        fix: this._generateFixSuggestion(anomaly)
      }));
    }

    // Correlate visual diff regions with anomalies
    for (const region of visualDiff.regions || []) {
      // Find anomalies that could explain this visual difference
      const relatedAnomalies = traceAnomalies.filter(a =>
        this._isAnomalyRelevantToRegion(a, region)
      );

      // Determine issue type from visual classification and anomalies
      let issueType = visualDiff.classification?.primaryType || 'unknown';
      let rootCause = 'Visual difference detected';
      let severity = region.severity;

      if (relatedAnomalies.length > 0) {
        const primaryAnomaly = relatedAnomalies[0];
        issueType = primaryAnomaly.pattern?.classify || issueType;
        rootCause = primaryAnomaly.pattern?.description || rootCause;
        severity = this._maxSeverity(severity, primaryAnomaly.severity);
      }

      issues.push({
        id: `issue-${issues.length + 1}`,
        type: issueType,
        severity,
        root_cause: rootCause,
        location: {
          pageIndex: 0,
          objId: null,
          bbox: { x: region.x, y: region.y, width: region.width, height: region.height }
        },
        anomalies: relatedAnomalies.map(a => a.id),
        visualEvidence: {
          diffRegion: region,
          classification: visualDiff.classification
        },
        fix: relatedAnomalies.length > 0
          ? this._generateFixSuggestion(relatedAnomalies[0])
          : this._generateFixFromVisual(visualDiff.classification)
      });
    }

    // Add anomalies that don't have visual evidence
    const unmatchedAnomalies = traceAnomalies.filter(a =>
      !issues.some(i => i.anomalies.includes(a.id))
    );

    for (const anomaly of unmatchedAnomalies) {
      issues.push({
        id: `issue-${issues.length + 1}`,
        type: anomaly.pattern?.classify || 'unknown',
        severity: anomaly.severity,
        root_cause: anomaly.pattern?.description || 'Trace anomaly without visual evidence',
        location: anomaly.location,
        anomalies: [anomaly.id],
        visualEvidence: null,
        fix: this._generateFixSuggestion(anomaly)
      });
    }

    return issues;
  }

  /**
   * Generate fix suggestion from anomaly
   */
  _generateFixSuggestion(anomaly) {
    if (!anomaly.pattern) {
      return {
        strategy: 'manual_review',
        confidence: 0.3,
        automated: false,
        parameters: {},
        description: 'Manual review required',
        expectedOutcome: 'Unknown'
      };
    }

    const pattern = anomaly.pattern;

    return {
      strategy: pattern.fix,
      confidence: 0.8,
      automated: pattern.fix !== 'manual_review',
      parameters: this._extractFixParameters(anomaly),
      codeReference: pattern.codeReference,
      description: `Apply ${pattern.fix} to fix: ${pattern.description}`,
      expectedOutcome: `Resolve ${pattern.classify} issue`
    };
  }

  /**
   * Generate fix suggestion from visual classification
   */
  _generateFixFromVisual(classification) {
    const typeMap = {
      spacing: 'adjust_spacing',
      glyph: 'substitute_font',
      color: 'fix_colorspace',
      image: 'reencode_image',
      vector: 'simplify_path'
    };

    const strategy = typeMap[classification?.primaryType] || 'manual_review';

    return {
      strategy,
      confidence: classification?.confidence || 0.5,
      automated: strategy !== 'manual_review',
      parameters: {},
      description: `Fix detected ${classification?.primaryType} issue`,
      expectedOutcome: 'Visual rendering should match reference'
    };
  }

  /**
   * Extract fix parameters from anomaly details
   */
  _extractFixParameters(anomaly) {
    const params = {};

    if (anomaly.type === 'SPACING_ZERO_WIDTH') {
      params.objId = anomaly.location.objId;
      params.fontMetrics = anomaly.details;
      params.suggestedWidth = anomaly.details?.unitsPerEm * 0.5 || 500;
    }

    if (anomaly.type === 'MISSING_GLYPH') {
      params.objId = anomaly.location.objId;
      params.missingGlyphs = [anomaly.details?.code];
      params.fallbackFont = 'Arimo-Regular';
    }

    if (anomaly.type === 'COLORSPACE_DECODE_FAIL') {
      params.objId = anomaly.location.objId;
      params.currentColorSpace = anomaly.details?.colorSpace;
      params.targetColorSpace = 'DeviceRGB';
    }

    return params;
  }

  /**
   * Check if anomaly is relevant to a visual diff region
   */
  _isAnomalyRelevantToRegion(anomaly, region) {
    // If anomaly has position, check if it's within region
    if (anomaly.location?.coordinates) {
      const { x, y } = anomaly.location.coordinates;
      return x >= region.x && x <= region.x + region.width &&
             y >= region.y && y <= region.y + region.height;
    }

    // Otherwise, consider it potentially relevant
    return true;
  }

  /**
   * Compare severities and return the maximum
   */
  _maxSeverity(s1, s2) {
    const order = { low: 1, minor: 1, medium: 2, moderate: 2, high: 3, major: 3, critical: 4 };
    return (order[s1] || 0) > (order[s2] || 0) ? s1 : s2;
  }

  /**
   * Group trace events by subsystem
   */
  _groupTraceBySubsystem(trace) {
    if (!Array.isArray(trace)) {
      return trace; // Already grouped
    }

    const grouped = { text: [], image: [], vector: [], xref: [] };
    for (const event of trace) {
      const subsystem = event.subsystem || 'other';
      if (grouped[subsystem]) {
        grouped[subsystem].push(event);
      }
    }
    return grouped;
  }

  /**
   * Summarize issues
   */
  _summarizeIssues(issues) {
    return {
      totalIssues: issues.length,
      criticalIssues: issues.filter(i => i.severity === 'critical').length,
      highIssues: issues.filter(i => i.severity === 'high').length,
      mediumIssues: issues.filter(i => i.severity === 'medium').length,
      fixableIssues: issues.filter(i => i.fix?.automated).length,
      requiresManualReview: issues.some(i => !i.fix?.automated),
      byType: this._groupBy(issues, 'type')
    };
  }

  /**
   * Group items by property
   */
  _groupBy(items, property) {
    const groups = {};
    for (const item of items) {
      const key = item[property] || 'unknown';
      groups[key] = (groups[key] || 0) + 1;
    }
    return groups;
  }

  /**
   * Create error report
   */
  _errorReport(pdfPath, pageNumber, error) {
    return {
      pdfPath,
      pageNumber,
      timestamp: new Date().toISOString(),
      rendering: {
        success: false,
        error: error.message,
        stack: error.stack
      },
      trace: { text: [], image: [], vector: [], xref: [] },
      anomalies: [],
      visualComparison: null,
      issues: [],
      summary: {
        totalIssues: 0,
        criticalIssues: 1,
        fixableIssues: 0,
        requiresManualReview: true
      }
    };
  }
}

module.exports = { DiagnosticEngine, ISSUE_PATTERNS };
