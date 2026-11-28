'use strict';

// Show error toast
function showError(message = 'Oops, something went wrong', autoDismiss = false) {
  const toast = document.getElementById('error-toast');
  const messageEl = document.getElementById('error-toast-message');
  if (!toast || !messageEl) {
    console.warn('[KeyFont] showError (no UI):', message);
    return;
  }
  messageEl.textContent = message;

  // Show details (email) only for generic errors
  if (message === 'Oops, something went wrong') {
    toast.classList.add('show', 'show-details');
  } else {
    toast.classList.add('show');
    toast.classList.remove('show-details');
  }

  // Auto-dismiss only for specific errors (like unsupported format)
  if (autoDismiss) {
    setTimeout(() => toast.classList.remove('show', 'show-details'), 3000);
  }
}

// Helpers required by type1.js (normally exported by font-manager.js)
window.bytesToLatin1 = function(bytes) {
  if (!(bytes instanceof Uint8Array)) return '';
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
};
window.normalizeType1Bytes = function(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 6) return bytes;
  if (bytes[0] !== 0x80 || bytes[1] < 1 || bytes[1] > 3) return bytes;
  let offset = 0;
  const chunks = [];
  let foundEnd = false;
  let parsedAny = false;
  while (offset + 6 <= bytes.length && bytes[offset] === 0x80) {
    parsedAny = true;
    const type = bytes[offset + 1];
    const length = (bytes[offset+2] | (bytes[offset+3]<<8) | (bytes[offset+4]<<16) | (bytes[offset+5]<<24)) >>> 0;
    offset += 6;
    if (!length || offset + length > bytes.length) return bytes;
    chunks.push(bytes.slice(offset, offset + length));
    offset += length;
    if (type === 3) { foundEnd = true; break; }
  }
  const trailing = bytes.length - offset;
  const hasTruncatedType3 = trailing === 2 && bytes[offset] === 0x80 && bytes[offset + 1] === 0x03;
  const acceptWithoutType3 = parsedAny && (offset === bytes.length || hasTruncatedType3);
  if (!chunks.length || (!foundEnd && !acceptWithoutType3)) return bytes;
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { merged.set(c, pos); pos += c.length; }
  return merged;
};

// Dynamically load fflate only if needed
let fflateModule = null;
async function loadFflate() {
  if (fflateModule) return fflateModule;
  if (typeof fflate !== 'undefined') {
    fflateModule = fflate;
    return fflateModule;
  }
  // Try dynamic import
  try {
    const script = document.createElement('script');
    script.src = 'dist/fflate.js';
    await new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
    fflateModule = fflate;
    return fflateModule;
  } catch (e) {
    throw new Error('Failed to load fflate.js for WOFF support');
  }
}

// Dynamically load brotli libraries only if needed
let brotliDecodeLoaded = false;
let brotliEncodeLoaded = false;

async function loadBrotliDecode() {
  if (brotliDecodeLoaded && typeof window.BrotliDecode === 'function') {
    return true;
  }
  if (typeof window.BrotliDecode === 'function') {
    brotliDecodeLoaded = true;
    return true;
  }
  // Try dynamic import
  try {
    const script = document.createElement('script');
    script.src = 'dist/brotli.js';
    await new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
    brotliDecodeLoaded = true;
    return typeof window.BrotliDecode === 'function';
  } catch (e) {
    throw new Error('Failed to load brotli.js for WOFF2 decompression');
  }
}

async function loadBrotliEncode() {
  if (brotliEncodeLoaded && typeof window.brotli !== 'undefined') {
    return true;
  }
  if (typeof window.brotli !== 'undefined') {
    brotliEncodeLoaded = true;
    return true;
  }
  // Try dynamic import
  try {
    const script = document.createElement('script');
    script.src = 'dist/brotli-js.js';
    await new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
    brotliEncodeLoaded = true;
    return typeof window.brotli !== 'undefined';
  } catch (e) {
    throw new Error('Failed to load brotli-js.js for WOFF2 compression');
  }
}

// Decompress deflate/zlib data using native browser API or fflate fallback
async function woff_decompressZlib(compressedBytes) {
  // Priority 1: Native DecompressionStream (modern browsers)
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const ds = new DecompressionStream('deflate');
      const writer = ds.writable.getWriter();
      const reader = ds.readable.getReader();
      writer.write(compressedBytes);
      writer.close();
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
      const result = new Uint8Array(totalLen);
      let pos = 0;
      for (const c of chunks) {
        result.set(c, pos);
        pos += c.length;
      }
      return result;
    } catch (e) {
      // DecompressionStream failed, try fflate
    }
  }

  // Priority 2: fflate fallback (for old browsers or if native API fails)
  const ff = await loadFflate();
  try {
    return ff.unzlibSync(compressedBytes);
  } catch (_) {
    return ff.inflateSync(compressedBytes);
  }
}

// Compress data using native browser API or fflate fallback
async function woff_compressZlib(rawBytes) {
  // Priority 1: Native CompressionStream (modern browsers)
  if (typeof CompressionStream !== 'undefined') {
    try {
      const cs = new CompressionStream('deflate');
      const writer = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      writer.write(rawBytes);
      writer.close();
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
      const result = new Uint8Array(totalLen);
      let pos = 0;
      for (const c of chunks) {
        result.set(c, pos);
        pos += c.length;
      }
      return result;
    } catch (e) {
      // CompressionStream failed, try fflate
    }
  }

  // Priority 2: fflate fallback
  const ff = await loadFflate();
  return ff.zlibSync(rawBytes);
}

async function decodeWOFFToSfnt(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 44) throw new Error('Invalid WOFF: file too small');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = dv.getUint32(0, false);
  if (signature !== 0x774F4646) throw new Error('Invalid WOFF signature');

  const flavor = dv.getUint32(4, false);
  const numTables = dv.getUint16(12, false);
  if (numTables <= 0) throw new Error('Invalid WOFF: no tables');

  const entries = [];
  let dirOff = 44;
  for (let i = 0; i < numTables; i++) {
    const tag = String.fromCharCode(bytes[dirOff], bytes[dirOff + 1], bytes[dirOff + 2], bytes[dirOff + 3]);
    const offset = dv.getUint32(dirOff + 4, false);
    const compLength = dv.getUint32(dirOff + 8, false);
    const origLength = dv.getUint32(dirOff + 12, false);
    const origChecksum = dv.getUint32(dirOff + 16, false);
    if (offset + compLength > bytes.length) throw new Error(`Invalid WOFF table bounds for ${tag}`);
    let tableData = bytes.slice(offset, offset + compLength);
    if (compLength < origLength) {
      tableData = await woff_decompressZlib(tableData);
    }
    if (tableData.length !== origLength) throw new Error(`WOFF inflate mismatch for ${tag}`);
    entries.push({ tag, data: tableData, checksum: origChecksum });
    dirOff += 20;
  }

  const maxPow2 = Math.floor(Math.log2(numTables));
  const searchRange = (1 << maxPow2) * 16;
  const entrySelector = maxPow2;
  const rangeShift = numTables * 16 - searchRange;

  let dataOff = 12 + numTables * 16;
  const positions = [];
  for (const e of entries) {
    positions.push(dataOff);
    dataOff += (e.data.length + 3) & ~3;
  }

  const out = new Uint8Array(dataOff);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, flavor, false);
  odv.setUint16(4, numTables, false);
  odv.setUint16(6, searchRange, false);
  odv.setUint16(8, entrySelector, false);
  odv.setUint16(10, rangeShift, false);

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const entryOff = 12 + i * 16;
    for (let j = 0; j < 4; j++) out[entryOff + j] = e.tag.charCodeAt(j) || 0x20;
    odv.setUint32(entryOff + 4, e.checksum >>> 0, false);
    odv.setUint32(entryOff + 8, positions[i], false);
    odv.setUint32(entryOff + 12, e.data.length, false);
    out.set(e.data, positions[i]);
  }
  return out;
}

async function encodeSfntToWOFF(sfntBytes) {
  const bytes = sfntBytes instanceof Uint8Array ? sfntBytes : new Uint8Array(sfntBytes);
  if (bytes.length < 12) throw new Error('Invalid SFNT data');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flavor = dv.getUint32(0, false);
  const numTables = dv.getUint16(4, false);
  if (numTables <= 0) throw new Error('Invalid SFNT: no tables');

  const entries = [];
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    const tag = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    const checksum = dv.getUint32(off + 4, false);
    const offset = dv.getUint32(off + 8, false);
    const length = dv.getUint32(off + 12, false);
    if (offset + length > bytes.length) throw new Error(`Invalid SFNT table bounds for ${tag}`);
    const raw = bytes.slice(offset, offset + length);
    let comp = await woff_compressZlib(raw);
    if (!comp || comp.length >= raw.length) comp = raw;
    entries.push({ tag, checksum, rawLength: raw.length, compData: comp, compLength: comp.length });
  }

  entries.sort((a, b) => a.tag.localeCompare(b.tag));

  const headerSize = 44;
  const dirSize = numTables * 20;
  let dataOff = headerSize + dirSize;
  const offsets = [];
  for (const e of entries) {
    offsets.push(dataOff);
    dataOff += (e.compLength + 3) & ~3;
  }

  const out = new Uint8Array(dataOff);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, 0x774F4646, false); // 'wOFF'
  odv.setUint32(4, flavor, false);
  odv.setUint32(8, out.length, false);
  odv.setUint16(12, numTables, false);
  odv.setUint16(14, 0, false);
  odv.setUint32(16, bytes.length, false); // totalSfntSize
  odv.setUint16(20, 1, false); // majorVersion
  odv.setUint16(22, 0, false); // minorVersion
  // metadata/private fields remain zero

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const off = 44 + i * 20;
    for (let j = 0; j < 4; j++) out[off + j] = e.tag.charCodeAt(j) || 0x20;
    odv.setUint32(off + 4, offsets[i], false);
    odv.setUint32(off + 8, e.compLength, false);
    odv.setUint32(off + 12, e.rawLength, false);
    odv.setUint32(off + 16, e.checksum >>> 0, false);
    out.set(e.compData, offsets[i]);
  }

  return out;
}

// ═══════════════════════════════════════════════════════════════════
// WOFF2 DECODER / ENCODER (Pure JavaScript, browser-native Brotli)
// ═══════════════════════════════════════════════════════════════════

const WOFF2_KNOWN_TAGS = [
  'cmap','head','hhea','hmtx','maxp','name','OS/2','post',
  'cvt ','fpgm','glyf','loca','prep','CFF ','VORG','EBDT',
  'EBLC','gasp','hdmx','kern','LTSH','PCLT','VDMX','vhea',
  'vmtx','BASE','GDEF','GPOS','GSUB','EBSC','JSTF','MATH',
  'CBDT','CBLC','COLR','CPAL','SVG ','sbix','acnt','avar',
  'bdat','bloc','bsln','cvar','fdsc','feat','fmtx','fvar',
  'gvar','hsty','just','lcar','mort','morx','opbd','prop',
  'trak','Zapf','Silf','Glat','Gloc','Feat','Sill'
];

function woff2_tagToU32(tag) {
  return ((tag.charCodeAt(0) << 24) | (tag.charCodeAt(1) << 16) |
          (tag.charCodeAt(2) << 8) | tag.charCodeAt(3)) >>> 0;
}

function woff2_readBase128(bytes, off) {
  let result = 0;
  for (let i = 0; i < 5; i++) {
    const b = bytes[off++];
    if (i === 0 && b === 0x80) throw new Error('Invalid UIntBase128');
    if ((result & 0xFE000000) !== 0) throw new Error('UIntBase128 overflow');
    result = (result << 7) | (b & 0x7F);
    if ((b & 0x80) === 0) return { value: result >>> 0, offset: off };
  }
  throw new Error('UIntBase128 too long');
}

function woff2_writeBase128(value) {
  const bytes = [];
  let len = 1;
  let tmp = value;
  while (tmp >= 128) { tmp >>= 7; len++; }
  for (let i = len - 1; i >= 0; i--) {
    bytes.push(((value >> (7 * i)) & 0x7F) | (i > 0 ? 0x80 : 0));
  }
  return bytes;
}

function woff2_read255UShort(bytes, off) {
  const code = bytes[off++];
  if (code === 253) {
    return { value: (bytes[off] << 8) | bytes[off + 1], offset: off + 2 };
  } else if (code === 255) {
    return { value: 253 + bytes[off], offset: off + 1 };
  } else if (code === 254) {
    return { value: 506 + bytes[off], offset: off + 1 };
  }
  return { value: code, offset: off };
}

async function woff2_decompressBrotli(compressedBytes) {
  // Priority 1: Node.js zlib (FASTEST - native code, for Electron or Node environments)
  if (typeof require !== 'undefined') {
    try {
      const zlib = require('zlib');
      const buffer = Buffer.from(compressedBytes);
      return new Promise((resolve, reject) => {
        zlib.brotliDecompress(buffer, (err, result) => {
          if (err) reject(err);
          else resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
        });
      });
    } catch (e) {
      // Node.js failed, try other methods
    }
  }

  // Priority 2: DecompressionStream (FAST - native browser API)
  if (typeof DecompressionStream !== 'undefined') {
    try {
      let ds;
      try { ds = new DecompressionStream('br'); } catch (_) {
        ds = new DecompressionStream('brotli');
      }
      const writer = ds.writable.getWriter();
      const reader = ds.readable.getReader();
      writer.write(compressedBytes);
      writer.close();
      const chunks = [];
      let totalLen = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        totalLen += value.length;
      }
      const result = new Uint8Array(totalLen);
      let pos = 0;
      for (const c of chunks) { result.set(c, pos); pos += c.length; }
      return result;
    } catch (e) {
      // DecompressionStream failed, try fallback
    }
  }

  // Priority 3: Custom BrotliDecode (SLOW - pure JS, dynamically loaded from dist/brotli.js)
  try {
    await loadBrotliDecode();
    if (typeof window.BrotliDecode === 'function') {
      // BrotliDecode expects Int8Array, returns Int8Array
      const input = new Int8Array(compressedBytes.buffer, compressedBytes.byteOffset, compressedBytes.byteLength);
      const output = window.BrotliDecode(input);
      return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
    }
  } catch (e) {
    throw new Error('BrotliDecode failed: ' + e.message);
  }

  throw new Error(
    'Brotli decompression not supported. Tried: Node.js zlib, DecompressionStream, and BrotliDecode (dist/brotli.js). ' +
    'Please use Chrome 120+, Firefox 131+, Safari 18.4+, or ensure dist/brotli.js is available.'
  );
}

async function woff2_compressBrotli(rawBytes) {
  // Priority 1: Node.js zlib (FASTEST - native code)
  if (typeof require !== 'undefined') {
    try {
      const zlib = require('zlib');
      const buffer = Buffer.from(rawBytes);
      return new Promise((resolve, reject) => {
        zlib.brotliCompress(buffer, (err, result) => {
          if (err) reject(err);
          else resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
        });
      });
    } catch (e) {
      // Node.js failed, try browser API
    }
  }

  // Priority 2: brotli-js library (SLOW - pure JS, dynamically loaded from dist/brotli-js.js)
  try {
    await loadBrotliEncode();
    if (typeof window.brotli !== 'undefined' && typeof window.brotli.compressArray === 'function') {
      // brotli.compressArray expects Uint8Array and compression level (0-11)
      // Returns Uint8Array of compressed data
      const compressed = window.brotli.compressArray(rawBytes, 11);
      return compressed;
    }
  } catch (e) {
    throw new Error('brotli.compressArray failed: ' + e.message);
  }

  throw new Error(
    'Brotli compression not supported. Tried: Node.js zlib and brotli-js library. ' +
    'Please use a Node.js/Electron environment or ensure brotli-js.js is available.'
  );
}

// ── TripletDecode (from Google WOFF2 reference) ──────────────────
function woff2_withSign(flag, baseval) {
  return (flag & 1) ? baseval : -baseval;
}

function woff2_tripletDecode(flagsBuf, flagsOff, glyphBuf, glyphOff, glyphAvail, nPoints) {
  const points = [];
  let x = 0, y = 0, ti = 0;
  for (let i = 0; i < nPoints; i++) {
    const flag = flagsBuf[flagsOff + i];
    const onCurve = !(flag >> 7);
    const f = flag & 0x7F;
    let ndb; // n_data_bytes
    if (f < 84)       ndb = 1;
    else if (f < 120) ndb = 2;
    else if (f < 124) ndb = 3;
    else              ndb = 4;
    if (ti + ndb > glyphAvail) throw new Error('TripletDecode: out of bounds');
    const d = glyphOff + ti;
    let dx, dy;
    if (f < 10) {
      dx = 0;
      dy = woff2_withSign(f, ((f & 14) << 7) + glyphBuf[d]);
    } else if (f < 20) {
      dx = woff2_withSign(f, (((f - 10) & 14) << 7) + glyphBuf[d]);
      dy = 0;
    } else if (f < 84) {
      const b0 = f - 20, b1 = glyphBuf[d];
      dx = woff2_withSign(f, 1 + (b0 & 0x30) + (b1 >> 4));
      dy = woff2_withSign(f >> 1, 1 + ((b0 & 0x0C) << 2) + (b1 & 0x0F));
    } else if (f < 120) {
      const b0 = f - 84;
      dx = woff2_withSign(f, 1 + ((b0 / 12 | 0) << 8) + glyphBuf[d]);
      dy = woff2_withSign(f >> 1, 1 + (((b0 % 12) >> 2) << 8) + glyphBuf[d + 1]);
    } else if (f < 124) {
      const b2 = glyphBuf[d + 1];
      dx = woff2_withSign(f, (glyphBuf[d] << 4) + (b2 >> 4));
      dy = woff2_withSign(f >> 1, ((b2 & 0x0F) << 8) + glyphBuf[d + 2]);
    } else {
      dx = woff2_withSign(f, (glyphBuf[d] << 8) + glyphBuf[d + 1]);
      dy = woff2_withSign(f >> 1, (glyphBuf[d + 2] << 8) + glyphBuf[d + 3]);
    }
    ti += ndb;
    x += dx; y += dy;
    points.push({ x, y, onCurve });
  }
  return { points, bytesConsumed: ti };
}

// ── Store16 / StoreU32 helpers (big-endian) ──────────────────────
function woff2_store16(buf, off, val) {
  buf[off] = (val >> 8) & 0xFF; buf[off + 1] = val & 0xFF; return off + 2;
}
function woff2_storeU32(buf, off, val) {
  buf[off] = (val >>> 24) & 0xFF; buf[off + 1] = (val >>> 16) & 0xFF;
  buf[off + 2] = (val >>> 8) & 0xFF; buf[off + 3] = val & 0xFF; return off + 4;
}

// ── Reconstruct transformed glyf + loca ─────────────────────────
function woff2_reconstructGlyf(data, dataOff, transformLength) {
  const dv = new DataView(data.buffer, data.byteOffset + dataOff, transformLength);
  let off = 0;
  /* header */ off += 2; // reserved
  const optionFlags = dv.getUint16(off, false); off += 2;
  const numGlyphs = dv.getUint16(off, false); off += 2;
  const indexFormat = dv.getUint16(off, false); off += 2;
  const hasOverlapBitmap = (optionFlags & 1) !== 0;
  const streamSizes = [];
  for (let i = 0; i < 7; i++) { streamSizes.push(dv.getUint32(off, false)); off += 4; }

  // Compute stream positions (absolute within data)
  const abs = dataOff;
  const sOff = []; let s = off;
  for (let i = 0; i < 7; i++) { sOff.push(abs + s); s += streamSizes[i]; }

  let nContourPos  = sOff[0];
  let nPointsPos   = sOff[1];
  let flagPos      = sOff[2];
  let glyphPos     = sOff[3];
  let compositePos = sOff[4];
  const bboxStart  = sOff[5];
  let instructPos  = sOff[6];

  // Overlap bitmap follows the 7 streams
  let overlapBitmapOff = abs + s;

  // Bbox bitmap is the first part of bbox stream
  const bboxBitmapLen = ((numGlyphs + 31) >> 5) << 2;
  let bboxDataPos = bboxStart + bboxBitmapLen;

  const glyphStreamEnd = sOff[3] + streamSizes[3];
  const xMins = new Int16Array(numGlyphs);
  const locaValues = [];
  const glyphBuffers = [];
  let totalGlyfSize = 0;

  for (let i = 0; i < numGlyphs; i++) {
    const nContours = (data[nContourPos] << 8) | data[nContourPos + 1];
    nContourPos += 2;
    const nContoursSigned = nContours > 32767 ? nContours - 65536 : nContours;
    const haveBbox = (data[bboxStart + (i >> 3)] & (0x80 >> (i & 7))) !== 0;

    if (nContoursSigned === 0) {
      // Empty glyph
      locaValues.push(totalGlyfSize);
      continue;
    }

    if (nContoursSigned === -1) {
      // ── Composite glyph ──
      let cPos = compositePos;
      let cFlags = 0x0020; // MORE_COMPONENTS
      let haveInstr = false;
      const cStart = cPos;
      while (cFlags & 0x0020) {
        cFlags = (data[cPos] << 8) | data[cPos + 1]; cPos += 2;
        haveInstr = haveInstr || !!(cFlags & 0x0100);
        let argSz = 2; // glyphIndex
        if (cFlags & 0x0001) argSz += 4; else argSz += 2;
        if (cFlags & 0x0008)      argSz += 2;
        else if (cFlags & 0x0040) argSz += 4;
        else if (cFlags & 0x0080) argSz += 8;
        cPos += argSz;
      }
      const compositeSize = cPos - cStart;
      let instrSize = 0;
      if (haveInstr) {
        const r = woff2_read255UShort(data, glyphPos);
        instrSize = r.value; glyphPos = r.offset;
      }
      const bufSz = 10 + compositeSize + (haveInstr ? 2 + instrSize : 0);
      const buf = new Uint8Array(bufSz);
      let b = 0;
      b = woff2_store16(buf, b, 0xFFFF); // nContours = -1
      buf.set(data.subarray(bboxDataPos, bboxDataPos + 8), b); bboxDataPos += 8; b += 8;
      buf.set(data.subarray(cStart, cStart + compositeSize), b); b += compositeSize;
      compositePos = cPos;
      if (haveInstr) {
        b = woff2_store16(buf, b, instrSize);
        buf.set(data.subarray(instructPos, instructPos + instrSize), b);
        instructPos += instrSize; b += instrSize;
      }
      xMins[i] = (buf[2] << 8) | buf[3]; if (xMins[i] > 32767) xMins[i] -= 65536;
      locaValues.push(totalGlyfSize);
      glyphBuffers.push(buf.subarray(0, b));
      totalGlyfSize += (b + 3) & ~3;
    } else {
      // ── Simple glyph ──
      const nc = nContoursSigned;
      const nPointsVec = [];
      let totalPts = 0;
      for (let j = 0; j < nc; j++) {
        const r = woff2_read255UShort(data, nPointsPos);
        nPointsVec.push(r.value); totalPts += r.value; nPointsPos = r.offset;
      }
      // Triplet decode
      const glyphAvail = glyphStreamEnd - glyphPos;
      const td = woff2_tripletDecode(data, flagPos, data, glyphPos, glyphAvail, totalPts);
      flagPos += totalPts;
      glyphPos += td.bytesConsumed;
      // Instruction size
      const ir = woff2_read255UShort(data, glyphPos);
      const instrSize = ir.value; glyphPos = ir.offset;
      // Bbox
      let xMin, yMin, xMax, yMax;
      if (haveBbox) {
        xMin = (data[bboxDataPos] << 8) | data[bboxDataPos + 1]; if (xMin > 32767) xMin -= 65536;
        yMin = (data[bboxDataPos + 2] << 8) | data[bboxDataPos + 3]; if (yMin > 32767) yMin -= 65536;
        xMax = (data[bboxDataPos + 4] << 8) | data[bboxDataPos + 5]; if (xMax > 32767) xMax -= 65536;
        yMax = (data[bboxDataPos + 6] << 8) | data[bboxDataPos + 7]; if (yMax > 32767) yMax -= 65536;
        bboxDataPos += 8;
      } else {
        const pts = td.points;
        xMin = xMax = pts.length ? pts[0].x : 0;
        yMin = yMax = pts.length ? pts[0].y : 0;
        for (let p = 1; p < pts.length; p++) {
          if (pts[p].x < xMin) xMin = pts[p].x; if (pts[p].x > xMax) xMax = pts[p].x;
          if (pts[p].y < yMin) yMin = pts[p].y; if (pts[p].y > yMax) yMax = pts[p].y;
        }
      }
      const hasOvlp = hasOverlapBitmap &&
        (data[overlapBitmapOff + (i >> 3)] & (0x80 >> (i & 7))) !== 0;
      // Encode flags + coordinates in TrueType format
      const ON = 1, XS = 2, YS = 4, REP = 8, XSAME = 16, YSAME = 32, OVL = 64;
      const pFlags = []; const xC = []; const yC = [];
      let lx = 0, ly = 0;
      for (let p = 0; p < td.points.length; p++) {
        const pt = td.points[p];
        let pf = pt.onCurve ? ON : 0;
        if (hasOvlp && p === 0) pf |= OVL;
        const dx = pt.x - lx, dy = pt.y - ly;
        if (dx === 0) { pf |= XSAME; }
        else if (dx > -256 && dx < 256) { pf |= XS | (dx > 0 ? XSAME : 0); xC.push({ s: true, v: Math.abs(dx) }); }
        else { xC.push({ s: false, v: dx }); }
        if (dy === 0) { pf |= YSAME; }
        else if (dy > -256 && dy < 256) { pf |= YS | (dy > 0 ? YSAME : 0); yC.push({ s: true, v: Math.abs(dy) }); }
        else { yC.push({ s: false, v: dy }); }
        pFlags.push(pf); lx = pt.x; ly = pt.y;
      }
      // Run-length encode flags
      const ef = [];
      let fi = 0;
      while (fi < pFlags.length) {
        const cf = pFlags[fi]; let rc = 0;
        while (fi + 1 + rc < pFlags.length && pFlags[fi + 1 + rc] === cf && rc < 255) rc++;
        if (rc > 0) { ef.push(cf | REP); ef.push(rc); fi += 1 + rc; }
        else { ef.push(cf); fi++; }
      }
      let xSz = 0; for (const c of xC) xSz += c.s ? 1 : 2;
      let ySz = 0; for (const c of yC) ySz += c.s ? 1 : 2;
      const bufSz = 10 + 2 * nc + 2 + instrSize + ef.length + xSz + ySz;
      const buf = new Uint8Array(bufSz);
      let b = 0;
      b = woff2_store16(buf, b, nc);
      b = woff2_store16(buf, b, xMin & 0xFFFF);
      b = woff2_store16(buf, b, yMin & 0xFFFF);
      b = woff2_store16(buf, b, xMax & 0xFFFF);
      b = woff2_store16(buf, b, yMax & 0xFFFF);
      let ep = -1;
      for (let ci = 0; ci < nc; ci++) { ep += nPointsVec[ci]; b = woff2_store16(buf, b, ep); }
      b = woff2_store16(buf, b, instrSize);
      buf.set(data.subarray(instructPos, instructPos + instrSize), b);
      instructPos += instrSize; b += instrSize;
      for (const f of ef) buf[b++] = f;
      for (const c of xC) { if (c.s) buf[b++] = c.v; else { b = woff2_store16(buf, b, c.v & 0xFFFF); } }
      for (const c of yC) { if (c.s) buf[b++] = c.v; else { b = woff2_store16(buf, b, c.v & 0xFFFF); } }
      xMins[i] = xMin;
      locaValues.push(totalGlyfSize);
      glyphBuffers.push(buf.subarray(0, b));
      totalGlyfSize += (b + 3) & ~3;
    }
  }
  locaValues.push(totalGlyfSize);
  // Build glyf table
  const glyfTable = new Uint8Array(totalGlyfSize);
  let gOff = 0;
  for (const gb of glyphBuffers) { glyfTable.set(gb, gOff); gOff += (gb.length + 3) & ~3; }
  // Build loca table
  const locaEntrySz = indexFormat ? 4 : 2;
  const locaTable = new Uint8Array(locaValues.length * locaEntrySz);
  const locaDv = new DataView(locaTable.buffer);
  for (let i = 0; i < locaValues.length; i++) {
    if (indexFormat) locaDv.setUint32(i * 4, locaValues[i], false);
    else locaDv.setUint16(i * 2, locaValues[i] >> 1, false);
  }
  return { glyfTable, locaTable, numGlyphs, indexFormat, xMins };
}

