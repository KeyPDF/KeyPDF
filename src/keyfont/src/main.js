'use strict';

// Show error toast
function showError(message = 'Oops, something went wrong', autoDismiss = false) {
  const toast = document.getElementById('error-toast');
  if (!toast) return; // Skip if error toast doesn't exist

  const messageEl = document.getElementById('error-toast-message');

  // Conversion pages have simple error-toast div, main app has error-toast-message child
  if (messageEl) {
    messageEl.textContent = message;
  } else {
    // Fallback for simple error toast (conversion pages)
    toast.textContent = message;
  }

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
function findEmbeddedType1Start(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) return -1;
  const sampleLen = Math.min(bytes.length, 8192);
  const head = new TextDecoder('latin1', { fatal: false }).decode(bytes.subarray(0, sampleLen));
  const markers = [
    '%!PS-AdobeFont-',
    '%!FontType1-',
    '%!PS-Adobe-3.0 Resource-Font'
  ];
  let best = -1;
  for (const marker of markers) {
    const idx = head.indexOf(marker);
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}
function extractType1FromAppleDouble(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 26) return null;
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, false) !== 0x00051607) return null;
    const entryCount = dv.getUint16(24, false);
    if (26 + entryCount * 12 > bytes.length) return null;

    let resourceFork = null;
    for (let i = 0; i < entryCount; i++) {
      const entryOffset = 26 + i * 12;
      const entryId = dv.getUint32(entryOffset, false);
      const offset = dv.getUint32(entryOffset + 4, false);
      const length = dv.getUint32(entryOffset + 8, false);
      if (entryId === 2 && offset + length <= bytes.length) {
        resourceFork = bytes.subarray(offset, offset + length);
        break;
      }
    }
    if (!resourceFork || resourceFork.length < 16) return null;

    const rv = new DataView(resourceFork.buffer, resourceFork.byteOffset, resourceFork.byteLength);
    const dataOffset = rv.getUint32(0, false);
    const mapOffset = rv.getUint32(4, false);
    if (dataOffset >= resourceFork.length || mapOffset >= resourceFork.length) return null;

    const typeListOffset = mapOffset + rv.getUint16(mapOffset + 24, false);
    if (typeListOffset + 2 > resourceFork.length) return null;
    const typeCount = rv.getUint16(typeListOffset, false) + 1;
    const postResources = [];

    for (let i = 0; i < typeCount; i++) {
      const typeEntryOffset = typeListOffset + 2 + i * 8;
      if (typeEntryOffset + 8 > resourceFork.length) return null;
      const type = bytesToLatin1(resourceFork.subarray(typeEntryOffset, typeEntryOffset + 4));
      if (type !== 'POST') continue;
      const resourceCount = rv.getUint16(typeEntryOffset + 4, false) + 1;
      const refListOffset = typeListOffset + rv.getUint16(typeEntryOffset + 6, false);
      for (let j = 0; j < resourceCount; j++) {
        const refOffset = refListOffset + j * 12;
        if (refOffset + 12 > resourceFork.length) return null;
        const id = rv.getInt16(refOffset, false);
        const attrsAndDataOffset = rv.getUint32(refOffset + 4, false);
        const dataRelOffset = attrsAndDataOffset & 0x00FFFFFF;
        const dataPos = dataOffset + dataRelOffset;
        if (dataPos + 4 > resourceFork.length) return null;
        const dataLength = rv.getUint32(dataPos, false);
        const payloadStart = dataPos + 4;
        const payloadEnd = payloadStart + dataLength;
        if (payloadEnd > resourceFork.length || dataLength < 2) return null;
        postResources.push({
          id,
          data: resourceFork.subarray(payloadStart, payloadEnd)
        });
      }
    }

    if (!postResources.length) return null;
    postResources.sort((a, b) => a.id - b.id);

    const chunks = [];
    for (const { data } of postResources) {
      const kind = (data[0] << 8) | data[1];
      if (kind === 0x0500) continue;
      chunks.push(data.subarray(2));
    }
    if (!chunks.length) return null;

    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
      merged.set(chunk, pos);
      pos += chunk.length;
    }

    const embeddedStart = findEmbeddedType1Start(merged);
    if (embeddedStart > 0) return merged.slice(embeddedStart);
    return embeddedStart === 0 ? merged : null;
  } catch (_) {
    return null;
  }
}
window.normalizeType1Bytes = function(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 6) return bytes;
  if (bytes[0] !== 0x80 || bytes[1] < 1 || bytes[1] > 3) {
    const appleDoubleType1 = extractType1FromAppleDouble(bytes);
    if (appleDoubleType1) return appleDoubleType1;
    const embeddedStart = findEmbeddedType1Start(bytes);
    return embeddedStart > 0 ? bytes.slice(embeddedStart) : bytes;
  }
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

// Helper to get correct dist path (works from main app and convert/ subdirectory)
function getDistPath(filename) {
  // Check if we're in a subdirectory by looking at current page path
  const isInSubdir = window.location.pathname.includes('/convert/');
  return isInSubdir ? `../dist/${filename}` : `dist/${filename}`;
}

let fontEditorWoff2Module = null;
let fontEditorWoff2InitPromise = null;

// WOFF2 is the one conversion path where we intentionally prefer a
// third-party codec over custom encode/decode logic. The app flow here is
// custom, but the actual binary WOFF2 codec comes from fonteditor-core.
async function loadFontEditorWoff2() {
  if (fontEditorWoff2Module) return fontEditorWoff2Module;

  if (typeof require !== 'undefined') {
    try {
      const mod = require('fonteditor-core');
      await mod.woff2.init();
      fontEditorWoff2Module = {
        encode(input) {
          const out = mod.ttftowoff2(input);
          return out instanceof Uint8Array ? out : new Uint8Array(out);
        },
        decode(input) {
          const out = mod.woff2tottf(input);
          return out instanceof Uint8Array ? out : new Uint8Array(out);
        }
      };
      return fontEditorWoff2Module;
    } catch (e) {
      // Fall back to browser bundle loading below.
    }
  }

  if (typeof window === 'undefined') {
    throw new Error('WOFF2 codec loader requires window or require()');
  }

  if (!window.KeyfontFontEditorWoff2) {
    throw new Error('Inline fonteditor WOFF2 codec is unavailable');
  }

  if (!fontEditorWoff2InitPromise) {
    fontEditorWoff2InitPromise = window.KeyfontFontEditorWoff2.init();
  }
  await fontEditorWoff2InitPromise;
  fontEditorWoff2Module = window.KeyfontFontEditorWoff2;
  return fontEditorWoff2Module;
}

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
    script.src = getDistPath('fflate.js');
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

// Dynamically load Brotli helpers only if needed
let brotliDecodeLoaded = false;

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
    script.src = getDistPath('brotli.js');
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
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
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
  throw new Error('Legacy custom WOFF2 Brotli encoder has been removed; use the WOFF2 codec loader instead.');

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

  // Priority 2: CompressionStream (native browser API - fast)
  if (typeof CompressionStream !== 'undefined') {
    try {
      let cs;
      try { cs = new CompressionStream('br'); } catch (_) {
        cs = new CompressionStream('brotli');
      }
      const writer = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      writer.write(rawBytes);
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
      // CompressionStream failed, try JS fallback
    }
  }

  throw new Error(
    'Brotli compression not supported. Tried: Node.js zlib and CompressionStream. ' +
    'WOFF2 export should use the dedicated WOFF2 codec path.'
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

  try {
    const codec = await loadFontEditorWoff2();
    return codec.decode(bytes);
  } catch (e) {
    // Fall through to the built-in decoder if the WASM codec is unavailable.
  }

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

  try {
    const codec = await loadFontEditorWoff2();
    return codec.encode(bytes);
  } catch (e) {
    // Fall back to the built-in encoder if the WASM codec is unavailable.
  }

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
  stables.sort((a, b) => woff2_tagToU32(a.tag) - woff2_tagToU32(b.tag));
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
  wo = woff2_storeU32(out, wo, bytes.length); // totalSfntSize must match the original SFNT size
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
  if (e === 'svg') return 'svg';
  if (bytes && bytes.length >= 4) {
    const appleDoubleType1 = extractType1FromAppleDouble(bytes);
    if (appleDoubleType1) return 'pfa';
    const sig = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    const sampleLen = Math.min(8192, bytes.length);
    const head = new TextDecoder('latin1', { fatal: false }).decode(bytes.subarray(0, sampleLen));
    if (sig === 0x774F4646) return 'woff';   // wOFF
    if (sig === 0x774F4632) return 'woff2';  // wOF2
    if (sig === 0x00010000) return 'ttf';    // TrueType
    if (sig === 0x4F54544F) return 'otf';    // OTTO (OTF with CFF)
    // PFB: 0x80 marker + segment type 1-3
    if (bytes[0] === 0x80 && bytes[1] >= 1 && bytes[1] <= 3) return 'pfb';
    // CFF: major=1, minor=0, headerSize>=1, offsetSize 1-4
    if (bytes[0] === 1 && bytes[1] === 0 && bytes[2] >= 1 && bytes[3] >= 1 && bytes[3] <= 4) return 'cff';
    // PFA or PS-wrapped CFF: starts with %! (PostScript header)
    if (bytes[0] === 0x25 && bytes[1] === 0x21) {
      // Check for PS-wrapped CFF (Resource-FontSet with StartData)
      if (head.includes('StartData') || head.includes('Resource-FontSet')) return 'cff';
      return 'pfa';
    }
    const embeddedType1Start = findEmbeddedType1Start(bytes);
    if (embeddedType1Start > 0) {
      const embeddedHead = head.slice(embeddedType1Start);
      if (embeddedHead.includes('StartData') || embeddedHead.includes('Resource-FontSet')) return 'cff';
      return 'pfa';
    }
    if (/<svg[\s>]|<font[\s>]|<font-face[\s>]|<glyph[\s>]/i.test(head)) return 'svg';
  }
  return e;
}

// ═══════════════════════════════════════════════════════════════════
// STATE

// Shared backend export helpers used by MiniConverter and the main UI bundle.
function getGlyphNameFromUnicode(unicode) {
  if (unicode == null) return null;
  const ch = String.fromCodePoint(unicode);
  if (window.guessGlyphNameFromChar) return window.guessGlyphNameFromChar(ch);
  return null;
}

// ═══════════════════════════════════════════════════════════════════
// METADATA EXTRACTION

