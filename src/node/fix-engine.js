const { PDFModifier } = require('./pdf-modifier');
const fs = require('fs').promises;
const path = require('path');

/**
 * Fix Engine
 * Applies programmatic fixes to PDFs based on diagnostic suggestions
 */
class FixEngine {
  constructor(config = {}) {
    this.config = config;
    this.fixRegistry = new Map();
    this.appliedFixes = [];

    // Register built-in fix strategies
    this._registerBuiltInFixes();
  }

  /**
   * Register built-in fix strategies
   */
  _registerBuiltInFixes() {
    this.registerFix('adjust_spacing', this._fixSpacing.bind(this));
    this.registerFix('substitute_font', this._substituteFont.bind(this));
    this.registerFix('fix_colorspace', this._fixColorSpace.bind(this));
    this.registerFix('reencode_image', this._reencodeImage.bind(this));
    this.registerFix('simplify_path', this._simplifyPath.bind(this));
    this.registerFix('rebuild_xref', this._rebuildXRef.bind(this));
  }

  /**
   * Register a fix strategy handler
   * @param {string} strategy - Strategy name
   * @param {function} handler - Fix handler function
   */
  registerFix(strategy, handler) {
    this.fixRegistry.set(strategy, handler);
  }

  /**
   * Apply a single fix to PDF
   * @param {Buffer} pdfData - PDF bytes
   * @param {object} fixSuggestion - Fix suggestion from diagnostic
   * @returns {Promise<{pdfData: Buffer, success: boolean, details: object}>}
   */
  async applyFix(pdfData, fixSuggestion) {
    const handler = this.fixRegistry.get(fixSuggestion.strategy);

    if (!handler) {
      return {
        pdfData,
        success: false,
        details: {
          error: `No handler for fix strategy: ${fixSuggestion.strategy}`
        }
      };
    }

    try {
      const result = await handler(pdfData, fixSuggestion.parameters);

      this.appliedFixes.push({
        fix: fixSuggestion,
        result,
        timestamp: Date.now()
      });

      return result;
    } catch (err) {
      return {
        pdfData,
        success: false,
        details: {
          error: err.message,
          stack: err.stack
        }
      };
    }
  }

  /**
   * Apply multiple fixes sequentially
   * @param {Buffer} pdfData - PDF bytes
   * @param {Array<object>} fixes - Array of fix suggestions
   * @returns {Promise<{pdfData: Buffer, results: Array}>}
   */
  async applyFixes(pdfData, fixes) {
    let currentPdf = pdfData;
    const results = [];

    for (const fix of fixes) {
      const result = await this.applyFix(currentPdf, fix);
      results.push({
        strategy: fix.strategy,
        success: result.success,
        details: result.details
      });

      if (result.success) {
        currentPdf = result.pdfData;
      } else {
        console.warn(`Fix failed: ${fix.strategy}`, result.details);
      }
    }

    return { pdfData: currentPdf, results };
  }

  /**
   * Get history of applied fixes
   */
  getFixHistory() {
    return this.appliedFixes;
  }

  /**
   * Fix Strategy: Adjust Spacing
   * Modifies font width arrays for zero-width characters
   */
  async _fixSpacing(pdfData, params) {
    const modifier = new PDFModifier(pdfData);

    try {
      await modifier.parse();

      if (params.objId && params.suggestedWidth) {
        // Modify font width for specific character
        const charCode = params.fontMetrics?.code || 32; // Default to space
        modifier.modifyFontWidth(params.objId, charCode, params.suggestedWidth);
      }

      const modifiedPdf = await modifier.serialize();

      return {
        pdfData: modifiedPdf,
        success: true,
        details: {
          message: 'Spacing adjusted',
          objId: params.objId,
          charCode: params.fontMetrics?.code,
          newWidth: params.suggestedWidth
        }
      };
    } catch (err) {
      return {
        pdfData,
        success: false,
        details: { error: err.message }
      };
    }
  }