// ── Reconstruct transformed hmtx ────────────────────────────────
function woff2_reconstructHmtx(data, dataOff, dataLen, numGlyphs, numHMetrics, xMins) {
  let off = dataOff;
  const flags = data[off++];
  if ((flags & 0xFC) !== 0) throw new Error('Invalid hmtx transform flags');
  const hasPropLsbs = (flags & 1) === 0;
  const hasMonoLsbs = (flags & 2) === 0;
  const aw = []; const lsbs = [];
  for (let i = 0; i < numHMetrics; i++) { aw.push((data[off] << 8) | data[off + 1]); off += 2; }
  for (let i = 0; i < numHMetrics; i++) {
    if (hasPropLsbs) { let v = (data[off] << 8) | data[off + 1]; if (v > 32767) v -= 65536; lsbs.push(v); off += 2; }
    else lsbs.push(xMins[i]);
  }
  for (let i = numHMetrics; i < numGlyphs; i++) {
    if (hasMonoLsbs) { let v = (data[off] << 8) | data[off + 1]; if (v > 32767) v -= 65536; lsbs.push(v); off += 2; }
    else lsbs.push(xMins[i]);
  }
  const hmtx = new Uint8Array(2 * numGlyphs + 2 * numHMetrics);
  let h = 0;
  for (let i = 0; i < numGlyphs; i++) {
    if (i < numHMetrics) { hmtx[h++] = (aw[i] >> 8) & 0xFF; hmtx[h++] = aw[i] & 0xFF; }
    const l = lsbs[i] & 0xFFFF; hmtx[h++] = (l >> 8) & 0xFF; hmtx[h++] = l & 0xFF;
  }
  return hmtx;
}

// ── Main WOFF2 → SFNT decoder ───────────────────────────────────
async function decodeWOFF2ToSfnt(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 48) throw new Error('Invalid WOFF2: file too small');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  const signature = dv.getUint32(off, false); off += 4;
  if (signature !== 0x774F4632) throw new Error('Invalid WOFF2 signature');
  const flavor = dv.getUint32(off, false); off += 4;
  /*length*/ off += 4;
  const numTables = dv.getUint16(off, false); off += 2;
  off += 2; // reserved
  off += 4; // totalSfntSize
  const totalCompressedSize = dv.getUint32(off, false); off += 4;
  off += 2 + 2; // major/minor version
  off += 4 + 4 + 4; // meta offset/length/origLength
  off += 4 + 4; // priv offset/length

  // Read table directory
  const tables = [];
  let srcOffset = 0;
  for (let i = 0; i < numTables; i++) {
    const fb = bytes[off++];
    let tag;
    if ((fb & 0x3F) === 0x3F) {
      tag = String.fromCharCode(bytes[off], bytes[off+1], bytes[off+2], bytes[off+3]); off += 4;
    } else {
      tag = WOFF2_KNOWN_TAGS[fb & 0x3F];
    }
    const xv = (fb >> 6) & 0x03;
    const hasTx = (tag === 'glyf' || tag === 'loca') ? (xv === 0) : (xv !== 0);
    let r = woff2_readBase128(bytes, off); const origLen = r.value; off = r.offset;
    let txLen = origLen;
    if (hasTx) { r = woff2_readBase128(bytes, off); txLen = r.value; off = r.offset; }
    tables.push({ tag, xv, hasTx, origLen, txLen, srcOff: srcOffset, srcLen: txLen });
    srcOffset += txLen;
  }

  // Decompress Brotli data
  const compOff = off;
  const compressed = bytes.subarray(compOff, compOff + totalCompressedSize);
  const unc = await woff2_decompressBrotli(compressed);

  // Gather info needed for transforms
  let glyfResult = null;
  let numHMetrics = 0;
  for (const t of tables) {
    if (t.tag === 'hhea' && !t.hasTx && t.srcLen >= 36) {
      numHMetrics = (unc[t.srcOff + 34] << 8) | unc[t.srcOff + 35];
    }
  }
  // Reconstruct transformed glyf/loca
  for (const t of tables) {
    if (t.tag === 'glyf' && t.hasTx) {
      glyfResult = woff2_reconstructGlyf(unc, t.srcOff, t.txLen);
    }
  }

  // Sort tables by tag for SFNT output
  const sorted = [...tables].sort((a, b) => woff2_tagToU32(a.tag) - woff2_tagToU32(b.tag));

  // Build table data
  const sfntHdrSz = 12 + numTables * 16;
  const entries = [];
  let dOff = sfntHdrSz;
  for (const t of sorted) {
    let td;
    if (t.tag === 'glyf' && t.hasTx && glyfResult)      td = glyfResult.glyfTable;
    else if (t.tag === 'loca' && t.hasTx && glyfResult)  td = glyfResult.locaTable;
    else if (t.tag === 'hmtx' && t.hasTx && glyfResult)  td = woff2_reconstructHmtx(unc, t.srcOff, t.srcLen, glyfResult.numGlyphs, numHMetrics, glyfResult.xMins);
    else if (t.tag === 'head' && !t.hasTx) {
      // Zero checkSumAdjustment before computing checksums
      td = unc.slice(t.srcOff, t.srcOff + t.srcLen);
      if (td.length >= 12) { td[8] = td[9] = td[10] = td[11] = 0; }
    }
    else td = unc.subarray(t.srcOff, t.srcOff + t.srcLen);
    // Checksum
    const padded = new Uint8Array((td.length + 3) & ~3); padded.set(td);
    let cs = 0;
    for (let j = 0; j < padded.length; j += 4)
      cs = (cs + ((padded[j] << 24) | (padded[j+1] << 16) | (padded[j+2] << 8) | padded[j+3])) >>> 0;
    entries.push({ tag: t.tag, cs, offset: dOff, length: td.length, data: td });
    dOff += (td.length + 3) & ~3;
  }

  // Assemble SFNT
  const sfnt = new Uint8Array(dOff);
  const sv = new DataView(sfnt.buffer);
  sv.setUint32(0, flavor, false);
  sv.setUint16(4, numTables, false);
  let mp = 0; while ((1 << (mp + 1)) <= numTables) mp++;
  const sr = (1 << mp) * 16;
  sv.setUint16(6, sr, false); sv.setUint16(8, mp, false);
  sv.setUint16(10, numTables * 16 - sr, false);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i], eo = 12 + i * 16;
    for (let j = 0; j < 4; j++) sfnt[eo + j] = e.tag.charCodeAt(j);
    sv.setUint32(eo + 4, e.cs, false);
    sv.setUint32(eo + 8, e.offset, false);
    sv.setUint32(eo + 12, e.length, false);
    sfnt.set(e.data, e.offset);
  }
  // Fix head checkSumAdjustment
  const he = entries.find(e => e.tag === 'head');
  if (he && he.length >= 12) {
    sv.setUint32(he.offset + 8, 0, false);
    let tc = 0;
    for (let j = 0; j < sfnt.length; j += 4)
      tc = (tc + ((sfnt[j] << 24) | (sfnt[j+1] << 16) | (sfnt[j+2] << 8) | (sfnt[j+3] || 0))) >>> 0;
    sv.setUint32(he.offset + 8, (0xB1B0AFBA - tc) >>> 0, false);
  }
  return sfnt;
}

// ── Main SFNT → WOFF2 encoder ───────────────────────────────────
async function encodeSfntToWOFF2(sfntBytes) {
  const bytes = sfntBytes instanceof Uint8Array ? sfntBytes : new Uint8Array(sfntBytes);
  if (bytes.length < 12) throw new Error('Invalid SFNT data');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flavor = dv.getUint32(0, false);
  const numTables = dv.getUint16(4, false);
  // Parse SFNT table directory
  const stables = [];
  for (let i = 0; i < numTables; i++) {
    const o = 12 + i * 16;
    const tag = String.fromCharCode(bytes[o], bytes[o+1], bytes[o+2], bytes[o+3]);
    stables.push({ tag, offset: dv.getUint32(o + 8, false), length: dv.getUint32(o + 12, false) });
  }
  // Concatenate raw table data (null transforms only)
  let totalUnc = 0;
  for (const t of stables) totalUnc += t.length;
  const uncBuf = new Uint8Array(totalUnc);
  let uOff = 0;
  const dirEntries = [];
  for (const t of stables) {
    dirEntries.push({ tag: t.tag, origLen: t.length, srcOff: uOff });
    uncBuf.set(bytes.subarray(t.offset, t.offset + t.length), uOff);
    uOff += t.length;
  }
  // Brotli compress
  const compressed = await woff2_compressBrotli(uncBuf);
  // Build table directory bytes
  const dirBytes = [];
  for (const e of dirEntries) {
    const idx = WOFF2_KNOWN_TAGS.indexOf(e.tag);
    // For glyf/loca use xform version 3 (null transform)
    let xv = 0;
    if (e.tag === 'glyf' || e.tag === 'loca') xv = 3;
    const flagByte = (xv << 6) | (idx >= 0 ? idx : 0x3F);
    dirBytes.push(flagByte);
    if (idx < 0) {
      for (let j = 0; j < 4; j++) dirBytes.push(e.tag.charCodeAt(j));
    }
    dirBytes.push(...woff2_writeBase128(e.origLen));
    // No transformLength since we use null transforms
  }
  // WOFF2 header (48 bytes) + directory + compressed data
  const totalLen = 48 + dirBytes.length + compressed.length;
  const out = new Uint8Array(totalLen);
  const ov = new DataView(out.buffer);
  let wo = 0;
  wo = woff2_storeU32(out, wo, 0x774F4632); // signature
  wo = woff2_storeU32(out, wo, flavor);
  wo = woff2_storeU32(out, wo, totalLen);
  woff2_store16(out, wo, numTables); wo += 2;
  wo += 2; // reserved
  wo = woff2_storeU32(out, wo, totalUnc + 12 + numTables * 16); // totalSfntSize
  wo = woff2_storeU32(out, wo, compressed.length);
  woff2_store16(out, wo, 1); wo += 2; // majorVersion
  wo += 2; // minorVersion
  wo += 4 + 4 + 4; // meta offset/length/origLength (all 0)
  wo += 4 + 4; // priv offset/length (all 0)
  // Directory
  for (const b of dirBytes) out[wo++] = b;
  // Compressed data
  out.set(compressed, wo);
  return out;
}

function detectContainerExtHint(ext, bytes) {
  const e = (ext || '').toLowerCase();
  if (bytes && bytes.length >= 4) {
    const sig = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    if (sig === 0x774F4646) return 'woff';
    if (sig === 0x774F4632) return 'woff2';
  }
  return e;
}

// ═══════════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════════
let state = {
  file: null,
  originalBuffer: null, // raw uploaded bytes
  buffer: null,
  inputContainer: 'sfnt', // 'sfnt' | 'woff' | 'woff2' | 'type1' | 'cff'
  outputFormat: null,  // 'ttf' | 'otf' | 'woff' | 'cff' | 'pfa' | 'pfb'
  fontType: null,      // 'ttf' | 'otf-cff' | 'cff' | 'type1'
  ttf: null,
  cffFont: null,
  type1Font: null,
  glyphs: [],          // [{id, name, unicode, chars, type}]
  selected: new Set(), // glyph IDs
  mode: 'keep',        // 'keep' | 'remove'
  searchQuery: '',
  lastClickedIdx: null,
  canRebuild: false,
  metadata: {},
  glyphsDisplayLimit: 500  // initial display limit for performance
};

// ═══════════════════════════════════════════════════════════════════
// DRAG & DROP / FILE LOADING
// ═══════════════════════════════════════════════════════════════════
const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');
const stripTextInput = document.getElementById('strip-text-input');

function handleFileSelection(file) {
  if (!file) return;
  loadFont(file);
}

if (dropZone && fileInput) {
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', e => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    handleFileSelection(file);
  });
}
let batchFiles = [];

if (fileInput) {
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files);
    if (files.length === 0) return;

    if (files.length === 1) {
      handleFileSelection(files[0]);
    } else {
      // Multiple files - enter batch mode
      batchFiles = files;
      showBatchPanel();
    }
    fileInput.value = '';
  });
}

function showBatchPanel() {
  document.getElementById('drop-zone').setAttribute('hidden', '');
  document.getElementById('batch-panel').removeAttribute('hidden');
  document.getElementById('batch-count').textContent = batchFiles.length;
}

function cancelBatch() {
  batchFiles = [];
  document.getElementById('batch-panel').setAttribute('hidden', '');
  document.getElementById('drop-zone').removeAttribute('hidden');
}

async function startBatchConversion() {
  const format = document.getElementById('batch-format').value;
  const progressBar = document.getElementById('batch-progress-fill');
  const progressText = document.getElementById('batch-progress-text');
  const resultsDiv = document.getElementById('batch-results');
  const batchButtons = document.querySelector('.batch-buttons');

  document.getElementById('batch-progress').removeAttribute('hidden');
  document.getElementById('batch-results').removeAttribute('hidden');
  resultsDiv.innerHTML = '';
  if (batchButtons) batchButtons.style.display = 'none';

  for (let i = 0; i < batchFiles.length; i++) {
    const file = batchFiles[i];
    const progress = ((i + 1) / batchFiles.length * 100).toFixed(0);
    progressBar.style.width = progress + '%';
    progressText.textContent = `Processing ${i + 1} of ${batchFiles.length}: ${file.name}`;

    try {
      const converted = await convertSingleFile(file, format);
      downloadBlob(converted.blob, converted.filename);

      const resultItem = document.createElement('div');
      resultItem.className = 'batch-result-item success';
      resultItem.textContent = `✓ ${file.name} → ${converted.filename}`;
      resultsDiv.appendChild(resultItem);
    } catch (error) {
      const resultItem = document.createElement('div');
      resultItem.className = 'batch-result-item error';
      resultItem.textContent = `✗ ${file.name}: ${error.message}`;
      resultsDiv.appendChild(resultItem);
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  progressText.textContent = `Complete! Processed ${batchFiles.length} files.`;

  setTimeout(() => {
    cancelBatch();
    document.getElementById('batch-progress').setAttribute('hidden', '');
    document.getElementById('batch-results').setAttribute('hidden', '');
    if (batchButtons) batchButtons.style.display = 'flex';
  }, 3000);
}

async function convertSingleFile(file, targetFormat) {
  const buf = await file.arrayBuffer();
  const ext = file.name.split('.').pop().toLowerCase();

  // Parse the font
  let bytes = new Uint8Array(buf);
  const extHint = detectContainerExtHint(ext, bytes);

  let tempState = {
    ttf: null,
    cffFont: null,
    type1Font: null,
    fontType: null,
    inputContainer: 'sfnt',
    buffer: buf,
    metadata: {}
  };

  // Parse based on format
  if (extHint === 'pfa' || extHint === 'pfb') {
    tempState.inputContainer = 'type1';
    tempState.fontType = 'type1';
    const t1 = new window.Type1Font(bytes);
    t1.parse();
    tempState.type1Font = t1;
    tempState.metadata = extractType1Metadata(t1);
  } else if (extHint === 'cff') {
    tempState.inputContainer = 'cff';
    tempState.fontType = 'cff';
    const cff = new window.CFFFont(bytes);
    cff.parse();
    tempState.cffFont = cff;
    tempState.metadata = extractCFFMetadata(cff);
  } else {
    let sfntBytes = bytes;
    if (extHint === 'woff') {
      sfntBytes = await decodeWOFFToSfnt(buf);
      tempState.inputContainer = 'woff';
      tempState.buffer = sfntBytes.buffer.slice(sfntBytes.byteOffset, sfntBytes.byteOffset + sfntBytes.byteLength);
    } else if (extHint === 'woff2') {
      sfntBytes = await decodeWOFF2ToSfnt(buf);
      tempState.inputContainer = 'woff2';
      tempState.buffer = sfntBytes.buffer.slice(sfntBytes.byteOffset, sfntBytes.byteOffset + sfntBytes.byteLength);
    }

    const ttf = new window.TTF(tempState.buffer);
    ttf.parse();
    tempState.ttf = ttf;

    if (ttf.isCFF) {
      tempState.fontType = 'otf-cff';
      const cffTable = ttf.tables['CFF '];
      if (!cffTable) throw new Error("OTF has no 'CFF ' table");
      const cffBytes = new Uint8Array(tempState.buffer, cffTable.offset, cffTable.length);
      const cff = new window.CFFFont(cffBytes);
      cff.parse();
      tempState.cffFont = cff;
      tempState.metadata = extractTTFMetadata(ttf);
    } else {
      tempState.fontType = 'ttf';
      tempState.metadata = extractTTFMetadata(ttf);
    }
  }

  // Convert to target format (simplified - convert entire font, no subsetting)
  const baseName = file.name.replace(/\.[^.]+$/, '');
  let convertedBytes, filename, mimeType;

  if (targetFormat === 'ttf' || targetFormat === 'otf') {
    if (tempState.fontType === 'ttf' || tempState.fontType === 'otf-cff') {
      convertedBytes = new Uint8Array(tempState.buffer);
    } else if (tempState.fontType === 'cff') {
      // Wrap CFF in OTF
      convertedBytes = wrapCFFInOTF(tempState.cffFont, tempState.buffer);
    } else if (tempState.fontType === 'type1') {
      // Convert Type1 to TTF (would need full implementation)
      throw new Error('Type1 to TTF conversion not implemented for batch');
    }
    filename = `${baseName}.${targetFormat}`;
    mimeType = 'font/' + targetFormat;
  } else if (targetFormat === 'woff') {
    const sfnt = new Uint8Array(tempState.buffer);
    convertedBytes = await encodeSfntToWOFF(sfnt);
    filename = `${baseName}.woff`;
    mimeType = 'font/woff';
  } else if (targetFormat === 'woff2') {
    const sfnt = new Uint8Array(tempState.buffer);
    convertedBytes = await encodeSfntToWOFF2(sfnt);
    filename = `${baseName}.woff2`;
    mimeType = 'font/woff2';
  } else if (targetFormat === 'pfa' || targetFormat === 'pfb') {
    // This would require full glyph extraction - simplified for now
    throw new Error('PFA/PFB batch conversion requires subsetting interface');
  } else if (targetFormat === 'cff') {
    if (tempState.fontType === 'otf-cff') {
      const cffTable = tempState.ttf.tables['CFF '];
      convertedBytes = new Uint8Array(tempState.buffer, cffTable.offset, cffTable.length);
    } else {
      throw new Error('CFF extraction requires CFF-based font');
    }
    filename = `${baseName}.cff`;
    mimeType = 'application/octet-stream';
  }

  return {
    blob: new Blob([convertedBytes], { type: mimeType }),
    filename: filename
  };
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

if (stripTextInput) {
  stripTextInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stripFromText();
    }
  });
}

window.addEventListener('scroll', () => {
  const btn = document.getElementById('scroll-top');
  if (!btn) return;
  btn.classList.toggle('visible', window.scrollY > 400);
});

async function loadFont(file) {
  // Show loading overlay
  const loadingOverlay = document.getElementById('loading-overlay');
  const loadingSubtext = document.getElementById('loading-subtext');
  const startTime = Date.now();

  // Force reflow to ensure CSS transition works
  loadingOverlay.offsetHeight;
  loadingOverlay.classList.add('active');
  loadingSubtext.textContent = 'Reading file...';

  // Small delay to ensure overlay is visible
  await new Promise(resolve => setTimeout(resolve, 50));

  try {
    state.file = file;
    const buf = await file.arrayBuffer();
    state.originalBuffer = buf;
    state.buffer = buf;
    const ext = (file.name.split('.').pop() || '').toLowerCase();

    // Validate file extension
    const supportedExts = ['ttf', 'otf', 'woff', 'woff2', 'cff', 'pfa', 'pfb'];
    if (!supportedExts.includes(ext)) {
      throw new Error('UNSUPPORTED_FORMAT');
    }

    loadingSubtext.textContent = 'Parsing font data...';
    await parseFont(buf, ext);

    loadingSubtext.textContent = 'Rendering UI...';
    renderUI();

    // Ensure minimum display time of 800ms so user can see it
    const elapsed = Date.now() - startTime;
    const minDisplayTime = 800;
    const remainingTime = Math.max(0, minDisplayTime - elapsed);

    setTimeout(() => {
      loadingOverlay.classList.remove('active');
    }, remainingTime);
  } catch(e) {
    loadingOverlay.classList.remove('active');
    if (e.message === 'UNSUPPORTED_FORMAT') {
      showError('Only .ttf .otf .woff .woff2 .cff .pfa .pfb supported', true);
    } else {
      showError();
    }
    console.error(e);
  }
}

