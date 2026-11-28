const fs = require('fs').promises;
const path = require('path');

/**
 * PDF Modifier - Utilities for programmatic PDF manipulation
 * Provides methods to parse, modify, and serialize PDF structures
 */
class PDFModifier {
  constructor(pdfBytes) {
    this.pdfBytes = pdfBytes instanceof Uint8Array
      ? pdfBytes
      : new Uint8Array(pdfBytes);
    this.objects = new Map(); // objNum -> object data
    this.xref = []; // Cross-reference table
    this.trailer = null;
    this.nextObjNum = 1;
    this.modified = false;
  }

  /**
   * Parse PDF structure
   */
  async parse() {
    const text = this._bytesToString(this.pdfBytes);

    // Find xref table
    const startxrefMatch = text.match(/startxref\s+(\d+)/);
    if (!startxrefMatch) {
      throw new Error('Could not find startxref');
    }

    const xrefOffset = parseInt(startxrefMatch[1]);

    // Parse xref table
    this._parseXRef(text, xrefOffset);

    // Parse trailer
    this._parseTrailer(text, xrefOffset);

    // Parse all objects
    for (const entry of this.xref) {
      if (entry.inUse && entry.offset) {
        try {
          const obj = this._parseObject(text, entry.offset, entry.objNum);
          this.objects.set(entry.objNum, obj);
          this.nextObjNum = Math.max(this.nextObjNum, entry.objNum + 1);
        } catch (err) {
          console.warn(`Failed to parse object ${entry.objNum}:`, err.message);
        }
      }
    }
  }

  /**
   * Get object by number
   */
  getObject(objNum) {
    return this.objects.get(objNum);
  }

  /**
   * Modify an object
   * @param {number} objNum
   * @param {function} modifier - Function that takes and returns object data
   */
  modifyObject(objNum, modifier) {
    const obj = this.objects.get(objNum);
    if (!obj) {
      throw new Error(`Object ${objNum} not found`);
    }

    const modified = modifier(obj);
    this.objects.set(objNum, modified);
    this.modified = true;
  }

  /**
   * Add a new object
   * @param {object} objData
   * @returns {number} New object number
   */
  addObject(objData) {
    const objNum = this.nextObjNum++;
    this.objects.set(objNum, objData);
    this.xref.push({ objNum, inUse: true, offset: 0 });
    this.modified = true;
    return objNum;
  }

  /**
   * Embed a TrueType font
   * @param {string} fontPath - Path to TTF file
   * @param {string} fontName - Font name in PDF
   * @returns {number} Font object number
   */
  async embedFont(fontPath, fontName) {
    const fontBytes = await fs.readFile(fontPath);

    // Create font descriptor
    const descriptorObj = this.addObject({
      type: 'dict',
      data: {
        Type: '/FontDescriptor',
        FontName: `/${fontName}`,
        Flags: 32,
        FontBBox: '[-665 -210 2000 728]',
        ItalicAngle: 0,
        Ascent: 728,
        Descent: -210,
        CapHeight: 728,
        StemV: 80,
        FontFile2: `${this.nextObjNum} 0 R`
      }
    });

    // Create font file stream
    const fontFileObj = this.addObject({
      type: 'stream',
      data: fontBytes,
      dict: {
        Length: fontBytes.length,
        Length1: fontBytes.length
      }
    });

    // Create font dictionary
    const fontObj = this.addObject({
      type: 'dict',
      data: {
        Type: '/Font',
        Subtype: '/TrueType',
        BaseFont: `/${fontName}`,
        FontDescriptor: `${descriptorObj} 0 R`,
        Encoding: '/WinAnsiEncoding'
      }
    });

    return fontObj;
  }

