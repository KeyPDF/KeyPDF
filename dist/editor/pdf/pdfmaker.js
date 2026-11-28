"use strict";

/**
 * PDF Maker Module
 *
 * Create PDFs from scratch using canvas-based authoring
 * Provides real-time preview and direct PDF object generation
 *
 * Classes:
 * - PDFMaker: Core authoring engine for managing pages and elements
 * - CanvasPreview: Real-time canvas preview with PDF coordinate system
 * - PDFGenerator: Generates complete PDF from canvas state
 * - ImageEmbedder: Embeds images into PDF
 */

// ============================================================================
// PDFMaker Class
// ============================================================================

class PDFMaker {
  constructor() {
    this.pages = [];
    this.currentPage = null;
    this.currentPageIndex = -1;
    this.defaultFont = 'Helvetica';
    this.defaultFontSize = 12;
  }

  /**
   * Create a new page
   * @param {number} width - Page width in points (default: 612 = Letter width)
   * @param {number} height - Page height in points (default: 792 = Letter height)
   * @returns {object} Page object
   */
  createPage(width = 612, height = 792) {
    const page = {
      width,
      height,
      mediaBox: [0, 0, width, height],
      elements: [],
      metadata: {
        created: new Date(),
        modified: new Date()
      }
    };

    this.pages.push(page);
    this.currentPageIndex = this.pages.length - 1;
    this.currentPage = page;

    console.log(`Created page ${this.currentPageIndex + 1}: ${width}x${height}pt`);
    return page;
  }

  /**
   * Switch to a specific page
   */
  selectPage(index) {
    if (index >= 0 && index < this.pages.length) {
      this.currentPageIndex = index;
      this.currentPage = this.pages[index];
      return this.currentPage;
    }
    return null;
  }

  /**
   * Get current page or create one if none exists
   */
  ensurePage() {
    if (!this.currentPage) {
      this.createPage();
    }
    return this.currentPage;
  }

  /**
   * Add text element to current page
   */
  addTextElement(text, x, y, options = {}) {
    const page = this.ensurePage();

    const element = {
      type: 'text',
      text: String(text),
      x: Number(x),
      y: Number(y),
      font: options.font || this.defaultFont,
      displayFontName: options.displayFontName || options.font || this.defaultFont,
      fontWeight: options.fontWeight || '',
      fontStyle: options.fontStyle || '',
      fontSize: options.fontSize || this.defaultFontSize,
      color: options.color || [0, 0, 0], // RGB
      align: options.align || 'left',
      rotation: options.rotation || 0,
      width: Number.isFinite(Number(options.width)) ? Number(options.width) : undefined,
      height: Number.isFinite(Number(options.height)) ? Number(options.height) : undefined,
      actualAscent: Number.isFinite(Number(options.actualAscent)) ? Number(options.actualAscent) : undefined,
      ascentRatio: Number.isFinite(Number(options.ascentRatio)) ? Number(options.ascentRatio) : undefined,
      lineHeight: Number.isFinite(Number(options.lineHeight)) ? Number(options.lineHeight) : undefined,
      charSpacing: Number.isFinite(Number(options.charSpacing)) ? Number(options.charSpacing) : 0,
      wordSpacing: Number.isFinite(Number(options.wordSpacing)) ? Number(options.wordSpacing) : 0,
      textDecoration: options.textDecoration || '',
      sourcePdfFontMetrics: options.sourcePdfFontMetrics || null,
      id: this._generateId()
    };

    page.elements.push(element);
    page.metadata.modified = new Date();

    if (typeof window !== 'undefined' && window.PDFMAKER_DEBUG) {
      console.log('Added text element:', element);
    }
    return element;
  }

  /**
   * Add image element to current page
   */
  addImageElement(imageData, x, y, width, height, options = {}) {
    const page = this.ensurePage();

    const element = {
      type: 'image',
      data: imageData, // Can be: Image, Canvas, ImageData, or data URL
      x: Number(x),
      y: Number(y),
      width: Number(width),
      height: Number(height),
      rotation: options.rotation || 0,
      opacity: options.opacity !== undefined ? options.opacity : 1,
      id: this._generateId()
    };

    page.elements.push(element);
    page.metadata.modified = new Date();

    console.log('Added image element:', element.id);
    return element;
  }

  /**
   * Add rectangle shape
   */
  addRectangle(x, y, width, height, options = {}) {
    const page = this.ensurePage();

    const element = {
      type: 'rectangle',
      x: Number(x),
      y: Number(y),
      width: Number(width),
      height: Number(height),
      fillColor: options.fillColor || null,
      strokeColor: Object.prototype.hasOwnProperty.call(options, 'strokeColor') ? options.strokeColor : [0, 0, 0],
      lineWidth: options.lineWidth || 1,
      id: this._generateId()
    };

    page.elements.push(element);
    page.metadata.modified = new Date();

    return element;
  }

  /**
   * Add line shape
   */
  addLine(x1, y1, x2, y2, options = {}) {
    const page = this.ensurePage();

    const element = {
      type: 'line',
      x1: Number(x1),
      y1: Number(y1),
      x2: Number(x2),
      y2: Number(y2),
      strokeColor: options.strokeColor || [0, 0, 0],
      lineWidth: options.lineWidth || 1,
      id: this._generateId()
    };

    page.elements.push(element);
    page.metadata.modified = new Date();

    return element;
  }