async function parseFont(buf, ext) {
  let bytes = new Uint8Array(buf);
  const extHint = detectContainerExtHint(ext, bytes);
  state.ttf = null;
  state.cffFont = null;
  state.type1Font = null;
  state.glyphs = [];
  state.selected = new Set();
  state.inputContainer = 'sfnt';
  state.outputFormat = null;
  state.buffer = buf;

  if (extHint === 'pfa' || extHint === 'pfb') {
    // Type 1
    state.inputContainer = 'type1';
    state.fontType = 'type1';
    const t1 = new window.Type1Font(bytes);
    t1.parse();
    state.type1Font = t1;
    state.glyphs = enumerateType1Glyphs(t1);
    state.metadata = extractType1Metadata(t1);
    state.canRebuild = true;
    state.outputFormat = (extHint === 'pfb') ? 'pfb' : 'pfa';
  } else if (extHint === 'cff') {
    // Raw CFF
    state.inputContainer = 'cff';
    state.fontType = 'cff';
    const cff = new window.CFFFont(bytes);
    cff.parse();
    state.cffFont = cff;
    state.glyphs = enumerateCFFGlyphs(cff, null);
    state.metadata = extractCFFMetadata(cff);
    state.canRebuild = true;
  } else {
    // TTF / OTF / WOFF / WOFF2 containers
    let sfntBytes = bytes;
    if (extHint === 'woff') {
      sfntBytes = await decodeWOFFToSfnt(buf);
      state.inputContainer = 'woff';
      state.buffer = sfntBytes.buffer.slice(sfntBytes.byteOffset, sfntBytes.byteOffset + sfntBytes.byteLength);
    } else if (extHint === 'woff2') {
      sfntBytes = await decodeWOFF2ToSfnt(buf);
      state.inputContainer = 'woff2';
      state.buffer = sfntBytes.buffer.slice(sfntBytes.byteOffset, sfntBytes.byteOffset + sfntBytes.byteLength);
    }

    const ttf = new window.TTF(state.buffer);
    ttf.parse();
    state.ttf = ttf;
    if (ttf.isCFF) {
      // OTF with CFF outlines
      state.fontType = 'otf-cff';
      const cffTable = ttf.tables['CFF '];
      if (!cffTable) throw new Error("OTF has no 'CFF ' table");
      const cffBytes = new Uint8Array(state.buffer, cffTable.offset, cffTable.length);
      const cff = new window.CFFFont(cffBytes);
      cff.parse();
      state.cffFont = cff;
      state.glyphs = enumerateCFFGlyphs(cff, ttf);
      state.metadata = extractTTFMetadata(ttf);
      state.canRebuild = true;
    } else {
      // Pure TrueType
      state.fontType = 'ttf';
      state.glyphs = enumerateTTFGlyphs(ttf);
      state.metadata = extractTTFMetadata(ttf);
      state.canRebuild = true;
    }
  }
}

// ═══════════════════════════════════════════════════════════════════
// GLYPH ENUMERATION
// ═══════════════════════════════════════════════════════════════════

function buildReverseCmapFromTTF(ttf) {
  // glyph ID → first unicode codepoint.
  // Scanning the entire Unicode space (0x20..0x10FFFF ≈ 1.1M probes) per font
  // dominated edit-mode entry (~0.85s/font). The chosen cmap subtable format
  // bounds the reachable codepoints: formats 0/4/6 are BMP-only, so probing
  // past 0xFFFF for them is pure waste. Only formats 10/12 can map the
  // supplementary planes. This makes the scan ~17× shorter for the common
  // (BMP) fonts with no loss of mappings.
  const supplementary = ttf.cmapFormat === 10 || ttf.cmapFormat === 12;
  const maxCp = supplementary ? 0x10FFFF : 0xFFFF;
  const gidToUnicode = new Map();
  // Early exit once every glyph has a mapping — a subset font's few glyphs are
  // usually all found long before the scan ceiling, so probing the rest of the
  // codepoint space is pure waste (this multiplied across the 10 CJK fonts of a
  // document into a save-time hang).
  const glyphBudget = Number.isFinite(Number(ttf.numGlyphs)) && ttf.numGlyphs > 1
    ? ttf.numGlyphs - 1 // .notdef never appears in cmap
    : Infinity;
  for (let cp = 0x20; cp <= maxCp; cp++) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue; // surrogate range
    const gid = ttf.cmap(cp);
    if (gid > 0 && !gidToUnicode.has(gid)) {
      gidToUnicode.set(gid, cp);
      if (gidToUnicode.size >= glyphBudget) break;
    }
  }
  return gidToUnicode;
}

function enumerateTTFGlyphs(ttf) {
  const reverseCmap = buildReverseCmapFromTTF(ttf);
  const glyphs = [];
  for (let id = 0; id < ttf.numGlyphs; id++) {
    const unicode = reverseCmap.get(id) ?? null;
    const chars = unicode != null ? String.fromCodePoint(unicode) : '';
    const name = getGlyphNameFromUnicode(unicode) || (id === 0 ? '.notdef' : `glyph${id}`);
    glyphs.push({ id, name, unicode, chars, glyphType: 'ttf' });
  }
  return glyphs;
}

function enumerateCFFGlyphs(cff, ttf) {
  // Build reverse cmap from TTF if available (for unicode info)
  const reverseCmap = ttf ? buildReverseCmapFromTTF(ttf) : null;
  const glyphs = [];
  const order = cff.glyphOrder || [];
  const count = cff.glyphCount || order.length;
  for (let id = 0; id < count; id++) {
    const name = order[id] || `glyph${id}`;
    let unicode = null;
    // Try glyph name → unicode via AGL
    if (window.glyphNameToUnicode) {
      const u = window.glyphNameToUnicode(name);
      if (u != null) unicode = u.codePointAt ? u.codePointAt(0) : u;
    }
    // Fallback: TTF reverse cmap
    if (unicode == null && reverseCmap) unicode = reverseCmap.get(id) ?? null;
    const chars = unicode != null ? String.fromCodePoint(unicode) : '';
    glyphs.push({ id, name, unicode, chars, glyphType: 'cff' });
  }
  return glyphs;
}

function enumerateType1Glyphs(t1) {
  const encoding = t1.encoding || [];
  const glyphs = [];
  const seenNames = new Set();
  let idx = 0;

  // Build name → unicode from encoding vector
  const nameToUnicode = new Map();
  for (let code = 0; code < 256; code++) {
    const name = encoding[code];
    if (!name || name === '.notdef') continue;
    if (!nameToUnicode.has(name)) {
      let unicode = null;
      if (window.glyphNameToUnicode) {
        const u = window.glyphNameToUnicode(name);
        if (u != null) unicode = typeof u === 'string' ? u.codePointAt(0) : u;
      }
      nameToUnicode.set(name, unicode);
    }
  }

  // .notdef always first (sequential id 0)
  glyphs.push({ id: idx++, name: '.notdef', unicode: null, chars: '', glyphType: 'type1' });
  seenNames.add('.notdef');

  // Encoded glyphs in encoding order
  for (let code = 0; code < 256; code++) {
    const name = encoding[code];
    if (!name || name === '.notdef') continue;
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    const unicode = nameToUnicode.get(name) ?? null;
    const chars = unicode != null ? String.fromCodePoint(unicode) : '';
    glyphs.push({ id: idx++, name, unicode, chars, glyphType: 'type1' });
  }

  // Any remaining charstrings not covered by encoding
  if (t1.charStrings) {
    for (const [name] of t1.charStrings) {
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      let unicode = null;
      if (window.glyphNameToUnicode) {
        const u = window.glyphNameToUnicode(name);
        if (u != null) unicode = typeof u === 'string' ? u.codePointAt(0) : u;
      }
      const chars = unicode != null ? String.fromCodePoint(unicode) : '';
      glyphs.push({ id: idx++, name, unicode, chars, glyphType: 'type1' });
    }
  }

  return glyphs;
}

function getGlyphNameFromUnicode(unicode) {
  if (unicode == null) return null;
  const ch = String.fromCodePoint(unicode);
  if (window.guessGlyphNameFromChar) return window.guessGlyphNameFromChar(ch);
  return null;
}

// ═══════════════════════════════════════════════════════════════════
// METADATA EXTRACTION
// ═══════════════════════════════════════════════════════════════════

function extractTTFMetadata(ttf) {
  const meta = {
    family: ttf.getFontFamily() || 'Unknown',
    postScript: ttf.getPostScriptName() || '',
    version: '',
    copyright: '',
    license: '',
    licenseUrl: '',
    trademark: '',
    designer: '',
    manufacturer: ''
  };
  if (!ttf.tables['name']) return meta;
  const v = ttf.table('name');
  const buf = ttf.buf;
  const dv = ttf.dv;
  let off = v.byteOffset;
  const count = dv.getUint16(off + 2, false);
  const stringOff = dv.getUint16(off + 4, false);
  off += 6;
  const nameMap = {
    0: 'copyright', 5: 'version', 7: 'trademark',
    8: 'manufacturer', 9: 'designer', 13: 'license', 14: 'licenseUrl'
  };
  for (let i = 0; i < count; i++) {
    const platformID = dv.getUint16(off, false);
    const encodingID = dv.getUint16(off + 2, false);
    const nameID = dv.getUint16(off + 6, false);
    const length = dv.getUint16(off + 8, false);
    const strOffset = dv.getUint16(off + 10, false);
    off += 12;
    const field = nameMap[nameID];
    if (!field) continue;
    if (meta[field]) continue; // already have it
    const dataStart = v.byteOffset + stringOff + strOffset;
    const strData = new Uint8Array(buf, dataStart, length);
    let str = '';
    if (platformID === 3 || (platformID === 0 && encodingID >= 3)) {
      for (let j = 0; j + 1 < strData.length; j += 2)
        str += String.fromCharCode((strData[j] << 8) | strData[j + 1]);
    } else {
      for (let j = 0; j < strData.length; j++) str += String.fromCharCode(strData[j]);
    }
    if (str.trim()) meta[field] = str.trim();
  }
  return meta;
}

function extractCFFMetadata(cff) {
  return {
    family: (cff.glyphOrder && cff.glyphOrder[0]) ? 'CFF Font' : 'Unknown',
    postScript: '',
    version: '',
    copyright: '',
    license: '',
    licenseUrl: '',
    trademark: '',
    designer: '',
    manufacturer: ''
  };
}

function extractType1Metadata(t1) {
  let license = '';
  let licenseUrl = '';
  let copyright = t1.notice || '';

  // Extract license from PostScript comments in the header
  if (t1.bytes) {
    try {
      // Get the cleartext header (before 'currentfile eexec')
      const enc = new TextEncoder();
      const markerBytes = enc.encode('currentfile eexec');
      const markerPos = findByteSubarray(t1.bytes, markerBytes);

      if (markerPos !== -1) {
        const headerBytes = t1.bytes.slice(0, markerPos);
        const headerText = new TextDecoder('latin1').decode(headerBytes);

        // Extract %% License: comment
        const licenseMatch = headerText.match(/%+\s*License:\s*(.+?)(?:\n|$)/i);
        if (licenseMatch) {
          license = licenseMatch[1].trim();
        }

        // Extract %% License URL: comment
        const licenseUrlMatch = headerText.match(/%+\s*License\s+URL:\s*(.+?)(?:\n|$)/i);
        if (licenseUrlMatch) {
          licenseUrl = licenseUrlMatch[1].trim();
        }

        // Extract %% Copyright: comment (prefer this over /Notice if present)
        const copyrightMatch = headerText.match(/%+\s*Copyright:\s*(.+?)(?:\n|$)/i);
        if (copyrightMatch) {
          copyright = copyrightMatch[1].trim();
        }

        // If no %% License: comment, try to extract from /Notice entry
        if (!license) {
          const noticeMatch = headerText.match(/\/Notice\s*\(([^)]+)\)/);
          if (noticeMatch) {
            license = noticeMatch[1].trim();
          }
        }
      }
    } catch (e) {
      console.warn('[extractType1Metadata] Error parsing license:', e);
    }
  }

  return {
    family: t1.familyName || 'Type1 Font',
    postScript: t1.fontName || '',
    version: t1.version || '',
    copyright: copyright,
    license: license,
    licenseUrl: licenseUrl,
    trademark: '',
    designer: '',
    manufacturer: ''
  };
}

function getOutputFormatLabel(fmt) {
  return {
    ttf: 'TTF (.ttf)',
    otf: 'OTF (.otf)',
    woff: 'WOFF (.woff)',
    woff2: 'WOFF2 (.woff2)',
    cff: 'CFF (.cff)',
    pfa: 'PFA (.pfa)',
    pfb: 'PFB (.pfb)'
  }[fmt] || (fmt || 'Unknown');
}

function getAvailableOutputFormats() {
  switch (state.fontType) {
    case 'ttf':
      // TrueType fonts can be exported to WOFF2 in addition to other formats
      return ['ttf', 'otf', 'woff', 'woff2', 'cff', 'pfa', 'pfb'];
    case 'otf-cff':
      // OpenType CFF fonts support WOFF2 as well
      return ['ttf', 'otf', 'woff', 'woff2', 'cff', 'pfa', 'pfb'];
    case 'cff':
      // Raw CFF fonts can be wrapped in an OTF container and then compressed to WOFF2
      return ['ttf', 'cff', 'otf', 'woff', 'woff2', 'pfa', 'pfb'];
    case 'type1':
      // Type1 fonts can be converted to OTF and then to WOFF2
      return ['ttf', 'pfa', 'pfb', 'cff', 'otf', 'woff', 'woff2'];
    default:
      return [];
  }
}

function getDefaultOutputFormatForState() {
  if (state.fontType === 'ttf') {
    // Prefer the same container as the input when possible
    if (state.inputContainer === 'woff2') return 'woff2';
    if (state.inputContainer === 'woff') return 'woff';
    return 'ttf';
  }
  if (state.fontType === 'otf-cff') {
    if (state.inputContainer === 'woff2') return 'woff2';
    if (state.inputContainer === 'woff') return 'woff';
    return 'otf';
  }
  if (state.fontType === 'cff') return 'cff';
  if (state.fontType === 'type1') return state.outputFormat === 'pfb' ? 'pfb' : 'pfa';
  return null;
}

function refreshSaveAsUI() {
  const wrap = document.getElementById('saveas-wrap');
  const select = document.getElementById('save-as');
  const formats = getAvailableOutputFormats();

  if (!formats.length) {
    wrap.setAttribute('hidden', '');
    return;
  }

  const allowed = new Set(formats);
  const fallback = getDefaultOutputFormatForState();
  const selected = allowed.has(state.outputFormat)
    ? state.outputFormat
    : (allowed.has(fallback) ? fallback : formats[0]);
  state.outputFormat = selected;

  select.innerHTML = '';
  for (const fmt of formats) {
    const option = document.createElement('option');
    option.value = fmt;
    option.textContent = getOutputFormatLabel(fmt);
    select.appendChild(option);
  }
  select.value = selected;
  wrap.removeAttribute('hidden');
}

// ═══════════════════════════════════════════════════════════════════
// UI RENDERING
// ═══════════════════════════════════════════════════════════════════

function renderUI() {
  const m = state.metadata;
  const glyphs = state.glyphs;

  // Update font info
  document.getElementById('fi-family').textContent = m.family || 'Unknown Font';

  // Build font type badge that includes container format
  let typeBadge = '';
  if (state.inputContainer === 'woff') {
    typeBadge = state.fontType === 'otf-cff'
      ? 'OpenType CFF in WOFF (.woff)'
      : 'TrueType in WOFF (.woff)';
  } else if (state.inputContainer === 'woff2') {
    typeBadge = state.fontType === 'otf-cff'
      ? 'OpenType CFF in WOFF2 (.woff2)'
      : 'TrueType in WOFF2 (.woff2)';
  } else {
    typeBadge = {
      ttf: 'TrueType (.ttf)',
      'otf-cff': 'OpenType CFF (.otf)',
      cff: 'CFF (.cff)',
      type1: 'Type 1 (.pfa/.pfb)'
    }[state.fontType] || state.fontType;
  }
  document.getElementById('fi-type-badge').textContent = typeBadge;
  document.getElementById('fi-count').textContent = glyphs.length;
  document.getElementById('fi-version').textContent = m.version || '—';
  document.getElementById('fi-ps-name').textContent = m.postScript || '—';
  document.getElementById('fi-copyright').textContent = (m.copyright || '').substring(0, 80) + (m.copyright && m.copyright.length > 80 ? '…' : '') || '—';

  const licenseBox = document.getElementById('license-box');
  if (m.license) {
    document.getElementById('fi-license').textContent = m.license;
    licenseBox.removeAttribute('hidden');
  } else {
    licenseBox.setAttribute('hidden', '');
  }

  document.getElementById('font-name-badge').textContent = m.family || state.file.name;

  // Show/hide sections
  document.getElementById('drop-zone').setAttribute('hidden', '');
  document.getElementById('font-info').removeAttribute('hidden');
  document.getElementById('controls').removeAttribute('hidden');
  document.getElementById('stats-bar').removeAttribute('hidden');
  document.getElementById('glyph-grid').removeAttribute('hidden');
  document.getElementById('font-preview-panel').removeAttribute('hidden');
  document.getElementById('export-panel').removeAttribute('hidden');
  document.getElementById('header-controls').removeAttribute('hidden');
  document.getElementById('header-controls').style.display = 'flex';

  document.getElementById('rebuild-note').textContent = '';
  const stripInput = document.getElementById('strip-text-input');
  if (stripInput) stripInput.value = '';
  refreshSaveAsUI();

  // Apply font to preview
  applyFontToPreview();

  // Default selection: all glyphs
  state.selected = new Set(glyphs.map(g => g.id));

  // Reset display limit for new font
  state.glyphsDisplayLimit = 500;

  setupIntersectionObserver();
  renderGrid();
  updateStats();
}

function resetFont() {
  state.file = null;
  state.originalBuffer = null;
  state.buffer = null;
  state.inputContainer = 'sfnt';
  state.ttf = null;
  state.cffFont = null;
  state.type1Font = null;
  state.glyphs = [];
  state.selected = new Set();
  state.lastClickedIdx = null;

  document.getElementById('drop-zone').removeAttribute('hidden');
  document.getElementById('font-info').setAttribute('hidden', '');
  document.getElementById('controls').setAttribute('hidden', '');
  document.getElementById('stats-bar').setAttribute('hidden', '');
  document.getElementById('glyph-grid').setAttribute('hidden', '');
  document.getElementById('font-preview-panel').setAttribute('hidden', '');
  document.getElementById('export-panel').setAttribute('hidden', '');
  document.getElementById('header-controls').setAttribute('hidden', '');
  document.getElementById('load-more-container').setAttribute('hidden', '');
  document.getElementById('glyph-grid').innerHTML = '';
  const stripInput = document.getElementById('strip-text-input');
  if (stripInput) stripInput.value = '';
  document.getElementById('saveas-wrap').setAttribute('hidden', '');
  const saveAs = document.getElementById('save-as');
  if (saveAs) saveAs.innerHTML = '<option value="">Select format</option>';
}

function applyFontToPreview() {
  if (!state.originalBuffer) return;

  let fontBuffer;
  let mimeType = 'font/ttf';

  // Type1 fonts (PFA/PFB) need to be converted to TTF/OTF for browser preview
  if (state.fontType === 'type1') {
    try {
      // Build OTF from Type1 glyphs for preview
      const base = state.file?.name?.replace(/\.[^.]+$/, '') || 'Preview';
      const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(
        new Set(state.glyphs.map(g => g.id))
      );
      fontBuffer = buildOTFCFFFromGlyphRecords(
        records,
        cmapPairs,
        state.metadata.family || base,
        state.metadata.postScript || base
      );
      mimeType = 'font/otf';
    } catch (e) {
      console.error('Failed to convert Type1 to OTF for preview:', e);
      return;
    }
  } else if (state.fontType === 'cff') {
    // Standalone CFF also needs conversion
    try {
      const base = state.file?.name?.replace(/\.[^.]+$/, '') || 'Preview';
      const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(
        new Set(state.glyphs.map(g => g.id))
      );
      fontBuffer = buildOTFCFFFromGlyphRecords(
        records,
        cmapPairs,
        state.metadata.family || base,
        state.metadata.postScript || base
      );
      mimeType = 'font/otf';
    } catch (e) {
      console.error('Failed to convert CFF to OTF for preview:', e);
      return;
    }
  } else {
    // For WOFF/WOFF2, use the decoded SFNT data from state.buffer
    // (state.originalBuffer still contains the compressed data which browsers can't load via blob)
    if (state.inputContainer === 'woff' || state.inputContainer === 'woff2') {
      fontBuffer = state.buffer;
      // Set mime type based on font type, not container
      mimeType = state.fontType === 'otf-cff' ? 'font/otf' : 'font/ttf';
    } else {
      // TTF/OTF can be used directly
      fontBuffer = state.originalBuffer;
      mimeType = state.fontType === 'otf-cff' ? 'font/otf' : 'font/ttf';
    }
  }

  // Create a data URL from the font buffer
  const bytes = new Uint8Array(fontBuffer);
  const blob = new Blob([bytes], { type: mimeType });
  const fontUrl = URL.createObjectURL(blob);

  // Create a unique font-family name
  const fontFamily = 'PreviewFont_' + Date.now();

  // Create and inject a @font-face rule
  const styleId = 'font-preview-style';
  let styleEl = document.getElementById(styleId);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = styleId;
    document.head.appendChild(styleEl);
  }

  styleEl.textContent = `
    @font-face {
      font-family: '${fontFamily}';
      src: url('${fontUrl}');
    }
  `;

  // Apply the font to the preview textarea
  const previewEl = document.getElementById('font-preview-text');
  if (previewEl) {
    previewEl.style.fontFamily = `'${fontFamily}', monospace`;
  }
}

// ─── GRID ───

let _observer = null;
function setupIntersectionObserver() {
  if (_observer) _observer.disconnect();
  _observer = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (e.isIntersecting) {
        const card = e.target;
        if (card.dataset.rendered) continue;
        card.dataset.rendered = '1';
        renderCardGlyph(card);
        _observer.unobserve(card);
      }
    }
  }, { rootMargin: '300px' });

  for (const card of document.querySelectorAll('.glyph-card:not([data-rendered])')) {
    _observer.observe(card);
  }
}

function getFilteredGlyphs() {
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return state.glyphs;
  return state.glyphs.filter(g => {
    if (g.name && g.name.toLowerCase().includes(q)) return true;
    if (g.chars && g.chars.toLowerCase().includes(q)) return true;
    if (g.unicode != null) {
      const hex = 'u+' + g.unicode.toString(16).padStart(4, '0');
      if (hex.includes(q)) return true;
      if (('u+' + g.unicode.toString(16)).includes(q)) return true;
    }
    if (String(g.id).includes(q)) return true;
    return false;
  });
}

function renderGrid() {
  const grid = document.getElementById('glyph-grid');
  grid.innerHTML = '';
  const filtered = getFilteredGlyphs();

  if (filtered.length === 0) {
    grid.innerHTML = '<div class="loading-msg">No glyphs match your search.</div>';
    updateLoadMoreButton(0, 0);
    return;
  }

  const displayCount = Math.min(filtered.length, state.glyphsDisplayLimit);
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < displayCount; i++) {
    const g = filtered[i];
    const card = document.createElement('div');
    card.className = 'glyph-card' + (state.selected.has(g.id) ? ' selected' : '');
    card.dataset.gid = g.id;
    card.dataset.idx = i;
    card.dataset.glyphType = g.glyphType;

    card.innerHTML = `
      <div class="glyph-canvas-wrap pending">
        <canvas width="128" height="128"></canvas>
      </div>
      <div class="glyph-info">
        <div class="glyph-char">${escapeHtml(g.chars || ' ')}</div>
        <div class="glyph-name">${escapeHtml(g.name)}</div>
        <div class="glyph-id">${g.unicode != null ? 'U+' + g.unicode.toString(16).toUpperCase().padStart(4,'0') : '#' + g.id}</div>
      </div>
      <div class="glyph-check">✓</div>
    `;

    card.addEventListener('click', e => onCardClick(e, card, i));
    fragment.appendChild(card);

    if (_observer) _observer.observe(card);
  }

  grid.appendChild(fragment);
  updateLoadMoreButton(displayCount, filtered.length);
}

function updateLoadMoreButton(displayed, total) {
  const container = document.getElementById('load-more-container');
  const btn = document.getElementById('load-more-btn');

  if (displayed < total) {
    container.removeAttribute('hidden');
    btn.textContent = 'Load More Glyphs';
  } else {
    container.setAttribute('hidden', '');
  }
}

function loadMoreGlyphs() {
  state.glyphsDisplayLimit += 500;
  renderGrid();
  updateStats();
  // Re-trigger intersection observer for new cards
  for (const card of document.querySelectorAll('.glyph-card:not([data-rendered])')) {
    if (_observer) _observer.observe(card);
  }
}

function showAllGlyphs() {
  state.glyphsDisplayLimit = Infinity;
  renderGrid();
  updateStats();
  // Re-trigger intersection observer for new cards
  for (const card of document.querySelectorAll('.glyph-card:not([data-rendered])')) {
    if (_observer) _observer.observe(card);
  }
}

