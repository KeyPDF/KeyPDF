(function () {
  'use strict';

  if (typeof window === 'undefined') return;

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return new Uint8Array(input);
  }

  function mimeForFormat(format) {
    switch (format) {
      case 'ttf': return 'font/ttf';
      case 'otf': return 'font/otf';
      case 'woff': return 'font/woff';
      case 'woff2': return 'font/woff2';
      case 'cff': return 'application/octet-stream';
      case 'pfa':
      case 'pfb':
        return 'application/postscript';
      case 'svg':
        return 'image/svg+xml';
      default:
        return 'application/octet-stream';
    }
  }

  function outputName(fileName, format) {
    const base = String(fileName || 'font.bin').replace(/\.[^.]*$/, '') || 'font';
    return `${base}.${format}`;
  }

  function readU32(bytes, offset) {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  }

  function isSfntBytes(bytes) {
    if (!bytes || bytes.length < 4) return false;
    const sig = readU32(bytes, 0);
    return sig === 0x00010000 || sig === 0x4F54544F || sig === 0x74727565;
  }

  async function rebuildSfntToBrowserTtf(bytes, opts) {
    if (typeof window.keyfontRebuildSfntAsBrowserTTF !== 'function') {
      throw new Error('Keyfont browser TTF rebuild API is not available');
    }
    const converted = toBytes(window.keyfontRebuildSfntAsBrowserTTF(bytes, opts));
    if (!converted.length) {
      throw new Error('Keyfont browser TTF rebuild produced no bytes');
    }
    return converted;
  }

  async function keyfontConvertFontBytes(input, options) {
    const opts = options || {};
    const targetFormat = String(opts.targetFormat || opts.outputFormat || 'ttf').trim().toLowerCase();
    const bytes = toBytes(input);

    if (!bytes.length) {
      throw new Error('No font bytes provided');
    }

    if (typeof window.MiniConverter !== 'function') {
      throw new Error('Keyfont MiniConverter API is not available');
    }

    let result;
    let converted;
    let outputFormat = targetFormat;

    if (targetFormat === 'otf' && isSfntBytes(bytes)) {
      try {
        converted = await rebuildSfntToBrowserTtf(bytes, opts);
        outputFormat = 'ttf';
        result = {
          fontName: 'sfnt',
          glyphCount: 0,
          metadata: { rebuiltForBrowser: true }
        };
      } catch (err) {
        console.warn('[KeyfontCompat] Browser TTF rebuild failed; falling back to direct MiniConverter output:', err);
      }
    }

    if (!converted || !converted.length) {
      const converter = new window.MiniConverter(targetFormat);
      result = await converter.processFont(bytes);
      converted = toBytes(result && result.converted);
      outputFormat = targetFormat;
    }

    if (!converted.length) {
      throw new Error('Keyfont conversion produced no bytes');
    }

    return {
      bytes: converted,
      filename: outputName(opts.fileName, outputFormat),
      mime: mimeForFormat(outputFormat),
      fontType: result && result.fontName ? result.fontName : 'unknown',
      outputFormat,
      metadata: result && result.metadata ? result.metadata : undefined,
      glyphCount: result && result.glyphCount ? result.glyphCount : 0
    };
  }

  if (typeof window.keyfontConvertFontBytes !== 'function') {
    window.keyfontConvertFontBytes = keyfontConvertFontBytes;
  }
}());