window.supportsWoff2Export = window.supportsWoff2Export || function supportsWoff2Export() {
  return true;
};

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

    const loopStart = p0.on ? 1 : 0;
    const loopEnd = p0.on ? n : n - 1;
    for (let i = loopStart; i <= loopEnd; i++) {
      const cur = pts[(si + i) % n];
      const prv = pts[(si + i - 1 + n) % n];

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

  // All coordinates rounded to integer independently, deltas computed
  // in integer space to prevent accumulated rounding drift.
  let ax = 0, ay = 0; // current integer position
  let spx = 0, spy = 0; // subpath start (integer)
  let started = false;
  const segments = path || [];
  const firstMove = segments.find(s => s.cmd === 'M');
  if (firstMove) {
    const ix = Math.round(firstMove.x), iy = Math.round(firstMove.y);
    const dx = ix - ax, dy = iy - ay;
    pushNum(dx); pushNum(dy);
    pushOp(21); // rmoveto
    ax = ix; ay = iy;
    spx = ax; spy = ay;
    started = true;
  }

  for (const s of segments) {
    if (s.cmd === 'M') {
      if (!started) continue;
      const ix = Math.round(s.x), iy = Math.round(s.y);
      const dx = ix - ax, dy = iy - ay;
      if (dx !== 0 || dy !== 0) {
        pushNum(dx); pushNum(dy); pushOp(21); // rmoveto
        ax = ix; ay = iy;
      }
      spx = ax; spy = ay;
    } else if (s.cmd === 'L') {
      const ix = Math.round(s.x), iy = Math.round(s.y);
      const dx = ix - ax, dy = iy - ay;
      if (dx !== 0 || dy !== 0) {
        pushNum(dx); pushNum(dy); pushOp(5); // rlineto
        ax = ix; ay = iy;
      }
    } else if (s.cmd === 'C') {
      const ix1 = Math.round(s.x1), iy1 = Math.round(s.y1);
      const ix2 = Math.round(s.x2), iy2 = Math.round(s.y2);
      const ix3 = Math.round(s.x3), iy3 = Math.round(s.y3);
      pushNum(ix1 - ax); pushNum(iy1 - ay);
      pushNum(ix2 - ix1); pushNum(iy2 - iy1);
      pushNum(ix3 - ix2); pushNum(iy3 - iy2);
      pushOp(8); // rrcurveto
      ax = ix3; ay = iy3;
    } else if (s.cmd === 'Z') {
      const cdx = spx - ax, cdy = spy - ay;
      if (cdx !== 0 || cdy !== 0) {
        pushNum(cdx); pushNum(cdy); pushOp(5); // rlineto
        ax = spx; ay = spy;
      }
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

function buildGlyphRecordsFromKeepIds(keepIds) {
  const sourceUnits = (state.ttf && state.ttf.unitsPerEm) ||
    (state.type1Font && state.type1Font.unitsPerEm) ||
    (state.cffFont && state.cffFont.unitsPerEm) ||
    (state.svgFont && state.svgFont.unitsPerEm) || 1000;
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
    } else if (state.fontType === 'svg') {
      const svgGlyph = state.svgFont && state.svgFont.glyphs ? state.svgFont.glyphs[g.id] : null;
      adv = svgGlyph && Number.isFinite(svgGlyph.advanceWidth) ? svgGlyph.advanceWidth : 0;
      path = svgGlyph && Array.isArray(svgGlyph.path)
        ? svgGlyph.path.map(seg => window.SVGFontUtils && window.SVGFontUtils.cloneSegment ? window.SVGFontUtils.cloneSegment(seg) : ({ ...seg }))
        : [];
    }

    const scaledPath = scaleCubicPath(path, scale);
    const scaledAdv = Math.round((adv || 0) * scale);

    const isNotdef = g.id === 0 || g.name === '.notdef' || records.length === 0;
    const glyphName = isNotdef ? '.notdef' : ensureUnique(g.name || `g${g.id}`);
    if (glyphName === '.notdef') hasNotdef = true;
    records.push({ name: glyphName, unicode: g.unicode, path: scaledPath, advanceWidth: scaledAdv });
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

function pdfCodeFromGlyphRecord(record) {
  const cp = Number(record && record.unicode);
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
    if (Number.isInteger(mappedCp)) return pdfCodeFromGlyphRecord({ unicode: mappedCp });
  }
  return null;
}

function applyPdfMetricsToGlyphRecords(records, pdfMetrics) {
  if (!Array.isArray(records) || !pdfMetrics || !pdfMetrics.widths) return records;
  const firstChar = Number.isFinite(Number(pdfMetrics.firstChar)) ? Number(pdfMetrics.firstChar) : null;
  let changed = 0;
  for (const record of records) {
    if (!record || record.name === '.notdef') continue;
    const code = pdfCodeFromGlyphRecord(record);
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

function buildLocaTable(offsets, numGlyphs, indexToLocFormat) {
  const count = numGlyphs + 1;
  if (indexToLocFormat === 0) {
    const out = new Uint8Array(count * 2);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < count; i++) dv.setUint16(i * 2, offsets[i] / 2, false);
    return out;
  }

  const out = new Uint8Array(count * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < count; i++) dv.setUint32(i * 4, offsets[i], false);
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

function buildCmapWithSubtables(format4, format12) {
  const records = [
    { platform: 0, encoding: 3, data: format4 },
    { platform: 3, encoding: 1, data: format4 }
  ];
  if (format12 && format12.length) {
    records.push(
      { platform: 0, encoding: 4, data: format12 },
      { platform: 3, encoding: 10, data: format12 }
    );
  }
  records.sort((a, b) => (a.platform - b.platform) || (a.encoding - b.encoding));

  const uniqueSubtables = [];
  const offsets = new Map();
  for (const record of records) {
    if (!offsets.has(record.data)) {
      offsets.set(record.data, uniqueSubtables.reduce((sum, data) => sum + data.length, 0));
      uniqueSubtables.push(record.data);
    }
  }

  const numTables = records.length;
  const headerSize = 4 + numTables * 8;
  const totalSize = headerSize + uniqueSubtables.reduce((sum, data) => sum + data.length, 0);
  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);

  dv.setUint16(0, 0, false);
  dv.setUint16(2, numTables, false);

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const off = 4 + i * 8;
    dv.setUint16(off, record.platform, false);
    dv.setUint16(off + 2, record.encoding, false);
    dv.setUint32(off + 4, headerSize + offsets.get(record.data), false);
  }

  let tableOff = headerSize;
  for (const data of uniqueSubtables) {
    out.set(data, tableOff);
    tableOff += data.length;
  }
  return out;
}

function buildMinimalCmap4Subtable() {
  const out = new Uint8Array(24);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 4, false);
  dv.setUint16(2, 24, false);
  dv.setUint16(4, 0, false);
  dv.setUint16(6, 2, false);
  dv.setUint16(8, 2, false);
  dv.setUint16(10, 0, false);
  dv.setUint16(12, 0, false);
  dv.setUint16(14, 0xFFFF, false);
  dv.setUint16(16, 0, false);
  dv.setUint16(18, 0xFFFF, false);
  dv.setInt16(20, 1, false);
  dv.setUint16(22, 0, false);
  return out;
}

function buildCmap4Subtable(pairs) {
  if (!pairs.length) return buildMinimalCmap4Subtable();

  pairs.sort((a, b) => a.cp - b.cp);

  const segments = [];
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
  segments.push({ start: 0xFFFF, end: 0xFFFF, gids: [] });

  if (segments.length > 0x7FFF) return buildMinimalCmap4Subtable();

  const segCount = segments.length;
  const maxPow2 = segCount > 0 ? Math.floor(Math.log2(segCount)) : 0;
  const searchRange = (1 << maxPow2) * 2;
  const entrySelector = maxPow2;
  const rangeShift = segCount * 2 - searchRange;
  const idRangeOffsetStart = 14 + segCount * 2 + 2 + segCount * 2 + segCount * 2;
  const glyphIdArrayStart = idRangeOffsetStart + segCount * 2;

  const gidOffsets = [];
  let totalGlyphs = 0;
  for (const seg of segments) {
    gidOffsets.push(totalGlyphs);
    totalGlyphs += seg.gids.length;
  }

  const subtableSize = glyphIdArrayStart + totalGlyphs * 2;
  if (subtableSize > 0xFFFF) return buildMinimalCmap4Subtable();

  const out = new Uint8Array(subtableSize);
  const dv = new DataView(out.buffer);
  let off = 0;
  dv.setUint16(off, 4, false); off += 2;
  dv.setUint16(off, subtableSize, false); off += 2;
  dv.setUint16(off, 0, false); off += 2;
  dv.setUint16(off, segCount * 2, false); off += 2;
  dv.setUint16(off, searchRange, false); off += 2;
  dv.setUint16(off, entrySelector, false); off += 2;
  dv.setUint16(off, rangeShift, false); off += 2;

  for (const seg of segments) { dv.setUint16(off, seg.end, false); off += 2; }
  dv.setUint16(off, 0, false); off += 2;
  for (const seg of segments) { dv.setUint16(off, seg.start, false); off += 2; }
  for (let k = 0; k < segCount - 1; k++) { dv.setInt16(off, 0, false); off += 2; }
  dv.setInt16(off, 1, false); off += 2;

  for (let k = 0; k < segCount; k++) {
    const seg = segments[k];
    if (!seg.gids.length) {
      dv.setUint16(off, 0, false);
    } else {
      const glyphArrayPos = glyphIdArrayStart + gidOffsets[k] * 2;
      dv.setUint16(off, glyphArrayPos - off, false);
    }
    off += 2;
  }

  for (const seg of segments) {
    for (const gid of seg.gids) {
      dv.setUint16(off, gid, false);
      off += 2;
    }
  }
  return out;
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

  const out = new Uint8Array(16 + groups.length * 12);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 12, false);
  dv.setUint16(2, 0, false);
  dv.setUint32(4, out.length, false);
  dv.setUint32(8, 0, false);
  dv.setUint32(12, groups.length, false);
  let off = 16;
  for (const group of groups) {
    dv.setUint32(off, group.startCp >>> 0, false); off += 4;
    dv.setUint32(off, group.endCp >>> 0, false); off += 4;
    dv.setUint32(off, group.startGid >>> 0, false); off += 4;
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
  const format12 = pairsAll.length ? buildCmap12Subtable(pairsAll) : null;
  return buildCmapWithSubtables(format4, format12);
}

function calcChecksum(data) {
  const n4 = Math.floor(data.length / 4);
  let sum = 0;
  for (let i = 0; i < n4; i++) {
    const value = ((data[i * 4] << 24) | (data[i * 4 + 1] << 16) | (data[i * 4 + 2] << 8) | data[i * 4 + 3]) >>> 0;
    sum = (sum + value) >>> 0;
  }
  const rem = data.length % 4;
  if (rem) {
    let value = 0;
    for (let i = 0; i < rem; i++) value |= data[data.length - rem + i] << (24 - i * 8);
    sum = (sum + (value >>> 0)) >>> 0;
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

  let offset = 12 + numTables * 16;
  const positions = {};
  const paddedTables = {};
  for (const tag of tagList) {
    const original = tables[tag];
    positions[tag] = offset;
    const padded = new Uint8Array((original.length + 3) & ~3);
    padded.set(original);
    paddedTables[tag] = padded;
    offset += padded.length;
  }

  const out = new Uint8Array(offset);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, isCFF ? 0x4F54544F : 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, searchRange, false);
  dv.setUint16(8, entrySelector, false);
  dv.setUint16(10, rangeShift, false);

  for (let i = 0; i < numTables; i++) {
    const tag = tagList[i];
    const data = paddedTables[tag];
    const pos = positions[tag];
    const entryOff = 12 + i * 16;
    for (let j = 0; j < 4; j++) out[entryOff + j] = tag.charCodeAt(j) || 0x20;
    dv.setUint32(entryOff + 4, calcChecksum(data), false);
    dv.setUint32(entryOff + 8, pos, false);
    dv.setUint32(entryOff + 12, tables[tag].length, false);
    out.set(data, pos);
  }

  if (tables.head && positions.head != null) {
    const headPos = positions.head;
    dv.setUint32(headPos + 8, 0, false);
    const fileSum = calcChecksum(out);
    dv.setUint32(headPos + 8, (0xB1B0AFBA - fileSum) >>> 0, false);
  }
  return out;
}

function cffBuildIndex(items) {
  if (!items.length) return new Uint8Array([0, 0]);
  const totalData = items.reduce((s, x) => s + x.length, 0);
  const maxOff = totalData + 1;
  const offSize = maxOff <= 0xFF ? 1 : maxOff <= 0xFFFF ? 2 : maxOff <= 0xFFFFFF ? 3 : 4;
  const headerSize = 2 + 1 + (items.length + 1) * offSize;
  const result = new Uint8Array(headerSize + totalData);
  const dv = new DataView(result.buffer);
  dv.setUint16(0, items.length, false);
  result[2] = offSize;

  let offsetPosition = 3;
  let dataOffset = 1;
  const writeOffset = (value) => {
    for (let i = offSize - 1; i >= 0; i--) {
      result[offsetPosition + i] = value & 0xFF;
      value >>= 8;
    }
    offsetPosition += offSize;
  };

  writeOffset(dataOffset);
  for (const item of items) {
    dataOffset += item.length;
    writeOffset(dataOffset);
  }

  let dataPosition = headerSize;
  for (const item of items) {
    result.set(item, dataPosition);
    dataPosition += item.length;
  }
  return result;
}

function cffEncodeNumber(n) {
  n = Math.round(n);
  if (n >= -107 && n <= 107) return [n + 139];
  if (n >= 108 && n <= 1131) {
    const b = n - 108;
    return [Math.floor(b / 256) + 247, b % 256];
  }
  if (n >= -1131 && n <= -108) {
    const b = -n - 108;
    return [Math.floor(b / 256) + 251, b % 256];
  }
  if (n >= -32768 && n <= 32767) return [28, (n >> 8) & 0xFF, n & 0xFF];
  return [29, (n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF];
}

function cffEncode5(n) {
  return [29, (n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF];
}

function cffBuildCharset0(sids) {
  const data = new Uint8Array(1 + sids.length * 2);
  data[0] = 0;
  for (let i = 0; i < sids.length; i++) {
    data[1 + i * 2] = (sids[i] >> 8) & 0xFF;
    data[2 + i * 2] = sids[i] & 0xFF;
  }
  return data;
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

  // Adobe Standard Encoding: slot → name, and unicode → standard name
  const _aseSlot = {
    32:'space',33:'exclam',34:'quotedbl',35:'numbersign',36:'dollar',37:'percent',
    38:'ampersand',39:'quoteright',40:'parenleft',41:'parenright',42:'asterisk',
    43:'plus',44:'comma',45:'hyphen',46:'period',47:'slash',
    48:'zero',49:'one',50:'two',51:'three',52:'four',53:'five',54:'six',55:'seven',
    56:'eight',57:'nine',58:'colon',59:'semicolon',60:'less',61:'equal',62:'greater',
    63:'question',64:'at',
    65:'A',66:'B',67:'C',68:'D',69:'E',70:'F',71:'G',72:'H',73:'I',74:'J',75:'K',
    76:'L',77:'M',78:'N',79:'O',80:'P',81:'Q',82:'R',83:'S',84:'T',85:'U',86:'V',
    87:'W',88:'X',89:'Y',90:'Z',
    91:'bracketleft',92:'backslash',93:'bracketright',94:'asciicircum',95:'underscore',
    96:'quoteleft',
    97:'a',98:'b',99:'c',100:'d',101:'e',102:'f',103:'g',104:'h',105:'i',106:'j',
    107:'k',108:'l',109:'m',110:'n',111:'o',112:'p',113:'q',114:'r',115:'s',116:'t',
    117:'u',118:'v',119:'w',120:'x',121:'y',122:'z',
    123:'braceleft',124:'bar',125:'braceright',126:'asciitilde',
    161:'exclamdown',162:'cent',163:'sterling',164:'fraction',165:'yen',166:'florin',
    167:'section',168:'currency',169:'quotesingle',170:'quotedblleft',
    171:'guillemotleft',172:'guilsinglleft',173:'guilsinglright',174:'fi',175:'fl',
    177:'endash',178:'dagger',179:'daggerdbl',180:'periodcentered',
    182:'paragraph',183:'bullet',184:'quotesinglbase',185:'quotedblbase',
    186:'quotedblright',187:'guillemotright',188:'ellipsis',189:'perthousand',
    191:'questiondown',
    193:'grave',194:'acute',195:'circumflex',196:'tilde',197:'macron',198:'breve',
    199:'dotaccent',200:'dieresis',202:'ring',203:'cedilla',
    205:'hungarumlaut',206:'ogonek',207:'caron',208:'emdash',
    225:'AE',227:'ordfeminine',232:'Lslash',233:'Oslash',234:'OE',235:'ordmasculine',
    241:'ae',245:'dotlessi',248:'lslash',249:'oslash',250:'oe',251:'germandbls'
  };
  // Unicode → ASE standard glyph name (for renaming charstrings)
  const _aseFromUnicode = {
    0x20:'space',0x21:'exclam',0x22:'quotedbl',0x23:'numbersign',0x24:'dollar',
    0x25:'percent',0x26:'ampersand',0x2019:'quoteright',0x28:'parenleft',
    0x29:'parenright',0x2A:'asterisk',0x2B:'plus',0x2C:'comma',0x2D:'hyphen',
    0x2E:'period',0x2F:'slash',0x30:'zero',0x31:'one',0x32:'two',0x33:'three',
    0x34:'four',0x35:'five',0x36:'six',0x37:'seven',0x38:'eight',0x39:'nine',
    0x3A:'colon',0x3B:'semicolon',0x3C:'less',0x3D:'equal',0x3E:'greater',
    0x3F:'question',0x40:'at',
    0x41:'A',0x42:'B',0x43:'C',0x44:'D',0x45:'E',0x46:'F',0x47:'G',0x48:'H',
    0x49:'I',0x4A:'J',0x4B:'K',0x4C:'L',0x4D:'M',0x4E:'N',0x4F:'O',0x50:'P',
    0x51:'Q',0x52:'R',0x53:'S',0x54:'T',0x55:'U',0x56:'V',0x57:'W',0x58:'X',
    0x59:'Y',0x5A:'Z',
    0x5B:'bracketleft',0x5C:'backslash',0x5D:'bracketright',0x5E:'asciicircum',
    0x5F:'underscore',0x2018:'quoteleft',
    0x61:'a',0x62:'b',0x63:'c',0x64:'d',0x65:'e',0x66:'f',0x67:'g',0x68:'h',
    0x69:'i',0x6A:'j',0x6B:'k',0x6C:'l',0x6D:'m',0x6E:'n',0x6F:'o',0x70:'p',
    0x71:'q',0x72:'r',0x73:'s',0x74:'t',0x75:'u',0x76:'v',0x77:'w',0x78:'x',
    0x79:'y',0x7A:'z',
    0x7B:'braceleft',0x7C:'bar',0x7D:'braceright',0x7E:'asciitilde',
    0xA1:'exclamdown',0xA2:'cent',0xA3:'sterling',0x2044:'fraction',0xA5:'yen',
    0x192:'florin',0xA7:'section',0xA4:'currency',0x27:'quotesingle',
    0x201C:'quotedblleft',0xAB:'guillemotleft',0x2039:'guilsinglleft',
    0x203A:'guilsinglright',0xFB01:'fi',0xFB02:'fl',
    0x2013:'endash',0x2020:'dagger',0x2021:'daggerdbl',0xB7:'periodcentered',
    0xB6:'paragraph',0x2022:'bullet',0x201A:'quotesinglbase',0x201E:'quotedblbase',
    0x201D:'quotedblright',0xBB:'guillemotright',0x2026:'ellipsis',0x2030:'perthousand',
    0xBF:'questiondown',
    0x60:'grave',0xB4:'acute',0x2C6:'circumflex',0x2DC:'tilde',0xAF:'macron',
    0x2D8:'breve',0x2D9:'dotaccent',0xA8:'dieresis',0x2DA:'ring',0xB8:'cedilla',
    0x2DD:'hungarumlaut',0x2DB:'ogonek',0x2C7:'caron',0x2014:'emdash',
    0xC6:'AE',0xAA:'ordfeminine',0x141:'Lslash',0xD8:'Oslash',0x152:'OE',
    0xBA:'ordmasculine',0xE6:'ae',0x131:'dotlessi',0x142:'lslash',0xF8:'oslash',
    0x153:'oe',0xDF:'germandbls'
  };
  // Reverse: name → slot
  const _aseNameToSlot = {};
  for (const [s, n] of Object.entries(_aseSlot)) _aseNameToSlot[n] = Number(s);

  // Build charstring map, renaming glyphs to ASE standard names where possible
  const csMap = new Map();
  const usedCSNames = new Set();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    let name;
    if (i === 0) {
      name = '.notdef';
    } else {
      // Prefer Adobe Standard name based on unicode
      const stdName = r.unicode != null ? _aseFromUnicode[r.unicode] : undefined;
      name = (stdName && !usedCSNames.has(stdName)) ? stdName : (r.name || `g${i}`);
    }
    if (usedCSNames.has(name)) name = r.name || `g${i}`;
    usedCSNames.add(name);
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

  // Build encoding: place charstrings in their ASE slots
  const codeToName = new Array(256).fill('.notdef');
  const usedSlots = new Set();
  for (const csName of csMap.keys()) {
    if (csName === '.notdef') continue;
    const slot = _aseNameToSlot[csName];
    if (slot !== undefined && !usedSlots.has(slot)) {
      codeToName[slot] = csName;
      usedSlots.add(slot);
    }
  }
  // Non-ASE glyphs remain in CharStrings but are not encoded (keeps encoding standard)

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
  // Check if any slot has a non-standard glyph name (not just missing)
  let hasNonStandard = false;
  for (let i = 0; i < 256; i++) {
    const cur = codeToName[i];
    if (cur === '.notdef') continue; // missing glyph = fine, leave standard slot as-is
    const std = _aseSlot[i] || '.notdef';
    if (cur !== std) { hasNonStandard = true; break; }
  }
  if (!hasNonStandard) {
    header += `/Encoding StandardEncoding def\n`;
  } else {
    header += `/Encoding StandardEncoding 256 array copy\n`;
    for (let code = 0; code < 256; code++) {
      const cur = codeToName[code];
      if (cur === '.notdef') continue; // don't override standard slots with .notdef
      const std = _aseSlot[code] || '.notdef';
      if (cur !== std) {
        const n = sanitizePostScriptName(cur, '.notdef');
        header += `dup ${code} /${n === 'notdef' ? '.notdef' : n} put\n`;
      }
    }
    header += `readonly def\n`;
  }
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

function buildOS2TableForTTF(metrics, cmapPairs, yMin, yMax, unitsPerEm = 1000) {
  const out = new Uint8Array(78); // OS/2 version 0
  const dv = new DataView(out.buffer);
  const scale = Math.max(0.001, (Number(unitsPerEm) || 1000) / 1000);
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
  dv.setInt16(10, clampInt16(650 * scale), false); // ySubscriptXSize
  dv.setInt16(12, clampInt16(699 * scale), false); // ySubscriptYSize
  dv.setInt16(14, 0, false);   // ySubscriptXOffset
  dv.setInt16(16, clampInt16(140 * scale), false); // ySubscriptYOffset
  dv.setInt16(18, clampInt16(650 * scale), false); // ySuperscriptXSize
  dv.setInt16(20, clampInt16(699 * scale), false); // ySuperscriptYSize
  dv.setInt16(22, 0, false);   // ySuperscriptXOffset
  dv.setInt16(24, clampInt16(479 * scale), false); // ySuperscriptYOffset
  dv.setInt16(26, clampInt16(50 * scale), false);  // yStrikeoutSize
  dv.setInt16(28, clampInt16(250 * scale), false); // yStrikeoutPosition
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

function buildTTFFromGlyphRecords(records, cmapPairs, familyName, postScriptName, unitsPerEm = 1000) {
  const fontUnitsPerEm = Math.max(16, Math.min(16384, Math.round(Number(unitsPerEm) || 1000)));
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
    head: buildHeadTableForTTF(gxMin, gyMin, gxMax, gyMax, fontUnitsPerEm, indexToLocFormat),
    hhea: buildHheaTableForCFF(metrics, gyMin, gyMax),
    maxp: buildMaxpTableForTTF(records.length, maxPoints, maxContours),
    'OS/2': buildOS2TableForTTF(metrics, cmapPairs, gyMin, gyMax, fontUnitsPerEm),
    hmtx: buildHmtxFromMetrics(metrics),
    cmap: buildCmapTableFromPairs(cmapPairs),
    name: buildNameTableMinimal(familyName, postScriptName),
    post: buildPostTableV3(),
    glyf: glyfData,
    loca: locaData
  };

  return assembleFontFile(tables, false);
}

function rebuildSfntAsBrowserTTF(input, options = {}) {
  const sfntBytes = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);
  if (!sfntBytes.length) {
    throw new Error('No sfnt bytes provided');
  }

  const baseName = String(options.family || options.fileName || 'KeyFontSubset')
    .replace(/\.[^.]*$/, '')
    .replace(/[^\w.-]+/g, ' ')
    .trim() || 'KeyFontSubset';
  const postScriptName = baseName.replace(/[^\w.-]+/g, '') || 'KeyFontSubset';
  const glyphData = _buildGlyphRecordsFromFontStandalone(sfntBytes, null, null, null);
  if (!glyphData.records || !glyphData.records.length) {
    throw new Error('Keyfont found no glyph records to rebuild');
  }
  const cmapPairs = Array.isArray(options.cmapPairs) && options.cmapPairs.length
    ? options.cmapPairs
        .map(pair => ({ cp: Number(pair && pair.cp), gid: Number(pair && pair.gid) }))
        .filter(pair => Number.isInteger(pair.cp) && Number.isInteger(pair.gid) && pair.cp > 0 && pair.gid > 0)
    : (glyphData.cmapPairs || []);

  return buildTTFFromGlyphRecords(glyphData.records, cmapPairs, baseName, postScriptName, glyphData.unitsPerEm || 1000);
}

// Expose conversion functions to global scope for conversion pages and UI code.
window.decodeWOFFToSfnt = decodeWOFFToSfnt;
window.decodeWOFF2ToSfnt = decodeWOFF2ToSfnt;
window.encodeSfntToWOFF = encodeSfntToWOFF;
window.encodeSfntToWOFF2 = encodeSfntToWOFF2;
window.loadFontEditorWoff2 = loadFontEditorWoff2;
window.loadFflate = loadFflate;
window.detectContainerExtHint = detectContainerExtHint;
window.showError = showError;
window.keyfontRebuildSfntAsBrowserTTF = rebuildSfntAsBrowserTTF;

// ═══════════════════════════════════════════════════════════════════
// MINI CONVERTER CLASS - For standalone conversion pages
// ═══════════════════════════════════════════════════════════════════


// TYPE1 → TTF CONVERSION (accessible from MiniConverter on convert pages)
// ═══════════════════════════════════════════════════════════════════

function _buildTTFFromType1(type1Font, fontName) {
  const clamp16 = v => { v = Math.round(v || 0); return Math.max(-32768, Math.min(32767, v)); };

  // -- Enumerate glyphs --
  const encoding = type1Font.encoding || [];
  const glyphList = [];
  const seen = new Set();
  let gIdx = 0;
  const nameToUni = name => {
    if (!name || !window.glyphNameToUnicode) return null;
    const u = window.glyphNameToUnicode(name);
    return u != null ? (typeof u === 'string' ? u.codePointAt(0) : u) : null;
  };
  glyphList.push({ id: gIdx++, name: '.notdef', unicode: null });
  seen.add('.notdef');
  for (let code = 0; code < 256; code++) {
    const name = encoding[code];
    if (!name || name === '.notdef' || seen.has(name)) continue;
    seen.add(name);
    glyphList.push({ id: gIdx++, name, unicode: nameToUni(name) });
  }
  if (type1Font.charStrings) {
    for (const [name] of type1Font.charStrings) {
      if (seen.has(name)) continue;
      seen.add(name);
      glyphList.push({ id: gIdx++, name, unicode: nameToUni(name) });
    }
  }

  // -- Build records with scaled paths --
  const upm = type1Font.unitsPerEm || 1000;
  const scale = 1000 / (upm || 1000);
  const records = [];
  const cmapPairs = [];
  for (const g of glyphList) {
    const t1 = type1Font.loadGlyphByName(g.name);
    let adv = t1 && t1.metrics && Number.isFinite(t1.metrics.advanceWidth) ? t1.metrics.advanceWidth : 0;
    const rawPath = (t1 && t1.path) || [];
    const path = rawPath.map(s => {
      if (s.cmd === 'M' || s.cmd === 'L') return { cmd: s.cmd, x: s.x * scale, y: s.y * scale };
      if (s.cmd === 'C') return { cmd: 'C', x1: s.x1*scale, y1: s.y1*scale, x2: s.x2*scale, y2: s.y2*scale, x3: s.x3*scale, y3: s.y3*scale };
      return { cmd: s.cmd };
    });
    records.push({ name: g.name, unicode: g.unicode, path, advanceWidth: Math.round(adv * scale) });
  }
  for (let gid = 1; gid < records.length; gid++) {
    const cp = records[gid].unicode;
    if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF))
      cmapPairs.push({ cp, gid });
  }

  // -- Cubic path → TTF on-curve contours --
  function cubicToContours(path) {
    const contours = [];
    let cur = null, penX = 0, penY = 0, startX = 0, startY = 0;
    const push = (x, y) => {
      const px = clamp16(x), py = clamp16(y);
      if (!cur) cur = [];
      if (cur.length && cur[cur.length-1].x === px && cur[cur.length-1].y === py) return;
      cur.push({ x: px, y: py, on: true });
    };
    const finish = () => {
      if (!cur || !cur.length) { cur = null; return; }
      if (cur.length > 1 && cur[0].x === cur[cur.length-1].x && cur[0].y === cur[cur.length-1].y) cur.pop();
      if (cur.length === 1) cur.push({ x: clamp16(cur[0].x + 1), y: cur[0].y, on: true });
      if (cur.length >= 2) contours.push(cur);
      cur = null;
    };
    for (const s of (path || [])) {
      if (s.cmd === 'M') {
        finish(); penX = s.x; penY = s.y; cur = []; push(penX, penY); startX = penX; startY = penY;
      } else if (s.cmd === 'L') {
        if (!cur) { cur = []; push(penX, penY); }
        penX = s.x; penY = s.y; push(penX, penY);
      } else if (s.cmd === 'C') {
        if (!cur) { cur = []; push(penX, penY); }
        const x0 = penX, y0 = penY, x1 = s.x1, y1 = s.y1, x2 = s.x2, y2 = s.y2, x3 = s.x3, y3 = s.y3;
        const dist = (ax,ay,bx,by) => Math.hypot(bx-ax, by-ay);
        const poly = dist(x0,y0,x1,y1) + dist(x1,y1,x2,y2) + dist(x2,y2,x3,y3);
        const segs = Math.max(2, Math.min(24, Math.ceil(poly / 90 + Math.max(0, poly - dist(x0,y0,x3,y3)) / 60)));
        for (let i = 1; i <= segs; i++) {
          const t = i / segs, mt = 1 - t;
          const a = mt*mt*mt, b = 3*mt*mt*t, c = 3*mt*t*t, d = t*t*t;
          push(a*x0 + b*x1 + c*x2 + d*x3, a*y0 + b*y1 + c*y2 + d*y3);
        }
        penX = x3; penY = y3;
      } else if (s.cmd === 'Z') {
        if (cur) { push(startX, startY); finish(); }
        penX = startX; penY = startY;
      }
    }
    finish();
    return contours;
  }

  // -- Build simple TTF glyph binary --
  function buildGlyph(contours) {
    const norm = [];
    for (const c of (contours || [])) {
      const pts = (Array.isArray(c) ? c : []).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
      if (pts.length >= 2) norm.push(pts);
    }
    if (!norm.length) return { data: new Uint8Array(0), pointCount: 0, contourCount: 0, xMin: 0, yMin: 0, xMax: 0, yMax: 0 };
    let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
    const points = [], endPts = [];
    for (const c of norm) {
      for (const p of c) {
        const x = clamp16(p.x), y = clamp16(p.y);
        points.push({ x, y });
        if (x < xMin) xMin = x; if (x > xMax) xMax = x;
        if (y < yMin) yMin = y; if (y > yMax) yMax = y;
      }
      endPts.push(points.length - 1);
    }
    const flags = [], xData = [], yData = [];
    let prevX = 0, prevY = 0;
    const pushI16 = (arr, v) => { v = clamp16(v); arr.push((v >> 8) & 0xFF, v & 0xFF); };
    for (const p of points) {
      let f = 0x01;
      const dx = p.x - prevX, dy = p.y - prevY;
      if (dx === 0) f |= 0x10;
      else if (dx > 0 && dx <= 255) { f |= 0x02 | 0x10; xData.push(dx & 0xFF); }
      else if (dx < 0 && dx >= -255) { f |= 0x02; xData.push((-dx) & 0xFF); }
      else pushI16(xData, dx);
      if (dy === 0) f |= 0x20;
      else if (dy > 0 && dy <= 255) { f |= 0x04 | 0x20; yData.push(dy & 0xFF); }
      else if (dy < 0 && dy >= -255) { f |= 0x04; yData.push((-dy) & 0xFF); }
      else pushI16(yData, dy);
      flags.push(f); prevX = p.x; prevY = p.y;
    }
    const sz = 10 + endPts.length * 2 + 2 + flags.length + xData.length + yData.length;
    const out = new Uint8Array(sz);
    const dv = new DataView(out.buffer);
    dv.setInt16(0, norm.length, false);
    dv.setInt16(2, xMin, false); dv.setInt16(4, yMin, false);
    dv.setInt16(6, xMax, false); dv.setInt16(8, yMax, false);
    let off = 10;
    for (const ep of endPts) { dv.setUint16(off, ep, false); off += 2; }
    dv.setUint16(off, 0, false); off += 2;
    out.set(flags, off); off += flags.length;
    out.set(xData, off); off += xData.length;
    out.set(yData, off);
    return { data: out, pointCount: points.length, contourCount: norm.length, xMin, yMin, xMax, yMax };
  }

  // -- Build required SFNT tables --
  function mkHead(xMin, yMin, xMax, yMax, locFmt) {
    const o = new Uint8Array(54), d = new DataView(o.buffer);
    d.setUint32(0, 0x00010000, false); d.setUint32(4, 0x00010000, false);
    d.setUint32(12, 0x5F0F3CF5, false); d.setUint16(18, 1000, false);
    d.setInt16(36, clamp16(xMin), false); d.setInt16(38, clamp16(yMin), false);
    d.setInt16(40, clamp16(xMax), false); d.setInt16(42, clamp16(yMax), false);
    d.setUint16(46, 8, false); d.setInt16(48, 2, false);
    d.setInt16(50, locFmt, false);
    return o;
  }
  function mkHhea(metrics, yMin, yMax) {
    const o = new Uint8Array(36), d = new DataView(o.buffer);
    d.setUint32(0, 0x00010000, false);
    d.setInt16(4, Math.round(yMax), false); d.setInt16(6, Math.round(yMin), false);
    if (metrics.length) {
      d.setUint16(10, Math.max(...metrics.map(m => m.advanceWidth)) >>> 0, false);
      d.setInt16(12, Math.min(...metrics.map(m => m.lsb)), false);
      d.setInt16(14, Math.min(...metrics.map(m => m.rsb)), false);
      d.setInt16(16, Math.max(...metrics.map(m => m.xMaxExtent)), false);
    }
    d.setInt16(18, 1, false); d.setUint16(34, metrics.length, false);
    return o;
  }
  function mkMaxp(n, maxPts, maxCtr) {
    const o = new Uint8Array(32), d = new DataView(o.buffer);
    d.setUint32(0, 0x00010000, false); d.setUint16(4, n, false);
    d.setUint16(6, maxPts, false); d.setUint16(8, maxCtr, false);
    d.setUint16(14, 2, false); d.setUint16(24, 48, false);
    return o;
  }
  function mkOS2(metrics, cmapP, yMin, yMax) {
    const o = new Uint8Array(78), d = new DataView(o.buffer);
    const avg = metrics.length ? Math.round(metrics.reduce((s, m) => s + (m.advanceWidth || 0), 0) / metrics.length) : 500;
    const bmp = (cmapP || []).map(p => p.cp).filter(cp => cp >= 0 && cp <= 0xFFFF).sort((a,b) => a-b);
    d.setInt16(2, clamp16(avg), false); d.setUint16(4, 400, false); d.setUint16(6, 5, false);
    d.setInt16(10, 650, false); d.setInt16(12, 699, false); d.setInt16(16, 140, false);
    d.setInt16(18, 650, false); d.setInt16(20, 699, false); d.setInt16(24, 479, false);
    d.setInt16(26, 50, false); d.setInt16(28, 250, false);
    d.setUint32(42, 1, false);
    o[58]=0x47; o[59]=0x50; o[60]=0x54; o[61]=0x35;
    d.setUint16(62, 0x0040, false);
    if (bmp.length) { d.setUint16(64, bmp[0], false); d.setUint16(66, bmp[bmp.length-1], false); }
    d.setInt16(68, clamp16(yMax), false); d.setInt16(70, clamp16(yMin), false);
    d.setUint16(74, Math.max(0, clamp16(yMax)) & 0xFFFF, false);
    d.setUint16(76, Math.max(0, clamp16(-yMin)) & 0xFFFF, false);
    return o;
  }
  function mkHmtx(metrics) {
    const o = new Uint8Array(metrics.length * 4), d = new DataView(o.buffer);
    for (let i = 0; i < metrics.length; i++) {
      d.setUint16(i*4, metrics[i].advanceWidth >>> 0, false);
      d.setInt16(i*4+2, metrics[i].lsb, false);
    }
    return o;
  }
  function mkPost() {
    const o = new Uint8Array(32), d = new DataView(o.buffer);
    d.setUint32(0, 0x00030000, false);
    return o;
  }
  function mkLoca(offsets, n, fmt) {
    const cnt = n + 1;
    if (fmt === 0) {
      const o = new Uint8Array(cnt * 2), d = new DataView(o.buffer);
      for (let i = 0; i < cnt; i++) d.setUint16(i*2, offsets[i]/2, false);
      return o;
    }
    const o = new Uint8Array(cnt * 4), d = new DataView(o.buffer);
    for (let i = 0; i < cnt; i++) d.setUint32(i*4, offsets[i], false);
    return o;
  }
  function mkName(fam, ps) {
    const sane = s => { let o = ''; for (const ch of String(s||'')) if (/[A-Za-z0-9_.-]/.test(ch)) o += ch; return o || 'Font'; };
    const f = fam || 'Font', p = sane(ps || f), full = f + ' Regular';
    const names = [{ id: 1, t: f }, { id: 2, t: 'Regular' }, { id: 4, t: full }, { id: 6, t: p }];
    const toU16 = str => { const o = new Uint8Array(str.length*2); for (let i = 0; i < str.length; i++) { o[i*2] = (str.charCodeAt(i)>>8)&0xFF; o[i*2+1] = str.charCodeAt(i)&0xFF; } return o; };
    const recs = names.map(n => ({ ...n, b: toU16(n.t) }));
    const hdr = 6 + recs.length * 12;
    const strLen = recs.reduce((s, r) => s + r.b.length, 0);
    const o = new Uint8Array(hdr + strLen), d = new DataView(o.buffer);
    d.setUint16(2, recs.length, false); d.setUint16(4, hdr, false);
    let rOff = 6, sOff = 0;
    for (const r of recs) {
      d.setUint16(rOff, 3, false); d.setUint16(rOff+2, 1, false); d.setUint16(rOff+4, 0x0409, false);
      d.setUint16(rOff+6, r.id, false); d.setUint16(rOff+8, r.b.length, false); d.setUint16(rOff+10, sOff, false);
      o.set(r.b, hdr + sOff); sOff += r.b.length; rOff += 12;
    }
    return o;
  }

  // -- cmap (format 4 + format 12) --
  function mkCmap(cmapP) {
    // Deduplicate by codepoint (keep first occurrence)
    const seen = new Set();
    const deduped = [];
    for (const p of (cmapP || [])) {
      if (!seen.has(p.cp)) { seen.add(p.cp); deduped.push(p); }
    }
    // Format 4 (BMP)
    const bmp = deduped.filter(p => p.cp <= 0xFFFF && p.cp !== 0xFFFF).sort((a,b) => a.cp - b.cp);
    let f4;
    if (!bmp.length) {
      f4 = new Uint8Array(24); const d = new DataView(f4.buffer);
      d.setUint16(0,4,false); d.setUint16(2,24,false); d.setUint16(6,2,false);
      d.setUint16(8,2,false); d.setUint16(14,0xFFFF,false); d.setUint16(18,0xFFFF,false);
      d.setInt16(20,1,false);
    } else {
      const segs = []; let i = 0;
      while (i < bmp.length) {
        const start = bmp[i].cp; let end = start; const gids = [bmp[i].gid]; let j = i + 1;
        while (j < bmp.length && bmp[j].cp === end + 1) { end = bmp[j].cp; gids.push(bmp[j].gid); j++; }
        segs.push({ start, end, gids }); i = j;
      }
      segs.push({ start: 0xFFFF, end: 0xFFFF, gids: [] });
      const sc = segs.length, mp2 = Math.floor(Math.log2(sc)), sr = (1 << mp2) * 2;
      const iroStart = 14 + sc*2 + 2 + sc*2 + sc*2;
      const gaStart = iroStart + sc*2;
      let totalG = 0; const gOff = [];
      for (const s of segs) { gOff.push(totalG); totalG += s.gids.length; }
      const sz = gaStart + totalG * 2;
      f4 = new Uint8Array(sz); const d = new DataView(f4.buffer);
      let o = 0;
      d.setUint16(o,4,false); o+=2; d.setUint16(o,sz,false); o+=2; d.setUint16(o,0,false); o+=2;
      d.setUint16(o,sc*2,false); o+=2; d.setUint16(o,sr,false); o+=2; d.setUint16(o,mp2,false); o+=2;
      d.setUint16(o,sc*2-sr,false); o+=2;
      for (const s of segs) { d.setUint16(o, s.end, false); o+=2; }
      d.setUint16(o, 0, false); o+=2;
      for (const s of segs) { d.setUint16(o, s.start, false); o+=2; }
      for (let k = 0; k < sc-1; k++) { d.setInt16(o, 0, false); o+=2; }
      d.setInt16(o, 1, false); o+=2;
      for (let k = 0; k < sc; k++) {
        if (!segs[k].gids.length) d.setUint16(o, 0, false);
        else d.setUint16(o, gaStart + gOff[k]*2 - o, false);
        o+=2;
      }
      for (const s of segs) for (const gid of s.gids) { d.setUint16(o, gid, false); o+=2; }
    }
    // Format 12 (full)
    const all = deduped.sort((a,b) => a.cp - b.cp);
    const groups = []; let i = 0;
    while (i < all.length) {
      const scp = all[i].cp, sgid = all[i].gid; let ecp = scp; i++;
      while (i < all.length && all[i].cp === ecp+1 && all[i].gid === sgid+(all[i].cp-scp)) { ecp = all[i].cp; i++; }
      groups.push({ scp, ecp, sgid });
    }
    const f12 = new Uint8Array(16 + groups.length * 12);
    const d12 = new DataView(f12.buffer);
    d12.setUint16(0, 12, false); d12.setUint32(4, f12.length, false); d12.setUint32(12, groups.length, false);
    let o12 = 16;
    for (const g of groups) { d12.setUint32(o12,g.scp>>>0,false); d12.setUint32(o12+4,g.ecp>>>0,false); d12.setUint32(o12+8,g.sgid>>>0,false); o12+=12; }
    // Combine
    const numSub = 4, hdr = 4 + numSub * 8, total = hdr + f4.length + f12.length;
    const cm = new Uint8Array(total), dc = new DataView(cm.buffer);
    dc.setUint16(2, numSub, false);
    // Encoding records must be sorted by (platformID, encodingID)
    dc.setUint16(4,0,false); dc.setUint16(6,3,false); dc.setUint32(8,hdr,false);              // (0,3) Unicode BMP → format 4
    dc.setUint16(12,0,false); dc.setUint16(14,4,false); dc.setUint32(16,hdr+f4.length,false);  // (0,4) Unicode full → format 12
    dc.setUint16(20,3,false); dc.setUint16(22,1,false); dc.setUint32(24,hdr,false);            // (3,1) Windows BMP → format 4
    dc.setUint16(28,3,false); dc.setUint16(30,10,false); dc.setUint32(32,hdr+f4.length,false); // (3,10) Windows UCS-4 → format 12
    cm.set(f4, hdr); cm.set(f12, hdr + f4.length);
    return cm;
  }

  // -- Assemble SFNT --
  function assemble(tables) {
    const tags = Object.keys(tables).sort(), n = tags.length;
    const mp = Math.floor(Math.log2(n)), sr = (1 << mp) * 16;
    let off = 12 + n * 16;
    const pos = {}, padded = {};
    for (const t of tags) { pos[t] = off; const p = new Uint8Array((tables[t].length+3)&~3); p.set(tables[t]); padded[t] = p; off += p.length; }
    const r = new Uint8Array(off), dv = new DataView(r.buffer);
    dv.setUint32(0, 0x00010000, false); dv.setUint16(4, n, false);
    dv.setUint16(6, sr, false); dv.setUint16(8, mp, false); dv.setUint16(10, n*16-sr, false);
    for (let i = 0; i < n; i++) {
      const t = tags[i], d = padded[t], eo = 12 + i*16;
      for (let j = 0; j < 4; j++) r[eo+j] = t.charCodeAt(j) || 0x20;
      // checksum
      let sum = 0; const n4 = Math.floor(d.length/4);
      for (let k = 0; k < n4; k++) sum = (sum + ((d[k*4]<<24)|(d[k*4+1]<<16)|(d[k*4+2]<<8)|d[k*4+3])>>>0)>>>0;
      const rem = d.length % 4; if (rem) { let v = 0; for (let k = 0; k < rem; k++) v |= d[d.length-rem+k]<<(24-k*8); sum = (sum+(v>>>0))>>>0; }
      dv.setUint32(eo+4, sum, false); dv.setUint32(eo+8, pos[t], false); dv.setUint32(eo+12, tables[t].length, false);
      r.set(d, pos[t]);
    }
    if (tables['head'] && pos['head'] != null) {
      const hp = pos['head']; dv.setUint32(hp+8, 0, false);
      let fs = 0; const fn4 = Math.floor(r.length/4);
      for (let i = 0; i < fn4; i++) fs = (fs + dv.getUint32(i*4, false)) >>> 0;
      const fr = r.length % 4; if (fr) { let v = 0; for (let i = 0; i < fr; i++) v |= r[fn4*4+i]<<(24-i*8); fs = (fs+(v>>>0))>>>0; }
      dv.setUint32(hp+8, (0xB1B0AFBA - fs) >>> 0, false);
    }
    return r;
  }

  // -- Main conversion pipeline --
  const glyphDatas = [], offsets = [0], metrics = [];
  let total = 0, gxMin = Infinity, gyMin = Infinity, gxMax = -Infinity, gyMax = -Infinity, maxPts = 0, maxCtrs = 0;
  for (const r of records) {
    const contours = cubicToContours(r.path);
    const g = buildGlyph(contours);
    glyphDatas.push(g);
    const padLen = (g.data.length + 3) & ~3;
    total += padLen; offsets.push(total);
    const adv = Math.max(0, Math.round(r.advanceWidth || 0));
    const lsb = g.data.length ? g.xMin : 0;
    const rsb = g.data.length ? (adv - lsb - (g.xMax - g.xMin)) : 0;
    const xMaxExt = g.data.length ? (lsb + (g.xMax - g.xMin)) : lsb;
    metrics.push({ advanceWidth: adv, lsb, rsb, xMaxExtent: xMaxExt });
    if (g.data.length) {
      if (g.xMin < gxMin) gxMin = g.xMin; if (g.yMin < gyMin) gyMin = g.yMin;
      if (g.xMax > gxMax) gxMax = g.xMax; if (g.yMax > gyMax) gyMax = g.yMax;
    }
    if (g.pointCount > maxPts) maxPts = g.pointCount;
    if (g.contourCount > maxCtrs) maxCtrs = g.contourCount;
  }
  if (!isFinite(gxMin)) { gxMin = 0; gyMin = 0; gxMax = 0; gyMax = 0; }
  const glyfData = new Uint8Array(total);
  let gOff = 0;
  for (const g of glyphDatas) { if (g.data.length) glyfData.set(g.data, gOff); gOff += (g.data.length + 3) & ~3; }
  const shortLoca = total <= 0x1FFFE;
  const locFmt = shortLoca ? 0 : 1;
  const tables = {
    head: mkHead(gxMin, gyMin, gxMax, gyMax, locFmt),
    hhea: mkHhea(metrics, gyMin, gyMax),
    maxp: mkMaxp(records.length, maxPts, maxCtrs),
    'OS/2': mkOS2(metrics, cmapPairs, gyMin, gyMax),
    hmtx: mkHmtx(metrics),
    cmap: mkCmap(cmapPairs),
    name: mkName(fontName, fontName),
    post: mkPost(),
    glyf: glyfData,
    loca: mkLoca(offsets, records.length, locFmt)
  };
  return assemble(tables);
}

// ═══════════════════════════════════════════════════════════════════
// CFF → OTF WRAPPER (for browser preview of bare CFF fonts)
// ═══════════════════════════════════════════════════════════════════

function _wrapCFFInOTF(cffBytes) {
  const clamp16 = v => Math.max(-32768, Math.min(32767, Math.round(v || 0)));

  // Parse CFF to get glyph metrics
  let numGlyphs = 1, fontName = 'Font', upm = 1000;
  let cff = null;
  try {
    cff = new window.CFFFont(cffBytes);
    cff.parse();
    numGlyphs = cff.glyphs ? cff.glyphs.length : 1;
    fontName = cff.name || 'Font';
    upm = cff.unitsPerEm || 1000;
  } catch(e) {}

  // Build metrics and cmap pairs from CFF
  const metrics = [], cmapPairs = [];
  let xMin = 0, yMin = 0, xMax = 0, yMax = 0;
  for (let gid = 0; gid < numGlyphs; gid++) {
    let adv = 0;
    if (cff) {
      try {
        const g = cff.loadGlyphByIndex(gid);
        if (g) {
          adv = (g.metrics && g.metrics.advanceWidth) || 0;
          if (g.bounds) {
            if (g.bounds.minX < xMin) xMin = g.bounds.minX;
            if (g.bounds.minY < yMin) yMin = g.bounds.minY;
            if (g.bounds.maxX > xMax) xMax = g.bounds.maxX;
            if (g.bounds.maxY > yMax) yMax = g.bounds.maxY;
          }
        }
      } catch(e) {}
      // Get unicode from charset name
      const name = cff.charset && cff.charset[gid];
      if (name && gid > 0 && window.glyphNameToUnicode) {
        const u = window.glyphNameToUnicode(name);
        const cp = u != null ? (typeof u === 'string' ? u.codePointAt(0) : u) : null;
        if (cp && cp >= 1 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF))
          cmapPairs.push({ cp, gid });
      }
    }
    metrics.push({ advanceWidth: Math.max(0, Math.round(adv)), lsb: 0 });
  }

  // Build cmap (format 4 for BMP)
  const seen = new Set();
  const dedupedPairs = [];
  for (const p of cmapPairs) {
    if (!seen.has(p.cp)) { seen.add(p.cp); dedupedPairs.push(p); }
  }
  const bmp = dedupedPairs.filter(p => p.cp <= 0xFFFF).sort((a,b) => a.cp - b.cp);
  let f4;
  if (!bmp.length) {
    f4 = new Uint8Array(24); const d = new DataView(f4.buffer);
    d.setUint16(0,4,false); d.setUint16(2,24,false); d.setUint16(6,2,false);
    d.setUint16(8,2,false); d.setUint16(14,0xFFFF,false); d.setUint16(18,0xFFFF,false);
    d.setInt16(20,1,false);
  } else {
    const segs = []; let i = 0;
    while (i < bmp.length) {
      const start = bmp[i].cp; let end = start; const gids = [bmp[i].gid]; let j = i + 1;
      while (j < bmp.length && bmp[j].cp === end + 1) { end = bmp[j].cp; gids.push(bmp[j].gid); j++; }
      segs.push({ start, end, gids }); i = j;
    }
    segs.push({ start: 0xFFFF, end: 0xFFFF, gids: [] });
    const sc = segs.length, mp2 = Math.floor(Math.log2(sc)), sr = (1 << mp2) * 2;
    const iroStart = 14 + sc*2 + 2 + sc*2 + sc*2;
    const gaStart = iroStart + sc*2;
    let totalG = 0; const gOff = [];
    for (const s of segs) { gOff.push(totalG); totalG += s.gids.length; }
    const sz = gaStart + totalG * 2;
    f4 = new Uint8Array(sz); const d = new DataView(f4.buffer);
    let o = 0;
    d.setUint16(o,4,false); o+=2; d.setUint16(o,sz,false); o+=2; d.setUint16(o,0,false); o+=2;
    d.setUint16(o,sc*2,false); o+=2; d.setUint16(o,sr,false); o+=2; d.setUint16(o,mp2,false); o+=2;
    d.setUint16(o,sc*2-sr,false); o+=2;
    for (const s of segs) { d.setUint16(o, s.end, false); o+=2; }
    d.setUint16(o, 0, false); o+=2;
    for (const s of segs) { d.setUint16(o, s.start, false); o+=2; }
    for (let k = 0; k < sc-1; k++) { d.setInt16(o, 0, false); o+=2; }
    d.setInt16(o, 1, false); o+=2;
    for (let k = 0; k < sc; k++) {
      if (!segs[k].gids.length) d.setUint16(o, 0, false);
      else d.setUint16(o, gaStart + gOff[k]*2 - o, false);
      o+=2;
    }
    for (const s of segs) for (const gid of s.gids) { d.setUint16(o, gid, false); o+=2; }
  }
  // cmap with 2 encoding records (0,3) and (3,1) both pointing to format 4
  const cmapHdr = 4 + 2 * 8;
  const cmapTotal = cmapHdr + f4.length;
  const cmapBuf = new Uint8Array(cmapTotal), cmapDv = new DataView(cmapBuf.buffer);
  cmapDv.setUint16(2, 2, false); // 2 subtables
  cmapDv.setUint16(4, 0, false); cmapDv.setUint16(6, 3, false); cmapDv.setUint32(8, cmapHdr, false);
  cmapDv.setUint16(12, 3, false); cmapDv.setUint16(14, 1, false); cmapDv.setUint32(16, cmapHdr, false);
  cmapBuf.set(f4, cmapHdr);

  // head table (54 bytes)
  const head = new Uint8Array(54), hd = new DataView(head.buffer);
  hd.setUint32(0, 0x00010000, false); hd.setUint32(4, 0x00010000, false);
  hd.setUint32(12, 0x5F0F3CF5, false); hd.setUint16(18, upm, false);
  hd.setInt16(36, clamp16(xMin), false); hd.setInt16(38, clamp16(yMin), false);
  hd.setInt16(40, clamp16(xMax), false); hd.setInt16(42, clamp16(yMax), false);
  hd.setUint16(46, 8, false); hd.setInt16(48, 2, false);

  // hhea table (36 bytes)
  const hhea = new Uint8Array(36), hh = new DataView(hhea.buffer);
  hh.setUint32(0, 0x00010000, false);
  hh.setInt16(4, clamp16(yMax || 800), false); hh.setInt16(6, clamp16(yMin || -200), false);
  if (metrics.length) hh.setUint16(10, Math.max(...metrics.map(m => m.advanceWidth)) >>> 0, false);
  hh.setInt16(18, 1, false); hh.setUint16(34, numGlyphs, false);

  // maxp table (6 bytes, version 0.5 for CFF)
  const maxp = new Uint8Array(6), mx = new DataView(maxp.buffer);
  mx.setUint32(0, 0x00005000, false); mx.setUint16(4, numGlyphs, false);

  // OS/2 table (78 bytes)
  const os2 = new Uint8Array(78), o2 = new DataView(os2.buffer);
  const avg = metrics.length ? Math.round(metrics.reduce((s,m) => s + m.advanceWidth, 0) / metrics.length) : 500;
  o2.setInt16(2, clamp16(avg), false); o2.setUint16(4, 400, false); o2.setUint16(6, 5, false);
  o2.setUint16(62, 0x0040, false);
  if (bmp.length) { o2.setUint16(64, bmp[0].cp, false); o2.setUint16(66, bmp[bmp.length-1].cp, false); }
  o2.setInt16(68, clamp16(yMax || 800), false); o2.setInt16(70, clamp16(yMin || -200), false);
  o2.setUint16(74, Math.max(0, clamp16(yMax || 800)) & 0xFFFF, false);
  o2.setUint16(76, Math.max(0, clamp16(-(yMin || -200))) & 0xFFFF, false);

  // hmtx table
  const hmtx = new Uint8Array(numGlyphs * 4), hm = new DataView(hmtx.buffer);
  for (let i = 0; i < numGlyphs; i++) {
    hm.setUint16(i*4, (metrics[i] ? metrics[i].advanceWidth : 0) >>> 0, false);
  }

  // name table
  const psName = fontName.replace(/[^A-Za-z0-9_.-]/g, '') || 'Font';
  const nameStrs = [
    { id: 1, t: fontName }, { id: 2, t: 'Regular' },
    { id: 4, t: fontName + ' Regular' }, { id: 6, t: psName }
  ];
  const toU16 = str => { const o = new Uint8Array(str.length*2); for (let i = 0; i < str.length; i++) { o[i*2] = (str.charCodeAt(i)>>8)&0xFF; o[i*2+1] = str.charCodeAt(i)&0xFF; } return o; };
  const nameRecs = nameStrs.map(n => ({ ...n, b: toU16(n.t) }));
  const nameHdr = 6 + nameRecs.length * 12;
  const nameStrLen = nameRecs.reduce((s, r) => s + r.b.length, 0);
  const nameTbl = new Uint8Array(nameHdr + nameStrLen), nd = new DataView(nameTbl.buffer);
  nd.setUint16(2, nameRecs.length, false); nd.setUint16(4, nameHdr, false);
  let nrOff = 6, nsOff = 0;
  for (const r of nameRecs) {
    nd.setUint16(nrOff, 3, false); nd.setUint16(nrOff+2, 1, false); nd.setUint16(nrOff+4, 0x0409, false);
    nd.setUint16(nrOff+6, r.id, false); nd.setUint16(nrOff+8, r.b.length, false); nd.setUint16(nrOff+10, nsOff, false);
    nameTbl.set(r.b, nameHdr + nsOff); nsOff += r.b.length; nrOff += 12;
  }

  // post table (32 bytes, version 3)
  const post = new Uint8Array(32); new DataView(post.buffer).setUint32(0, 0x00030000, false);

  // Assemble OTF (OTTO signature)
  const tables = { 'CFF ': cffBytes, 'OS/2': os2, cmap: cmapBuf, head, hhea, hmtx, maxp, name: nameTbl, post };
  const tags = Object.keys(tables).sort(), n = tags.length;
  const mp = Math.floor(Math.log2(n)), searchRange = (1 << mp) * 16;
  let off = 12 + n * 16;
  const pos = {}, padded = {};
  for (const t of tags) { pos[t] = off; const p = new Uint8Array((tables[t].length+3)&~3); p.set(tables[t]); padded[t] = p; off += p.length; }
  const result = new Uint8Array(off), dv = new DataView(result.buffer);
  dv.setUint32(0, 0x4F54544F, false); // 'OTTO'
  dv.setUint16(4, n, false); dv.setUint16(6, searchRange, false);
  dv.setUint16(8, mp, false); dv.setUint16(10, n*16-searchRange, false);
  for (let i = 0; i < n; i++) {
    const t = tags[i], d = padded[t], eo = 12 + i*16;
    for (let j = 0; j < 4; j++) result[eo+j] = t.charCodeAt(j) || 0x20;
    let sum = 0; const n4 = Math.floor(d.length/4);
    for (let k = 0; k < n4; k++) sum = (sum + ((d[k*4]<<24)|(d[k*4+1]<<16)|(d[k*4+2]<<8)|d[k*4+3])>>>0)>>>0;
    const rem = d.length % 4; if (rem) { let v = 0; for (let k = 0; k < rem; k++) v |= d[d.length-rem+k]<<(24-k*8); sum = (sum+(v>>>0))>>>0; }
    dv.setUint32(eo+4, sum, false); dv.setUint32(eo+8, pos[t], false); dv.setUint32(eo+12, tables[t].length, false);
    result.set(d, pos[t]);
  }
  // Fix head checksum
  if (pos['head'] != null) {
    const hp = pos['head']; dv.setUint32(hp+8, 0, false);
    let fs = 0; const fn4 = Math.floor(result.length/4);
    for (let i = 0; i < fn4; i++) fs = (fs + dv.getUint32(i*4, false)) >>> 0;
    const fr = result.length % 4; if (fr) { let v = 0; for (let i = 0; i < fr; i++) v |= result[fn4*4+i]<<(24-i*8); fs = (fs+(v>>>0))>>>0; }
    dv.setUint32(hp+8, (0xB1B0AFBA - fs) >>> 0, false);
  }
  return result;
}

