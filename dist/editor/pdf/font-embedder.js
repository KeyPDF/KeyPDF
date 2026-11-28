// Font Embedder - Handles font embedding for PDF save/export
// Decides whether to preserve original bytes (TTF/OTF) or convert via KeyFont (Type1/CFF)

(function() {
  'use strict';

  /**
   * Prepare a font for embedding in output PDF
   * @param {Object} fontEntry - Font entry from buildFontMapFromCache
   * @param {string} fontName - Font name/key
   * @returns {Promise<Object>} - { type, bytes, subtype, preservedOriginal?, converted?, originalType? }
   */
  async function prepareFontForEmbedding(fontEntry, fontName) {
    if (!fontEntry) {
      console.warn(`[FontEmbedder] No font entry for ${fontName}`);
      return null;
    }

    const pdf = fontEntry?.pdf;
    const sources = fontEntry?._fontSources || {};

    // CASE 1: TTF/OTF fonts - Use original bytes directly (no conversion)
    if (sources.ttf && pdf?.ttfBytes instanceof Uint8Array && pdf.ttfBytes.length > 0) {
      console.log(`[FontEmbedder] Preserving original TrueType/OpenType bytes for ${fontName} (${pdf.ttfBytes.length} bytes)`);
      return {
        type: 'truetype',
        bytes: pdf.ttfBytes.slice(), // Copy to prevent mutation
        subtype: '/TrueType',
        preservedOriginal: true,
        fontDescriptor: {
          widths: pdf?.widths,
          firstChar: pdf?.firstChar,
          lastChar: pdf?.lastChar,
          missingWidth: pdf?.missingWidth
        }
      };
    }

    // CASE 2: Type1 fonts - Convert to OTF via KeyFont
    if (sources.type1 && pdf?.type1Bytes instanceof Uint8Array && pdf.type1Bytes.length > 0) {
      console.log(`[FontEmbedder] Converting Type1 font ${fontName} to OTF via KeyFont (${pdf.type1Bytes.length} bytes)`);

      if (typeof window.keyfontConvertFontBytes !== 'function') {
        console.error(`[FontEmbedder] KeyFont API not available - cannot convert Type1 font ${fontName}`);
        return null;
      }

      try {
        const result = await window.keyfontConvertFontBytes(pdf.type1Bytes, {
          targetFormat: 'otf',
          inputFormat: 'pfa',
          fileName: `${fontName}.pfa`
        });

        console.log(`[FontEmbedder] Successfully converted Type1 font ${fontName} to OTF (${result.bytes.length} bytes)`);

        return {
          type: 'truetype', // OTF is a TrueType container format
          bytes: result.bytes,
          subtype: '/TrueType',
          converted: true,
          originalType: 'Type1',
          fontDescriptor: {
            widths: pdf?.widths,
            firstChar: pdf?.firstChar,
            lastChar: pdf?.lastChar,
            missingWidth: pdf?.missingWidth
          }
        };
      } catch (err) {
        console.error(`[FontEmbedder] Failed to convert Type1 font ${fontName}:`, err);
        return null;
      }
    }

    // CASE 3: CFF fonts - Convert to OTF via KeyFont
    if (sources.cff && pdf?.cffBytes instanceof Uint8Array && pdf.cffBytes.length > 0) {
      console.log(`[FontEmbedder] Converting CFF font ${fontName} to OTF via KeyFont (${pdf.cffBytes.length} bytes)`);

      if (typeof window.keyfontConvertFontBytes !== 'function') {
        console.error(`[FontEmbedder] KeyFont API not available - cannot convert CFF font ${fontName}`);
        return null;
      }

      try {
        const result = await window.keyfontConvertFontBytes(pdf.cffBytes, {
          targetFormat: 'otf',
          inputFormat: 'cff',
          fileName: `${fontName}.cff`
        });

        console.log(`[FontEmbedder] Successfully converted CFF font ${fontName} to OTF (${result.bytes.length} bytes)`);

        return {
          type: 'truetype', // OTF is a TrueType container format
          bytes: result.bytes,
          subtype: '/TrueType',
          converted: true,
          originalType: 'CFF',
          fontDescriptor: {
            widths: pdf?.widths,
            firstChar: pdf?.firstChar,
            lastChar: pdf?.lastChar,
            missingWidth: pdf?.missingWidth
          }
        };
      } catch (err) {
        console.error(`[FontEmbedder] Failed to convert CFF font ${fontName}:`, err);
        return null;
      }
    }

    console.warn(`[FontEmbedder] No embeddable font data found for ${fontName}`, { sources, hasPdf: !!pdf });
    return null;
  }

  /**
   * Batch prepare multiple fonts for embedding
   * @param {Map|Object} fontCache - Font cache from PDF
   * @param {Array<string>} fontNames - Array of font names to prepare
   * @returns {Promise<Map>} - Map of fontName -> prepared font data
   */
  async function prepareFontsForEmbedding(fontCache, fontNames) {
    if (!fontCache || !Array.isArray(fontNames)) {
      return new Map();
    }

    // Build font map from cache (same as buildFontMapFromCache)
    const fonts = typeof window.buildFontMapFromCache === 'function'
      ? window.buildFontMapFromCache(fontCache)
      : {};

    const results = new Map();

    for (const fontName of fontNames) {
      const fontEntry = fonts[fontName];
      if (!fontEntry) {
        console.warn(`[FontEmbedder] Font ${fontName} not found in cache`);
        continue;
      }

      try {
        const prepared = await prepareFontForEmbedding(fontEntry, fontName);
        if (prepared) {
          results.set(fontName, prepared);
        }
      } catch (err) {
        console.error(`[FontEmbedder] Error preparing font ${fontName}:`, err);
      }
    }

    console.log(`[FontEmbedder] Prepared ${results.size}/${fontNames.length} fonts for embedding`);
    return results;
  }

  /**
   * Get font subtype string for PDF embedding
   * @param {Object} preparedFont - Result from prepareFontForEmbedding
   * @returns {string} - PDF font subtype (e.g., '/TrueType', '/Type1', '/CIDFontType2')
   */
  function getFontSubtypeForPDF(preparedFont) {
    if (!preparedFont) return '/TrueType'; // Default fallback
    return preparedFont.subtype || '/TrueType';
  }

  /**
   * Get font stream filter for PDF embedding
   * TTF/OTF fonts are typically stored with /FlateDecode compression
   * @param {Object} preparedFont - Result from prepareFontForEmbedding
   * @returns {string} - PDF filter (e.g., '/FlateDecode')
   */
  function getFontStreamFilter(preparedFont) {
    // Most modern PDFs use FlateDecode for font streams
    return '/FlateDecode';
  }

  // Expose to window
  if (typeof window !== 'undefined') {
    window.__pdfFontEmbedder = {
      prepareFontForEmbedding,
      prepareFontsForEmbedding,
      getFontSubtypeForPDF,
      getFontStreamFilter
    };
  }

  // Also expose top-level for convenience
  if (typeof window !== 'undefined') {
    window.prepareFontForEmbedding = prepareFontForEmbedding;
    window.prepareFontsForEmbedding = prepareFontsForEmbedding;
  }
})();