function renderCardGlyph(card) {
  const gid = parseInt(card.dataset.gid);
  const glyphType = card.dataset.glyphType;
  const wrap = card.querySelector('.glyph-canvas-wrap');
  const canvas = card.querySelector('canvas');
  const glyphObj = state.glyphs.find(x => x.id === gid) || null;

  wrap.classList.remove('pending');

  let rendered = false;
  try {
    if (glyphType === 'ttf') {
      const g = state.ttf.loadGlyph(gid);
      if (g && g.contours && g.contours.length > 0) {
        renderTTFContours(canvas, g.contours);
        rendered = true;
      }
    } else if (glyphType === 'cff') {
      const g = state.cffFont.loadGlyphByIndex(gid);
      if (g && g.path && g.path.length > 0) {
        renderPathGlyph(canvas, g.path);
        rendered = true;
      }
    } else if (glyphType === 'type1') {
      if (glyphObj) {
        const g = state.type1Font.loadGlyphByName(glyphObj.name);
        if (g && g.path && g.path.length > 0) {
          renderPathGlyph(canvas, g.path);
          rendered = true;
        }
      }
    }
  } catch(e) {
    // silently ignore render errors
  }

  if (!rendered) {
    renderMissingGlyphPlaceholder(canvas);
    wrap.classList.add('empty-glyph');
    wrap.style.background = '';
  } else {
    wrap.classList.remove('empty-glyph');
  }
}

// ─── GLYPH RENDERERS ───

function renderTTFContours(canvas, contours) {
  const ctx = canvas.getContext('2d', { alpha: true });
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Enable high-quality anti-aliasing
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
  for (const pts of contours) {
    for (const p of pts) {
      if (p.x < xmin) xmin = p.x;
      if (p.x > xmax) xmax = p.x;
      if (p.y < ymin) ymin = p.y;
      if (p.y > ymax) ymax = p.y;
    }
  }
  if (!isFinite(xmin)) return;

  const pad = w * 0.08;
  const gw = (xmax - xmin) || 1;
  const gh = (ymax - ymin) || 1;
  const scale = Math.min((w - pad * 2) / gw, (h - pad * 2) / gh);
  const ox = pad + (w - pad * 2 - gw * scale) / 2 - xmin * scale;
  const oy = pad + (h - pad * 2 - gh * scale) / 2 + ymax * scale;

  const tx = x => ox + x * scale;
  const ty = y => oy - y * scale;

  ctx.fillStyle = '#000';
  ctx.beginPath();

  for (const pts of contours) {
    if (!pts.length) continue;
    const n = pts.length;

    // Find first on-curve point
    let si = 0;
    for (let i = 0; i < n; i++) { if (pts[i].on) { si = i; break; } }

    const p0 = pts[si];
    if (p0.on) {
      ctx.moveTo(tx(p0.x), ty(p0.y));
    } else {
      const prev = pts[(si - 1 + n) % n];
      ctx.moveTo(tx((p0.x + prev.x) / 2), ty((p0.y + prev.y) / 2));
    }

    for (let i = 1; i <= n; i++) {
      const cur = pts[(si + i) % n];
      const prv = pts[(si + i - 1) % n];
      if (cur.on) {
        if (prv.on) {
          ctx.lineTo(tx(cur.x), ty(cur.y));
        } else {
          ctx.quadraticCurveTo(tx(prv.x), ty(prv.y), tx(cur.x), ty(cur.y));
        }
      } else {
        const nxt = pts[(si + i + 1) % n];
        if (!nxt.on) {
          const mx = (cur.x + nxt.x) / 2;
          const my = (cur.y + nxt.y) / 2;
          ctx.quadraticCurveTo(tx(cur.x), ty(cur.y), tx(mx), ty(my));
        }
        // else: handled next iteration
      }
    }
    ctx.closePath();
  }

  // TrueType uses nonzero winding rule
  ctx.fill('nonzero');
}

function renderPathGlyph(canvas, path) {
  const ctx = canvas.getContext('2d', { alpha: true });
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (!path || !path.length) return;

  // Enable high-quality anti-aliasing
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
  function upd(x, y) {
    if (x < xmin) xmin = x; if (x > xmax) xmax = x;
    if (y < ymin) ymin = y; if (y > ymax) ymax = y;
  }
  for (const s of path) {
    if (s.cmd === 'M' || s.cmd === 'L') upd(s.x, s.y);
    else if (s.cmd === 'C') { upd(s.x1,s.y1); upd(s.x2,s.y2); upd(s.x3,s.y3); }
  }
  if (!isFinite(xmin)) return;

  const pad = w * 0.08;
  const gw = (xmax - xmin) || 1;
  const gh = (ymax - ymin) || 1;
  const scale = Math.min((w - pad * 2) / gw, (h - pad * 2) / gh);
  const ox = pad + (w - pad * 2 - gw * scale) / 2 - xmin * scale;
  const oy = pad + (h - pad * 2 - gh * scale) / 2 + ymax * scale;

  const tx = x => ox + x * scale;
  const ty = y => oy - y * scale;

  ctx.fillStyle = '#000';
  ctx.beginPath();
  for (const s of path) {
    if (s.cmd === 'M') ctx.moveTo(tx(s.x), ty(s.y));
    else if (s.cmd === 'L') ctx.lineTo(tx(s.x), ty(s.y));
    else if (s.cmd === 'C') ctx.bezierCurveTo(tx(s.x1), ty(s.y1), tx(s.x2), ty(s.y2), tx(s.x3), ty(s.y3));
    else if (s.cmd === 'Z') ctx.closePath();
  }
  // Use nonzero winding rule for consistency
  ctx.fill('nonzero');
}

function renderFallbackTextGlyph(canvas, ch) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (!ch) return;
  ctx.fillStyle = '#000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `56px serif`;
  ctx.fillText(ch, w / 2, h / 2 + 2);
}

function renderMissingGlyphPlaceholder(canvas) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = '#8b8fa3';
  ctx.lineWidth = 2;
  const pad = 14;
  ctx.strokeRect(pad, pad, w - pad * 2, h - pad * 2);
}

// ─── SELECTION ───

function onCardClick(e, card, visibleIdx) {
  const gid = parseInt(card.dataset.gid);

  if (e.shiftKey && state.lastClickedIdx != null) {
    // Range select
    const filtered = getFilteredGlyphs();
    const lo = Math.min(state.lastClickedIdx, visibleIdx);
    const hi = Math.max(state.lastClickedIdx, visibleIdx);
    const isSelecting = state.selected.has(gid) ? false : true;
    for (let i = lo; i <= hi; i++) {
      const id = filtered[i]?.id;
      if (id == null) continue;
      if (isSelecting) state.selected.add(id);
      else state.selected.delete(id);
    }
  } else {
    if (state.selected.has(gid)) state.selected.delete(gid);
    else state.selected.add(gid);
    state.lastClickedIdx = visibleIdx;
  }

  refreshCardStates();
  updateStats();
}

function refreshCardStates() {
  for (const card of document.querySelectorAll('.glyph-card')) {
    const gid = parseInt(card.dataset.gid);
    card.classList.toggle('selected', state.selected.has(gid));
  }
}

function selectAll() {
  const filtered = getFilteredGlyphs();
  for (const g of filtered) state.selected.add(g.id);
  refreshCardStates();
  updateStats();
}

function selectNone() {
  const filtered = getFilteredGlyphs();
  for (const g of filtered) state.selected.delete(g.id);
  refreshCardStates();
  updateStats();
}

function toggleGlyphPreviews(show) {
  if (show) {
    document.body.classList.remove('hide-previews');
  } else {
    document.body.classList.add('hide-previews');
  }
}
window.toggleGlyphPreviews = toggleGlyphPreviews;

function quickSelect(preset) {
  const ranges = {
    ascii: [[0x0020, 0x007E]],
    latin: [[0x0080, 0x024F]],
    upper: [[0x0041, 0x005A]],
    lower: [[0x0061, 0x007A]],
    digits: [[0x0030, 0x0039]]
  };
  const r = ranges[preset];
  if (!r) return;
  for (const g of state.glyphs) {
    if (g.unicode == null) continue;
    for (const [lo, hi] of r) {
      if (g.unicode >= lo && g.unicode <= hi) {
        state.selected.add(g.id);
        break;
      }
    }
  }
  refreshCardStates();
  updateStats();
}

function iterateCodePoints(text, cb) {
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i);
    cb(cp);
    if (cp > 0xFFFF) i++; // skip low surrogate
  }
}

function resolveGlyphIdsFromText(text) {
  const ids = new Set([0]); // always keep .notdef
  if (!text) return ids;

  if (state.ttf) {
    iterateCodePoints(text, (cp) => {
      const gid = state.ttf.cmap(cp);
      if (gid > 0) ids.add(gid);
    });
    return ids;
  }

  const uniToIds = new Map();
  for (const g of state.glyphs) {
    if (g.unicode == null) continue;
    if (!uniToIds.has(g.unicode)) uniToIds.set(g.unicode, []);
    uniToIds.get(g.unicode).push(g.id);
  }

  iterateCodePoints(text, (cp) => {
    const list = uniToIds.get(cp);
    if (!list) return;
    for (const id of list) ids.add(id);
  });
  return ids;
}

function stripFromText() {
  const input = document.getElementById('strip-text-input');
  if (!input) return;

  const keepIds = resolveGlyphIdsFromText(input.value || '');
  state.mode = 'keep';
  document.getElementById('mode-keep').classList.toggle('active', true);
  document.getElementById('mode-remove').classList.toggle('active', false);

  state.selected = keepIds;
  state.lastClickedIdx = null;
  refreshCardStates();
  updateStats();
}

function setMode(m) {
  state.mode = m;
  document.getElementById('mode-keep').classList.toggle('active', m === 'keep');
  document.getElementById('mode-remove').classList.toggle('active', m === 'remove');
  updateStats();
}

function onOutputFormatChange(value) {
  const allowed = new Set(getAvailableOutputFormats());
  if (!allowed.has(value)) return;
  state.outputFormat = value;
  updateStats();
}
window.onOutputFormatChange = onOutputFormatChange;

function onSearch(q) {
  state.searchQuery = q;
  state.lastClickedIdx = null;
  state.glyphsDisplayLimit = 500; // Reset limit on new search
  renderGrid();
  updateStats();
  // Re-trigger intersection observer for new cards
  for (const card of document.querySelectorAll('.glyph-card:not([data-rendered])')) {
    if (_observer) _observer.observe(card);
  }
}

function updateStats() {
  const statsText = document.getElementById('stats-text');
  const progressFill = document.getElementById('progress-fill');
  const statsSize = document.getElementById('stats-size');
  const exportSummary = document.getElementById('export-summary');
  const exportBtn = document.getElementById('export-btn');
  if (!statsText || !progressFill || !statsSize || !exportSummary || !exportBtn) return;

  const total = state.glyphs.length;
  const selectedCount = state.selected.size;
  let keptCount, removedCount;
  if (state.mode === 'keep') {
    keptCount = selectedCount;
    removedCount = total - selectedCount;
  } else {
    keptCount = total - selectedCount;
    removedCount = selectedCount;
  }

  statsText.innerHTML =
    `<strong>${selectedCount}</strong> selected &nbsp;·&nbsp; ` +
    `keeping <strong>${keptCount}</strong> of ${total} glyphs &nbsp;·&nbsp; ` +
    `removing <strong>${removedCount}</strong>`;

  const pct = total > 0 ? (keptCount / total * 100) : 0;
  progressFill.style.width = pct.toFixed(1) + '%';

  // Estimate output size (rough: ~50 bytes per glyph for TTF, plus overhead ~15 KB)
  if (state.canRebuild) {
    const est = Math.round(15000 + keptCount * 80);
    statsSize.textContent = '~' + formatBytes(est);
  } else {
    const origSize = state.buffer ? state.buffer.byteLength : 0;
    statsSize.textContent = formatBytes(origSize) + ' (original)';
  }

  const targetLabel = getOutputFormatLabel(state.outputFormat || getDefaultOutputFormatForState());
  if (state.canRebuild) {
    exportSummary.innerHTML =
      `Exporting <strong>${keptCount}</strong> glyphs as <strong>${targetLabel}</strong> (${state.mode === 'keep' ? 'checked kept' : 'checked removed'})`;
  } else {
    exportSummary.innerHTML =
      `<strong>${keptCount}</strong> glyphs selected for export`;
  }

  exportBtn.disabled = keptCount === 0;
}

function formatBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(2) + ' MB';
}

function escapeHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ─── KEYBOARD SHORTCUTS ───

document.addEventListener('keydown', e => {
  if (!document.getElementById('glyph-grid')) return;
  if (!state.glyphs.length) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
    e.preventDefault();
    selectAll();
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'd') {
    e.preventDefault();
    selectNone();
  }
});

function sanitizePostScriptName(name, fallback) {
  const src = String(name || '').trim();
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (/[A-Za-z0-9_.-]/.test(ch)) out += ch;
  }
  if (!out) out = fallback || 'Glyph';
  if (!/[A-Za-z_.]/.test(out[0])) out = 'g' + out;
  return out;
}

function ttfContoursToQuadraticPath(contours) {
  const path = [];
  if (!Array.isArray(contours)) return path;

  for (const pts of contours) {
    if (!pts || !pts.length) continue;
    const n = pts.length;

    let si = 0;
    for (let i = 0; i < n; i++) {
      if (pts[i].on) { si = i; break; }
    }

    const p0 = pts[si];
    const start = p0.on
      ? { x: p0.x, y: p0.y }
      : {
          x: (p0.x + pts[(si - 1 + n) % n].x) / 2,
          y: (p0.y + pts[(si - 1 + n) % n].y) / 2
        };
    path.push({ cmd: 'M', x: start.x, y: start.y });

    for (let i = 1; i <= n; i++) {
      const cur = pts[(si + i) % n];
      const prv = pts[(si + i - 1) % n];

      if (cur.on) {
        if (prv.on) {
          path.push({ cmd: 'L', x: cur.x, y: cur.y });
        } else {
          path.push({ cmd: 'Q', x1: prv.x, y1: prv.y, x: cur.x, y: cur.y });
        }
      } else {
        const nxt = pts[(si + i + 1) % n];
        if (!nxt.on) {
          path.push({
            cmd: 'Q',
            x1: cur.x, y1: cur.y,
            x: (cur.x + nxt.x) / 2,
            y: (cur.y + nxt.y) / 2
          });
        }
      }
    }

    path.push({ cmd: 'Z' });
  }

  return path;
}

function pathToCubic(path) {
  const out = [];
  let cx = 0, cy = 0;
  for (const s of (path || [])) {
    if (s.cmd === 'M') {
      cx = s.x; cy = s.y;
      out.push({ cmd: 'M', x: cx, y: cy });
    } else if (s.cmd === 'L') {
      cx = s.x; cy = s.y;
      out.push({ cmd: 'L', x: cx, y: cy });
    } else if (s.cmd === 'Q') {
      const x0 = cx, y0 = cy;
      const x1 = s.x1, y1 = s.y1;
      const x2 = s.x, y2 = s.y;
      const c1x = x0 + (2 / 3) * (x1 - x0);
      const c1y = y0 + (2 / 3) * (y1 - y0);
      const c2x = x2 + (2 / 3) * (x1 - x2);
      const c2y = y2 + (2 / 3) * (y1 - y2);
      out.push({ cmd: 'C', x1: c1x, y1: c1y, x2: c2x, y2: c2y, x3: x2, y3: y2 });
      cx = x2; cy = y2;
    } else if (s.cmd === 'C') {
      out.push({ cmd: 'C', x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, x3: s.x3, y3: s.y3 });
      cx = s.x3; cy = s.y3;
    } else if (s.cmd === 'Z') {
      out.push({ cmd: 'Z' });
    }
  }
  return out;
}

function scaleCubicPath(path, scale) {
  if (!Number.isFinite(scale) || Math.abs(scale - 1) < 1e-9) return path.map(s => ({ ...s }));
  const out = [];
  for (const s of (path || [])) {
    if (s.cmd === 'M' || s.cmd === 'L') out.push({ cmd: s.cmd, x: s.x * scale, y: s.y * scale });
    else if (s.cmd === 'C') out.push({
      cmd: 'C',
      x1: s.x1 * scale, y1: s.y1 * scale,
      x2: s.x2 * scale, y2: s.y2 * scale,
      x3: s.x3 * scale, y3: s.y3 * scale
    });
    else if (s.cmd === 'Z') out.push({ cmd: 'Z' });
  }
  return out;
}

function computePathBounds(path) {
  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  const update = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
  };
  for (const s of (path || [])) {
    if (s.cmd === 'M' || s.cmd === 'L') update(s.x, s.y);
    else if (s.cmd === 'C') {
      update(s.x1, s.y1); update(s.x2, s.y2); update(s.x3, s.y3);
    }
  }
  if (!isFinite(xMin)) return { xMin: 0, yMin: 0, xMax: 0, yMax: 0 };
  return { xMin, yMin, xMax, yMax };
}

function encodeType1CsNumber(n) {
  // Prefer Type1 short/int16 encodings for widest compatibility.
  n = clampInt16(n);
  if (n >= -107 && n <= 107) return [n + 139];
  if (n >= 108 && n <= 1131) { const b = n - 108; return [Math.floor(b / 256) + 247, b % 256]; }
  if (n >= -1131 && n <= -108) { const m = -n - 108; return [Math.floor(m / 256) + 251, m % 256]; }
  if (n >= -32768 && n <= 32767) return [28, (n >> 8) & 0xFF, n & 0xFF];
  return [28, 0, 0];
}

function encodeType2CsNumber(n) {
  n = Math.round(n);
  if (n >= -107 && n <= 107) return [n + 139];
  if (n >= 108 && n <= 1131) { const b = n - 108; return [Math.floor(b / 256) + 247, b % 256]; }
  if (n >= -1131 && n <= -108) { const m = -n - 108; return [Math.floor(m / 256) + 251, m % 256]; }
  if (n >= -32768 && n <= 32767) return [28, (n >> 8) & 0xFF, n & 0xFF];
  const fixed = n * 65536;
  return [255, (fixed >> 24) & 0xFF, (fixed >> 16) & 0xFF, (fixed >> 8) & 0xFF, fixed & 0xFF];
}

function buildType1CharStringFromCubicPath(path, advanceWidth) {
  const bytes = [];
  const pushNum = (n) => { bytes.push(...encodeType1CsNumber(n)); };
  const pushOp = (op) => { bytes.push(op & 0xFF); };

  pushNum(0); // sidebearing x
  pushNum(Math.round(advanceWidth || 0));
  pushOp(13); // hsbw

  let cx = 0, cy = 0;
  let started = false;
  const segments = path || [];
  const firstMove = segments.find(s => s.cmd === 'M');
  if (firstMove) {
    pushNum(Math.round(firstMove.x - cx));
    pushNum(Math.round(firstMove.y - cy));
    pushOp(21); // rmoveto
    cx = firstMove.x; cy = firstMove.y;
    started = true;
  }

  for (const s of segments) {
    if (s.cmd === 'M') {
      if (!started) continue;
      const dx = Math.round(s.x - cx), dy = Math.round(s.y - cy);
      if (dx !== 0 || dy !== 0) {
        pushNum(dx); pushNum(dy); pushOp(21); // rmoveto
      }
      cx = s.x; cy = s.y;
    } else if (s.cmd === 'L') {
      const dx = Math.round(s.x - cx), dy = Math.round(s.y - cy);
      if (dx !== 0 || dy !== 0) {
        pushNum(dx); pushNum(dy); pushOp(5); // rlineto
      }
      cx = s.x; cy = s.y;
    } else if (s.cmd === 'C') {
      const dx1 = Math.round(s.x1 - cx), dy1 = Math.round(s.y1 - cy);
      const dx2 = Math.round(s.x2 - s.x1), dy2 = Math.round(s.y2 - s.y1);
      const dx3 = Math.round(s.x3 - s.x2), dy3 = Math.round(s.y3 - s.y2);
      pushNum(dx1); pushNum(dy1);
      pushNum(dx2); pushNum(dy2);
      pushNum(dx3); pushNum(dy3);
      pushOp(8); // rrcurveto
      cx = s.x3; cy = s.y3;
    } else if (s.cmd === 'Z') {
      pushOp(9); // closepath
    }
  }

  pushOp(14); // endchar
  return new Uint8Array(bytes);
}

function buildType2CharStringFromCubicPath(path, advanceWidth) {
  const bytes = [];
  const pushNum = (n) => { bytes.push(...encodeType2CsNumber(n)); };
  const pushOp = (op) => { bytes.push(op & 0xFF); };
  const segments = path || [];
  let cx = 0, cy = 0;

  const firstMove = segments.find(s => s.cmd === 'M');
  if (firstMove) {
    pushNum(Math.round(advanceWidth || 0)); // width
    pushNum(Math.round(firstMove.x - cx));
    pushNum(Math.round(firstMove.y - cy));
    pushOp(21); // rmoveto
    cx = firstMove.x; cy = firstMove.y;
  } else {
    pushNum(Math.round(advanceWidth || 0)); // width
    pushNum(0);
    pushOp(22); // hmoveto
  }

  let skippedFirstMove = false;
  for (const s of segments) {
    if (s.cmd === 'M') {
      if (!skippedFirstMove) { skippedFirstMove = true; continue; }
      const dx = Math.round(s.x - cx), dy = Math.round(s.y - cy);
      if (dx !== 0 || dy !== 0) {
        pushNum(dx); pushNum(dy); pushOp(21); // rmoveto
      }
      cx = s.x; cy = s.y;
    } else if (s.cmd === 'L') {
      const dx = Math.round(s.x - cx), dy = Math.round(s.y - cy);
      if (dx !== 0 || dy !== 0) {
        pushNum(dx); pushNum(dy); pushOp(5); // rlineto
      }
      cx = s.x; cy = s.y;
    } else if (s.cmd === 'C') {
      const dx1 = Math.round(s.x1 - cx), dy1 = Math.round(s.y1 - cy);
      const dx2 = Math.round(s.x2 - s.x1), dy2 = Math.round(s.y2 - s.y1);
      const dx3 = Math.round(s.x3 - s.x2), dy3 = Math.round(s.y3 - s.y2);
      pushNum(dx1); pushNum(dy1);
      pushNum(dx2); pushNum(dy2);
      pushNum(dx3); pushNum(dy3);
      pushOp(8); // rrcurveto
      cx = s.x3; cy = s.y3;
    }
  }

  pushOp(14); // endchar
  return new Uint8Array(bytes);
}

function buildGlyphRecordsFromKeepIds(keepIds, gidToUnicode) {
  const sourceUnits = (state.ttf && state.ttf.unitsPerEm) ||
    (state.type1Font && state.type1Font.unitsPerEm) ||
    (state.cffFont && state.cffFont.unitsPerEm) || 1000;
  const scale = 1000 / (sourceUnits || 1000);

  const selected = state.glyphs
    .filter(g => keepIds.has(g.id))
    .sort((a, b) => a.id - b.id);

  const usedNames = new Set();
  const ensureUnique = (name) => {
    let n = sanitizePostScriptName(name, 'glyph');
    if (n === '.notdef') n = 'notdef';
    if (!usedNames.has(n)) { usedNames.add(n); return n; }
    let i = 1;
    while (usedNames.has(`${n}_${i}`)) i++;
    const out = `${n}_${i}`;
    usedNames.add(out);
    return out;
  };

  const records = [];
  const cmapPairs = [];
  let hasNotdef = false;

  for (const g of selected) {
    let path = [];
    let adv = 0;
    if (state.fontType === 'ttf') {
      const t = state.ttf.loadGlyph(g.id);
      adv = t && Number.isFinite(t.advanceWidth) ? t.advanceWidth : 0;
      path = pathToCubic(ttfContoursToQuadraticPath((t && t.contours) || []));
    } else if (state.fontType === 'otf-cff' || state.fontType === 'cff') {
      const c = state.cffFont.loadGlyphByIndex(g.id);
      adv = c && c.metrics && Number.isFinite(c.metrics.advanceWidth) ? c.metrics.advanceWidth : 0;
      path = pathToCubic((c && c.path) || []);
    } else if (state.fontType === 'type1') {
      const t1 = state.type1Font.loadGlyphByName(g.name);
      adv = t1 && t1.metrics && Number.isFinite(t1.metrics.advanceWidth) ? t1.metrics.advanceWidth : 0;
      path = pathToCubic((t1 && t1.path) || []);
    }

    const scaledPath = scaleCubicPath(path, scale);
    const scaledAdv = Math.round((adv || 0) * scale);

    const isNotdef = g.id === 0 || g.name === '.notdef' || records.length === 0;
    const glyphName = isNotdef ? '.notdef' : ensureUnique(g.name || `g${g.id}`);
    if (glyphName === '.notdef') hasNotdef = true;
    // CID-keyed fonts (Type0C CFF etc.) enumerate with unicode == null (their
    // own cmap is CID-keyed, not Unicode). The PDF import recovers exact
    // unicode->gid pairs from ToUnicode/CIDToGIDMap; without them the rebuilt
    // face had NO Unicode cmap, the browser could not find any glyph, and every
    // run silently rendered in a system fallback font while claiming the right
    // family — the "library PDFs show fallback fonts in edit mode" bug.
    let uni = g.unicode;
    let uniFromPairs = false;
    let pdfCode = null;
    if (uni == null && gidToUnicode && gidToUnicode.has(g.id)) {
      const v = gidToUnicode.get(g.id);
      if (v && typeof v === 'object') {
        uni = v.cp;
        if (Number.isInteger(v.code)) pdfCode = v.code;
      } else {
        uni = v;
      }
      // ToUnicode-derived pairs already hold the final codepoint — it must NOT
      // be re-mapped through codeToUnicode (CID->unicode) later, or CID fonts
      // where CID != unicode double-map ('h' 104 -> CID 104's char -> 't').
      uniFromPairs = true;
    }
    records.push({ name: glyphName, unicode: uni != null ? uni : null, unicodeFromPairs: uniFromPairs, pdfCode: pdfCode, path: scaledPath, advanceWidth: scaledAdv });
  }

  if (!hasNotdef) {
    records.unshift({ name: '.notdef', unicode: null, path: [], advanceWidth: 500 });
  } else {
    const idx = records.findIndex(r => r.name === '.notdef');
    if (idx > 0) {
      const nd = records.splice(idx, 1)[0];
      records.unshift(nd);
    }
  }

  for (let gid = 1; gid < records.length; gid++) {
    const cp = records[gid].unicode;
    if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF)) {
      cmapPairs.push({ cp, gid });
    }
  }

  return { records, cmapPairs };
}