// ═══════════════════════════════════════════════════════════════════
// ANY → PFA CONVERSION (accessible from MiniConverter on convert pages)
// ═══════════════════════════════════════════════════════════════════

function _buildPFAFromFont(sfntBytes, type1Font, cffFont, fontName) {
  const clamp16 = v => Math.max(-32768, Math.min(32767, Math.round(v || 0)));
  const sane = s => { let o = ''; for (const ch of String(s||'')) if (/[A-Za-z0-9_.-]/.test(ch)) o += ch; return o || 'Font'; };
  const nameToUni = name => {
    if (!name || !window.glyphNameToUnicode) return null;
    const u = window.glyphNameToUnicode(name);
    return u != null ? (typeof u === 'string' ? u.codePointAt(0) : u) : null;
  };

  // -- Build glyph records from whatever input we have --
  const records = [];
  if (type1Font) {
    // Type1 → PFA: extract paths from Type1
    const encoding = type1Font.encoding || [];
    const seen = new Set();
    let idx = 0;
    records.push({ name: '.notdef', unicode: null, path: [], advanceWidth: 0 });
    seen.add('.notdef');
    // Load .notdef
    const nd = type1Font.loadGlyphByName('.notdef');
    if (nd && nd.path) records[0].path = nd.path;
    if (nd && nd.metrics && Number.isFinite(nd.metrics.advanceWidth)) records[0].advanceWidth = nd.metrics.advanceWidth;
    for (let code = 0; code < 256; code++) {
      const name = encoding[code];
      if (!name || name === '.notdef' || seen.has(name)) continue;
      seen.add(name);
      const g = type1Font.loadGlyphByName(name);
      const adv = g && g.metrics && Number.isFinite(g.metrics.advanceWidth) ? g.metrics.advanceWidth : 0;
      records.push({ name, unicode: nameToUni(name), path: (g && g.path) || [], advanceWidth: adv });
    }
    if (type1Font.charStrings) {
      for (const [name] of type1Font.charStrings) {
        if (seen.has(name)) continue;
        seen.add(name);
        const g = type1Font.loadGlyphByName(name);
        const adv = g && g.metrics && Number.isFinite(g.metrics.advanceWidth) ? g.metrics.advanceWidth : 0;
        records.push({ name, unicode: nameToUni(name), path: (g && g.path) || [], advanceWidth: adv });
      }
    }
  } else if (sfntBytes) {
    // TTF/OTF → PFA: parse SFNT and extract glyphs
    const ttf = new window.TTF(sfntBytes);
    ttf.parse();
    const cffTable = ttf.tables['CFF '];
    let cff = cffFont;
    if (cffTable && !cff) {
      cff = new window.CFFFont(sfntBytes.slice(cffTable.offset, cffTable.offset + cffTable.length));
      cff.parse();
    }
    const numGlyphs = ttf.numGlyphs || (cff && cff.glyphs ? cff.glyphs.length : 0) || 0;
    // Build reverse cmap
    const gidToUni = new Map();
    if (ttf.cmap) {
      for (const [cp, gid] of Object.entries(ttf.cmap)) {
        const cpNum = Number(cp);
        if (!gidToUni.has(gid) && Number.isInteger(cpNum) && cpNum > 0) gidToUni.set(gid, cpNum);
      }
    }
    for (let gid = 0; gid < numGlyphs; gid++) {
      let path = [], adv = 0, name = gid === 0 ? '.notdef' : `glyph${gid}`;
      if (cff) {
        const g = cff.loadGlyphByIndex(gid);
        if (g) { path = g.path || []; adv = (g.metrics && g.metrics.advanceWidth) || 0; }
        if (cff.charset && cff.charset[gid]) name = cff.charset[gid];
      } else {
        const g = ttf.loadGlyph(gid);
        if (g) {
          adv = g.advanceWidth || 0;
          path = pathToCubic(ttfContoursToQuadraticPath(g.contours || []));
        }
      }
      // Try to find a proper glyph name from unicode
      const uni = gidToUni.get(gid) || null;
      if (uni && name.startsWith('glyph') && window.getGlyphNameFromUnicode) {
        const n = window.getGlyphNameFromUnicode(uni);
        if (n) name = n;
      }
      records.push({ name, unicode: uni, path, advanceWidth: adv });
    }
  } else if (cffFont) {
    // Bare CFF → PFA: extract glyphs directly from CFF font object
    const numGlyphs = cffFont.glyphs ? cffFont.glyphs.length : 0;
    for (let gid = 0; gid < numGlyphs; gid++) {
      let path = [], adv = 0, name = gid === 0 ? '.notdef' : `glyph${gid}`;
      const g = cffFont.loadGlyphByIndex(gid);
      if (g) { path = g.path || []; adv = (g.metrics && g.metrics.advanceWidth) || 0; }
      if (cffFont.charset && cffFont.charset[gid]) name = cffFont.charset[gid];
      // Try to find unicode from glyph name
      const uni = nameToUni(name);
      if (uni && name.startsWith('glyph') && window.getGlyphNameFromUnicode) {
        const n = window.getGlyphNameFromUnicode(uni);
        if (n) name = n;
      }
      records.push({ name, unicode: uni, path, advanceWidth: adv });
    }
  }

  if (!records.length) records.push({ name: '.notdef', unicode: null, path: [], advanceWidth: 500 });

  // Scale to 1000 UPM if needed
  const sourceUPM = (type1Font && type1Font.unitsPerEm) || (sfntBytes && (() => { try { const t = new window.TTF(sfntBytes); t.parse(); return t.unitsPerEm; } catch(e) { return 1000; } })()) || 1000;
  const scale = 1000 / (sourceUPM || 1000);
  if (Math.abs(scale - 1) > 0.001) {
    for (const r of records) {
      r.advanceWidth = Math.round(r.advanceWidth * scale);
      r.path = r.path.map(s => {
        if (s.cmd === 'M' || s.cmd === 'L') return { cmd: s.cmd, x: s.x * scale, y: s.y * scale };
        if (s.cmd === 'C') return { cmd: 'C', x1: s.x1*scale, y1: s.y1*scale, x2: s.x2*scale, y2: s.y2*scale, x3: s.x3*scale, y3: s.y3*scale };
        return { cmd: s.cmd };
      });
    }
  }

  // -- Encode Type1 charstring from cubic path --
  function encodeT1Num(n) {
    n = clamp16(n);
    if (n >= -107 && n <= 107) return [n + 139];
    if (n >= 108 && n <= 1131) { const b = n - 108; return [Math.floor(b / 256) + 247, b % 256]; }
    if (n >= -1131 && n <= -108) { const m = -n - 108; return [Math.floor(m / 256) + 251, m % 256]; }
    return [28, (n >> 8) & 0xFF, n & 0xFF];
  }
  function buildCS(path, advWidth) {
    const b = [];
    const pn = n => b.push(...encodeT1Num(n));
    pn(0); pn(Math.round(advWidth || 0)); b.push(13); // hsbw
    let ax = 0, ay = 0; // current integer position
    let spx = 0, spy = 0; // subpath start (integer)
    let started = false;
    const first = (path || []).find(s => s.cmd === 'M');
    if (first) {
      const ix = Math.round(first.x), iy = Math.round(first.y);
      const dx = ix - ax, dy = iy - ay;
      pn(dx); pn(dy); b.push(21);
      ax = ix; ay = iy; spx = ax; spy = ay; started = true;
    }
    for (const s of (path || [])) {
      if (s.cmd === 'M') {
        if (!started) continue;
        const ix = Math.round(s.x), iy = Math.round(s.y);
        const dx = ix - ax, dy = iy - ay;
        if (dx || dy) { pn(dx); pn(dy); b.push(21); ax = ix; ay = iy; }
        spx = ax; spy = ay;
      } else if (s.cmd === 'L') {
        const ix = Math.round(s.x), iy = Math.round(s.y);
        const dx = ix - ax, dy = iy - ay;
        if (dx || dy) { pn(dx); pn(dy); b.push(5); ax = ix; ay = iy; }
      } else if (s.cmd === 'C') {
        const ix1 = Math.round(s.x1), iy1 = Math.round(s.y1);
        const ix2 = Math.round(s.x2), iy2 = Math.round(s.y2);
        const ix3 = Math.round(s.x3), iy3 = Math.round(s.y3);
        pn(ix1-ax); pn(iy1-ay); pn(ix2-ix1); pn(iy2-iy1); pn(ix3-ix2); pn(iy3-iy2);
        b.push(8); ax = ix3; ay = iy3;
      } else if (s.cmd === 'Z') {
        const cdx = spx - ax, cdy = spy - ay;
        if (cdx !== 0 || cdy !== 0) { pn(cdx); pn(cdy); b.push(5); ax = spx; ay = spy; }
        b.push(9);
      }
    }
    b.push(14); // endchar
    return new Uint8Array(b);
  }

  // -- Encrypt charstring --
  function csEncrypt(plain, lenIV) {
    const all = new Uint8Array(lenIV + plain.length);
    all.set(plain, lenIV);
    let r = 4330;
    const out = new Uint8Array(all.length);
    for (let i = 0; i < all.length; i++) { const c = (all[i] ^ (r >> 8)) & 0xFF; out[i] = c; r = ((c + r) * 52845 + 22719) & 0xFFFF; }
    return out;
  }
  function eexecEnc(plain) {
    const all = new Uint8Array(4 + plain.length);
    all.set(plain, 4);
    let r = 55665;
    const out = new Uint8Array(all.length);
    for (let i = 0; i < all.length; i++) { const c = (all[i] ^ (r >> 8)) & 0xFF; out[i] = c; r = ((c + r) * 52845 + 22719) & 0xFFFF; }
    return out;
  }
  function toHex(bytes, cpl) {
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0').toUpperCase()).join('');
    const lines = []; for (let i = 0; i < hex.length; i += cpl) lines.push(hex.slice(i, i + cpl));
    return lines.join('\n');
  }

  // -- Build PFA --
  const psName = sane(fontName);
  const lenIV = 4;

  // Adobe Standard Encoding tables
  const _aseSlot = {
    32:'space',33:'exclam',34:'quotedbl',35:'numbersign',36:'dollar',37:'percent',
    38:'ampersand',39:'quoteright',40:'parenleft',41:'parenright',42:'asterisk',
    43:'plus',44:'comma',45:'hyphen',46:'period',47:'slash',
    48:'zero',49:'one',50:'two',51:'three',52:'four',53:'five',54:'six',55:'seven',
    56:'eight',57:'nine',58:'colon',59:'semicolon',60:'less',61:'equal',62:'greater',
    63:'question',64:'at',
    65:'A',66:'B',67:'C',68:'D',69:'E',70:'F',71:'G',72:'H',73:'I',74:'J',75:'K',
    76:'L',77:'M',78:'N',79:'O',80:'P',81:'Q',82:'R',83:'S',84:'T',85:'U',86:'V',
    87:'W',88:'X',89:'Y',90:'Z',
    91:'bracketleft',92:'backslash',93:'bracketright',94:'asciicircum',95:'underscore',
    96:'quoteleft',
    97:'a',98:'b',99:'c',100:'d',101:'e',102:'f',103:'g',104:'h',105:'i',106:'j',
    107:'k',108:'l',109:'m',110:'n',111:'o',112:'p',113:'q',114:'r',115:'s',116:'t',
    117:'u',118:'v',119:'w',120:'x',121:'y',122:'z',
    123:'braceleft',124:'bar',125:'braceright',126:'asciitilde',
    161:'exclamdown',162:'cent',163:'sterling',164:'fraction',165:'yen',166:'florin',
    167:'section',168:'currency',169:'quotesingle',170:'quotedblleft',
    171:'guillemotleft',172:'guilsinglleft',173:'guilsinglright',174:'fi',175:'fl',
    177:'endash',178:'dagger',179:'daggerdbl',180:'periodcentered',
    182:'paragraph',183:'bullet',184:'quotesinglbase',185:'quotedblbase',
    186:'quotedblright',187:'guillemotright',188:'ellipsis',189:'perthousand',
    191:'questiondown',
    193:'grave',194:'acute',195:'circumflex',196:'tilde',197:'macron',198:'breve',
    199:'dotaccent',200:'dieresis',202:'ring',203:'cedilla',
    205:'hungarumlaut',206:'ogonek',207:'caron',208:'emdash',
    225:'AE',227:'ordfeminine',232:'Lslash',233:'Oslash',234:'OE',235:'ordmasculine',
    241:'ae',245:'dotlessi',248:'lslash',249:'oslash',250:'oe',251:'germandbls'
  };
  const _aseFromUnicode = {
    0x20:'space',0x21:'exclam',0x22:'quotedbl',0x23:'numbersign',0x24:'dollar',
    0x25:'percent',0x26:'ampersand',0x2019:'quoteright',0x28:'parenleft',
    0x29:'parenright',0x2A:'asterisk',0x2B:'plus',0x2C:'comma',0x2D:'hyphen',
    0x2E:'period',0x2F:'slash',0x30:'zero',0x31:'one',0x32:'two',0x33:'three',
    0x34:'four',0x35:'five',0x36:'six',0x37:'seven',0x38:'eight',0x39:'nine',
    0x3A:'colon',0x3B:'semicolon',0x3C:'less',0x3D:'equal',0x3E:'greater',
    0x3F:'question',0x40:'at',
    0x41:'A',0x42:'B',0x43:'C',0x44:'D',0x45:'E',0x46:'F',0x47:'G',0x48:'H',
    0x49:'I',0x4A:'J',0x4B:'K',0x4C:'L',0x4D:'M',0x4E:'N',0x4F:'O',0x50:'P',
    0x51:'Q',0x52:'R',0x53:'S',0x54:'T',0x55:'U',0x56:'V',0x57:'W',0x58:'X',
    0x59:'Y',0x5A:'Z',
    0x5B:'bracketleft',0x5C:'backslash',0x5D:'bracketright',0x5E:'asciicircum',
    0x5F:'underscore',0x2018:'quoteleft',
    0x61:'a',0x62:'b',0x63:'c',0x64:'d',0x65:'e',0x66:'f',0x67:'g',0x68:'h',
    0x69:'i',0x6A:'j',0x6B:'k',0x6C:'l',0x6D:'m',0x6E:'n',0x6F:'o',0x70:'p',
    0x71:'q',0x72:'r',0x73:'s',0x74:'t',0x75:'u',0x76:'v',0x77:'w',0x78:'x',
    0x79:'y',0x7A:'z',
    0x7B:'braceleft',0x7C:'bar',0x7D:'braceright',0x7E:'asciitilde',
    0xA1:'exclamdown',0xA2:'cent',0xA3:'sterling',0x2044:'fraction',0xA5:'yen',
    0x192:'florin',0xA7:'section',0xA4:'currency',0x27:'quotesingle',
    0x201C:'quotedblleft',0xAB:'guillemotleft',0x2039:'guilsinglleft',
    0x203A:'guilsinglright',0xFB01:'fi',0xFB02:'fl',
    0x2013:'endash',0x2020:'dagger',0x2021:'daggerdbl',0xB7:'periodcentered',
    0xB6:'paragraph',0x2022:'bullet',0x201A:'quotesinglbase',0x201E:'quotedblbase',
    0x201D:'quotedblright',0xBB:'guillemotright',0x2026:'ellipsis',0x2030:'perthousand',
    0xBF:'questiondown',
    0x60:'grave',0xB4:'acute',0x2C6:'circumflex',0x2DC:'tilde',0xAF:'macron',
    0x2D8:'breve',0x2D9:'dotaccent',0xA8:'dieresis',0x2DA:'ring',0xB8:'cedilla',
    0x2DD:'hungarumlaut',0x2DB:'ogonek',0x2C7:'caron',0x2014:'emdash',
    0xC6:'AE',0xAA:'ordfeminine',0x141:'Lslash',0xD8:'Oslash',0x152:'OE',
    0xBA:'ordmasculine',0xE6:'ae',0x131:'dotlessi',0x142:'lslash',0xF8:'oslash',
    0x153:'oe',0xDF:'germandbls'
  };
  const _aseNameToSlot = {};
  for (const [s, n] of Object.entries(_aseSlot)) _aseNameToSlot[n] = Number(s);

  // Build charstring map, renaming glyphs to ASE standard names
  const csMap = new Map();
  const usedCSNames = new Set();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    let name;
    if (i === 0) {
      name = '.notdef';
    } else {
      const stdName = r.unicode != null ? _aseFromUnicode[r.unicode] : undefined;
      name = (stdName && !usedCSNames.has(stdName)) ? stdName : (r.name || `g${i}`);
    }
    if (usedCSNames.has(name)) name = r.name || `g${i}`;
    usedCSNames.add(name);
    csMap.set(name, buildCS(r.path, r.advanceWidth));
  }
  if (!csMap.has('.notdef')) csMap.set('.notdef', new Uint8Array([139, 139, 13, 14]));

  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  for (const r of records) {
    for (const s of (r.path || [])) {
      const pts = s.cmd === 'C' ? [[s.x1,s.y1],[s.x2,s.y2],[s.x3,s.y3]] : (s.x !== undefined ? [[s.x,s.y]] : []);
      for (const [x,y] of pts) { if (Number.isFinite(x)&&Number.isFinite(y)) { if(x<xMin)xMin=x; if(x>xMax)xMax=x; if(y<yMin)yMin=y; if(y>yMax)yMax=y; } }
    }
  }
  if (!isFinite(xMin)) { xMin = 0; yMin = 0; xMax = 0; yMax = 0; }

  // Build encoding: place charstrings in their ASE slots
  const codeToName = new Array(256).fill('.notdef');
  const usedSlots = new Set();
  for (const csName of csMap.keys()) {
    if (csName === '.notdef') continue;
    const slot = _aseNameToSlot[csName];
    if (slot !== undefined && !usedSlots.has(slot)) {
      codeToName[slot] = csName;
      usedSlots.add(slot);
    }
  }

  // Build eexec section
  const enc = new TextEncoder();
  const parts = [];
  parts.push(enc.encode(`/lenIV ${lenIV} def\n`));
  parts.push(enc.encode('/RD {string currentfile exch readstring pop} executeonly def\n'));
  parts.push(enc.encode('/ND {noaccess def} executeonly def\n'));
  parts.push(enc.encode('/NP {noaccess put} executeonly def\n'));
  parts.push(enc.encode('/Subrs 0 array\n'));
  parts.push(enc.encode(`/CharStrings ${csMap.size} dict dup begin\n`));
  for (const [name, cs] of csMap) {
    const encrypted = csEncrypt(cs, lenIV);
    parts.push(enc.encode(`/${name} ${encrypted.length} RD `));
    parts.push(encrypted);
    parts.push(enc.encode(' ND\n'));
  }
  parts.push(enc.encode('end\n'));
  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const decrypted = new Uint8Array(totalLen);
  let dOff = 0;
  for (const p of parts) { decrypted.set(p, dOff); dOff += p.length; }
  const hex = toHex(eexecEnc(decrypted), 64);

  let header = `%!PS-AdobeFont-1.0: ${psName} 1.0\n`;
  header += `11 dict begin\n`;
  header += `/FontName /${psName} def\n`;
  header += `/FontType 1 def\n`;
  header += `/PaintType 0 def\n`;
  header += `/StrokeWidth 0 def\n`;
  header += `/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n`;
  header += `/FontBBox [${Math.floor(xMin)} ${Math.floor(yMin)} ${Math.ceil(xMax)} ${Math.ceil(yMax)}] readonly def\n`;
  // Check if any slot has a non-standard glyph name
  let hasNonStandard = false;
  for (let i = 0; i < 256; i++) {
    const cur = codeToName[i];
    if (cur === '.notdef') continue;
    const std = _aseSlot[i] || '.notdef';
    if (cur !== std) { hasNonStandard = true; break; }
  }
  if (!hasNonStandard) {
    header += `/Encoding StandardEncoding def\n`;
  } else {
    header += `/Encoding StandardEncoding 256 array copy\n`;
    for (let code = 0; code < 256; code++) {
      const cur = codeToName[code];
      if (cur === '.notdef') continue;
      const std = _aseSlot[code] || '.notdef';
      if (cur !== std) {
        const n = sane(cur);
        header += `dup ${code} /${n === 'notdef' ? '.notdef' : n} put\n`;
      }
    }
    header += `readonly def\n`;
  }
  header += `/FamilyName (${(fontName||'Font').replace(/[()]/g, '')}) def\n`;
  header += `currentdict end\n`;
  header += `currentfile eexec\n`;
  const footer = '\n0000000000000000000000000000000000000000000000000000000000000000\ncleartomark\n';
  const hBytes = enc.encode(header), hexBytes = enc.encode(hex), fBytes = enc.encode(footer);
  const out = new Uint8Array(hBytes.length + hexBytes.length + fBytes.length);
  out.set(hBytes, 0); out.set(hexBytes, hBytes.length); out.set(fBytes, hBytes.length + hexBytes.length);
  return out;
}