  /**
   * Remove element by ID
   */
  removeElement(elementId) {
    if (!this.currentPage) return false;

    const index = this.currentPage.elements.findIndex(el => el.id === elementId);
    if (index >= 0) {
      this.currentPage.elements.splice(index, 1);
      this.currentPage.metadata.modified = new Date();
      return true;
    }
    return false;
  }

  /**
   * Update element by ID
   */
  updateElement(elementId, updates) {
    if (!this.currentPage) return false;

    const element = this.currentPage.elements.find(el => el.id === elementId);
    if (element) {
      Object.assign(element, updates);
      this.currentPage.metadata.modified = new Date();
      return true;
    }
    return false;
  }

  /**
   * Clear all elements on current page
   */
  clearPage() {
    if (this.currentPage) {
      this.currentPage.elements = [];
      this.currentPage.metadata.modified = new Date();
    }
  }

  /**
   * Delete current page
   */
  deletePage() {
    if (this.pages.length > 0 && this.currentPageIndex >= 0) {
      this.pages.splice(this.currentPageIndex, 1);

      if (this.pages.length > 0) {
        this.currentPageIndex = Math.min(this.currentPageIndex, this.pages.length - 1);
        this.currentPage = this.pages[this.currentPageIndex];
      } else {
        this.currentPageIndex = -1;
        this.currentPage = null;
      }
    }
  }

  /**
   * Get page count
   */
  getPageCount() {
    return this.pages.length;
  }

  /**
   * Generate unique ID for elements
   */
  _generateId() {
    return 'el_' + Math.random().toString(36).substr(2, 9) + '_' + Date.now();
  }

  /**
   * Preset page sizes
   */
  static get PageSizes() {
    return {
      LETTER: { width: 612, height: 792 },      // 8.5" x 11"
      LEGAL: { width: 612, height: 1008 },      // 8.5" x 14"
      A4: { width: 595, height: 842 },          // 210mm x 297mm
      A3: { width: 842, height: 1191 },         // 297mm x 420mm
      A5: { width: 420, height: 595 },          // 148mm x 210mm
      TABLOID: { width: 792, height: 1224 },    // 11" x 17"
      LEDGER: { width: 1224, height: 792 }      // 17" x 11"
    };
  }
}

// ============================================================================
// CanvasPreview Class
// ============================================================================