function applyCodeToUnicodeToGlyphRecords(records, codeToUnicode) {
  if (!Array.isArray(records) || !codeToUnicode || typeof codeToUnicode !== 'object') return null;
  const cmapPairs = [];
  for (let gid = 1; gid < records.length; gid++) {
    const record = records[gid];
    if (!record) continue;
    if (record.unicodeFromPairs) {
      const cp = Number(record.unicode);
      if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF)) {
        cmapPairs.push({ cp, gid });
      }
      continue;
    }
    const code = Number(record.unicode);
    const mapped = Number.isInteger(code) ? Number(codeToUnicode[code]) : NaN;
    if (Number.isInteger(mapped) && mapped >= 1 && mapped <= 0x10FFFF && (mapped < 0xD800 || mapped > 0xDFFF)) {
      record.unicode = mapped;
      cmapPairs.push({ cp: mapped, gid });
    } else {
      const cp = Number(record.unicode);
      if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF)) {
        cmapPairs.push({ cp, gid });
      }
    }
  }
  return cmapPairs.length ? cmapPairs : null;
}

const PDF_WINANSI_UNICODE_TO_CODE = {
  0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84,
  0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88,
  0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C,
  0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93,
  0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
  0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B,
  0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
};

function pdfWidthValueForCode(widths, firstChar, code) {
  if (!widths || !Number.isFinite(code)) return null;
  let value = null;
  if (widths instanceof Map) {
    value = widths.get(code);
  } else if (Array.isArray(widths)) {
    const idx = Number.isFinite(firstChar) ? code - firstChar : code;
    if (idx >= 0 && idx < widths.length) value = widths[idx];
  } else if (typeof widths === 'object') {
    value = widths[code];
    if (value == null && Number.isFinite(firstChar)) value = widths[code - firstChar];
  }
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function pdfCodeFromGlyphRecord(record, codeToUnicode) {
  const cp = Number(record && record.unicode);
  if (Number.isInteger(cp) && codeToUnicode && typeof codeToUnicode === 'object') {
    for (const codeStr of Object.keys(codeToUnicode)) {
      const code = Number(codeStr);
      const mappedCp = Number(codeToUnicode[codeStr]);
      if (Number.isInteger(code) && mappedCp === cp) return code;
    }
  }
  if (Number.isInteger(cp)) {
    if (cp >= 0 && cp <= 0x7F) return cp;
    if (cp >= 0xA0 && cp <= 0xFF) return cp;
    if (Object.prototype.hasOwnProperty.call(PDF_WINANSI_UNICODE_TO_CODE, cp)) {
      return PDF_WINANSI_UNICODE_TO_CODE[cp];
    }
  }
  const name = String(record && record.name || '');
  if (name && window.glyphNameToUnicode) {
    const mapped = window.glyphNameToUnicode(name);
    const mappedCp = mapped != null ? (typeof mapped === 'string' ? mapped.codePointAt(0) : Number(mapped)) : null;
    if (Number.isInteger(mappedCp)) return pdfCodeFromGlyphRecord({ unicode: mappedCp }, codeToUnicode);
  }
  return null;
}

function applyPdfMetricsToGlyphRecords(records, pdfMetrics, codeToUnicode = null) {
  if (!Array.isArray(records) || !pdfMetrics || !pdfMetrics.widths) return records;
  const firstChar = Number.isFinite(Number(pdfMetrics.firstChar)) ? Number(pdfMetrics.firstChar) : null;
  let changed = 0;
  for (const record of records) {
    if (!record || record.name === '.notdef') continue;
    // CID-font records carry the exact PDF code (the CID) from the ToUnicode
    // pairs; /W is keyed by CID, so never guess the code from the codepoint.
    const code = Number.isInteger(record.pdfCode)
      ? record.pdfCode
      : pdfCodeFromGlyphRecord(record, codeToUnicode);
    const width = pdfWidthValueForCode(pdfMetrics.widths, firstChar, code);
    if (width != null) {
      record.advanceWidth = Math.round(width);
      changed++;
    }
  }
  if (changed) console.log(`[KeyFont] Applied PDF /Widths to ${changed} glyph advances`);
  return records;
}

function buildNameTableMinimal(familyName, postScriptName) {
  const fam = familyName || 'SubsetFont';
  const ps = sanitizePostScriptName(postScriptName || fam, 'SubsetFontPS');
  const style = 'Regular';
  const full = `${fam} ${style}`.trim();

  const names = [
    { nameID: 1, text: fam },
    { nameID: 2, text: style },
    { nameID: 4, text: full },
    { nameID: 6, text: ps }
  ];
  // Preserve license metadata if available. According to the OpenType spec,
  // nameID 13 stores the license description and nameID 14 stores the
  // license URL. When subset fonts are generated these fields would
  // otherwise be dropped, so we explicitly include them from the
  // current state if present.
  try {
    if (typeof state !== 'undefined' && state.metadata) {
      const lic = state.metadata.license;
      const licUrl = state.metadata.licenseUrl;
      if (lic && lic.trim()) names.push({ nameID: 13, text: lic.trim() });
      if (licUrl && licUrl.trim()) names.push({ nameID: 14, text: licUrl.trim() });
    }
  } catch (_) {
    /* no state available */
  }

  const toUtf16BE = (str) => {
    const out = new Uint8Array(str.length * 2);
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      out[i * 2] = (c >> 8) & 0xFF;
      out[i * 2 + 1] = c & 0xFF;
    }
    return out;
  };

  const records = names.map(n => ({ ...n, bytes: toUtf16BE(n.text) }));
  const count = records.length;
  const headerSize = 6;
  const recSize = 12;
  const stringOffset = headerSize + count * recSize;
  const stringsLen = records.reduce((s, r) => s + r.bytes.length, 0);
  const out = new Uint8Array(stringOffset + stringsLen);
  const dv = new DataView(out.buffer);

  dv.setUint16(0, 0, false); // format
  dv.setUint16(2, count, false);
  dv.setUint16(4, stringOffset, false);

  let recOff = 6;
  let strOff = 0;
  for (const r of records) {
    dv.setUint16(recOff + 0, 3, false);        // Windows
    dv.setUint16(recOff + 2, 1, false);        // Unicode BMP
    dv.setUint16(recOff + 4, 0x0409, false);   // en-US
    dv.setUint16(recOff + 6, r.nameID, false);
    dv.setUint16(recOff + 8, r.bytes.length, false);
    dv.setUint16(recOff + 10, strOff, false);
    out.set(r.bytes, stringOffset + strOff);
    strOff += r.bytes.length;
    recOff += 12;
  }

  return out;
}

function buildHeadTableForCFF(xMin, yMin, xMax, yMax, unitsPerEm) {
  const out = new Uint8Array(54);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false); // version
  dv.setUint32(4, 0x00010000, false); // fontRevision
  dv.setUint32(8, 0, false);          // checkSumAdjustment
  dv.setUint32(12, 0x5F0F3CF5, false);// magicNumber
  dv.setUint16(16, 0, false);         // flags
  dv.setUint16(18, unitsPerEm, false);
  dv.setUint32(20, 0, false); dv.setUint32(24, 0, false); // created
  dv.setUint32(28, 0, false); dv.setUint32(32, 0, false); // modified
  dv.setInt16(36, Math.round(xMin), false);
  dv.setInt16(38, Math.round(yMin), false);
  dv.setInt16(40, Math.round(xMax), false);
  dv.setInt16(42, Math.round(yMax), false);
  dv.setUint16(44, 0, false);         // macStyle
  dv.setUint16(46, 8, false);         // lowestRecPPEM
  dv.setInt16(48, 2, false);          // fontDirectionHint
  dv.setInt16(50, 0, false);          // indexToLocFormat
  dv.setInt16(52, 0, false);          // glyphDataFormat
  return out;
}

function buildHheaTableForCFF(metrics, yMin, yMax) {
  const out = new Uint8Array(36);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false); // version
  dv.setInt16(4, Math.round(yMax), false); // ascender
  dv.setInt16(6, Math.round(yMin), false); // descender
  dv.setInt16(8, 0, false); // lineGap

  let advMax = 0;
  let minLSB = 0;
  let minRSB = 0;
  let xMaxExtent = 0;
  if (metrics.length) {
    advMax = Math.max(...metrics.map(m => m.advanceWidth));
    minLSB = Math.min(...metrics.map(m => m.lsb));
    minRSB = Math.min(...metrics.map(m => m.rsb));
    xMaxExtent = Math.max(...metrics.map(m => m.xMaxExtent));
  }
  dv.setUint16(10, advMax >>> 0, false);
  dv.setInt16(12, minLSB, false);
  dv.setInt16(14, minRSB, false);
  dv.setInt16(16, xMaxExtent, false);
  dv.setInt16(18, 1, false); // caretSlopeRise
  dv.setInt16(20, 0, false); // caretSlopeRun
  dv.setInt16(22, 0, false); // caretOffset
  dv.setInt16(24, 0, false);
  dv.setInt16(26, 0, false);
  dv.setInt16(28, 0, false);
  dv.setInt16(30, 0, false);
  dv.setInt16(32, 0, false); // metricDataFormat
  dv.setUint16(34, metrics.length, false); // numberOfHMetrics
  return out;
}

function buildMaxpTableForCFF(numGlyphs) {
  const out = new Uint8Array(6);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00005000, false); // version 0.5 for CFF
  dv.setUint16(4, numGlyphs, false);
  return out;
}

function buildPostTableV3() {
  const out = new Uint8Array(32);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00030000, false); // format 3.0
  return out;
}

function buildHmtxFromMetrics(metrics) {
  const out = new Uint8Array(metrics.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < metrics.length; i++) {
    dv.setUint16(i * 4, metrics[i].advanceWidth >>> 0, false);
    dv.setInt16(i * 4 + 2, metrics[i].lsb, false);
  }
  return out;
}

function buildCmapTableFromPairs(cmapPairs) {
  const byCp = new Map();
  for (const p of cmapPairs || []) {
    if (!byCp.has(p.cp)) byCp.set(p.cp, p.gid);
  }
  const pairsAll = [];
  const pairsBMP = [];
  for (const [cp, gid] of byCp.entries()) {
    if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF) continue;
    if (!Number.isInteger(gid) || gid <= 0) continue;
    const pair = { cp, gid };
    pairsAll.push(pair);
    if (cp <= 0xFFFF && cp !== 0xFFFF) pairsBMP.push(pair);
  }
  const format4 = buildCmap4Subtable(pairsBMP);
  const format12 = buildCmap12Subtable(pairsAll);
  return buildCmapWithSubtables(format4, format12);
}

function buildCFFFromGlyphRecords(records, postScriptName) {
  const fontName = sanitizePostScriptName(postScriptName || 'SubsetFontPS', 'SubsetFontPS');
  const enc = new TextEncoder();

  const standardStrings = (globalThis.__CFF_TABLES && globalThis.__CFF_TABLES.STANDARD_STRINGS) || [];
  const sidByName = new Map();
  for (let i = 0; i < standardStrings.length; i++) {
    if (!sidByName.has(standardStrings[i])) sidByName.set(standardStrings[i], i);
  }
  const customStrings = [];
  const customSidByName = new Map();
  const sidFor = (name) => {
    const n = String(name || '.notdef');
    if (sidByName.has(n)) return sidByName.get(n);
    if (customSidByName.has(n)) return customSidByName.get(n);
    const sid = standardStrings.length + customStrings.length;
    customSidByName.set(n, sid);
    customStrings.push(n);
    return sid;
  };

  const usedGlyphNames = new Set(['.notdef']);
  const glyphNames = records.map((r, i) => {
    if (i === 0) return '.notdef';
    const base = sanitizePostScriptName(r.name || `g${i}`, `g${i}`);
    if (!usedGlyphNames.has(base)) {
      usedGlyphNames.add(base);
      return base;
    }
    let k = 1;
    while (usedGlyphNames.has(`${base}_${k}`)) k++;
    const uniq = `${base}_${k}`;
    usedGlyphNames.add(uniq);
    return uniq;
  });
  const charsetSids = glyphNames.slice(1).map(sidFor);
  const charset = cffBuildCharset0(charsetSids);

  const charStrings = records.map(r => buildType2CharStringFromCubicPath(r.path, r.advanceWidth));
  const charStringsIndex = cffBuildIndex(charStrings);
  const stringIndex = cffBuildIndex(customStrings.map(s => enc.encode(s)));
  const globalSubrs = new Uint8Array([0, 0]);
  const privateDict = new Uint8Array([139, 20, 139, 21]); // defaultWidthX=0, nominalWidthX=0

  const header = new Uint8Array([1, 0, 4, 4]);
  const nameIndex = cffBuildIndex([enc.encode(fontName)]);

  const buildTopDict = (charsetOff, charStringsOff, privateOff) => {
    const parts = [];
    parts.push(...cffEncode5(charsetOff), 15);     // charset
    parts.push(...cffEncodeNumber(0), 16);         // StandardEncoding
    parts.push(...cffEncode5(charStringsOff), 17); // CharStrings
    parts.push(...cffEncode5(privateDict.length), ...cffEncode5(privateOff), 18); // Private
    return new Uint8Array(parts);
  };

  // Two-pass because Top DICT offset fields point to absolute CFF offsets.
  let topDictIndex = cffBuildIndex([buildTopDict(0, 0, 0)]);
  let base = header.length + nameIndex.length + topDictIndex.length + stringIndex.length + globalSubrs.length;
  const charsetOff = base;
  const charStringsOff = charsetOff + charset.length;
  const privateOff = charStringsOff + charStringsIndex.length;
  topDictIndex = cffBuildIndex([buildTopDict(charsetOff, charStringsOff, privateOff)]);

  base = header.length + nameIndex.length + topDictIndex.length + stringIndex.length + globalSubrs.length;
  const charsetOff2 = base;
  const charStringsOff2 = charsetOff2 + charset.length;
  const privateOff2 = charStringsOff2 + charStringsIndex.length;
  if (charsetOff2 !== charsetOff || charStringsOff2 !== charStringsOff || privateOff2 !== privateOff) {
    topDictIndex = cffBuildIndex([buildTopDict(charsetOff2, charStringsOff2, privateOff2)]);
  }

  const total = header.length + nameIndex.length + topDictIndex.length + stringIndex.length +
    globalSubrs.length + charset.length + charStringsIndex.length + privateDict.length;
  const out = new Uint8Array(total);
  let off = 0;
  out.set(header, off); off += header.length;
  out.set(nameIndex, off); off += nameIndex.length;
  out.set(topDictIndex, off); off += topDictIndex.length;
  out.set(stringIndex, off); off += stringIndex.length;
  out.set(globalSubrs, off); off += globalSubrs.length;
  out.set(charset, off); off += charset.length;
  out.set(charStringsIndex, off); off += charStringsIndex.length;
  out.set(privateDict, off);
  return out;
}

function buildOTFCFFFromGlyphRecords(records, cmapPairs, familyName, postScriptName) {
  const metrics = [];
  let gxMin = Infinity, gyMin = Infinity, gxMax = -Infinity, gyMax = -Infinity;
  for (const r of records) {
    const b = computePathBounds(r.path);
    const xMin = Math.floor(b.xMin), yMin = Math.floor(b.yMin);
    const xMax = Math.ceil(b.xMax), yMax = Math.ceil(b.yMax);
    if (xMin < gxMin) gxMin = xMin;
    if (yMin < gyMin) gyMin = yMin;
    if (xMax > gxMax) gxMax = xMax;
    if (yMax > gyMax) gyMax = yMax;
    const adv = Math.max(0, Math.round(r.advanceWidth || 0));
    const lsb = Number.isFinite(xMin) ? xMin : 0;
    const rsb = adv - lsb - (Number.isFinite(xMax) && Number.isFinite(xMin) ? (xMax - xMin) : 0);
    metrics.push({ advanceWidth: adv, lsb, rsb, xMaxExtent: lsb + (Number.isFinite(xMax) ? xMax - xMin : 0) });
  }
  if (!isFinite(gxMin)) { gxMin = 0; gyMin = 0; gxMax = 0; gyMax = 0; }

  const cff = buildCFFFromGlyphRecords(records, postScriptName);
  const tables = {
    'CFF ': cff,
    head: buildHeadTableForCFF(gxMin, gyMin, gxMax, gyMax, 1000),
    hhea: buildHheaTableForCFF(metrics, gyMin, gyMax),
    maxp: buildMaxpTableForCFF(records.length),
    'OS/2': buildOS2TableForTTF(metrics, cmapPairs, gyMin, gyMax),
    hmtx: buildHmtxFromMetrics(metrics),
    cmap: buildCmapTableFromPairs(cmapPairs),
    name: buildNameTableMinimal(familyName, postScriptName),
    post: buildPostTableV3()
  };
  return assembleFontFile(tables, true);
}

function buildType1FromGlyphRecords(records, familyName, postScriptName, metadata) {
  const psName = sanitizePostScriptName(postScriptName || familyName || 'SubsetFontPS', 'SubsetFontPS');
  const fam = String(familyName || 'SubsetFont');
  const enc = new TextEncoder();
  const meta = metadata || {};

  const csMap = new Map();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const name = i === 0 ? '.notdef' : (r.name || `g${i}`);
    csMap.set(name, buildType1CharStringFromCubicPath(r.path, r.advanceWidth));
  }
  if (!csMap.has('.notdef')) csMap.set('.notdef', new Uint8Array([139, 139, 13, 14]));

  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  for (const r of records) {
    const b = computePathBounds(r.path);
    if (b.xMin < xMin) xMin = b.xMin;
    if (b.yMin < yMin) yMin = b.yMin;
    if (b.xMax > xMax) xMax = b.xMax;
    if (b.yMax > yMax) yMax = b.yMax;
  }
  if (!isFinite(xMin)) { xMin = 0; yMin = 0; xMax = 0; yMax = 0; }

  const codeToName = new Array(256).fill('.notdef');
  for (const r of records) {
    const cp = r.unicode;
    if (Number.isInteger(cp) && cp >= 0 && cp <= 255 && r.name && r.name !== '.notdef') {
      if (codeToName[cp] === '.notdef') codeToName[cp] = r.name;
    }
  }

  const keepNames = new Set(csMap.keys());
  const t1 = { lenIV: 4, subrs: new Map(), charStrings: csMap };
  const decrypted = buildType1EexecFromParsed(t1, keepNames);
  const eexec = eexecEncrypt(decrypted);
  const hex = bytesToHexLines(eexec, 64);

  let header = '';
  header += `%!PS-AdobeFont-1.0: ${psName} 1.0\n`;

  // Preserve license information as PostScript comments
  if (meta.license && meta.license.trim()) {
    const licenseLine = meta.license.trim().replace(/\r?\n/g, ' ');
    header += `%% License: ${licenseLine}\n`;
  }
  if (meta.licenseUrl && meta.licenseUrl.trim()) {
    header += `%% License URL: ${meta.licenseUrl.trim()}\n`;
  }
  if (meta.copyright && meta.copyright.trim()) {
    const copyrightLine = meta.copyright.trim().replace(/\r?\n/g, ' ');
    header += `%% Copyright: ${copyrightLine}\n`;
  }

  header += `11 dict begin\n`;
  header += `/FontName /${psName} def\n`;
  header += `/FontType 1 def\n`;
  header += `/PaintType 0 def\n`;
  header += `/StrokeWidth 0 def\n`;
  header += `/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n`;
  header += `/FontBBox [${Math.floor(xMin)} ${Math.floor(yMin)} ${Math.ceil(xMax)} ${Math.ceil(yMax)}] readonly def\n`;
  header += `/Encoding 256 array\n`;
  header += `0 1 255 {1 index exch /.notdef put} for\n`;
  for (let code = 0; code < 256; code++) {
    const n = sanitizePostScriptName(codeToName[code], '.notdef');
    header += `dup ${code} /${n === 'notdef' ? '.notdef' : n} put\n`;
  }
  header += `readonly def\n`;
  header += `/FamilyName (${fam.replace(/[()]/g, '')}) def\n`;

  // Add Notice entry with license info if available
  if (meta.license && meta.license.trim()) {
    const notice = meta.license.trim().replace(/[()]/g, '').replace(/\r?\n/g, ' ').substring(0, 200);
    header += `/Notice (${notice}) def\n`;
  }

  header += `currentdict end\n`;
  header += `currentfile eexec\n`;

  const footer = '\n0000000000000000000000000000000000000000000000000000000000000000\ncleartomark\n';
  const headerBytes = enc.encode(header);
  const hexBytes = enc.encode(hex);
  const footerBytes = enc.encode(footer);
  const out = new Uint8Array(headerBytes.length + hexBytes.length + footerBytes.length);
  let off = 0;
  out.set(headerBytes, off); off += headerBytes.length;
  out.set(hexBytes, off); off += hexBytes.length;
  out.set(footerBytes, off);
  return out;
}

function clampInt16(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-32768, Math.min(32767, Math.round(v)));
}

function cubicPoint(x0, y0, x1, y1, x2, y2, x3, y3, t) {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return { x: a * x0 + b * x1 + c * x2 + d * x3, y: a * y0 + b * y1 + c * y2 + d * y3 };
}

function estimateCubicSegments(x0, y0, x1, y1, x2, y2, x3, y3) {
  const d = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
  const poly = d(x0, y0, x1, y1) + d(x1, y1, x2, y2) + d(x2, y2, x3, y3);
  const chord = d(x0, y0, x3, y3);
  const curvature = Math.max(0, poly - chord);
  const seg = Math.ceil(poly / 90 + curvature / 60);
  return Math.max(2, Math.min(24, seg));
}

function cubicPathToTTFContours(path) {
  const contours = [];
  let current = null;
  let penX = 0, penY = 0;
  let startX = 0, startY = 0;

  const ensureContour = () => {
    if (!current) {
      current = [];
      current.push({ x: clampInt16(penX), y: clampInt16(penY), on: true });
      startX = penX;
      startY = penY;
    }
  };
  const pushPoint = (x, y) => {
    if (!current) current = [];
    const px = clampInt16(x), py = clampInt16(y);
    if (current.length) {
      const last = current[current.length - 1];
      if (last.x === px && last.y === py) return;
    }
    current.push({ x: px, y: py, on: true });
  };
  const finishContour = () => {
    if (!current || !current.length) { current = null; return; }
    if (current.length > 1) {
      const first = current[0];
      const last = current[current.length - 1];
      if (first.x === last.x && first.y === last.y) current.pop();
    }
    if (current.length === 1) {
      const p = current[0];
      current.push({ x: clampInt16(p.x + 1), y: p.y, on: true });
    }
    if (current.length >= 2) contours.push(current);
    current = null;
  };

  for (const s of (path || [])) {
    if (s.cmd === 'M') {
      finishContour();
      penX = s.x; penY = s.y;
      current = [];
      pushPoint(penX, penY);
      startX = penX; startY = penY;
    } else if (s.cmd === 'L') {
      ensureContour();
      penX = s.x; penY = s.y;
      pushPoint(penX, penY);
    } else if (s.cmd === 'C') {
      ensureContour();
      const x0 = penX, y0 = penY;
      const x1 = s.x1, y1 = s.y1, x2 = s.x2, y2 = s.y2, x3 = s.x3, y3 = s.y3;
      const segs = estimateCubicSegments(x0, y0, x1, y1, x2, y2, x3, y3);
      for (let i = 1; i <= segs; i++) {
        const t = i / segs;
        const p = cubicPoint(x0, y0, x1, y1, x2, y2, x3, y3, t);
        pushPoint(p.x, p.y);
      }
      penX = x3; penY = y3;
    } else if (s.cmd === 'Z') {
      if (current) {
        pushPoint(startX, startY);
        finishContour();
      }
      penX = startX; penY = startY;
    }
  }
  finishContour();
  return contours;
}

