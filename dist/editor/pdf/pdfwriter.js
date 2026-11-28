"use strict";

function normalizePdfVersionToken(value) {
  if (value === null || value === undefined) return null;
  let s = String(value).trim();
  if (!s) return null;
  if (s.startsWith('/')) s = s.slice(1);
  return /^\d+\.\d+$/.test(s) ? s : null;
}

/**
 * PDF Writer Module
 *
 * Core PDF writing engine that reverses the parsing logic in main.js
 * Creates PDF objects, content streams, xref tables, and complete PDF files
 *
 * Classes:
 * - PDFObjectWriter: Serializes JavaScript objects to PDF syntax
 * - ContentStreamWriter: Generates PDF operator sequences
 * - XRefBuilder: Builds cross-reference tables
 * - PDFDocumentBuilder: Assembles complete PDF files
 * - IncrementalUpdater: Appends changes to existing PDFs
 */

// ============================================================================
// PDFObjectWriter Class
// ============================================================================

class PDFObjectWriter {
  constructor() {
    this.encoder = new TextEncoder();
  }

  /**
   * Serialize a JavaScript object to PDF dictionary syntax
   * Example: {Type: 'Page', MediaBox: [0, 0, 612, 792]}
   *       → <<
   *           /Type /Page
   *           /MediaBox [0 0 612 792]
   *         >>
   */
  serializeDictionary(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('serializeDictionary requires an object');
    }

    const parts = ['<<'];

    for (const [key, value] of Object.entries(obj)) {
      // Skip undefined/null values
      if (value === undefined || value === null) continue;

      // Key is always a name
      const keyStr = this.serializeName(key);

      // Value can be any PDF type
      const valueStr = this.serializeValue(value);

      // Add line break
      parts.push(`\n${keyStr} ${valueStr}`);
    }