  /**
   * Serialize modified PDF back to bytes
   */
  async serialize() {
    if (!this.modified) {
      return Buffer.from(this.pdfBytes);
    }

    const parts = [];

    // PDF Header
    parts.push('%PDF-1.7\n');
    parts.push('%\xE2\xE3\xCF\xD3\n'); // Binary marker

    // Write objects and build new xref
    const newXRef = [];
    let offset = parts.join('').length;

    for (const [objNum, objData] of this.objects) {
      newXRef.push({ objNum, offset, inUse: true });

      const objStr = this._serializeObject(objNum, objData);
      parts.push(objStr);
      offset += objStr.length;
    }

    // Sort xref by object number
    newXRef.sort((a, b) => a.objNum - b.objNum);

    // XRef table offset
    const xrefOffset = offset;

    // Write xref table
    parts.push('xref\n');
    parts.push(`0 ${newXRef.length + 1}\n`);
    parts.push('0000000000 65535 f \n');

    for (const entry of newXRef) {
      const offsetStr = String(entry.offset).padStart(10, '0');
      parts.push(`${offsetStr} 00000 n \n`);
    }

    // Write trailer
    const rootRef = this.trailer?.Root || '1 0 R';
    const size = newXRef.length + 1;

    parts.push('trailer\n');
    parts.push('<<\n');
    parts.push(`/Size ${size}\n`);
    parts.push(`/Root ${rootRef}\n`);
    if (this.trailer?.Info) {
      parts.push(`/Info ${this.trailer.Info}\n`);
    }
    parts.push('>>\n');

    parts.push(`startxref\n${xrefOffset}\n%%EOF\n`);

    return Buffer.from(parts.join(''), 'binary');
  }

  /**
   * Modify font width array
   * @param {number} fontObjNum
   * @param {number} charCode
   * @param {number} newWidth
   */
  modifyFontWidth(fontObjNum, charCode, newWidth) {
    this.modifyObject(fontObjNum, (obj) => {
      if (obj.type !== 'dict') return obj;

      const widths = obj.data.Widths || [];
      const firstChar = parseInt(obj.data.FirstChar) || 0;
      const index = charCode - firstChar;

      if (index >= 0 && index < widths.length) {
        widths[index] = newWidth;
      } else if (index >= 0) {
        // Extend array
        while (widths.length <= index) {
          widths.push(0);
        }
        widths[index] = newWidth;
      }

      return {
        ...obj,
        data: {
          ...obj.data,
          Widths: widths,
          FirstChar: firstChar,
          LastChar: firstChar + widths.length - 1
        }
      };
    });
  }

  /**
   * Parse XRef table
   */
  _parseXRef(text, offset) {
    let pos = offset;
    const xrefMatch = text.substring(pos).match(/^xref\s+/);
    if (!xrefMatch) {
      throw new Error('Invalid xref table');
    }

    pos += xrefMatch[0].length;

    // Parse xref sections
    while (true) {
      const sectionMatch = text.substring(pos).match(/^(\d+)\s+(\d+)\s+/);
      if (!sectionMatch) break;

      const startObj = parseInt(sectionMatch[1]);
      const count = parseInt(sectionMatch[2]);
      pos += sectionMatch[0].length;

      // Parse entries
      for (let i = 0; i < count; i++) {
        const entryMatch = text.substring(pos).match(/^(\d+)\s+(\d+)\s+([nf])\s*/);
        if (!entryMatch) {
          console.warn('Invalid xref entry');
          break;
        }

        const objNum = startObj + i;
        const offset = parseInt(entryMatch[1]);
        const gen = parseInt(entryMatch[2]);
        const inUse = entryMatch[3] === 'n';

        this.xref.push({ objNum, offset, gen, inUse });
        pos += entryMatch[0].length;
      }
    }
  }

  /**
   * Parse trailer dictionary
   */
  _parseTrailer(text, xrefOffset) {
    const trailerMatch = text.substring(xrefOffset).match(/trailer\s*<<([^>]*)>>/s);
    if (trailerMatch) {
      const trailerContent = trailerMatch[1];
      this.trailer = {};

      // Extract Root
      const rootMatch = trailerContent.match(/\/Root\s+(\d+\s+\d+\s+R)/);
      if (rootMatch) {
        this.trailer.Root = rootMatch[1];
      }

      // Extract Info
      const infoMatch = trailerContent.match(/\/Info\s+(\d+\s+\d+\s+R)/);
      if (infoMatch) {
        this.trailer.Info = infoMatch[1];
      }

      // Extract Size
      const sizeMatch = trailerContent.match(/\/Size\s+(\d+)/);
      if (sizeMatch) {
        this.trailer.Size = parseInt(sizeMatch[1]);
      }
    }
  }