function buildSimpleTTFGlyph(contours) {
  const normContours = [];
  for (const c of (contours || [])) {
    if (!Array.isArray(c)) continue;
    const pts = c.filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
    if (pts.length >= 2) normContours.push(pts);
  }
  if (!normContours.length) {
    return {
      data: new Uint8Array(0),
      pointCount: 0,
      contourCount: 0,
      xMin: 0, yMin: 0, xMax: 0, yMax: 0
    };
  }

  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  const points = [];
  const endPts = [];
  for (const c of normContours) {
    for (const p of c) {
      const x = clampInt16(p.x);
      const y = clampInt16(p.y);
      points.push({ x, y, on: true });
      if (x < xMin) xMin = x;
      if (x > xMax) xMax = x;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
    }
    endPts.push(points.length - 1);
  }

  const flags = [];
  const xData = [];
  const yData = [];
  let prevX = 0, prevY = 0;

  const pushI16 = (arr, v) => {
    const n = clampInt16(v);
    arr.push((n >> 8) & 0xFF, n & 0xFF);
  };

  for (const p of points) {
    let f = 0x01; // on-curve
    const dx = p.x - prevX;
    const dy = p.y - prevY;

    if (dx === 0) {
      f |= 0x10;
    } else if (dx > 0 && dx <= 255) {
      f |= 0x02 | 0x10;
      xData.push(dx & 0xFF);
    } else if (dx < 0 && dx >= -255) {
      f |= 0x02;
      xData.push((-dx) & 0xFF);
    } else {
      pushI16(xData, dx);
    }

    if (dy === 0) {
      f |= 0x20;
    } else if (dy > 0 && dy <= 255) {
      f |= 0x04 | 0x20;
      yData.push(dy & 0xFF);
    } else if (dy < 0 && dy >= -255) {
      f |= 0x04;
      yData.push((-dy) & 0xFF);
    } else {
      pushI16(yData, dy);
    }

    flags.push(f);
    prevX = p.x;
    prevY = p.y;
  }

  const size = 10 + endPts.length * 2 + 2 + flags.length + xData.length + yData.length;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setInt16(0, normContours.length, false);
  dv.setInt16(2, xMin, false);
  dv.setInt16(4, yMin, false);
  dv.setInt16(6, xMax, false);
  dv.setInt16(8, yMax, false);

  let off = 10;
  for (let i = 0; i < endPts.length; i++) {
    dv.setUint16(off, endPts[i], false);
    off += 2;
  }
  dv.setUint16(off, 0, false); // instructionLength
  off += 2;
  out.set(flags, off); off += flags.length;
  out.set(xData, off); off += xData.length;
  out.set(yData, off);

  return {
    data: out,
    pointCount: points.length,
    contourCount: normContours.length,
    xMin, yMin, xMax, yMax
  };
}

function buildHeadTableForTTF(xMin, yMin, xMax, yMax, unitsPerEm, indexToLocFormat) {
  const out = new Uint8Array(54);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false); // version
  dv.setUint32(4, 0x00010000, false); // fontRevision
  dv.setUint32(8, 0, false);          // checkSumAdjustment
  dv.setUint32(12, 0x5F0F3CF5, false);// magicNumber
  dv.setUint16(16, 0, false);         // flags
  dv.setUint16(18, unitsPerEm, false);
  dv.setUint32(20, 0, false); dv.setUint32(24, 0, false); // created
  dv.setUint32(28, 0, false); dv.setUint32(32, 0, false); // modified
  dv.setInt16(36, clampInt16(xMin), false);
  dv.setInt16(38, clampInt16(yMin), false);
  dv.setInt16(40, clampInt16(xMax), false);
  dv.setInt16(42, clampInt16(yMax), false);
  dv.setUint16(44, 0, false);         // macStyle
  dv.setUint16(46, 8, false);         // lowestRecPPEM
  dv.setInt16(48, 2, false);          // fontDirectionHint
  dv.setInt16(50, indexToLocFormat, false);
  dv.setInt16(52, 0, false);          // glyphDataFormat
  return out;
}

function buildMaxpTableForTTF(numGlyphs, maxPoints, maxContours) {
  const out = new Uint8Array(32);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false); // version 1.0
  dv.setUint16(4, numGlyphs, false);
  dv.setUint16(6, maxPoints, false);
  dv.setUint16(8, maxContours, false);
  dv.setUint16(10, 0, false); // maxCompositePoints
  dv.setUint16(12, 0, false); // maxCompositeContours
  dv.setUint16(14, 2, false); // maxZones
  dv.setUint16(16, 0, false); // maxTwilightPoints
  dv.setUint16(18, 0, false); // maxStorage
  dv.setUint16(20, 0, false); // maxFunctionDefs
  dv.setUint16(22, 0, false); // maxInstructionDefs
  dv.setUint16(24, 48, false); // maxStackElements
  dv.setUint16(26, 0, false); // maxSizeOfInstructions
  dv.setUint16(28, 0, false); // maxComponentElements
  dv.setUint16(30, 0, false); // maxComponentDepth
  return out;
}

function buildOS2TableForTTF(metrics, cmapPairs, yMin, yMax) {
  const out = new Uint8Array(78); // OS/2 version 0
  const dv = new DataView(out.buffer);
  const avgAdv = metrics.length
    ? Math.round(metrics.reduce((s, m) => s + (m.advanceWidth || 0), 0) / metrics.length)
    : 500;
  let firstChar = 0, lastChar = 0;
  const bmp = (cmapPairs || [])
    .map(p => p.cp)
    .filter(cp => Number.isInteger(cp) && cp >= 0 && cp <= 0xFFFF)
    .sort((a, b) => a - b);
  if (bmp.length) {
    firstChar = bmp[0];
    lastChar = bmp[bmp.length - 1];
  }

  dv.setUint16(0, 0, false); // version
  dv.setInt16(2, clampInt16(avgAdv), false); // xAvgCharWidth
  dv.setUint16(4, 400, false); // usWeightClass
  dv.setUint16(6, 5, false);   // usWidthClass
  dv.setUint16(8, 0, false);   // fsType
  dv.setInt16(10, 650, false); // ySubscriptXSize
  dv.setInt16(12, 699, false); // ySubscriptYSize
  dv.setInt16(14, 0, false);   // ySubscriptXOffset
  dv.setInt16(16, 140, false); // ySubscriptYOffset
  dv.setInt16(18, 650, false); // ySuperscriptXSize
  dv.setInt16(20, 699, false); // ySuperscriptYSize
  dv.setInt16(22, 0, false);   // ySuperscriptXOffset
  dv.setInt16(24, 479, false); // ySuperscriptYOffset
  dv.setInt16(26, 50, false);  // yStrikeoutSize
  dv.setInt16(28, 250, false); // yStrikeoutPosition
  dv.setInt16(30, 0, false);   // sFamilyClass
  // panose (10 bytes) defaults to 0
  dv.setUint32(42, 1, false);  // ulUnicodeRange1 (basic Latin)
  dv.setUint32(46, 0, false);
  dv.setUint32(50, 0, false);
  dv.setUint32(54, 0, false);
  out[58] = 0x47; out[59] = 0x50; out[60] = 0x54; out[61] = 0x35; // 'GPT5'
  dv.setUint16(62, 0x0040, false); // fsSelection REGULAR
  dv.setUint16(64, firstChar & 0xFFFF, false);
  dv.setUint16(66, lastChar & 0xFFFF, false);
  dv.setInt16(68, clampInt16(yMax), false); // sTypoAscender
  dv.setInt16(70, clampInt16(yMin), false); // sTypoDescender
  dv.setInt16(72, 0, false);                // sTypoLineGap
  dv.setUint16(74, Math.max(0, clampInt16(yMax)) & 0xFFFF, false); // usWinAscent
  dv.setUint16(76, Math.max(0, clampInt16(-yMin)) & 0xFFFF, false); // usWinDescent
  return out;
}

function buildTTFFromGlyphRecords(records, cmapPairs, familyName, postScriptName) {
  const glyphDatas = [];
  const offsets = [0];
  const metrics = [];
  let total = 0;
  let gxMin = Infinity, gyMin = Infinity, gxMax = -Infinity, gyMax = -Infinity;
  let maxPoints = 0, maxContours = 0;

  for (const r of records) {
    const contours = cubicPathToTTFContours(r.path);
    const g = buildSimpleTTFGlyph(contours);
    glyphDatas.push(g);

    const paddedLen = (g.data.length + 3) & ~3;
    total += paddedLen;
    offsets.push(total);

    const adv = Math.max(0, Math.round(r.advanceWidth || 0));
    const lsb = g.data.length ? g.xMin : 0;
    const rsb = g.data.length ? (adv - lsb - (g.xMax - g.xMin)) : 0;
    const xMaxExtent = g.data.length ? (lsb + (g.xMax - g.xMin)) : lsb;
    metrics.push({ advanceWidth: adv, lsb, rsb, xMaxExtent });

    if (g.data.length) {
      if (g.xMin < gxMin) gxMin = g.xMin;
      if (g.yMin < gyMin) gyMin = g.yMin;
      if (g.xMax > gxMax) gxMax = g.xMax;
      if (g.yMax > gyMax) gyMax = g.yMax;
    }
    if (g.pointCount > maxPoints) maxPoints = g.pointCount;
    if (g.contourCount > maxContours) maxContours = g.contourCount;
  }
  if (!isFinite(gxMin)) { gxMin = 0; gyMin = 0; gxMax = 0; gyMax = 0; }

  const glyfData = new Uint8Array(total);
  let off = 0;
  for (const g of glyphDatas) {
    if (g.data.length) glyfData.set(g.data, off);
    off += (g.data.length + 3) & ~3;
  }

  const useShortLoca = total <= 0x1FFFE;
  const indexToLocFormat = useShortLoca ? 0 : 1;
  const locaData = buildLocaTable(offsets, records.length, indexToLocFormat);

  const tables = {
    head: buildHeadTableForTTF(gxMin, gyMin, gxMax, gyMax, 1000, indexToLocFormat),
    hhea: buildHheaTableForCFF(metrics, gyMin, gyMax),
    maxp: buildMaxpTableForTTF(records.length, maxPoints, maxContours),
    'OS/2': buildOS2TableForTTF(metrics, cmapPairs, gyMin, gyMax),
    hmtx: buildHmtxFromMetrics(metrics),
    cmap: buildCmapTableFromPairs(cmapPairs),
    name: buildNameTableMinimal(familyName, postScriptName),
    post: buildPostTableV3(),
    glyf: glyfData,
    loca: locaData
  };

  return assembleFontFile(tables, false);
}

// ═══════════════════════════════════════════════════════════════════
// EXPORT
// ═══════════════════════════════════════════════════════════════════

async function exportFont() {
  if (!state.glyphs.length) return;

  // Determine which glyph IDs to keep
  let keepIds;
  if (state.mode === 'keep') {
    keepIds = new Set(state.selected);
  } else {
    keepIds = new Set();
    for (const g of state.glyphs) {
      if (!state.selected.has(g.id)) keepIds.add(g.id);
    }
  }

  // Always keep glyph 0 / .notdef
  keepIds.add(state.glyphs[0]?.id ?? 0);

  try {
    let rebuilt, filename, mime;
    const base = state.file.name.replace(/\.[^.]+$/, '');
    const allowedFormats = getAvailableOutputFormats();
    const targetFormat = allowedFormats.includes(state.outputFormat)
      ? state.outputFormat
      : getDefaultOutputFormatForState();

    if (!targetFormat) {
      throw new Error('No export format available for this font');
    }

    if (targetFormat === 'ttf') {
      if (state.fontType === 'ttf') {
        rebuilt = rebuildTTF(state.buffer, keepIds);
      } else {
        const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(keepIds);
        rebuilt = buildTTFFromGlyphRecords(
          records,
          cmapPairs,
          state.metadata.family || base,
          state.metadata.postScript || base
        );
      }
      filename = base + '.ttf'; mime = 'font/ttf';
    } else if (targetFormat === 'otf') {
      if (state.fontType === 'ttf') {
        // OpenType with TrueType outlines (sfnt flavor 0x00010000).
        rebuilt = rebuildTTF(state.buffer, keepIds);
      } else if (state.fontType === 'otf-cff') {
        rebuilt = rebuildOTF(state.buffer, state.ttf, keepIds);
      } else {
        const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(keepIds);
        rebuilt = buildOTFCFFFromGlyphRecords(
          records,
          cmapPairs,
          state.metadata.family || base,
          state.metadata.postScript || base
        );
      }
      filename = base + '.otf'; mime = 'font/otf';
    } else if (targetFormat === 'woff') {
      if (state.fontType === 'ttf') {
        rebuilt = await encodeSfntToWOFF(rebuildTTF(state.buffer, keepIds));
      } else if (state.fontType === 'otf-cff') {
        rebuilt = await encodeSfntToWOFF(rebuildOTF(state.buffer, state.ttf, keepIds));
      } else {
        const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(keepIds);
        const otf = buildOTFCFFFromGlyphRecords(
          records,
          cmapPairs,
          state.metadata.family || base,
          state.metadata.postScript || base
        );
        rebuilt = await encodeSfntToWOFF(otf);
      }
      filename = base + '.woff'; mime = 'font/woff';
    } else if (targetFormat === 'cff') {
      if (state.fontType === 'cff') {
        rebuilt = rebuildRawCFF(state.buffer, keepIds);
      } else if (state.fontType === 'otf-cff') {
        const cffTableInfo = state.ttf.tables['CFF '];
        const cffBytes = new Uint8Array(state.buffer, cffTableInfo.offset, cffTableInfo.length);
        rebuilt = rebuildCFFTable(cffBytes, keepIds);
      } else {
        const { records } = buildGlyphRecordsFromKeepIds(keepIds);
        rebuilt = buildCFFFromGlyphRecords(records, state.metadata.postScript || base);
      }
      filename = base + '.cff'; mime = 'application/octet-stream';
    } else if (targetFormat === 'pfa' || targetFormat === 'pfb') {
      let pfaBytes;
      if (state.fontType === 'type1') {
        const keepNames = new Set(['.notdef']);
        for (const g of state.glyphs) {
          if (keepIds.has(g.id)) keepNames.add(g.name);
        }
        pfaBytes = rebuildType1Font(state.type1Font, keepNames);
      } else {
        const { records } = buildGlyphRecordsFromKeepIds(keepIds);
        pfaBytes = buildType1FromGlyphRecords(
          records,
          state.metadata.family || base,
          state.metadata.postScript || base,
          state.metadata // Pass metadata for license preservation
        );
      }
      if (targetFormat === 'pfb') {
        rebuilt = convertPfaToPfb(pfaBytes);
        filename = base + '.pfb'; mime = 'application/octet-stream';
      } else {
        rebuilt = pfaBytes;
        filename = base + '.pfa'; mime = 'application/postscript';
      }
    } else if (targetFormat === 'woff2') {
      if (state.fontType === 'ttf') {
        rebuilt = await encodeSfntToWOFF2(rebuildTTF(state.buffer, keepIds));
      } else if (state.fontType === 'otf-cff') {
        rebuilt = await encodeSfntToWOFF2(rebuildOTF(state.buffer, state.ttf, keepIds));
      } else {
        const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(keepIds);
        const otf = buildOTFCFFFromGlyphRecords(
          records,
          cmapPairs,
          state.metadata.family || base,
          state.metadata.postScript || base
        );
        rebuilt = await encodeSfntToWOFF2(otf);
      }
      filename = base + '.woff2'; mime = 'font/woff2';
    } else {
      downloadBytes(new Uint8Array(state.buffer), state.file.name, 'application/octet-stream');
      return;
    }
    downloadBytes(rebuilt, filename, mime);
  } catch(e) {
    showError();
    console.error(e);
  }
}
window.exportFont = exportFont;

// Converting a font (parse + subset + rebuild) costs ~1-2s. The editor converts
// the same handful of embedded fonts repeatedly — once for the canonical edit
// face, again when installing viewer faces, and on every re-entry to a page in
// edit mode. Memoize on the input bytes + the options that change the output so
// identical requests are free. The converter mutates a shared module `state`,
// so this also avoids needless contention on it. A cache hit returns the prior
// result object (callers treat the bytes as read-only).
const _kfConvCache = new Map();
const _KF_CONV_CACHE_MAX = 64;
function _kfFnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return (h >>> 0).toString(16);
}
function _kfConvCacheKey(bytes, options) {
  let optSig = '';
  try {
    const keep = options.keepUnicodeChars instanceof Set
      ? Array.from(options.keepUnicodeChars).sort(function (a, b) { return a - b; })
      : null;
    optSig = JSON.stringify({
      t: String(options.targetFormat || options.outputFormat || 'ttf').toLowerCase(),
      i: String(options.inputFormat || options.ext || '').toLowerCase(),
      k: keep,
      c: options.cmapPairs || null,
      u: options.codeToUnicode || null,
      m: options.pdfMetrics || null
    });
  } catch (_) { optSig = String(Math.random()); }
  return bytes.length + ':' + _kfFnv1a(bytes) + ':' + _kfFnv1a(_strBytes(optSig));
}
function _strBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

async function keyfontConvertFontBytes(input, options = {}) {
  const sourceBytes = input instanceof Uint8Array
    ? input
    : new Uint8Array(input);
  if (!sourceBytes.length) {
    throw new Error('No font bytes provided');
  }

  const _cacheKey = _kfConvCacheKey(sourceBytes, options);
  if (_kfConvCache.has(_cacheKey)) {
    const hit = _kfConvCache.get(_cacheKey);
    _kfConvCache.delete(_cacheKey);
    _kfConvCache.set(_cacheKey, hit); // LRU bump
    return hit;
  }

  const requestedFormat = String(
    options.targetFormat || options.outputFormat || 'ttf'
  ).trim().toLowerCase();
  const fileName = String(
    options.fileName || `font.${String(options.inputFormat || 'bin').trim().toLowerCase() || 'bin'}`
  ).trim() || 'font.bin';
  const fileExt = String(
    options.inputFormat
    || options.ext
    || ((fileName.match(/\.([^.]+)$/) || [])[1] || '')
  ).trim().toLowerCase();

  const buffer = sourceBytes.buffer.slice(
    sourceBytes.byteOffset,
    sourceBytes.byteOffset + sourceBytes.byteLength
  );

  state.file = { name: fileName };
  state.originalBuffer = buffer;
  state.buffer = buffer;
  await parseFont(buffer, fileExt);

  if (!state.glyphs.length) {
    throw new Error('Font parse produced no glyphs');
  }

  const keepUnicodeChars = options.keepUnicodeChars instanceof Set ? options.keepUnicodeChars : null;
  const keepIds = new Set();
  keepIds.add(state.glyphs[0]?.id ?? 0); // always keep .notdef
  if (keepUnicodeChars && keepUnicodeChars.size > 0) {
    for (const g of state.glyphs) {
      if (g.unicode != null && keepUnicodeChars.has(g.unicode)) keepIds.add(g.id);
    }
    // g.unicode is a SINGLE slot per glyph, but a glyph is often reachable from
    // several codepoints (space from both 0x20 and 0xA0). If the slot holds the
    // one that is NOT requested, the glyph was dropped even though a requested
    // codepoint maps to it — the subset then rendered that character as a
    // .notdef box (spaces after save). Resolve every requested codepoint through
    // the font's own cmap as well.
    if (state.ttf && typeof state.ttf.cmap === 'function') {
      for (const cp of keepUnicodeChars) {
        try {
          const gid = state.ttf.cmap(cp) || 0;
          if (gid > 0) keepIds.add(gid);
        } catch (_) { /* per-cp best effort */ }
      }
    }
  } else {
    for (const g of state.glyphs) keepIds.add(g.id);
  }

  let rebuilt;
  let mime;
  const base = fileName.replace(/\.[^.]+$/, '') || 'font';

  if (requestedFormat === 'ttf') {
    if (state.fontType === 'ttf') {
      rebuilt = rebuildTTF(state.buffer, keepIds, options.cmapPairs, options.codeToUnicode);
    } else {
      // Composite pairs carry gid == CID. For CID-keyed CFF fonts the charset
      // maps CID -> real glyph index (often NON-identity in subsets) — resolve
      // through it or the pairs land on the wrong glyphs (MyriadPro-It/Bold and
      // CourierStd faces stayed unicode-less while -Regular happened to be
      // identity and worked).
      const __cidGid = state.cffFont && state.cffFont.cidToGidMap instanceof Map ? state.cffFont.cidToGidMap : null;
      // Value carries {cp, code}: cp for the Unicode cmap, code = the pair's
      // original gid (the PDF CID/code) so /Widths lookups use the CID, not the
      // codepoint — CID fonts key /W by CID ('h' = CID 73 w 555, but cp 104
      // collides with another CID's width and crushes every advance).
      const __gidUni = Array.isArray(options.cmapPairs)
        ? new Map(options.cmapPairs
            .filter(p => p && Number.isInteger(p.gid) && Number.isInteger(p.cp))
            .map(p => [__cidGid && __cidGid.has(p.gid) ? __cidGid.get(p.gid) : p.gid, { cp: p.cp, code: p.gid }]))
        : null;
      const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(keepIds, __gidUni);
      const remappedCmapPairs = applyCodeToUnicodeToGlyphRecords(records, options.codeToUnicode) || cmapPairs;
      applyPdfMetricsToGlyphRecords(records, options.pdfMetrics, options.codeToUnicode);
      rebuilt = buildTTFFromGlyphRecords(
        records,
        remappedCmapPairs,
        state.metadata.family || base,
        state.metadata.postScript || base
      );
    }
    mime = 'font/ttf';
  } else if (requestedFormat === 'otf') {
    if (state.fontType === 'ttf') {
      rebuilt = rebuildTTF(state.buffer, keepIds, options.cmapPairs, options.codeToUnicode);
    } else if (state.fontType === 'otf-cff') {
      rebuilt = rebuildOTF(state.buffer, state.ttf, keepIds);
    } else {
      const __cidGid2 = state.cffFont && state.cffFont.cidToGidMap instanceof Map ? state.cffFont.cidToGidMap : null;
      const __gidUni2 = Array.isArray(options.cmapPairs)
        ? new Map(options.cmapPairs
            .filter(p => p && Number.isInteger(p.gid) && Number.isInteger(p.cp))
            .map(p => [__cidGid2 && __cidGid2.has(p.gid) ? __cidGid2.get(p.gid) : p.gid, { cp: p.cp, code: p.gid }]))
        : null;
      const { records, cmapPairs } = buildGlyphRecordsFromKeepIds(keepIds, __gidUni2);
      const remappedCmapPairs = applyCodeToUnicodeToGlyphRecords(records, options.codeToUnicode) || cmapPairs;
      applyPdfMetricsToGlyphRecords(records, options.pdfMetrics, options.codeToUnicode);
      rebuilt = buildOTFCFFFromGlyphRecords(
        records,
        remappedCmapPairs,
        state.metadata.family || base,
        state.metadata.postScript || base
      );
    }
    mime = 'font/otf';
  } else {
    throw new Error(`Unsupported conversion target: ${requestedFormat}`);
  }

  const outBytes = rebuilt instanceof Uint8Array ? rebuilt : new Uint8Array(rebuilt);
  const result = {
    bytes: outBytes,
    filename: `${base}.${requestedFormat}`,
    mime,
    fontType: state.fontType,
    outputFormat: requestedFormat
  };
  _kfConvCache.set(_cacheKey, result);
  if (_kfConvCache.size > _KF_CONV_CACHE_MAX) {
    _kfConvCache.delete(_kfConvCache.keys().next().value);
  }
  return result;
}

window.keyfontConvertFontBytes = keyfontConvertFontBytes;

function downloadBytes(bytes, filename, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ═══════════════════════════════════════════════════════════════════
// CFF REBUILDER
// ═══════════════════════════════════════════════════════════════════

// ─── CFF INDEX read/write ───

function cffReadIndex(bytes, off) {
  const count = (bytes[off] << 8) | bytes[off+1]; off += 2;
  if (count === 0) {
    return { items: [], count: 0, offSize: 0, offsets: [1], dataStart: off, dataEnd: off, nextOff: off };
  }
  const offSize = bytes[off++];
  const offsets = [];
  for (let i = 0; i <= count; i++) {
    let o = 0;
    for (let j = 0; j < offSize; j++) o = (o << 8) | bytes[off++];
    offsets.push(o);
  }
  const dataStart = off;
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push(bytes.slice(dataStart + offsets[i] - 1, dataStart + offsets[i+1] - 1));
  }
  const dataEnd = dataStart + offsets[count] - 1;
  return { items, count, offSize, offsets, dataStart, dataEnd, nextOff: dataEnd };
}

