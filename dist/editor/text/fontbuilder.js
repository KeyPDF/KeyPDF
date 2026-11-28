// ============================================================================
// Font Builder - TTF Font Embedding for PDF
// Handles uploading custom fonts and embedding them in PDFs
//
// PDF Specification Compliance (ISO 32000-2:2020):
// - Section 9.7: Composite fonts (Type 0) with CIDFont descendants
// - Section 9.7.4: CIDFonts (CIDFontType2 for TrueType-based)
// - Section 9.8: Font descriptors (Table 121 - all required fields)
// - Section 9.10.3: ToUnicode CMaps for text extraction
// - Table 108: Font types - Type0 composite font structure
// - Table 115: CIDSystemInfo dictionary (Adobe-Identity-0)
// - Table 117: CIDFont dictionary entries
// - Table 121: Font descriptor flags and metrics
// - Table 124: FontFile2 for embedded TrueType data
//
// Implementation:
// - Creates proper Type0→CIDFontType2 hierarchy per spec
// - Uses PostScript name from 'name' table for BaseFont
// - Implements CIDToGIDMap for character-to-glyph mapping
// - Generates W array in correct format [cid [w1 w2...]]
// - Provides ToUnicode CMap for proper text extraction
// ============================================================================

function toPdfUnits(width, unitsPerEm) {
  const units = unitsPerEm || 1000;
  if (!Number.isFinite(width)) return width;
  return Math.round((width * 1000) / units);
}

/**
 * Font Manager - Manages custom uploaded fonts
 */
class CustomFontManager {
  constructor() {
    this.fonts = new Map(); // fontName -> {data: ArrayBuffer, cssLoaded: boolean}
    this.fontFaceStyle = null;
    this.usedChars = new Map(); // fontName -> Set of character codes
  }

  shouldUseBrowserFontFace() {
    return false;
  }

  /**
   * Track which characters are used for a font
   * @param {string} fontName - Font name
   * @param {string} text - Text that uses this font
   */
  trackUsedCharacters(fontName, text) {
    if (!this.usedChars.has(fontName)) {
      this.usedChars.set(fontName, new Set());
    }

    const charSet = this.usedChars.get(fontName);
    for (let i = 0; i < text.length; i++) {
      charSet.add(text.charCodeAt(i));
    }
  }

  /**
   * Get used characters for a font
   * @param {string} fontName - Font name
   * @returns {Set} Set of character codes
   */
  getUsedCharacters(fontName) {
    return this.usedChars.get(fontName) || new Set();
  }

  /**
   * Load a TTF font file
   * @param {File} file - TTF file from input
   * @param {string} fontName - Name to register the font as
   */
  async loadFont(file, fontName) {
    const arrayBuffer = await file.arrayBuffer();

    // Store font data
    this.fonts.set(fontName, {
      data: arrayBuffer,
      cssLoaded: false,
      file: file
    });

    console.log(`Font "${fontName}" loaded for parser-based rendering (FontFace disabled).`);

    return fontName;
  }

  /**
   * Browser FontFace loading is intentionally disabled.
   */
  async loadFontFace(fontName, arrayBuffer) {
    const font = this.fonts.get(fontName);
    if (font) {
      font.cssLoaded = false;
      font.fontFaceUrl = null;
    }
    console.log(`Font "${fontName}" registered for parser-based rendering only.`);
  }

  /**
   * Get list of loaded font names
   */
  getFontNames() {
    return Array.from(this.fonts.keys());
  }

  /**
   * Check if a font is loaded
   */
  hasFont(fontName) {
    return this.fonts.has(fontName);
  }

  /**
   * Get font data
   */
  getFontData(fontName) {
    return this.fonts.get(fontName);
  }