    // Close dictionary
    parts.push('\n>>');
    return parts.join('');
  }

  /**
   * Serialize any PDF value (detects type automatically)
   */
  serializeValue(value) {
    if (value === null || value === undefined) {
      return 'null';
    }

    // Check for indirect reference object {ref: num, gen: gen}
    if (typeof value === 'object' && 'ref' in value) {
      return this.serializeRef(value.ref, value.gen || 0);
    }

    if (Array.isArray(value)) {
      return this.serializeArray(value);
    }

    if (typeof value === 'object') {
      return this.serializeDictionary(value);
    }

    if (typeof value === 'number') {
      return this.serializeNumber(value);
    }

    if (typeof value === 'boolean') {
      return value ? 'true' : 'false';
    }

    if (typeof value === 'string') {
      const token = value.trim();

      // Preserve PDF keyword literals when provided directly.
      if (token === 'true' || token === 'false' || token === 'null') {
        return token;
      }

      // Check if it's a name (starts with /)
      if (token.startsWith('/')) {
        return token; // Already a name
      }

      // Check if it's a hex string (starts with < and ends with >)
      if (token.startsWith('<') && token.endsWith('>')) {
        return token; // Already a hex string
      }

      // Preserve pre-serialized literal strings.
      if (token.startsWith('(') && token.endsWith(')')) {
        return token;
      }

      // Preserve already-serialized references and containers.
      if (/^\d+\s+\d+\s+R$/.test(token)) {
        return token;
      }
      if ((token.startsWith('[') && token.endsWith(']')) ||
          (token.startsWith('<<') && token.endsWith('>>')) ) {
        return token;
      }

      // Heuristic: if string has no spaces and contains only valid name characters,
      // treat it as a PDF name. PDF names are typically alphanumeric with -, _, or .
      // Common examples: Page, Pages, Font, Catalog, FlateDecode, DeviceRGB, etc.
      const looksLikeName = /^[A-Za-z0-9\-_.]+$/.test(token);

      if (looksLikeName) {
        return this.serializeName(token);
      }

      return this.serializeString(value);
    }

    return 'null';
  }

  /**
   * Serialize array
   * Example: [0, 0, 612, 792] → [0 0 612 792]
   */
  serializeArray(arr) {
    if (!Array.isArray(arr)) {
      throw new Error('serializeArray requires an array');
    }

    const parts = arr.map(item => this.serializeValue(item));
    return `[${parts.join(' ')}]`;
  }

  /**
   * Serialize name
   * Example: 'Type' → /Type
   * Handles special characters with # escaping
   */
  serializeName(str) {
    if (str.startsWith('/')) {
      return str; // Already has slash
    }

    // Escape special characters
    let escaped = '';
    for (let i = 0; i < str.length; i++) {
      const char = str[i];
      const code = str.charCodeAt(i);

      // Need to escape: whitespace, delimiters, non-ASCII
      if (code < 33 || code > 126 || '()<>[]{}/%#'.includes(char)) {
        escaped += '#' + code.toString(16).padStart(2, '0');
      } else {
        escaped += char;
      }
    }

    return '/' + escaped;
  }

  /**
   * Serialize string to literal string format
   * Example: 'Hello' → (Hello)
   * Handles escaping of special characters
   */
  serializeString(str, hex = false) {
    if (hex) {
      return this.serializeHexString(str);
    }

    // Escape special characters in literal string
    let escaped = '';
    for (const char of str) {
      switch (char) {
        case '\\':
          escaped += '\\\\';
          break;
        case '(':
          escaped += '\\(';
          break;
        case ')':
          escaped += '\\)';
          break;
        case '\n':
          escaped += '\\n';
          break;
        case '\r':
          escaped += '\\r';
          break;
        case '\t':
          escaped += '\\t';
          break;
        default:
          const code = char.charCodeAt(0);
          if (code < 32 || code > 126) {
            // Escape non-printable as octal
            escaped += '\\' + code.toString(8).padStart(3, '0');
          } else {
            escaped += char;
          }
      }
    }

    return `(${escaped})`;
  }

  /**
   * Serialize string to hex string format
   * Example: 'Hello' → <48656C6C6F>
   */
  serializeHexString(str) {
    let hex = '';
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      hex += code.toString(16).padStart(2, '0');
    }
    return `<${hex}>`;
  }

  /**
   * Serialize number
   * Example: 3.14 → 3.14, 42 → 42
   */
  serializeNumber(num) {
    if (!isFinite(num)) {
      return '0';
    }

    // Remove unnecessary decimals
    if (Number.isInteger(num)) {
      return num.toString();
    }

    // Limit precision to avoid excessive decimals
    return num.toFixed(6).replace(/\.?0+$/, '');
  }

  /**
   * Serialize indirect reference
   * Example: (5, 0) → 5 0 R
   */
  serializeRef(objNum, gen = 0) {
    return `${objNum} ${gen} R`;
  }

  /**
   * Serialize stream (dictionary + data)
   * Example: {Length: 100}, <data> → << /Length 100 >>\nstream\n...\nendstream
   */
  serializeStream(dict, data) {
    const dictStr = this.serializeDictionary(dict);

    // Convert data to Uint8Array if needed
    let bytes;
    if (data instanceof Uint8Array) {
      bytes = data;
    } else if (typeof data === 'string') {
      bytes = this.encoder.encode(data);
    } else {
      bytes = new Uint8Array(data);
    }

    const parts = [];
    parts.push(this.encoder.encode(dictStr + '\nstream\n'));
    parts.push(bytes);
    parts.push(this.encoder.encode('\nendstream'));

    // Concatenate all parts
    const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
    const result = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.length;
    }

    return result;
  }
}

// ============================================================================
// ContentStreamWriter Class
// ============================================================================

class ContentStreamWriter {
  constructor() {
    this.operators = [];
    this.encoder = new TextEncoder();
  }

  // ------------------------------------------------------------------------
  // Graphics State Operators
  // ------------------------------------------------------------------------

  pushGraphicsState() {
    this.operators.push('q');
    return this;
  }

  popGraphicsState() {
    this.operators.push('Q');
    return this;
  }

  setMatrix(a, b, c, d, e, f) {
    this.operators.push(`${this._num(a)} ${this._num(b)} ${this._num(c)} ${this._num(d)} ${this._num(e)} ${this._num(f)} cm`);
    return this;
  }

  setLineWidth(width) {
    this.operators.push(`${this._num(width)} w`);
    return this;
  }

  setLineCap(cap) {
    this.operators.push(`${cap} J`);
    return this;
  }

  setLineJoin(join) {
    this.operators.push(`${join} j`);
    return this;
  }

  setMiterLimit(limit) {
    this.operators.push(`${this._num(limit)} M`);
    return this;
  }

  setDash(array, phase) {
    const arr = array.map(n => this._num(n)).join(' ');
    this.operators.push(`[${arr}] ${this._num(phase)} d`);
    return this;
  }