function cffBuildIndex(items) {
  if (!items.length) return new Uint8Array([0, 0]);
  const totalData = items.reduce((s, x) => s + x.length, 0);
  const maxOff = totalData + 1;
  const offSize = maxOff <= 0xFF ? 1 : maxOff <= 0xFFFF ? 2 : maxOff <= 0xFFFFFF ? 3 : 4;
  const hdrSize = 2 + 1 + (items.length + 1) * offSize;
  const result = new Uint8Array(hdrSize + totalData);
  const dv = new DataView(result.buffer);
  dv.setUint16(0, items.length, false);
  result[2] = offSize;
  let offPos = 3, dataOff = 1;
  const writeOff = v => {
    for (let i = offSize - 1; i >= 0; i--) { result[offPos + i] = v & 0xFF; v >>= 8; }
    offPos += offSize;
  };
  writeOff(dataOff);
  for (const item of items) { dataOff += item.length; writeOff(dataOff); }
  let dataPos = hdrSize;
  for (const item of items) { result.set(item, dataPos); dataPos += item.length; }
  return result;
}

// ─── CFF DICT parsing ───

function cffReadDictEntries(bytes, start, end) {
  const entries = [];
  let i = start, entryStart = start;
  const stack = [];
  while (i < end) {
    const b = bytes[i];
    if (b === 29) {
      stack.push(((bytes[i+1] << 24) | (bytes[i+2] << 16) | (bytes[i+3] << 8) | bytes[i+4]) | 0);
      i += 5;
    } else if (b === 28) {
      let v = (bytes[i+1] << 8) | bytes[i+2];
      if (v >= 32768) v -= 65536;
      stack.push(v); i += 3;
    } else if (b === 30) {
      i++;
      while (i < end) { const n = bytes[i++]; if ((n & 0xF) === 0xF || (n >> 4) === 0xF) break; }
      stack.push(NaN);
    } else if (b >= 247 && b <= 250) {
      stack.push((b-247)*256 + bytes[i+1] + 108); i += 2;
    } else if (b >= 251 && b <= 254) {
      stack.push(-(b-251)*256 - bytes[i+1] - 108); i += 2;
    } else if (b >= 32) {
      stack.push(b - 139); i++;
    } else if (b === 12) {
      const op = (12 << 8) | bytes[i+1];
      entries.push({ ops: stack.slice(), operator: op, startByte: entryStart, endByte: i+2 });
      stack.length = 0; i += 2; entryStart = i;
    } else {
      entries.push({ ops: stack.slice(), operator: b, startByte: entryStart, endByte: i+1 });
      stack.length = 0; i++; entryStart = i;
    }
  }
  return entries;
}

function cffEncodeNumber(n) {
  n = Math.round(n);
  if (n >= -107 && n <= 107) return [n + 139];
  if (n >= 108 && n <= 1131) { const b = n - 108; return [Math.floor(b/256) + 247, b % 256]; }
  if (n >= -1131 && n <= -108) { const m = -n - 108; return [Math.floor(m/256) + 251, m % 256]; }
  if (n >= -32768 && n <= 32767) return [28, (n >> 8) & 0xFF, n & 0xFF];
  return [29, (n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF];
}

function cffEncode5(n) {
  return [29, (n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF];
}

// ─── CFF Charset ───

function cffReadCharset(bytes, off, numGlyphs) {
  const sids = new Array(numGlyphs);
  sids[0] = 0; // .notdef
  const fmt = bytes[off++];
  if (fmt === 0) {
    for (let i = 1; i < numGlyphs; i++) { sids[i] = (bytes[off] << 8) | bytes[off+1]; off += 2; }
  } else if (fmt === 1) {
    let gid = 1;
    while (gid < numGlyphs) {
      const first = (bytes[off] << 8) | bytes[off+1]; off += 2;
      const nLeft = bytes[off++];
      for (let k = 0; k <= nLeft && gid < numGlyphs; k++, gid++) sids[gid] = first + k;
    }
  } else if (fmt === 2) {
    let gid = 1;
    while (gid < numGlyphs) {
      const first = (bytes[off] << 8) | bytes[off+1]; off += 2;
      const nLeft = (bytes[off] << 8) | bytes[off+1]; off += 2;
      for (let k = 0; k <= nLeft && gid < numGlyphs; k++, gid++) sids[gid] = first + k;
    }
  }
  return sids;
}

function cffBuildCharset0(sids) {
  // sids for glyphs 1..N-1 (glyph 0/.notdef is implicit)
  const data = new Uint8Array(1 + sids.length * 2);
  data[0] = 0;
  for (let i = 0; i < sids.length; i++) {
    data[1 + i*2] = (sids[i] >> 8) & 0xFF;
    data[2 + i*2] = sids[i] & 0xFF;
  }
  return data;
}

// ─── CFF table rebuild ───

function rebuildCFFTable(cffBytes, keepIds) {
  const src = (cffBytes instanceof Uint8Array) ? cffBytes : new Uint8Array(cffBytes);
  const out = src.slice();

  try {
    // CFF2 or unknown major: leave untouched for safety.
    if (out.length < 4 || out[0] !== 1) return out;

    const hdrSize = out[2];
    const nameIdx = cffReadIndex(out, hdrSize);
    const topDictIdx = cffReadIndex(out, nameIdx.nextOff);
    if (!topDictIdx.count) return out;

    const topStart = topDictIdx.dataStart + topDictIdx.offsets[0] - 1;
    const topEnd = topDictIdx.dataStart + topDictIdx.offsets[1] - 1;
    if (topStart < 0 || topEnd > out.length || topEnd <= topStart) return out;
    const topDictBytes = out.slice(topStart, topEnd);
    const topDictEntries = cffReadDictEntries(topDictBytes, 0, topDictBytes.length);

    let csOff = 0;
    for (const e of topDictEntries) {
      if (e.operator === 17) {
        csOff = e.ops[0] | 0;
        break;
      }
    }
    if (csOff <= 0 || csOff >= out.length) return out;

    const csIdx = cffReadIndex(out, csOff);
    const glyphCount = csIdx.count;
    if (!glyphCount) return out;

    // Preserve GID numbering: blank removed glyph charstrings in place.
    // This keeps GSUB/GPOS/kern/FDSelect offsets valid for all CFF variants.
    const keep = new Set([0]);
    for (const gid of keepIds) {
      if (Number.isInteger(gid) && gid >= 0 && gid < glyphCount) keep.add(gid);
    }

    for (let gid = 1; gid < glyphCount; gid++) {
      if (keep.has(gid)) continue;
      const start = csIdx.dataStart + csIdx.offsets[gid] - 1;
      const end = csIdx.dataStart + csIdx.offsets[gid + 1] - 1;
      const len = end - start;
      if (len <= 0 || start < 0 || end > out.length) continue;
      out[start] = 14; // endchar
      for (let i = 1; i < len; i++) out[start + i] = 139; // harmless padding
    }
  } catch (err) {
    console.warn('CFF safe subset fallback: returning original CFF data', err);
    return src.slice();
  }

  return out;
}

function rebuildOTF(buffer, ttf, keepIds) {
  const cffTableInfo = ttf.tables['CFF '];
  const cffBytes = new Uint8Array(buffer, cffTableInfo.offset, cffTableInfo.length);
  const numOrigGlyphs = state.cffFont.glyphCount;

  const keep = new Set([0]);
  for (const id of keepIds) {
    if (Number.isInteger(id) && id > 0 && id < numOrigGlyphs) keep.add(id);
  }

  const newCffBytes = rebuildCFFTable(cffBytes, keep);
  const cmapKeep = new Set();
  for (const gid of keep) {
    if (gid >= 0 && gid < ttf.numGlyphs) cmapKeep.add(gid);
  }
  const newCmap = buildCmapTable(ttf, cmapKeep);
  const headData = patchTable(ttf, buffer, 'head', d => { new DataView(d.buffer).setUint32(8, 0, false); return d; });

  const tables = {};
  for (const [tag, info] of Object.entries(ttf.tables)) {
    if (tag === 'glyf' || tag === 'loca') continue;
    tables[tag] = new Uint8Array(buffer, info.offset, info.length);
  }
  Object.assign(tables, {
    'CFF ': newCffBytes,
    cmap: newCmap,
    head: headData
  });

  return assembleFontFile(tables, true);
}

function rebuildRawCFF(buffer, keepIds) {
  const bytes = new Uint8Array(buffer);
  const numOrig = state.cffFont.glyphCount;
  const filtered = new Set([0]);
  for (const id of keepIds) {
    if (Number.isInteger(id) && id > 0 && id < numOrig) filtered.add(id);
  }
  return rebuildCFFTable(bytes, filtered);
}

// ═══════════════════════════════════════════════════════════════════
// TYPE1 REBUILDER
// ═══════════════════════════════════════════════════════════════════

function charStringEncrypt(plainBytes, lenIV) {
  const all = new Uint8Array(lenIV + plainBytes.length);
  all.set(plainBytes, lenIV); // seed bytes stay 0
  let r = 4330;
  const out = new Uint8Array(all.length);
  for (let i = 0; i < all.length; i++) {
    const c = (all[i] ^ (r >> 8)) & 0xFF;
    out[i] = c;
    r = ((c + r) * 52845 + 22719) & 0xFFFF;
  }
  return out;
}

function eexecEncrypt(plainBytes) {
  const all = new Uint8Array(4 + plainBytes.length);
  all.set(plainBytes, 4); // 4 zero seed bytes
  let r = 55665;
  const out = new Uint8Array(all.length);
  for (let i = 0; i < all.length; i++) {
    const c = (all[i] ^ (r >> 8)) & 0xFF;
    out[i] = c;
    r = ((c + r) * 52845 + 22719) & 0xFFFF;
  }
  return out;
}

function bytesToHexLines(bytes, charsPerLine) {
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0').toUpperCase()).join('');
  const lines = [];
  for (let i = 0; i < hex.length; i += charsPerLine) lines.push(hex.slice(i, i + charsPerLine));
  return lines.join('\n');
}

function findByteSubarray(haystack, needle, start) {
  start = start || 0;
  outer: for (let i = start; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i+j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function t1HexSectionToBytes(bytes) {
  let hex = '';
  for (const b of bytes) {
    if ((b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102))
      hex += String.fromCharCode(b);
  }
  if (hex.length & 1) hex = hex.slice(0, -1);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) out[i/2] = parseInt(hex.slice(i, i+2), 16);
  return out;
}

function t1IsHexSection(bytes) {
  let count = 0;
  for (let i = 0; i < Math.min(bytes.length, 32); i++) {
    const c = bytes[i];
    if (c === 9 || c === 10 || c === 13 || c === 32) continue;
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)) { count++; continue; }
    return false;
  }
  return count > 0;
}

function wrapPfbSegment(type, bytes) {
  const out = new Uint8Array(6 + bytes.length);
  out[0] = 0x80;
  out[1] = type & 0xFF;
  const len = bytes.length >>> 0;
  out[2] = len & 0xFF;
  out[3] = (len >>> 8) & 0xFF;
  out[4] = (len >>> 16) & 0xFF;
  out[5] = (len >>> 24) & 0xFF;
  out.set(bytes, 6);
  return out;
}

function convertPfaToPfb(pfaBytes) {
  const enc = new TextEncoder();
  const markerBytes = enc.encode('currentfile eexec');
  const markerPos = findByteSubarray(pfaBytes, markerBytes);
  if (markerPos === -1) throw new Error('No eexec marker in Type1 font');

  let eexecStart = markerPos + markerBytes.length;
  while (eexecStart < pfaBytes.length &&
         (pfaBytes[eexecStart] === 9 || pfaBytes[eexecStart] === 10 || pfaBytes[eexecStart] === 13 || pfaBytes[eexecStart] === 32))
    eexecStart++;

  const clearBytes = enc.encode('cleartomark');
  let clearPos = findByteSubarray(pfaBytes, clearBytes, eexecStart);
  if (clearPos === -1) clearPos = pfaBytes.length;

  const seg1 = pfaBytes.slice(0, eexecStart);
  const eexecSection = pfaBytes.slice(eexecStart, clearPos);
  const seg2 = t1IsHexSection(eexecSection) ? t1HexSectionToBytes(eexecSection) : eexecSection.slice();
  const seg3 = pfaBytes.slice(clearPos);

  const s1 = wrapPfbSegment(1, seg1);
  const s2 = wrapPfbSegment(2, seg2);
  const s3 = wrapPfbSegment(1, seg3);
  const end = new Uint8Array([0x80, 0x03]);

  const total = s1.length + s2.length + s3.length + end.length;
  const out = new Uint8Array(total);
  let off = 0;
  out.set(s1, off); off += s1.length;
  out.set(s2, off); off += s2.length;
  out.set(s3, off); off += s3.length;
  out.set(end, off);
  return out;
}

function rebuildType1EexecContent(decryptedBytes, type1, keepNames) {
  // Work with Latin-1 string for pattern matching (positions = byte positions)
  const text = window.bytesToLatin1(decryptedBytes);

  const csHeaderStart = text.indexOf('/CharStrings');
  if (csHeaderStart === -1) throw new Error('No /CharStrings in eexec section');

  const beginPos = text.indexOf('begin', csHeaderStart);
  if (beginPos === -1) throw new Error('No begin after /CharStrings');

  let pos = beginPos + 5;
  while (pos < text.length && /[\r\n\t ]/.test(text[pos])) pos++;

  // Scan through charstring entries (explicit lengths) to skip binary data safely
  const csRegex = /(?:dup\s+)?\/([^\s]+)\s+(\d+)\s+(?:RD|-\||\|-|-)\s/g;
  csRegex.lastIndex = pos;
  let match;
  while ((match = csRegex.exec(text)) !== null) {
    const length = parseInt(match[2]);
    pos = match.index + match[0].length + length;
    const ndMatch = /^(?:ND\b|def\b|noaccess\s+def\b|-\||\|-|\|d)\s*[\r\n]?/.exec(text.slice(pos));
    if (ndMatch) pos += ndMatch[0].length;
    csRegex.lastIndex = pos;
  }

  // pos now points at 'end' closing the CharStrings dict
  const endMatch = /^end/.exec(text.slice(pos));
  const afterCharStrings = pos + (endMatch ? endMatch[0].length : 0);

  // Build replacement CharStrings section
  const lenIV = (type1.lenIV !== undefined && type1.lenIV >= 0) ? type1.lenIV : 4;
  const enc = new TextEncoder();
  const parts = [];

  parts.push(enc.encode(`/CharStrings ${keepNames.size} dict dup begin\n`));
  for (const name of keepNames) {
    const csBytes = type1.charStrings.get(name);
    if (!csBytes) continue;
    const encrypted = charStringEncrypt(csBytes, lenIV);
    parts.push(enc.encode(`/${name} ${encrypted.length} RD `));
    parts.push(encrypted);
    parts.push(enc.encode(' ND\n'));
  }
  parts.push(enc.encode('end'));

  const before = decryptedBytes.slice(0, csHeaderStart);
  const after  = decryptedBytes.slice(afterCharStrings);
  const totalLen = before.length + parts.reduce((s, p) => s + p.length, 0) + after.length;
  const result = new Uint8Array(totalLen);
  let off = 0;
  result.set(before, off); off += before.length;
  for (const p of parts) { result.set(p, off); off += p.length; }
  result.set(after, off);
  return result;
}

function buildType1EexecFromParsed(type1, keepNames) {
  const lenIV = (type1.lenIV !== undefined && Number.isFinite(type1.lenIV)) ? type1.lenIV : 4;
  const enc = new TextEncoder();
  const parts = [];

  const encodeCs = (raw) => {
    const body = (raw instanceof Uint8Array) ? raw : new Uint8Array(0);
    return lenIV >= 0 ? charStringEncrypt(body, lenIV) : body.slice();
  };

  const subrEntries = [];
  if (type1.subrs) {
    for (const [k, v] of type1.subrs) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && v instanceof Uint8Array) {
        subrEntries.push([idx, v]);
      }
    }
    subrEntries.sort((a, b) => a[0] - b[0]);
  }

  const subrCount = subrEntries.length ? (subrEntries[subrEntries.length - 1][0] + 1) : 0;
  parts.push(enc.encode(`/lenIV ${lenIV} def\n`));
  parts.push(enc.encode('/RD {string currentfile exch readstring pop} executeonly def\n'));
  parts.push(enc.encode('/ND {noaccess def} executeonly def\n'));
  parts.push(enc.encode('/NP {noaccess put} executeonly def\n'));
  parts.push(enc.encode(`/Subrs ${subrCount} array\n`));
  for (const [idx, raw] of subrEntries) {
    const encrypted = encodeCs(raw);
    parts.push(enc.encode(`dup ${idx} ${encrypted.length} RD `));
    parts.push(encrypted);
    parts.push(enc.encode(' NP\n'));
  }

  parts.push(enc.encode(`/CharStrings ${keepNames.size} dict dup begin\n`));
  for (const name of keepNames) {
    const csBytes = type1.charStrings.get(name);
    if (!(csBytes instanceof Uint8Array)) continue;
    const encrypted = encodeCs(csBytes);
    parts.push(enc.encode(`/${name} ${encrypted.length} RD `));
    parts.push(encrypted);
    parts.push(enc.encode(' ND\n'));
  }
  parts.push(enc.encode('end\n'));

  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const result = new Uint8Array(totalLen);
  let off = 0;
  for (const p of parts) { result.set(p, off); off += p.length; }
  return result;
}

function neutralizeType1CharStringsInPlace(eexecBytes, type1, keepNames) {
  const out = eexecBytes.slice();
  const text = window.bytesToLatin1(out);
  const lenIV = (type1.lenIV !== undefined && Number.isFinite(type1.lenIV)) ? type1.lenIV : 4;
  const csRegex = /(?:dup\s+)?\/([^\s]+)\s+(\d+)\s+(?:RD|-\||\|-|-)\s/g;
  let match;
  let patchedCount = 0;

  const buildNeutralChunk = (targetLen) => {
    if (targetLen <= 0) return new Uint8Array(0);
    if (lenIV >= 0) {
      const bodyLen = Math.max(0, targetLen - lenIV);
      const body = new Uint8Array(bodyLen);
      if (bodyLen > 0) {
        body[0] = 14; // endchar
        for (let i = 1; i < bodyLen; i++) body[i] = 139;
      }
      const encrypted = charStringEncrypt(body, lenIV);
      if (encrypted.length === targetLen) return encrypted;
      if (encrypted.length > targetLen) return encrypted.slice(0, targetLen);
      const fixed = new Uint8Array(targetLen);
      fixed.set(encrypted);
      return fixed;
    }
    const plain = new Uint8Array(targetLen);
    plain[0] = 14;
    for (let i = 1; i < targetLen; i++) plain[i] = 139;
    return plain;
  };

  while ((match = csRegex.exec(text)) !== null) {
    const name = match[1];
    const length = parseInt(match[2], 10);
    if (!Number.isFinite(length) || length < 0) continue;
    const dataStart = match.index + match[0].length;
    const dataEnd = dataStart + length;
    if (dataEnd > out.length) break;

    if (keepNames.has(name)) {
      csRegex.lastIndex = dataEnd;
      continue;
    }

    const neutral = buildNeutralChunk(length);
    out.set(neutral, dataStart);
    patchedCount++;
    csRegex.lastIndex = dataEnd;
  }

  return patchedCount > 0 ? out : null;
}

function rebuildType1Font(type1, keepNames) {
  const origBytes = type1.bytes;

  const enc = new TextEncoder();
  const markerBytes = enc.encode('currentfile eexec');
  const markerPos = findByteSubarray(origBytes, markerBytes);
  if (markerPos === -1) throw new Error('No eexec marker in Type1 font');

  let eexecStart = markerPos + markerBytes.length;
  while (eexecStart < origBytes.length &&
         (origBytes[eexecStart] === 10 || origBytes[eexecStart] === 13 || origBytes[eexecStart] === 32))
    eexecStart++;

  const clearBytes = enc.encode('cleartomark');
  let clearPos = findByteSubarray(origBytes, clearBytes, eexecStart);
  if (clearPos === -1) clearPos = origBytes.length;

  const eexecSection = origBytes.slice(eexecStart, clearPos);
  const rawEexecBytes = t1IsHexSection(eexecSection) ? t1HexSectionToBytes(eexecSection) : eexecSection.slice();

  const hasCharStrings = (bytes) => {
    if (!bytes || !bytes.length) return false;
    const text = window.bytesToLatin1(bytes);
    return text.indexOf('/CharStrings') !== -1;
  };

  const decrypted = window.eexecDecryptBytes(rawEexecBytes);
  let workingEexec = null;
  if (hasCharStrings(decrypted)) {
    workingEexec = decrypted;
  } else if (hasCharStrings(rawEexecBytes)) {
    // Some Type1 fonts keep eexec body in plaintext; accept and normalize output.
    workingEexec = rawEexecBytes;
  }

  let newDecrypted;
  if (workingEexec) {
    try {
      newDecrypted = rebuildType1EexecContent(workingEexec, type1, keepNames);
    } catch (_) {
      newDecrypted = neutralizeType1CharStringsInPlace(workingEexec, type1, keepNames) || buildType1EexecFromParsed(type1, keepNames);
    }
  } else {
    const patchedDecrypted = neutralizeType1CharStringsInPlace(decrypted, type1, keepNames);
    newDecrypted = patchedDecrypted || buildType1EexecFromParsed(type1, keepNames);
  }
  const reEncrypted = eexecEncrypt(newDecrypted);
  const hexContent = bytesToHexLines(reEncrypted, 64);

  // Rewrite cleartext encoding entries so removed names map to /.notdef.
  const rewriteType1HeaderEncoding = (headerBytes) => {
    const src = window.bytesToLatin1(headerBytes);
    let changed = false;
    const patchName = (name) => (keepNames.has(name) ? name : '.notdef');

    const out = src
      .replace(/\bdup\s+(\d+)\s*\/([^\s]+)\s+put\b/g, (m, code, name) => {
        const next = patchName(name);
        if (next === name) return m;
        changed = true;
        return `dup ${code} /${next} put`;
      })
      .replace(/\bEncoding\s+(\d+)\s*\/([^\s]+)\s+put\b/g, (m, code, name) => {
        const next = patchName(name);
        if (next === name) return m;
        changed = true;
        return `Encoding ${code} /${next} put`;
      });

    return changed ? enc.encode(out) : headerBytes;
  };

  // Assemble: rewritten header + marker + new hex eexec + footer
  const headerClearBytes = origBytes.slice(0, markerPos);
  const markerPartBytes = origBytes.slice(markerPos, markerPos + markerBytes.length);
  const headerBytes = rewriteType1HeaderEncoding(headerClearBytes);
  const hexBytes    = enc.encode('\n' + hexContent + '\n');
  const footerBytes = enc.encode(
    '0000000000000000000000000000000000000000000000000000000000000000\ncleartomark\n');

  const result = new Uint8Array(headerBytes.length + markerPartBytes.length + hexBytes.length + footerBytes.length);
  let off = 0;
  result.set(headerBytes, off); off += headerBytes.length;
  result.set(markerPartBytes, off); off += markerPartBytes.length;
  result.set(hexBytes, off);    off += hexBytes.length;
  result.set(footerBytes, off);
  return result;
}

// ═══════════════════════════════════════════════════════════════════
// TTF REBUILDER
// ═══════════════════════════════════════════════════════════════════