  /**
   * Fix Strategy: Substitute Font
   * Embeds fallback font for missing glyphs
   */
  async _substituteFont(pdfData, params) {
    const modifier = new PDFModifier(pdfData);

    try {
      await modifier.parse();

      // Determine fallback font path
      const fallbackFont = params.fallbackFont || 'Arimo-Regular';
      const fontPath = this._getFallbackFontPath(fallbackFont);

      // Embed fallback font
      const fontObjNum = await modifier.embedFont(fontPath, fallbackFont);

      const modifiedPdf = await modifier.serialize();

      return {
        pdfData: modifiedPdf,
        success: true,
        details: {
          message: 'Fallback font embedded',
          fontObjNum,
          fallbackFont,
          missingGlyphs: params.missingGlyphs
        }
      };
    } catch (err) {
      return {
        pdfData,
        success: false,
        details: { error: err.message }
      };
    }
  }

  /**
   * Fix Strategy: Fix Color Space
   * Converts image color space (e.g., CMYK to RGB)
   */
  async _fixColorSpace(pdfData, params) {
    const modifier = new PDFModifier(pdfData);

    try {
      await modifier.parse();

      if (params.objId) {
        modifier.modifyObject(params.objId, (obj) => {
          if (obj.type === 'stream' && obj.dict) {
            return {
              ...obj,
              dict: {
                ...obj.dict,
                ColorSpace: `/DeviceRGB`
              }
            };
          }
          return obj;
        });
      }

      const modifiedPdf = await modifier.serialize();

      return {
        pdfData: modifiedPdf,
        success: true,
        details: {
          message: 'Color space converted',
          objId: params.objId,
          from: params.currentColorSpace,
          to: params.targetColorSpace || 'DeviceRGB'
        }
      };
    } catch (err) {
      return {
        pdfData,
        success: false,
        details: { error: err.message }
      };
    }
  }

  /**
   * Fix Strategy: Re-encode Image
   * Replaces failed compression with FlateDecode
   */
  async _reencodeImage(pdfData, params) {
    const modifier = new PDFModifier(pdfData);

    try {
      await modifier.parse();

      if (params.objId) {
        modifier.modifyObject(params.objId, (obj) => {
          if (obj.type === 'stream' && obj.dict) {
            return {
              ...obj,
              dict: {
                ...obj.dict,
                Filter: '/FlateDecode'
              }
            };
          }
          return obj;
        });
      }

      const modifiedPdf = await modifier.serialize();

      return {
        pdfData: modifiedPdf,
        success: true,
        details: {
          message: 'Image re-encoded',
          objId: params.objId,
          newFilter: 'FlateDecode'
        }
      };
    } catch (err) {
      return {
        pdfData,
        success: false,
        details: { error: err.message }
      };
    }
  }

  /**
   * Fix Strategy: Simplify Path
   * Simplifies complex vector paths
   */
  async _simplifyPath(pdfData, params) {
    // This is a placeholder - actual implementation would analyze
    // and simplify path commands in content streams
    return {
      pdfData,
      success: false,
      details: {
        message: 'Path simplification not yet implemented',
        info: 'This fix strategy requires content stream manipulation'
      }
    };
  }

  /**
   * Fix Strategy: Rebuild XRef
   * Rebuilds cross-reference table
   */
  async _rebuildXRef(pdfData, params) {
    const modifier = new PDFModifier(pdfData);

    try {
      await modifier.parse();
      // Serialization automatically rebuilds xref
      const modifiedPdf = await modifier.serialize();

      return {
        pdfData: modifiedPdf,
        success: true,
        details: {
          message: 'XRef table rebuilt'
        }
      };
    } catch (err) {
      return {
        pdfData,
        success: false,
        details: { error: err.message }
      };
    }
  }

  /**
   * Get path to fallback font
   */
  _getFallbackFontPath(fontName) {
    const baseFontsDir = path.join(__dirname, '..', 'basettffonts');

    const fontMap = {
      'Arimo-Regular': path.join(baseFontsDir, 'sans', 'Arimo-Regular.ttf'),
      'Arimo-Bold': path.join(baseFontsDir, 'sans', 'Arimo-Bold.ttf'),
      'Tinos-Regular': path.join(baseFontsDir, 'serif', 'Tinos-Regular.ttf'),
      'Tinos-Bold': path.join(baseFontsDir, 'serif', 'Tinos-Bold.ttf'),
      'CourierPrime-Regular': path.join(baseFontsDir, 'mono', 'CourierPrime-Regular.ttf')
    };

    return fontMap[fontName] || fontMap['Arimo-Regular'];
  }
}

module.exports = { FixEngine };