  setRenderingIntent(intent) {
    // intent: 'AbsoluteColorimetric', 'RelativeColorimetric', 'Saturation', 'Perceptual'
    this.operators.push(`/${intent} ri`);
    return this;
  }

  setFlatness(flatness) {
    // flatness: 0-100, where 0 is device default
    this.operators.push(`${this._num(flatness)} i`);
    return this;
  }

  setGraphicsState(dictName) {
    // dictName: name of graphics state parameter dictionary in ExtGState resource
    const name = dictName.startsWith('/') ? dictName.substring(1) : dictName;
    this.operators.push(`/${name} gs`);
    return this;
  }

  // ------------------------------------------------------------------------
  // Color Operators
  // ------------------------------------------------------------------------

  setStrokingColor(r, g, b) {
    if (arguments.length === 1) {
      // Gray
      this.operators.push(`${this._num(r)} G`);
    } else {
      // RGB
      this.operators.push(`${this._num(r)} ${this._num(g)} ${this._num(b)} RG`);
    }
    return this;
  }

  setNonStrokingColor(r, g, b) {
    if (arguments.length === 1) {
      // Gray
      this.operators.push(`${this._num(r)} g`);
    } else {
      // RGB
      this.operators.push(`${this._num(r)} ${this._num(g)} ${this._num(b)} rg`);
    }
    return this;
  }

  setStrokingColorCMYK(c, m, y, k) {
    this.operators.push(`${this._num(c)} ${this._num(m)} ${this._num(y)} ${this._num(k)} K`);
    return this;
  }

  setNonStrokingColorCMYK(c, m, y, k) {
    this.operators.push(`${this._num(c)} ${this._num(m)} ${this._num(y)} ${this._num(k)} k`);
    return this;
  }

  // ------------------------------------------------------------------------
  // Path Construction Operators
  // ------------------------------------------------------------------------

  moveTo(x, y) {
    this.operators.push(`${this._num(x)} ${this._num(y)} m`);
    return this;
  }

  lineTo(x, y) {
    this.operators.push(`${this._num(x)} ${this._num(y)} l`);
    return this;
  }

  curveTo(x1, y1, x2, y2, x3, y3) {
    this.operators.push(`${this._num(x1)} ${this._num(y1)} ${this._num(x2)} ${this._num(y2)} ${this._num(x3)} ${this._num(y3)} c`);
    return this;
  }

  curveToV(x2, y2, x3, y3) {
    this.operators.push(`${this._num(x2)} ${this._num(y2)} ${this._num(x3)} ${this._num(y3)} v`);
    return this;
  }

  curveToY(x1, y1, x3, y3) {
    this.operators.push(`${this._num(x1)} ${this._num(y1)} ${this._num(x3)} ${this._num(y3)} y`);
    return this;
  }

  closePath() {
    this.operators.push('h');
    return this;
  }

  rectangle(x, y, width, height) {
    this.operators.push(`${this._num(x)} ${this._num(y)} ${this._num(width)} ${this._num(height)} re`);
    return this;
  }

  // ------------------------------------------------------------------------
  // Path Painting Operators
  // ------------------------------------------------------------------------

  stroke() {
    this.operators.push('S');
    return this;
  }

  closeAndStroke() {
    this.operators.push('s');
    return this;
  }

  fill() {
    this.operators.push('f');
    return this;
  }

  fillEvenOdd() {
    this.operators.push('f*');
    return this;
  }

  fillAndStroke() {
    this.operators.push('B');
    return this;
  }

  fillAndStrokeEvenOdd() {
    this.operators.push('B*');
    return this;
  }

  closeFillAndStroke() {
    this.operators.push('b');
    return this;
  }

  closeFillAndStrokeEvenOdd() {
    this.operators.push('b*');
    return this;
  }

  endPath() {
    this.operators.push('n');
    return this;
  }

  clip() {
    this.operators.push('W');
    return this;
  }

  clipEvenOdd() {
    this.operators.push('W*');
    return this;
  }

  // ------------------------------------------------------------------------
  // Text Operators
  // ------------------------------------------------------------------------

  beginText() {
    this.operators.push('BT');
    return this;
  }

  endText() {
    this.operators.push('ET');
    return this;
  }

  setFont(fontName, size) {
    // Remove leading slash if present
    const name = fontName.startsWith('/') ? fontName.substring(1) : fontName;
    this.operators.push(`/${name} ${this._num(size)} Tf`);
    return this;
  }