  /**
   * Parse object at offset
   */
  _parseObject(text, offset, objNum) {
    const objMatch = text.substring(offset).match(/^(\d+)\s+(\d+)\s+obj\s*/);
    if (!objMatch) {
      throw new Error(`Invalid object at offset ${offset}`);
    }

    let pos = offset + objMatch[0].length;

    // Check if it's a stream
    const streamMatch = text.substring(pos).match(/^<<([^>]*)>>\s*stream\s*/s);
    if (streamMatch) {
      const dictContent = streamMatch[1];
      pos += streamMatch[0].length;

      // Find end of stream
      const endStreamMatch = text.substring(pos).match(/^([\s\S]*?)\s*endstream/);
      if (endStreamMatch) {
        const streamData = endStreamMatch[1];
        return {
          type: 'stream',
          data: this._stringToBytes(streamData),
          dict: this._parseDict(dictContent)
        };
      }
    }

    // Parse dictionary
    const dictMatch = text.substring(pos).match(/^<<([^>]*)>>/s);
    if (dictMatch) {
      return {
        type: 'dict',
        data: this._parseDict(dictMatch[1])
      };
    }

    // Parse array
    const arrayMatch = text.substring(pos).match(/^\[([^\]]*)\]/s);
    if (arrayMatch) {
      return {
        type: 'array',
        data: this._parseArray(arrayMatch[1])
      };
    }

    // Simple value
    const valueMatch = text.substring(pos).match(/^([^\s]+)/);
    if (valueMatch) {
      return {
        type: 'value',
        data: valueMatch[1]
      };
    }

    return { type: 'unknown', data: null };
  }

  /**
   * Parse dictionary content
   */
  _parseDict(content) {
    const dict = {};
    const entries = content.match(/\/\w+\s+[^\/]+/g) || [];

    for (const entry of entries) {
      const [key, ...valueParts] = entry.trim().split(/\s+/);
      const value = valueParts.join(' ').trim();
      dict[key] = value;
    }

    return dict;
  }

  /**
   * Parse array content
   */
  _parseArray(content) {
    return content.trim().split(/\s+/).filter(Boolean);
  }

  /**
   * Serialize object to PDF syntax
   */
  _serializeObject(objNum, objData) {
    const parts = [];
    parts.push(`${objNum} 0 obj\n`);

    if (objData.type === 'stream') {
      parts.push('<<\n');
      for (const [key, value] of Object.entries(objData.dict || {})) {
        parts.push(`${key} ${value}\n`);
      }
      parts.push('>>\n');
      parts.push('stream\n');
      parts.push(this._bytesToString(objData.data));
      parts.push('\nendstream\n');
    } else if (objData.type === 'dict') {
      parts.push('<<\n');
      for (const [key, value] of Object.entries(objData.data || {})) {
        if (Array.isArray(value)) {
          parts.push(`${key} [${value.join(' ')}]\n`);
        } else {
          parts.push(`${key} ${value}\n`);
        }
      }
      parts.push('>>\n');
    } else if (objData.type === 'array') {
      parts.push(`[${objData.data.join(' ')}]\n`);
    } else {
      parts.push(`${objData.data}\n`);
    }

    parts.push('endobj\n');
    return parts.join('');
  }

  /**
   * Convert bytes to Latin-1 string
   */
  _bytesToString(bytes) {
    if (typeof bytes === 'string') return bytes;
    return Array.from(bytes).map(b => String.fromCharCode(b)).join('');
  }

  /**
   * Convert string to bytes
   */
  _stringToBytes(str) {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      bytes[i] = str.charCodeAt(i) & 0xFF;
    }
    return bytes;
  }
}

module.exports = { PDFModifier };