class CanvasPreview {
  constructor(canvas, pdfMaker) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.pdfMaker = pdfMaker;
    this.scale = 1;
    this.showGrid = false;
    this.gridSize = 50; // Grid spacing in points
  }

  /**
   * Render current page to canvas
   */
  render() {
    const page = this.pdfMaker.currentPage;

    if (!page) {
      this.renderEmpty();
      return;
    }

    // Set canvas size to match page (with scaling for display)
    const displayScale = window.devicePixelRatio || 1;
    this.canvas.width = page.width * this.scale * displayScale;
    this.canvas.height = page.height * this.scale * displayScale;

    this.canvas.style.width = (page.width * this.scale) + 'px';
    this.canvas.style.height = (page.height * this.scale) + 'px';

    // Scale context for high-DPI displays
    this.ctx.scale(displayScale * this.scale, displayScale * this.scale);

    // Clear canvas
    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillRect(0, 0, page.width, page.height);

    // Draw grid if enabled
    if (this.showGrid) {
      this.drawGrid(page.width, page.height);
    }

    // Draw all elements
    // IMPORTANT: PDF uses bottom-left origin, canvas uses top-left
    // We flip Y coordinates when rendering
    for (const element of page.elements) {
      this.renderElement(element, page.height);
    }
  }

  /**
   * Render empty canvas
   */
  renderEmpty() {
    this.canvas.width = 600;
    this.canvas.height = 400;
    this.ctx.fillStyle = '#f0f0f0';
    this.ctx.fillRect(0, 0, 600, 400);

    this.ctx.fillStyle = '#666';
    this.ctx.font = '16px sans-serif';
    this.ctx.textAlign = 'center';
    this.ctx.textBaseline = 'middle';
    this.ctx.fillText('No page selected', 300, 200);
  }

  /**
   * Render a single element
   */
  renderElement(element, pageHeight) {
    this.ctx.save();

    switch (element.type) {
      case 'text':
        this.renderText(element, pageHeight);
        break;
      case 'image':
        this.renderImage(element, pageHeight);
        break;
      case 'rectangle':
        this.renderRectangle(element, pageHeight);
        break;
      case 'line':
        this.renderLine(element, pageHeight);
        break;
    }

    this.ctx.restore();
  }

  /**
   * Render text element
   */
  renderText(element, pageHeight) {
    // Convert PDF coordinates (bottom-left) to canvas (top-left)
    const canvasY = pageHeight - element.y;

    // Apply rotation if any
    if (element.rotation) {
      this.ctx.translate(element.x, canvasY);
      this.ctx.rotate((element.rotation * Math.PI) / 180);
      this.ctx.translate(-element.x, -canvasY);
    }

    // Set font and color
    this.ctx.font = `${element.fontSize}px ${element.font}`;
    this.ctx.fillStyle = `rgb(${element.color.map(c => c * 255).join(',')})`;
    this.ctx.textAlign = element.align || 'left';
    this.ctx.textBaseline = 'alphabetic';

    // Support multiline text
    const text = element.text || '';
    const lines = text.split('\n');
    const lineHeight = element.fontSize * 1.2;

    lines.forEach((line, i) => {
      const y = canvasY - (i * lineHeight);
      this.ctx.fillText(line, element.x, y);
    });
  }

  /**
   * Render image element
   */
  async renderImage(element, pageHeight) {
    const canvasY = pageHeight - element.y - element.height;

    try {
      let img;

      if (element.data instanceof HTMLImageElement) {
        img = element.data;
      } else if (element.data instanceof HTMLCanvasElement) {
        img = element.data;
      } else if (typeof element.data === 'string') {
        // Data URL or URL
        img = new Image();
        img.src = element.data;
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
        });
      }

      if (img) {
        this.ctx.globalAlpha = element.opacity !== undefined ? element.opacity : 1;

        if (element.rotation) {
          const cx = element.x + element.width / 2;
          const cy = canvasY + element.height / 2;
          this.ctx.translate(cx, cy);
          this.ctx.rotate((element.rotation * Math.PI) / 180);
          this.ctx.translate(-cx, -cy);
        }

        this.ctx.drawImage(img, element.x, canvasY, element.width, element.height);
      }
    } catch (error) {
      console.error('Error rendering image:', error);
      // Draw placeholder
      this.ctx.strokeStyle = '#ff0000';
      this.ctx.strokeRect(element.x, canvasY, element.width, element.height);
    }
  }

  /**
   * Render rectangle
   */
  renderRectangle(element, pageHeight) {
    const canvasY = pageHeight - element.y - element.height;

    // Fill if fillColor specified
    if (element.fillColor) {
      this.ctx.fillStyle = `rgb(${element.fillColor.map(c => c * 255).join(',')})`;
      this.ctx.fillRect(element.x, canvasY, element.width, element.height);
    }

    // Stroke if strokeColor specified
    if (element.strokeColor) {
      this.ctx.strokeStyle = `rgb(${element.strokeColor.map(c => c * 255).join(',')})`;
      this.ctx.lineWidth = element.lineWidth || 1;
      this.ctx.strokeRect(element.x, canvasY, element.width, element.height);
    }
  }

  /**
   * Render line
   */
  renderLine(element, pageHeight) {
    const canvasY1 = pageHeight - element.y1;
    const canvasY2 = pageHeight - element.y2;

    this.ctx.strokeStyle = `rgb(${element.strokeColor.map(c => c * 255).join(',')})`;
    this.ctx.lineWidth = element.lineWidth || 1;

    this.ctx.beginPath();
    this.ctx.moveTo(element.x1, canvasY1);
    this.ctx.lineTo(element.x2, canvasY2);
    this.ctx.stroke();
  }

  /**
   * Draw grid
   */
  drawGrid(width, height) {
    this.ctx.strokeStyle = '#e0e0e0';
    this.ctx.lineWidth = 0.5;

    // Vertical lines
    for (let x = 0; x <= width; x += this.gridSize) {
      this.ctx.beginPath();
      this.ctx.moveTo(x, 0);
      this.ctx.lineTo(x, height);
      this.ctx.stroke();
    }

    // Horizontal lines
    for (let y = 0; y <= height; y += this.gridSize) {
      this.ctx.beginPath();
      this.ctx.moveTo(0, y);
      this.ctx.lineTo(width, y);
      this.ctx.stroke();
    }
  }

  /**
   * Set display scale
   */
  setScale(scale) {
    this.scale = scale;
    this.render();
  }

  /**
   * Toggle grid
   */
  toggleGrid() {
    this.showGrid = !this.showGrid;
    this.render();
  }
}

// ============================================================================
// PDFGenerator Class
// ============================================================================

class PDFGenerator {
  constructor() {
    this.writer = new PDFObjectWriter();
    this.encoder = new TextEncoder();
    this._measureCtx = null;
  }

  _getMeasureCtx() {
    if (this._measureCtx) return this._measureCtx;
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    this._measureCtx = canvas.getContext('2d');
    return this._measureCtx;
  }

  wrapTextForWidth(text, maxWidth, fontName, fontSize, textOptions = {}) {
    const value = String(text || '');
    const ctx = this._getMeasureCtx();
    if (!ctx || !Number.isFinite(maxWidth) || maxWidth <= 0) {
      return value.split(/\r\n|\r|\n/);
    }

    ctx.font = `${fontSize}px "${fontName}", ${fontName}`;
    const charSpacing = Number.isFinite(Number(textOptions.charSpacing)) ? Number(textOptions.charSpacing) : 0;
    const wordSpacing = Number.isFinite(Number(textOptions.wordSpacing)) ? Number(textOptions.wordSpacing) : 0;
    const limit = Math.max(1, maxWidth);
    const lines = [];
    let line = '';
    const measure = (str) => {
      const value = String(str || '');
      if (!value) return 0;
      let width = ctx.measureText(value).width;
      if (value.length > 1) width += (value.length - 1) * charSpacing;
      const spaces = (value.match(/ /g) || []).length;
      if (spaces > 0) width += spaces * wordSpacing;
      return width;
    };

    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (ch === '\r') continue;
      if (ch === '\n') {
        lines.push(line);
        line = '';
        continue;
      }

      const candidate = line + ch;
      if (line.length > 0 && measure(candidate) > limit) {
        lines.push(line);
        line = ch;
      } else {
        line = candidate;
      }
    }