function _buildType1AdapterFromSvgFont(svgFont) {
  const glyphs = Array.isArray(svgFont && svgFont.glyphs) ? svgFont.glyphs : [];
  const glyphMap = new Map();
  for (let i = 0; i < glyphs.length; i++) {
    const glyph = glyphs[i] || {};
    const fallbackName = i === 0 ? '.notdef' : `glyph${i}`;
    glyphMap.set(glyph.name || fallbackName, glyph);
  }
  if (!glyphMap.has('.notdef')) {
    glyphMap.set('.notdef', { name: '.notdef', path: [], advanceWidth: 0 });
  }

  return {
    encoding: [],
    charStrings: glyphMap,
    unitsPerEm: svgFont && svgFont.unitsPerEm ? svgFont.unitsPerEm : 1000,
    loadGlyphByName(name) {
      const glyph = glyphMap.get(name);
      if (!glyph) return null;
      const path = Array.isArray(glyph.path)
        ? glyph.path.map(seg => window.SVGFontUtils && window.SVGFontUtils.cloneSegment
          ? window.SVGFontUtils.cloneSegment(seg)
          : { ...seg })
        : [];
      return {
        path,
        metrics: {
          advanceWidth: Number(glyph.advanceWidth) || 0
        }
      };
    }
  };
}