  setTextMatrix(a, b, c, d, e, f) {
    this.operators.push(`${this._num(a)} ${this._num(b)} ${this._num(c)} ${this._num(d)} ${this._num(e)} ${this._num(f)} Tm`);
    return this;
  }

  moveText(dx, dy) {
    this.operators.push(`${this._num(dx)} ${this._num(dy)} Td`);
    return this;
  }

  moveTextAndSetLeading(dx, dy) {
    this.operators.push(`${this._num(dx)} ${this._num(dy)} TD`);
    return this;
  }

  setCharSpacing(spacing) {
    this.operators.push(`${this._num(spacing)} Tc`);
    return this;
  }

  setWordSpacing(spacing) {
    this.operators.push(`${this._num(spacing)} Tw`);
    return this;
  }

  setTextScale(scale) {
    this.operators.push(`${this._num(scale)} Tz`);
    return this;
  }

  setTextLeading(leading) {
    this.operators.push(`${this._num(leading)} TL`);
    return this;
  }

  setTextRise(rise) {
    this.operators.push(`${this._num(rise)} Ts`);
    return this;
  }

  setTextRenderingMode(mode) {
    this.operators.push(`${mode} Tr`);
    return this;
  }

  showText(text, useHexEncoding = false) {
    if (useHexEncoding) {
      // Use hex string encoding for Type0 fonts (UTF-16BE)
      const hexStr = this._textToHexString(text);
      this.operators.push(`<${hexStr}> Tj`);
    } else {
      // Escape special characters for PDF literal string
      const escaped = this._escapeString(text);
      this.operators.push(`(${escaped}) Tj`);
    }
    return this;
  }

  showTextNextLine(text) {
    const escaped = this._escapeString(text);
    this.operators.push(`(${escaped}) '`);
    return this;
  }

  showTextWithSpacing(wordSpacing, charSpacing, text, useHexEncoding = false) {
    this.setWordSpacing(wordSpacing);
    this.setCharSpacing(charSpacing);
    this.showText(text, useHexEncoding);
    return this;
  }

  showTextArray(array, useHexEncoding = false) {
    // array can contain strings and numbers (for positioning adjustments)
    // Example: ['H', -50, 'e', -50, 'llo']
    const parts = [];
    for (const item of array) {
      if (typeof item === 'number') {
        parts.push(this._num(item));
      } else if (useHexEncoding) {
        parts.push(`<${this._textToHexString(item)}>`);
      } else {
        const escaped = this._escapeString(item);
        parts.push(`(${escaped})`);
      }
    }
    this.operators.push(`[${parts.join(' ')}] TJ`);
    return this;
  }

  nextLine() {
    this.operators.push('T*');
    return this;
  }

  // ------------------------------------------------------------------------
  // XObject Operators
  // ------------------------------------------------------------------------

  drawXObject(name) {
    const n = name.startsWith('/') ? name.substring(1) : name;
    this.operators.push(`/${n} Do`);
    return this;
  }

  // ------------------------------------------------------------------------
  // Marked Content Operators
  // ------------------------------------------------------------------------

  beginMarkedContent(tag) {
    this.operators.push(`/${tag} BMC`);
    return this;
  }

  beginMarkedContentWithProperties(tag, properties) {
    this.operators.push(`/${tag} ${properties} BDC`);
    return this;
  }

  endMarkedContent() {
    this.operators.push('EMC');
    return this;
  }

  // ------------------------------------------------------------------------
  // Helper Methods
  // ------------------------------------------------------------------------

  _num(value) {
    if (!isFinite(value)) return '0';
    if (Number.isInteger(value)) return value.toString();
    return value.toFixed(6).replace(/\.?0+$/, '');
  }

  _escapeString(str) {
    let escaped = '';
    for (const char of str) {
      const winAnsiByte = this._winAnsiByteForChar(char);
      if (winAnsiByte === null) continue;
      if (winAnsiByte !== undefined) {
        escaped += '\\' + winAnsiByte.toString(8).padStart(3, '0');
        continue;
      }
      switch (char) {
        case '\\':
          escaped += '\\\\';
          break;
        case '(':
          escaped += '\\(';
          break;
        case ')':
          escaped += '\\)';
          break;
        case '\n':
          escaped += '\\n';
          break;
        case '\r':
          escaped += '\\r';
          break;
        case '\t':
          escaped += '\\t';
          break;
        default:
          const code = char.codePointAt(0);
          if (code < 32 || code > 126) {
            // Escape non-printable as octal
            escaped += '\\' + code.toString(8).padStart(3, '0');
          } else {
            escaped += char;
          }
      }
    }
    return escaped;
  }