  createPdfStreamObject(doc, data, dict = {}) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (typeof fflate !== 'undefined' && typeof fflate.zlibSync === 'function') {
      try {
        const compressed = fflate.zlibSync(bytes);
        if (compressed.length < bytes.length) {
          return doc.createObject(Object.assign({}, dict, { Filter: 'FlateDecode' }), compressed);
        }
      } catch (err) {
        console.warn('[CustomFontManager] Stream compression failed:', err.message);
      }
    }
    return doc.createObject(dict, bytes);
  }

  /**
   * Embed a custom font in PDF
   * Creates Type0 font with CIDFont and embedded TrueType stream
   * Per PDF spec sections 9.7 (Composite fonts) and 9.6.3 (TrueType fonts)
   * @param {PDFDocumentBuilder} doc - PDF document
   * @param {string} fontName - Font name
   * @param {Set} usedChars - Optional set of character codes to subset
   * @returns {Object} Font reference
   */
  embedFontInPDF(doc, fontName, usedChars = null) {
    const font = this.fonts.get(fontName);
    if (!font) {
      throw new Error(`Font "${fontName}" not loaded`);
    }

    let fontData = new Uint8Array(font.data);

    // Create subset if usedChars is provided
    if (usedChars && usedChars.size > 0) {
      try {
        fontData = this.createFontSubset(fontData, usedChars);
        console.log(`  Created font subset: ${usedChars.size} characters, ${fontData.length} bytes`);
      } catch (err) {
        console.warn(`  Font subsetting failed, using full font:`, err.message);
        fontData = new Uint8Array(font.data);
      }
    }

    // Parse basic TTF info and build CID to GID mapping
    const ttfInfo = this.parseTTFBasic(fontData, usedChars);
    const cidToGidMap = this.buildCIDToGIDMap(fontData, usedChars);

    // Get PostScript font name from name table per PDF spec 9.6.3
    // "The PostScript language name for the value of BaseFont should be determined
    //  from the font program's 'name' table or from the host operating system"
    let baseFontName = ttfInfo.postScriptName || fontName;
    const baseFontPdfName = `/${String(baseFontName).replace(/^\//, '')}`;

    // Create FontFile2 stream (embedded TrueType data) per PDF spec Table 124
    // FontFile2 is used for TrueType fonts
    const fontFileRef = this.createPdfStreamObject(
      doc,
      fontData,
      {
        Length1: fontData.length
      }
    );

    // Create FontDescriptor per PDF spec Table 121
    // Required fields: Type, FontName, Flags, FontBBox, ItalicAngle, Ascent, Descent, CapHeight, StemV
    const fontDescriptorRef = doc.createObject({
      Type: 'FontDescriptor',
      FontName: baseFontPdfName,
      Flags: ttfInfo.flags || 32, // 32 = Nonsymbolic, 4 = Symbolic (per Table 121)
      FontBBox: ttfInfo.bbox,
      ItalicAngle: 0, // TODO: Parse from post table
      Ascent: ttfInfo.ascent,
      Descent: ttfInfo.descent,
      CapHeight: ttfInfo.capHeight,
      StemV: 80, // Estimate, should be calculated from glyph stems
      FontFile2: { ref: fontFileRef.objNum, gen: 0 }
    });

    // Create CIDSystemInfo per PDF spec Table 115
    // For Identity-H encoding, use Adobe-Identity-0
    const cidSystemInfo = {
      Registry: '<41646F6265>',      // "Adobe" as hex string
      Ordering: '<4964656E74697479>', // "Identity" as hex string
      Supplement: 0
    };

    // Create CIDToGIDMap if we have the mapping
    // Per PDF spec section 9.7.4: Maps CIDs to glyph indices
    let cidToGidMapRef = null;
    if (cidToGidMap) {
      cidToGidMapRef = this.createPdfStreamObject(doc, cidToGidMap);
      console.log(`  Created CIDToGIDMap: ${cidToGidMap.length} bytes`);
    }

    // Create CIDFont (descendant font) per PDF spec Table 117
    // Subtype: CIDFontType2 for TrueType-based CIDFonts
    const cidFontDict = {
      Type: 'Font',
      Subtype: 'CIDFontType2',
      BaseFont: baseFontPdfName,
      CIDSystemInfo: cidSystemInfo,
      FontDescriptor: { ref: fontDescriptorRef.objNum, gen: 0 },
      DW: ttfInfo.defaultWidth // Default width for all glyphs
    };

    // Add W array if we have specific character widths
    // W array format: [c1 [w1 w2 ...] c2 [w3 w4 ...]]
    if (ttfInfo.widths && ttfInfo.widths.length > 0) {
      cidFontDict.W = ttfInfo.widths;
    }

    // Add CIDToGIDMap if available
    if (cidToGidMapRef) {
      cidFontDict.CIDToGIDMap = { ref: cidToGidMapRef.objNum, gen: 0 };
    }

    const cidFontRef = doc.createObject(cidFontDict);

    // Create ToUnicode CMap per PDF spec section 9.10.3
    // Maps character codes to Unicode values for text extraction
    const toUnicodeStream = this.createToUnicodeCMap(usedChars);
    const toUnicodeRef = this.createPdfStreamObject(doc, new TextEncoder().encode(toUnicodeStream));

    // Create Type0 font (composite font) per PDF spec Table 108
    // Subtype: Type0 for composite fonts
    // Encoding: Identity-H for horizontal writing (2-byte CIDs)
    const type0FontRef = doc.createObject({
      Type: 'Font',
      Subtype: 'Type0',
      BaseFont: baseFontPdfName,
      Encoding: 'Identity-H', // Horizontal writing, identity mapping
      DescendantFonts: [{ ref: cidFontRef.objNum, gen: 0 }],
      ToUnicode: { ref: toUnicodeRef.objNum, gen: 0 }
    });

    console.log(`Font "${baseFontName}" embedded in PDF as object ${type0FontRef.objNum}`);

    return type0FontRef;
  }

  /**
   * Parse basic TTF information needed for PDF embedding
   * Per PDF spec sections 9.6.3 and 9.8
   */
  parseTTFBasic(data, usedChars = null) {
    // Use TTF parser if available for better accuracy
    if (typeof window !== 'undefined' && window.TTF) {
      try {
        const ttf = new window.TTF(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        ttf.parse();

        const descriptor = ttf.getFontDescriptor();
        const postScriptName = ttf.getPostScriptName();
        const unitsPerEm = ttf.unitsPerEm || 1000;
        const scaleMetric = (v) => toPdfUnits(v, unitsPerEm);

        // Parse character widths
        let widthsArray = [];
        if (usedChars && usedChars.size > 0) {
          widthsArray = this.parseCharacterWidthsFromTTF(ttf, usedChars);
        }

        return {
          bbox: descriptor.FontBBox.map(scaleMetric),
          ascent: scaleMetric(descriptor.Ascent),
          descent: scaleMetric(descriptor.Descent),
          capHeight: scaleMetric(descriptor.CapHeight),
          defaultWidth: scaleMetric(ttf.hmtx[0]?.advanceWidth || 500),
          widths: widthsArray,
          unitsPerEm,
          postScriptName: postScriptName,
          flags: descriptor.Flags
        };
      } catch (err) {
        console.warn('[TTF] Parser failed, using fallback:', err.message);
      }
    }

    // Fallback: manual parsing
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

    // Read TTF header
    const numTables = view.getUint16(4, false);

    // Find required tables
    let headOffset = null;
    let hheaOffset = null;
    let hmtxOffset = null;
    let maxpOffset = null;
    let cmapOffset = null;
    let os2Offset = null;

    for (let i = 0; i < numTables; i++) {
      const tableOffset = 12 + i * 16;
      const tag = String.fromCharCode(
        data[tableOffset],
        data[tableOffset + 1],
        data[tableOffset + 2],
        data[tableOffset + 3]
      );
      const offset = view.getUint32(tableOffset + 8, false);

      if (tag === 'head') headOffset = offset;
      else if (tag === 'hhea') hheaOffset = offset;
      else if (tag === 'hmtx') hmtxOffset = offset;
      else if (tag === 'maxp') maxpOffset = offset;
      else if (tag === 'cmap') cmapOffset = offset;
      else if (tag === 'OS/2') os2Offset = offset;
    }

    // Parse head table - font bounding box per PDF spec Table 121
    let bbox = [-200, -200, 1000, 1000];
    let unitsPerEm = 1000;
    if (headOffset) {
      bbox = [
        view.getInt16(headOffset + 36, false),
        view.getInt16(headOffset + 38, false),
        view.getInt16(headOffset + 40, false),
        view.getInt16(headOffset + 42, false)
      ];
      unitsPerEm = view.getUint16(headOffset + 18, false);
    }

    // Parse hhea table
    let ascent = 800;
    let descent = -200;
    let numHMetrics = 0;

    if (hheaOffset) {
      ascent = view.getInt16(hheaOffset + 4, false);
      descent = view.getInt16(hheaOffset + 6, false);
      numHMetrics = view.getUint16(hheaOffset + 34, false);
    }

    // Parse OS/2 table for more accurate metrics
    let capHeight = Math.floor(ascent * 0.7);
    if (os2Offset) {
      try {
        // OS/2 version 2 and above have sCapHeight at offset 88
        const version = view.getUint16(os2Offset, false);
        if (version >= 2) {
          capHeight = view.getInt16(os2Offset + 88, false);
        }
      } catch (e) {
        // Ignore errors, use estimate
      }
    }

    // Get number of glyphs from maxp table
    let numGlyphs = 0;
    if (maxpOffset) {
      numGlyphs = view.getUint16(maxpOffset + 4, false);
    }

    // Get default width from hmtx
    let defaultWidth = 500;
    if (hmtxOffset && numHMetrics > 0) {
      defaultWidth = view.getUint16(hmtxOffset, false);
    }

    const scaleMetric = (v) => toPdfUnits(v, unitsPerEm);

    // Parse character widths if usedChars provided
    let widthsArray = [];
    if (usedChars && usedChars.size > 0 && hmtxOffset && cmapOffset) {
      widthsArray = this.parseCharacterWidths(
        data,
        view,
        cmapOffset,
        hmtxOffset,
        numHMetrics,
        numGlyphs,
        usedChars,
        defaultWidth,
        unitsPerEm
      );
    }

    return {
      bbox: bbox.map(scaleMetric),
      ascent: scaleMetric(ascent),
      descent: scaleMetric(descent),
      capHeight: scaleMetric(capHeight),
      defaultWidth: scaleMetric(defaultWidth),
      widths: widthsArray,
      unitsPerEm,
      flags: 32 // Nonsymbolic by default
    };
  }

  /**
   * Parse character widths using TTF parser
   */
  parseCharacterWidthsFromTTF(ttf, usedChars) {
    const unitsPerEm = ttf.unitsPerEm || 1000;
    const scaleWidth = (w) => toPdfUnits(w, unitsPerEm);
    const wArray = [];
    const sortedChars = Array.from(usedChars).sort((a, b) => a - b);

    let rangeStart = null;
    let rangeWidths = [];

    for (let i = 0; i < sortedChars.length; i++) {
      const charCode = sortedChars[i];
      const gid = ttf.cmap(charCode);
      const rawWidth = (gid !== 0 && ttf.hmtx[gid]) ? ttf.hmtx[gid].advanceWidth : ttf.hmtx[0]?.advanceWidth || 500;
      const width = scaleWidth(rawWidth);

      if (rangeStart === null) {
        rangeStart = charCode;
        rangeWidths = [width];
      } else if (charCode === rangeStart + rangeWidths.length) {
        rangeWidths.push(width);
      } else {
        // Flush range
        wArray.push(rangeStart);
        wArray.push(rangeWidths.slice());
        rangeStart = charCode;
        rangeWidths = [width];
      }
    }

    // Flush final range
    if (rangeStart !== null) {
      wArray.push(rangeStart);
      wArray.push(rangeWidths.slice());
    }

    console.log(`  Parsed widths for ${sortedChars.length} characters using TTF parser`);
    return wArray;
  }

  /**
   * Parse character widths for specific characters
   * Returns PDF W array format: [c1 [w1 w2 w3...] c2 [w4 w5...]]
   */
  parseCharacterWidths(data, view, cmapOffset, hmtxOffset, numHMetrics, numGlyphs, usedChars, defaultWidth, unitsPerEm) {
    // Build character code to glyph ID mapping
    const charToGlyph = new Map();
    const scaleWidth = (w) => toPdfUnits(w, unitsPerEm);
    const scaledDefault = scaleWidth(defaultWidth);

    // Parse cmap to find glyph IDs for used characters
    const numCmapTables = view.getUint16(cmapOffset + 2, false);

    for (let i = 0; i < numCmapTables; i++) {
      const platformID = view.getUint16(cmapOffset + 4 + i * 8, false);
      const encodingID = view.getUint16(cmapOffset + 4 + i * 8 + 2, false);
      const subtableOffset = view.getUint32(cmapOffset + 4 + i * 8 + 4, false);

      // Look for Windows Unicode BMP (platform 3, encoding 1)
      if ((platformID === 3 && encodingID === 1) || platformID === 0) {
        const format = view.getUint16(cmapOffset + subtableOffset, false);

        if (format === 4) {
          // Parse format 4 cmap
          const segCount = view.getUint16(cmapOffset + subtableOffset + 6, false) / 2;
          const endCodeOffset = cmapOffset + subtableOffset + 14;
          const startCodeOffset = endCodeOffset + segCount * 2 + 2;
          const idDeltaOffset = startCodeOffset + segCount * 2;
          const idRangeOffsetOffset = idDeltaOffset + segCount * 2;

          for (const charCode of usedChars) {
            // Find segment containing this character
            for (let seg = 0; seg < segCount; seg++) {
              const endCode = view.getUint16(endCodeOffset + seg * 2, false);
              const startCode = view.getUint16(startCodeOffset + seg * 2, false);

              if (charCode >= startCode && charCode <= endCode) {
                const idDelta = view.getInt16(idDeltaOffset + seg * 2, false);
                const idRangeOffset = view.getUint16(idRangeOffsetOffset + seg * 2, false);

                let glyphID;
                if (idRangeOffset === 0) {
                  glyphID = (charCode + idDelta) & 0xFFFF;
                } else {
                  const glyphIndexOffset = idRangeOffsetOffset + seg * 2 + idRangeOffset + (charCode - startCode) * 2;
                  glyphID = view.getUint16(glyphIndexOffset, false);
                  if (glyphID !== 0) {
                    glyphID = (glyphID + idDelta) & 0xFFFF;
                  }
                }

                if (glyphID !== 0) {
                  charToGlyph.set(charCode, glyphID);
                }
                break;
              }
            }
          }
          break;
        }
      }
    }

    // Read glyph widths from hmtx table
    const glyphWidths = new Map();

    for (let glyphID = 0; glyphID < numGlyphs; glyphID++) {
      let width;
      if (glyphID < numHMetrics) {
        // Read advance width from hmtx
        width = view.getUint16(hmtxOffset + glyphID * 4, false);
      } else {
        // Use last advance width for glyphs beyond numHMetrics
        width = view.getUint16(hmtxOffset + (numHMetrics - 1) * 4, false);
      }
      glyphWidths.set(glyphID, width);
    }

    // Build PDF W array format
    // Group consecutive character codes with their widths
    const sortedChars = Array.from(usedChars).sort((a, b) => a - b);
    const wArray = [];

    let rangeStart = null;
    let rangeWidths = [];

    for (let i = 0; i < sortedChars.length; i++) {
      const charCode = sortedChars[i];
      const glyphID = charToGlyph.get(charCode);
      const width = glyphID !== undefined ? scaleWidth(glyphWidths.get(glyphID) || defaultWidth) : scaledDefault;

      if (rangeStart === null) {
        rangeStart = charCode;
        rangeWidths = [width];
      } else if (charCode === rangeStart + rangeWidths.length) {
        // Consecutive character, add to current range
        rangeWidths.push(width);
      } else {
        // Gap detected, flush current range and start new one
        wArray.push(rangeStart);
        wArray.push(rangeWidths.slice());
        rangeStart = charCode;
        rangeWidths = [width];
      }
    }

    // Flush final range
    if (rangeStart !== null) {
      wArray.push(rangeStart);
      wArray.push(rangeWidths.slice());
    }

    console.log(`  Parsed widths for ${charToGlyph.size} characters`);
    return wArray;
  }

  /**
   * Create ToUnicode CMap with proper character-to-unicode mapping
   * @param {Set} usedChars - Optional set of character codes used in the document
   */
  createToUnicodeCMap(usedChars = null) {
    // Build bfchar entries for actual character mappings
    let bfcharEntries = '';
    let numEntries = 0;

    if (usedChars && usedChars.size > 0) {
      // Create mappings for used characters only
      const charArray = Array.from(usedChars).sort((a, b) => a - b);

      for (const charCode of charArray) {
        if (numEntries % 100 === 0) {
          // Start new bfchar block (max 100 entries per block)
          if (numEntries > 0) {
            bfcharEntries += 'endbfchar\n';
          }
          const remaining = Math.min(100, charArray.length - numEntries);
          bfcharEntries += `${remaining} beginbfchar\n`;
        }

        // Map CID (character code) to unicode
        // For Identity-H encoding, CID = character code
        const cid = charCode.toString(16).padStart(4, '0').toUpperCase();
        const unicode = charCode.toString(16).padStart(4, '0').toUpperCase();
        bfcharEntries += `<${cid}> <${unicode}>\n`;
        numEntries++;
      }

      if (numEntries > 0) {
        bfcharEntries += 'endbfchar\n';
      }
    } else {
      // Fallback: create identity mapping for basic ASCII + common characters
      bfcharEntries = '100 beginbfchar\n';
      for (let i = 32; i < 132; i++) {
        const hex = i.toString(16).padStart(4, '0').toUpperCase();
        bfcharEntries += `<${hex}> <${hex}>\n`;
      }
      bfcharEntries += 'endbfchar\n';
    }

    return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo
<< /Registry (Adobe)
/Ordering (UCS)
/Supplement 0
>> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${bfcharEntries}endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;
  }

  /**
   * Build CIDToGIDMap for mapping character codes to glyph IDs
   * @param {Uint8Array} fontData - TTF font data
   * @param {Set} usedChars - Optional set of used character codes
   * @returns {Uint8Array} CIDToGIDMap binary data
   */
  buildCIDToGIDMap(fontData, usedChars = null) {
    // Prefer parser-based mapping when available. It is more reliable than
    // manual cmap walking for fonts that include multiple cmap subtables.
    if (typeof window !== 'undefined' && window.TTF) {
      try {
        const buf = fontData.buffer.slice(fontData.byteOffset, fontData.byteOffset + fontData.byteLength);
        const ttf = new window.TTF(buf);
        ttf.parse();

        let maxCID = 0xFFFF;
        if (usedChars && usedChars.size > 0) {
          maxCID = Math.max(...Array.from(usedChars));
        }

        const mapSize = (maxCID + 1) * 2;
        const cidToGid = new Uint8Array(mapSize);
        for (let cid = 0; cid <= maxCID; cid++) {
          const gid = ttf.cmap(cid) || 0;
          cidToGid[cid * 2] = (gid >> 8) & 0xFF;
          cidToGid[cid * 2 + 1] = gid & 0xFF;
        }
        console.log(`  Built CIDToGIDMap via TTF parser: ${maxCID + 1} entries`);
        return cidToGid;
      } catch (err) {
        console.warn('  TTF parser CIDToGIDMap build failed, falling back to manual cmap parse:', err.message);
      }
    }

    const view = new DataView(fontData.buffer, fontData.byteOffset, fontData.byteLength);

    // Find cmap table
    const numTables = view.getUint16(4, false);
    let cmapOffset = null;

    for (let i = 0; i < numTables; i++) {
      const tableOffset = 12 + i * 16;
      const tag = String.fromCharCode(
        fontData[tableOffset],
        fontData[tableOffset + 1],
        fontData[tableOffset + 2],
        fontData[tableOffset + 3]
      );

      if (tag === 'cmap') {
        cmapOffset = view.getUint32(tableOffset + 8, false);
        break;
      }
    }

    if (!cmapOffset) {
      console.warn('  cmap table not found, using Identity mapping');
      return null;
    }

    // Find the highest character code we need to map
    let maxCID = 0xFFFF;
    if (usedChars && usedChars.size > 0) {
      maxCID = Math.max(...Array.from(usedChars));
    }

    // Create map: CID → GID (2 bytes per entry)
    const mapSize = (maxCID + 1) * 2;
    const cidToGid = new Uint8Array(mapSize);

    // Parse cmap to build mapping
    const numCmapTables = view.getUint16(cmapOffset + 2, false);

    for (let i = 0; i < numCmapTables; i++) {
      const platformID = view.getUint16(cmapOffset + 4 + i * 8, false);
      const encodingID = view.getUint16(cmapOffset + 4 + i * 8 + 2, false);
      const subtableOffset = view.getUint32(cmapOffset + 4 + i * 8 + 4, false);

      // Look for Windows Unicode BMP (platform 3, encoding 1)
      if ((platformID === 3 && encodingID === 1) || platformID === 0) {
        const format = view.getUint16(cmapOffset + subtableOffset, false);

        if (format === 4) {
          // Parse format 4 cmap
          const segCount = view.getUint16(cmapOffset + subtableOffset + 6, false) / 2;
          const endCodeOffset = cmapOffset + subtableOffset + 14;
          const startCodeOffset = endCodeOffset + segCount * 2 + 2;
          const idDeltaOffset = startCodeOffset + segCount * 2;
          const idRangeOffsetOffset = idDeltaOffset + segCount * 2;

          // Map each CID to its GID
          for (let cid = 0; cid <= maxCID; cid++) {
            let glyphID = 0; // Default to .notdef

            // Find segment containing this CID
            for (let seg = 0; seg < segCount; seg++) {
              const endCode = view.getUint16(endCodeOffset + seg * 2, false);
              const startCode = view.getUint16(startCodeOffset + seg * 2, false);

              if (cid >= startCode && cid <= endCode) {
                const idDelta = view.getInt16(idDeltaOffset + seg * 2, false);
                const idRangeOffset = view.getUint16(idRangeOffsetOffset + seg * 2, false);

                if (idRangeOffset === 0) {
                  glyphID = (cid + idDelta) & 0xFFFF;
                } else {
                  const glyphIndexOffset = idRangeOffsetOffset + seg * 2 + idRangeOffset + (cid - startCode) * 2;
                  glyphID = view.getUint16(glyphIndexOffset, false);
                  if (glyphID !== 0) {
                    glyphID = (glyphID + idDelta) & 0xFFFF;
                  }
                }
                break;
              }
            }

            // Write GID as big-endian uint16
            cidToGid[cid * 2] = (glyphID >> 8) & 0xFF;
            cidToGid[cid * 2 + 1] = glyphID & 0xFF;
          }

          console.log(`  Built CIDToGIDMap: ${maxCID + 1} entries`);
          return cidToGid;
        }
      }
    }

    console.warn('  Format 4 cmap not found, using Identity mapping');
    return null;
  }

  /**
   * Create a font subset containing only used glyphs
   * This is a simplified implementation that removes unused glyph data
   * @param {Uint8Array} fontData - Full TTF font data
   * @param {Set} usedChars - Set of character codes to include
   * @returns {Uint8Array} Subset font data
   */
  createFontSubset(fontData, usedChars) {
    const view = new DataView(fontData.buffer, fontData.byteOffset, fontData.byteLength);

    // Parse TTF header
    const numTables = view.getUint16(4, false);

    // Find cmap table to map characters to glyph IDs
    let cmapOffset = null;
    let cmapLength = null;

    for (let i = 0; i < numTables; i++) {
      const tableOffset = 12 + i * 16;
      const tag = String.fromCharCode(
        fontData[tableOffset],
        fontData[tableOffset + 1],
        fontData[tableOffset + 2],
        fontData[tableOffset + 3]
      );

      if (tag === 'cmap') {
        cmapOffset = view.getUint32(tableOffset + 8, false);
        cmapLength = view.getUint32(tableOffset + 12, false);
        break;
      }
    }

    if (!cmapOffset) {
      throw new Error('cmap table not found in font');
    }

    // Parse cmap to find which glyphs are needed
    const usedGlyphs = new Set();
    usedGlyphs.add(0); // Always include glyph 0 (.notdef)

    // Simple cmap parsing - find format 4 subtable (most common)
    const numCmapTables = view.getUint16(cmapOffset + 2, false);

    for (let i = 0; i < numCmapTables; i++) {
      const platformID = view.getUint16(cmapOffset + 4 + i * 8, false);
      const encodingID = view.getUint16(cmapOffset + 4 + i * 8 + 2, false);
      const subtableOffset = view.getUint32(cmapOffset + 4 + i * 8 + 4, false);

      // Look for Windows Unicode BMP (platform 3, encoding 1) or Unicode (platform 0)
      if ((platformID === 3 && encodingID === 1) || platformID === 0) {
        const format = view.getUint16(cmapOffset + subtableOffset, false);

        if (format === 4) {
          // Parse format 4 cmap
          const segCount = view.getUint16(cmapOffset + subtableOffset + 6, false) / 2;
          const endCodeOffset = cmapOffset + subtableOffset + 14;
          const startCodeOffset = endCodeOffset + segCount * 2 + 2;
          const idDeltaOffset = startCodeOffset + segCount * 2;
          const idRangeOffsetOffset = idDeltaOffset + segCount * 2;

          for (const charCode of usedChars) {
            // Find segment containing this character
            for (let seg = 0; seg < segCount; seg++) {
              const endCode = view.getUint16(endCodeOffset + seg * 2, false);
              const startCode = view.getUint16(startCodeOffset + seg * 2, false);

              if (charCode >= startCode && charCode <= endCode) {
                const idDelta = view.getInt16(idDeltaOffset + seg * 2, false);
                const idRangeOffset = view.getUint16(idRangeOffsetOffset + seg * 2, false);

                let glyphID;
                if (idRangeOffset === 0) {
                  glyphID = (charCode + idDelta) & 0xFFFF;
                } else {
                  const glyphIndexOffset = idRangeOffsetOffset + seg * 2 + idRangeOffset + (charCode - startCode) * 2;
                  glyphID = view.getUint16(glyphIndexOffset, false);
                  if (glyphID !== 0) {
                    glyphID = (glyphID + idDelta) & 0xFFFF;
                  }
                }

                if (glyphID !== 0) {
                  usedGlyphs.add(glyphID);
                }
                break;
              }
            }
          }
          break;
        }
      }
    }

    console.log(`  Font subset: ${usedGlyphs.size} glyphs from ${usedChars.size} characters`);

    // For now, return the full font data
    // TODO: Implement actual glyph table subsetting (complex - requires rebuilding glyf, loca, hmtx, etc.)
    // This would involve:
    // 1. Creating new glyf table with only used glyphs
    // 2. Updating loca table with new offsets
    // 3. Updating hmtx table with metrics for used glyphs
    // 4. Rebuilding cmap table with new glyph indices
    // 5. Recalculating table checksums
    // 6. Rebuilding font file with new tables

    // For now, just log what would be subset and return original
    // A full implementation would require a proper TTF subsetting library
    console.log(`  Note: Full subsetting not yet implemented, using complete font`);

    return fontData;
  }
}

// ============================================================================
// Export to global scope
// ============================================================================

if (typeof window !== 'undefined') {
  window.CustomFontManager = CustomFontManager;
}