function _extractSVGMetadataStandalone(svgFont) {
  const meta = Object.assign({
    family: 'SVG Font',
    postScript: '',
    version: '',
    copyright: '',
    license: '',
    licenseUrl: '',
    trademark: '',
    designer: '',
    manufacturer: ''
  }, (svgFont && svgFont.metadata) || {});
  if (!meta.family) meta.family = (svgFont && svgFont.family) || 'SVG Font';
  if (!meta.postScript) meta.postScript = (svgFont && svgFont.postScriptName) || meta.family || '';
  return meta;
}

function _buildGlyphRecordsFromFontStandalone(sfntBytes, type1Font, cffFont, svgFont) {
  const miniTtfContoursToQuadraticPath = (contours) => {
    const path = [];
    for (const pts of contours || []) {
      if (!pts || !pts.length) continue;
      const n = pts.length;
      const get = i => pts[(i + n) % n];
      let s = pts.findIndex(p => p.on);
      let start;
      if (s === -1) {
        const p0 = pts[0], p1 = pts[n - 1];
        start = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
        s = 0;
      } else {
        start = pts[s];
      }
      path.push({ cmd: 'M', x: start.x, y: start.y });
      let i = s + 1;
      while (i < s + 1 + n) {
        const cur = get(i);
        if (cur.on) {
          path.push({ cmd: 'L', x: cur.x, y: cur.y });
          i++;
        } else {
          const nxt = get(i + 1);
          if (nxt.on) {
            path.push({ cmd: 'Q', x1: cur.x, y1: cur.y, x: nxt.x, y: nxt.y });
            i += 2;
          } else {
            path.push({ cmd: 'Q', x1: cur.x, y1: cur.y, x: (cur.x + nxt.x) / 2, y: (cur.y + nxt.y) / 2 });
            i += 1;
          }
        }
      }
      path.push({ cmd: 'Z' });
    }
    return path;
  };
  const miniPathToCubic = (path) => {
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
        out.push({
          cmd: 'C',
          x1: x0 + (2 / 3) * (x1 - x0),
          y1: y0 + (2 / 3) * (y1 - y0),
          x2: x2 + (2 / 3) * (x1 - x2),
          y2: y2 + (2 / 3) * (y1 - y2),
          x3: x2,
          y3: y2
        });
        cx = x2; cy = y2;
      } else if (s.cmd === 'C') {
        out.push({ cmd: 'C', x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, x3: s.x3, y3: s.y3 });
        cx = s.x3; cy = s.y3;
      } else if (s.cmd === 'Z') {
        out.push({ cmd: 'Z' });
      }
    }
    return out;
  };
  const miniScaleCubicPath = (path, scale) => {
    if (!Number.isFinite(scale) || Math.abs(scale - 1) < 1e-9) return (path || []).map(s => ({ ...s }));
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
  };
  const nameToUni = name => {
    if (!name || !window.glyphNameToUnicode) return null;
    const u = window.glyphNameToUnicode(name);
    return u != null ? (typeof u === 'string' ? u.codePointAt(0) : u) : null;
  };
  const reverseCmapFromTTF = (ttf) => {
    const map = new Map();
    if (!ttf || !ttf.cmap) return map;
    for (const [cpText, gid] of Object.entries(ttf.cmap)) {
      const cp = Number(cpText);
      if (!map.has(gid) && Number.isInteger(cp) && cp > 0) map.set(gid, cp);
    }
    return map;
  };

  let sourceUnits = 1000;
  const records = [];

  if (svgFont && Array.isArray(svgFont.glyphs)) {
    sourceUnits = svgFont.unitsPerEm || 1000;
    for (const glyph of svgFont.glyphs) {
      records.push({
        name: glyph.name || (records.length === 0 ? '.notdef' : `glyph${records.length}`),
        unicode: Number.isInteger(glyph.unicode) ? glyph.unicode : null,
        path: Array.isArray(glyph.path)
          ? glyph.path.map(seg => window.SVGFontUtils && window.SVGFontUtils.cloneSegment ? window.SVGFontUtils.cloneSegment(seg) : ({ ...seg }))
          : [],
        advanceWidth: Number(glyph.advanceWidth) || 0
      });
    }
  } else if (type1Font) {
    sourceUnits = type1Font.unitsPerEm || 1000;
    const encoding = type1Font.encoding || [];
    const seen = new Set();
    records.push({ name: '.notdef', unicode: null, path: [], advanceWidth: 0 });
    seen.add('.notdef');
    const nd = type1Font.loadGlyphByName('.notdef');
    if (nd && nd.path) records[0].path = miniPathToCubic(nd.path);
    if (nd && nd.metrics && Number.isFinite(nd.metrics.advanceWidth)) records[0].advanceWidth = nd.metrics.advanceWidth;
    for (let code = 0; code < 256; code++) {
      const name = encoding[code];
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const g = type1Font.loadGlyphByName(name);
      records.push({
        name,
        unicode: nameToUni(name),
        path: miniPathToCubic((g && g.path) || []),
        advanceWidth: g && g.metrics && Number.isFinite(g.metrics.advanceWidth) ? g.metrics.advanceWidth : 0
      });
    }
    if (type1Font.charStrings) {
      for (const [name] of type1Font.charStrings) {
        if (seen.has(name)) continue;
        seen.add(name);
        const g = type1Font.loadGlyphByName(name);
        records.push({
          name,
          unicode: nameToUni(name),
          path: miniPathToCubic((g && g.path) || []),
          advanceWidth: g && g.metrics && Number.isFinite(g.metrics.advanceWidth) ? g.metrics.advanceWidth : 0
        });
      }
    }
  } else if (sfntBytes) {
    const ttf = new window.TTF(sfntBytes);
    ttf.parse();
    sourceUnits = ttf.unitsPerEm || 1000;
    let parsedCff = cffFont;
    if (ttf.isCFF) {
      const cffTable = ttf.tables['CFF '];
      if (cffTable && !parsedCff) {
        parsedCff = new window.CFFFont(sfntBytes.slice(cffTable.offset, cffTable.offset + cffTable.length));
        parsedCff.parse();
      }
    }
    const reverseCmap = reverseCmapFromTTF(ttf);
    const count = parsedCff ? (parsedCff.glyphCount || (parsedCff.glyphOrder || []).length) : (ttf.numGlyphs || 0);
    for (let gid = 0; gid < count; gid++) {
      if (parsedCff) {
        const g = parsedCff.loadGlyphByIndex(gid);
        const name = (parsedCff.glyphOrder && parsedCff.glyphOrder[gid]) || (g && g.name) || (gid === 0 ? '.notdef' : `glyph${gid}`);
        const unicode = nameToUni(name) ?? reverseCmap.get(gid) ?? null;
        records.push({
          name,
          unicode,
          path: miniPathToCubic((g && g.path) || []),
          advanceWidth: g && g.metrics && Number.isFinite(g.metrics.advanceWidth) ? g.metrics.advanceWidth : 0
        });
      } else {
        const g = ttf.loadGlyph(gid);
        const unicode = reverseCmap.get(gid) ?? null;
        records.push({
          name: gid === 0 ? '.notdef' : `glyph${gid}`,
          unicode,
          path: miniPathToCubic(miniTtfContoursToQuadraticPath((g && g.contours) || [])),
          advanceWidth: g && Number.isFinite(g.advanceWidth) ? g.advanceWidth : 0
        });
      }
    }
  }

  if (!records.length || records[0].name !== '.notdef') {
    records.unshift({ name: '.notdef', unicode: null, path: [], advanceWidth: 500 });
  }

  const outputUnitsPerEm = Math.max(16, Math.min(16384, Math.round(sourceUnits || 1000)));
  const scale = outputUnitsPerEm / Math.max(1, sourceUnits || outputUnitsPerEm);
  if (Math.abs(scale - 1) > 1e-9) {
    for (const record of records) {
      record.path = miniScaleCubicPath(record.path, scale);
      record.advanceWidth = Math.round((record.advanceWidth || 0) * scale);
    }
  }

  const cmapPairs = [];
  for (let gid = 1; gid < records.length; gid++) {
    const cp = records[gid].unicode;
    if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF)) {
      cmapPairs.push({ cp, gid });
    }
  }

  return { records, cmapPairs, unitsPerEm: outputUnitsPerEm };
}