  _winAnsiByteForChar(char) {
    const cp = String(char || '').codePointAt(0);
    if (cp == null) return null;
    // Zero-width/control formatting marks from DOCX should not become visible
    // PDF bytes. Word uses these for text shaping hints, not printable glyphs.
    if (cp === 0x200B || cp === 0x200C || cp === 0x200D || cp === 0xFEFF) return null;
    const map = {
      0x20AC: 0x80, // euro
      0x201A: 0x82,
      0x0192: 0x83,
      0x201E: 0x84,
      0x2026: 0x85,
      0x2020: 0x86,
      0x2021: 0x87,
      0x02C6: 0x88,
      0x2030: 0x89,
      0x0160: 0x8A,
      0x2039: 0x8B,
      0x0152: 0x8C,
      0x017D: 0x8E,
      0x2018: 0x91,
      0x2019: 0x92,
      0x201C: 0x93,
      0x201D: 0x94,
      0x2022: 0x95,
      0x2013: 0x96,
      0x2014: 0x97,
      0x02DC: 0x98,
      0x2122: 0x99,
      0x0161: 0x9A,
      0x203A: 0x9B,
      0x0153: 0x9C,
      0x017E: 0x9E,
      0x0178: 0x9F
    };
    return Object.prototype.hasOwnProperty.call(map, cp) ? map[cp] : undefined;
  }

  /**
   * Convert text to hex string for Type0 fonts (UTF-16BE encoding)
   */
  _textToHexString(text) {
    let hex = '';
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      // UTF-16BE: 2 bytes per character
      hex += code.toString(16).padStart(4, '0').toUpperCase();
    }
    return hex;
  }

  /**
   * Add raw operator (for advanced use)
   */
  addRaw(operatorString) {
    this.operators.push(operatorString);
    return this;
  }

  /**
   * Convert to bytes (Uint8Array)
   */
  toBytes() {
    const str = this.operators.join('\n') + '\n';
    return this.encoder.encode(str);
  }

  /**
   * Convert to string
   */
  toString() {
    return this.operators.join('\n') + '\n';
  }

  /**
   * Clear all operators
   */
  clear() {
    this.operators = [];
    return this;
  }
}

// ============================================================================
// XRefBuilder Class
// ============================================================================

class XRefBuilder {
  constructor() {
    this.entries = new Map(); // objNum -> {offset, gen, type}
    this.nextObjNum = 1;
  }

  /**
   * Allocate a new object number
   */
  allocateObjNum() {
    return this.nextObjNum++;
  }

  /**
   * Record an in-use object at a specific byte offset
   */
  recordObject(objNum, gen, offset) {
    this.entries.set(objNum, {
      type: 'in-use',
      offset,
      gen
    });

    // Update nextObjNum if needed
    if (objNum >= this.nextObjNum) {
      this.nextObjNum = objNum + 1;
    }
  }

  /**
   * Mark an object as free
   */
  markFree(objNum, nextFree = 0) {
    this.entries.set(objNum, {
      type: 'free',
      nextFree,
      gen: 65535 // Standard generation number for permanently free objects
    });
  }

  /**
   * Build traditional xref table format
   * Returns string representation of xref table
   */
  buildTraditionalXRef() {
    // Get all object numbers and sort them
    const objNums = Array.from(this.entries.keys()).sort((a, b) => a - b);

    if (objNums.length === 0) {
      // Empty xref
      return 'xref\n0 0\n';
    }

    // Group consecutive ranges
    const ranges = [];
    let currentRange = null;

    for (const objNum of objNums) {
      if (!currentRange || objNum !== currentRange.start + currentRange.entries.length) {
        // Start new range
        currentRange = {start: objNum, entries: []};
        ranges.push(currentRange);
      }
      currentRange.entries.push(this.entries.get(objNum));
    }

    // Build xref string
    const lines = ['xref'];

    for (const range of ranges) {
      // Add object 0 if this is the first range starting at 1
      if (range.start === 1 && ranges[0] === range) {
        lines.push(`0 ${range.entries.length + 1}`);
        lines.push('0000000000 65535 f ');

        for (const entry of range.entries) {
          if (entry.type === 'free') {
            lines.push(`${String(entry.nextFree).padStart(10, '0')} ${String(entry.gen).padStart(5, '0')} f `);
          } else {
            lines.push(`${String(entry.offset).padStart(10, '0')} ${String(entry.gen).padStart(5, '0')} n `);
          }
        }
      } else {
        lines.push(`${range.start} ${range.entries.length}`);

        for (const entry of range.entries) {
          if (entry.type === 'free') {
            lines.push(`${String(entry.nextFree).padStart(10, '0')} ${String(entry.gen).padStart(5, '0')} f `);
          } else {
            lines.push(`${String(entry.offset).padStart(10, '0')} ${String(entry.gen).padStart(5, '0')} n `);
          }
        }
      }
    }

    return lines.join('\n') + '\n';
  }