// Does the SOURCE font carry a real Unicode cmap subtable (Unicode platform 0,
// or Windows platform 3 with encoding 1/10)? Subset PDF fonts frequently ship
// only a (1,0) Mac or (3,0) symbol cmap whose keys are content/byte codes, not
// Unicode codepoints. Treating those as a browser Unicode cmap renders the wrong
// glyphs (e.g. a space whose content code is 7 resolves through Unicode 32 to
// whatever glyph sits there). When no Unicode cmap exists, the PDF's
// ToUnicode-derived pairs are authoritative and must replace the font's cmap.
function sourceHasUnicodeCmap(ttf, buffer) {
  const info = ttf && ttf.tables && ttf.tables.cmap;
  if (!info) return false;
  try {
    const dv = new DataView(buffer, info.offset, info.length);
    const n = dv.getUint16(2, false);
    for (let i = 0; i < n; i++) {
      const plat = dv.getUint16(4 + i * 8, false);
      const enc = dv.getUint16(6 + i * 8, false);
      if (plat === 0) return true;
      if (plat === 3 && (enc === 1 || enc === 10)) return true;
    }
  } catch (_) { /* fall through */ }
  return false;
}
function rebuildTTF(buffer, keepIds, extraCmapPairs, codeToUnicode) {
  const ttf = state.ttf;
  // Preferred Unicode->GID pairs: compose the PDF's content-code -> Unicode map
  // (ToUnicode) with the embedded font's OWN code -> GID cmap. This is correct
  // even when the subset's glyph order is not sequential with code (e.g. a
  // Cyrillic subset where code 3 maps to gid 4) — unlike a /Widths-ordinal guess.
  if (codeToUnicode && typeof codeToUnicode === 'object' && typeof ttf.cmap === 'function') {
    const composed = [];
    const seen = new Set();
    for (const codeStr of Object.keys(codeToUnicode)) {
      const code = Number(codeStr);
      const cp = Number(codeToUnicode[codeStr]);
      if (!Number.isInteger(code) || !Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF) continue;
      let gid = ttf.cmap(code) || 0;
      if ((!gid || gid >= ttf.numGlyphs) && code > 0 && code < ttf.numGlyphs) gid = code; // identity fallback
      if (!gid || gid <= 0 || gid >= ttf.numGlyphs) continue;
      const key = cp + ':' + gid;
      if (seen.has(key)) continue;
      seen.add(key);
      composed.push({ cp, gid });
    }
    if (composed.length) extraCmapPairs = composed;
  }
  const boundedKeep = new Set();
  for (const gid of keepIds) {
    if (Number.isInteger(gid) && gid >= 0 && gid < ttf.numGlyphs) boundedKeep.add(gid);
  }

  // Expand keep set to include components required by retained composite glyphs.
  const expanded = expandForComposites(ttf, buffer, boundedKeep);
  expanded.add(0); // always keep .notdef

  // Build glyf while preserving original glyph IDs. Removed glyphs become empty.
  const { glyfData, glyfOffsets } = buildGlyfTablePreserveIds(ttf, buffer, expanded);

  // Determine loca format and build loca table.
  const totalGlyfSize = glyfOffsets[glyfOffsets.length - 1];
  const useShortLoca = totalGlyfSize <= 0x1FFFE; // leave headroom
  const indexToLocFormat = useShortLoca ? 0 : 1;
  const locaData = buildLocaTable(glyfOffsets, ttf.numGlyphs, indexToLocFormat);

  // Build cmap. If the font has no cmap (subset fonts stripped of cmap table),
  // use extraCmapPairs from the PDF's ToUnicode mapping if available.
  let cmapData = buildCmapTable(ttf, expanded);
  if (extraCmapPairs && Array.isArray(extraCmapPairs) && extraCmapPairs.length) {
    // Check if the built cmap has no useful pairs.
    // Minimal empty cmap: 20-byte header (2 records) + 24-byte format4 terminator = 44 bytes.
    const hasPairs = cmapData.length > 44;
    const validExtra = extraCmapPairs
      .filter(p => p && Number.isInteger(p.cp) && p.cp > 0 && p.cp <= 0x10FFFF &&
                   Number.isInteger(p.gid) && p.gid > 0 && expanded.has(p.gid))
      .map(p => ({ cp: p.cp, gid: p.gid }));
    if (!hasPairs || !sourceHasUnicodeCmap(ttf, buffer)) {
      // The font's own cmap is empty or not a real Unicode cmap (a subset
      // code->GID table): REPLACE it with the PDF's ToUnicode-derived pairs.
      // Otherwise the browser maps DOM text (Unicode) through content-code keys
      // and shows the wrong glyphs (e.g. space -> 'F').
      if (validExtra.length) {
        const pairsBMP = validExtra.filter(p => p.cp <= 0xFFFF && p.cp !== 0xFFFF);
        cmapData = buildCmapWithSubtables(buildCmap4Subtable(pairsBMP), buildCmap12Subtable(validExtra));
      }
    } else if (validExtra.length) {
      // The font HAS a Unicode cmap but subset cmaps are routinely INCOMPLETE:
      // they only map the codepoints the subsetter recorded, while the document
      // draws more glyphs via its own CID encoding (a space, a cursive 'y',
      // uppercase letters...). Every downstream consumer keys on this cmap —
      // browser faces, exportProgramCoversText, buildCIDToGIDMap — so each hole
      // becomes a base-14 fallback or a .notdef box in the SAVED pdf. MERGE:
      // fill only the codepoints the source cmap does not map at all; the
      // font's own mappings always win.
      const fills = validExtra.filter(p => !(ttf.cmap(p.cp) > 0));
      if (fills.length) {
        const merged = [];
        const seenCp = new Set();
        const maxCp = (ttf.cmapFormat === 10 || ttf.cmapFormat === 12) ? 0x10FFFF : 0xFFFF;
        for (let cp = 0x0001; cp <= maxCp; cp++) {
          if (cp >= 0xD800 && cp <= 0xDFFF) continue;
          const gid = ttf.cmap(cp);
          if (gid > 0 && expanded.has(gid)) { merged.push({ cp, gid }); seenCp.add(cp); }
        }
        for (const p of fills) {
          if (!seenCp.has(p.cp)) { merged.push(p); seenCp.add(p.cp); }
        }
        merged.sort((a, b) => a.cp - b.cp);
        const mergedBMP = merged.filter(p => p.cp <= 0xFFFF && p.cp !== 0xFFFF);
        cmapData = buildCmapWithSubtables(buildCmap4Subtable(mergedBMP), buildCmap12Subtable(merged));
      }
    }
  }

  // Patch head (indexToLocFormat, clear checkSumAdjustment).
  const headData = patchTable(ttf, buffer, 'head', (d) => {
    const dv = new DataView(d.buffer);
    dv.setInt16(50, indexToLocFormat, false);
    dv.setUint32(8, 0, false); // clear checkSumAdjustment
    return d;
  });

  // Collect all original tables, override modified ones.
  const tables = {};
  for (const [tag, info] of Object.entries(ttf.tables)) {
    tables[tag] = new Uint8Array(buffer, info.offset, info.length);
  }
  Object.assign(tables, {
    glyf: glyfData,
    loca: locaData,
    cmap: cmapData,
    head: headData
  });

  // Add OS/2 and post tables if missing (required by browsers for FontFace API)
  if (!tables['OS/2']) {
    // Build metrics from hmtx table for OS/2
    const metrics = [];
    if (ttf.hmtx && ttf.hmtx.length) {
      for (let i = 0; i < ttf.numGlyphs; i++) {
        const m = ttf.hmtx[i] || { advanceWidth: 0, lsb: 0 };
        metrics.push({
          advanceWidth: m.advanceWidth || 0,
          lsb: m.lsb || 0,
          rsb: 0,
          xMaxExtent: m.advanceWidth || 0
        });
      }
    }
    // Use the actual extraCmapPairs ({cp, gid} objects) for firstChar/lastChar
    const cmapPairs = (extraCmapPairs && Array.isArray(extraCmapPairs)) ? extraCmapPairs : [];
    // Get y-bounds from head table
    const headView = new DataView(tables.head.buffer, tables.head.byteOffset, tables.head.byteLength);
    const yMin = headView.getInt16(38, false); // yMin at offset 38
    const yMax = headView.getInt16(42, false); // yMax at offset 42

    tables['OS/2'] = buildOS2TableForTTF(metrics, cmapPairs, yMin, yMax);
    console.log('[KeyFont] Added missing OS/2 table to subset font');
  }

  if (!tables['post']) {
    tables['post'] = buildPostTableV3();
    console.log('[KeyFont] Added missing post table to subset font');
  }

  if (!tables['name']) {
    const familyName = (state.metadata && (state.metadata.family || state.metadata.postScript)) || 'SubsetFont';
    tables['name'] = buildNameTableMinimal(familyName, familyName);
    console.log('[KeyFont] Added missing name table to subset font');
  }

  // Assemble font file.
  return assembleFontFile(tables, false);
}

function expandForComposites(ttf, buffer, keepIds) {
  const expanded = new Set(keepIds);
  const ARG_WORDS = 0x0001, MORE = 0x0020;
  const WE_HAVE_SCALE = 0x0008, WE_HAVE_XY_SCALE = 0x0040, WE_HAVE_2x2 = 0x0080;
  let changed;
  do {
    changed = false;
    for (const gid of [...expanded]) {
      const { offset, length } = ttf.glyphRange(gid);
      if (!length) continue;
      const dv = new DataView(buffer, offset, length);
      if (dv.getInt16(0, false) >= 0) continue; // simple glyph
      let o = 10;
      let flags;
      do {
        flags = dv.getUint16(o, false); o += 2;
        const compGID = dv.getUint16(o, false); o += 2;
        if (!expanded.has(compGID)) { expanded.add(compGID); changed = true; }
        o += (flags & ARG_WORDS) ? 4 : 2;
        if (flags & WE_HAVE_SCALE) o += 2;
        else if (flags & WE_HAVE_XY_SCALE) o += 4;
        else if (flags & WE_HAVE_2x2) o += 8;
      } while (flags & MORE);
    }
  } while (changed);
  return expanded;
}

function buildGlyfTablePreserveIds(ttf, buffer, keepSet) {
  const parts = [];
  const glyfOffsets = [0];
  let totalSize = 0;

  for (let gid = 0; gid < ttf.numGlyphs; gid++) {
    if (!keepSet.has(gid)) {
      parts.push(null);
      glyfOffsets.push(totalSize);
      continue;
    }

    const { offset, length } = ttf.glyphRange(gid);
    if (!length) {
      parts.push(null);
      glyfOffsets.push(totalSize);
      continue;
    }

    const glyphBytes = new Uint8Array(buffer, offset, length);
    const padded = (glyphBytes.length + 3) & ~3;
    parts.push({ data: glyphBytes, size: padded });
    totalSize += padded;
    glyfOffsets.push(totalSize);
  }

  const glyfData = new Uint8Array(totalSize);
  let off = 0;
  for (const part of parts) {
    if (part) { glyfData.set(part.data, off); off += part.size; }
  }

  return { glyfData, glyfOffsets };
}

function buildLocaTable(offsets, numGlyphs, indexToLocFormat) {
  const count = numGlyphs + 1;
  if (indexToLocFormat === 0) {
    const data = new Uint8Array(count * 2);
    const dv = new DataView(data.buffer);
    for (let i = 0; i < count; i++) dv.setUint16(i * 2, offsets[i] / 2, false);
    return data;
  } else {
    const data = new Uint8Array(count * 4);
    const dv = new DataView(data.buffer);
    for (let i = 0; i < count; i++) dv.setUint32(i * 4, offsets[i], false);
    return data;
  }
}

function buildHmtxTable(ttf, sorted) {
  const data = new Uint8Array(sorted.length * 4);
  const dv = new DataView(data.buffer);
  for (let i = 0; i < sorted.length; i++) {
    const m = ttf.hmtx[sorted[i]] || { advanceWidth: 0, lsb: 0 };
    dv.setUint16(i * 4, m.advanceWidth, false);
    dv.setInt16(i * 4 + 2, m.lsb, false);
  }
  return data;
}

function buildCmapTable(ttf, keepSet) {
  const pairsAll = [];
  const pairsBMP = [];
  // Cap the probe at the BMP unless the source cmap is a supplementary-plane
  // format (10/12). Formats 0/4/6 cannot map past 0xFFFF, so scanning the full
  // 0x10FFFF range for them probed ~1M dead codepoints per font (a dominant
  // edit-mode-entry cost). Lossless for BMP fonts; astral fonts still scan all.
  const maxCp = (ttf.cmapFormat === 10 || ttf.cmapFormat === 12) ? 0x10FFFF : 0xFFFF;
  for (let cp = 0x0001; cp <= maxCp; cp++) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue; // surrogate range
    const gid = ttf.cmap(cp);
    if (gid > 0 && keepSet.has(gid)) {
      const pair = { cp, gid };
      pairsAll.push(pair);
      if (cp <= 0xFFFF && cp !== 0xFFFF) pairsBMP.push(pair);
    }
  }

  const format4 = buildCmap4Subtable(pairsBMP);
  const format12 = buildCmap12Subtable(pairsAll);
  return buildCmapWithSubtables(format4, format12);
}

function buildCmapWithSubtables(format4, format12) {
  // OTS requires cmap subtables sorted by (platformID, encodingID).
  // Check if format12 has any groups (groupCount at byte 12).
  const dv12 = new DataView(format12.buffer, format12.byteOffset, format12.byteLength);
  const hasFormat12Groups = format12.length > 16 && dv12.getUint32(12, false) > 0;

  if (!hasFormat12Groups) {
    // Only emit 2 subtables (format 4 only) — OTS rejects format 12 with 0 groups.
    const numTables = 2;
    const headerSize = 4 + numTables * 8;
    const totalSize = headerSize + format4.length;
    const data = new Uint8Array(totalSize);
    const dv = new DataView(data.buffer);
    dv.setUint16(0, 0, false); // version
    dv.setUint16(2, numTables, false);
    // Unicode platform BMP (format 4) — platformID=0 before 3 per OTS requirement
    dv.setUint16(4, 0, false);   // platformID
    dv.setUint16(6, 3, false);   // encodingID
    dv.setUint32(8, headerSize, false);
    // Windows BMP Unicode (format 4)
    dv.setUint16(12, 3, false);  // platformID
    dv.setUint16(14, 1, false);  // encodingID
    dv.setUint32(16, headerSize, false);
    data.set(format4, headerSize);
    return data;
  }

  const numTables = 4;
  const headerSize = 4 + numTables * 8;
  const totalSize = headerSize + format4.length + format12.length;
  const data = new Uint8Array(totalSize);
  const dv = new DataView(data.buffer);

  dv.setUint16(0, 0, false); // version
  dv.setUint16(2, numTables, false);

  // Subtables must be ordered by (platformID, encodingID) per OTS/spec.
  // Unicode platform BMP (format 4) - platformID=0, encodingID=3
  dv.setUint16(4, 0, false);   // platformID
  dv.setUint16(6, 3, false);   // encodingID
  dv.setUint32(8, headerSize, false);

  // Unicode platform full repertoire (format 12) - platformID=0, encodingID=4
  dv.setUint16(12, 0, false);  // platformID
  dv.setUint16(14, 4, false);  // encodingID
  dv.setUint32(16, headerSize + format4.length, false);

  // Windows BMP Unicode (format 4) - platformID=3, encodingID=1
  dv.setUint16(20, 3, false);  // platformID
  dv.setUint16(22, 1, false);  // encodingID
  dv.setUint32(24, headerSize, false);

  // Windows UCS-4 (format 12) - platformID=3, encodingID=10
  dv.setUint16(28, 3, false);  // platformID
  dv.setUint16(30, 10, false); // encodingID
  dv.setUint32(32, headerSize + format4.length, false);

  data.set(format4, headerSize);
  data.set(format12, headerSize + format4.length);
  return data;
}

function buildMinimalCmap4Subtable() {
  // Single terminator segment (maps 0xFFFF to glyph 0).
  const data = new Uint8Array(24);
  const dv = new DataView(data.buffer);
  dv.setUint16(0, 4, false);   // format
  dv.setUint16(2, 24, false);  // length
  dv.setUint16(4, 0, false);   // language
  dv.setUint16(6, 2, false);   // segCountX2
  dv.setUint16(8, 2, false);   // searchRange
  dv.setUint16(10, 0, false);  // entrySelector
  dv.setUint16(12, 0, false);  // rangeShift
  dv.setUint16(14, 0xFFFF, false); // endCount[0]
  dv.setUint16(16, 0, false);      // reservedPad
  dv.setUint16(18, 0xFFFF, false); // startCount[0]
  dv.setInt16(20, 1, false);       // idDelta[0]
  dv.setUint16(22, 0, false);      // idRangeOffset[0]
  return data;
}

function buildCmap4Subtable(pairs) {
  if (!pairs.length) return buildMinimalCmap4Subtable();

  pairs.sort((a, b) => a.cp - b.cp);

  // Group into segments of consecutive codepoints
  const segments = []; // {start, end, gids}
  let i = 0;
  while (i < pairs.length) {
    const start = pairs[i].cp;
    let end = start;
    const gids = [pairs[i].gid];
    let j = i + 1;
    while (j < pairs.length && pairs[j].cp === end + 1) {
      end = pairs[j].cp;
      gids.push(pairs[j].gid);
      j++;
    }
    segments.push({ start, end, gids });
    i = j;
  }
  // Terminator segment
  segments.push({ start: 0xFFFF, end: 0xFFFF, gids: [] });

  if (segments.length > 0x7FFF) return buildMinimalCmap4Subtable();

  const segCount = segments.length;
  const maxPow2 = segCount > 0 ? Math.floor(Math.log2(segCount)) : 0;
  const searchRange = (1 << maxPow2) * 2;
  const entrySelector = maxPow2;
  const rangeShift = segCount * 2 - searchRange;

  // Layout in subtable (offset from subtable start = 0):
  // header: 14 bytes (format+length+language+segCountX2+searchRange+entrySelector+rangeShift)
  // endCount[segCount]: segCount*2 bytes
  // reservedPad: 2 bytes
  // startCount[segCount]: segCount*2 bytes
  // idDelta[segCount]: segCount*2 bytes
  // idRangeOffset[segCount]: segCount*2 bytes
  // glyphIdArray[totalGlyphs]: totalGlyphs*2 bytes

  const idRangeOffsetStart = 14 + segCount * 2 + 2 + segCount * 2 + segCount * 2; // from subtable start
  const glyphIdArrayStart = idRangeOffsetStart + segCount * 2;

  // For each non-terminator segment, compute its offset into glyphIdArray
  const gidOffsets = []; // in entries (not bytes) from start of glyphIdArray
  let totalGlyphs = 0;
  for (const seg of segments) {
    gidOffsets.push(totalGlyphs);
    totalGlyphs += seg.gids.length;
  }

  const subtableSize = glyphIdArrayStart + totalGlyphs * 2;
  if (subtableSize > 0xFFFF) return buildMinimalCmap4Subtable();

  const data = new Uint8Array(subtableSize);
  const dv = new DataView(data.buffer);

  let off = 0;
  dv.setUint16(off, 4, false); off += 2; // format
  dv.setUint16(off, subtableSize, false); off += 2; // length
  dv.setUint16(off, 0, false); off += 2; // language
  dv.setUint16(off, segCount * 2, false); off += 2; // segCountX2
  dv.setUint16(off, searchRange, false); off += 2;
  dv.setUint16(off, entrySelector, false); off += 2;
  dv.setUint16(off, rangeShift, false); off += 2;

  // endCount array
  for (const seg of segments) { dv.setUint16(off, seg.end, false); off += 2; }
  dv.setUint16(off, 0, false); off += 2; // reservedPad

  // startCount array
  for (const seg of segments) { dv.setUint16(off, seg.start, false); off += 2; }

  // idDelta array (0 for real segments since we use glyph array; 1 for terminator)
  for (let k = 0; k < segCount - 1; k++) { dv.setInt16(off, 0, false); off += 2; }
  dv.setInt16(off, 1, false); off += 2; // terminator delta → glyph 0

  // idRangeOffset array
  // off is now at the start of idRangeOffset[0] in the data array
  for (let k = 0; k < segCount; k++) {
    const seg = segments[k];
    if (!seg.gids.length) {
      // Terminator: idRangeOffset = 0
      dv.setUint16(off, 0, false);
    } else {
      // iro[k] = address of glyphIdArray[gidOffsets[k]] relative to &iro[k]
      const myPos = off; // absolute position of iro[k] in data
      const glyphArrayPos = glyphIdArrayStart + gidOffsets[k] * 2;
      dv.setUint16(off, glyphArrayPos - myPos, false);
    }
    off += 2;
  }

  // glyphIdArray
  for (let k = 0; k < segCount; k++) {
    for (const gid of segments[k].gids) {
      dv.setUint16(off, gid, false);
      off += 2;
    }
  }

  return data;
}

function buildCmap12Subtable(pairs) {
  pairs.sort((a, b) => a.cp - b.cp);

  const groups = [];
  let i = 0;
  while (i < pairs.length) {
    const startCp = pairs[i].cp;
    const startGid = pairs[i].gid;
    let endCp = startCp;
    i++;
    while (i < pairs.length) {
      const next = pairs[i];
      const expectedCp = endCp + 1;
      const expectedGid = startGid + (next.cp - startCp);
      if (next.cp !== expectedCp || next.gid !== expectedGid) break;
      endCp = next.cp;
      i++;
    }
    groups.push({ startCp, endCp, startGid });
  }

  const data = new Uint8Array(16 + groups.length * 12);
  const dv = new DataView(data.buffer);
  dv.setUint16(0, 12, false); // format
  dv.setUint16(2, 0, false);  // reserved
  dv.setUint32(4, data.length, false);
  dv.setUint32(8, 0, false);  // language
  dv.setUint32(12, groups.length, false);
  let off = 16;
  for (const g of groups) {
    dv.setUint32(off, g.startCp >>> 0, false); off += 4;
    dv.setUint32(off, g.endCp >>> 0, false); off += 4;
    dv.setUint32(off, g.startGid >>> 0, false); off += 4;
  }
  return data;
}

function patchTable(ttf, buffer, tag, patchFn) {
  const info = ttf.tables[tag];
  if (!info) return new Uint8Array(0);
  const copy = new Uint8Array(buffer, info.offset, info.length).slice();
  return patchFn(copy);
}

function buildMinimalPost(ttf, buffer) {
  // Format 3.0: no PostScript glyph name information
  const orig = ttf.tables['post'];
  const post = new Uint8Array(32);
  const dv = new DataView(post.buffer);
  dv.setUint32(0, 0x00030000, false); // format 3.0
  if (orig && orig.length >= 32) {
    // Copy italic angle, underline position/thickness, isFixedPitch from original
    const origData = new Uint8Array(buffer, orig.offset, Math.min(orig.length, 32));
    post.set(origData.subarray(4, 32), 4);
  }
  return post;
}

function calcChecksum(data) {
  const n4 = Math.floor(data.length / 4);
  let sum = 0;
  for (let i = 0; i < n4; i++) {
    const v = ((data[i*4] << 24) | (data[i*4+1] << 16) | (data[i*4+2] << 8) | data[i*4+3]) >>> 0;
    sum = (sum + v) >>> 0;
  }
  const rem = data.length % 4;
  if (rem) {
    let v = 0;
    for (let i = 0; i < rem; i++) v |= data[data.length - rem + i] << (24 - i * 8);
    sum = (sum + (v >>> 0)) >>> 0;
  }
  return sum;
}

function assembleFontFile(tables, isCFF) {
  const tagList = Object.keys(tables).sort();
  const numTables = tagList.length;

  const maxPow2 = Math.floor(Math.log2(numTables));
  const searchRange = (1 << maxPow2) * 16;
  const entrySelector = maxPow2;
  const rangeShift = numTables * 16 - searchRange;

  // Calculate total size and positions
  let offset = 12 + numTables * 16; // OffsetTable + directory
  const positions = {};
  const paddedTables = {};

  for (const tag of tagList) {
    const orig = tables[tag];
    positions[tag] = offset;
    const padded = new Uint8Array((orig.length + 3) & ~3);
    padded.set(orig);
    paddedTables[tag] = padded;
    offset += padded.length;
  }

  const result = new Uint8Array(offset);
  const dv = new DataView(result.buffer);

  // OffsetTable
  const sfVersion = isCFF ? 0x4F54544F : 0x00010000;
  dv.setUint32(0, sfVersion, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, searchRange, false);
  dv.setUint16(8, entrySelector, false);
  dv.setUint16(10, rangeShift, false);

  // Table directory + data
  for (let i = 0; i < numTables; i++) {
    const tag = tagList[i];
    const data = paddedTables[tag];
    const pos = positions[tag];
    const entryOff = 12 + i * 16;

    // Tag (4 bytes, space-padded)
    for (let j = 0; j < 4; j++) result[entryOff + j] = tag.charCodeAt(j) || 0x20;

    // Checksum (of padded data, using original length for correctness)
    dv.setUint32(entryOff + 4, calcChecksum(data), false);
    dv.setUint32(entryOff + 8, pos, false);
    dv.setUint32(entryOff + 12, tables[tag].length, false); // original unpadded length

    result.set(data, pos);
  }

  // Set head.checkSumAdjustment
  if (tables['head'] && positions['head'] != null) {
    const headPos = positions['head'];
    dv.setUint32(headPos + 8, 0, false); // clear first
    // Sum entire file
    let fileSum = 0;
    const n4 = Math.floor(result.length / 4);
    for (let i = 0; i < n4; i++) fileSum = (fileSum + dv.getUint32(i * 4, false)) >>> 0;
    const rem = result.length % 4;
    if (rem) {
      let v = 0;
      for (let i = 0; i < rem; i++) v |= result[n4 * 4 + i] << (24 - i * 8);
      fileSum = (fileSum + (v >>> 0)) >>> 0;
    }
    dv.setUint32(headPos + 8, (0xB1B0AFBA - fileSum) >>> 0, false);
  }

  return result;
}