class MiniConverter {
  constructor(targetFormat) {
    this.targetFormat = targetFormat;
    this.convertedBlob = null;
    this.originalFileName = '';
  }

  async convertFile(file) {
    this.originalFileName = file.name;
    const arrayBuffer = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    try {
      const result = await this.processFont(bytes);

      // Store converted blob
      this.convertedBlob = new Blob([result.converted], {
        type: 'application/octet-stream'
      });

      return {
        fontName: result.fontName,
        glyphCount: result.glyphCount,
        previewData: result.previewData,
        metadata: result.metadata || {},
        success: true
      };
    } catch (error) {
      if (error && error.message === 'FONT_IMPORT_FAILED') {
        throw new Error('Oops, something went wrong');
      }
      throw new Error(`Conversion failed: ${error.message}`);
    }
  }

  async processFont(bytes) {
    let sfntBytes = null;
    let ttf = null;
    let cffFont = null;
    let type1Font = null;
    let svgFont = null;
    let fontName = 'Unknown Font';
    let glyphCount = 0;
    let metadata = { license: '', copyright: '', version: '', designer: '', manufacturer: '' };

    // Detect and parse input format
    const signature = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    const extHint = detectContainerExtHint('', bytes);

    // WOFF
    if (signature === 0x774F4646) {
      sfntBytes = await decodeWOFFToSfnt(bytes);
      ttf = new window.TTF(sfntBytes);
      ttf.parse();
      const nameRec = ttf.tables['name'];
      fontName = nameRec ? 'Font' : 'Unknown';
      glyphCount = ttf.numGlyphs || 0;
    }
    // WOFF2
    else if (signature === 0x774F4632) {
      sfntBytes = await decodeWOFF2ToSfnt(bytes);
      ttf = new window.TTF(sfntBytes);
      ttf.parse();
      const nameRec = ttf.tables['name'];
      fontName = nameRec ? 'Font' : 'Unknown';
      glyphCount = ttf.numGlyphs || 0;
    }
    // TTF/OTF (SFNT)
    else if (signature === 0x00010000 || signature === 0x4F54544F || signature === 0x74727565) {
      sfntBytes = bytes;
      ttf = new window.TTF(bytes);

      const cffTable = ttf.tables['CFF '];
      ttf.parse();
      if (cffTable) {
        const cffData = bytes.slice(cffTable.offset, cffTable.offset + cffTable.length);
        cffFont = new window.CFFFont(cffData);
        fontName = cffFont.name || 'Unknown';
        glyphCount = cffFont.glyphs?.length || 0;
      } else {
        const nameRec = ttf.tables['name'];
        fontName = nameRec ? 'Font' : 'Unknown';
        glyphCount = ttf.numGlyphs || 0;
      }
    }
    // CFF
    else if (bytes[0] === 0x01 && bytes[1] === 0x00) {
      cffFont = new window.CFFFont(bytes);
      cffFont.parse();
      fontName = cffFont.name || 'Unknown';
      glyphCount = cffFont.glyphs?.length || 0;
      // Build TTF from CFF glyphs for preview (adapter delegates to CFF's own methods)
      sfntBytes = _buildTTFFromType1({
        encoding: [],
        charStrings: cffFont.charStrings || new Map(),
        unitsPerEm: cffFont.unitsPerEm || 1000,
        loadGlyphByName(name) { return cffFont.loadGlyphByName(name); }
      }, fontName);
    }
    // Type1 (PFA/PFB)
    else if ((bytes[0] === 0x80 && (bytes[1] === 0x01 || bytes[1] === 0x02)) || bytes[0] === 0x25 || extHint === 'pfa') {
      type1Font = new window.Type1Font(bytes);
      type1Font.parse();

      // Extract font name from PFA header (/FontName /Name def)
      try {
        const headerBytes = (type1Font && type1Font.bytes) ? type1Font.bytes : bytes;
        const headerText = new TextDecoder('latin1').decode(headerBytes.slice(0, Math.min(headerBytes.length, 4096)));
        const nameMatch = headerText.match(/\/FontName\s+\/(\S+)/);
        fontName = nameMatch ? nameMatch[1] : 'Unknown';
      } catch (e) { fontName = 'Unknown'; }
      glyphCount = type1Font.charStrings.size;

      sfntBytes = _buildTTFFromType1(type1Font, fontName);
    }
    // SVG font
    else {
      if (extHint === 'svg') {
        if (!window.SVGFontUtils || typeof window.SVGFontUtils.parseSvgFont !== 'function') {
          throw new Error('SVG support not loaded');
        }
        svgFont = window.SVGFontUtils.parseSvgFont(bytes);
        fontName = svgFont.family || svgFont.postScriptName || 'SVG Font';
        glyphCount = Array.isArray(svgFont.glyphs) ? svgFont.glyphs.length : 0;
        metadata = _extractSVGMetadataStandalone(svgFont);
        sfntBytes = _buildTTFFromType1(
          _buildType1AdapterFromSvgFont(svgFont),
          metadata.family || fontName
        );
      } else {
        throw new Error('Unsupported font format');
      }
    }

    // Convert to target format
    let converted, previewData;
    const needsSvgRecords = this.targetFormat === 'cff' || this.targetFormat === 'pfa' ||
      this.targetFormat === 'pfb' || this.targetFormat === 'svg';
    const svgRecordsData = needsSvgRecords
      ? _buildGlyphRecordsFromFontStandalone(sfntBytes, type1Font, cffFont, svgFont)
      : null;

    switch (this.targetFormat) {
      case 'ttf':
      case 'otf':
        if (!sfntBytes) throw new Error('Cannot convert to TTF/OTF from this format');
        converted = sfntBytes;
        previewData = sfntBytes;
        break;

      case 'woff':
        if (!sfntBytes) throw new Error('Cannot convert to WOFF from this format');
        converted = await encodeSfntToWOFF(sfntBytes);
        previewData = sfntBytes; // Preview uses decoded SFNT
        break;

      case 'woff2':
        if (!sfntBytes) throw new Error('Cannot convert to WOFF2 from this format');
        converted = await encodeSfntToWOFF2(sfntBytes);
        previewData = sfntBytes; // Preview uses decoded SFNT
        break;

      case 'cff':
        if (cffFont) {
          converted = bytes; // Already CFF
          previewData = this.wrapCFFInOTF(bytes);
        } else if (svgRecordsData) {
          converted = buildCFFFromGlyphRecords(svgRecordsData.records, fontName);
          previewData = this.wrapCFFInOTF(converted);
        } else {
          throw new Error('Cannot extract CFF from this font');
        }
        break;

      case 'pfa':
      case 'pfb': {
        const pfaBytes = svgRecordsData && !type1Font && !cffFont
          ? buildType1FromGlyphRecords(svgRecordsData.records, fontName, fontName, metadata)
          : _buildPFAFromFont(sfntBytes, type1Font, cffFont, fontName);
        converted = pfaBytes;
        previewData = sfntBytes || (type1Font ? _buildTTFFromType1(type1Font, fontName) : (cffFont ? this.wrapCFFInOTF(bytes) : null));
        break;
      }

      case 'svg':
        if (!window.SVGFontUtils || typeof window.SVGFontUtils.buildSvgFontFromGlyphRecords !== 'function') {
          throw new Error('SVG support not loaded');
        }
        if (!svgRecordsData) {
          throw new Error('Cannot convert to SVG from this format');
        }
        converted = window.SVGFontUtils.buildSvgFontFromGlyphRecords(svgRecordsData.records, {
          family: metadata.family || fontName,
          postScriptName: metadata.postScript || fontName,
          unitsPerEm: 1000,
          defaultAdvanceWidth: svgRecordsData.records.find(r => r.name === '.notdef')?.advanceWidth || 1000,
          metadata
        });
        previewData = sfntBytes;
        break;

      default:
        throw new Error(`Unknown target format: ${this.targetFormat}`);
    }

    // Extract metadata (license, copyright, version) from whichever font we parsed
    if (ttf && ttf.tables['name']) {
      const v = ttf.table('name'), buf = ttf.buf, dv = ttf.dv;
      let off = v.byteOffset;
      const count = dv.getUint16(off + 2, false), stringOff = dv.getUint16(off + 4, false);
      off += 6;
      const nameMap = { 0: 'copyright', 5: 'version', 7: 'trademark', 8: 'manufacturer', 9: 'designer', 13: 'license', 14: 'licenseUrl' };
      for (let i = 0; i < count; i++) {
        const platformID = dv.getUint16(off, false), encodingID = dv.getUint16(off + 2, false);
        const nameID = dv.getUint16(off + 6, false), length = dv.getUint16(off + 8, false);
        const strOffset = dv.getUint16(off + 10, false); off += 12;
        const field = nameMap[nameID];
        if (!field || metadata[field]) continue;
        const dataStart = v.byteOffset + stringOff + strOffset;
        const strData = new Uint8Array(buf, dataStart, length);
        let str = '';
        if (platformID === 3 || (platformID === 0 && encodingID >= 3))
          for (let j = 0; j + 1 < strData.length; j += 2) str += String.fromCharCode((strData[j] << 8) | strData[j + 1]);
        else
          for (let j = 0; j < strData.length; j++) str += String.fromCharCode(strData[j]);
        if (str.trim()) metadata[field] = str.trim();
      }
    } else if (type1Font && type1Font.bytes) {
      try {
        const hdr = new TextDecoder('latin1').decode(type1Font.bytes.slice(0, Math.min(type1Font.bytes.length, 8192)));
        const lm = hdr.match(/%+\s*License:\s*(.+?)(?:\n|$)/i);
        if (lm) metadata.license = lm[1].trim();
        const lum = hdr.match(/%+\s*License\s+URL:\s*(.+?)(?:\n|$)/i);
        if (lum) metadata.licenseUrl = lum[1].trim();
        const cm = hdr.match(/%+\s*Copyright:\s*(.+?)(?:\n|$)/i);
        if (cm) metadata.copyright = cm[1].trim();
        if (!metadata.license) { const nm = hdr.match(/\/Notice\s*\(([^)]+)\)/); if (nm) metadata.license = nm[1].trim(); }
        if (!metadata.copyright) { const nm = hdr.match(/\/Notice\s*\(([^)]+)\)/); if (nm) metadata.copyright = nm[1].trim(); }
      } catch(e) {}
    }

    return { fontName, glyphCount, converted, previewData, metadata };
  }

  // Wrap CFF in minimal OTF for preview
  wrapCFFInOTF(cffBytes) {
    return _wrapCFFInOTF(cffBytes);
  }

  download() {
    if (!this.convertedBlob) {
      throw new Error('No converted file available');
    }

    const url = URL.createObjectURL(this.convertedBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = this.originalFileName.replace(/\.[^.]+$/, '') + '.' + this.targetFormat;
    a.click();
    URL.revokeObjectURL(url);
  }

  applyFontToPreview(previewData, previewElementId) {
    // Detect mime type from actual preview data bytes (previewData may differ from targetFormat,
    // e.g. PFA output uses TTF for preview since browsers can't render Type1 directly)
    let mimeType = 'application/octet-stream';
    if (previewData && previewData.length >= 4) {
      const sig = (previewData[0] << 24 | previewData[1] << 16 | previewData[2] << 8 | previewData[3]) >>> 0;
      if (sig === 0x00010000 || sig === 0x74727565) mimeType = 'font/ttf';
      else if (sig === 0x4F54544F) mimeType = 'font/otf';
      else if (sig === 0x774F4646) mimeType = 'font/woff';
      else if (sig === 0x774F4632) mimeType = 'font/woff2';
    }

    const blob = new Blob([previewData], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const fontFace = new FontFace('PreviewFont', `url(${url})`);

    fontFace.load().then(loaded => {
      document.fonts.add(loaded);
      const element = document.getElementById(previewElementId);
      if (element) {
        element.style.fontFamily = 'PreviewFont';
      }
    }).catch(err => {
      console.error('Font preview failed:', err);
    });
  }
}

// Expose MiniConverter for use in conversion pages
window.MiniConverter = MiniConverter;
window.supportsWoff2Export = window.supportsWoff2Export || function supportsWoff2Export() { return true; };