  /**
   * Get the highest object number + 1 (for /Size in trailer)
   */
  getSize() {
    return this.nextObjNum;
  }
}

// ============================================================================
// PDFDocumentBuilder Class
// ============================================================================

class PDFDocumentBuilder {
  constructor(options = {}) {
    this.objects = new Map(); // objNum -> {objNum, gen, dict, stream}
    this.xref = new XRefBuilder();
    this.rootNum = null;
    this.encoder = new TextEncoder();
    this.writer = new PDFObjectWriter();
    this.pdfVersion = normalizePdfVersionToken(options.pdfVersion) || '1.7';
    // Document metadata (/Info). Defaults credit the in-house KeyPDF engine;
    // callers may override/extend any field via options.info (plain strings are
    // serialized as PDF text strings automatically).
    this.info = (options.info && typeof options.info === 'object') ? options.info : null;
  }

  // Escape a JS string as a PDF literal string token: (text).
  _pdfString(value) {
    const esc = String(value)
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    return `(${esc})`;
  }

  // PDF date string: D:YYYYMMDDHHmmSS+HH'mm'.
  _formatPdfDate(d) {
    const p = (n) => String(n).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const oh = p(Math.floor(Math.abs(off) / 60));
    const om = p(Math.abs(off) % 60);
    return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
      `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${sign}${oh}'${om}'`;
  }

  // Build the /Info dictionary, wrapping plain string values as PDF strings.
  // Honors the user's choice in window.__pdfMetadataSettings:
  //   mode 'keep'   → return null (caller writes NO /Info; nothing is stamped)
  //   mode 'custom' → only the user-entered fields (+ dates)
  //   else          → KeyPDF defaults (also merges any constructor options.info)
  _buildInfoDict() {
    const now = this._formatPdfDate(new Date());
    const settings = (typeof window !== 'undefined' && window.__pdfMetadataSettings) || null;
    const mode = settings && settings.mode ? settings.mode : 'keypdf';

    if (mode === 'keep') return null;

    let raw;
    if (mode === 'custom') {
      raw = { CreationDate: now, ModDate: now };
      const c = (settings && settings.custom) || {};
      ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer'].forEach((k) => {
        if (c[k] != null && String(c[k]).trim() !== '') raw[k] = String(c[k]);
      });
    } else {
      raw = Object.assign({
        Producer: 'KeyPDF Engine',
        Creator: 'KeyPDF',
        Author: 'KeyPDF Engine',
        CreationDate: now,
        ModDate: now
      }, this.info || {});
    }

    const dict = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || value === null) continue;
      // Leave already-delimited tokens (literal/hex strings, names) untouched.
      if (typeof value === 'string' && !/^\s*[(<\/]/.test(value)) {
        dict[key] = this._pdfString(value);
      } else {
        dict[key] = value;
      }
    }
    return dict;
  }

  /**
   * Create a new indirect object
   * Returns {objNum, gen}
   */
  createObject(dict, stream = null) {
    const objNum = this.xref.allocateObjNum();
    const gen = 0;

    this.objects.set(objNum, {objNum, gen, dict, stream});

    return {objNum, gen};
  }

  /**
   * Build complete PDF file
   * Returns Uint8Array
   */
  build() {
    const chunks = [];

    // Allocate the /Info metadata object before the object-writing loop so it is
    // emitted with the rest. (createObject just registers it in this.objects.)
    // _buildInfoDict() returns null in "keep original" mode → write no /Info.
    const infoDict = this._buildInfoDict();
    const infoRef = infoDict ? this.createObject(infoDict) : null;

    // PDF Header
    chunks.push(this.encoder.encode(`%PDF-${this.pdfVersion}\n`));
    chunks.push(this.encoder.encode('%\xE2\xE3\xCF\xD3\n')); // Binary marker comment

    // Write all objects, recording their byte offsets
    for (const [objNum, obj] of this.objects) {
      const offset = this._calculateOffset(chunks);
      this.xref.recordObject(objNum, obj.gen, offset);

      // Object header
      chunks.push(this.encoder.encode(`${objNum} ${obj.gen} obj\n`));

      // Object content
      if (obj.stream) {
        // Stream object - dict must have /Length
        const streamBytes = obj.stream instanceof Uint8Array ? obj.stream : this.encoder.encode(obj.stream);

        // Ensure /Length is set
        const dictWithLength = {...obj.dict, Length: streamBytes.length};

        chunks.push(this.encoder.encode(this.writer.serializeDictionary(dictWithLength)));
        // Don't add extra newline - dictionary already ends with \n>>
        chunks.push(this.encoder.encode('stream\n'));
        chunks.push(streamBytes);
        chunks.push(this.encoder.encode('\nendstream\n'));
      } else {
        // Regular object
        chunks.push(this.encoder.encode(this.writer.serializeDictionary(obj.dict)));
        chunks.push(this.encoder.encode('\n'));
      }

      chunks.push(this.encoder.encode('endobj\n'));
    }

    // XRef table
    const xrefOffset = this._calculateOffset(chunks);
    chunks.push(this.encoder.encode(this.xref.buildTraditionalXRef()));

    // Trailer
    const trailerDict = {
      Size: this.xref.getSize(),
      Root: {ref: this.rootNum, gen: 0}
    };
    if (infoRef) trailerDict.Info = {ref: infoRef.objNum, gen: 0};

    chunks.push(this.encoder.encode('trailer\n'));
    chunks.push(this.encoder.encode(this.writer.serializeDictionary(trailerDict)));
    chunks.push(this.encoder.encode('\n'));
    chunks.push(this.encoder.encode(`startxref\n${xrefOffset}\n%%EOF\n`));

    return this._combineChunks(chunks);
  }

  /**
   * Calculate byte offset of next chunk
   */
  _calculateOffset(chunks) {
    return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  /**
   * Combine all chunks into single Uint8Array
   */
  _combineChunks(chunks) {
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = new Uint8Array(totalLength);

    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }

    return result;
  }
}