    lines.push(line);
    return lines;
  }

  /**
   * Generate PDF from PDFMaker state
   * @param {PDFMaker} pdfMaker - PDFMaker instance
   * @returns {Uint8Array} - Complete PDF bytes
   */
  async generate(pdfMaker) {
    console.log('Generating PDF from', pdfMaker.pages.length, 'pages...');

    const doc = new PDFDocumentBuilder();

    // Create pages tree
    const pagesRef = doc.createObject({
      Type: 'Pages',
      Kids: [],
      Count: pdfMaker.pages.length
    });

    const pageRefs = [];

    // Create each page
    for (let i = 0; i < pdfMaker.pages.length; i++) {
      const pageData = pdfMaker.pages[i];
      console.log(`Generating page ${i + 1}...`);

      const { contentRef, resources } = await this.createPageContent(doc, pageData);

      const pageRef = doc.createObject({
        Type: 'Page',
        Parent: { ref: pagesRef.objNum, gen: 0 },
        MediaBox: pageData.mediaBox,
        Contents: { ref: contentRef.objNum, gen: 0 },
        Resources: resources
      });

      pageRefs.push({ ref: pageRef.objNum, gen: 0 });
    }

    // Update Pages tree with Kids
    const pagesObj = doc.objects.get(pagesRef.objNum);
    pagesObj.dict.Kids = pageRefs;

    // Create catalog
    const catalogRef = doc.createObject({
      Type: 'Catalog',
      Pages: { ref: pagesRef.objNum, gen: 0 }
    });

    doc.rootNum = catalogRef.objNum;

    console.log('Building PDF...');
    const pdfBytes = doc.build();
    console.log('PDF generated:', pdfBytes.length, 'bytes');

    return pdfBytes;
  }

  /**
   * Create content stream and resources for a page
   */
  async createPageContent(doc, pageData) {
    const writer = new ContentStreamWriter();
    const fonts = new Map();
    const images = new Map();
    this._usedCharsByFont = new Map();
    this._exportFontManager = null;

    // Each embedded font is created once and then reused. Collect characters
    // from all runs first so later text does not reference absent subset glyphs.
    for (const element of pageData.elements) {
      if (!element || element.type !== 'text') continue;
      if (!this._usedCharsByFont.has(element.font)) {
        this._usedCharsByFont.set(element.font, new Set());
      }
      const usedChars = this._usedCharsByFont.get(element.font);
      for (const ch of String(element.text || '')) {
        usedChars.add(ch.codePointAt(0));
      }
    }

    // Generate content stream operators for each element
    for (const element of pageData.elements) {
      switch (element.type) {
        case 'text':
          await this.addTextToStream(writer, element, fonts, doc);
          break;
        case 'image':
          await this.addImageToStream(writer, element, images, doc);
          break;
        case 'rectangle':
          this.addRectangleToStream(writer, element);
          break;
        case 'line':
          this.addLineToStream(writer, element);
          break;
      }
    }

    // Allow empty content streams when a page has no elements.

    // Get content stream bytes
    const uncompressed = writer.toBytes();

    // Compression (configurable via global flag)
    let compressed = uncompressed;
    let filterDict = {};

    // Set window.DISABLE_PDF_COMPRESSION = true to debug with uncompressed streams
    const shouldCompress = typeof window !== 'undefined' && window.DISABLE_PDF_COMPRESSION !== true;

    if (shouldCompress && typeof fflate !== 'undefined') {
      try {
        // Use zlibSync instead of deflateSync - PDF FlateDecode needs zlib wrapper (0x78 header)
        // deflateSync produces raw deflate (starts with 0x73), zlibSync adds proper header
        compressed = fflate.zlibSync(uncompressed);
        filterDict.Filter = 'FlateDecode';
        console.log(`  Content compressed: ${uncompressed.length} → ${compressed.length} bytes (zlib format)`);
      } catch (err) {
        console.warn('  Compression failed, using uncompressed:', err.message);
        compressed = uncompressed;
        filterDict = {};
      }
    } else {
      console.log(`  Content stream: ${uncompressed.length} bytes (uncompressed)`);
    }

    // Create content stream object
    const contentRef = doc.createObject(filterDict, compressed);

    // Build resources dictionary
    const resources = {};

    // Add fonts
    if (fonts.size > 0) {
      const fontDict = {};
      for (const [name, ref] of fonts) {
        fontDict[name] = { ref: ref.objNum, gen: 0 };
      }
      resources.Font = fontDict;
    }

    // Add images (XObjects)
    if (images.size > 0) {
      const xobjectDict = {};
      for (const [name, ref] of images) {
        xobjectDict[name] = { ref: ref.objNum, gen: 0 };
      }
      resources.XObject = xobjectDict;
    }

    return { contentRef, resources };
  }

  /**
   * Add text element to content stream
   */
  async addTextToStream(writer, element, fonts, doc) {
    const isTrueTypeProgram = (bytes) => {
      if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false;
      const b0 = bytes[0], b1 = bytes[1], b2 = bytes[2], b3 = bytes[3];
      return (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) ||
        (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) ||
        (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31);
    };
    // Ensure font is created
    if (!fonts.has(element.font)) {
      let fontRef = null;
      let fontUsesHexEncoding = false;
      const embedded = element && element.sourcePdfFontMetrics && element.sourcePdfFontMetrics.embeddedFont;
      const canEmbedTrueType = !!(
        embedded &&
        embedded.type === 'truetype' &&
        embedded.bytes instanceof Uint8Array &&
        embedded.bytes.length > 0 &&
        isTrueTypeProgram(embedded.bytes) &&
        typeof window !== 'undefined' &&
        typeof window.CustomFontManager === 'function'
      );
      if (canEmbedTrueType) {
        try {
          if (!this._exportFontManager) this._exportFontManager = new window.CustomFontManager();
          const fontName = String(embedded.name || element.font || 'ImportedFont').trim() || 'ImportedFont';
          if (!this._exportFontManager.fonts.has(fontName)) {
            this._exportFontManager.fonts.set(fontName, {
              data: embedded.bytes.buffer.slice(
                embedded.bytes.byteOffset,
                embedded.bytes.byteOffset + embedded.bytes.byteLength
              ),
              cssLoaded: false
            });
          }
          const usedChars = this._usedCharsByFont && this._usedCharsByFont.get(element.font)
            ? this._usedCharsByFont.get(element.font)
            : new Set(Array.from(String(element.text || '')).map((ch) => ch.codePointAt(0)));
          fontRef = this._exportFontManager.embedFontInPDF(doc, fontName, usedChars);
          fontUsesHexEncoding = !!fontRef;
        } catch (err) {
          console.warn('[PDFMaker] Embedded TrueType export failed, falling back to Type1 font:', err && err.message ? err.message : err);
        }
      }
      if (!fontRef) {
        fontUsesHexEncoding = false;
        fontRef = doc.createObject({
          Type: 'Font',
          Subtype: 'Type1',
          BaseFont: element.font,
          Encoding: 'WinAnsiEncoding'
        });
      }
      fonts.set(element.font, fontRef);
      if (!this._fontHexEncodingByName) this._fontHexEncodingByName = new Map();
      this._fontHexEncodingByName.set(element.font, fontUsesHexEncoding);
    }

    // Source clips each table cell to its column (q <cellRect> W n … Q). Re-emit
    // that clip on save so a long cell does not overflow into the next column in
    // the written PDF (the editor clips it visually via sourceClipRight; the model
    // keeps the full text). Vertically the rect is generous — we only need
    // horizontal clipping, and table rows never overflow up/down.
    const __clipRight = Number(element.sourceClipRight);
    const __clipLeft = Number.isFinite(Number(element.sourceClipLeft)) ? Number(element.sourceClipLeft) : Number(element.x);
    const __hasCellClip = Number.isFinite(__clipRight) && __clipRight > __clipLeft + 0.5;
    if (__hasCellClip) {
      const __fs = Number(element.fontSize) || 12;
      writer.pushGraphicsState();
      writer.rectangle(__clipLeft, Number(element.y) - __fs * 2, __clipRight - __clipLeft, __fs * 4);
      writer.clip();
      writer.endPath();
    }

    writer.beginText();
    writer.setFont(element.font, element.fontSize);
    writer.setNonStrokingColor(...element.color);

    const text = String(element.text || '');
    const lines = element.__noWrapExport
      ? text.split(/\r\n|\r|\n/)
      : this.wrapTextForWidth(text, element.width, element.font, element.fontSize, {
          charSpacing: element.charSpacing,
          wordSpacing: element.wordSpacing
        });
    const lineHeight = Number.isFinite(Number(element.lineHeight)) && Number(element.lineHeight) > 0
      ? Number(element.lineHeight)
      : (element.fontSize * 1.2);

    const debugTextStreams = typeof window !== 'undefined' && window.__KEYPDF_DEBUG_TEXT_STREAMS === true;
    if (debugTextStreams) {
      console.log('[addTextToStream] Text:', JSON.stringify(text));
      console.log('[addTextToStream] Lines:', lines.length, lines);
    }
    const useHexEncoding = !!(this._fontHexEncodingByName && this._fontHexEncodingByName.get(element.font));
    const useSourceTextArray = Array.isArray(element.sourceTextArray) &&
      String(element.sourceTextArrayText || '') === text &&
      lines.length === 1;

    lines.forEach((line, i) => {
      // Set text position for each line (PDF coordinates)
      const y = element.y - (i * lineHeight);
      let matrix = [1, 0, 0, 1, element.x, y];

      if (element.rotation) {
        const rad = (element.rotation * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        matrix = [cos, sin, -sin, cos, element.x, y];
      }

      if (debugTextStreams) console.log(`[addTextToStream] Line ${i}: "${line}" at y=${y}`);
      writer.setTextMatrix(...matrix);
      // Tw/Tc are TEXT STATE: they persist across BT/ET, so once any run in
      // this stream sets them, every later zero-spacing run must reset them
      // explicitly or it inherits the previous run's tracking.
      const __ws = Number(element.wordSpacing) || 0;
      const __cs = Number(element.charSpacing) || 0;
      const __hasSpacing = Math.abs(__ws) > 0.0001 || Math.abs(__cs) > 0.0001;
      if (useSourceTextArray) {
        writer.setWordSpacing(__ws);
        writer.setCharSpacing(__cs);
        writer.__kpSpacingDirty = __hasSpacing;
        writer.showTextArray(element.sourceTextArray, useHexEncoding);
      } else if (__hasSpacing || writer.__kpSpacingDirty) {
        writer.showTextWithSpacing(__ws, __cs, line, useHexEncoding);
        writer.__kpSpacingDirty = __hasSpacing;
      } else {
        writer.showText(line, useHexEncoding);
      }
    });

    writer.endText();

    const decoration = String(element.textDecoration || '');
    if (decoration.includes('underline') || decoration.includes('line-through')) {
      writer.pushGraphicsState();
      writer.setStrokingColor(...element.color);
      writer.setLineWidth(Math.max(0.5, Number(element.fontSize) / 16));
      lines.forEach((line, i) => {
        const y = element.y - (i * lineHeight);
        // Underline/strike must match the TEXT length, not the element's box
        // width (which is often the full textbox and produced lines running
        // far past the last glyph). Measure the actual chunk; the char-count
        // heuristic is only the no-canvas fallback.
        let measuredWidth = 0;
        const measureCtx = this._getMeasureCtx ? this._getMeasureCtx() : null;
        if (measureCtx) {
          measureCtx.font = `${Number(element.fontSize) || 12}px "${element.font}", ${element.font}`;
          measuredWidth = measureCtx.measureText(String(line)).width +
            Math.max(0, String(line).length - 1) * (Number(element.charSpacing) || 0);
        }
        const estimatedWidth = measuredWidth > 0
          ? measuredWidth
          : Math.max(Number(element.fontSize) * 0.25,
              String(line).length * Number(element.fontSize) * 0.52 +
              Math.max(0, String(line).length - 1) * (Number(element.charSpacing) || 0));
        if (decoration.includes('underline')) {
          writer.moveTo(element.x, y - Number(element.fontSize) * 0.14);
          writer.lineTo(element.x + estimatedWidth, y - Number(element.fontSize) * 0.14);
          writer.stroke();
        }
        if (decoration.includes('line-through')) {
          writer.moveTo(element.x, y + Number(element.fontSize) * 0.3);
          writer.lineTo(element.x + estimatedWidth, y + Number(element.fontSize) * 0.3);
          writer.stroke();
        }
      });
      writer.popGraphicsState();
    }

    if (__hasCellClip) writer.popGraphicsState();
  }

  /**
   * Add image element to content stream
   */
  async addImageToStream(writer, element, images, doc) {
    // Create unique name for this image
    const imageName = `Im${images.size}`;

    // Embed image as XObject
    const imageRef = await this.embedImage(doc, element.data, element.width, element.height);
    images.set(imageName, imageRef);

    // Draw image using transformation matrix
    writer.pushGraphicsState();

    if (element.opacity !== undefined && element.opacity < 1) {
      // Would need ExtGState for opacity - simplified for now
    }

    // Transform: scale to width/height and position
    writer.setMatrix(element.width, 0, 0, element.height, element.x, element.y);
    writer.drawXObject(imageName);

    writer.popGraphicsState();
  }

  /**
   * Add rectangle to content stream
   */
  addRectangleToStream(writer, element) {
    writer.pushGraphicsState();

    if (element.fillColor) {
      writer.setNonStrokingColor(...element.fillColor);
      writer.rectangle(element.x, element.y, element.width, element.height);
      writer.fill();
    }

    if (element.strokeColor) {
      writer.setStrokingColor(...element.strokeColor);
      writer.setLineWidth(element.lineWidth || 1);
      writer.rectangle(element.x, element.y, element.width, element.height);
      writer.stroke();
    }

    writer.popGraphicsState();
  }

  /**
   * Add line to content stream
   */
  addLineToStream(writer, element) {
    writer.pushGraphicsState();
    writer.setStrokingColor(...element.strokeColor);
    writer.setLineWidth(element.lineWidth || 1);
    writer.moveTo(element.x1, element.y1);
    writer.lineTo(element.x2, element.y2);
    writer.stroke();
    writer.popGraphicsState();
  }

  /**
   * Embed image as PDF XObject
   */
  async embedImage(doc, imageData, displayWidth, displayHeight) {
    // Get image pixels
    const { pixels, width, height } = await this.getImagePixels(imageData);

    console.log(`  Embedding image: ${width}x${height}, ${pixels.length} RGBA bytes`);

    // Extract RGB and alpha channels
    const { rgbData, alphaData, hasTransparency } = this.extractImageData(pixels);
    console.log(`  Extracted RGB data: ${rgbData.length} bytes (should be ${width * height * 3})`);

    if (hasTransparency) {
      console.log(`  Image has transparency, creating SMask (${alphaData.length} bytes)`);
    }

    // Check if compression should be disabled (same flag as content streams)
    const shouldCompress = typeof window !== 'undefined' && window.DISABLE_PDF_COMPRESSION !== true;

    // Compress RGB data
    let compressedRGB = rgbData;
    let filterDict = {};

    if (shouldCompress && typeof fflate !== 'undefined') {
      try {
        compressedRGB = fflate.zlibSync(rgbData);
        filterDict.Filter = 'FlateDecode';
        console.log(`  Image compressed: ${rgbData.length} → ${compressedRGB.length} bytes (zlib format)`);
      } catch (err) {
        console.warn('  Image compression failed, using uncompressed:', err.message);
        compressedRGB = rgbData;
        filterDict = {};
      }
    } else {
      console.log(`  Image uncompressed: ${rgbData.length} bytes`);
    }

    // Create SMask if image has transparency
    let smaskRef = null;
    if (hasTransparency) {
      smaskRef = await this.createSMask(doc, alphaData, width, height, shouldCompress);
      console.log(`  SMask created: object ${smaskRef.objNum}`);
    }

    // Build image dictionary
    const imageDict = {
      Type: 'XObject',
      Subtype: 'Image',
      Width: width,
      Height: height,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
      ...filterDict
    };

    // Add SMask reference if transparent
    if (smaskRef) {
      imageDict.SMask = { ref: smaskRef.objNum, gen: 0 };
    }

    return doc.createObject(imageDict, compressedRGB);
  }

  /**
   * Create SMask (Soft Mask) XObject for transparency
   */
  async createSMask(doc, alphaData, width, height, shouldCompress) {
    let compressedAlpha = alphaData;
    let filterDict = {};

    if (shouldCompress && typeof fflate !== 'undefined') {
      try {
        compressedAlpha = fflate.zlibSync(alphaData);
        filterDict.Filter = 'FlateDecode';
        console.log(`  SMask compressed: ${alphaData.length} → ${compressedAlpha.length} bytes`);
      } catch (err) {
        console.warn('  SMask compression failed, using uncompressed:', err.message);
        compressedAlpha = alphaData;
        filterDict = {};
      }
    }

    const smaskDict = {
      Type: 'XObject',
      Subtype: 'Image',
      Width: width,
      Height: height,
      ColorSpace: 'DeviceGray',
      BitsPerComponent: 8,
      ...filterDict
    };

    return doc.createObject(smaskDict, compressedAlpha);
  }

  /**
   * Get image pixels from various sources
   */
  async getImagePixels(imageData) {
    if (imageData instanceof HTMLImageElement) {
      return this.imageToPixels(imageData);
    } else if (imageData instanceof HTMLCanvasElement) {
      return this.canvasToPixels(imageData);
	    } else if (typeof imageData === 'string') {
	      // Data URL or URL
	      const img = new Image();
	      await new Promise((resolve, reject) => {
	        img.onload = resolve;
	        img.onerror = () => reject(new Error('Could not load image for PDF export.'));
	        img.src = imageData;
	      });
	      return this.imageToPixels(img);
    } else if (imageData instanceof ImageData) {
      return {
        pixels: imageData.data,
        width: imageData.width,
        height: imageData.height
      };
    }

    throw new Error('Unsupported image data type');
  }

  /**
   * Convert Image to pixels
   */
  imageToPixels(img) {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return {
      pixels: imageData.data,
      width: canvas.width,
      height: canvas.height
    };
  }

  /**
   * Convert Canvas to pixels
   */
  canvasToPixels(canvas) {
    const ctx = canvas.getContext('2d');
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return {
      pixels: imageData.data,
      width: canvas.width,
      height: canvas.height
    };
  }

  /**
   * Extract RGB and alpha data from RGBA pixels
   * Returns: { rgbData, alphaData, hasTransparency }
   */
  extractImageData(pixels) {
    const rgbData = new Uint8Array((pixels.length / 4) * 3);
    const alphaData = new Uint8Array(pixels.length / 4);
    let hasTransparency = false;
    let j = 0;
    let k = 0;

    for (let i = 0; i < pixels.length; i += 4) {
      rgbData[j++] = pixels[i];     // R
      rgbData[j++] = pixels[i + 1]; // G
      rgbData[j++] = pixels[i + 2]; // B
      alphaData[k++] = pixels[i + 3]; // A

      // Check if any pixel has transparency
      if (pixels[i + 3] < 255) {
        hasTransparency = true;
      }
    }

    return { rgbData, alphaData, hasTransparency };
  }

  /**
   * Create a PDF page from interactive canvas elements
   * @param {PDFDocumentBuilder} doc - PDF document builder
   * @param {Array} elements - Array of InteractiveElement objects
   * @param {number} pageWidth - Page width in points
   * @param {number} pageHeight - Page height in points
   * @param {Object} fonts - Font references map
   * @param {Set} customFontNames - Set of custom (Type0) font names that need hex encoding
   * @returns {Object} Page reference
   */
  async createPageFromElements(doc, elements, pageWidth, pageHeight, fonts, customFontNames = new Set()) {
    const writer = new ContentStreamWriter();
    const usedFonts = new Set();
    const images = {};

    // Process each element
    for (const element of elements) {
      writer.pushGraphicsState();

      // Apply rotation if present
      if (element.rotation) {
        const rad = element.rotation * Math.PI / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const cx = element.x + element.width / 2;
        const cy = element.y + element.height / 2;

        // Translate to center, rotate, translate back
        writer.setMatrix(1, 0, 0, 1, cx, cy);
        writer.setMatrix(cos, sin, -sin, cos, 0, 0);
        writer.setMatrix(1, 0, 0, 1, -cx, -cy);
      }

      switch (element.type) {
        case 'text':
          writer.beginText();

          // Use appropriate font name for PDF
          const fontName = element.font;
          const pdfFontName = fontName.includes('-') &&
                             (fontName.startsWith('Helvetica') ||
                              fontName.startsWith('Times') ||
                              fontName.startsWith('Courier'))
            ? fontName.replace('-', '')
            : fontName;

          writer.setFont(pdfFontName, element.fontSize);
          usedFonts.add(fontName);

          // Set color
          if (element.color) {
            writer.setNonStrokingColor(...element.color);
          }

          // Position text (flip Y coordinate for PDF)
          // Canvas uses textBaseline='top', so element.y is the TOP of the text
          // PDF positions text at baseline, which is actualAscent below the top
          // Use measured actualAscent if available, otherwise estimate at 75% of fontSize
          const ascent = Number.isFinite(Number(element.actualAscent)) && Number(element.actualAscent) > 0
            ? Number(element.actualAscent)
            : (Number.isFinite(Number(element.ascentRatio)) && Number(element.ascentRatio) > 0
              ? element.fontSize * Number(element.ascentRatio)
              : (element.fontSize * 0.75));
          // Use hex encoding for Type0 fonts (custom fonts)
          const isCustomFont = customFontNames.has(fontName);
          const text = String(element.text || '');
          const lines = this.wrapTextForWidth(text, element.width, fontName, element.fontSize, {
            charSpacing: element.charSpacing,
            wordSpacing: element.wordSpacing
          });
          const lineHeight = Number.isFinite(Number(element.lineHeight)) && Number(element.lineHeight) > 0
            ? Number(element.lineHeight)
            : (element.fontSize * 1.2);
          const baseY = pageHeight - element.y - ascent;
          lines.forEach((line, i) => {
            writer.setTextMatrix(1, 0, 0, 1, element.x, baseY - (i * lineHeight));
            if (!isCustomFont && (Math.abs(Number(element.wordSpacing) || 0) > 0.0001 || Math.abs(Number(element.charSpacing) || 0) > 0.0001)) {
              writer.showTextWithSpacing(Number(element.wordSpacing) || 0, Number(element.charSpacing) || 0, line);
            } else {
              writer.showText(line, isCustomFont);
            }
          });
          writer.endText();
          break;

        case 'image':
          // Create image object if not already created
          const imgKey = `Img${Object.keys(images).length + 1}`;
          if (!images[imgKey]) {
            const imageRef = await this.embedImage(doc, element.imageData, element.width, element.height);
            images[imgKey] = imageRef;
          }

          // Draw image (flip Y coordinate)
          const imgY = pageHeight - element.y - element.height;
          writer.setMatrix(element.width, 0, 0, element.height, element.x, imgY);
          writer.drawXObject(imgKey);
          break;

        case 'rectangle':
          // Flip Y coordinate
          const rectY = pageHeight - element.y - element.height;

          if (element.fillColor) {
            writer.setNonStrokingColor(...element.fillColor);
            writer.rectangle(element.x, rectY, element.width, element.height);
            writer.fill();
          }

          if (element.strokeColor) {
            writer.setStrokingColor(...element.strokeColor);
            writer.setLineWidth(element.lineWidth || 1);
            writer.rectangle(element.x, rectY, element.width, element.height);
            writer.stroke();
          }
          break;

        case 'line':
          // Flip Y coordinates
          const lineY1 = pageHeight - element.y;
          const lineY2 = pageHeight - element.y2;

          writer.setStrokingColor(...element.strokeColor);
          writer.setLineWidth(element.lineWidth || 1);
          writer.moveTo(element.x, lineY1);
          writer.lineTo(element.x2, lineY2);
          writer.stroke();
          break;
      }

      writer.popGraphicsState();
    }

    // Allow empty content streams when a page has no elements.

    // Create content stream
    const uncompressed = writer.toBytes();
    let compressed = uncompressed;
    let filterDict = {};

    const shouldCompress = typeof window !== 'undefined' && window.DISABLE_PDF_COMPRESSION !== true;
    if (shouldCompress && typeof fflate !== 'undefined') {
      try {
        compressed = fflate.zlibSync(uncompressed);
        filterDict.Filter = 'FlateDecode';
      } catch (err) {
        console.warn('Compression failed:', err);
      }
    }

    const contentRef = doc.createObject(filterDict, compressed);

    // Build resources
    const resources = {
      Font: {},
      ...(Object.keys(images).length > 0 && {XObject: {}})
    };

    // Add used fonts
    for (const fontName of usedFonts) {
      if (fonts[fontName]) {
        // For standard fonts, remove hyphens (Helvetica-Bold -> HelveticaBold)
        // For custom fonts, use name as-is
        const pdfFontName = fontName.includes('-') &&
                           (fontName.startsWith('Helvetica') ||
                            fontName.startsWith('Times') ||
                            fontName.startsWith('Courier'))
          ? fontName.replace('-', '')
          : fontName;

        resources.Font[pdfFontName] = {ref: fonts[fontName].objNum, gen: 0};
      }
    }

    // Add images
    for (const [imgKey, imgRef] of Object.entries(images)) {
      resources.XObject[imgKey] = {ref: imgRef.objNum, gen: 0};
    }

    // Create page
    const pageRef = doc.createObject({
      Type: 'Page',
      MediaBox: [0, 0, pageWidth, pageHeight],
      Contents: {ref: contentRef.objNum, gen: 0},
      Resources: resources
    });

    return pageRef;
  }
}

// ============================================================================
// Export to global scope
// ============================================================================

if (typeof window !== 'undefined') {
  window.PDFMaker = PDFMaker;
  window.CanvasPreview = CanvasPreview;
  window.PDFGenerator = PDFGenerator;
}

// Export for module usage
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PDFMaker,
    CanvasPreview,
    PDFGenerator
  };
}
