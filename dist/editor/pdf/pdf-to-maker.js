"use strict";

/**
 * PDF to PDFMaker Converter
 *
 * Converts existing PDF pages into PDFMaker's flexible element format
 * by measuring text properties and creating high-level elements that
 * PDFMaker can then convert to PDF operators.
 *
 * This approach provides a flexible editing layer while preserving
 * font, color, size, rotation, spacing, and position.
 */

// ============================================================================
// PDFToMakerConverter - Converts PDF to PDFMaker elements
// ============================================================================

class PDFToMakerConverter {
  constructor(nativePDFWriter) {
    this.writer = nativePDFWriter;
    this.pdfMaker = new PDFMaker();
    this._cachedPageObjects = null;
    this._fontInfoCache = new Map();
    this._activePageObj = null;
    this._activePageIndex = 0;
    this._activePageWidth = 0;
    this._activePageHeight = 0;
    this._singleByteEncodingDecoders = new Map();
  }

  /**
   * Convert entire PDF to PDFMaker format
   * Returns PDFMaker instance with all pages and elements
   */
  async convertPDF() {
    const pageCount = this.getPageCount();

    console.log(`[PDFToMaker] Converting ${pageCount} pages to PDFMaker format...`);

    for (let i = 0; i < pageCount; i++) {
      await this.convertPage(i);
    }

    console.log(`[PDFToMaker] Conversion complete. PDFMaker has ${this.pdfMaker.pages.length} pages`);
    return this.pdfMaker;
  }

  /**
   * Convert single page to PDFMaker format
   */
  async convertPage(pageIndex) {
    const pageObj = this.getPageObject(pageIndex);
    if (!pageObj) {
      console.warn(`[PDFToMaker] Page ${pageIndex} not found`);
      return;
    }

    // Get page dimensions
    const mediaBox = this._getMediaBox(pageObj);
    const width = mediaBox[2] - mediaBox[0];
    const height = mediaBox[3] - mediaBox[1];

    // Create page in PDFMaker
    this.pdfMaker.createPage(width, height);
    console.log(`[PDFToMaker] Created page ${pageIndex + 1}: ${width}x${height}pt`);

    // Get page resources
    const resources = await this.getPageResources(pageObj);

    // Get content stream
    const contentStream = await this.getPageContentStream(pageIndex);
    if (!contentStream || contentStream.length === 0) {
      console.log(`[PDFToMaker] Page ${pageIndex + 1} has no content`);
      return;
    }

    // Parse content stream and measure elements
    const fontCache = await this.buildFontCache(resources, pageObj);

    this._activePageObj = pageObj;
    this._activePageIndex = pageIndex;
    this._activePageWidth = width;
    this._activePageHeight = height;
    await this.parseAndMeasure(contentStream, resources, width, height, fontCache);
  }