// ============================================================================
// IncrementalUpdater Class
// ============================================================================

class IncrementalUpdater {
  constructor(originalPDFBytes, originalXRefOffset) {
    this.original = originalPDFBytes instanceof Uint8Array ? originalPDFBytes : new Uint8Array(originalPDFBytes);
    this.originalXRefOffset = originalXRefOffset;
    this.updates = []; // Array of {objNum, gen, dict, stream}
    this.encoder = new TextEncoder();
    this.writer = new PDFObjectWriter();
    this.rootNum = null;
    this.nextObjNum = this._findNextObjNum();
  }

  /**
   * Find the next available object number from the original PDF
   */
  _findNextObjNum() {
    // Parse the original PDF to find the highest object number
    const decoder = new TextDecoder();
    const str = decoder.decode(this.original);
    const matches = str.match(/(\d+) \d+ obj/g);
    if (!matches) return 1;

    let maxObjNum = 0;
    for (const match of matches) {
      const objNum = parseInt(match.split(' ')[0]);
      maxObjNum = Math.max(maxObjNum, objNum);
    }
    return maxObjNum + 1;
  }

  /**
   * Replace an existing object with the same object number (incremental update style)
   * In incremental updates, we reuse the same object number with gen+1
   */
  replaceObject(oldObjNum, newDict, newStream = null) {
    // For incremental updates, we reuse the same object number
    // The generation number should be incremented, but for simplicity we'll use gen 0
    // since most PDFs start with gen 0
    const gen = 0;

    this.updates.push({
      objNum: oldObjNum, // Same object number!
      gen,
      dict: newDict,
      stream: newStream,
      isReplacement: true,
      oldObjNum: oldObjNum
    });

    return oldObjNum; // Return the same object number
  }

  /**
   * Add a completely new object
   */
  addObject(dict, stream = null) {
    const objNum = this.nextObjNum++;
    const gen = 0;

    this.updates.push({
      objNum,
      gen,
      dict,
      stream,
      isNew: true
    });

    return {objNum, gen};
  }

  /**
   * Build incremental update
   * Appends: new objects → xref table with ONLY updated entries → trailer with /Prev
   */
  build() {
    const chunks = [];
    const objectOffsets = []; // Track {objNum, gen, offset} for each object

    // Original PDF
    chunks.push(this.original);

    // Ensure we start on a new line
    chunks.push(this.encoder.encode('\n'));

    // Write new/updated objects and track their offsets in real-time
    for (const obj of this.updates) {
      // Record the absolute byte offset where this object starts
      const objOffset = this._calculateOffset(chunks);
      objectOffsets.push({
        objNum: obj.objNum,
        gen: obj.gen,
        offset: objOffset
      });

      // Object header
      chunks.push(this.encoder.encode(`${obj.objNum} ${obj.gen} obj\n`));

      // Object content
      if (obj.stream) {
        const streamBytes = obj.stream instanceof Uint8Array ? obj.stream : this.encoder.encode(obj.stream);
        const dictWithLength = {...obj.dict, Length: streamBytes.length};

        chunks.push(this.encoder.encode(this.writer.serializeDictionary(dictWithLength)));
        chunks.push(this.encoder.encode('\nstream\n'));
        chunks.push(streamBytes);
        chunks.push(this.encoder.encode('\nendstream\n'));
      } else {
        chunks.push(this.encoder.encode(this.writer.serializeDictionary(obj.dict)));
        chunks.push(this.encoder.encode('\n'));
      }

      chunks.push(this.encoder.encode('endobj\n'));
    }

    // XRef table with ONLY the updated objects
    const xrefOffset = this._calculateOffset(chunks); // Absolute position in final file
    const xrefTable = this._buildIncrementalXRef(objectOffsets);
    chunks.push(this.encoder.encode(xrefTable));

    // Trailer with /Prev pointing to original xref
    // Size should be the maximum object number + 1
    const maxObjNum = Math.max(...this.updates.map(obj => obj.objNum));
    const trailerDict = {
      Size: Math.max(this.nextObjNum, maxObjNum + 1),
      Root: {ref: this.rootNum, gen: 0},
      Prev: this.originalXRefOffset
    };

    chunks.push(this.encoder.encode('trailer\n'));
    chunks.push(this.encoder.encode(this.writer.serializeDictionary(trailerDict)));
    chunks.push(this.encoder.encode('\n'));
    chunks.push(this.encoder.encode(`startxref\n${xrefOffset}\n%%EOF\n`));

    return this._combineChunks(chunks);
  }

  /**
   * Build xref table for incremental update (only modified objects)
   * @param {Array} objectOffsets - Array of {objNum, gen, offset} recorded during writing
   */
  _buildIncrementalXRef(objectOffsets) {
    const lines = ['xref'];

    // Sort entries by object number
    const sortedEntries = [...objectOffsets].sort((a, b) => a.objNum - b.objNum);

    // Group consecutive object numbers into xref subsections
    let currentSubsection = null;
    const subsections = [];

    for (const entry of sortedEntries) {
      if (!currentSubsection || entry.objNum !== currentSubsection.start + currentSubsection.entries.length) {
        // Start new subsection
        currentSubsection = {
          start: entry.objNum,
          entries: []
        };
        subsections.push(currentSubsection);
      }
      currentSubsection.entries.push(entry);
    }

    // Build xref subsections
    for (const subsection of subsections) {
      lines.push(`${subsection.start} ${subsection.entries.length}`);
      for (const entry of subsection.entries) {
        // Format: offset (10 digits) generation (5 digits) type (n or f)
        lines.push(`${String(entry.offset).padStart(10, '0')} ${String(entry.gen).padStart(5, '0')} n `);
      }
    }

    return lines.join('\n') + '\n';
  }

  /**
   * Calculate size of appended data (excluding original PDF)
   */
  _calculateAppendedSize(appendedChunks) {
    return appendedChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  _calculateOffset(chunks) {
    return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  _combineChunks(chunks) {
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = new Uint8Array(totalLength);

    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }

    return result;
  }
}

// ============================================================================
// Export to global scope (for browser usage)
// ============================================================================

if (typeof window !== 'undefined') {
  window.PDFObjectWriter = PDFObjectWriter;
  window.ContentStreamWriter = ContentStreamWriter;
  window.XRefBuilder = XRefBuilder;
  window.PDFDocumentBuilder = PDFDocumentBuilder;
  window.IncrementalUpdater = IncrementalUpdater;
}

// Export for module usage
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PDFObjectWriter,
    ContentStreamWriter,
    XRefBuilder,
    PDFDocumentBuilder,
    IncrementalUpdater
  };
}