  /**
   * Parse PDF content stream and measure text/graphics to create PDFMaker elements
   */
  async parseAndMeasure(contentStream, resources, pageWidth, pageHeight, fontCache = null, sink = null) {
    const decoder = new TextDecoder('latin1');
    const content = decoder.decode(contentStream);
    const resolvedFontCache = fontCache || await this.buildFontCache(resources);

    // Tokenize content stream. Prefer the shared tokenizer because it can stamp
    // byte offsets needed by the token-splice save path; fall back to the legacy
    // local tokenizer if the shared module is not present.
    const tokens = this.tokenizeWithOffsets(content, contentStream);
    const currentStreamId = (sink && sink.streamId) || 'page';
    const sourceStreams = sink
      ? (sink.sourceStreams || {})
      : ((this.pdfMaker && this.pdfMaker.currentPage && this.pdfMaker.currentPage.__sourceStreams) || {});
    if (!sink && this.pdfMaker && this.pdfMaker.currentPage) {
      this.pdfMaker.currentPage.__sourceContent = content;
      this.pdfMaker.currentPage.__sourceStreams = sourceStreams;
    }
    if (currentStreamId) sourceStreams[currentStreamId] = content;

    // State tracking
    // When recursing into a Form XObject (sink set), inherit the caller's CTM
    // (already composed with the form's /Matrix) and write into the SAME output
    // arrays so the form's text/images interleave with the page's; text/graphics
    // state still resets per stream (a form runs inside an implicit q/Q).
    let currentTransform = (sink && Array.isArray(sink.startTransform)) ? sink.startTransform.slice() : [1, 0, 0, 1, 0, 0]; // CTM
    const graphicsStack = [];
    // Vector cell rectangles (re) captured for table (lattice) recognition. PDF
    // tables — notably Google Docs / Word exports — draw each cell as a clip or
    // stroked rectangle. Their edges define the grid far more reliably than the
    // text layout (cells can wrap, fuse, or sit empty). Stored in model space
    // (same transform as text fragments) and handed to the edit-mode detector.
    const tableCellRects = sink ? sink.tableCellRects : [];
    // Stroked horizontal/vertical line segments (table borders / rules) in model
    // space. These define the grid far more cleanly than clip rectangles, whose
    // heights are fitted to cell text. Captured from m/l/re paths on stroke (S).
    const tableSegments = sink ? sink.tableSegments : [];
    let pathItems = []; // [{type:'m'|'l', x, y}] accumulated in model space
    const txPt = (m, px, py) => ({ x: m[0] * px + m[2] * py + m[4], y: m[1] * px + m[3] * py + m[5] });
    // Clip tracking: PDF `W`/`W*` set the clip to the current path at the next
    // path-painting op. We keep the current clip as an axis-aligned rect in page
    // (device) coords and intersect it with each clip path's bbox, so an image
    // (or text) drawn larger than the clip can be cropped to what's visible. The
    // clip is part of graphics state, so it's saved/restored by q/Q.
    let currentClip = (sink && sink.clipRect) ? { ...sink.clipRect } : null;
    let clipPts = [];      // device-space points of the path under construction
    let pendingClip = false; // a W/W* was seen; apply on the next painting op
    const addClipPt = (p) => { if (Number.isFinite(p.x) && Number.isFinite(p.y)) clipPts.push(p); };
    const commitPendingClip = () => {
      if (!pendingClip) return;
      pendingClip = false;
      if (clipPts.length) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of clipPts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
        currentClip = this._intersectClipRects(currentClip, { x0, y0, x1, y1 });
      }
    };
    const emitStrokeSegments = () => {
      let prev = null;
      let subStart = null;
      for (const it of pathItems) {
        if (it.type === 'm') { prev = it; subStart = it; continue; }
        if (it.type === 'l' && prev) {
          const dx = Math.abs(it.x - prev.x), dy = Math.abs(it.y - prev.y);
          if (Math.hypot(dx, dy) >= 6 && (dx <= 1.5 || dy <= 1.5)) {
            tableSegments.push({ x1: prev.x, y1: prev.y, x2: it.x, y2: it.y, orientation: dx <= dy ? 'v' : 'h' });
          }
          prev = it;
        }
      }
    };
    // Some grids draw each cell border as a thin FILLED rectangle (often one short
    // per-row strip) rather than a stroke. Capture those thin fills as rule
    // segments too, so borderColumnX/tableCellRects see the column/row lines and
    // split cells (incl. an unclipped header whose long text overflows its
    // column). Mirrors emitThinFillRules in table-recognition.js.
    const emitFillRules = () => {
      let pts = [];
      const flush = () => {
        if (pts.length >= 2) {
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const p of pts) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
          }
          const w = maxX - minX, h = maxY - minY;
          if (Math.min(w, h) <= 3 && Math.max(w, h) >= 5) {
            if (w >= h) tableSegments.push({ x1: minX, y1: (minY + maxY) * 0.5, x2: maxX, y2: (minY + maxY) * 0.5, orientation: 'h' });
            else tableSegments.push({ x1: (minX + maxX) * 0.5, y1: minY, x2: (minX + maxX) * 0.5, y2: maxY, orientation: 'v' });
          }
        }
        pts = [];
      };
      for (const it of pathItems) {
        if (it.type === 'm') { flush(); pts.push(it); }
        else if (it.type === 'l') pts.push(it);
      }
      flush();
    };

    // Text state
    let inTextObject = false;
    let textMatrix = [1, 0, 0, 1, 0, 0];
    let textLineMatrix = [1, 0, 0, 1, 0, 0];
    let currentFont = null;
    let currentFontName = null;
    let currentFontSize = 12;
    let currentColor = [0, 0, 0]; // RGB
    // Text render mode (Tr): 3 = invisible, 4-7 = add-to-clip. A page that draws
    // its visible content by CLIPPING an image to invisible glyphs (Tr 7) then
    // painting a full-page image is the "text-as-clip" pattern. We import the
    // glyphs as editable text AND import the image, but the image only makes
    // sense THROUGH that clip — on a full rebuild the clip is gone (the text is
    // now real), so the opaque image would flood the page (black block). Track
    // Tr so such clip-target images can be flagged and dropped on rebuild.
    let textRenderMode = 0;
    let charSpacing = 0;
    let wordSpacing = 0;
    let textScale = 1;
    let textLeading = 0;
    const textFragments = sink ? sink.textFragments : [];
    const observedUnicodeToCodeByFont = new Map();

    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i];

      // Find operator (last non-numeric token in a sequence)
      if (this._isOperatorToken(token)) {
        const operator = this._tokenValue(token);

        // Collect operands (work backwards from operator)
        const rawOperands = [];
        let j = i - 1;
        while (j >= 0 && this._isOperandToken(tokens[j])) {
          rawOperands.unshift(tokens[j]);
          j--;
        }
        const operands = rawOperands.map((t) => this._tokenValue(t));
        const sourceForShowOp = () => this._sourceRangeForShowOperator(rawOperands, token, currentStreamId);

        // Process operators
        switch (operator) {
          // Graphics state
          case 'q': // Push
            graphicsStack.push({
              transform: currentTransform.slice(),
              color: currentColor.slice(),
              clip: currentClip ? { ...currentClip } : null,
              textRenderMode: textRenderMode
            });
            break;

          case 'Q': // Pop
            if (graphicsStack.length > 0) {
              const state = graphicsStack.pop();
              currentTransform = state.transform;
              currentColor = state.color;
              currentClip = state.clip;
              if (typeof state.textRenderMode === 'number') textRenderMode = state.textRenderMode;
            }
            break;

          case 'cm': // Concat matrix
            if (operands.length === 6) {
              const m = operands.map(Number);
              currentTransform = this.multiplyMatrices(currentTransform, m);
            }
            break;

          // Color operators
          case 'rg': // RGB non-stroking
            if (operands.length === 3) {
              currentColor = operands.map(Number);
            }
            break;

          case 'g': // Gray non-stroking
            if (operands.length === 1) {
              const gray = Number(operands[0]);
              currentColor = [gray, gray, gray];
            }
            break;

          case 'RG': // RGB stroking
            // For now, use same as fill color
            if (operands.length === 3) {
              currentColor = operands.map(Number);
            }
            break;

          case 'k': // CMYK non-stroking — print-oriented PDFs color text this way;
          case 'K': // unhandled it imported as BLACK (a white "0 0 0 0 k" banner
                    // title showed black in edit mode while the viewer drew white).
            if (operands.length === 4) {
              const [c, m, y, kk] = operands.map(Number);
              if ([c, m, y, kk].every(Number.isFinite)) {
                currentColor = [
                  (1 - Math.min(1, c)) * (1 - Math.min(1, kk)),
                  (1 - Math.min(1, m)) * (1 - Math.min(1, kk)),
                  (1 - Math.min(1, y)) * (1 - Math.min(1, kk))
                ];
              }
            }
            break;

          case 'sc': // Non-stroking color (current color space)
          case 'SC': // Stroking color (current color space)
          case 'scn': // Same with pattern support — numeric operands only here
          case 'SCN':
            // Handle DeviceRGB-like operands used by many PDFs (including cs/sc flows).
            if (operands.length === 3) {
              currentColor = operands.map(Number);
            } else if (operands.length === 1) {
              const gray = Number(operands[0]);
              if (Number.isFinite(gray)) currentColor = [gray, gray, gray];
            } else if (operands.length === 4) {
              // 4 components in the current colorspace = CMYK-like.
              const [c4, m4, y4, k4] = operands.map(Number);
              if ([c4, m4, y4, k4].every(Number.isFinite)) {
                currentColor = [
                  (1 - Math.min(1, c4)) * (1 - Math.min(1, k4)),
                  (1 - Math.min(1, m4)) * (1 - Math.min(1, k4)),
                  (1 - Math.min(1, y4)) * (1 - Math.min(1, k4))
                ];
              }
            }
            break;

          // Text object
          case 'BT': // Begin text
            inTextObject = true;
            textMatrix = [1, 0, 0, 1, 0, 0];
            textLineMatrix = [1, 0, 0, 1, 0, 0];
            break;

          case 'ET': // End text
            inTextObject = false;
            break;

          // Text state
          case 'Tf': // Set font
            if (operands.length === 2) {
              currentFontName = this._extractName(operands[0]);
              currentFontSize = Number(operands[1]);
              currentFont = resolvedFontCache.get(currentFontName) || null;
            }
            break;

          case 'Tm': // Set text matrix
            if (operands.length === 6) {
              textMatrix = operands.map(Number);
              textLineMatrix = textMatrix.slice();
            }
            break;

          case 'Td': // Move text
            if (operands.length === 2) {
              const tx = Number(operands[0]);
              const ty = Number(operands[1]);
              textLineMatrix = this.multiplyMatrices(textLineMatrix, [1, 0, 0, 1, tx, ty]);
              textMatrix = textLineMatrix.slice();
            }
            break;

          case 'TD': // Move text with leading
            if (operands.length === 2) {
              const tx = Number(operands[0]);
              const ty = Number(operands[1]);
              textLeading = -ty;
              textLineMatrix = this.multiplyMatrices(textLineMatrix, [1, 0, 0, 1, tx, ty]);
              textMatrix = textLineMatrix.slice();
            }
            break;

          case 'Tc': // Char spacing
            if (operands.length === 1) {
              charSpacing = Number(operands[0]);
            }
            break;

          case 'Tw': // Word spacing
            if (operands.length === 1) {
              wordSpacing = Number(operands[0]);
            }
            break;

          case 'Tz': // Horizontal scale
            if (operands.length === 1) {
              textScale = Number(operands[0]) / 100;
            }
            break;

          case 'Tr': // Text render mode
            if (operands.length === 1) {
              textRenderMode = Number(operands[0]) || 0;
            }
            break;

          case 'TL': // Text leading
            if (operands.length === 1) {
              textLeading = Number(operands[0]);
            }
            break;

          case 'T*': // Move to next line
            if (inTextObject) {
              textLineMatrix = this.multiplyMatrices(textLineMatrix, [1, 0, 0, 1, 0, -textLeading]);
              textMatrix = textLineMatrix.slice();
            }
            break;

          // Text showing - CREATE PDFMAKER ELEMENTS
          case 'Tj': // Show text
            if (operands.length === 1 && inTextObject) {
              const rawTextToken = rawOperands[0] || operands[0];
              const text = this._extractString(rawTextToken, currentFont, currentFontName);
              this._captureObservedUnicodeToCodeMap(rawTextToken, text, currentFont, currentFontName, observedUnicodeToCodeByFont);
              const sourceEncoding = this._getSourceEncodingForText(currentFont, currentFontName, observedUnicodeToCodeByFont);
              const advanceWidth = this.measureTextTokenAdvance(rawTextToken, currentFont, currentFontSize, {
                charSpacing,
                wordSpacing,
                textScale
              });
              const tjTmScale = Math.hypot(textMatrix[0], textMatrix[1]) || 1;
              const colSegs = this.splitShowStringAtColumnGaps(rawTextToken, text, currentFont, currentFontSize,
                { charSpacing, wordSpacing, textScale }, tjTmScale);
              if (colSegs) {
                // Column-gap-stretched spaces (large Tw): emit one fragment per cell
                // so the table builder files each in its own column.
                const tjSrc = sourceForShowOp();
                for (const seg of colSegs) {
                  const segMatrix = this.multiplyMatrices(textMatrix, [1, 0, 0, 1, seg.startAdvance, 0]);
                  const segFrag = this.buildTextFragment(
                    seg.text, segMatrix, currentTransform, currentFontName || 'Helvetica',
                    currentFontSize, currentColor, pageHeight,
                    { charSpacing, wordSpacing, textScale, sourceEncoding, advanceWidth: seg.advanceWidth, sourceHardBreakBefore: true, sourcePdfFontMetrics: currentFont }
                  );
                  if (segFrag) {
                    segFrag.clip = currentClip ? { x0: currentClip.x0, x1: currentClip.x1 } : null;
                    segFrag.__src = tjSrc;
                    textFragments.push(segFrag);
                  }
                }
              } else {
                const fragment = this.buildTextFragment(
                  text,
                  textMatrix,
                  currentTransform,
                  currentFontName || 'Helvetica',
                  currentFontSize,
                  currentColor,
                  pageHeight,
                  {
                    charSpacing,
                    wordSpacing,
                    textScale,
                    sourceEncoding,
                    advanceWidth,
                    sourcePdfFontMetrics: currentFont
                  }
                );
                if (fragment) { fragment.clip = currentClip ? { x0: currentClip.x0, x1: currentClip.x1 } : null; fragment.__src = sourceForShowOp(); textFragments.push(fragment); }
              }
              textMatrix = this.multiplyMatrices(textMatrix, [1, 0, 0, 1, advanceWidth, 0]);
            }
            break;

          case 'TJ': // Show text array
            if (operands.length === 1 && inTextObject && Array.isArray(operands[0])) {
              let advance = 0;
              let pendingGapAdvance = 0;
              let pendingGapUnits = 0;
              let segmentText = '';
              let segmentAdvance = 0;
              let segmentStartAdvance = 0;
              let segmentHardBreakBefore = false;
              let segmentSourceTextArray = [];
              const tjFragments = [];
              const sourceEncoding = () => this._getSourceEncodingForText(currentFont, currentFontName, observedUnicodeToCodeByFont);
              const flushSegment = () => {
                if (!segmentText) return;
                const emitFrag = (fragText, startAdvance, advWidth, hardBreak, srcArr) => {
                  const segmentMatrix = this.multiplyMatrices(textMatrix, [1, 0, 0, 1, startAdvance, 0]);
                  const fragment = this.buildTextFragment(
                    fragText,
                    segmentMatrix,
                    currentTransform,
                    currentFontName || 'Helvetica',
                    currentFontSize,
                    currentColor,
                    pageHeight,
                    {
                      charSpacing,
                      wordSpacing,
                      textScale,
                      sourceEncoding: sourceEncoding(),
                      sourceTextArray: srcArr,
                      sourceHardBreakBefore: hardBreak,
                      advanceWidth: advWidth,
                      sourcePdfFontMetrics: currentFont
                    }
                  );
                  if (fragment) {
                    fragment.clip = currentClip ? { x0: currentClip.x0, x1: currentClip.x1 } : null;
                    fragment.__src = sourceForShowOp();
                    tjFragments.push(fragment);
                    textFragments.push(fragment);
                  }
                };
                // A TJ segment can itself carry a column-gap-stretched space (a large
                // Tw inside one string chunk, e.g. "(Windows) 9.3 25.8" laying out a
                // table row): split it into per-cell fragments too.
                const segTmScale = Math.hypot(textMatrix[0], textMatrix[1]) || 1;
                const segCols = this.splitShowStringAtColumnGaps(null, segmentText, currentFont, currentFontSize,
                  { charSpacing, wordSpacing, textScale }, segTmScale);
                if (segCols) {
                  segCols.forEach((seg, idx) => {
                    emitFrag(seg.text, segmentStartAdvance + seg.startAdvance, seg.advanceWidth,
                      idx === 0 ? segmentHardBreakBefore : true, null);
                  });
                } else {
                  emitFrag(segmentText, segmentStartAdvance, segmentAdvance, segmentHardBreakBefore, segmentSourceTextArray);
                }
                segmentText = '';
                segmentAdvance = 0;
                segmentSourceTextArray = [];
                segmentStartAdvance = advance;
                segmentHardBreakBefore = false;
              };
              const rawTextArray = rawOperands[0] && Array.isArray(rawOperands[0].value) ? rawOperands[0].value : operands[0];
              for (const item of rawTextArray) {
                const itemValue = this._tokenValue(item);
                if (typeof itemValue === 'number') {
                  const adjustmentAdvance = (-itemValue * currentFontSize / 1000) * textScale;
                  // The hard-break decision must be made in VISUAL units. Some
                  // producers set /Tf size 1 and carry the real size in the text
                  // matrix (e.g. "9 0 0 9 Tm"), so adjustmentAdvance (text space,
                  // pre-matrix) is ~9x smaller than the on-page gap and a wide
                  // column jump never clears the threshold — fusing table columns
                  // ("Producer 11.1 28.3") into one element. Scale by the text
                  // matrix's horizontal magnitude so the comparison is on-page.
                  const tmScale = Math.hypot(textMatrix[0], textMatrix[1]) || 1;
                  const visualAdjust = adjustmentAdvance * tmScale;
                  const hardBreakThreshold = Math.max(18, currentFontSize * tmScale * textScale * 2.2);
                  if (segmentText && visualAdjust > hardBreakThreshold) {
                    // A very large TJ move is a separate positioned run
                    // (column/table/formula alignment), not editable text. End
                    // the current fragment before applying the movement so the
                    // previous run's width remains its ink/text advance rather
                    // than swallowing the following gutter.
                    flushSegment();
                    advance += adjustmentAdvance;
                    segmentStartAdvance = advance;
                    segmentHardBreakBefore = true;
                    pendingGapAdvance = 0;
                    pendingGapUnits = 0;
                    continue;
                  }
                  advance += adjustmentAdvance;
                  segmentAdvance += adjustmentAdvance;
                  if (adjustmentAdvance > 0) {
                    pendingGapAdvance += adjustmentAdvance;
                  }
                  if (itemValue < 0) {
                    pendingGapUnits += -itemValue;
                  }
                  if (segmentText) segmentSourceTextArray.push(itemValue);
                } else if (typeof itemValue === 'string' || item && (item.type === 'string' || item.type === 'hexstring')) {
                  const itemText = this._extractString(item, currentFont, currentFontName);
                  this._captureObservedUnicodeToCodeMap(item, itemText, currentFont, currentFontName, observedUnicodeToCodeByFont);
                  if (itemText) {
                    const spaceThreshold = Math.max(2, currentFontSize * textScale * 0.22);
                    if (segmentText &&
                        (pendingGapUnits >= 120 || pendingGapAdvance >= spaceThreshold) &&
                        !/\s$/.test(segmentText) &&
                        !/^\s/.test(itemText)) {
                      // ISO 32000-2 defines TJ numbers as positioning
                      // adjustments, not text. Keep the full visual distance in
                      // advanceWidth and expose at most one editable word space;
                      // expanding a large TJ gap into many literal spaces makes
                      // contenteditable boxes wider than the PDF geometry and
                      // causes wrong wrapping/overlap after edit-mode repacks.
                      segmentText += ' ';
                    }
                    segmentText += itemText;
                    segmentSourceTextArray.push(itemText);
                  }
                  pendingGapAdvance = 0;
                  const tokenAdvance = this.measureTextTokenAdvance(item, currentFont, currentFontSize, {
                    charSpacing,
                    wordSpacing,
                    textScale
                  });
                  advance += tokenAdvance;
                  segmentAdvance += tokenAdvance;
                }
                if (!(typeof itemValue === 'number')) {
                  pendingGapUnits = 0;
                }
              }
              flushSegment();
              if (tjFragments.length > 1) {
                tjFragments.forEach((fragment) => { fragment.__srcMulti = true; });
              }
              textMatrix = this.multiplyMatrices(textMatrix, [1, 0, 0, 1, advance, 0]);
            }
            break;

          case "'": // Move to next line and show text
            if (operands.length === 1 && inTextObject) {
              textLineMatrix = this.multiplyMatrices(textLineMatrix, [1, 0, 0, 1, 0, -textLeading]);
              textMatrix = textLineMatrix.slice();

              const rawTextToken = rawOperands[0] || operands[0];
              const text = this._extractString(rawTextToken, currentFont, currentFontName);
              this._captureObservedUnicodeToCodeMap(rawTextToken, text, currentFont, currentFontName, observedUnicodeToCodeByFont);
              const sourceEncoding = this._getSourceEncodingForText(currentFont, currentFontName, observedUnicodeToCodeByFont);
              const advanceWidth = this.measureTextTokenAdvance(rawTextToken, currentFont, currentFontSize, {
                charSpacing,
                wordSpacing,
                textScale
              });
              const tjTmScale = Math.hypot(textMatrix[0], textMatrix[1]) || 1;
              const colSegs = this.splitShowStringAtColumnGaps(rawTextToken, text, currentFont, currentFontSize,
                { charSpacing, wordSpacing, textScale }, tjTmScale);
              if (colSegs) {
                // Column-gap-stretched spaces (large Tw): emit one fragment per cell
                // so the table builder files each in its own column.
                const tjSrc = sourceForShowOp();
                for (const seg of colSegs) {
                  const segMatrix = this.multiplyMatrices(textMatrix, [1, 0, 0, 1, seg.startAdvance, 0]);
                  const segFrag = this.buildTextFragment(
                    seg.text, segMatrix, currentTransform, currentFontName || 'Helvetica',
                    currentFontSize, currentColor, pageHeight,
                    { charSpacing, wordSpacing, textScale, sourceEncoding, advanceWidth: seg.advanceWidth, sourceHardBreakBefore: true, sourcePdfFontMetrics: currentFont }
                  );
                  if (segFrag) {
                    segFrag.clip = currentClip ? { x0: currentClip.x0, x1: currentClip.x1 } : null;
                    segFrag.__src = tjSrc;
                    textFragments.push(segFrag);
                  }
                }
              } else {
                const fragment = this.buildTextFragment(
                  text,
                  textMatrix,
                  currentTransform,
                  currentFontName || 'Helvetica',
                  currentFontSize,
                  currentColor,
                  pageHeight,
                  {
                    charSpacing,
                    wordSpacing,
                    textScale,
                    sourceEncoding,
                    advanceWidth,
                    sourcePdfFontMetrics: currentFont
                  }
                );
                if (fragment) { fragment.clip = currentClip ? { x0: currentClip.x0, x1: currentClip.x1 } : null; fragment.__src = sourceForShowOp(); textFragments.push(fragment); }
              }
              textMatrix = this.multiplyMatrices(textMatrix, [1, 0, 0, 1, advanceWidth, 0]);
            }
            break;

          // Images
          case 'Do': // XObject (image or form)
            if (operands.length === 1) {
              const xobjName = this._extractName(operands[0]);
              const curDepth = (sink && Number.isFinite(sink.depth)) ? sink.depth : 0;
              await this.addXObjectToModel(xobjName, currentTransform, resources, pageWidth, pageHeight,
                { textFragments, tableSegments, tableCellRects, clipRect: currentClip || null, sourceStreams,
                  textClipActive: textRenderMode >= 4 && textRenderMode <= 7 }, curDepth);
            }
            break;

          // Graphics — capture path geometry for table (lattice) recognition.
          case 'm': // moveto
            if (operands.length >= 2) {
              const p = txPt(currentTransform, Number(operands[operands.length - 2]), Number(operands[operands.length - 1]));
              if (Number.isFinite(p.x) && Number.isFinite(p.y)) pathItems.push({ type: 'm', x: p.x, y: p.y });
              addClipPt(p);
            }
            break;
          case 'l': // lineto
            if (operands.length >= 2) {
              const p = txPt(currentTransform, Number(operands[operands.length - 2]), Number(operands[operands.length - 1]));
              if (Number.isFinite(p.x) && Number.isFinite(p.y)) pathItems.push({ type: 'l', x: p.x, y: p.y });
              addClipPt(p);
            }
            break;
          case 'c': case 'v': case 'y': // Bézier curves — accumulate control+end points for clip bbox
            for (let k = 0; k + 1 < operands.length; k += 2) {
              addClipPt(txPt(currentTransform, Number(operands[k]), Number(operands[k + 1])));
            }
            break;
          case 're': // Rectangle
            if (operands.length === 4) {
              const [x, y, w, h] = operands.map(Number);
              if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h) && w !== 0 && h !== 0) {
                const m = currentTransform;
                const c1 = txPt(m, x, y), c2 = txPt(m, x + w, y), c3 = txPt(m, x + w, y + h), c4 = txPt(m, x, y + h);
                addClipPt(c1); addClipPt(c2); addClipPt(c3); addClipPt(c4);
                const left = Math.min(c1.x, c2.x, c3.x, c4.x);
                const right = Math.max(c1.x, c2.x, c3.x, c4.x);
                const top = Math.min(c1.y, c2.y, c3.y, c4.y);
                const bottom = Math.max(c1.y, c2.y, c3.y, c4.y);
                if (right - left > 4 && bottom - top > 2) {
                  tableCellRects.push({ left, top, right, bottom });
                }
                // A rectangle is also four edges for the stroke path (some tables
                // stroke cell rects rather than drawing separate m/l lines).
                pathItems.push({ type: 'm', x: c1.x, y: c1.y }, { type: 'l', x: c2.x, y: c2.y },
                  { type: 'l', x: c3.x, y: c3.y }, { type: 'l', x: c4.x, y: c4.y }, { type: 'l', x: c1.x, y: c1.y });
              }
            }
            break;
          case 'S': // Stroke
          case 's': // closepath + stroke
          case 'B': case 'B*': case 'b': case 'b*': // fill + stroke
            emitStrokeSegments();
            commitPendingClip();
            pathItems = []; clipPts = [];
            break;
          case 'f': case 'F': case 'f*': // Fill — may be thin cell-border rects
            emitFillRules();
            commitPendingClip();
            pathItems = []; clipPts = [];
            break;
          case 'n': // end path (clip paths land here via W n) — not a border
            commitPendingClip();
            pathItems = []; clipPts = [];
            break;
          case 'W': case 'W*': // mark the current path as the clip (applied at next paint op)
            pendingClip = true;
            break;
        }
      }

      i++;
    }

    // A form recursion appends into the caller's arrays and returns; only the
    // top-level page stream repairs/flushes the accumulated fragments.
    if (sink) return;

    this.repairSequentialTextFragmentPositions(textFragments);
    // Drop redundant overprint-duplicate glyphs flagged during the repair pass
    // (a leading capital drawn twice at the same spot for faux-bold).
    for (let di = textFragments.length - 1; di >= 0; di--) {
      if (textFragments[di] && textFragments[di].__overprintDuplicate) textFragments.splice(di, 1);
    }
    this.flushTextFragmentsToPDFMaker(textFragments, pageHeight, tableSegments);
    if (this.pdfMaker && this.pdfMaker.currentPage) {
      this.pdfMaker.currentPage.__tableCellRects = tableCellRects;
      this.pdfMaker.currentPage.__tableSegments = tableSegments;
    }
    console.log(`[PDFToMaker] Measured page content: ${this.pdfMaker.currentPage.elements.length} elements`);
  }

  estimateTextWidth(text, fontSize, textState = {}) {
    const value = String(text || '');
    if (!value) return 0;
    const scale = Number.isFinite(textState.textScale) ? textState.textScale : 1;
    const charSpacing = Number.isFinite(textState.charSpacing) ? textState.charSpacing : 0;
    const wordSpacing = Number.isFinite(textState.wordSpacing) ? textState.wordSpacing : 0;

    let width = value.length * fontSize * 0.55;
    if (value.length > 1) width += (value.length - 1) * charSpacing * scale;
    if (value.includes(' ')) width += (value.split(' ').length - 1) * wordSpacing * scale;
    return Math.max(0, width);
  }

  // Split a shown string into pieces at internal spaces whose VISUAL advance is a
  // full column gap. A table (or two-column layout) frequently separates its cells
  // with a single space stretched by a large word-spacing (Tw) — e.g. "(9.9 47.4)Tj"
  // with "6.56 Tw" under a "9 0 0 9 Tm", so the space is ~60pt on-page and the two
  // numbers sit in different columns. Kept as one fragment, that whole string lands
  // in a single table cell (the numbers "disappear" from their columns). Returns
  // [{text, startAdvance, advanceWidth}] in text space, or null when nothing needs
  // splitting. Simple single-byte fonts only (CID/complex fonts keep one fragment).
  splitShowStringAtColumnGaps(token, text, fontInfo, fontSize, textState, tmScale) {
    if (typeof text !== 'string' || text.length < 2 || !/\s/.test(text)) return null;
    const fixedBytes = Math.max(1, Number(fontInfo && fontInfo.bytesPerChar) || 1);
    if (fixedBytes !== 1 || (fontInfo && fontInfo.cmapCodespace)) return null;
    let bytes = null;
    if (token && typeof token === 'object' && !Array.isArray(token)) {
      if (token.type === 'hexstring' && token.bytes instanceof Uint8Array) bytes = token.bytes;
      else if (token.type === 'string') {
        const s = String(token.value || '');
        bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) bytes[i] = this._byteForLiteralChar(s[i]);
      }
    } else if (typeof token === 'string' && token.startsWith('(') && token.endsWith(')')) {
      bytes = this._decodeLiteralStringToBytes(token.slice(1, -1));
    } else if (typeof token === 'string' && token.startsWith('<') && token.endsWith('>')) {
      bytes = this._decodeHexToBytes(token.slice(1, -1));
    }
    // No usable token (e.g. an already-accumulated TJ segment string): derive the
    // single-byte codes straight from the decoded text. Valid only for the simple
    // 1-byte encodings this method is gated to (checked above).
    if (!(bytes instanceof Uint8Array) && typeof text === 'string') {
      bytes = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xFF;
    }
    if (!(bytes instanceof Uint8Array) || bytes.length !== text.length) return null; // need 1:1 byte↔char
    const scale = Number.isFinite(textState.textScale) ? textState.textScale : 1;
    const charSpacing = Number.isFinite(textState.charSpacing) ? textState.charSpacing : 0;
    const wordSpacing = Number.isFinite(textState.wordSpacing) ? textState.wordSpacing : 0;
    const widths = fontInfo && fontInfo.widths;
    const firstChar = Number(fontInfo && fontInfo.firstChar);
    const widthOf = (code) => {
      let w = Number(fontInfo && fontInfo.missingWidth);
      if (widths) {
        let raw = null;
        if (Array.isArray(widths) && Number.isFinite(firstChar)) { const idx = code - firstChar; if (idx >= 0 && idx < widths.length) raw = widths[idx]; }
        else if (typeof Map !== 'undefined' && widths instanceof Map) raw = widths.has(code) ? widths.get(code) : null;
        else if (typeof widths === 'object') raw = Object.prototype.hasOwnProperty.call(widths, code) ? widths[code] : null;
        if (raw != null && Number.isFinite(Number(raw))) w = Number(raw);
      }
      if (!Number.isFinite(w)) w = 500;
      return w;
    };
    const visualFs = Math.abs(fontSize * tmScale * scale);
    const gapThreshold = Math.max(14, visualFs * 1.5); // on-page units
    const segments = [];
    let advance = 0, segStart = 0, segStartAdvance = 0;
    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i];
      let charAdv = (widthOf(code) * fontSize / 1000 + charSpacing) * scale;
      if (code === 32) charAdv += wordSpacing * scale;
      if (code === 32 && charAdv * tmScale > gapThreshold && i > segStart) {
        const segText = text.slice(segStart, i);
        if (segText.trim()) segments.push({ text: segText, startAdvance: segStartAdvance, advanceWidth: advance - segStartAdvance });
        advance += charAdv;
        segStart = i + 1;
        segStartAdvance = advance;
        continue;
      }
      advance += charAdv;
    }
    if (segStart < bytes.length) {
      const segText = text.slice(segStart);
      if (segText.trim()) segments.push({ text: segText, startAdvance: segStartAdvance, advanceWidth: advance - segStartAdvance });
    }
    return segments.length > 1 ? segments : null;
  }

  measureTextTokenAdvance(token, fontInfo, fontSize, textState = {}) {
    let bytes = null;
    if (token && typeof token === 'object' && !Array.isArray(token)) {
      if (token.type === 'hexstring' && token.bytes instanceof Uint8Array) bytes = token.bytes;
      else if (token.type === 'string') {
        const s = String(token.value || '');
        bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) bytes[i] = this._byteForLiteralChar(s[i]);
      }
    }
    if (typeof token === 'string' && token.startsWith('(') && token.endsWith(')')) {
      bytes = this._decodeLiteralStringToBytes(token.slice(1, -1));
    } else if (typeof token === 'string' && token.startsWith('<') && token.endsWith('>')) {
      bytes = this._decodeHexToBytes(token.slice(1, -1));
    } else if (typeof token === 'string' && token.length) {
      bytes = new Uint8Array(token.length);
      for (let i = 0; i < token.length; i++) bytes[i] = token.charCodeAt(i) & 255;
    }
    if (!(bytes instanceof Uint8Array) || !bytes.length) return 0;

    const fixedBytes = Math.max(1, Number(fontInfo && fontInfo.bytesPerChar) || 1);
    const scale = Number.isFinite(textState.textScale) ? textState.textScale : 1;
    const charSpacing = Number.isFinite(textState.charSpacing) ? textState.charSpacing : 0;
    const wordSpacing = Number.isFinite(textState.wordSpacing) ? textState.wordSpacing : 0;
    const useCmap = !!(fontInfo && fontInfo.cmapCodespace);
    let advance = 0;

    for (let i = 0; i < bytes.length; ) {
      const bytesPerChar = useCmap ? this._cmapCodeLengthAt(bytes, i, fontInfo) : fixedBytes;
      if (i + bytesPerChar > bytes.length) break;
      let code = 0;
      for (let j = 0; j < bytesPerChar; j++) {
        code = (code << 8) | bytes[i + j];
      }
      i += bytesPerChar;
      // Width is keyed by CID; for a non-Identity embedded CMap the code differs
      // from the CID, so translate first (Identity-H keeps code==CID).
      const wkey = (useCmap && fontInfo.cmapLookupCid)
        ? (fontInfo.cmapLookupCid(code) != null ? fontInfo.cmapLookupCid(code) : code)
        : code;
      let width = Number(fontInfo && fontInfo.missingWidth);
      const widths = fontInfo && fontInfo.widths;
      if (widths) {
        let rawWidth = null;
        if (Array.isArray(widths) && Number.isFinite(Number(fontInfo && fontInfo.firstChar))) {
          const index = wkey - Number(fontInfo.firstChar);
          if (index >= 0 && index < widths.length) rawWidth = widths[index];
        } else if (typeof Map !== 'undefined' && widths instanceof Map) {
          rawWidth = widths.has(wkey) ? widths.get(wkey) : null;
        } else if (typeof widths === 'object') {
          rawWidth = Object.prototype.hasOwnProperty.call(widths, wkey) ? widths[wkey] : null;
        }
        // rawWidth stays null when the CID is absent from /W (the subsetter omits
        // glyphs whose width equals /DW). Guard against the null path: Number(null)
        // is 0 and Number.isFinite(0) is true, which would wrongly zero the glyph
        // and collapse the run's advance — keep the /DW (missingWidth) default.
        if (rawWidth != null && Number.isFinite(Number(rawWidth))) width = Number(rawWidth);
      }
      if (!Number.isFinite(width)) width = 500;
      advance += (width * fontSize / 1000) + charSpacing;
      if (bytesPerChar === 1 && code === 32) advance += wordSpacing;
    }
    return advance * scale;
  }

  fragmentAdvanceForLayout(fragment) {
    const stored = Number(fragment && fragment.advanceWidth);
    if (Number.isFinite(stored) && stored > 0) return stored;
    return this.estimateTextWidth(
      fragment && fragment.text,
      Number(fragment && fragment.fontSize) || 12,
      fragment && fragment.textState || {}
    );
  }

  repairSequentialTextFragmentPositions(fragments) {
    if (!Array.isArray(fragments) || fragments.length < 2) return;
    let prev = null;
    let prevOrigX = null;
    for (const frag of fragments) {
      if (!frag || typeof frag.text !== 'string') continue;
      const fontSize = Math.max(1, Number(frag.fontSize) || Number(prev && prev.fontSize) || 12);
      const fragOrigX = Number(frag.x) || 0;
      const sameBaseline = prev && Math.abs((Number(frag.y) || 0) - (Number(prev.y) || 0)) <= Math.max(0.5, fontSize * 0.25);
      const prevAdvance = sameBaseline ? this.fragmentAdvanceForLayout(prev) : 0;
      const expectedX = sameBaseline ? (Number(prev.x) || 0) + prevAdvance : null;
      // Only spread fragments that PILE at (≈) the previous fragment's ORIGINAL
      // start x — glyphs that lack their own advance and would otherwise overlap.
      // A fragment placed at a deliberately different x (e.g. a table cell shown
      // by its own Tm, frequently in content order ≠ visual left-to-right order)
      // must keep its absolute position; "repairing" it to the running advance
      // collapses every column of a table into one gap-less run of cells.
      //
      // The pile tolerance must stay well BELOW a real glyph advance: some PDFs
      // draw every glyph with its own Tm+Td at proper proportional positions but
      // give the font no /Widths (so prevAdvance falls back to the nominal /DW).
      // A narrow real advance — e.g. a 0.25em space ≈ fontSize*0.25 — then reads
      // as "piled" under a loose threshold and the next glyph gets shoved to
      // prev.x + nominalAdvance, cramming the following letters ("gün", "ind").
      // A true pile is glyphs landing at ESSENTIALLY the same x (~0 separation),
      // so use a small tolerance.
      const piled = sameBaseline && prevOrigX != null &&
        Math.abs(fragOrigX - prevOrigX) <= Math.max(0.5, fontSize * 0.08);
      // Overprint duplicate: some PDFs draw a glyph TWICE at the same position to
      // fake bold / heavier ink (e.g. the leading capital: "R" then "R" both at
      // tx 0, "D" then "D"). Spreading it produced a visible doubled letter
      // ("RRot", "DDarum"); merely stacking it made edit mode's emboss-duplicate
      // handling hide the whole letter (" ot"). The two draws are redundant, so
      // DROP the duplicate and keep a single glyph at the real position — renders
      // once, correctly, in both view and edit.
      const overprintDuplicate = piled && prev &&
        String(frag.text) === String(prev.text);
      if (overprintDuplicate) {
        frag.__overprintDuplicate = true; // caller removes it before flush
        // Keep the dropped duplicate's SOURCE byte range on the surviving glyph.
        // The duplicate is a second draw of the same text at the same spot; a
        // redaction must blank BOTH draws or the removed text stays recoverable
        // in the surviving second copy.
        if (frag.__src) { prev.__overprintSrcs = prev.__overprintSrcs || []; prev.__overprintSrcs.push(frag.__src); }
        // Do NOT advance prev/prevOrigX: keep comparing the NEXT glyph against the
        // surviving original, and keep prev's advance for later spread checks.
        continue;
      }
      if (piled && Number.isFinite(expectedX) && prevAdvance > 0) {
        if (fragOrigX <= expectedX - Math.max(0.25, fontSize * 0.08)) {
          frag.x = expectedX;
        }
      }
      if (!Number.isFinite(Number(frag.advanceWidth)) || Number(frag.advanceWidth) <= 0) {
        frag.advanceWidth = this.fragmentAdvanceForLayout(frag);
      }
      prevOrigX = fragOrigX;
      prev = frag;
    }
  }

  _clonePdfFontMetrics(fontInfo) {
    if (!fontInfo || typeof fontInfo !== 'object') return null;
    const out = {
      name: fontInfo.name || null,
      subtype: fontInfo.subtype || null,
      baseFontName: fontInfo.baseFontName || null,
      importFontName: fontInfo.importFontName || null,
      exportFontName: fontInfo.exportFontName || null,
      embeddedFontType: fontInfo.embeddedFontType || (fontInfo.embeddedFont && fontInfo.embeddedFont.type) || null,
      firstChar: Number.isFinite(Number(fontInfo.firstChar)) ? Number(fontInfo.firstChar) : null,
      missingWidth: Number.isFinite(Number(fontInfo.missingWidth)) ? Number(fontInfo.missingWidth) : null,
      widths: null
    };
    if (Array.isArray(fontInfo.widths) && fontInfo.widths.length > 0) {
      out.widths = fontInfo.widths.slice();
    } else if (fontInfo.widths instanceof Map && fontInfo.widths.size > 0) {
      out.widths = Object.fromEntries(fontInfo.widths.entries());
    } else if (fontInfo.widths && typeof fontInfo.widths === 'object') {
      out.widths = Object.assign({}, fontInfo.widths);
    }
    if (!out.widths && out.missingWidth == null) return null;
    return out;
  }

  buildTextFragment(text, textMatrix, ctm, fontName, fontSize, color, pageHeight, textState = {}) {
    if (!text) return null;

    const combined = this.multiplyMatrices(ctm, textMatrix);
    const [a, b, c, d, e, f] = combined;
    const x = e;
    const y = f;

    let rotation = 0;
    if (b !== 0 || a !== 1) {
      rotation = Math.atan2(b, a) * (180 / Math.PI);
    }
    const scaledFontSize = fontSize * Math.sqrt(a * a + b * b);

    const textSpaceAdvance = Number.isFinite(textState.advanceWidth) ? textState.advanceWidth : null;
    const horizontalScale = Math.sqrt(a * a + b * b) || 1;
    const advanceWidth = Number.isFinite(textSpaceAdvance) ? textSpaceAdvance * horizontalScale : null;

    return {
      text: String(text),
      x,
      y,
      advanceWidth,
      font: fontName,
      sourceFontAlias: fontName,
      sourceEncoding: textState && textState.sourceEncoding ? textState.sourceEncoding : null,
      fontSize: scaledFontSize,
      color: Array.isArray(color) ? color.slice() : [0, 0, 0],
      rotation,
      textState: {
        charSpacing: Number.isFinite(textState.charSpacing) ? textState.charSpacing : 0,
        wordSpacing: Number.isFinite(textState.wordSpacing) ? textState.wordSpacing : 0,
        textScale: Number.isFinite(textState.textScale) ? textState.textScale : 1,
        sourceEncoding: textState && textState.sourceEncoding ? textState.sourceEncoding : null,
        sourceTextArray: Array.isArray(textState && textState.sourceTextArray)
          ? textState.sourceTextArray.slice()
          : null,
        sourceHardBreakBefore: !!(textState && textState.sourceHardBreakBefore),
        sourcePdfFontMetrics: this._clonePdfFontMetrics(textState && textState.sourcePdfFontMetrics)
      }
    };
  }

  flushTextFragmentsToPDFMaker(fragments, pageHeight, tableSegments) {
    if (!Array.isArray(fragments) || fragments.length === 0) return;
    if (typeof window !== 'undefined' && window.__PDF_DBG_FRAGS) {
      (window.__pdfDbgFrags = window.__pdfDbgFrags || []).push(
        fragments.map(f => ({ x: Math.round(f.x), y: Math.round(f.y), adv: Math.round(Number(f.advanceWidth) || 0), t: f.text, font: f.font, fs: Math.round((Number(f.fontSize) || 0) * 10) / 10 }))
      );
    }

    // Engine-invariant tolerances/gap rules (shared with the edit + canvas
    // recognizers). Falls back to inline equivalents if the module is absent.
    const LN = (typeof window !== 'undefined' && window.__pdfLineNormalize) || {
      baselineTolerance: (fs) => Math.max(1.5, (Number(fs) || 12) * 0.4),
      medianGap: (ds, fs) => {
        const a = ds.filter((d) => Number.isFinite(d) && d > 0.25).sort((x, y) => x - y);
        return a.length ? a[Math.floor(a.length / 2)] : Math.max(1, (Number(fs) || 12) * 0.5);
      },
      gapThresholds: (n, fs) => ({ normalGap: n, spaceThreshold: Math.max((Number(fs) || 12) * 0.3, n * 1.8), breakThreshold: Math.max((Number(fs) || 12) * 2.5, n * 8) }),
      spacesForGap: () => 1
    };

    // Cluster fragments into baseline-aligned lines by GEOMETRY ONLY. We do not
    // key on font identity or font size: a single visual line can mix fonts
    // (inline bold/italic) or font subsets, and different engines split those
    // across font objects differently. Keying on the font would fracture the
    // line per-engine; the baseline position is the engine-invariant signal.
    const lineGroups = [];
    const byYThenX = fragments.slice().sort((a, b) => {
      if (Math.abs(a.y - b.y) > 0.01) return b.y - a.y;
      return a.x - b.x;
    });

    for (const frag of byYThenX) {
      const tol = LN.baselineTolerance(frag.fontSize);
      let line = null;
      for (const candidate of lineGroups) {
        if (Math.abs(candidate.y - frag.y) <= Math.max(tol, candidate.tol)) {
          line = candidate;
          break;
        }
      }

      if (!line) {
        line = { y: frag.y, tol, fontSize: frag.fontSize, items: [] };
        lineGroups.push(line);
      }
      // A line's representative font size (used for the gap thresholds below) is
      // the largest glyph on it, so a stray subscript can't shrink the spacing.
      if ((Number(frag.fontSize) || 0) > (Number(line.fontSize) || 0)) line.fontSize = frag.fontSize;
      line.items.push(frag);
    }


    // Reattach super/subscript & stylised-logo glyphs that landed just off the
    // baseline and were split into their own tiny line group: the raised "A" /
    // lowered "E" of the "LaTeX" logo, math exponents (S^2), quantifier sub-
    // scripts, etc. A real wrapped line begins at the left margin; a super/sub-
    // script instead sits HORIZONTALLY INTERIOR to an existing line and only a
    // fraction of a line-height off its baseline. Fold such orphans back into
    // that host line so they render in their correct in-line position rather
    // than drifting onto a separate row. Conservative on purpose — it only
    // moves a few-glyph group that is unambiguously inside one host line, so it
    // can't merge ordinary adjacent text lines.
    if (lineGroups.length > 1) {
      const spanOf = (ln) => {
        let lo = Infinity, hi = -Infinity;
        for (const f of ln.items) {
          const x = Number(f.x) || 0;
          const adv = this.fragmentAdvanceForLayout(f) || 0;
          if (x < lo) lo = x;
          if (x + adv > hi) hi = x + adv;
        }
        return { lo, hi };
      };
      const spans = new Map(lineGroups.map((ln) => [ln, spanOf(ln)]));
      for (const orphan of lineGroups) {
        if (orphan.items.length > 3) continue; // only tiny groups can be sub-line glyphs
        const os = spans.get(orphan);
        if (!Number.isFinite(os.lo)) continue;
        const ocx = (os.lo + os.hi) / 2;
        let best = null, bestGap = Infinity, secondGap = Infinity;
        for (const host of lineGroups) {
          if (host === orphan || host.__mergedAway) continue;
          if (host.items.length <= orphan.items.length) continue;
          const hs = spans.get(host);
          const fs = Number(host.fontSize) || Number(orphan.fontSize) || 12;
          // A genuine super/subscript is small relative to ITS OWN size and sits
          // within ~0.8em of that size off the baseline. Gauge the vertical offset
          // by the SMALLER of the two fonts so a large host line (e.g. a 22pt name)
          // doesn't acquire a huge tolerance and wrongly swallow a nearby normal
          // line (e.g. a right-aligned address one line below it).
          const vfs = Math.min(Number(host.fontSize) || fs, Number(orphan.fontSize) || fs) || fs;
          const gap = Math.abs((Number(host.y) || 0) - (Number(orphan.y) || 0));
          // Strictly interior horizontally (starts well inside, ends before the
          // host's right edge) and within a sub-line vertical offset.
          const interior = os.lo > hs.lo + fs * 0.5 && os.hi < hs.hi + fs * 0.25 && ocx > hs.lo && ocx < hs.hi;
          if (!interior || !(gap > 0) || gap > vfs * 0.55) continue;
          if (gap < bestGap) { secondGap = bestGap; bestGap = gap; best = host; }
          else if (gap < secondGap) { secondGap = gap; }
        }
        // Require an unambiguous host (no rival baseline nearly as close), so a
        // glyph sitting between two lines is left alone instead of guessed.
        if (best && bestGap < secondGap * 0.7) {
          for (const f of orphan.items) best.items.push(f);
          if ((Number(orphan.fontSize) || 0) > (Number(best.fontSize) || 0)) {/* keep host's larger size */}
          orphan.__mergedAway = true;
        }
      }
      for (let i = lineGroups.length - 1; i >= 0; i--) {
        if (lineGroups[i].__mergedAway) lineGroups.splice(i, 1);
      }
    }

    // A glyph fragment can only carry one font/size/rotation when emitted as an
    // element, so a run breaks on any style change (necessary now that lines may
    // be mixed-font) as well as on large gaps.
    const sameRunStyle = (frag, run) =>
      frag.font === run.font &&
      Math.abs((Number(frag.fontSize) || 0) - (Number(run.fontSize) || 0)) < 0.01 &&
      frag.rotation === run.rotation;

    // Whether a literal space character can be written back to this fragment's
    // font on save. Simple (WinAnsi-style) fonts always encode U+0020. CID/Type0
    // subset fonts only can if their unicode->code map actually contains a space
    // glyph — otherwise injecting ' ' would be unsaveable, so we split the run
    // instead and let the editor reconstruct the gap geometrically.
    const canEncodeSpace = (frag) => {
      const se = frag && frag.textState && frag.textState.sourceEncoding;
      if (!se || se.mode !== 'cid') return true;
      const map = se.unicodeToCodeMap;
      return !!(map && Object.prototype.hasOwnProperty.call(map, ' '));
    };

    // Table column anchors: in a table the inter-cell gap equals the "normal"
    // gap, so the median-based break/space thresholds below merge cells into one
    // run ("Syntax"+"Description"+"Value" -> "SyntaxDescriptionValue"). But cell
    // starts line up vertically: the same non-leftmost x repeats across rows.
    // Collect those repeated x positions and force a run break at them so each
    // cell stays a separate element (which the edit-mode grid detector needs).
    // Prose doesn't trigger this — continuation words don't share an x across
    // many lines, and the left margin (each line's first fragment) is excluded.
    const sameOverpaintedFragment = (a, b) =>
      a && b &&
      a.text === b.text &&
      a.font === b.font &&
      Math.abs((Number(a.fontSize) || 0) - (Number(b.fontSize) || 0)) <= 0.01 &&
      Math.abs((Number(a.x) || 0) - (Number(b.x) || 0)) <= 0.05 &&
      Math.abs((Number(a.y) || 0) - (Number(b.y) || 0)) <= 0.05 &&
      Math.abs((Number(a.rotation) || 0) - (Number(b.rotation) || 0)) <= 0.01;
    lineGroups.forEach((line) => {
      line.items.sort((a, b) => a.x - b.x);
      const unique = [];
      for (const frag of line.items) {
        const overpainted = unique.find((prev) => sameOverpaintedFragment(prev, frag));
        if (overpainted) {
          overpainted.__overpaintDuplicate = true;
        } else {
          unique.push(frag);
        }
      }
      line.items = unique;
    });
    const medianLineFontSize = (() => {
      const fss = lineGroups.map((l) => Number(l.fontSize) || 12).sort((a, b) => a - b);
      return fss.length ? fss[Math.floor(fss.length / 2)] : 12;
    })();
    // Multi-column page gutters. Separate left/right column words that share a
    // baseline arrive as DISTINCT fragments with a wide gap between them, but on
    // a 2-fragment line (left word + right word) the median inter-fragment gap
    // equals the gutter itself, so the median-based breakThreshold below grows
    // to ~8x the gutter and the two columns merge into one run
    // ("from war."+"swain." -> "from war.swain."). Detect the page's column
    // gutters from a fragment x-occupancy histogram (a wide, deep vertical
    // whitespace band flanked by real columns on both sides) and force a run
    // break whenever a gap crosses one. Single-column prose has no such
    // band (its right margin has no column beyond it), so nothing fires.
    const fragEndX = (f) => {
      const adv = Number(f && f.advanceWidth);
      return (Number(f && f.x) || 0) + (Number.isFinite(adv) && adv > 0 ? adv : 0);
    };
    const histGutters = (() => {
      if (lineGroups.length < 6) return [];
      let minLeft = Infinity, maxRight = -Infinity;
      lineGroups.forEach((l) => l.items.forEach((f) => {
        if (f.x < minLeft) minLeft = f.x;
        const e = fragEndX(f);
        if (e > maxRight) maxRight = e;
      }));
      if (!Number.isFinite(minLeft) || !(maxRight > minLeft)) return [];
      const bin = 3;
      const nb = Math.ceil((maxRight - minLeft) / bin) + 1;
      if (nb < 8) return [];
      const occ = new Array(nb).fill(0);
      lineGroups.forEach((l) => {
        const cov = new Array(nb).fill(false);
        l.items.forEach((f) => {
          const b0 = Math.max(0, Math.floor((f.x - minLeft) / bin));
          const b1 = Math.min(nb - 1, Math.floor((fragEndX(f) - minLeft) / bin));
          for (let b = b0; b <= b1; b++) cov[b] = true;
        });
        for (let b = 0; b < nb; b++) if (cov[b]) occ[b]++;
      });
      const peak = Math.max.apply(null, occ);
      if (peak < 4) return [];
      // A gutter bin is a deep valley (<=33% of peak occupancy). Flanks are read
      // as the MAX occupancy in a window just outside the band (the column
      // interior, not its ragged taper) and must each reach >=55% of peak.
      const valleyCap = Math.max(1, peak * 0.33);
      const flankFloor = peak * 0.55;
      const minGutterW = Math.max(6, medianLineFontSize * 0.9);
      const contentSpan = maxRight - minLeft;
      const minSide = contentSpan * 0.12;
      // Read flanks over a WIDE window (~1/6 of the content span) so a ragged
      // column edge that tapers as it approaches the gutter doesn't hide the
      // column's true interior occupancy and reject a genuine gutter.
      const flankBins = Math.max(8, Math.round(contentSpan / bin / 6));
      const gutters = [];
      let i = 0;
      while (i < nb) {
        if (occ[i] > valleyCap) { i++; continue; }
        let j = i;
        while (j < nb && occ[j] <= valleyCap) j++;
        const startX = minLeft + i * bin;
        const endX = minLeft + j * bin;
        if (endX - startX >= minGutterW &&
            startX - minLeft >= minSide &&
            maxRight - endX >= minSide) {
          let leftFlank = 0, rightFlank = 0;
          for (let b = Math.max(0, i - flankBins); b < i; b++) leftFlank = Math.max(leftFlank, occ[b]);
          for (let b = j; b < Math.min(nb, j + flankBins); b++) rightFlank = Math.max(rightFlank, occ[b]);
          if (leftFlank >= flankFloor && rightFlank >= flankFloor) {
            gutters.push({ start: startX, end: endX, center: (startX + endX) / 2 });
          }
        }
        i = j;
      }
      return gutters;
    })();
    // Second detector for the "short right column" case the histogram above
    // misses: a 2-column block (e.g. a top region) that flows into a 1-column
    // body with NO vertical whitespace band between them. There the right column
    // exists on only a minority of the page's lines, so its global occupancy
    // never reaches the histGutters flank floor and the columns stay fused into
    // one full-width element per baseline. The robust signal here is an INTERNAL
    // whitespace channel: many lines that span across an x ALL leave that x empty
    // (left part ends before it, right part starts after it) AND their right
    // parts share a left margin (a real column edge, not a ragged table gap).
    const bridgedGutters = (() => {
      if (lineGroups.length < 5) return [];
      let minLeft = Infinity, maxRight = -Infinity;
      const lineSpans = lineGroups.map((l) => {
        let lo = Infinity, hi = -Infinity;
        l.items.forEach((f) => { if (f.x < lo) lo = f.x; const e = fragEndX(f); if (e > hi) hi = e; });
        if (lo < minLeft) minLeft = lo;
        if (hi > maxRight) maxRight = hi;
        return { lo, hi, items: l.items };
      });
      if (!Number.isFinite(minLeft) || !(maxRight > minLeft)) return [];
      const bin = 3;
      const nb = Math.ceil((maxRight - minLeft) / bin) + 1;
      if (nb < 8) return [];
      const spanning = new Array(nb).fill(0);
      const covered = new Array(nb).fill(0);
      lineSpans.forEach((ls) => {
        const lb = Math.max(0, Math.floor((ls.lo - minLeft) / bin));
        const rb = Math.min(nb - 1, Math.floor((ls.hi - minLeft) / bin));
        for (let b = lb; b <= rb; b++) spanning[b]++;
        const cov = new Array(nb).fill(false);
        ls.items.forEach((f) => {
          const b0 = Math.max(0, Math.floor((f.x - minLeft) / bin));
          const b1 = Math.min(nb - 1, Math.floor((fragEndX(f) - minLeft) / bin));
          for (let b = b0; b <= b1; b++) cov[b] = true;
        });
        for (let b = 0; b < nb; b++) if (cov[b]) covered[b]++;
      });
      const internalGap = spanning.map((s, i) => s - covered[i]);
      const minLines = Math.max(4, Math.round(lineGroups.length * 0.12));
      const minGutterW = Math.max(6, medianLineFontSize * 0.9);
      const contentSpan = maxRight - minLeft;
      const minSide = contentSpan * 0.10;
      const isGut = (b) => internalGap[b] >= minLines && covered[b] <= internalGap[b] * 0.5;
      const gutters = [];
      let i = 0;
      while (i < nb) {
        if (!isGut(i)) { i++; continue; }
        let j = i;
        while (j < nb && isGut(j)) j++;
        const startX = minLeft + i * bin;
        const endX = minLeft + j * bin;
        if (endX - startX >= minGutterW && startX - minLeft >= minSide && maxRight - endX >= minSide) {
          // Right-column left-edge consistency: among lines truly spanning the
          // gutter, the first fragment landing right of center should cluster at
          // a shared left margin. A real column does; ragged prose does not.
          const center = (startX + endX) / 2;
          const rightStarts = [];
          lineSpans.forEach((ls) => {
            if (!(ls.lo < startX && ls.hi > endX)) return;
            const f = ls.items.find((it) => it.x >= center);
            if (f) rightStarts.push(f.x);
          });
          rightStarts.sort((a, b) => a - b);
          const med = rightStarts.length ? rightStarts[Math.floor(rightStarts.length / 2)] : 0;
          const tol = Math.max(4, medianLineFontSize * 1.2);
          const nNear = rightStarts.filter((x) => Math.abs(x - med) <= tol).length;
          if (rightStarts.length >= minLines && nNear >= Math.ceil(rightStarts.length * 0.7)) {
            gutters.push({ start: startX, end: endX, center });
          }
        }
        i = j;
      }
      return gutters;
    })();
    // Union the two detectors, dropping any bridged gutter that overlaps one the
    // histogram already found (the histogram's bounds are authoritative there).
    const columnGutters = histGutters.slice();
    bridgedGutters.forEach((bg) => {
      const overlaps = histGutters.some((hg) => bg.start < hg.end && bg.end > hg.start);
      if (!overlaps) columnGutters.push(bg);
    });
    columnGutters.sort((a, b) => a.center - b.center);
    if (typeof window !== 'undefined' && window.__PDF_DBG_FRAGS) {
      (window.__pdfDbgGutters = window.__pdfDbgGutters || []).push(columnGutters.map((g) => ({ start: Math.round(g.start), end: Math.round(g.end) })));
    }
    // Hand the authoritative gutter geometry to the edit-mode line splitter so it
    // doesn't have to (fragilely) re-derive columns from the already-merged
    // element bounds. Stored MediaBox-absolute; the editor shifts for CropBox.
    if (this.pdfMaker && this.pdfMaker.currentPage && columnGutters.length) {
      this.pdfMaker.currentPage.__columnGutters = columnGutters.map((g) => ({ start: g.start, end: g.end, center: g.center }));
    }
    const crossesColumnGutter = (leftX, rightX) =>
      columnGutters.some((g) => leftX <= g.center && rightX >= g.center);
    const columnAnchors = (() => {
      const multiItemLines = lineGroups.filter((l) => l.items.length >= 2);
      if (multiItemLines.length < 3) return [];
      const tol = Math.max(2.5, medianLineFontSize * 0.6);
      const endX = (frag) => {
        const x = Number(frag && frag.x) || 0;
        const adv = Number(frag && frag.advanceWidth);
        return x + (Number.isFinite(adv) && adv > 0 ? adv : 0);
      };
      // A column candidate is a non-first fragment that begins after a clear
      // inter-cell gap (wider than a normal word space). This excludes ordinary
      // continuation words in prose — whose x is set by the preceding word's
      // length and so never repeats at a fixed x down the page — leaving only
      // real column starts. That lets the support bar drop low enough to detect
      // a SMALL borderless table (a few rows) without inventing columns in prose.
      const minCellGap = Math.max(2.5, medianLineFontSize * 0.6);
      const candidates = [];
      multiItemLines.forEach((l) => {
        for (let i = 1; i < l.items.length; i++) {
          if (l.items[i].x - endX(l.items[i - 1]) >= minCellGap) candidates.push({ x: l.items[i].x, line: l });
        }
      });
      candidates.sort((a, b) => a.x - b.x);
      const clusters = [];
      candidates.forEach((c) => {
        const last = clusters[clusters.length - 1];
        if (last && c.x - last.sumX / last.n <= tol) {
          last.sumX += c.x; last.n += 1; last.lines.add(c.line);
        } else {
          clusters.push({ sumX: c.x, n: 1, lines: new Set([c.line]) });
        }
      });
      // Require a column to be shared by several rows (absolute floor) or a
      // meaningful fraction of the gapped-candidate lines — whichever is smaller —
      // so both small tables and large ones register, but a one-off coincidence
      // does not.
      const gappedLines = new Set(candidates.map((c) => c.line)).size;
      const minSupport = Math.min(Math.max(3, Math.ceil(multiItemLines.length * 0.5)), Math.max(4, Math.ceil(gappedLines * 0.5)));
      return clusters
        .filter((cl) => cl.lines.size >= minSupport)
        .map((cl) => cl.sumX / cl.n);
    })();
    // Authoritative column boundaries from drawn vertical border strokes (when a
    // real grid is present: >=3 vertical + >=2 horizontal rules). These split
    // adjacent cells whose text the gap-based merge would otherwise fuse
    // ("F6676"+"76" -> one run) — the dominant failure on Google Docs / Word
    // tables where the inter-cell gap equals the normal word gap.
    const borderColumnX = (() => {
      if (!Array.isArray(tableSegments) || !tableSegments.length) return [];
      const vs = tableSegments.filter((s) => s.orientation === 'v').map((s) => (s.x1 + s.x2) * 0.5);
      const hs = tableSegments.filter((s) => s.orientation === 'h');
      if (vs.length < 3 || hs.length < 2) return [];
      vs.sort((a, b) => a - b);
      const merged = [];
      const tol = Math.max(2.5, medianLineFontSize * 0.5);
      for (const x of vs) {
        if (!merged.length || x - merged[merged.length - 1] > tol) merged.push(x);
      }
      return merged;
    })();
    // Repeated-exact-x columns. The gap-based columnAnchors detector above only
    // proposes a column when its cell is preceded by a clear gap. In a DENSE
    // table a right-aligned numeric cell (e.g. a date) butts right up against the
    // next left-aligned text column, leaving ~0 gap, so that column edge is never
    // proposed and the two cells fuse ("2021-06-03"+"WSC" -> "2021-06-03WSC").
    // But a left-aligned column starts at the SAME x on most rows; prose
    // continuation words never do (their x depends on the preceding word's
    // length). Detect those repeated start positions regardless of the gap.
    const repeatedColumnAnchors = (() => {
      const multiItemLines = lineGroups.filter((l) => l.items.length >= 2);
      if (multiItemLines.length < 4) return [];
      const tol = Math.max(2, medianLineFontSize * 0.35);
      const xs = [];
      multiItemLines.forEach((l) => {
        for (let i = 1; i < l.items.length; i++) xs.push({ x: l.items[i].x, line: l });
      });
      xs.sort((a, b) => a.x - b.x);
      const clusters = [];
      xs.forEach((c) => {
        const last = clusters[clusters.length - 1];
        if (last && c.x - last.sumX / last.n <= tol) { last.sumX += c.x; last.n += 1; last.lines.add(c.line); }
        else clusters.push({ sumX: c.x, n: 1, lines: new Set([c.line]) });
      });
      const minSupport = Math.max(4, Math.ceil(multiItemLines.length * 0.5));
      return clusters.filter((cl) => cl.lines.size >= minSupport).map((cl) => cl.sumX / cl.n);
    })();
    // Column edges from per-cell clip rects (W n). The data cells are clipped to
    // their columns, so their clip left/right edges are authoritative column
    // boundaries — and they apply to EVERY row, including a header row drawn
    // WITHOUT clips (whose long cells would otherwise overflow and fuse, e.g.
    // "transaction_type"+"last_price"). Cluster the clip edges that recur across
    // several cells and treat them as anchors.
    const clipColumnAnchors = (() => {
      const xsArr = [];
      lineGroups.forEach((l) => l.items.forEach((f) => {
        if (f && f.clip) {
          if (Number.isFinite(Number(f.clip.x0))) xsArr.push(Number(f.clip.x0));
          if (Number.isFinite(Number(f.clip.x1))) xsArr.push(Number(f.clip.x1));
        }
      }));
      if (xsArr.length < 4) return [];
      xsArr.sort((a, b) => a - b);
      const tol = Math.max(2, medianLineFontSize * 0.35);
      const clusters = [];
      xsArr.forEach((x) => {
        const last = clusters[clusters.length - 1];
        if (last && x - last.sum / last.n <= tol) { last.sum += x; last.n += 1; }
        else clusters.push({ sum: x, n: 1 });
      });
      return clusters.filter((c) => c.n >= 3).map((c) => c.sum / c.n);
    })();
    const allAnchors = columnAnchors.concat(borderColumnX, repeatedColumnAnchors, clipColumnAnchors);
    const anchorTol = Math.max(2.5, medianLineFontSize * 0.6);
    const atColumnAnchor = (x) => allAnchors.some((a) => Math.abs(x - a) <= anchorTol);
    // A drawn table border that falls BETWEEN two fragments is an authoritative
    // cell boundary even when neither fragment lands on it (cell padding offsets
    // the text from the rule, so the symmetric atColumnAnchor tolerance above can
    // just miss it). Break the run when the inter-fragment gap spans a border
    // column so adjacent cells ("Wood Shop" | "Miele, Stefan") don't fuse into a
    // single run. Only drawn grids populate borderColumnX, so prose is untouched.
    const crossesBorderColumn = (leftX, rightX) =>
      borderColumnX.some((bx) => leftX < bx - 0.5 && rightX > bx + 0.5);
    // The source clips each cell to its own column rect (W n). When two fragments
    // carry DIFFERENT clip rects they are different cells — the most authoritative
    // boundary there is, independent of gaps/anchors. This splits cells that
    // overflow their column into the next (a long header like "transaction_type"
    // running under "last_price", whose right-aligned data leaves no anchor),
    // which gap/anchor heuristics miss. Only fires when both fragments are clipped,
    // so non-clipped PDFs are unaffected.
    const differentSourceCell = (frag, run) => {
      const a = frag && frag.clip;
      const b = run && run.clip;
      if (!a || !b) return false;
      return Math.abs((Number(a.x0) || 0) - (Number(b.x0) || 0)) > 1 ||
        Math.abs((Number(a.x1) || 0) - (Number(b.x1) || 0)) > 1;
    };

    // Collect every run first, then fold whole-run DUPLICATE draws (same text at
    // the same position — bold/shadow effects that draw the run twice) into one
    // element, recording the dropped copy's source range in __overprintSrcs so a
    // redaction blanks BOTH draws. Emitting inline would leave the second draw as
    // an untracked operator that keeps the removed text recoverable.
    const allRuns = [];
    // Emit a run, attaching its true visual advance width (last fragment's right
    // edge minus the run's left edge) so the editor can reconstruct inter-run word
    // spaces geometrically instead of re-measuring fonts.
    const emitRun = (r) => {
      let ts = r.textState;
      if (Number.isFinite(r.endX)) {
        ts = Object.assign({}, r.textState, { advanceWidth: Math.max(0, r.endX - r.x) });
      }
      if (r.__overpaintDuplicate) ts = Object.assign({}, ts, { backgroundOnlyOverpaint: true });
      if (r.__srcMulti) {
        ts = Object.assign({}, ts, { __srcMulti: true });
      } else if (r.__src && Number.isFinite(r.__src.operandStart) && Number.isFinite(r.__src.opEnd)) {
        ts = Object.assign({}, ts, { __src: Object.assign({}, r.__src) });
      }
      if (Array.isArray(r.__overprintSrcs) && r.__overprintSrcs.length) {
        ts = Object.assign({}, ts, { __overprintSrcs: r.__overprintSrcs.slice() });
      }
      // Source cell clip: if the run's active clip rect cuts off the run's natural
      // right edge, the source truncates this cell to its column. Pass that right
      // edge so the editor visually clips the cell while keeping the full text
      // editable. Only fires for a tight cell clip — ordinary prose is untouched.
      if (r.clip && Number.isFinite(r.clip.x1) && Number.isFinite(r.endX) &&
          r.endX > r.clip.x1 + 1 && r.x >= r.clip.x0 - 1 && r.clip.x1 > r.x + 1) {
        ts = Object.assign({}, ts, { sourceClip: { left: r.clip.x0, right: r.clip.x1 } });
      }
      this.addTextToPDFMaker(r.text, [1, 0, 0, 1, r.x, r.y], [1, 0, 0, 1, 0, 0], r.font, r.fontSize, r.color, pageHeight, ts);
    };
    for (const line of lineGroups) {
      const fragmentEndX = (frag) => {
        const x = Number(frag && frag.x) || 0;
        const adv = Number(frag && frag.advanceWidth);
        return x + (Number.isFinite(adv) && adv > 0 ? adv : 0);
      };
      const deltas = [];
      for (let i = 1; i < line.items.length; i++) {
        const d = line.items[i].x - fragmentEndX(line.items[i - 1]);
        if (Number.isFinite(d) && d > 0.25) deltas.push(d);
      }
      const normalGap = LN.medianGap(deltas, line.fontSize);
      let { spaceThreshold, breakThreshold } = LN.gapThresholds(normalGap, line.fontSize);
      // A row whose TYPICAL inter-fragment gap already exceeds ~1.5em is not
      // prose: real words are joined by space glyphs (≈0 positional gap), so a
      // large median means every surviving gap is a column boundary — a (often
      // borderless) table row. The median-based thresholds above then balloon to
      // hundreds of points and fuse the cells ("HoursStartEnd"). Re-break such a
      // row on any gap clearly wider than its glyphs so each cell stays a
      // separate, correctly-positioned run. Prose (small median) never triggers.
      // A genuine table row uses ONE font size across its cells. A line that mixes
      // sizes is usually a mis-grouped pair of visual lines (e.g. a large centred
      // name plus a smaller contact line); aggressively re-breaking such a line can
      // disturb its run order, so restrict the table-row split to uniform-size rows.
      const uniformFontSize = line.items.every((f) =>
        Math.abs((Number(f.fontSize) || 0) - (Number(line.fontSize) || 0)) <= Math.max(0.5, line.fontSize * 0.1));
      if (uniformFontSize && normalGap > line.fontSize * 1.5) {
        // Only lower the BREAK threshold: splitting the cells into separate runs
        // already preserves each cell's gap via the next run's x offset. Leaving
        // the SPACE threshold high avoids injecting spurious space characters
        // between glyphs of a wide-advance script (e.g. a CJK list "寿司, 鮨, 鮓"),
        // which would space the glyphs apart and reflow the line.
        breakThreshold = Math.min(breakThreshold, line.fontSize * 0.6);
      }
      let run = null;
      const startRun = (frag) => ({
        ...frag,
        text: frag.text,
        lastX: frag.x,
        endX: frag.x + (Number.isFinite(frag.advanceWidth) ? frag.advanceWidth : 0),
        __overpaintDuplicate: !!frag.__overpaintDuplicate
      });

      for (const frag of line.items) {
        if (!run) {
          run = startRun(frag);
          continue;
        }

        const gap = frag.x - run.endX;

        // Break the run on a hard gap, a style change, or a word gap the font
        // cannot encode as a space. In every break case the gap survives as the
        // next run's x offset, so layout is preserved without inventing chars.
        if ((frag.textState && frag.textState.sourceHardBreakBefore) ||
            gap > breakThreshold ||
            !sameRunStyle(frag, run) ||
            // A fragment that begins on a known column anchor is a new cell — even
            // when the previous cell's advance reaches OR overflows past the anchor:
            // a right-aligned cell butting against the next (gap ~0), or a long
            // left-aligned cell whose text is wider than its column and overruns the
            // following column (gap strongly negative). Break regardless of gap sign
            // so the next cell stays its own run (and keeps its own clip) instead of
            // being fused into — and then clipped away by — the previous cell.
            atColumnAnchor(frag.x) ||
            differentSourceCell(frag, run) ||
            (gap > 0.5 && crossesBorderColumn(run.endX, frag.x)) ||
            crossesColumnGutter(run.endX, frag.x) ||
            (gap > spaceThreshold && !canEncodeSpace(frag))) {
          allRuns.push(run);
          run = startRun(frag);
          continue;
        }

        // Only reconstruct a space from the gap when neither side already
        // supplies whitespace. Justified text (esp. CID/Type0 from Google Docs)
        // frequently emits a REAL space char and ALSO a TJ positioning jump to
        // stretch it — injecting here too would double the space. Mirrors the
        // edit path's joinRunsWithGaps guard.
        if (gap > spaceThreshold && !/\s$/.test(run.text) && !/^\s/.test(frag.text)) {
          run.text += ' '.repeat(LN.spacesForGap(gap, normalGap));
        }

        run.text += frag.text;
        const mergedSrc = this._mergeSourceRanges(run.__src, frag.__src);
        if (mergedSrc === null) run.__srcMulti = true;
        else run.__src = mergedSrc;
        // Carry every merged glyph's dropped overprint-duplicate source ranges so
        // a redaction of this run blanks the second draws too.
        if (frag.__overprintSrcs && frag.__overprintSrcs.length) run.__overprintSrcs = (run.__overprintSrcs || []).concat(frag.__overprintSrcs);
        run.__overpaintDuplicate = false;
        run.lastX = frag.x;
        run.endX = frag.x + (Number.isFinite(frag.advanceWidth) ? frag.advanceWidth : 0);
      }

      if (run) {
        allRuns.push(run);
      }
    }

    // Fold whole-run duplicate draws: a run whose text + start position (x,y within
    // ~0.6pt) match an already-kept run is a second draw of it. Keep the first,
    // append the duplicate's source range(s) to its __overprintSrcs, and drop it.
    const keptRuns = [];
    for (const r of allRuns) {
      let dup = null;
      if (r && r.text) {
        for (const k of keptRuns) {
          // Same text at (nearly) the same spot = a second draw (bold / drop
          // shadow / emboss). Position tolerance ~2pt covers a shadow offset; the
          // exact-text match keeps distinct cells that happen to share a word from
          // being wrongly merged (they sit at different positions).
          if (k.text === r.text && Math.abs((Number(k.y) || 0) - (Number(r.y) || 0)) <= 2 &&
              Math.abs((Number(k.x) || 0) - (Number(r.x) || 0)) <= 2) { dup = k; break; }
        }
      }
      if (dup) {
        const srcs = [];
        if (r.__src && Number.isFinite(r.__src.operandStart)) srcs.push(r.__src);
        if (Array.isArray(r.__overprintSrcs)) srcs.push.apply(srcs, r.__overprintSrcs);
        if (srcs.length) dup.__overprintSrcs = (dup.__overprintSrcs || []).concat(srcs);
      } else {
        keptRuns.push(r);
      }
    }
    for (const r of keptRuns) emitRun(r);
  }

  resolveExportFontName(fontAlias, fontInfo) {
    if (fontInfo && fontInfo.exportFontName) {
      return fontInfo.exportFontName;
    }
    const alias = String(fontAlias || '').trim();
    if (!alias) return 'Helvetica';
    const standard = new Set([
      'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique',
      'Times-Roman', 'Times-Bold', 'Times-Italic',
      'Courier', 'Courier-Bold'
    ]);
    if (standard.has(alias)) return alias;
    if (/^F\d+$/i.test(alias)) return 'Helvetica';
    return alias;
  }

  mapBaseFontToExportName(baseFont) {
    const name = String(baseFont || '').replace(/^[A-Z]{6}\+/, '');
    if (!name) return 'Helvetica';
    const n = name.toLowerCase();
    if (n.includes('courier')) return n.includes('bold') ? 'Courier-Bold' : 'Courier';
    if (n.includes('times')) {
      if (n.includes('bold')) return 'Times-Bold';
      if (n.includes('italic') || n.includes('oblique')) return 'Times-Italic';
      return 'Times-Roman';
    }
    if (n.includes('helvetica') || n.includes('arial') || n.includes('sans')) {
      if (n.includes('bold')) return 'Helvetica-Bold';
      if (n.includes('italic') || n.includes('oblique')) return 'Helvetica-Oblique';
      return 'Helvetica';
    }
    return 'Helvetica';
  }

  inferFontCssStyle(fontName, fontInfo) {
    const raw = [
      fontName,
      fontInfo && fontInfo.name,
      fontInfo && fontInfo.baseFontName,
      fontInfo && fontInfo.importFontName,
      fontInfo && fontInfo.exportFontName
    ].filter(Boolean).join(' ');
    const clean = raw
      .replace(/\b[A-Z]{6}\+/g, '')
      .replace(/PSMT|MT|Identity-[HV]|\bCIDFontType\d+\b/gi, ' ')
      .replace(/[_+]/g, '-');
    const tokens = clean.split(/[^A-Za-z0-9]+/).filter(Boolean);
    const joined = tokens.join(' ');
    const hasToken = (re) => tokens.some((token) => re.test(token)) || re.test(joined);
    // Includes common abbreviations: Bd (bold), Blk (black), Hv (heavy),
    // SemiBd/Sb (semibold) for weight; It/Ita/Obl for italic. Foundry subset
    // names like "HelveticaNeueLTStd-Bd" / "-It" use these, and missing them made
    // bold/italic text render at regular weight/upright in edit mode.
    const bold = hasToken(/^(?:Bold|Bd|Black|Blk|Heavy|Hv|ExtraBold|UltraBold|SemiBold|Semibold|SemiBd|Sb|DemiBold|Demi|Medium)$/i) ||
      /(?:^|[-\s])(?:Bold|Black|Heavy|ExtraBold|UltraBold|SemiBold|Semibold|DemiBold|Demi)(?:Italic|Oblique)?(?:$|[-\s]|\d)/i.test(clean);
    const italic = hasToken(/^(?:Italic|Ital|Ita|It|Oblique|Obl|Slanted)$/i) ||
      /(?:^|[-\s])(?:Bold)?(?:Italic|Ital|Oblique|Slanted)(?:$|[-\s]|\d)/i.test(clean);
    return {
      fontWeight: bold ? '700' : '400',
      fontStyle: italic ? 'italic' : 'normal'
    };
  }

  /**
   * Add text element to PDFMaker using its high-level API
   */
  addTextToPDFMaker(text, textMatrix, ctm, fontName, fontSize, color, pageHeight, textState = {}) {
    // Combine matrices
    const combined = this.multiplyMatrices(ctm, textMatrix);
    const [a, b, c, d, e, f] = combined;

    // Extract position (PDF coordinates, bottom-left origin)
    const x = e;
    const y = f;

    // Calculate rotation from matrix
    let rotation = 0;
    if (b !== 0 || a !== 1) {
      rotation = Math.atan2(b, a) * (180 / Math.PI);
    }

    // Scale font size by matrix
    const scaledFontSize = fontSize * Math.sqrt(a * a + b * b);
    const inferredStyle = this.inferFontCssStyle(fontName, textState && textState.sourcePdfFontMetrics);

    // Use PDFMaker's addTextElement API
    const element = this.pdfMaker.addTextElement(text, x, y, {
      font: fontName,
      fontWeight: inferredStyle.fontWeight,
      fontStyle: inferredStyle.fontStyle,
      fontSize: scaledFontSize,
      color: color,
      rotation: rotation,
      actualAscent: Number.isFinite(textState.actualAscent) ? textState.actualAscent : undefined,
      ascentRatio: Number.isFinite(textState.ascentRatio) ? textState.ascentRatio : undefined,
      lineHeight: Number.isFinite(textState.lineHeight) ? textState.lineHeight : undefined,
      charSpacing: Number.isFinite(textState.charSpacing) ? textState.charSpacing : 0,
      wordSpacing: Number.isFinite(textState.wordSpacing) ? textState.wordSpacing : 0
    });

    // Preserve spacing parameters from the original PDF text state.
    if (element) {
      element.charSpacing = Number.isFinite(textState.charSpacing) ? textState.charSpacing : 0;
      element.wordSpacing = Number.isFinite(textState.wordSpacing) ? textState.wordSpacing : 0;
      element.textScale = Number.isFinite(textState.textScale) ? textState.textScale : 1;
      if (Number.isFinite(textState.advanceWidth) && textState.advanceWidth > 0) {
        // Precise source-font advance width of this run, in page points. The
        // editor trusts this over canvas re-measurement (which uses a fallback
        // font) when reconstructing word spaces between adjacent runs. Rounded to
        // 0.001pt — the raw value carries meaningless float noise
        // (13.199155200000007) that just clutters the model/debug output.
        element.sourceAdvanceWidth = Math.round(textState.advanceWidth * 1000) / 1000;
      }
      if (Array.isArray(textState.sourceTextArray)) {
        element.sourceTextArray = textState.sourceTextArray.slice();
        element.sourceTextArrayText = String(text);
      }
      if (textState && textState.backgroundOnlyOverpaint) {
        element.__jsonOmitted = true;
        element.__backgroundOnlyOverpaint = true;
      }
      if (textState && textState.__srcMulti) {
        element.__srcMulti = true;
      } else if (textState && textState.__src && Number.isFinite(textState.__src.operandStart) && Number.isFinite(textState.__src.opEnd)) {
        element.__src = Object.assign({}, textState.__src);
        element.__srcOriginalText = String(text);
        element.__srcOriginalX = x;
        element.__srcOriginalY = y;
        element.__srcOriginalFontSize = scaledFontSize;
        element.__srcOriginalFont = fontName;
        element.__srcOriginalColor = Array.isArray(color) ? color.slice() : color;
      }
      if (textState && Array.isArray(textState.__overprintSrcs) && textState.__overprintSrcs.length) {
        element.__overprintSrcs = textState.__overprintSrcs.map(function (s) { return Object.assign({}, s); });
      }
      element.sourcePdfFontMetrics = this._clonePdfFontMetrics(textState && textState.sourcePdfFontMetrics);
      if (textState && textState.sourceClip && Number.isFinite(textState.sourceClip.right)) {
        // Page-space x of the cell's clip edges. The editor clips the span to
        // [x .. sourceClipRight] so an over-long cell doesn't overflow its column.
        element.sourceClipLeft = textState.sourceClip.left;
        element.sourceClipRight = textState.sourceClip.right;
      }
      if (textState && textState.sourceEncoding && textState.sourceEncoding.mode === 'cid') {
        element.sourceEncoding = {
          mode: 'cid',
          bytesPerChar: Number(textState.sourceEncoding.bytesPerChar) || 2,
          unicodeToCodeMap: textState.sourceEncoding.unicodeToCodeMap || null
        };
      }
    }

    if (typeof window !== 'undefined' && window.PDF_TO_MAKER_DEBUG) {
      console.log(`[PDFToMaker] Added text: "${text}" at (${x.toFixed(1)}, ${y.toFixed(1)}) font=${fontName} size=${scaledFontSize.toFixed(1)}`);
    }
  }

  // Dispatch a `Do` XObject: image -> place as an image element; form -> recurse
  // into its content stream so its text/images are extracted into the edit model.
  // Previously a non-image (Form) XObject was skipped entirely, so PDFs that draw
  // their text via a Form XObject rendered in the viewer but came up empty in the
  // editor.
  // Transform a /BBox ([llx lly urx ury], possibly a string) by a matrix and
  // return the axis-aligned bounding rect in page space {x0,y0,x1,y1} (PDF
  // bottom-up coords). Returns null if the BBox can't be parsed.
  _bboxToPageClip(bboxVal, m) {
    let nums = null;
    if (Array.isArray(bboxVal) && bboxVal.length >= 4) nums = bboxVal.slice(0, 4).map(Number);
    else if (typeof bboxVal === 'string') {
      const parsed = (bboxVal.match(/-?\d*\.?\d+/g) || []).map(Number);
      if (parsed.length >= 4) nums = parsed.slice(0, 4);
    }
    if (!nums || nums.some((n) => !Number.isFinite(n))) return null;
    const [llx, lly, urx, ury] = nums;
    const corners = [[llx, lly], [urx, lly], [urx, ury], [llx, ury]];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [px, py] of corners) {
      const X = m[0] * px + m[2] * py + m[4];
      const Y = m[1] * px + m[3] * py + m[5];
      if (X < x0) x0 = X; if (X > x1) x1 = X;
      if (Y < y0) y0 = Y; if (Y > y1) y1 = Y;
    }
    if (!Number.isFinite(x0) || !Number.isFinite(y0)) return null;
    return { x0, y0, x1, y1 };
  }

  _intersectClipRects(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const x0 = Math.max(a.x0, b.x0), y0 = Math.max(a.y0, b.y0);
    const x1 = Math.min(a.x1, b.x1), y1 = Math.min(a.y1, b.y1);
    if (x1 <= x0 || y1 <= y0) return { x0, y0, x1: x0, y1: y0 }; // empty
    return { x0, y0, x1, y1 };
  }

  async addXObjectToModel(xobjName, ctm, resources, pageWidth, pageHeight, out, depth) {
    const entry = await this.lookupXObjectEntry(resources, xobjName);
    if (!entry || !entry.dict) return;
    const subtype = this._normalizeType(entry.dict.Subtype || entry.dict['/Subtype']);
    if (subtype === 'Image') {
      await this.addImageToPDFMaker(xobjName, ctm, resources, pageHeight, out && out.clipRect, out && out.textClipActive);
      return;
    }
    // Form XObject (Subtype /Form, or a content-stream XObject with no subtype).
    if (depth >= 12) return; // guard against pathological nesting / reference cycles
    await this.addFormXObjectToModel(entry.obj, entry.dict, ctm, resources, pageWidth, pageHeight, out, depth);
  }

  // Recurse into a Form XObject's content stream, composing the current CTM with
  // the form's /Matrix and using the form's /Resources (falling back to the
  // parent's). Fragments are appended into `out` (shared with the page stream).
  async addFormXObjectToModel(formObj, formDict, ctm, parentResources, pageWidth, pageHeight, out, depth) {
    let content;
    try { content = await this.writer.decodeStream(formObj); } catch (_) { return; }
    if (!content || !content.length) return;
    // Resolve the form's /Resources the same robust way as page resources: the
    // dict parser silently drops sibling sections (e.g. /XObject) when a nested
    // sub-dict (/ColorSpace, /ExtGState, /Font) precedes them, so supplement any
    // missing section from a balanced-brace raw scan of the form object. Without
    // this, an image drawn inside the form (its /XObject dropped) never resolves
    // and is lost in edit mode while the form's text extracts fine.
    let formResources = this._resolveValueToDict(formDict.Resources || formDict['/Resources']) || {};
    const rawFallback = this._extractResourcesFromPageRaw(formObj);
    if (rawFallback) {
      formResources = this._mergeResourceFallback(formResources, rawFallback);
    }
    if (!Object.keys(formResources).length) formResources = parentResources || {};
    const parseMatrix = (v) => {
      if (Array.isArray(v) && v.length >= 6) return v.slice(0, 6).map(Number);
      if (typeof v === 'string') {
        const nums = (v.match(/-?\d*\.?\d+/g) || []).map(Number);
        if (nums.length >= 6) return nums.slice(0, 6);
      }
      return null;
    };
    const matrix = parseMatrix(formDict.Matrix || formDict['/Matrix']) || [1, 0, 0, 1, 0, 0];
    const composed = this.multiplyMatrices(ctm, matrix);
    // A Form XObject implicitly clips its content to its /BBox (PDF 8.10.1).
    // Content (notably an image) drawn larger than the BBox is cropped to it in
    // the viewer; edit mode must honour the same clip or the image renders
    // oversized and covers the page. Compute the BBox as an axis-aligned rect in
    // page (model) space and intersect it with any clip inherited from a parent
    // form, then hand it down so addImageToPDFMaker can crop to it.
    const bboxClip = this._bboxToPageClip(formDict.BBox || formDict['/BBox'], composed);
    const clipRect = this._intersectClipRects(out.clipRect, bboxClip);
    let formFontCache = null;
    try { formFontCache = await this.buildFontCache(formResources); } catch (_) { /* fall back to inline */ }
    await this.parseAndMeasure(content, formResources, pageWidth, pageHeight, formFontCache, {
      textFragments: out.textFragments,
      tableSegments: out.tableSegments,
      tableCellRects: out.tableCellRects,
      startTransform: composed,
      clipRect: clipRect,
      sourceStreams: out.sourceStreams,
      streamId: 'xobject:' + (formObj && Number.isFinite(formObj.num) ? (formObj.num + ' ' + (formObj.gen || 0)) : ('depth' + (depth + 1))),
      depth: depth + 1
    });
  }

  /**
   * Add image element to PDFMaker
   */
  async addImageToPDFMaker(xobjName, ctm, resources, pageHeight, clipRect, textClipActive) {
    const xobjectEntry = await this.lookupXObjectEntry(resources, xobjName);
    if (!xobjectEntry || !xobjectEntry.dict) return;
    const xobject = xobjectEntry.dict;

    // Check if it's an image
    const subtype = xobject.Subtype || xobject['/Subtype'];
    if (subtype !== 'Image' && subtype !== '/Image') {
      console.log(`[PDFToMaker] XObject ${xobjName} is not an image (${subtype})`);
      return;
    }

    // Extract dimensions and position from CTM
    const [a, b, c, d, e, f] = ctm;

    // In PDF, images are drawn in unit square and transformed by CTM
    let width = Math.abs(a);
    let height = Math.abs(d);
    let x = e;
    let y = f;
    const rotation = Math.atan2(b, a) * (180 / Math.PI);

    // Honour the clip (e.g. a Form XObject /BBox): an image drawn larger than
    // the clip is cropped to it by the viewer; without this it renders oversized
    // in edit mode and covers the page. Compute the visible sub-rectangle and,
    // if it's smaller than the image, crop the bitmap to match and reposition.
    let cropFrac = null;
    if (clipRect && Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6) {
      const ph = Number(pageHeight) || 0;
      // image rect in display (top-left) space
      const imgL = x, imgR = x + width, imgT = ph - (y + height), imgB = ph - y;
      // clip rect in display space (clipRect is PDF bottom-up)
      const clL = clipRect.x0, clR = clipRect.x1, clT = ph - clipRect.y1, clB = ph - clipRect.y0;
      const vL = Math.max(imgL, clL), vR = Math.min(imgR, clR);
      const vT = Math.max(imgT, clT), vB = Math.min(imgB, clB);
      if (vR - vL <= 0.5 || vB - vT <= 0.5) {
        console.log(`[PDFToMaker] Image ${xobjName} fully clipped out — skipped`);
        return;
      }
      const EPS = 0.75;
      if (imgL < clL - EPS || imgR > clR + EPS || imgT < clT - EPS || imgB > clB + EPS) {
        cropFrac = {
          left: (vL - imgL) / width,
          top: (vT - imgT) / height,
          width: (vR - vL) / width,
          height: (vB - vT) / height
        };
        // reposition/resize to the visible rect (display → PDF bottom-up)
        x = vL; width = vR - vL; height = vB - vT; y = ph - vB;
      }
    }

    let imageUrl = await this._decodeImageXObjectViaExistingRenderer(xobjName, xobjectEntry.dict, resources, Math.abs(a), Math.abs(d));
    if (!imageUrl) {
      imageUrl = await this._buildImageUrlFromXObject(xobjectEntry.obj, xobjectEntry.dict);
    }
    if (imageUrl) {
      if (cropFrac) {
        const cropped = await this._cropImageUrl(imageUrl, cropFrac);
        if (cropped) imageUrl = cropped;
      }
      const imageElement = this.pdfMaker.addImageElement(imageUrl, x, y, width, height, { rotation });
      if (imageElement) {
        imageElement.imageUrl = imageUrl;
        imageElement.sourceXObject = xobjName;
        // Drawn as the paint target of an invisible text clip (Tr 4-7): its
        // pixels only show THROUGH the glyph shapes. We already import those
        // glyphs as editable text, so on a full rebuild (where the clip is gone)
        // this image would flood the page opaque (black block). Flag it so the
        // save can drop it — the editable text carries the same visual.
        if (textClipActive) imageElement.__textClipLayer = true;
      }
      console.log(`[PDFToMaker] Imported image ${xobjName} at (${x.toFixed(1)}, ${y.toFixed(1)}) ${width.toFixed(1)}x${height.toFixed(1)}${cropFrac ? ' (clipped)' : ''}`);
      return;
    }

    console.log(`[PDFToMaker] Image ${xobjName} at (${x}, ${y}) ${width}x${height} - unsupported encoding, using placeholder`);
    this.pdfMaker.addRectangle(x, y, width, height, {
      strokeColor: [0.6, 0.6, 0.6],
      lineWidth: 1.25
    });
  }

  _detectImageMimeType(bytes, filterToken) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
    const f = String(filterToken || '');
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) return 'image/jpeg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return 'image/png';
    if (bytes.length >= 12 &&
        bytes[4] === 0x6A && bytes[5] === 0x50 && bytes[6] === 0x20 && bytes[7] === 0x20) return 'image/jp2';
    if (/JPXDecode/.test(f)) return 'image/jp2';
    if (/DCTDecode/.test(f)) return 'image/jpeg';
    return null;
  }

  // Crop a (blob/data) image URL to a sub-rectangle expressed as fractions of
  // the full image {left,top,width,height} in 0..1, returning a new object URL.
  // Used to apply a Form XObject /BBox clip to an oversized image so edit mode
  // shows the same cropped region the viewer does.
  async _cropImageUrl(url, frac) {
    if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
    try {
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = url;
      });
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
      if (!iw || !ih) return null;
      const sx = Math.max(0, Math.round(frac.left * iw));
      const sy = Math.max(0, Math.round(frac.top * ih));
      const sw = Math.max(1, Math.min(iw - sx, Math.round(frac.width * iw)));
      const sh = Math.max(1, Math.min(ih - sy, Math.round(frac.height * ih)));
      const canvas = document.createElement('canvas');
      canvas.width = sw; canvas.height = sh;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return null;
      return URL.createObjectURL(blob);
    } catch (err) {
      console.warn('[PDFToMaker] image crop failed:', err && err.message);
      return null;
    }
  }

  async _buildImageUrlFromXObject(xobjObj, xobjDict) {
    if (!xobjObj || !xobjObj.stream || !this.writer) return null;
    const filterToken = String(xobjDict['/Filter'] || xobjDict.Filter || '');
    const toBytes = (s) => {
      if (s instanceof Uint8Array) return s;
      if (typeof s === 'string') { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xFF; return u; }
      return null;
    };
    let bytes = null;
    // A DCT/JPX stream is already a self-contained JPEG/JP2 file — decodeStream
    // can't inflate it (returns empty), so use the RAW stream bytes and let the
    // browser decode the image directly. This is the fallback when the full
    // renderer (which applies /Decode + colour space) couldn't; for the common
    // /Separation /Black + /Decode[1 0] case the raw luminance is already correct.
    if (/DCTDecode|JPXDecode/.test(filterToken)) bytes = toBytes(xobjObj.stream);
    if ((!bytes || bytes.length === 0) && typeof this.writer.decodeStream === 'function') {
      const decoded = await this.writer.decodeStream(xobjObj);
      if (decoded instanceof Uint8Array && decoded.length) bytes = decoded;
    }
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
    const mimeType = this._detectImageMimeType(bytes, filterToken);
    if (!mimeType) return null;
    if (typeof URL === 'undefined' || typeof Blob === 'undefined') return null;
    try {
      return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
    } catch (err) {
      console.warn('[PDFToMaker] Failed to build blob URL for image XObject:', err);
      return null;
    }
  }

  _buildImageRenderObjectMap(nativeObjects) {
    const out = new Map();
    if (!(nativeObjects instanceof Map)) return out;
    for (const [key, obj] of nativeObjects.entries()) {
      if (!obj) continue;
      const dictStr = (typeof obj.dictStr === 'string' && obj.dictStr) ||
                      (typeof obj.raw === 'string' && this._extractTopLevelDictText(obj.raw)) ||
                      '';
      const rawStr = (typeof obj.raw === 'string' && obj.raw) ||
                     (typeof obj.dictStr === 'string' && obj.dictStr) ||
                     (typeof obj.dict === 'string' && obj.dict) ||
                     '';
      const keyParts = String(key).split(/\s+/);
      const objNum = Number.isFinite(obj.num) ? obj.num : parseInt(keyParts[0], 10);
      const objGen = Number.isFinite(obj.gen) ? obj.gen : (parseInt(keyParts[1], 10) || 0);
      const normalized = {
        // Preserve the object identity so the image renderer's on-demand stream
        // decoder (extractAndDecodeStream) can locate this object by xref offset
        // and inflate it. Without num/gen it bails and any compressed stream —
        // e.g. a Flate/LZW /Indexed lookup palette — resolves to empty bytes,
        // which makes the image paint solid black in edit mode.
        num: objNum,
        gen: objGen,
        dict: dictStr,
        raw: rawStr,
        stream: obj.stream || null,
        decoded: obj.decoded || null,
        _fileStreamBytes: (obj.stream instanceof Uint8Array) ? obj.stream.slice(0) : null,
        _decodedBytes: (obj.decoded instanceof Uint8Array) ? obj.decoded.slice(0) : null
      };
      // Unfiltered stream objects (e.g. a raw /Indexed lookup palette) carry their
      // final bytes directly in obj.stream; the writer never runs a decode pass on
      // them, so obj.decoded is null. Expose those raw bytes as _decodedBytes so the
      // colour-space resolver can read the palette without a redundant decode.
      if (!normalized._decodedBytes && (obj.stream instanceof Uint8Array) && !/\/Filter\b/.test(dictStr)) {
        normalized._decodedBytes = obj.stream.slice(0);
      }
      out.set(key, normalized);
      const n = parseInt(keyParts[0], 10);
      if (Number.isFinite(n) && !out.has(n)) out.set(n, normalized);
    }
    return out;
  }

  _extractTopLevelDictText(rawText) {
    if (typeof rawText !== 'string') return '';
    const start = rawText.indexOf('<<');
    if (start < 0) return '';
    let depth = 0;
    for (let i = start; i < rawText.length - 1; i++) {
      if (rawText[i] === '<' && rawText[i + 1] === '<') {
        depth++;
        i++;
        continue;
      }
      if (rawText[i] === '>' && rawText[i + 1] === '>') {
        depth--;
        i++;
        if (depth === 0) {
          return rawText.slice(start, i + 1);
        }
      }
    }
    return '';
  }

  async _decodeImageXObjectViaExistingRenderer(xobjName, xobjDict, resources, width, height) {
    if (typeof window === 'undefined') return null;
    if (typeof window.preparePageImageResources !== 'function') return null;
    if (!xobjName || !this.writer || !(this.writer.objects instanceof Map)) return null;

    // Rasterize at the image's NATIVE pixel resolution, not the on-page display
    // size (CTM points). The overlay <img> is then CSS-scaled to the display
    // size, so a high-res image shown small stays crisp. Sizing the canvas to
    // the display size (the old behaviour) baked the downscale in and made
    // images look extremely pixelated in edit mode. Cap the longest side so
    // giant scans don't blow up memory.
    const nativeW = Number(xobjDict.Width || xobjDict['/Width']) || 0;
    const nativeH = Number(xobjDict.Height || xobjDict['/Height']) || 0;
    const MAX_SIDE = 4096;
    let drawW = nativeW > 0 ? nativeW : Math.max(1, Math.round(Number(width) || 1));
    let drawH = nativeH > 0 ? nativeH : Math.max(1, Math.round(Number(height) || 1));
    if (drawW > MAX_SIDE || drawH > MAX_SIDE) {
      const s = MAX_SIDE / Math.max(drawW, drawH);
      drawW = Math.max(1, Math.round(drawW * s));
      drawH = Math.max(1, Math.round(drawH * s));
    } else {
      drawW = Math.max(1, Math.round(drawW));
      drawH = Math.max(1, Math.round(drawH));
    }
    const canvas = document.createElement('canvas');
    canvas.width = drawW;
    canvas.height = drawH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const pageObj = this._activePageObj;
    const pageDict = pageObj ? (pageObj.raw || pageObj.dictStr || '') : '';
    const resourcesDict = this._resolveResourcesDictString(pageObj, resources, xobjName);
    const objects = this._buildImageRenderObjectMap(this.writer.objects);
    const pageData = {
      content: '',
      pageDict,
      resources: resourcesDict || pageDict,
      resourceStack: resourcesDict ? [resourcesDict, pageDict] : [pageDict],
      objects,
      width: this._activePageWidth || drawW,
      height: this._activePageHeight || drawH,
      pageIndex: this._activePageIndex || 0,
      fileBytes: this.writer.original,
      fontCache: new Map()
    };

    const restoreLoader = (typeof window.__pdfGetObjectByKey === 'function')
      ? window.__pdfGetObjectByKey
      : null;
    try {
      window.__pdfGetObjectByKey = (ref) => {
        const key = String(ref || '').trim();
        const direct = objects.get(key);
        if (direct) return Promise.resolve(direct);
        const first = parseInt(key.split(/\s+/)[0], 10);
        if (Number.isFinite(first)) {
          const byNum = objects.get(first);
          if (byNum) return Promise.resolve(byNum);
        }
        return Promise.resolve(null);
      };
      const helper = await window.preparePageImageResources(pageData, ctx);
      if (!helper || typeof helper.drawXObject !== 'function') return null;
      ctx.save();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // The page painter applies PDF image-space's Y flip before drawing to a
      // canvas. Image elements are later painted directly by DOM/PDFMaker, so
      // neutralize that display flip while extracting their reusable pixels.
      await helper.drawXObject(String(xobjName), ctx, [canvas.width, 0, 0, -canvas.height, 0, canvas.height], null);
      ctx.restore();
      if (this._isCanvasLikelyBlank(canvas)) {
        return null;
      }
      return canvas.toDataURL('image/png');
    } catch (err) {
      console.warn('[PDFToMaker] Existing image renderer decode failed for', xobjName, err);
      return null;
    } finally {
      if (restoreLoader) window.__pdfGetObjectByKey = restoreLoader;
      else delete window.__pdfGetObjectByKey;
    }
  }

  _isCanvasLikelyBlank(canvas) {
    if (!canvas || typeof canvas.getContext !== 'function') return true;
    const ctx = canvas.getContext('2d');
    if (!ctx) return true;
    const w = Math.max(1, canvas.width | 0);
    const h = Math.max(1, canvas.height | 0);
    const data = ctx.getImageData(0, 0, w, h).data;
    let nonTransparent = 0;
    let nonWhite = 0;
    const step = Math.max(4, Math.floor((w * h) / 10000)) * 4;
    for (let i = 0; i < data.length; i += step) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a > 2) nonTransparent++;
      if (a > 2 && (r < 250 || g < 250 || b < 250)) nonWhite++;
      if (nonWhite > 8) return false;
    }
    if (nonTransparent === 0) return true;
    return nonWhite === 0;
  }

  /**
   * Get PDFMaker instance (for editing and saving)
   */
  getPDFMaker() {
    return this.pdfMaker;
  }

  /**
   * Generate PDF from PDFMaker
   */
  async generatePDF() {
    const generator = new PDFGenerator();
    return await generator.generate(this.pdfMaker);
  }

  // =========================================================================
  // Helper methods
  // =========================================================================

  multiplyMatrices(m1, m2) {
    const [a1, b1, c1, d1, e1, f1] = m1;
    const [a2, b2, c2, d2, e2, f2] = m2;
    return [
      a1 * a2 + c1 * b2,
      b1 * a2 + d1 * b2,
      a1 * c2 + c1 * d2,
      b1 * c2 + d1 * d2,
      a1 * e2 + c1 * f2 + e1,
      b1 * e2 + d1 * f2 + f1
    ];
  }

  tokenizeWithOffsets(content, rawBytes) {
    if (typeof window !== 'undefined' && typeof window.tokenize === 'function') {
      try {
        const tokens = window.tokenize(content, rawBytes, true);
        if (Array.isArray(tokens)) return tokens;
      } catch (err) {
        console.warn('[PDFToMaker] Offset tokenizer failed; falling back to legacy tokenizer:', err && err.message ? err.message : err);
      }
    }
    return this.tokenize(content);
  }

  _tokenValue(token) {
    if (token && typeof token === 'object' && !Array.isArray(token)) {
      if (token.type === 'number') return token.value;
      if (token.type === 'operator') return token.value;
      if (token.type === 'name') return token.value && token.value[0] === '/' ? token.value : '/' + token.value;
      if (token.type === 'array') return Array.isArray(token.value) ? token.value.map((t) => this._tokenValue(t)) : [];
      if (token.type === 'string') return String(token.value || '');
      if (token.type === 'hexstring' && token.bytes instanceof Uint8Array) {
        let hex = '<';
        for (let i = 0; i < token.bytes.length; i++) hex += token.bytes[i].toString(16).padStart(2, '0');
        return hex + '>';
      }
    }
    return token;
  }

  _isOperatorToken(token) {
    if (token && typeof token === 'object' && !Array.isArray(token)) {
      return token.type === 'operator' && /^[A-Za-z'\"*]+$/.test(String(token.value || ''));
    }
    return typeof token === 'string' && /^[A-Za-z'\"*]+$/.test(token);
  }

  _isOperandToken(token) {
    if (token && typeof token === 'object' && !Array.isArray(token)) {
      return token.type !== 'operator';
    }
    return typeof token === 'number' ||
      Array.isArray(token) ||
      (typeof token === 'string' && !/^[A-Za-z'\"*]+$/.test(token));
  }

  _sourceRangeForShowOperator(rawOperands, operatorToken, streamId) {
    if (!operatorToken || typeof operatorToken !== 'object') return null;
    if (!Number.isFinite(operatorToken.start) || !Number.isFinite(operatorToken.end)) return null;
    const first = rawOperands && rawOperands.length ? rawOperands[0] : null;
    const operandStart = first && Number.isFinite(first.start) ? first.start : operatorToken.start;
    return {
      stream: streamId || 'page',
      operandStart,
      opStart: operatorToken.start,
      opEnd: operatorToken.end
    };
  }

  _mergeSourceRanges(a, b) {
    if (!a && !b) return undefined;
    if (!a || !b) return null;
    if (a.stream !== b.stream) return null;
    const operandStart = Math.min(a.operandStart, b.operandStart);
    const opStart = Math.min(a.opStart, b.opStart);
    const opEnd = Math.max(a.opEnd, b.opEnd);
    if (![operandStart, opStart, opEnd].every(Number.isFinite)) return null;
    return { stream: a.stream, operandStart, opStart, opEnd };
  }

  tokenize(content) {
    const tokens = [];
    let i = 0;
    const MAX_TOKENS = 2000000; // safety guard for malformed/binary streams

    while (i < content.length) {
      if (tokens.length >= MAX_TOKENS) {
        console.warn('[PDFToMaker] Token limit reached; truncating malformed content stream');
        break;
      }

      // Skip whitespace
      while (i < content.length && /\s/.test(content[i])) i++;
      if (i >= content.length) break;

      const char = content[i];

      // Literal string (...)
      if (char === '(') {
        let depth = 1;
        let j = i + 1;
        let escaped = false;
        while (j < content.length && depth > 0) {
          if (escaped) {
            escaped = false;
          } else if (content[j] === '\\') {
            escaped = true;
          } else if (content[j] === '(') {
            depth++;
          } else if (content[j] === ')') {
            depth--;
          }
          j++;
        }
        tokens.push(content.substring(i, j));
        i = j;
        continue;
      }

      // Hex string <...>
      if (char === '<' && content[i + 1] !== '<') {
        const j = content.indexOf('>', i);
        if (j !== -1) {
          tokens.push(content.substring(i, j + 1));
          i = j + 1;
          continue;
        }
      }

      // Array [...]
      if (char === '[') {
        let depth = 1;
        let j = i + 1;
        while (j < content.length && depth > 0) {
          const cj = content[j];
          // Skip over literal/hex strings so brackets INSIDE a string (e.g. a TJ
          // that shows the glyph "[" as the string "([)") don't get counted as
          // array nesting. Without this, such a bracket inflates the depth and the
          // array "end" runs past its real "]", swallowing the following operators
          // — which silently drops all text after a math expression like
          // "(ℚ; ℝ; 𝒫(M))" whose blackboard glyphs are encoded at code 0x5B "[".
          if (cj === '(') {
            let pdepth = 1; let esc = false; j++;
            while (j < content.length && pdepth > 0) {
              const c = content[j];
              if (esc) esc = false;
              else if (c === '\\') esc = true;
              else if (c === '(') pdepth++;
              else if (c === ')') pdepth--;
              j++;
            }
            continue;
          }
          if (cj === '<') {
            const end = content.indexOf('>', j);
            j = end === -1 ? content.length : end + 1;
            continue;
          }
          if (cj === '[') depth++;
          else if (cj === ']') depth--;
          j++;
        }
        const arrayContent = content.substring(i + 1, j - 1);
        const arrayTokens = this.tokenize(arrayContent);
        tokens.push(arrayTokens);
        i = j;
        continue;
      }

      // Name /Name
      if (char === '/') {
        let j = i + 1;
        while (j < content.length && !/[\s\[\]<>()\/]/.test(content[j])) {
          j++;
        }
        tokens.push(content.substring(i, j));
        i = j;
        continue;
      }

      // Number or operator
      let j = i;
      while (j < content.length && !/[\s\[\]<>()\/]/.test(content[j])) {
        j++;
      }

      // Prevent infinite loops on malformed/binary content where no token chars are consumed.
      if (j === i) {
        i++;
        continue;
      }
      const token = content.substring(i, j);

      if (token === 'BI') {
        // Inline image: "BI <dict> ID <raw binary> EI". The binary payload is
        // not tokenizable — an unbalanced '(' byte inside it makes the
        // literal-string scanner swallow the rest of the stream as one giant
        // token, dropping every later text operator on the page. Skip the
        // whole block (whitespace-delimited "EI" heuristic, as used by most
        // parsers).
        const idIdx = content.indexOf('ID', j);
        let end = -1;
        if (idIdx >= 0) {
          let k = idIdx + 2;
          if (k < content.length && /\s/.test(content[k])) k++;
          while (k < content.length) {
            const eiIdx = content.indexOf('EI', k);
            if (eiIdx < 0) break;
            const before = eiIdx > 0 ? content[eiIdx - 1] : ' ';
            const after = eiIdx + 2 < content.length ? content[eiIdx + 2] : ' ';
            if (/\s/.test(before) && (/[\s\/\[<(]/.test(after) || eiIdx + 2 >= content.length)) {
              end = eiIdx + 2;
              break;
            }
            k = eiIdx + 2;
          }
        }
        if (end > 0) {
          i = end;
          continue;
        }
        // No terminator found — stop rather than emit binary garbage tokens.
        console.warn('[PDFToMaker] Inline image without EI terminator; truncating parse');
        break;
      }

      // Try parse as number
      const num = parseFloat(token);
      if (!isNaN(num) && isFinite(num)) {
        tokens.push(num);
      } else {
        tokens.push(token);
      }

      i = j;
    }

    return tokens;
  }

  _extractName(token) {
    if (typeof token === 'string') {
      return token.startsWith('/') ? token.substring(1) : token;
    }
    return '';
  }

  _extractString(token, fontInfo = null, fontName = null) {
    if (token && typeof token === 'object' && !Array.isArray(token)) {
      if (token.type === 'hexstring' && token.bytes instanceof Uint8Array) {
        return this._decodeStringBytes(token.bytes, fontInfo, fontName);
      }
      if (token.type === 'string') {
        const s = String(token.value || '');
        const bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) bytes[i] = this._byteForLiteralChar(s[i]);
        return this._decodeStringBytes(bytes, fontInfo, fontName);
      }
    }
    if (typeof token !== 'string') return '';

    // Literal string
    if (token.startsWith('(') && token.endsWith(')')) {
      const bytes = this._decodeLiteralStringToBytes(token.slice(1, -1));
      return this._decodeStringBytes(bytes, fontInfo, fontName);
    }

    // Hex string
    if (token.startsWith('<') && token.endsWith('>')) {
      const bytes = this._decodeHexToBytes(token.slice(1, -1));
      return this._decodeStringBytes(bytes, fontInfo, fontName);
    }

    return token;
  }

  _decodeLiteralStringToBytes(str) {
    const out = [];
    let i = 0;
    while (i < str.length) {
      if (str[i] === '\\') {
        i++;
        if (i >= str.length) break;
        const char = str[i];
        switch (char) {
          case 'n': out.push(0x0A); break;
          case 'r': out.push(0x0D); break;
          case 't': out.push(0x09); break;
          case 'b': out.push(0x08); break;
          case 'f': out.push(0x0C); break;
          case '(': out.push(0x28); break;
          case ')': out.push(0x29); break;
          case '\\': out.push(0x5C); break;
          case '\n':
          case '\r':
            if (char === '\r' && i + 1 < str.length && str[i + 1] === '\n') i++;
            break;
          default:
            if (char >= '0' && char <= '7') {
              let octal = char;
              if (i + 1 < str.length && str[i + 1] >= '0' && str[i + 1] <= '7') {
                octal += str[++i];
                if (i + 1 < str.length && str[i + 1] >= '0' && str[i + 1] <= '7') {
                  octal += str[++i];
                }
              }
              out.push(parseInt(octal, 8) & 0xFF);
            } else {
              out.push(this._byteForLiteralChar(char));
            }
        }
        i++;
      } else {
        out.push(this._byteForLiteralChar(str[i]));
        i++;
      }
    }
    return new Uint8Array(out);
  }

  // The content-stream tokenizer decodes octal escapes / high bytes to Unicode
  // using windows-1252 (e.g. \227 -> U+2014 em-dash). A blunt `code & 0xFF`
  // then truncates those multi-byte chars to a stray control byte (0x2014 ->
  // 0x14), silently dropping the glyph. Map such cp1252 punctuation back to its
  // original single byte so the downstream byte/encoding pipeline (and width
  // measurement) sees the real code (0x80-0x9F range).
  _byteForLiteralChar(ch) {
    const code = ch.charCodeAt(0);
    if (code <= 0xFF) return code & 0xFF;
    const table = PDFToMakerConverter._cp1252ReverseHighMap || (PDFToMakerConverter._cp1252ReverseHighMap = {
      0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85,
      0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A,
      0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
      0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
      0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C,
      0x017E: 0x9E, 0x0178: 0x9F
    });
    if (Object.prototype.hasOwnProperty.call(table, code)) return table[code];
    return code & 0xFF;
  }

  _decodeHexToBytes(hex) {
    const clean = String(hex || '').replace(/[^0-9A-Fa-f]/g, '');
    const padded = clean.length % 2 ? (clean + '0') : clean;
    const out = [];
    for (let i = 0; i < padded.length; i += 2) {
      const byte = parseInt(padded.substr(i, 2), 16);
      if (!isNaN(byte)) out.push(byte & 0xFF);
    }
    return new Uint8Array(out);
  }

  _decodeHexString(hex) {
    const bytes = this._decodeHexToBytes(hex);
    let result = '';
    for (let i = 0; i < bytes.length; i++) {
      result += String.fromCharCode(bytes[i]);
    }
    return result;
  }

  _decodeStringBytes(bytes, fontInfo = null, fontName = null) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return '';

    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      let out = '';
      for (let i = 2; i + 1 < bytes.length; i += 2) {
        const code = (bytes[i] << 8) | bytes[i + 1];
        if (code > 0) out += String.fromCharCode(code);
      }
      return out;
    }

    let bytesPerChar = Math.max(1, Number(fontInfo && fontInfo.bytesPerChar) || 1);
    if (bytesPerChar === 1 && bytes.length >= 2 && bytes.length % 2 === 0) {
      let hiZero = 0;
      let printableLo = 0;
      const pairs = bytes.length / 2;
      for (let i = 0; i < bytes.length; i += 2) {
        if (bytes[i] === 0) hiZero++;
        if (bytes[i + 1] >= 0x20 && bytes[i + 1] <= 0x7E) printableLo++;
      }
      if (hiZero / pairs > 0.6 && (printableLo / pairs > 0.2 || pairs === 1)) {
        // Heuristic: UTF-16BE text without BOM (common in some PDFs).
        bytesPerChar = 2;
      }
    }
    let out = '';

    const useCmap = !!(fontInfo && fontInfo.cmapCodespace);
    if (bytesPerChar > 1 || useCmap) {
      for (let i = 0; i < bytes.length; ) {
        const step = useCmap ? this._cmapCodeLengthAt(bytes, i, fontInfo) : bytesPerChar;
        if (i + step > bytes.length) break;
        let code = 0;
        for (let j = 0; j < step; j++) {
          code = (code << 8) | bytes[i + j];
        }
        const i0 = i;
        i += step;
        const mapped = this._mapCharCode(code, fontInfo, fontName);
        // A ToUnicode entry mapping a code to <0000> (or empty) yields '' — the
        // PDF deliberately says this code carries no text (notdef/hidden glyph).
        // Honour it (emit nothing); only fall back when the code is truly
        // unmapped (mapped === null). The old `if (mapped)` conflated the two and
        // injected a spurious fallback char for intentionally-empty mappings.
        if (mapped != null) out += mapped;
        else if (step === 2 && bytes[i0] === 0x00) {
          const low = bytes[i0 + 1];
          if (low === 0x03) out += ' ';
          else if (low >= 0x20 && low <= 0x7E) out += String.fromCharCode(low);
          else if (low > 0) out += ' ';
        } else if (code > 0 && code <= 0x10FFFF) out += String.fromCodePoint(code);
      }
      return out;
    }

    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i];
      const mapped = this._mapCharCode(code, fontInfo, fontName);
      // '' = deliberate empty ToUnicode mapping (emit nothing); null = unmapped
      // (fall back to the raw byte). Don't conflate them via `mapped || ...`.
      out += (mapped != null) ? mapped : String.fromCharCode(code);
    }
    return out;
  }

  // Recover the single character a composite font's embedded cmap draws for a
  // char code (CID -> GID -> Unicode), normalized out of Arabic presentation
  // forms to its base letter. Returns null when unavailable.
  _recoverEmbeddedCmapChar(code, fontInfo) {
    if (!(fontInfo && fontInfo.isComposite && fontInfo.cidToUnicodeMap)) return null;
    let cid = code;
    if (fontInfo.cmapLookupCid) {
      const mappedCid = fontInfo.cmapLookupCid(code);
      if (mappedCid != null) cid = mappedCid;
    }
    if (Object.prototype.hasOwnProperty.call(fontInfo.cidToUnicodeMap, cid)) {
      const recovered = fontInfo.cidToUnicodeMap[cid];
      if (typeof recovered === 'string' && recovered.length) return recovered;
    }
    return null;
  }

  _mapCharCode(code, fontInfo = null, fontName = null) {
    const isPresentationForm = (cp) =>
      (cp >= 0xFB50 && cp <= 0xFDFF) || (cp >= 0xFE70 && cp <= 0xFEFF);
    const scriptOf = (cp) => {
      if ((cp >= 0x0600 && cp <= 0x06FF) || (cp >= 0x0750 && cp <= 0x077F) || isPresentationForm(cp)) return 'arabic';
      if ((cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A) || (cp >= 0xC0 && cp <= 0x024F)) return 'latin';
      return 'other';
    };
    const dominantScript = (s) => {
      let a = 0, l = 0;
      for (const ch of s) { const sc = scriptOf(ch.codePointAt(0)); if (sc === 'arabic') a++; else if (sc === 'latin') l++; }
      return a > l ? 'arabic' : (l > a ? 'latin' : 'other');
    };

    if (fontInfo && fontInfo.toUnicodeMap && Object.prototype.hasOwnProperty.call(fontInfo.toUnicodeMap, code)) {
      const mapped = fontInfo.toUnicodeMap[code];
      if (typeof mapped === 'number') return String.fromCharCode(mapped);
      if (typeof mapped === 'string') {
        // Distrust a cross-script "word-dump" ToUnicode entry: some producers
        // stuff a whole word's logical text onto a single glyph (e.g. a Latin
        // 'h' glyph whose ToUnicode is an Arabic word + " h"). When the glyph's
        // own embedded cmap draws a character of a DIFFERENT script than the
        // bulk of the ToUnicode string, trust the cmap so the run isn't polluted
        // with a duplicated foreign word. (Same-script multi-char maps such as
        // ligatures "fi"/"ffi" are left untouched.)
        if (mapped.length > 1 && fontInfo.isComposite) {
          const cmapChar = this._recoverEmbeddedCmapChar(code, fontInfo);
          if (cmapChar) {
            const cs = scriptOf(cmapChar.codePointAt(0));
            const ds = dominantScript(mapped);
            if (cs !== 'other' && ds !== 'other' && cs !== ds) {
              return isPresentationForm(cmapChar.codePointAt(0)) ? cmapChar.normalize('NFKC') : cmapChar;
            }
          }
        }
        return mapped;
      }
    }

    // Composite (Type0/CID) font whose ToUnicode CMap is missing or omits this
    // code: the code is a CID, not Unicode, so the ASCII fallthrough below would
    // emit the raw CID byte (e.g. CID 0x24 -> "$"). Recover the real character
    // from the embedded font's own cmap instead (CID -> GID -> Unicode), which is
    // what the viewer draws glyphs from.
    if (fontInfo && fontInfo.isComposite && fontInfo.cidToUnicodeMap) {
      const recovered = this._recoverEmbeddedCmapChar(code, fontInfo);
      if (typeof recovered === 'string' && recovered.length) {
        const isArabicCombining = (cp) =>
          (cp >= 0x064B && cp <= 0x065F) || cp === 0x0670 || (cp >= 0x06D6 && cp <= 0x06ED);
        const cps = Array.from(recovered).map((ch) => ch.codePointAt(0));
        const hasPF = cps.some(isPresentationForm);
        // A shaping (presentation) form, or a lone Arabic combining mark with no
        // base letter, is a pure visual artifact of how the producer split the
        // run into glyphs. If the font HAS a ToUnicode CMap that simply omits
        // this CID, the logical text is carried by a neighbouring glyph's
        // (word-level) ToUnicode entry — emit nothing so the word isn't
        // duplicated/polluted. With no ToUnicode at all, keep the recovered text
        // but normalize shaping forms down to their base letters.
        const isShapingArtifact = hasPF || (cps.length > 0 && cps.every(isArabicCombining));
        if (isShapingArtifact) {
          if (fontInfo.toUnicodeMap) return '';
          return recovered.normalize('NFKC');
        }
        return recovered;
      }
    }

    if (fontInfo && fontInfo.encodingDifferences && Object.prototype.hasOwnProperty.call(fontInfo.encodingDifferences, code)) {
      const glyphName = fontInfo.encodingDifferences[code];
      if (glyphName && typeof window !== 'undefined' && typeof window.glyphNameToUnicode === 'function') {
        const unicode = window.glyphNameToUnicode(glyphName);
        if (unicode) return unicode;
      }
    }

    // Respect declared single-byte PDF encodings for fonts without ToUnicode maps.
    const encoded = this._decodeSingleByteWithFontEncoding(code, fontInfo);
    if (encoded) return encoded;

    // Built-in Symbol / ZapfDingbats / StandardEncoding fonts that carry no
    // ToUnicode CMap: map the code to real Unicode via the Annex D tables. Must
    // precede the ASCII fall-through below, since e.g. Symbol code 0x41 is the
    // glyph "Alpha" (U+0391), not "A". (Without this, edit mode showed ASCII
    // garbage for those fonts while the viewer drew the right glyphs.)
    const builtin = this._decodeWithBuiltinFontEncoding(code, fontInfo);
    if (builtin) return builtin;

    if (code >= 0x20 && code <= 0x7E) return String.fromCharCode(code);
    if (code > 0x7E && code <= 0xFF && fontInfo && fontInfo.bytesPerChar === 1) {
      // Codes 0x80-0x9F are C1 control characters in Latin-1 but printable
      // punctuation in windows-1252 (PDF's de-facto default when a simple font
      // declares no encoding): em-dash (0x97), en-dash (0x96), curly quotes,
      // bullet, ellipsis, etc. Plain String.fromCharCode would yield invisible
      // control chars and silently drop the glyph ("return—i.e." -> "returni.e.").
      // 0xA0-0xFF are identical in windows-1252 and Latin-1, so this only changes
      // the otherwise-broken C1 range.
      if (code >= 0x80 && code <= 0x9F) {
        const win = this._getSingleByteDecoder('windows-1252');
        if (win) {
          try {
            const t = win.decode(new Uint8Array([code & 0xFF]));
            if (t && t.length && t.charCodeAt(0) >= 0x20 && t !== '�') return t;
          } catch (_) { /* fall through */ }
        }
      }
      return String.fromCharCode(code);
    }
    return null;
  }

  // Build a CID -> Unicode map for a composite font from its embedded program's
  // own cmap (TrueType) so missing/incomplete ToUnicode CMaps don't leave edit
  // mode showing raw CID bytes. Returns a plain object keyed by character code.
  async _buildCidToUnicodeFromEmbedded(info, descendantFontObj) {
    const embedded = info && info.embeddedFont;
    if (!embedded || !(embedded.bytes instanceof Uint8Array) || embedded.bytes.length === 0) return null;
    if (typeof window === 'undefined' || typeof window.TTF !== 'function') return null;
    // Only TrueType programs expose a usable Unicode cmap here. CID-keyed CFF
    // names glyphs "cidNNNN" (no Unicode), so recovery isn't possible from them.
    if (embedded.type && !/truetype|opentype|sfnt/i.test(embedded.type)) return null;

    let ttf;
    try {
      const b = embedded.bytes;
      ttf = new window.TTF(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      ttf.parse();
    } catch (_) { return null; }
    if (ttf.isCFF || typeof ttf.cmap !== 'function' || ttf.isSymbolicFont) return null;
    const plat = ttf.cmapPlatform;
    const enc = ttf.cmapEncoding;
    const isUnicodeCmap = plat === 0 || (plat === 3 && (enc === 1 || enc === 10));
    if (!isUnicodeCmap) return null;

    // Invert the Unicode cmap: GID -> first code point that maps to it.
    const numGlyphs = Number.isFinite(ttf.numGlyphs) ? ttf.numGlyphs : 0xFFFF;
    const gidToUnicode = new Map();
    for (let cp = 0x20; cp <= 0xFFFF; cp++) {
      if (cp >= 0xE000 && cp <= 0xF8FF) continue; // skip Private Use Area
      const gid = ttf.cmap(cp);
      if (!Number.isFinite(gid) || gid <= 0 || gid >= numGlyphs) continue;
      if (!gidToUnicode.has(gid)) gidToUnicode.set(gid, String.fromCodePoint(cp));
      if (numGlyphs > 1 && gidToUnicode.size >= numGlyphs - 1) break;
    }
    if (!gidToUnicode.size) return null;

    // Resolve CID -> GID. Identity (the common Identity-H case) means CID == GID;
    // an explicit /CIDToGIDMap stream maps CID -> 2-byte GID.
    const cidGid = await this._resolveCidToGidMap(descendantFontObj);
    const out = Object.create(null);
    if (cidGid instanceof Uint8Array) {
      const count = cidGid.length >> 1;
      for (let cid = 0; cid < count; cid++) {
        const gid = (cidGid[cid * 2] << 8) | cidGid[cid * 2 + 1];
        const u = gidToUnicode.get(gid);
        if (u != null && out[cid] === undefined) out[cid] = u;
      }
    } else {
      // Identity: CID == GID.
      for (const [gid, u] of gidToUnicode) out[gid] = u;
    }
    return Object.keys(out).length ? out : null;
  }

  // Returns the descendant CIDFont's /CIDToGIDMap as a Uint8Array of big-endian
  // GIDs, or null when it is /Identity (or absent).
  async _resolveCidToGidMap(descendantFontObj) {
    if (!descendantFontObj) return null;
    const val = this._getObjectValue(descendantFontObj, 'CIDToGIDMap');
    if (!val) return null;
    if (typeof val === 'string' && /Identity/i.test(val)) return null;
    const obj = this._resolveObject(val);
    if (!obj || !obj.stream || !this.writer || typeof this.writer.decodeStream !== 'function') return null;
    try {
      const decoded = await this.writer.decodeStream(obj);
      return decoded instanceof Uint8Array && decoded.length ? decoded : null;
    } catch (_) { return null; }
  }

  // Decode via a built-in standard font encoding table (Symbol, ZapfDingbats,
  // StandardEncoding) when the font has no ToUnicode. Tables are code->Unicode
  // (see builtin-font-encodings.js). For StandardEncoding only the high range
  // (>=0x80) is overridden — it is where Standard genuinely differs from ASCII;
  // the ASCII range is left to default handling so fonts that merely declare
  // StandardEncoding for plain Latin text (0x27/0x60 as straight quotes) are
  // unchanged. Symbol/ZapfDingbats remap the whole range (0x41 -> Alpha, etc.).
  _decodeWithBuiltinFontEncoding(code, fontInfo) {
    if (!fontInfo || Number(fontInfo.bytesPerChar) !== 1) return null;
    if (!Number.isFinite(code) || code < 0 || code > 0xFF) return null;
    const table = fontInfo.builtinEncodingTable;
    if (!table) return null;
    if (fontInfo.builtinEncodingAsciiToo !== true && code < 0x80) return null;
    const cp = table[code];
    if (Number.isFinite(cp) && cp > 0) {
      try { return String.fromCodePoint(cp); } catch (_) { return null; }
    }
    return null;
  }

  // Pick the built-in encoding table for a simple font from its BaseFont name
  // (Symbol/ZapfDingbats use a built-in encoding, so there is no /Encoding name
  // to key on) or an explicit StandardEncoding. Returns null for everything else.
  _resolveBuiltinEncodingTable(info) {
    if (!info || info.isComposite || typeof window === 'undefined') {
      return { table: null, asciiToo: false };
    }
    const bare = String(info.baseFontName || info.importFontName || info.name || '')
      .replace(/^[A-Z]{6}\+/, ''); // strip subset prefix e.g. ABCDEF+Symbol
    if (/^Symbol(MT|PS|-?Regular)?$/i.test(bare) && window.SYMBOL_ENCODING_TO_UNICODE) {
      return { table: window.SYMBOL_ENCODING_TO_UNICODE, asciiToo: true };
    }
    if (/Dingbats$/i.test(bare) && window.ZAPF_DINGBATS_ENCODING_TO_UNICODE) {
      return { table: window.ZAPF_DINGBATS_ENCODING_TO_UNICODE, asciiToo: true };
    }
    if (/^StandardEncoding$/i.test(String(info.encodingName || '')) && window.STANDARD_ENCODING_TO_UNICODE) {
      return { table: window.STANDARD_ENCODING_TO_UNICODE, asciiToo: false };
    }
    // TeX math alphabets (no ToUnicode): CMSY = calligraphic capitals at A–Z,
    // MSBM/MSAM/BBM = blackboard-bold capitals at A–Z. asciiToo:true so the table
    // (capitals only) is consulted in the ASCII range while every unmapped code —
    // CMSY's symbols, digits, punctuation — still falls through unchanged.
    if (/(^|[^A-Za-z])(CMSY|cmsy)\d*$/.test(bare) && window.CM_CALLIGRAPHIC_TO_UNICODE) {
      return { table: window.CM_CALLIGRAPHIC_TO_UNICODE, asciiToo: true };
    }
    if (/(^|[^A-Za-z])(MSBM|msbm|MSAM|msam|BBM|bbm|Bbb)\w*$/.test(bare) && window.CM_BLACKBOARD_TO_UNICODE) {
      return { table: window.CM_BLACKBOARD_TO_UNICODE, asciiToo: true };
    }
    return { table: null, asciiToo: false };
  }

  _decodeSingleByteWithFontEncoding(code, fontInfo) {
    if (!Number.isFinite(code) || code < 0 || code > 0xFF) return null;
    if (!fontInfo || Number(fontInfo.bytesPerChar) !== 1) return null;
    const encodingName = String(fontInfo.encodingName || '').trim();
    if (!encodingName) return null;
    let label = '';
    if (/MacRoman/i.test(encodingName)) label = 'macintosh';
    else if (/WinAnsi/i.test(encodingName)) label = 'windows-1252';
    else if (/PDFDocEncoding/i.test(encodingName)) label = 'windows-1252';
    if (!label) return null;
    const decoder = this._getSingleByteDecoder(label);
    if (!decoder) return null;
    try {
      const text = decoder.decode(new Uint8Array([code & 0xFF]));
      return text && text.length ? text : null;
    } catch (_) {
      return null;
    }
  }

  _getSingleByteDecoder(label) {
    if (!label) return null;
    if (this._singleByteEncodingDecoders.has(label)) {
      return this._singleByteEncodingDecoders.get(label);
    }
    let decoder = null;
    try {
      decoder = new TextDecoder(label);
    } catch (_) {
      decoder = null;
    }
    this._singleByteEncodingDecoders.set(label, decoder);
    return decoder;
  }

  async buildFontCache(resources, pageObj = null) {
    const fontsDict = this._resolveValueToDict(resources.Font || resources['/Font']) || {};
    const cache = new Map();

    for (const [rawName, rawRef] of Object.entries(fontsDict)) {
      const fontName = this._extractName(rawName);
      const fontObj = this._resolveObject(rawRef);
      if (!fontObj) continue;
      const info = await this._buildFontInfo(fontObj, fontName);
      cache.set(fontName, info);
    }

    if (pageObj) {
      const resourcesRawToken = this._getInheritedPageRawValue(pageObj, 'Resources');
      let resourcesRaw = resourcesRawToken || '';
      if (typeof resourcesRaw === 'string' && /^\d+\s+\d+\s+R$/.test(resourcesRaw.trim())) {
        const resObj = this._resolveObject(resourcesRaw.trim());
        resourcesRaw = (resObj && (resObj.dictStr || resObj.raw)) ? (resObj.dictStr || resObj.raw) : '';
      }

      const fontContainer = this._extractRawDictValue(resourcesRaw, 'Font');
      const fontRefs = this._extractFontRefsFromContainer(fontContainer);
      for (const refInfo of fontRefs) {
        if (cache.has(refInfo.name)) continue;
        const fontObj = this._resolveObject(refInfo.refToken);
        if (!fontObj) continue;
        const info = await this._buildFontInfo(fontObj, refInfo.name);
        cache.set(refInfo.name, info);
      }
    }

    return cache;
  }

  _getInheritedPageRawValue(pageObj, keyName) {
    let current = pageObj;
    const visited = new Set();

    while (current) {
      const raw = current.dictStr || current.raw || '';
      const direct = this._extractRawDictValue(raw, keyName);
      if (direct !== undefined && direct !== null) {
        return direct;
      }

      const parentRef = this._extractRawDictValue(raw, 'Parent');
      const refs = this._extractRefs(parentRef);
      if (refs.length === 0) break;

      const parentKey = `${refs[0].ref} ${refs[0].gen || 0}`;
      if (visited.has(parentKey)) break;
      visited.add(parentKey);

      current = this._resolveObject(refs[0]);
    }

    return null;
  }

  _extractFontRefsFromContainer(fontContainer) {
    if (!fontContainer || typeof fontContainer !== 'string') return [];

    let container = fontContainer;
    if (/^\d+\s+\d+\s+R$/.test(container.trim())) {
      const obj = this._resolveObject(container.trim());
      container = (obj && (obj.dictStr || obj.raw)) ? (obj.dictStr || obj.raw) : '';
    }

    const out = [];
    const re = /\/([A-Za-z0-9_.+\-]+)\s+(\d+)\s+(\d+)\s+R/g;
    let m;
    while ((m = re.exec(container)) !== null) {
      out.push({
        name: m[1],
        refToken: `${m[2]} ${m[3]} R`
      });
    }
    return out;
  }

  async _buildFontInfo(fontObj, fontName) {
    const cacheKey = `${fontObj.num || 'x'} ${fontObj.gen || 0} ${fontName || ''}`;
    if (this._fontInfoCache.has(cacheKey)) return this._fontInfoCache.get(cacheKey);

    const subtype = this._normalizeType(this._getObjectValue(fontObj, 'Subtype'));
    const isComposite = subtype === 'Type0' || subtype === 'CIDFontType0' || subtype === 'CIDFontType2';
    const info = {
      name: fontName || 'Unknown',
      subtype,
      isComposite,
      bytesPerChar: isComposite ? 2 : 1,
      encodingName: null,
      toUnicodeMap: null,
      cidToUnicodeMap: null,
      encodingDifferences: null,
      builtinEncodingTable: null,
      builtinEncodingAsciiToo: false,
      cmapCodespace: null,
      cmapVariable: false,
      cmapLookupCid: null,
      exportFontName: 'Helvetica',
      baseFontName: null,
      importFontName: null,
      embeddedFont: null,
      firstChar: null,
      widths: null,
      missingWidth: null
    };
    const baseFontRaw = this._getObjectValue(fontObj, 'BaseFont');
    info.baseFontName = this._normalizeBaseFontName(baseFontRaw) || null;
    const aliasName = this._normalizeBaseFontName(fontName);
    if (!info.baseFontName || /^F\d+$/i.test(info.baseFontName)) {
      info.importFontName = aliasName || info.baseFontName || info.name || null;
    } else if (!/-/.test(info.baseFontName) && aliasName && /-/.test(aliasName) && !/^F\d+$/i.test(aliasName)) {
      // Keep style-qualified resource names (e.g. "Foo-BoldItalic") when parser
      // truncated BaseFont tokens to a shorter family-only name.
      info.importFontName = aliasName;
    } else {
      info.importFontName = info.baseFontName || aliasName || info.name || null;
    }
    info.exportFontName = this.mapBaseFontToExportName(baseFontRaw);

    // Type0 fonts usually carry the actual embedded program in DescendantFonts.
    let descriptorSourceFontObj = fontObj;
    if (subtype === 'Type0') {
      const descendantVal = this._getObjectValue(fontObj, 'DescendantFonts');
      const descendantObj = this._resolveDescendantFontObject(descendantVal);
      if (descendantObj) {
        descriptorSourceFontObj = descendantObj;
        const descendantBaseRaw = this._getObjectValue(descendantObj, 'BaseFont');
        const descendantBase = this._normalizeBaseFontName(descendantBaseRaw) || null;
        if (descendantBase && (!info.baseFontName || /^F\d+$/i.test(info.baseFontName))) {
          info.baseFontName = descendantBase;
        }
        if (descendantBase && (!info.importFontName || /^F\d+$/i.test(info.importFontName))) {
          info.importFontName = descendantBase;
        }
        // Keep the CID->GID map (null = Identity) so _buildImportCmapPairs can
        // emit unicode->gid pairs for COMPOSITE fonts too. Without those pairs a
        // CID subset's export TTF keeps its original holey Unicode cmap, and
        // every re-emit consumer keyed on that cmap breaks: coverage checks
        // false-flag glyphs (whole runs fall back to base-14 — the Pacifico "y"),
        // and buildCIDToGIDMap maps uncovered codes to GID 0 (spaces/letters
        // render as .notdef boxes or vanish on save).
        try {
          info.cidToGidBytes = await this._resolveCidToGidMap(descendantObj);
        } catch (_) { info.cidToGidBytes = null; }
      }
    }

    // Two DIFFERENT font objects can share one BaseFont ("Roboto-Bold" as both a
    // simple-TrueType subset and an Identity-H composite subset in the same file
    // — e.g. a document that embeds a rendered copy of another document). Import
    // used to key everything by name, so all runs bound to whichever subset was
    // seen first and the other's runs re-encoded through the WRONG font bytes
    // (boxes/garbage on save). Disambiguate: the first object owns the plain
    // name; any later object with the same importFontName but a different
    // FontDescriptor identity gets a "__oN" suffix, which flows through
    // aliases, assets, FontFace registration and export consistently.
    if (info.importFontName) {
      if (!this._importNameOwners) this._importNameOwners = new Map();
      let identity = null;
      const descRef = this._getObjectValue(descriptorSourceFontObj, 'FontDescriptor');
      if (typeof descRef === 'string' && /\d+\s+\d+\s+R/.test(descRef)) identity = 'fd:' + descRef.trim();
      else if (descriptorSourceFontObj && Number.isFinite(Number(descriptorSourceFontObj.num))) identity = 'obj:' + descriptorSourceFontObj.num;
      else identity = 'obj:' + (fontObj && fontObj.num);
      const owner = this._importNameOwners.get(info.importFontName);
      if (owner === undefined) {
        this._importNameOwners.set(info.importFontName, identity);
      } else if (owner !== identity) {
        const suffixed = info.importFontName + '__o' + ((fontObj && fontObj.num) || this._importNameOwners.size);
        this._importNameOwners.set(suffixed, identity);
        info.importFontName = suffixed;
      }
    }

    const encodingVal = this._getObjectValue(fontObj, 'Encoding');
    const encodingToken = typeof encodingVal === 'string' ? encodingVal.trim() : '';
    const encodingName = encodingToken &&
      !/^\d+\s+\d+\s+R$/.test(encodingToken) &&
      !encodingToken.startsWith('<<') &&
      !encodingToken.startsWith('[')
      ? encodingToken.replace(/^\//, '')
      : null;
    info.encodingName = encodingName || null;
    if (encodingName && /Identity-H|Identity-V/i.test(encodingName)) {
      info.bytesPerChar = Math.max(info.bytesPerChar, 2);
    }

    const encodingDict = await this._resolveEncodingDict(encodingVal);
    if (encodingDict) {
      info.encodingDifferences = this._parseEncodingDifferences(encodingDict);
      const cmapNameMatch = encodingDict.match(/\/CMapName\s*\/([^\s]+)/);
      if (cmapNameMatch && /Identity-H|Identity-V/i.test(cmapNameMatch[1] || '')) {
        info.bytesPerChar = Math.max(info.bytesPerChar, 2);
      }
      const baseEncMatch = encodingDict.match(/\/BaseEncoding\s*\/([^\s]+)/);
      if (!info.encodingName && baseEncMatch && baseEncMatch[1]) {
        info.encodingName = baseEncMatch[1];
      }
    }

    // Composite font with an embedded, non-Identity CMap: decode the CMap STREAM
    // and parse its codespace (variable byte length) and code->CID mappings so
    // multi-byte codes are split correctly (P5) and /W widths — keyed by CID —
    // are indexed by the right CID rather than the raw code (P4). The codespace/
    // cidrange operators live in the stream body, not the encoding dictionary, so
    // this resolves+inflates the stream (like ToUnicode). Identity-H/V (a name,
    // not a stream) keep the code==CID fast path.
    if (info.isComposite && encodingVal && !encodingName) {
      try {
        const encObj = this._resolveObject(encodingVal);
        if (encObj && encObj.stream) {
          const decoded = await this.writer.decodeStream(encObj);
          if (decoded && decoded.length) {
            const cmapText = new TextDecoder('latin1').decode(decoded);
            const cmap = this._parseEmbeddedCMapEncoding(cmapText);
            if (cmap) {
              info.cmapCodespace = cmap.codespace;
              info.cmapVariable = cmap.variable;
              info.cmapLookupCid = cmap.lookupCid;
              if (!cmap.variable && Number.isFinite(cmap.maxBytes)) {
                info.bytesPerChar = Math.max(info.bytesPerChar, cmap.maxBytes);
              }
            }
          }
        }
      } catch (err) {
        console.warn('[PDFToMaker] embedded CMap parse failed for', fontName, err && err.message ? err.message : err);
      }
    }

    // Built-in standard-font encoding (Symbol/ZapfDingbats/StandardEncoding) used
    // as the code->Unicode base when no ToUnicode CMap is present (see _mapCharCode).
    const builtinEnc = this._resolveBuiltinEncodingTable(info);
    info.builtinEncodingTable = builtinEnc.table;
    info.builtinEncodingAsciiToo = builtinEnc.asciiToo;

    if (!info.isComposite) {
      const widthInfo = this._extractSimpleFontWidths(fontObj);
      if (widthInfo) {
        info.firstChar = Number.isFinite(widthInfo.firstChar) ? Number(widthInfo.firstChar) : null;
        info.widths = Array.isArray(widthInfo.widths) ? widthInfo.widths : null;
      }
      // Type3 fonts: /Widths are in GLYPH space and map to text space via the
      // font's /FontMatrix (NOT the fixed 1/1000 of all other simple fonts). The
      // shared measureTextTokenAdvance divides by 1000, so pre-scale the widths by
      // FontMatrix[0] * 1000 to cancel that (standard matrix [0.001 …] leaves them
      // unchanged; a non-standard matrix — the case that was mis-sized — corrects).
      if (subtype === 'Type3' && Array.isArray(info.widths)) {
        const fm = this._parseFontMatrix(this._getObjectValue(fontObj, 'FontMatrix'));
        const sx = fm ? fm[0] : 0.001;
        if (Number.isFinite(sx) && sx > 0 && Math.abs(sx - 0.001) > 1e-9) {
          const k = sx * 1000;
          info.widths = info.widths.map((w) => (Number.isFinite(Number(w)) ? Number(w) * k : w));
        }
      }
    } else {
      // Composite (Type0/CID) fonts carry per-glyph advances in the descendant
      // CIDFont's /W array (keyed by CID), with /DW as the default for CIDs not
      // listed. Without this, measureTextTokenAdvance fell back to a uniform
      // width for every glyph, over-reporting run advances by ~25% — which blew
      // up edit-mode textbox widths (boxes ran off the page edge) for our own
      // Identity-H exports (markdown/docx/html imports).
      const cidWidths = this._extractCompositeFontWidths(descriptorSourceFontObj);
      if (cidWidths) {
        info.widths = cidWidths.widths;
        info.defaultWidth = cidWidths.defaultWidth;
      }
    }
    info.missingWidth = this._extractMissingWidth(descriptorSourceFontObj);
    // For CID fonts an unlisted glyph defaults to /DW (typically 1000), not the
    // descriptor's /MissingWidth (which targets simple fonts).
    if (info.isComposite && Number.isFinite(info.defaultWidth)) {
      info.missingWidth = info.defaultWidth;
    }

    const toUnicodeVal = this._getObjectValue(fontObj, 'ToUnicode');
    const toUnicodeObj = this._resolveObject(toUnicodeVal);
    if (toUnicodeObj && toUnicodeObj.stream) {
      const decoded = await this.writer.decodeStream(toUnicodeObj);
      if (decoded && decoded.length) {
        const cmapText = new TextDecoder('latin1').decode(decoded);
        const parsed = this._parseToUnicodeCMap(cmapText);
        if (parsed && parsed.map) info.toUnicodeMap = parsed.map;
        // A simple font can have a ToUnicode codespace written as <0000><00FF>,
        // but its content-stream strings are still single-byte character codes.
        // Only composite/CID fonts should widen token decoding from the CMap
        // codespace. Otherwise literal ASCII like "(SIXTEENTH EDITION)" is read
        // as UTF-16BE pairs and turns into CJK-looking text.
        if (info.isComposite && parsed && parsed.bytesPerChar) {
          info.bytesPerChar = Math.max(info.bytesPerChar, parsed.bytesPerChar);
        }
      }
    }
    if (info.toUnicodeMap) {
      info.unicodeToCodeMap = this._buildUnicodeToCodeMap(info.toUnicodeMap);
    } else {
      info.unicodeToCodeMap = null;
    }

    // Expose embedded font program bytes for importers that need the exact font.
    // Prefer descendant font descriptor for Type0/CID fonts.
    info.embeddedFont = await this._extractEmbeddedFontProgram(
      descriptorSourceFontObj,
      info.importFontName || info.baseFontName || info.name
    );

    // Composite fonts: build a CID -> Unicode recovery map from the embedded
    // font's own cmap so edit-mode text is correct even when the ToUnicode CMap
    // is missing or incomplete (matches what the viewer renders by glyph code).
    if (info.isComposite) {
      try {
        info.cidToUnicodeMap = await this._buildCidToUnicodeFromEmbedded(info, descriptorSourceFontObj);
      } catch (err) {
        console.warn('[PDFToMaker] CID->Unicode recovery failed for', fontName, err && err.message ? err.message : err);
        info.cidToUnicodeMap = null;
      }
      // Bare CID-keyed CFF (no cmap to reverse) + no ToUnicode: recover Unicode
      // from Adobe's registry tables via /CIDSystemInfo /Ordering. Without this,
      // Japanese/Chinese/Korean InDesign PDFs (Identity-H, FontFile3) decoded to
      // garbage in edit mode while the viewer (glyph-by-CID) looked perfect.
      if ((!info.cidToUnicodeMap || !Object.keys(info.cidToUnicodeMap).length) &&
          !info.toUnicodeMap &&
          typeof window !== 'undefined' && typeof window.__adobeCidUcs2Lookup === 'function') {
        try {
          let ordering = null;
          // descriptorSourceFontObj can be the raw DescendantFonts ARRAY object
          // ("[538 0 R]") rather than the descendant font dict — hop through it.
          let descObj = descriptorSourceFontObj;
          if (descObj && this._getObjectValue(descObj, 'CIDSystemInfo') == null) {
            const rawHead = String(descObj.dictStr || descObj.raw || '');
            if (/^\s*\[?\s*\d+\s+\d+\s+R/.test(rawHead)) {
              const inner = this._resolveObject(rawHead);
              if (inner) descObj = inner;
            }
          }
          const csiVal = this._getObjectValue(descObj, 'CIDSystemInfo');
          const csiObj = this._resolveObject(csiVal);
          const readOrdering = (v) => {
            if (!v) return null;
            if (typeof v === 'string') {
              const m = v.match(/\/Ordering\s*\(([^)]+)\)/) || v.match(/^\(?([A-Za-z0-9]+)\)?$/);
              return m ? m[1] : null;
            }
            return null;
          };
          // csiVal may already BE the parsed CIDSystemInfo dict object.
          if (!ordering && csiVal && typeof csiVal === 'object' && !Array.isArray(csiVal)) {
            const direct = csiVal.Ordering !== undefined ? csiVal.Ordering : csiVal['/Ordering'];
            if (typeof direct === 'string') ordering = direct.replace(/^\(|\)$/g, '').replace(/^\//, '');
          }
          if (csiObj) {
            const ov = this._getObjectValue(csiObj, 'Ordering');
            if (!ordering) ordering = (typeof ov === 'string') ? ov.replace(/^\(|\)$/g, '') : null;
            if (!ordering) ordering = readOrdering(String(csiObj.dictStr || csiObj.raw || ''));
          }
          if (!ordering) ordering = readOrdering(typeof csiVal === 'string' ? csiVal : null);
          if (!ordering) {
            const raw = String((descObj && (descObj.dictStr || descObj.raw)) || '');
            const m = raw.match(/\/Ordering\s*\(([^)]+)\)/);
            if (m) ordering = m[1];
          }
          const registryMap = ordering ? window.__adobeCidUcs2Lookup(ordering) : null;
          if (registryMap && registryMap.size) {
            const obj = {};
            registryMap.forEach(function (u, cid) { obj[cid] = u; });
            info.cidToUnicodeMap = obj;
          }
        } catch (_) { /* registry fallback is best-effort */ }
      }
    }

    // Standard-14 fonts may legally omit /Widths (PDF 1.0-1.7); without it the
    // advance measurement fell back to a uniform 500 guess, mis-spacing the whole
    // run. Supply the real core-font metrics. Done last so _mapCharCode can use
    // the fully-built encoding (ToUnicode/Differences/base) to map code->Unicode.
    if (!info.isComposite && !info.widths) {
      const std14 = this._buildStandard14Widths(info);
      if (std14) { info.widths = std14; info.firstChar = 0; }
    }

    this._fontInfoCache.set(cacheKey, info);
    return info;
  }

  // Build a code->width[256] array (1000-em units) for a base-14 font that ships
  // without /Widths, using the bundled core-font metrics. Courier/monospace is a
  // flat 600; Helvetica/Arial use the measured Helvetica table keyed by the
  // Unicode the code decodes to. Returns null for families we have no data for
  // (e.g. Times — no bundled metric-compatible serif yet).
  _buildStandard14Widths(info) {
    const bare = String(info.baseFontName || info.importFontName || info.name || '')
      .replace(/^[A-Z]{6}\+/, '');
    const lower = bare.toLowerCase();
    if (/courier|mono/.test(lower)) {
      return new Array(256).fill(600);
    }
    if (/helvetica|arial/.test(lower) && typeof window !== 'undefined' && window.STANDARD14_HELVETICA_WIDTHS) {
      const bold = /bold|black|heavy|semibold/.test(lower);
      const italic = /italic|oblique/.test(lower);
      const key = bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'regular';
      const table = window.STANDARD14_HELVETICA_WIDTHS[key];
      if (!table) return null;
      const widths = new Array(256);
      for (let code = 0; code < 256; code++) {
        const ch = this._mapCharCode(code, info);
        if (ch && ch.length) {
          const w = table[ch.codePointAt(0)];
          if (Number.isFinite(w)) widths[code] = w;
        }
      }
      return widths;
    }
    return null;
  }

  _resolveDescendantFontObject(descendantVal) {
    if (!descendantVal) return null;
    if (Array.isArray(descendantVal)) {
      for (const item of descendantVal) {
        const obj = this._resolveObject(item);
        if (obj) return obj;
      }
    }
    const refs = this._extractRefs(descendantVal);
    if (refs.length > 0) {
      const refToken = `${refs[0].ref} ${refs[0].gen || 0} R`;
      return this._resolveObject(refToken);
    }
    const directObj = this._resolveObject(descendantVal);
    if (directObj) return directObj;
    if (typeof descendantVal === 'object' && descendantVal.dict) return descendantVal;
    return null;
  }

  async _extractEmbeddedFontProgram(fontObj, preferredName) {
    if (!fontObj) return null;
    const fdVal = this._getObjectValue(fontObj, 'FontDescriptor');
    const fdObj = this._resolveObject(fdVal) || (fdVal && fdVal.dict ? fdVal : null);
    if (!fdObj) return null;

    const safeName = String(this._normalizeBaseFontName(preferredName) || preferredName || 'ImportedFont').trim() || 'ImportedFont';

    const ffVal = this._getObjectValue(fdObj, 'FontFile');
    const ffObj = this._resolveObject(ffVal);
    if (ffObj && ffObj.stream) {
      const decoded = await this.writer.decodeStream(ffObj);
      if (decoded && decoded.length > 0) {
        return { type: 'type1', name: safeName, bytes: decoded.slice(0) };
      }
    }

    const ff2Val = this._getObjectValue(fdObj, 'FontFile2');
    const ff2Obj = this._resolveObject(ff2Val);
    if (ff2Obj && ff2Obj.stream) {
      const decoded = await this.writer.decodeStream(ff2Obj);
      if (decoded && decoded.length > 0) {
        return { type: this._detectEmbeddedFontProgramType(decoded, 'truetype'), name: safeName, bytes: decoded.slice(0) };
      }
    }

    const ff3Val = this._getObjectValue(fdObj, 'FontFile3');
    const ff3Obj = this._resolveObject(ff3Val);
    if (ff3Obj && ff3Obj.stream) {
      const subtype = String(this._getObjectValue(ff3Obj, 'Subtype') || '').replace(/^\//, '');
      const decoded = await this.writer.decodeStream(ff3Obj);
      if (decoded && decoded.length > 0) {
        const asType = /Type1C|CIDFontType0C|CFF/i.test(subtype)
          ? this._detectEmbeddedFontProgramType(decoded, 'cff')
          : this._detectEmbeddedFontProgramType(decoded, 'truetype');
        return { type: asType, name: safeName, bytes: decoded.slice(0) };
      }
    }

    return null;
  }

  _detectEmbeddedFontProgramType(bytes, fallback = 'truetype') {
    if (!bytes || bytes.length < 4) return fallback;
    const b0 = bytes[0], b1 = bytes[1], b2 = bytes[2], b3 = bytes[3];
    // Some PDFs illegally put OpenType/CFF sfnt programs in /FontFile2 streams.
    // ISO 32000-2's dictionary key is not enough here; sniff the actual program
    // signature so the editor does not treat OTTO/CFF bytes as glyf TrueType.
    if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) return 'opentype';
    if (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) return 'truetype';
    if (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) return 'truetype';
    if (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31) return 'truetype';
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x46) return 'truetype';
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x32) return 'truetype';
    // Bare CFF starts with a major/minor header, commonly 01 00 04 xx.
    if (b0 === 0x01 && b1 === 0x00 && b2 >= 0x01 && b2 <= 0x04) return 'cff';
    return fallback;
  }

  _extractSimpleFontWidths(fontObj) {
    if (!fontObj) return null;
    const firstCharRaw = this._getObjectValue(fontObj, 'FirstChar');
    const firstChar = Number(firstCharRaw);
    if (!Number.isFinite(firstChar)) return null;
    const widthsVal = this._getObjectValue(fontObj, 'Widths');
    const widths = this._resolveNumericArray(widthsVal);
    if (!Array.isArray(widths) || widths.length === 0) return null;
    return { firstChar, widths };
  }

  // Parse a CIDFont's /W array (and /DW default) into a Map keyed by CID.
  // /W syntax interleaves two forms: "c [w1 w2 ... wn]" (CIDs c..c+n-1) and
  // "cFirst cLast w" (CIDs cFirst..cLast all = w).
  _extractCompositeFontWidths(descendantObj) {
    if (!descendantObj) return null;
    const dwRaw = Number(this._getObjectValue(descendantObj, 'DW'));
    const defaultWidth = Number.isFinite(dwRaw) ? dwRaw : 1000;
    // Parse /W from the RAW dict string. _getObjectValue prefers the parser's
    // pre-parsed dict value, which flattens the nested "c [w1 w2 ...]" grouping
    // and loses all but the first entry — leaving every glyph but the first on
    // the /DW fallback. _extractRawDictValue returns the full balanced array.
    const raw = descendantObj.dictStr || descendantObj.raw || '';
    let wStr = this._extractRawDictValue(raw, 'W');
    if (!wStr) wStr = this._getObjectValue(descendantObj, 'W');
    const widths = this._parseCidWArray(wStr);
    if (!widths && !Number.isFinite(dwRaw)) return null;
    return { widths: widths || new Map(), defaultWidth };
  }

  _parseCidWArray(value) {
    let str = null;
    if (typeof value === 'string') {
      str = value.trim();
      const refMatch = str.match(/^(\d+)\s+(\d+)\s+R$/);
      if (refMatch) {
        const obj = this._resolveObject(str);
        if (obj) str = String(obj.raw || obj.dictStr || '').trim();
      }
    } else if (Array.isArray(value)) {
      // Flat arrays lose the nested [w...] grouping, so they can't be parsed
      // unambiguously; only the string form preserves it.
      return null;
    }
    if (!str) return null;
    const start = str.indexOf('[');
    const end = str.lastIndexOf(']');
    if (start === -1 || end <= start) return null;
    const body = str.slice(start + 1, end);
    const tokenRe = /\[|\]|-?\d*\.?\d+/g;
    const tokens = [];
    let m;
    while ((m = tokenRe.exec(body)) !== null) tokens.push(m[0]);
    const map = new Map();
    let i = 0;
    while (i < tokens.length) {
      if (tokens[i] === '[' || tokens[i] === ']') { i++; continue; }
      const c = Math.round(Number(tokens[i])); i++;
      if (i >= tokens.length) break;
      if (tokens[i] === '[') {
        i++;
        let cid = c;
        while (i < tokens.length && tokens[i] !== ']') {
          const w = Number(tokens[i]); i++;
          if (Number.isFinite(w)) map.set(cid, w);
          cid++;
        }
        if (i < tokens.length && tokens[i] === ']') i++;
      } else {
        const cLast = Math.round(Number(tokens[i])); i++;
        if (i >= tokens.length) break;
        const w = Number(tokens[i]); i++;
        if (Number.isFinite(w) && cLast >= c && (cLast - c) < 70000) {
          for (let cid = c; cid <= cLast; cid++) map.set(cid, w);
        }
      }
    }
    return map.size ? map : null;
  }

  _extractMissingWidth(fontObj) {
    if (!fontObj) return null;
    const fdVal = this._getObjectValue(fontObj, 'FontDescriptor');
    const fdObj = this._resolveObject(fdVal) || (fdVal && fdVal.dict ? fdVal : null);
    if (!fdObj) return null;
    const missing = Number(this._getObjectValue(fdObj, 'MissingWidth'));
    return Number.isFinite(missing) ? missing : null;
  }

  _resolveNumericArray(value) {
    if (!value) return null;
    if (Array.isArray(value)) {
      const nums = value.map((v) => Number(v)).filter((n) => Number.isFinite(n));
      return nums.length ? nums : null;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      const refMatch = trimmed.match(/^(\d+)\s+(\d+)\s+R$/);
      if (refMatch) {
        const obj = this._resolveObject(trimmed);
        if (obj) {
          const raw = (obj.raw || obj.dictStr || '').trim();
          return this._resolveNumericArray(raw);
        }
      }
      if (trimmed.startsWith('[') && trimmed.includes(']')) {
        const nums = [];
        const re = /-?\d*\.?\d+/g;
        let m;
        while ((m = re.exec(trimmed)) !== null) {
          const n = Number(m[0]);
          if (Number.isFinite(n)) nums.push(n);
        }
        return nums.length ? nums : null;
      }
    }
    return null;
  }

  _normalizeBaseFontName(baseFontRaw) {
    if (!baseFontRaw) return '';
    const raw = String(baseFontRaw)
      .replace(/^\//, '')
      .trim()
      .split('/')[0]
      .trim();
    if (!raw) return '';
    return raw.replace(/^[A-Z]{6}\+/, '');
  }

  getImportFontAliasMap() {
    const map = Object.create(null);
    for (const info of this._fontInfoCache.values()) {
      if (!info || !info.name) continue;
      const alias = String(info.name).trim();
      const target = String(info.importFontName || info.baseFontName || alias).trim();
      if (!alias || !target) continue;
      map[alias] = target;
      map['/' + alias] = target;
    }
    return map;
  }

  getEmbeddedFontsForImport() {
    const out = [];
    const seen = new Set();
    for (const info of this._fontInfoCache.values()) {
      const embedded = info && info.embeddedFont;
      if (!embedded || !(embedded.bytes instanceof Uint8Array) || embedded.bytes.length === 0) continue;
      // Key by importFontName FIRST: it is collision-disambiguated per font
      // OBJECT ("Roboto-Bold" vs "Roboto-Bold__o159" when a file embeds two
      // different subsets under one BaseFont). embedded.name is the program's
      // internal name and collides in exactly that case, which used to drop the
      // second subset here — its runs then bound to the wrong font's bytes.
      const name = String(info.importFontName || embedded.name || info.name || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        type: embedded.type || 'type1',
        bytes: embedded.bytes.slice(0),
        cmapPairs: this._buildImportCmapPairs(info),
        // Authoritative content-code -> Unicode codepoint map (from ToUnicode).
        // Composed with the embedded font's OWN cmap (code -> gid) by keyfont to
        // build a correct Unicode cmap for the browser face. This beats the
        // /Widths-ordinal gid guess in cmapPairs, which is wrong whenever the
        // subset's glyph order isn't sequential with code (e.g. Cyrillic subsets
        // where code 3 -> gid 4).
        codeToUnicode: this._buildImportCodeToUnicode(info)
      });
    }
    return out;
  }

  _buildImportCodeToUnicode(info) {
    if (!info || info.isComposite) return null;
    const tu = info.toUnicodeMap;
    const out = {};
    let n = 0;
    if (tu && typeof tu === 'object') {
      for (const codeStr of Object.keys(tu)) {
        const code = Number(codeStr);
        if (!Number.isInteger(code) || code < 0) continue;
        const mapped = tu[codeStr];
        if (typeof mapped !== 'string' || !mapped) continue;
        // Skip LIGATURE/multi-char mappings (a CID whose ToUnicode is "fi"/"fl"/
        // "th"...): taking codePointAt(0) bound the plain letter's codepoint to
        // the ligature GLYPH, so edit mode drew e.g. 'f' with the wide fi-glyph
        // advance ("favor" -> "f avor") and garbled runs on ligature-rich fonts.
        if (Array.from(mapped).length !== 1) continue;
        const cp = mapped.codePointAt(0);
        if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF) continue;
        out[code] = cp;
        n++;
      }
    }
    if (!n && Number.isFinite(Number(info.firstChar)) && Array.isArray(info.widths)) {
      const first = Number(info.firstChar);
      for (let i = 0; i < info.widths.length; i++) {
        const code = first + i;
        const decoded = this._mapCharCode(code, info, info.name);
        if (typeof decoded !== 'string' || !decoded) continue;
        const cp = decoded.codePointAt(0);
        if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF) continue;
        out[code] = cp;
        n++;
      }
    }
    return n ? out : null;
  }

  // Build Unicode->GID pairs for a simple subset font from its ToUnicode + /Widths.
  // A subset TrueType embeds a custom code->GID cmap (e.g. a (1,0) Mac identity)
  // whose keys are content codes, NOT Unicode. When such a font is wrapped as a
  // browser @font-face, the DOM (which holds Unicode text) must map through these
  // pairs instead, or e.g. a space (content code 7) renders as the glyph at
  // Unicode 32. GIDs follow the standard subset convention: glyph order matches
  // the non-zero entries of /Widths after .notdef. Composite/CID fonts use a
  // different GID derivation and are left to keyfont's existing handling.
  _buildImportCmapPairs(info) {
    if (!info) return null;
    // COMPOSITE (Type0/CID) fonts: the unicode->gid relation is exact, no
    // guessing needed — ToUnicode gives CID -> unicode, and GID == CID for
    // Identity CIDToGIDMap (the overwhelmingly common Identity-H case) or is
    // read from the /CIDToGIDMap stream kept on info.cidToGidBytes. Feed these
    // pairs to keyfont so the export TTF gets a COMPLETE Unicode cmap; the
    // original subset cmaps routinely miss glyphs the document uses (space, a
    // cursive 'y', most uppercase) which garbled every re-emitted run on save.
    if (info.isComposite) {
      const sources = [info.toUnicodeMap, info.cidToUnicodeMap];
      const cidGid = info.cidToGidBytes instanceof Uint8Array ? info.cidToGidBytes : null;
      const pairs = [];
      const seenCp = new Set();
      for (const src of sources) {
        if (!src || typeof src !== 'object') continue;
        for (const cidStr of Object.keys(src)) {
          const cid = Number(cidStr);
          if (!Number.isInteger(cid) || cid < 0) continue;
          const mapped = src[cidStr];
          if (typeof mapped !== 'string' || !mapped) continue;
          if (Array.from(mapped).length !== 1) continue; // ligature mapping — not a 1:1 cmap pair
          const cp = mapped.codePointAt(0);
          if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF) continue;
          let gid = cid;
          if (cidGid) {
            const off = cid * 2;
            if (off + 1 >= cidGid.length) continue;
            gid = (cidGid[off] << 8) | cidGid[off + 1];
          }
          if (!Number.isInteger(gid) || gid <= 0) continue;
          if (seenCp.has(cp)) continue; // first source wins (ToUnicode is authoritative)
          seenCp.add(cp);
          pairs.push({ cp, gid });
        }
      }
      return pairs.length ? pairs : null;
    }
    const tu = info.toUnicodeMap;
    if (!tu || typeof tu !== 'object') return null;
    const firstChar = Number.isFinite(Number(info.firstChar)) ? Number(info.firstChar) : null;
    const widths = info.widths;
    const widthForCode = (code) => {
      if (!widths) return null;
      if (Array.isArray(widths)) {
        if (firstChar == null) return null;
        const idx = code - firstChar;
        return (idx >= 0 && idx < widths.length) ? Number(widths[idx]) : null;
      }
      if (widths instanceof Map) return widths.has(code) ? Number(widths.get(code)) : null;
      if (typeof widths === 'object') return (code in widths) ? Number(widths[code]) : null;
      return null;
    };
    const hasWidth = (code) => { const w = widthForCode(code); return Number.isFinite(w) && w > 0; };
    const gidForCode = (code) => {
      if (firstChar != null && hasWidth(code)) {
        let gid = 1;
        for (let c = firstChar; c < code; c++) if (hasWidth(c)) gid++;
        return gid;
      }
      return code;
    };
    const pairs = [];
    const seen = new Set();
    for (const codeStr of Object.keys(tu)) {
      const code = Number(codeStr);
      if (!Number.isInteger(code) || code < 0) continue;
      const mapped = tu[codeStr];
      if (typeof mapped !== 'string' || !mapped) continue;
      if (Array.from(mapped).length !== 1) continue; // ligature mapping — not a 1:1 cmap pair
      const cp = mapped.codePointAt(0);
      if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF) continue;
      const gid = gidForCode(code);
      if (!Number.isInteger(gid) || gid <= 0) continue;
      const key = cp + ':' + gid;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ cp, gid });
    }
    return pairs.length ? pairs : null;
  }

  async _resolveEncodingDict(encodingVal) {
    if (!encodingVal) return null;
    if (typeof encodingVal === 'string' && encodingVal.trim().startsWith('<<')) {
      return encodingVal;
    }
    const encObj = this._resolveObject(encodingVal);
    if (!encObj) return null;
    return encObj.dictStr || encObj.raw || null;
  }

  _parseEncodingDifferences(dictStr) {
    if (!dictStr || typeof dictStr !== 'string') return null;
    const diffIdx = dictStr.indexOf('/Differences');
    if (diffIdx === -1) return null;
    const start = dictStr.indexOf('[', diffIdx);
    if (start === -1) return null;

    let depth = 0;
    let end = -1;
    for (let i = start; i < dictStr.length; i++) {
      const ch = dictStr[i];
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) return null;

    const body = dictStr.slice(start + 1, end);
    const diffs = {};
    let currentCode = 0;
    const tokenRe = /\/([^\/\s\[\]]+)|(-?\d+)/g;
    let match;
    while ((match = tokenRe.exec(body))) {
      if (match[1]) {
        diffs[currentCode++] = match[1];
      } else if (match[2]) {
        const value = parseInt(match[2], 10);
        if (Number.isFinite(value)) currentCode = value;
      }
    }
    return Object.keys(diffs).length ? diffs : null;
  }

  // Parse an embedded CMap stream used as a composite font's /Encoding (i.e. a
  // NON-Identity CMap). Extracts the codespace ranges (which give the per-code
  // byte length — may be variable, e.g. Shift-JIS 1 or 2 bytes) and the
  // code->CID mappings (begincidrange / begincidchar). Returns null for an
  // Identity CMap or when nothing parseable is found, so callers keep the
  // existing fixed-length / code==CID fast path.
  _parseEmbeddedCMapEncoding(cmapText) {
    if (!cmapText || typeof cmapText !== 'string') return null;
    if (/\/CMapName\s*\/Identity-[HV]/.test(cmapText)) return null;

    // codespace ranges -> {nbytes, lo, hi}
    const codespace = [];
    let m;
    const csr = /begincodespacerange([\s\S]*?)endcodespacerange/gm;
    while ((m = csr.exec(cmapText))) {
      const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let pm;
      while ((pm = re.exec(m[1]))) {
        const nbytes = Math.max(1, Math.ceil(pm[1].length / 2));
        codespace.push({ nbytes, lo: parseInt(pm[1], 16), hi: parseInt(pm[2], 16) });
      }
    }
    if (!codespace.length) return null;

    // code -> CID ranges + singletons
    const ranges = []; // {lo, hi, cid}
    const chars = Object.create(null);
    const cidrange = /begincidrange([\s\S]*?)endcidrange/gm;
    while ((m = cidrange.exec(cmapText))) {
      const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\d+)/g;
      let pm;
      while ((pm = re.exec(m[1]))) {
        ranges.push({ lo: parseInt(pm[1], 16), hi: parseInt(pm[2], 16), cid: parseInt(pm[3], 10) });
      }
    }
    const cidchar = /begincidchar([\s\S]*?)endcidchar/gm;
    while ((m = cidchar.exec(cmapText))) {
      const re = /<([0-9A-Fa-f]+)>\s*(\d+)/g;
      let pm;
      while ((pm = re.exec(m[1]))) chars[parseInt(pm[1], 16)] = parseInt(pm[2], 10);
    }
    if (!ranges.length && !Object.keys(chars).length) return null;
    ranges.sort((a, b) => a.lo - b.lo);

    const variable = codespace.some((c) => c.nbytes !== codespace[0].nbytes);
    const maxBytes = codespace.reduce((mx, c) => Math.max(mx, c.nbytes), 1);
    const lookupCid = (code) => {
      if (Object.prototype.hasOwnProperty.call(chars, code)) return chars[code];
      // binary search the sorted ranges
      let lo = 0, hi = ranges.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = ranges[mid];
        if (code < r.lo) hi = mid - 1;
        else if (code > r.hi) lo = mid + 1;
        else return r.cid + (code - r.lo);
      }
      return null;
    };
    return { codespace, variable, maxBytes, lookupCid };
  }

  // Number of bytes the code at `offset` consumes, per the font's embedded CMap
  // codespace (spec 9.7.6.2: try 1-byte ranges, then 2-byte, ... up to a match).
  // Falls back to the font's fixed bytesPerChar when no embedded codespace.
  _cmapCodeLengthAt(bytes, offset, fontInfo) {
    const cs = fontInfo && fontInfo.cmapCodespace;
    if (!cs || !cs.length) return Math.max(1, Number(fontInfo && fontInfo.bytesPerChar) || 1);
    for (let n = 1; n <= 4; n++) {
      if (offset + n > bytes.length) break;
      let code = 0;
      for (let j = 0; j < n; j++) code = (code << 8) | bytes[offset + j];
      for (const r of cs) {
        if (r.nbytes === n && code >= r.lo && code <= r.hi) return n;
      }
    }
    // No codespace matched: consume the shortest defined length to stay in sync.
    let minN = 4;
    for (const r of cs) minN = Math.min(minN, r.nbytes);
    return Math.max(1, Math.min(minN, bytes.length - offset));
  }

  _parseToUnicodeCMap(cmapText) {
    if (!cmapText || typeof cmapText !== 'string') return { map: null, bytesPerChar: 1 };
    let bytesPerChar = 1;
    const csr = /begincodespacerange([\s\S]*?)endcodespacerange/gm;
    let m;
    while ((m = csr.exec(cmapText))) {
      const lines = m[1].match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g) || [];
      for (const ln of lines) {
        const mm = ln.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
        if (!mm) continue;
        bytesPerChar = Math.max(bytesPerChar, Math.ceil(mm[1].length / 2));
      }
    }

    const map = Object.create(null);
    const hexToCode = (hex) => parseInt(hex, 16);
    const hexToUnicodeString = (hex) => {
      const bytes = (hex.match(/../g) || []).map((h) => parseInt(h, 16));
      let out = '';
      for (let i = 0; i < bytes.length; i += 2) {
        const code = ((bytes[i] << 8) | (bytes[i + 1] || 0)) >>> 0;
        if (code) out += String.fromCharCode(code);
      }
      return out;
    };

    // Scan each block with a global regex rather than splitting on newlines:
    // some generators write every bfchar/bfrange entry on a single line.
    const bfchar = /beginbfchar([\s\S]*?)endbfchar/gm;
    while ((m = bfchar.exec(cmapText))) {
      const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let pm;
      while ((pm = pairRe.exec(m[1]))) {
        map[hexToCode(pm[1])] = hexToUnicodeString(pm[2]);
      }
    }

    const bfrange = /beginbfrange([\s\S]*?)endbfrange/gm;
    while ((m = bfrange.exec(cmapText))) {
      const entryRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g;
      let em;
      while ((em = entryRe.exec(m[1]))) {
        const start = hexToCode(em[1]);
        const end = hexToCode(em[2]);
        if (em[3] != null) {
          const dst = em[3];
          if (dst.length === 4) {
            const base = hexToCode(dst);
            for (let c = start; c <= end; c++) map[c] = String.fromCharCode(base + (c - start));
          } else {
            map[start] = hexToUnicodeString(dst);
          }
        } else {
          const list = (em[4] || '').match(/<([0-9A-Fa-f]+)>/g) || [];
          for (let i = 0; i < list.length && start + i <= end; i++) {
            map[start + i] = hexToUnicodeString(list[i].slice(1, -1));
          }
        }
      }
    }

    return { map, bytesPerChar };
  }

  _buildUnicodeToCodeMap(toUnicodeMap) {
    if (!toUnicodeMap || typeof toUnicodeMap !== 'object') return null;
    const reverse = Object.create(null);
    const counts = Object.create(null);
    const keys = Object.keys(toUnicodeMap);
    for (const key of keys) {
      const value = toUnicodeMap[key];
      if (typeof value !== 'string' || value.length !== 1) continue;
      counts[value] = (counts[value] || 0) + 1;
    }
    for (const key of keys) {
      const value = toUnicodeMap[key];
      if (typeof value !== 'string' || value.length !== 1) continue;
      if (counts[value] !== 1) continue;
      if (Object.prototype.hasOwnProperty.call(reverse, value)) continue;
      const code = parseInt(key, 10);
      if (!Number.isFinite(code)) continue;
      reverse[value] = code;
    }
    return Object.keys(reverse).length ? reverse : null;
  }

  _getSourceEncodingForText(fontInfo, fontName, observedByFont) {
    const directMap = fontInfo && fontInfo.unicodeToCodeMap ? fontInfo.unicodeToCodeMap : null;
    const observedMap = (!directMap && observedByFont && fontName && observedByFont.has(fontName))
      ? observedByFont.get(fontName)
      : null;
    const map = directMap || observedMap;
    if (!map || typeof map !== 'object') return null;
    const bytesPerChar = Math.max(1, Number(fontInfo && fontInfo.bytesPerChar) || 2);
    return {
      mode: 'cid',
      bytesPerChar,
      unicodeToCodeMap: map
    };
  }

  _captureObservedUnicodeToCodeMap(token, decodedText, fontInfo, fontName = null, observedByFont = null) {
    const text = String(decodedText || '');
    if (!text) return;

    let bytes = null;
    let tokenKind = '';
    if (token && typeof token === 'object' && !Array.isArray(token)) {
      if (token.type === 'hexstring' && token.bytes instanceof Uint8Array) {
        bytes = token.bytes;
        tokenKind = 'hex';
      } else if (token.type === 'string') {
        const s = String(token.value || '');
        bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) bytes[i] = this._byteForLiteralChar(s[i]);
        tokenKind = 'literal';
      }
    } else if (typeof token !== 'string') {
      return;
    } else if (token.startsWith('<') && token.endsWith('>')) {
      bytes = this._decodeHexToBytes(token.slice(1, -1));
      tokenKind = 'hex';
    } else if (token.startsWith('(') && token.endsWith(')')) {
      bytes = this._decodeLiteralStringToBytes(token.slice(1, -1));
      tokenKind = 'literal';
    }
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return;

    let bytesPerChar = Math.max(1, Number(fontInfo && fontInfo.bytesPerChar) || 1);
    if ((!fontInfo || !Number.isFinite(fontInfo.bytesPerChar)) && tokenKind === 'hex') {
      const cleanHexLen = bytes.length * 2;
      if (cleanHexLen % 4 === 0) bytesPerChar = 2;
    }
    if (bytes.length % bytesPerChar !== 0) return;
    const codesCount = bytes.length / bytesPerChar;
    const chars = Array.from(text);
    if (chars.length !== codesCount) return;

    let mapTarget = null;
    if (fontInfo) {
      if (!fontInfo.unicodeToCodeMap || typeof fontInfo.unicodeToCodeMap !== 'object') {
        fontInfo.unicodeToCodeMap = Object.create(null);
      }
      mapTarget = fontInfo.unicodeToCodeMap;
    } else if (observedByFont && fontName) {
      if (!observedByFont.has(fontName) || typeof observedByFont.get(fontName) !== 'object') {
        observedByFont.set(fontName, Object.create(null));
      }
      mapTarget = observedByFont.get(fontName);
    }
    if (!mapTarget) return;

    for (let i = 0; i < codesCount; i++) {
      const ch = chars[i];
      if (typeof ch !== 'string' || ch.length !== 1) continue;
      if (Object.prototype.hasOwnProperty.call(mapTarget, ch)) continue;

      let code = 0;
      const offset = i * bytesPerChar;
      for (let j = 0; j < bytesPerChar; j++) {
        code = (code << 8) | bytes[offset + j];
      }
      mapTarget[ch] = code >>> 0;
    }
  }

  _getMediaBox(pageObj) {
    const mb = this._getInheritedPageValue(pageObj, 'MediaBox');
    const parsed = this._extractNumberArray(mb);
    if (parsed && parsed.length >= 4) {
      return parsed.slice(0, 4);
    }
    return [0, 0, 612, 792]; // Default Letter
  }

  // The visible page is the CropBox (clipped to the MediaBox) when present — a
  // viewer renders that sub-rectangle, not the full media. Returned normalized
  // as [llx, lly, urx, ury]. Falls back to the MediaBox when there is no crop.
  _getCropBox(pageObj) {
    const media = this._getMediaBox(pageObj);
    const cb = this._getInheritedPageValue(pageObj, 'CropBox');
    const parsed = this._extractNumberArray(cb);
    if (!parsed || parsed.length < 4) return media.slice(0, 4);
    let llx = Math.min(parsed[0], parsed[2]);
    let lly = Math.min(parsed[1], parsed[3]);
    let urx = Math.max(parsed[0], parsed[2]);
    let ury = Math.max(parsed[1], parsed[3]);
    // Clip the CropBox to the MediaBox (a CropBox outside it is meaningless).
    llx = Math.max(llx, media[0]); lly = Math.max(lly, media[1]);
    urx = Math.min(urx, media[2]); ury = Math.min(ury, media[3]);
    if (!(urx - llx > 0) || !(ury - lly > 0)) return media.slice(0, 4);
    return [llx, lly, urx, ury];
  }

  // =========================================================================
  // NativePDFWriter integration
  // =========================================================================

  getPageCount() {
    return this._getPageObjects().length;
  }

  getPageObject(pageIndex) {
    const pages = this._getPageObjects();
    return pages[pageIndex] || null;
  }

  async getPageContentStream(pageIndex) {
    const pageObj = this.getPageObject(pageIndex);
    if (!pageObj) return null;

    const contents = this._getObjectValue(pageObj, 'Contents');
    if (!contents) return new Uint8Array();

    const streamRefs = this._extractRefs(contents);
    if (streamRefs.length === 0) {
      return new Uint8Array();
    }

    // /Contents can be a single stream reference or an array of references.
    // It can ALSO be a reference to an indirect ARRAY object ("/Contents 5 0 R"
    // where object 5 is "[6 0 R 7 0 R ...]") — resolving such a ref yields an
    // object with no stream; previously that made the whole page "have no
    // content" although the viewer rendered it fine. Flatten one level of
    // indirection (with a seen-guard against cycles).
    const decodedStreams = [];
    const queue = streamRefs.slice();
    const seenRefs = new Set();
    while (queue.length) {
      const ref = queue.shift();
      const refKey = typeof ref === 'object' && ref ? `${ref.ref || ref.num || ''} ${ref.gen || 0}` : String(ref);
      if (seenRefs.has(refKey)) continue;
      seenRefs.add(refKey);
      const contentObj = this._resolveObject(ref);
      if (!contentObj) continue;
      if (!contentObj.stream) {
        const body = contentObj.raw || contentObj.dictStr || '';
        const inner = this._extractRefs(typeof body === 'string' ? body : '');
        if (inner && inner.length) queue.push(...inner);
        continue;
      }
      const decoded = await this.writer.decodeStream(contentObj);
      if (decoded && decoded.length > 0) {
        if (!this._isLikelyContentStream(decoded)) {
          console.warn('[PDFToMaker] Content stream looks binary/unusual, attempting parse anyway on page', pageIndex + 1);
        }
        // Do not discard unusual streams here: valid PDF text streams can contain
        // high-byte data (custom encodings / escaped literals) and still be parseable.
        decodedStreams.push(decoded);
      }
    }

    if (decodedStreams.length === 0) {
      return new Uint8Array();
    }

    if (decodedStreams.length === 1) {
      return decodedStreams[0];
    }

    // Join multiple content streams with newlines so operators remain separated.
    let total = 0;
    for (const stream of decodedStreams) total += stream.length;
    total += decodedStreams.length - 1;

    const merged = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < decodedStreams.length; i++) {
      const stream = decodedStreams[i];
      merged.set(stream, offset);
      offset += stream.length;
      if (i < decodedStreams.length - 1) {
        merged[offset++] = 0x0A;
      }
    }
    return merged;
  }

  async getPageResources(pageObj) {
    const resourcesVal = this._getInheritedPageValue(pageObj, 'Resources');
    let resolved = resourcesVal ? (this._resolveValueToDict(resourcesVal) || {}) : {};
    // The dict parser can silently drop sibling sections when a nested
    // sub-dictionary precedes them: PDFGenerator (the in-house writer, also used
    // for DOCX import) emits `/Font << … >>` BEFORE `/XObject << … >>`, and the
    // parser descended into /Font and lost /XObject — so images had no model
    // element and vanished in edit mode (the baked copy is suppressed there).
    // Always supplement any primary section MISSING from the parsed dict with a
    // balanced-brace raw extraction; never override a section that parsed fine.
    const rawFallback = this._extractResourcesFromPageRaw(pageObj);
    if (rawFallback) {
      resolved = this._mergeResourceFallback(resolved, rawFallback);
    }
    return resolved;
  }

  _mergeResourceFallback(resources, rawFallback) {
    const merged = Object.assign({}, resources || {});
    if (!rawFallback) return merged;
    const fields = ['XObject', 'Font', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading'];
    for (const field of fields) {
      const rawValue = rawFallback[field] !== undefined ? rawFallback[field] : rawFallback['/' + field];
      if (rawValue === undefined || rawValue === null) continue;

      const parsedValue = merged[field] !== undefined ? merged[field] : merged['/' + field];
      let shouldUseRaw = parsedValue === undefined || parsedValue === null;
      if (!shouldUseRaw) {
        const parsedKeys = this._resourceSectionKeySet(parsedValue);
        const rawKeys = this._resourceSectionKeySet(rawValue);
        if (rawKeys.size && (!parsedKeys.size || Array.from(rawKeys).some((key) => !parsedKeys.has(key)))) {
          shouldUseRaw = true;
        }
      }
      if (shouldUseRaw) {
        merged[field] = rawValue;
        merged['/' + field] = rawValue;
      }
    }
    return merged;
  }

  _resourceSectionKeySet(value) {
    const dict = this._resolveValueToDict(value) || {};
    const keys = new Set();
    for (const key of Object.keys(dict)) {
      const name = this._extractName(key);
      if (name) keys.add(name);
    }
    return keys;
  }

  _extractResourcesFromPageRaw(pageObj) {
    if (!pageObj) return null;
    const raw = pageObj.raw || pageObj.dictStr || '';
    if (!raw) return null;
    const idx = raw.indexOf('/Resources');
    if (idx < 0) return null;
    const start = raw.indexOf('<<', idx);
    if (start < 0) return null;
    const dictText = this._extractBalancedDict(raw, start);
    if (!dictText) return null;
    const out = {};
    const fields = ['XObject', 'Font', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading'];
    for (const field of fields) {
      const value = this._extractRawDictValue(dictText, field);
      if (value !== undefined && value !== null) {
        out[field] = value;
        out['/' + field] = value;
      }
    }
    return out;
  }

  _extractBalancedDict(text, startIndex) {
    if (typeof text !== 'string' || startIndex < 0 || startIndex >= text.length - 1) return null;
    if (text[startIndex] !== '<' || text[startIndex + 1] !== '<') return null;
    let depth = 0;
    for (let i = startIndex; i < text.length - 1; i++) {
      if (text[i] === '<' && text[i + 1] === '<') {
        depth++;
        i++;
        continue;
      }
      if (text[i] === '>' && text[i + 1] === '>') {
        depth--;
        i++;
        if (depth === 0) {
          return text.slice(startIndex, i + 1);
        }
      }
    }
    return null;
  }

  async lookupFont(resources, fontName) {
    const fontsDict = this._resolveValueToDict(resources.Font || resources['/Font']) || {};
    const fontRef = fontsDict[fontName] || fontsDict['/' + fontName];
    const fontObj = this._resolveObject(fontRef);
    return fontObj?.dict || null;
  }

  async lookupXObject(resources, xobjName) {
    const entry = await this.lookupXObjectEntry(resources, xobjName);
    return entry?.dict || null;
  }

  async lookupXObjectEntry(resources, xobjName) {
    const xobjectsDict = this._resolveValueToDict(resources.XObject || resources['/XObject']) || {};
    let xobjRef = xobjectsDict[xobjName] || xobjectsDict['/' + xobjName];
    if (!xobjRef) {
      xobjRef = this._findXObjectRefInActivePageRaw(xobjName);
    }
    const xobj = this._resolveObject(xobjRef);
    if (!xobj) return null;
    return {
      obj: xobj,
      dict: xobj.dict || null
    };
  }

  _findXObjectRefInActivePageRaw(xobjName) {
    const pageObj = this._activePageObj;
    if (!pageObj) return null;
    const raw = pageObj.raw || pageObj.dictStr || '';
    if (!raw) return null;
    const target = String(xobjName || '').replace(/^\//, '');
    if (!target) return null;

    const resMatch = raw.match(/\/Resources\s*<<(.*?)>>/s);
    const resBody = resMatch ? resMatch[1] : raw;
    const xoMatch = resBody.match(/\/XObject\s*<<(.*?)>>/s);
    if (!xoMatch) return null;
    const xoBody = xoMatch[1] || '';

    const esc = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const directRe = new RegExp(`\\/${esc}\\s+(\\d+)\\s+(\\d+)\\s+R\\b`);
    const m = xoBody.match(directRe);
    if (m) return `${m[1]} ${m[2]} R`;
    return null;
  }

  _normalizeType(typeToken) {
    if (typeof typeToken !== 'string') return '';
    return typeToken.startsWith('/') ? typeToken.slice(1) : typeToken;
  }

  // Parse a 6-number matrix (e.g. a font's /FontMatrix) from an array or a raw
  // "[a b c d e f]" token. Returns null when it can't.
  _parseFontMatrix(value) {
    if (Array.isArray(value) && value.length >= 6) {
      const m = value.slice(0, 6).map(Number);
      return m.every((n) => Number.isFinite(n)) ? m : null;
    }
    if (typeof value === 'string') {
      const nums = (value.match(/-?\d*\.?\d+(?:e-?\d+)?/gi) || []).map(Number);
      if (nums.length >= 6 && nums.slice(0, 6).every((n) => Number.isFinite(n))) return nums.slice(0, 6);
    }
    return null;
  }

  _getObjectValue(obj, keyName) {
    if (!obj) return null;
    const dict = obj.dict || {};
    const directVal = (dict[keyName] !== undefined && dict[keyName] !== null) ? dict[keyName] : undefined;
    const slashVal = (dict[`/${keyName}`] !== undefined && dict[`/${keyName}`] !== null) ? dict[`/${keyName}`] : undefined;
    const dictVal = directVal !== undefined ? directVal : slashVal;

    // Some parser paths truncate subset font names at '+' (e.g. /ABCDEF+Foo -> /ABCDEF).
    // When that pattern is detected, prefer raw-dictionary extraction.
    if (dictVal !== undefined) {
      const raw = obj.dictStr || obj.raw || '';
      if (typeof dictVal === 'string' && /^\d+$/.test(dictVal.trim()) && raw) {
        const rawVal = this._extractRawDictValue(raw, keyName);
        if (typeof rawVal === 'string' && /^\d+\s+\d+\s+R$/.test(rawVal.trim())) {
          return rawVal;
        }
      }
      const isPossiblyTruncatedSubsetName =
        (keyName === 'BaseFont' || keyName === 'FontName') &&
        typeof dictVal === 'string' &&
        /^\/[A-Z]{6}$/.test(dictVal);
      if (!isPossiblyTruncatedSubsetName) {
        return dictVal;
      }
    }

    const raw = obj.dictStr || obj.raw || '';
    return this._extractRawDictValue(raw, keyName);
  }

  _extractRawDictValue(raw, keyName) {
    if (typeof raw !== 'string' || !raw) return null;

    const key = `/${keyName}`;
    let pos = 0;
    while (pos < raw.length) {
      const idx = raw.indexOf(key, pos);
      if (idx < 0) return null;

      const next = raw[idx + key.length] || ' ';
      // The key begins with '/', which is itself a PDF delimiter and cannot
      // appear unescaped inside a name, so the key is a valid name token
      // regardless of the preceding character. Compact dicts write keys with no
      // separator before the leading slash ("/Font/W", ">>/Font", "]/W") — a
      // previous-char boundary check wrongly rejected those and dropped the
      // value (e.g. a CIDFont's whole /W array after "/Type/Font"). Only the
      // NEXT char matters, to avoid matching a longer name that merely starts
      // with this key (e.g. "/W" must not match inside "/WMode").
      const nextOk = /\s|[\/<>\[\]\(\)\r\n]/.test(next);
      if (!nextOk) {
        pos = idx + key.length;
        continue;
      }

      let valueStart = idx + key.length;
      while (valueStart < raw.length && /\s/.test(raw[valueStart])) valueStart++;
      if (valueStart >= raw.length) return null;

      return this._readRawValueToken(raw, valueStart);
    }

    return null;
  }

  _readRawValueToken(raw, start) {
    if (start >= raw.length) return null;

    const tail = raw.slice(start);
    const refMatch = tail.match(/^(\d+\s+\d+\s+R)\b/);
    if (refMatch) {
      return refMatch[1];
    }

    const ch = raw[start];

    if (ch === '[') {
      let depth = 0;
      for (let i = start; i < raw.length; i++) {
        if (raw[i] === '[') depth++;
        else if (raw[i] === ']') {
          depth--;
          if (depth === 0) return raw.slice(start, i + 1);
        }
      }
      return raw.slice(start);
    }

    if (ch === '<' && raw[start + 1] === '<') {
      let depth = 0;
      for (let i = start; i < raw.length - 1; i++) {
        if (raw[i] === '<' && raw[i + 1] === '<') {
          depth++;
          i++;
          continue;
        }
        if (raw[i] === '>' && raw[i + 1] === '>') {
          depth--;
          i++;
          if (depth === 0) return raw.slice(start, i + 1);
        }
      }
      return raw.slice(start);
    }

    if (ch === '<') {
      const end = raw.indexOf('>', start + 1);
      return end >= 0 ? raw.slice(start, end + 1) : raw.slice(start);
    }

    if (ch === '(') {
      let depth = 0;
      let escaped = false;
      for (let i = start; i < raw.length; i++) {
        const c = raw[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (c === '\\') {
          escaped = true;
          continue;
        }
        if (c === '(') depth++;
        else if (c === ')') {
          depth--;
          if (depth === 0) return raw.slice(start, i + 1);
        }
      }
      return raw.slice(start);
    }

    let end = start;
    while (end < raw.length && !/\s/.test(raw[end]) && !/[<>\[\]\(\)]/.test(raw[end])) {
      end++;
    }
    return raw.slice(start, end);
  }

  _extractNumberArray(value) {
    if (Array.isArray(value)) {
      const out = value.map(Number).filter(n => Number.isFinite(n));
      return out.length ? out : null;
    }

    if (typeof value === 'string') {
      const nums = value.match(/-?\d*\.?\d+/g);
      if (!nums) return null;
      const out = nums.map(Number).filter(n => Number.isFinite(n));
      return out.length ? out : null;
    }

    return null;
  }

  _isLikelyContentStream(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return false;

    const sampleSize = Math.min(bytes.length, 4096);
    let printable = 0;
    for (let i = 0; i < sampleSize; i++) {
      const b = bytes[i];
      if (b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)) {
        printable++;
      }
    }
    const ratio = printable / sampleSize;
    const text = new TextDecoder('latin1').decode(bytes.subarray(0, sampleSize));
    if (/\b(BT|ET|Tf|Td|Tm|Tj|TJ|cm|q|Q|Do|re|m|l|S|f)\b/.test(text)) return true;
    // Lower threshold fallback for streams with escaped/high-byte string data.
    return ratio >= 0.35;
  }

  _extractRefs(value) {
    if (!value) return [];

    if (typeof value === 'object' && Number.isFinite(value.ref)) {
      return [{ ref: value.ref, gen: Number.isFinite(value.gen) ? value.gen : 0 }];
    }

    if (typeof value !== 'string') return [];

    const refs = [];
    const re = /(\d+)\s+(\d+)\s+R/g;
    let m;
    while ((m = re.exec(value)) !== null) {
      refs.push({ ref: parseInt(m[1], 10), gen: parseInt(m[2], 10) });
    }
    return refs;
  }

  _resolveObject(refToken) {
    const refs = this._extractRefs(refToken);
    if (refs.length === 0) return null;
    const ref = refs[0];
    const key = `${ref.ref} ${ref.gen || 0}`;
    return this.writer.objects.get(key) || this.writer.objects.get(`${ref.ref} 0`) || null;
  }

  _resolveValueToDict(value) {
    if (!value) return null;

    if (typeof value === 'object' && !Array.isArray(value) && !Number.isFinite(value.ref)) {
      return value;
    }

    if (typeof value === 'string' && value.trim().startsWith('<<') && typeof this.writer.parseDict === 'function') {
      try {
        return this.writer.parseDict(value);
      } catch (e) {
        return null;
      }
    }

    const viaRef = this._resolveObject(value);
    if (viaRef?.dict) return viaRef.dict;

    return null;
  }

  _resolveResourcesDictString(pageObj, resources, requireXObjectName) {
    // When resolving an XObject drawn inside a Form XObject, the relevant
    // /Resources are the FORM's (passed as `resources`), not the page's — the
    // page only maps the top-level form (e.g. /X2), so preferring the page would
    // leave a nested image's name (e.g. /X0) unresolvable ("missing key for X0")
    // and the image would render blank. If a target name is given and the passed
    // resources actually contain it, use those.
    if (requireXObjectName) {
      const dict = this._resolveValueToDict(resources) || resources || null;
      const xobj = dict && (dict.XObject || dict['/XObject']);
      const xobjDict = xobj ? (this._resolveValueToDict(xobj) || xobj) : null;
      const name = String(requireXObjectName).replace(/^\//, '');
      if (xobjDict && typeof xobjDict === 'object' &&
          (Object.prototype.hasOwnProperty.call(xobjDict, name) ||
           Object.prototype.hasOwnProperty.call(xobjDict, '/' + name))) {
        const serialized = this._resolveResourcesDictString(null, resources);
        if (serialized) return serialized;
      }
    }
    // Prefer the exact inherited /Resources dictionary for robust XObject lookup.
    if (pageObj) {
      const rawToken = this._getInheritedPageRawValue(pageObj, 'Resources');
      if (typeof rawToken === 'string' && rawToken.trim()) {
        const token = rawToken.trim();
        if (token.startsWith('<<')) return token;
        if (/^\d+\s+\d+\s+R$/.test(token)) {
          const resObj = this._resolveObject(token);
          const dictText = resObj ? (resObj.dictStr || resObj.raw || '') : '';
          if (dictText) return dictText;
        }
      }
    }

    // Fallback: serialize parsed resources object to PDF-like dictionary text.
    const dict = this._resolveValueToDict(resources) || resources || null;
    if (!dict || typeof dict !== 'object') return '';
    const sections = ['XObject', 'Font', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading'];
    const formatValue = (value) => {
      if (value === null || value === undefined) return '';
      if (typeof value === 'string') {
        const v = value.trim();
        if (/^\d+\s+\d+\s+R$/.test(v) || v.startsWith('<<') || v.startsWith('[') || v.startsWith('/')) {
          return v;
        }
        return '/' + v;
      }
      if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
      if (Array.isArray(value)) {
        const items = value.map((item) => formatValue(item)).filter(Boolean);
        return `[ ${items.join(' ')} ]`;
      }
      if (typeof value === 'object') {
        const parts = [];
        for (const [k, v] of Object.entries(value)) {
          if (k.startsWith('/')) continue;
          const name = String(k || '').replace(/^\//, '');
          const vv = formatValue(v);
          if (!name || !vv) continue;
          parts.push(`/${name} ${vv}`);
        }
        return `<< ${parts.join(' ')} >>`;
      }
      return '';
    };
    const top = [];
    for (const section of sections) {
      const value = dict[section] !== undefined ? dict[section] : dict['/' + section];
      const rendered = formatValue(value);
      if (rendered) top.push(`/${section} ${rendered}`);
    }
    return top.length ? `<< ${top.join(' ')} >>` : '';
  }

  _getInheritedPageValue(pageObj, keyName) {
    let current = pageObj;
    const visited = new Set();

    while (current) {
      const direct = this._getObjectValue(current, keyName);
      if (direct !== undefined && direct !== null) {
        return direct;
      }

      const parentRef = this._getObjectValue(current, 'Parent');
      const refs = this._extractRefs(parentRef);
      if (refs.length === 0) break;

      const parentKey = `${refs[0].ref} ${refs[0].gen || 0}`;
      if (visited.has(parentKey)) break;
      visited.add(parentKey);

      current = this._resolveObject(refs[0]);
    }

    return null;
  }

  _getPageObjects() {
    if (this._cachedPageObjects) return this._cachedPageObjects;

    const pages = [];
    const visited = new Set();

    // Prefer the canonical page tree from trailer Root -> Catalog -> Pages.
    if (this.writer?.rootNum) {
      const catalog = this.writer.objects.get(`${this.writer.rootNum} 0`);
      const pagesRootRef = this._getObjectValue(catalog, 'Pages');
      const stack = this._extractRefs(pagesRootRef);

      while (stack.length > 0) {
        const ref = stack.pop();
        const key = `${ref.ref} ${ref.gen || 0}`;
        if (visited.has(key)) continue;
        visited.add(key);

        const obj = this.writer.objects.get(key) || this.writer.objects.get(`${ref.ref} 0`);
        if (!obj) continue;

        const type = this._normalizeType(this._getObjectValue(obj, 'Type'));
        if (type === 'Page') {
          pages.push(obj);
          continue;
        }

        // Traverse Pages tree nodes via /Kids.
        const kids = this._getObjectValue(obj, 'Kids');
        const kidRefs = this._extractRefs(kids);
        for (let i = kidRefs.length - 1; i >= 0; i--) {
          stack.push(kidRefs[i]);
        }
      }
    }

    // Fallback: scan all objects if tree traversal found nothing.
    if (pages.length === 0) {
      for (const [key, obj] of this.writer.objects) {
        const type = this._normalizeType(this._getObjectValue(obj, 'Type'));
        if (type === 'Page') {
          pages.push(obj);
        }
      }
    }

    this._cachedPageObjects = pages;
    return pages;
  }
}

// ============================================================================
// Export
// ============================================================================

if (typeof window !== 'undefined') {
  window.PDFToMakerConverter = PDFToMakerConverter;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PDFToMakerConverter };
}
