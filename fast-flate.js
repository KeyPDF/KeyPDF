/*!
 * fast-flate - a fast, pure-JavaScript DEFLATE / zlib / gzip library with an
 * fflate-compatible API. Works in Node.js and browsers (Uint8Array only).
 *
 * UMD build (CommonJS / AMD / browser global `fastflate`), generated from
 * fast-flate.mjs by `node build.js` - do not edit by hand.
 *
 * ---------------------------------------------------------------------------
 * Why this is fast (overview of the main techniques; details inline below):
 *
 *  Decompression
 *   - 32-bit bit buffer refilled branch-free with a 4-byte load
 *     (`bb |= word << bc; p += (31 - bc) >> 3; bc |= 24`) so one refill covers
 *     a whole literal/length symbol + its extra bits.
 *   - Two-level Huffman decode tables (10-bit root for literal/length, 8-bit
 *     root for distances) whose entries are *pre-decoded*: one Int32 holds the
 *     code length, the symbol kind, the base length/distance and the number of
 *     extra bits, so the hot loop needs no secondary lookup arrays.
 *   - Tables are built with counting sort + stride filling (no per-code loops
 *     over the full 2^15 space) and reuse module-level typed arrays (no GC).
 *   - Output buffer is pre-sized (gzip ISIZE when available) and grown by
 *     doubling; match copies are 4x unrolled and overlap-safe.
 *
 *  Compression
 *   - LZ77 with a multiplicative 4-byte hash (Math.imul) and hash chains held
 *     in a reused Int32Array; absolute positions avoid window sliding.
 *   - Levels 1-3 use greedy parsing (level 1 has no chain at all and skips
 *     hash insertion inside long matches); levels 4-9 use zlib-style lazy
 *     evaluation with tunable chain/nice/good/lazy limits.
 *   - Matches are stored as a single packed Int32 (length code, length extra,
 *     distance code, distance extra) with symbol frequencies counted on the
 *     fly, so block emission is pure table lookups.
 *   - Huffman code lengths via an O(n) in-place Moffat-Katajainen build on a
 *     typed-array-sorted frequency list, with Kraft-sum length limiting.
 *   - Each block is emitted as dynamic, fixed or stored, whichever is
 *     smallest (computed exactly from the frequencies before writing).
 *   - Bit writer keeps a 32-bit accumulator in locals and flushes 16 bits at a
 *     time; output buffer is allocated once at its worst-case bound.
 * ---------------------------------------------------------------------------
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory();
  else if (typeof define === 'function' && define.amd) define([], factory);
  else {
    root.fastflate = factory();
    if (!root.fflate) root.fflate = root.fastflate;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function () {
'use strict';


// ============================================================================
// Shared constants and tables
// ============================================================================

const u8 = Uint8Array, u16 = Uint16Array, i32 = Int32Array;

// Length codes 257..285 (index 0..28): base length and number of extra bits
const LBASE = new u16([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LEXT = new u8([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
// Distance codes 0..29: base distance and number of extra bits
const DBASE = new u16([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DEXT = new u8([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);
// Order of code length code lengths in a dynamic block header
const CLORD = new u8([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

// 8-bit reversal table, used to build LSB-first Huffman codes
const REV8 = new u8(256);
for (let i = 0; i < 256; ++i) {
  let r = 0;
  for (let k = 0, x = i; k < 8; ++k, x >>= 1) r = (r << 1) | (x & 1);
  REV8[i] = r;
}
const rev = (c, l) => ((REV8[c & 255] << 8) | REV8[c >>> 8]) >>> (16 - l);

// Fixed Huffman code lengths
const FLEN = new u8(320);
for (let i = 0; i < 144; ++i) FLEN[i] = 8;
for (let i = 144; i < 256; ++i) FLEN[i] = 9;
for (let i = 256; i < 280; ++i) FLEN[i] = 7;
for (let i = 280; i < 288; ++i) FLEN[i] = 8;
for (let i = 288; i < 320; ++i) FLEN[i] = 5;

// ============================================================================
// Errors (fflate-compatible codes / messages)
// ============================================================================

const EC = [
  'unexpected EOF',
  'invalid block type',
  'invalid length/literal',
  'invalid distance',
  'stream finished',
  'no stream handler',
  , // 6: message supplied by caller
  'no callback',
  'invalid UTF-8 data',
  'extra field too long',
  'date not in range 1980-2099',
  'filename too long',
  'stream finishing',
  'invalid zip data'
];

/** Error codes, same numbering as fflate's `FlateErrorCode`. */
const FlateErrorCode = {
  UnexpectedEOF: 0,
  InvalidBlockType: 1,
  InvalidLengthLiteral: 2,
  InvalidDistance: 3,
  StreamFinished: 4,
  NoStreamHandler: 5,
  InvalidHeader: 6,
  NoCallback: 7,
  InvalidUTF8: 8,
  ExtraFieldTooLong: 9,
  InvalidDate: 10,
  FilenameTooLong: 11,
  StreamFinishing: 12,
  InvalidZipData: 13,
  UnknownCompressionMethod: 14
};

function err(code, msg) {
  const e = new Error(msg || EC[code]);
  e.code = code;
  if (Error.captureStackTrace) Error.captureStackTrace(e, err);
  throw e;
}

// ============================================================================
// Checksums
// ============================================================================

// CRC-32 (slicing-by-8). Eight 256-entry tables, processed 8 bytes per step.
const CRCT = new i32(2048);
for (let n = 0; n < 256; ++n) {
  let c = n;
  for (let k = 0; k < 8; ++k) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  CRCT[n] = c;
}
for (let n = 0; n < 256; ++n) {
  let c = CRCT[n];
  for (let t = 1; t < 8; ++t) {
    c = CRCT[c & 255] ^ (c >>> 8);
    CRCT[t * 256 + n] = c;
  }
}
const C0 = CRCT.subarray(0, 256), C1 = CRCT.subarray(256, 512), C2 = CRCT.subarray(512, 768), C3 = CRCT.subarray(768, 1024),
  C4 = CRCT.subarray(1024, 1280), C5 = CRCT.subarray(1280, 1536), C6 = CRCT.subarray(1536, 1792), C7 = CRCT.subarray(1792, 2048);

function crc32(crc, d, s, e) {
  let c = ~crc;
  const e8 = e - 7;
  while (s < e8) {
    const a = c ^ (d[s] | (d[s + 1] << 8) | (d[s + 2] << 16) | (d[s + 3] << 24));
    c = C7[a & 255] ^ C6[(a >>> 8) & 255] ^ C5[(a >>> 16) & 255] ^ C4[a >>> 24] ^
      C3[d[s + 4]] ^ C2[d[s + 5]] ^ C1[d[s + 6]] ^ C0[d[s + 7]];
    s += 8;
  }
  while (s < e) c = C0[(c ^ d[s++]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

// Adler-32. Chunk size keeps the sums inside the 31-bit SMI range.
function adler32(a, d, s, e) {
  let A = a & 0xffff, B = a >>> 16;
  while (s < e) {
    const n = Math.min(e, s + 3800);
    for (; s < n; ++s) { A += d[s]; B += A; }
    A %= 65521; B %= 65521;
  }
  return ((B << 16) | A) >>> 0;
}

// ============================================================================
// Inflate
// ============================================================================
//
// Decode table entry layout (Int32):
//   bits 0-3   number of bits to consume (0 => link to a sub-table)
//   bits 4-7   number of extra bits (length/distance), or sub-table bits
//   lit/len:   bits 8-9 kind (0 literal, 1 length, 2 end-of-block, 3 invalid)
//              bits 10+ literal byte or base length
//   distance:  bit 8 invalid flag, bits 9+ base distance
//   link:      bits 8+ sub-table offset
//   precode:   bits 8+ symbol

const LSYM = new i32(288), DSYM = new i32(32), PSYM = new i32(19);
for (let i = 0; i < 256; ++i) LSYM[i] = i << 10;
LSYM[256] = 0x200;
for (let i = 0; i < 29; ++i) LSYM[257 + i] = (LBASE[i] << 10) | 0x100 | (LEXT[i] << 4);
LSYM[286] = LSYM[287] = 0x300;
for (let i = 0; i < 30; ++i) DSYM[i] = (DBASE[i] << 9) | (DEXT[i] << 4);
DSYM[30] = DSYM[31] = 0x100;
for (let i = 0; i < 19; ++i) PSYM[i] = i << 8;
const LINV = 0x301, DINV = 0x101, PINV = (31 << 8) | 1;

const LROOT = 10, DROOT = 8;
// Generous bounds: root table + one maximal sub-table per possible symbol
const LT = new i32((1 << LROOT) + 288 * (1 << (15 - LROOT)));
const DT = new i32((1 << DROOT) + 32 * (1 << (15 - DROOT)));
const PT = new i32(128);

const BL_COUNT = new u16(16), BL_OFFS = new u16(16), BL_SORT = new u16(320);

// Build a two-level decode table from code lengths lens[off .. off+n).
function buildTable(lens, off, n, tmpl, t, rb, inv) {
  const count = BL_COUNT;
  count.fill(0);
  for (let i = 0; i < n; ++i) count[lens[off + i]]++;
  count[0] = 0;
  let max = 15;
  while (max > 0 && !count[max]) --max;
  let left = 1;
  for (let l = 1; l <= 15; ++l) {
    left = (left << 1) - count[l];
    if (left < 0) err(6, 'invalid Huffman code lengths (over-subscribed)');
  }
  // Incomplete codes are only legal for a single code of length 1 (RFC 1951 / zlib)
  if (left > 0 && max > 1) err(6, 'invalid Huffman code lengths (incomplete)');
  const size = 1 << rb, rmask = size - 1;
  if (left > 0) t.fill(inv, 0, size);
  const offs = BL_OFFS, sorted = BL_SORT;
  offs[1] = 0;
  for (let l = 1; l < 15; ++l) offs[l + 1] = offs[l] + count[l];
  for (let i = 0; i < n; ++i) {
    const l = lens[off + i];
    if (l) sorted[offs[l]++] = i;
  }
  let code = 0, k = 0, next = size, low = -1, sub = 0, sbits = 0;
  for (let l = 1; l <= max; ++l) {
    while (count[l]) {
      const sym = sorted[k++];
      const r = rev(code, l);
      if (l <= rb) {
        const ent = tmpl[sym] | l;
        for (let j = r; j < size; j += 1 << l) t[j] = ent;
      } else {
        const lo = r & rmask;
        if (lo !== low) {
          // new sub-table: size it to hold every remaining code with this prefix
          low = lo;
          let cur = l - rb, avail = 1 << cur;
          while (cur + rb < max) {
            avail -= count[cur + rb];
            if (avail <= 0) break;
            ++cur;
            avail <<= 1;
          }
          sbits = cur;
          sub = next;
          next += 1 << cur;
          t[lo] = (sub << 8) | (cur << 4);
        }
        const ent = tmpl[sym] | (l - rb), end = sub + (1 << sbits);
        for (let j = sub + (r >>> rb); j < end; j += 1 << (l - rb)) t[j] = ent;
      }
      ++code;
      count[l]--;
    }
    code <<= 1;
  }
}

// Fixed-Huffman decode tables (built once)
const FLT = new i32(1 << LROOT), FDT = new i32(1 << DROOT);
buildTable(FLEN, 0, 288, LSYM, FLT, LROOT, LINV);
buildTable(FLEN, 288, 32, DSYM, FDT, DROOT, DINV);

const CLENS = new u8(320), PLENS = new u8(19);

// Results of the last inflt() call
let _ip = 0, _ol = 0, _out = null, _bbit = 0, _bop = 0;
// Thrown (streaming mode only) when more input is needed to finish a block
const MORE = { more: true };

function grow(out, op, need) {
  let nl = out.length * 2;
  if (nl < need) nl = need;
  if (nl < 4096) nl = 4096;
  const n = new u8(nl);
  n.set(out.subarray(0, op));
  return n;
}

/**
 * Raw DEFLATE decoder.
 * d: input, ip/ibit: start byte and bit offset, dl: input end (exclusive)
 * out: output buffer (may be reallocated), op: write position (bytes before
 * op are history usable by back-references, e.g. a preset dictionary)
 * strm: streaming mode - throw MORE instead of failing when input runs out.
 * Returns the (possibly new) output buffer; _ol = output end, _ip = end of input.
 */
function inflt(d, ip, ibit, dl, out, op, strm) {
  let p = ip, bb = 0, bc = 0, olen = out.length, fin = 0;
  _bbit = ip * 8 + ibit; _bop = op; _out = out;
  // REFILL: guarantees >= 24 valid bits in bb (zero-padded past the end)
  if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
  else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
  bb >>>= ibit; bc -= ibit;
  do {
    if (strm) { _bbit = p * 8 - bc; _bop = op; _out = out; }
    if (bc < 17) {
      if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
      else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
    }
    fin = bb & 1;
    const type = (bb >>> 1) & 3;
    bb >>>= 3; bc -= 3;
    if (type === 0) {
      // ---- stored block ----
      const drop = bc & 7;
      bb >>>= drop; bc -= drop;
      let q = p - (bc >> 3);
      bb = 0; bc = 0;
      if (q + 4 > dl) { if (strm) throw MORE; err(0); }
      const len = d[q] | (d[q + 1] << 8), nlen = d[q + 2] | (d[q + 3] << 8);
      if (len !== (nlen ^ 0xffff)) err(6, 'invalid stored block lengths');
      q += 4;
      if (q + len > dl) { if (strm) throw MORE; err(0); }
      if (op + len > olen) { out = grow(out, op, op + len); olen = out.length; }
      if (len > 32) out.set(d.subarray(q, q + len), op);
      else for (let i = 0; i < len; ++i) out[op + i] = d[q + i];
      op += len;
      p = q + len;
      continue;
    }
    let lt, dt;
    if (type === 1) { lt = FLT; dt = FDT; }
    else if (type === 2) {
      // ---- dynamic block header ----
      if (bc < 14) {
        if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
        else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
      }
      const hlit = (bb & 31) + 257, hdist = ((bb >>> 5) & 31) + 1, hclen = ((bb >>> 10) & 15) + 4;
      bb >>>= 14; bc -= 14;
      if (hlit > 286 || hdist > 30) err(6, 'invalid dynamic block header');
      PLENS.fill(0);
      for (let i = 0; i < hclen; ++i) {
        if (bc < 3) {
          if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
          else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
        }
        PLENS[CLORD[i]] = bb & 7;
        bb >>>= 3; bc -= 3;
      }
      buildTable(PLENS, 0, 19, PSYM, PT, 7, PINV);
      const tot = hlit + hdist;
      for (let i = 0; i < tot;) {
        if (bc < 14) {
          if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
          else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
        }
        const e = PT[bb & 127], nb = e & 15, sym = e >>> 8;
        bb >>>= nb; bc -= nb;
        if (sym < 16) CLENS[i++] = sym;
        else {
          let rep, v = 0;
          if (sym === 16) {
            if (i === 0) err(6, 'invalid code length repeat');
            v = CLENS[i - 1];
            rep = 3 + (bb & 3); bb >>>= 2; bc -= 2;
          } else if (sym === 17) {
            rep = 3 + (bb & 7); bb >>>= 3; bc -= 3;
          } else if (sym === 18) {
            rep = 11 + (bb & 127); bb >>>= 7; bc -= 7;
          } else err(6, 'invalid code lengths code');
          if (i + rep > tot) err(6, 'invalid code length repeat');
          const e2 = i + rep;
          while (i < e2) CLENS[i++] = v;
        }
      }
      if (!CLENS[256]) err(6, 'missing end-of-block code');
      buildTable(CLENS, 0, hlit, LSYM, LT, LROOT, LINV);
      buildTable(CLENS, hlit, hdist, DSYM, DT, DROOT, DINV);
      lt = LT; dt = DT;
    } else err(1);

    // ---- Huffman-coded data: the hot loop ----
    const lm = (1 << LROOT) - 1, dm = (1 << DROOT) - 1;
    for (;;) {
      if (bc < 20) {
        if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
        else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
      }
      let e = lt[bb & lm];
      if ((e & 15) === 0) { bb >>>= LROOT; bc -= LROOT; e = lt[(e >>> 8) + (bb & ((1 << ((e >>> 4) & 15)) - 1))]; }
      let nb = e & 15;
      bb >>>= nb; bc -= nb;
      const kind = e & 0x300;
      if (kind === 0) {
        // literal
        if (op >= olen) { out = grow(out, op, op + 1); olen = out.length; }
        out[op++] = e >>> 10;
        continue;
      }
      if (kind === 0x100) {
        // length / distance pair
        nb = (e >>> 4) & 15;
        const len = (e >>> 10) + (bb & ((1 << nb) - 1));
        bb >>>= nb; bc -= nb;
        if (bc < 15) {
          if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
          else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
        }
        e = dt[bb & dm];
        if ((e & 15) === 0) { bb >>>= DROOT; bc -= DROOT; e = dt[(e >>> 8) + (bb & ((1 << ((e >>> 4) & 15)) - 1))]; }
        nb = e & 15;
        bb >>>= nb; bc -= nb;
        if (e & 0x100) err(3);
        nb = (e >>> 4) & 15;
        if (bc < nb) {
          if (p + 4 <= dl) { bb |= (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) << bc; p += (31 - bc) >> 3; bc |= 24; }
          else while (bc < 24) { if (p < dl) bb |= d[p] << bc; else if (strm) throw MORE; else if (p > dl + 8) err(0); ++p; bc += 8; }
        }
        const dist = (e >>> 9) + (bb & ((1 << nb) - 1));
        bb >>>= nb; bc -= nb;
        if (dist > op) err(3);
        const end = op + len;
        if (end > olen) { out = grow(out, op, end); olen = out.length; }
        let s = op - dist;
        if (len > 32 && dist >= len) {
          out.copyWithin(op, s, s + len);
          op = end;
        } else if (len > 32 && dist === 1) {
          out.fill(out[s], op, end);
          op = end;
        } else if (len > 32 && dist >= 16) {
          // overlapping: the pattern repeats every `dist` bytes; copy it in doubling chunks
          let n = dist;
          out.copyWithin(op, s, op);
          op += n;
          while (op + n < end) { out.copyWithin(op, s, op); op += n; n += n; }
          out.copyWithin(op, s, s + (end - op));
          op = end;
        } else {
          // overlap-safe: every byte read was written before it is needed
          const e4 = end - 3;
          while (op < e4) {
            out[op] = out[s]; out[op + 1] = out[s + 1]; out[op + 2] = out[s + 2]; out[op + 3] = out[s + 3];
            op += 4; s += 4;
          }
          while (op < end) out[op++] = out[s++];
        }
        continue;
      }
      if (kind === 0x200) break; // end of block
      err(2);
    }
  } while (!fin);
  _ip = p - (bc >> 3);
  if (_ip > dl) err(0);
  _ol = op; _out = out;
  return out;
}

// Finish a decoder output buffer: exact-size result (copy only if needed)
function fin(out, s, e, user) {
  if (user) return out.subarray(s, e);
  return s === 0 && e === out.length ? out : out.slice(s, e);
}

// Reused decode buffer for one-shot inflates; dropped if it grows past SCRATCH_MAX
let SCRATCH = new u8(0);
const SCRATCH_MAX = 1 << 26;

// Inflate raw deflate data starting at `s` (header already skipped).
function inflateFrom(data, s, opts, sizeHint) {
  const dict = opts && opts.dictionary;
  const user = opts && opts.out;
  const dl = dict ? Math.min(dict.length, 32768) : 0;
  let out, op = 0;
  // Size guess: ~4x for compressed blocks; a stream that starts with a stored
  // block is most likely incompressible data, so guess ~1x (grows if wrong).
  if (sizeHint < 0) sizeHint = (data.length - s) * ((data[s] & 6) === 0 ? 1 : 4) + 1024;
  if (dl) {
    out = new u8(dl + sizeHint);
    out.set(dict.subarray(dict.length - dl));
    op = dl;
  } else if (user) out = user;
  else {
    // Decode into a reused scratch buffer (no zero-fill or regrowth of fresh
    // memory per call), then copy out exactly the decoded bytes once.
    if (SCRATCH.length < sizeHint) SCRATCH = new u8(Math.max(sizeHint, 1 << 16));
    out = inflt(data, s, 0, data.length, SCRATCH, 0, false);
    const res = out.slice(0, _ol);
    SCRATCH = out.length > SCRATCH_MAX ? new u8(1 << 16) : out;
    return res;
  }
  out = inflt(data, s, 0, data.length, out, op, false);
  if (dl) {
    const res = out.subarray(dl, _ol);
    if (user && user.length >= res.length) { user.set(res); return user.subarray(0, res.length); }
    return res.slice();
  }
  return fin(out, 0, _ol, user && out === user);
}

// ============================================================================
// Deflate
// ============================================================================

// Length -> (lengthCode << 5 | extraValue); distance-1 -> distance code (zlib style)
const LPK = new u16(259);
for (let c = 0; c < 29; ++c) {
  for (let j = 0, b = LBASE[c]; j < (1 << LEXT[c]); ++j) if (b + j <= 258) LPK[b + j] = (c << 5) | j;
}
LPK[258] = 28 << 5;
const DCODE = new u8(512), DB1 = new u16(30);
for (let c = 0; c < 30; ++c) {
  DB1[c] = DBASE[c] - 1;
  for (let j = 0; j < (1 << DEXT[c]); ++j) {
    const d1 = DBASE[c] - 1 + j;
    if (d1 < 256) DCODE[d1] = c;
    else DCODE[256 + (d1 >>> 7)] = c;
  }
}

// Fixed Huffman encode tables
const FLC = new u16(288), FDC = new u16(30), FDL = new u8(30).fill(5);
{
  const bl = new u16(16), nc = new u16(16);
  for (let i = 0; i < 288; ++i) bl[FLEN[i]]++;
  for (let l = 1, c = 0; l < 16; ++l) { c = (c + bl[l - 1]) << 1; nc[l] = c; }
  bl.fill(0);
  for (let i = 0; i < 288; ++i) FLC[i] = rev(nc[FLEN[i]]++, FLEN[i]);
  for (let i = 0; i < 30; ++i) FDC[i] = rev(i, 5);
}

const SYMMAX = 16384;          // symbols per block
const WSIZE = 32768, WMASK = 32767;
const SYMS = new i32(SYMMAX + 8);
const LF = new i32(288), DF = new i32(32), CF = new i32(19);
const PREV = new i32(WSIZE);   // hash chains (absolute positions); never needs clearing
const HEADS = [];              // cached hash heads by bit size

// Bit writer state (module level; copied into locals inside hot functions)
let wo = null, wp = 0, wbb = 0, wbc = 0;

// ---- Huffman code construction ----
const HT = new i32(320), HA = new i32(320), HC = new i32(64);
const BLC = new u16(16), NCD = new u16(16);

// In-place minimum-redundancy code lengths (Moffat & Katajainen) on an
// ascending-sorted frequency array A[0..n). On return A[i] holds the depth.
function moffat(A, n) {
  A[0] += A[1];
  let root = 0, leaf = 2, next;
  for (next = 1; next < n - 1; ++next) {
    if (leaf >= n || A[root] < A[leaf]) { A[next] = A[root]; A[root++] = next; }
    else A[next] = A[leaf++];
    if (leaf >= n || (root < next && A[root] < A[leaf])) { A[next] += A[root]; A[root++] = next; }
    else A[next] += A[leaf++];
  }
  A[n - 2] = 0;
  for (next = n - 3; next >= 0; --next) A[next] = A[A[next]] + 1;
  let avbl = 1, used = 0, dpth = 0;
  root = n - 2; next = n - 1;
  while (avbl > 0) {
    while (root >= 0 && A[root] === dpth) { ++used; --root; }
    while (avbl > used) { A[next--] = dpth; --avbl; }
    avbl = 2 * used; ++dpth; used = 0;
  }
}

// Length-limited Huffman code lengths for freq[0..n) into lens[0..n)
function hufLens(freq, n, maxb, lens) {
  let m = 0;
  for (let i = 0; i < n; ++i) {
    lens[i] = 0;
    const f = freq[i];
    if (f) HT[m++] = (f << 9) | i;
  }
  if (m < 2) {
    // A valid code needs >= 2 symbols; add a dummy so the code is complete
    if (m === 0) lens[0] = lens[1] = 1;
    else { const s = HT[0] & 511; lens[s] = 1; lens[s ? 0 : 1] = 1; }
    return;
  }
  HT.subarray(0, m).sort();
  for (let i = 0; i < m; ++i) HA[i] = HT[i] >>> 9;
  moffat(HA, m);
  HC.fill(0);
  for (let i = 0; i < m; ++i) HC[HA[i] > 63 ? 63 : HA[i]]++;
  // Enforce max length by moving codes until the Kraft sum is exactly 1
  for (let i = maxb + 1; i < 64; ++i) HC[maxb] += HC[i];
  let total = 0;
  for (let i = maxb; i > 0; --i) total += HC[i] << (maxb - i);
  while (total !== 1 << maxb) {
    HC[maxb]--;
    for (let i = maxb - 1; i > 0; --i) {
      if (HC[i]) { HC[i]--; HC[i + 1] += 2; break; }
    }
    --total;
  }
  for (let l = 1, j = m; l <= maxb; ++l) {
    for (let c = HC[l]; c > 0; --c) lens[HT[--j] & 511] = l;
  }
}

// Canonical, bit-reversed (LSB-first) codes from lengths
function hufCodes(lens, n, codes) {
  BLC.fill(0);
  for (let i = 0; i < n; ++i) BLC[lens[i]]++;
  BLC[0] = 0;
  for (let l = 1, c = 0; l < 16; ++l) { c = (c + BLC[l - 1]) << 1; NCD[l] = c; }
  for (let i = 0; i < n; ++i) {
    const l = lens[i];
    if (l) codes[i] = rev(NCD[l]++, l);
  }
}

const LL = new u8(288), DL = new u8(32), CL = new u8(19);
const LCD = new u16(288), DCD = new u16(32), CCD = new u16(19);
const COMB = new u8(320), RLE = new u16(320);

function writeStored(d, bs, be, final) {
  const o = wo;
  let p = wp, bb = wbb, bc = wbc, s = bs;
  do {
    const len = be - s > 65535 ? 65535 : be - s;
    const last = s + len >= be;
    bb |= (final && last ? 1 : 0) << bc; bc += 3;
    while (bc > 0) { o[p++] = bb; bb >>>= 8; bc -= 8; }
    bb = 0; bc = 0;
    o[p] = len; o[p + 1] = len >>> 8; o[p + 2] = ~len; o[p + 3] = ~len >>> 8;
    p += 4;
    if (len > 64) o.set(d.subarray(s, s + len), p);
    else for (let i = 0; i < len; ++i) o[p + i] = d[s + i];
    p += len; s += len;
  } while (s < be);
  wp = p; wbb = bb; wbc = bc;
}

// Emit one block for syms[0..ns) covering raw bytes d[bs..be), choosing the
// smallest of dynamic / fixed / stored encodings.
function writeBlock(d, syms, ns, lf, df, bs, be, final) {
  lf[256]++;
  hufLens(lf, 286, 15, LL);
  hufLens(df, 30, 15, DL);
  let hlit = 286;
  while (hlit > 257 && !LL[hlit - 1]) --hlit;
  let hdist = 30;
  while (hdist > 1 && !DL[hdist - 1]) --hdist;
  // run-length encode the code lengths (litlen + dist as one sequence)
  for (let i = 0; i < hlit; ++i) COMB[i] = LL[i];
  for (let i = 0; i < hdist; ++i) COMB[hlit + i] = DL[i];
  const tot = hlit + hdist;
  CF.fill(0);
  let nr = 0;
  for (let i = 0; i < tot;) {
    const v = COMB[i];
    let r = 1;
    while (i + r < tot && COMB[i + r] === v) ++r;
    i += r;
    if (v === 0) {
      while (r >= 11) { const t = r > 138 ? 138 : r; RLE[nr++] = 18 | ((t - 11) << 5); CF[18]++; r -= t; }
      if (r >= 3) { RLE[nr++] = 17 | ((r - 3) << 5); CF[17]++; r = 0; }
    } else {
      RLE[nr++] = v; CF[v]++; --r;
      while (r >= 3) { const t = r > 6 ? 6 : r; RLE[nr++] = 16 | ((t - 3) << 5); CF[16]++; r -= t; }
    }
    while (r > 0) { RLE[nr++] = v; CF[v]++; --r; }
  }
  hufLens(CF, 19, 7, CL);
  let hclen = 19;
  while (hclen > 4 && !CL[CLORD[hclen - 1]]) --hclen;

  // exact bit costs
  let ext = 0;
  for (let i = 0; i < 29; ++i) ext += lf[257 + i] * LEXT[i];
  for (let i = 0; i < 30; ++i) ext += df[i] * DEXT[i];
  let dyn = 17 + 3 * hclen + CF[16] * 2 + CF[17] * 3 + CF[18] * 7 + ext, fix = 3 + ext;
  for (let i = 0; i < 19; ++i) dyn += CF[i] * CL[i];
  for (let i = 0; i < 286; ++i) { const f = lf[i]; dyn += f * LL[i]; fix += f * FLEN[i]; }
  for (let i = 0; i < 30; ++i) { const f = df[i]; dyn += f * DL[i]; fix += f * 5; }
  const blen = be - bs;
  const sto = (blen + 5 * (blen > 0 ? Math.ceil(blen / 65535) : 1)) * 8 + 10;

  if (sto <= dyn && sto <= fix) {
    writeStored(d, bs, be, final);
  } else {
    const o = wo;
    let p = wp, bb = wbb, bc = wbc;
    let lc, ll, dc, dl;
    if (fix <= dyn) {
      bb |= (final | 2) << bc; bc += 3;
      lc = FLC; ll = FLEN; dc = FDC; dl = FDL;
    } else {
      hufCodes(LL, 286, LCD);
      hufCodes(DL, 30, DCD);
      hufCodes(CL, 19, CCD);
      bb |= (final | 4) << bc; bc += 3;
      bb |= (hlit - 257) << bc; bc += 5;
      bb |= (hdist - 1) << bc; bc += 5;
      if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
      bb |= (hclen - 4) << bc; bc += 4;
      for (let i = 0; i < hclen; ++i) {
        bb |= CL[CLORD[i]] << bc; bc += 3;
        if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
      }
      for (let i = 0; i < nr; ++i) {
        const v = RLE[i], s = v & 31;
        bb |= CCD[s] << bc; bc += CL[s];
        if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
        if (s > 15) {
          bb |= (v >>> 5) << bc; bc += s === 16 ? 2 : s === 17 ? 3 : 7;
          if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
        }
      }
      lc = LCD; ll = LL; dc = DCD; dl = DL;
    }
    for (let i = 0; i < ns; ++i) {
      const v = syms[i];
      if (v < 256) {
        bb |= lc[v] << bc; bc += ll[v];
      } else {
        const lcd = (v >>> 23) & 31, l = 257 + lcd;
        bb |= lc[l] << bc; bc += ll[l];
        if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
        bb |= ((v >>> 18) & 31) << bc; bc += LEXT[lcd];
        const dcd = (v >>> 13) & 31;
        bb |= dc[dcd] << bc; bc += dl[dcd];
        if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
        bb |= (v & 8191) << bc; bc += DEXT[dcd];
      }
      if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
    }
    bb |= lc[256] << bc; bc += ll[256];
    if (bc >= 16) { o[p++] = bb; o[p++] = bb >>> 8; bb >>>= 16; bc -= 16; }
    wp = p; wbb = bb; wbc = bc;
  }
  lf.fill(0);
  df.fill(0);
}

function getHead(bits) {
  let h = HEADS[bits];
  if (!h) h = HEADS[bits] = new i32(1 << bits);
  else h.fill(0);
  return h;
}

function hashBits(n, max) {
  let b = 8;
  while (b < max && (1 << b) < n) ++b;
  return b;
}

// Level parameters: [maxChain, niceLength, lazyLimit (levels 4-9) or insertLimit
// (levels 1-3: max match length whose positions are inserted into the hash), goodLength]
const CFG = [
  null,
  [2, 258, 8, 0],      // 1: greedy, 2 candidates, no hash insertion inside long matches
  [6, 32, 32, 0],      // 2: greedy
  [8, 32, 258, 0],     // 3: greedy
  [8, 16, 8, 8],       // 4: lazy
  [16, 32, 16, 8],     // 5: lazy
  [32, 64, 16, 8],     // 6: lazy (default)
  [64, 128, 32, 6],    // 7: lazy
  [96, 192, 64, 6],    // 8: lazy
  [384, 258, 258, 6]   // 9: lazy
];

/**
 * LZ77 + block emission. d[s..n) is compressed; d[0..s) is history
 * (dictionary / previous stream data) that matches may reference.
 */
function lz(d, s, level, final) {
  const n = d.length, hend = n - 3;
  const cfg = CFG[level];
  const chain = cfg[0], nice = cfg[1], lazy = cfg[2], good = cfg[3];
  const hb = hashBits(n, level < 4 ? 15 : 16), hsh = 32 - hb;
  const head = getHead(hb), prv = PREV, syms = SYMS, lf = LF, df = DF;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let ns = 0, bs = s, p = s;
  // prime the hash with the history
  for (let q = s > WSIZE ? s - WSIZE : 0; q < s && q < hend; ++q) {
    const h = Math.imul(d[q] | (d[q + 1] << 8) | (d[q + 2] << 16) | (d[q + 3] << 24), 0x9E3779B1) >>> hsh;
    prv[q & WMASK] = head[h]; head[h] = q;
  }
  if (level < 4) {
    // ---------------- greedy ----------------
    const insl = lazy;
    while (p < hend) {
      const h = Math.imul(d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24), 0x9E3779B1) >>> hsh;
      let c = head[h];
      head[h] = p; prv[p & WMASK] = c;
      const lim = p > WSIZE ? p - WSIZE : 0;
      const maxl = n - p < 258 ? n - p : 258, nc = nice < maxl ? nice : maxl;
      let best = 3, bd = 0, ch = chain;
      while (c > lim) {
        if (d[c + best] === d[p + best] && dv.getInt32(c, true) === dv.getInt32(p, true)) {
          let l = 4;
          const m4 = maxl - 4;
          while (l <= m4 && dv.getInt32(c + l, true) === dv.getInt32(p + l, true)) l += 4;
          while (l < maxl && d[c + l] === d[p + l]) ++l;
          if (l > best) { best = l; bd = p - c; if (l >= nc) break; }
        }
        if (--ch === 0) break;
        c = prv[c & WMASK];
      }
      if (bd) {
        const lp = LPK[best], d1 = bd - 1, dc = d1 < 256 ? DCODE[d1] : DCODE[256 + (d1 >>> 7)];
        syms[ns++] = 0x10000000 | (lp << 18) | (dc << 13) | (d1 - DB1[dc]);
        lf[257 + (lp >>> 5)]++; df[dc]++;
        const e = p + best;
        if (best <= insl) {
          const ie = e < hend ? e : hend;
          for (++p; p < ie; ++p) {
            const h2 = Math.imul(d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24), 0x9E3779B1) >>> hsh;
            prv[p & WMASK] = head[h2]; head[h2] = p;
          }
        }
        p = e;
      } else {
        const v = d[p++];
        syms[ns++] = v; lf[v]++;
      }
      if (ns >= SYMMAX) { writeBlock(d, syms, ns, lf, df, bs, p, 0); ns = 0; bs = p; }
    }
  } else {
    // ---------------- lazy ----------------
    let pl = 0, pd = 0, av = false;
    while (p < hend) {
      const h = Math.imul(d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24), 0x9E3779B1) >>> hsh;
      let c = head[h];
      head[h] = p; prv[p & WMASK] = c;
      let cl = 0, cd = 0;
      if (pl < lazy) {
        const lim = p > WSIZE ? p - WSIZE : 0;
        const maxl = n - p < 258 ? n - p : 258, nc = nice < maxl ? nice : maxl;
        let best = pl > 3 ? pl : 3, ch = pl >= good ? chain >> 2 : chain;
        if (best < maxl) {
          while (c > lim) {
            if (d[c + best] === d[p + best] && dv.getInt32(c, true) === dv.getInt32(p, true)) {
              let l = 4;
              const m4 = maxl - 4;
              while (l <= m4 && dv.getInt32(c + l, true) === dv.getInt32(p + l, true)) l += 4;
              while (l < maxl && d[c + l] === d[p + l]) ++l;
              if (l > best) { best = l; cd = p - c; if (l >= nc) break; }
            }
            if (--ch <= 0) break;
            c = prv[c & WMASK];
          }
          if (cd) cl = best;
        }
      }
      if (pl && cl <= pl) {
        // previous match wins: emit it (it started at p - 1)
        const lp = LPK[pl], d1 = pd - 1, dc = d1 < 256 ? DCODE[d1] : DCODE[256 + (d1 >>> 7)];
        syms[ns++] = 0x10000000 | (lp << 18) | (dc << 13) | (d1 - DB1[dc]);
        lf[257 + (lp >>> 5)]++; df[dc]++;
        const e = p - 1 + pl, ie = e < hend ? e : hend;
        for (++p; p < ie; ++p) {
          const h2 = Math.imul(d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24), 0x9E3779B1) >>> hsh;
          prv[p & WMASK] = head[h2]; head[h2] = p;
        }
        p = e; pl = 0; av = false;
      } else {
        if (av) { const v = d[p - 1]; syms[ns++] = v; lf[v]++; }
        av = true; pl = cl; pd = cd; ++p;
      }
      if (ns >= SYMMAX) {
        const be = av ? p - 1 : p;
        writeBlock(d, syms, ns, lf, df, bs, be, 0); ns = 0; bs = be;
      }
    }
    if (av) {
      if (pl) {
        const lp = LPK[pl], d1 = pd - 1, dc = d1 < 256 ? DCODE[d1] : DCODE[256 + (d1 >>> 7)];
        syms[ns++] = 0x10000000 | (lp << 18) | (dc << 13) | (d1 - DB1[dc]);
        lf[257 + (lp >>> 5)]++; df[dc]++;
        p = p - 1 + pl;
      } else { const v = d[p - 1]; syms[ns++] = v; lf[v]++; }
      if (ns >= SYMMAX) { writeBlock(d, syms, ns, lf, df, bs, p, 0); ns = 0; bs = p; }
    }
  }
  while (p < n) {
    const v = d[p++];
    syms[ns++] = v; lf[v]++;
    if (ns >= SYMMAX) { writeBlock(d, syms, ns, lf, df, bs, p, 0); ns = 0; bs = p; }
  }
  if (final || ns) writeBlock(d, syms, ns, lf, df, bs, n, final ? 1 : 0);
}

function normLevel(l) {
  if (l == null) return 6;
  l = +l;
  if (!(l >= 0)) return 6;
  return l > 9 ? 9 : l | 0;
}

// Worst-case output size for n input bytes (stored blocks + block overhead)
const bound = n => n + 6 * ((n >>> 14) + ((n / 65535) | 0) + 4) + 64;

/**
 * Compress d[s..) (d[0..s) is history) into the writer (wo/wp/wbb/wbc must be
 * set up by the caller). Partial bits remain in wbb/wbc when !final.
 */
function deflateBody(d, s, level, final) {
  if (level === 0) {
    if (d.length > s || final) writeStored(d, s, d.length, final);
  } else lz(d, s, level, final);
}

function flushBits() {
  while (wbc > 0) { wo[wp++] = wbb; wbb >>>= 8; wbc -= 8; }
  wbb = 0; wbc = 0;
}

// Raw deflate with `pre` bytes reserved in front and `post` bytes after.
// Leaves the output in `wo`, the deflate stream ending at `wp`.
function dflt(data, opts, pre, post) {
  const level = normLevel(opts.level);
  const dict = opts.dictionary;
  const n = data.length;
  let d = data, s = 0;
  if (dict && dict.length && level) {
    const dl = Math.min(dict.length, WSIZE);
    d = new u8(dl + n);
    d.set(dict.subarray(dict.length - dl));
    d.set(data, dl);
    s = dl;
  }
  wo = new u8(pre + post + bound(n));
  wp = pre; wbb = 0; wbc = 0;
  deflateBody(d, s, level, true);
  flushBits();
  return level;
}

function takeOut(len) {
  const o = wo;
  wo = null;
  return o.length === len ? o : o.slice(0, len);
}

// ============================================================================
// Format wrappers (zlib / gzip)
// ============================================================================

function gzipHeaderLen(opts) {
  return 10 + (opts.filename ? opts.filename.length + 1 : 0);
}

function writeGzipHeader(o, opts) {
  const fn = opts.filename, lv = opts.level;
  o[0] = 31; o[1] = 139; o[2] = 8;
  o[8] = lv < 2 ? 4 : lv == 9 ? 2 : 0;
  o[9] = 3;
  if (opts.mtime != 0) {
    const t = Math.floor(new Date(opts.mtime || Date.now()) / 1000);
    o[4] = t; o[5] = t >>> 8; o[6] = t >>> 16; o[7] = t >>> 24;
  }
  if (fn) {
    o[3] = 8;
    for (let i = 0; i < fn.length; ++i) o[10 + i] = fn.charCodeAt(i);
    o[10 + fn.length] = 0;
  }
}

// Parse a gzip header at d[s..e). Returns header length, -1 if incomplete.
function gzipHeader(d, s, e) {
  if (e - s < 10) return -1;
  if (d[s] !== 31 || d[s + 1] !== 139 || d[s + 2] !== 8) err(6, 'invalid gzip data');
  const flg = d[s + 3];
  let st = s + 10;
  if (flg & 4) {
    if (st + 2 > e) return -1;
    st += (d[st] | (d[st + 1] << 8)) + 2;
  }
  for (let zs = ((flg >> 3) & 1) + ((flg >> 4) & 1); zs > 0; ++st) {
    if (st >= e) return -1;
    if (!d[st]) --zs;
  }
  st += flg & 2;
  return st > e ? -1 : st - s;
}

function zlibHeaderWrite(o, level, dict) {
  const lv = level === 1 ? 0 : level < 6 ? 1 : level === 9 ? 3 : 2;
  o[0] = 120;
  o[1] = (lv << 6) | (dict ? 32 : 0);
  o[1] |= 31 - (((o[0] << 8) | o[1]) % 31);
}

// Validate a zlib header; returns its length (2 or 6)
function zlibHeader(d, dict) {
  if (d.length < 2 || (d[0] & 15) !== 8 || (d[0] >> 4) > 7 || ((d[0] << 8) | d[1]) % 31) err(6, 'invalid zlib data');
  if (((d[1] >> 5) & 1) === +!dict) err(6, 'invalid zlib data: ' + (d[1] & 32 ? 'need' : 'unexpected') + ' dictionary');
  return ((d[1] >> 3) & 4) + 2;
}

const optsOf = o => (o && typeof o === 'object' ? o : {});

// ============================================================================
// Synchronous public API (fflate names)
// ============================================================================

/**
 * Compresses data with raw DEFLATE.
 * @param {Uint8Array} data
 * @param {{level?: number, mem?: number, dictionary?: Uint8Array}} [opts]
 * @returns {Uint8Array}
 */
function deflateSync(data, opts) {
  dflt(data, optsOf(opts), 0, 0);
  return takeOut(wp);
}

/**
 * Decompresses raw DEFLATE data.
 * @param {Uint8Array} data
 * @param {{out?: Uint8Array, dictionary?: Uint8Array}} [opts]
 * @returns {Uint8Array}
 */
function inflateSync(data, opts) {
  return inflateFrom(data, 0, optsOf(opts), -1);
}

/**
 * Compresses data with gzip.
 * @param {Uint8Array} data
 * @param {{level?: number, mem?: number, filename?: string, mtime?: Date|string|number}} [opts]
 * @returns {Uint8Array}
 */
function gzipSync(data, opts) {
  opts = optsOf(opts);
  const hl = gzipHeaderLen(opts);
  dflt(data, { level: opts.level }, hl, 8);
  const o = wo;
  writeGzipHeader(o, opts);
  const c = crc32(0, data, 0, data.length), n = data.length, p = wp;
  o[p] = c; o[p + 1] = c >>> 8; o[p + 2] = c >>> 16; o[p + 3] = c >>> 24;
  o[p + 4] = n; o[p + 5] = n >>> 8; o[p + 6] = n >>> 16; o[p + 7] = n >>> 24;
  return takeOut(p + 8);
}

/**
 * Decompresses gzip data. Concatenated (multi-member) gzip files are
 * decoded in full.
 * @param {Uint8Array} data
 * @param {{out?: Uint8Array, verify?: boolean}} [opts] verify: check CRC32/ISIZE
 * @returns {Uint8Array}
 */
function gunzipSync(data, opts) {
  opts = optsOf(opts);
  const len = data.length;
  let hl = gzipHeader(data, 0, len);
  if (hl < 0 || hl + 8 > len) err(6, 'invalid gzip data');
  const user = opts.out;
  // ISIZE as a size hint (ignored if impossible for DEFLATE's max ratio)
  let hint = (data[len - 4] | (data[len - 3] << 8) | (data[len - 2] << 16) | (data[len - 1] << 24)) >>> 0;
  if (hint > len * 1040 + 1024) hint = len * 4 + 1024;
  let out = user || new u8(hint);
  let op = 0, s = 0;
  for (;;) {
    const ms = op;
    out = inflt(data, s + hl, 0, len, out, op, false);
    op = _ol;
    const t = _ip;
    if (t + 8 > len) err(0);
    if (opts.verify) {
      const c = (data[t] | (data[t + 1] << 8) | (data[t + 2] << 16) | (data[t + 3] << 24)) >>> 0;
      const sz = (data[t + 4] | (data[t + 5] << 8) | (data[t + 6] << 16) | (data[t + 7] << 24)) >>> 0;
      if (crc32(0, out, ms, op) !== c) err(6, 'invalid gzip data: CRC mismatch');
      if (((op - ms) >>> 0) !== sz) err(6, 'invalid gzip data: size mismatch');
    }
    s = t + 8;
    if (s + 10 > len || data[s] !== 31 || data[s + 1] !== 139) break;
    hl = gzipHeader(data, s, len);
    if (hl < 0) break;
  }
  return fin(out, 0, op, user && out === user);
}

/**
 * Compresses data with zlib.
 * @param {Uint8Array} data
 * @param {{level?: number, mem?: number, dictionary?: Uint8Array}} [opts]
 * @returns {Uint8Array}
 */
function zlibSync(data, opts) {
  opts = optsOf(opts);
  const dict = opts.dictionary;
  const hl = dict ? 6 : 2;
  const level = dflt(data, opts, hl, 4);
  const o = wo;
  zlibHeaderWrite(o, level, dict);
  if (dict) {
    const a = adler32(1, dict, 0, dict.length);
    o[2] = a >>> 24; o[3] = a >>> 16; o[4] = a >>> 8; o[5] = a;
  }
  const a = adler32(1, data, 0, data.length), p = wp;
  o[p] = a >>> 24; o[p + 1] = a >>> 16; o[p + 2] = a >>> 8; o[p + 3] = a;
  return takeOut(p + 4);
}

/**
 * Decompresses zlib data.
 * @param {Uint8Array} data
 * @param {{out?: Uint8Array, dictionary?: Uint8Array, verify?: boolean}} [opts]
 * @returns {Uint8Array}
 */
function unzlibSync(data, opts) {
  opts = optsOf(opts);
  const hl = zlibHeader(data, opts.dictionary);
  const res = inflateFrom(data, hl, opts, -1);
  if (opts.verify) {
    const t = _ip;
    if (t + 4 > data.length) err(0);
    const a = ((data[t] << 24) | (data[t + 1] << 16) | (data[t + 2] << 8) | data[t + 3]) >>> 0;
    if (adler32(1, res, 0, res.length) !== a) err(6, 'invalid zlib data: Adler-32 mismatch');
  }
  return res;
}

/** Alias of gzipSync (fflate's `compressSync`). */
const compressSync = gzipSync;

const isGzip = d => d[0] === 31 && d[1] === 139 && d[2] === 8;
const isZlib = d => (d[0] & 15) === 8 && (d[0] >> 4) <= 7 && ((d[0] << 8) | d[1]) % 31 === 0;

/**
 * Decompresses gzip, zlib or raw DEFLATE data, detecting the format.
 * @param {Uint8Array} data
 * @param {{out?: Uint8Array, dictionary?: Uint8Array}} [opts]
 * @returns {Uint8Array}
 */
function decompressSync(data, opts) {
  return isGzip(data) ? gunzipSync(data, opts) : !isZlib(data) ? inflateSync(data, opts) : unzlibSync(data, opts);
}

// ============================================================================
// Callback / sync dual API.
// `deflate(data[, opts])` returns the result synchronously.
// `deflate(data[, opts], cb)` behaves like fflate's async variant: the
// callback `cb(err, result)` is invoked asynchronously; a terminate function
// is returned. (Work runs on the calling thread - no workers are used.)
// ============================================================================

function dual(fn) {
  return function (data, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (typeof cb !== 'function') return fn(data, opts);
    let dead = false;
    const t = setTimeout(() => {
      if (dead) return;
      let r, e = null;
      try { r = fn(data, opts); } catch (x) { e = x; }
      cb(e, r);
    }, 0);
    return () => { dead = true; clearTimeout(t); };
  };
}

/** deflate(data, opts?) => Uint8Array, or deflate(data, opts?, cb) => terminate */
const deflate = dual(deflateSync);
/** inflate(data, opts?) => Uint8Array, or inflate(data, opts?, cb) => terminate */
const inflate = dual(inflateSync);
/** gzip(data, opts?) => Uint8Array, or gzip(data, opts?, cb) => terminate */
const gzip = dual(gzipSync);
/** gunzip(data, opts?) => Uint8Array, or gunzip(data, opts?, cb) => terminate */
const gunzip = dual(gunzipSync);
/** zlib(data, opts?) => Uint8Array, or zlib(data, opts?, cb) => terminate */
const zlib = dual(zlibSync);
/** unzlib(data, opts?) => Uint8Array, or unzlib(data, opts?, cb) => terminate */
const unzlib = dual(unzlibSync);
/** Alias of gzip. */
const compress = gzip;
/** decompress(data, opts?) => Uint8Array, or decompress(data, opts?, cb) => terminate */
const decompress = dual(decompressSync);

// ============================================================================
// Streaming classes (fflate-compatible surface: ondata, push, flush)
// ============================================================================

function concat(a, b) {
  if (!a.length) return b;
  if (!b.length) return a;
  const r = new u8(a.length + b.length);
  r.set(a);
  r.set(b, a.length);
  return r;
}

const STREAM_CHUNK = 65536;

/**
 * Streaming raw DEFLATE compressor.
 * new Deflate(opts?, ondata?) ; .ondata = (chunk, final) => {} ; .push(data, final?) ; .flush()
 * Input is compressed in ~64 kB chunks that keep the previous 32 kB as
 * history, so the ratio is close to one-shot compression.
 */
class Deflate {
  constructor(opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    this.ondata = cb;
    this.o = optsOf(opts);
    this.l = normLevel(this.o.level);
    const dict = this.o.dictionary;
    this.h = dict ? dict.slice(Math.max(0, dict.length - WSIZE)) : new u8(0);
    this.b = new u8(0);
    this.bb = 0; this.bc = 0;
    this.d = false;
  }
  /** Pushes a chunk; final = true ends the stream. */
  push(chunk, final) {
    if (!this.ondata) err(5);
    if (this.d) err(4);
    this.b = concat(this.b, chunk);
    if (final || this.b.length >= STREAM_CHUNK) this.c(!!final, false);
  }
  /** Emits all buffered data, ending on a byte boundary (zlib Z_SYNC_FLUSH). */
  flush() {
    if (!this.ondata) err(5);
    if (this.d) err(4);
    this.c(false, true);
  }
  c(final, sync) {
    const data = this.b, h = this.h;
    this.b = new u8(0);
    let d = data, s = 0;
    if (h.length && this.l) { d = concat(h, data); s = h.length; }
    wo = new u8(bound(data.length) + 16);
    wp = 0; wbb = this.bb; wbc = this.bc;
    deflateBody(d, s, this.l, final);
    if (sync && !final) {
      // empty stored block: aligns the stream to a byte boundary
      wbb |= 0 << wbc; wbc += 3;
      flushBits();
      wo[wp++] = 0; wo[wp++] = 0; wo[wp++] = 255; wo[wp++] = 255;
    }
    if (final) flushBits();
    else {
      while (wbc >= 8) { wo[wp++] = wbb; wbb >>>= 8; wbc -= 8; }
    }
    this.bb = wbb; this.bc = wbc;
    const out = takeOut(wp);
    // keep the last 32 kB as history for the next chunk
    const all = d.length > WSIZE ? d : concat(h, data);
    this.h = all.slice(Math.max(0, all.length - WSIZE));
    this.d = final;
    this.p(out, final);
  }
  p(out, final) { this.ondata(out, final); }
}

/** Streaming gzip compressor (same interface as Deflate). */
class Gzip extends Deflate {
  constructor(opts, cb) {
    super(opts, cb);
    this.o = optsOf(typeof opts === 'function' ? {} : opts);
    this.crc = 0; this.n = 0; this.hd = false;
    this.h = new u8(0);
  }
  push(chunk, final) {
    if (!this.ondata) err(5);
    if (this.d) err(4);
    this.crc = crc32(this.crc, chunk, 0, chunk.length);
    this.n += chunk.length;
    super.push(chunk, final);
  }
  p(out, final) {
    if (!this.hd) {
      this.hd = true;
      const h = new u8(gzipHeaderLen(this.o));
      writeGzipHeader(h, this.o);
      out = concat(h, out);
    }
    if (final) {
      const t = new u8(8), c = this.crc, n = this.n;
      t[0] = c; t[1] = c >>> 8; t[2] = c >>> 16; t[3] = c >>> 24;
      t[4] = n; t[5] = n >>> 8; t[6] = n >>> 16; t[7] = n >>> 24;
      out = concat(out, t);
    }
    this.ondata(out, final);
  }
}

/** Streaming zlib compressor (same interface as Deflate). */
class Zlib extends Deflate {
  constructor(opts, cb) {
    super(opts, cb);
    this.a = 1; this.hd = false;
  }
  push(chunk, final) {
    if (!this.ondata) err(5);
    if (this.d) err(4);
    this.a = adler32(this.a, chunk, 0, chunk.length);
    super.push(chunk, final);
  }
  p(out, final) {
    if (!this.hd) {
      this.hd = true;
      const dict = this.o.dictionary;
      const h = new u8(dict ? 6 : 2);
      zlibHeaderWrite(h, this.l, dict);
      if (dict) {
        const a = adler32(1, dict, 0, dict.length);
        h[2] = a >>> 24; h[3] = a >>> 16; h[4] = a >>> 8; h[5] = a;
      }
      out = concat(h, out);
    }
    if (final) {
      const a = this.a, t = new u8([a >>> 24, a >>> 16, a >>> 8, a]);
      out = concat(out, t);
    }
    this.ondata(out, final);
  }
}

/**
 * Streaming decompressor core for raw / gzip / zlib (fmt 0 / 1 / 2).
 * Data is decoded incrementally block by block: when a block is cut off by
 * the end of the available input, decoding resumes from that block's start
 * once more input has arrived (retries are rate-limited, so total work stays
 * linear).
 */
class InflateStream {
  constructor(fmt, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    this.ondata = cb;
    this.o = optsOf(opts);
    this.f = fmt;
    this.b = new u8(0);   // unconsumed input
    this.bit = 0;         // bit offset into b[0]
    this.st = fmt ? 0 : 1;// 0 header, 1 body, 2 trailer, 3 done
    this.need = 0;        // input length required before the next attempt
    this.d = false;
    this.reset();
  }
  reset() {
    const dict = this.o.dictionary;
    this.h = dict && this.f !== 1 ? dict.slice(Math.max(0, dict.length - WSIZE)) : new u8(0);
  }
  push(chunk, final) {
    if (!this.ondata) err(5);
    if (this.d) err(4);
    final = !!final;
    this.b = concat(this.b, chunk);
    const outs = [];
    for (;;) {
      const b = this.b;
      if (this.st === 0) {
        let hl;
        if (this.f === 1) hl = gzipHeader(b, 0, b.length);
        else if (b.length < 2) hl = -1;
        else {
          hl = zlibHeader(b, this.o.dictionary);
          if (hl > b.length) hl = -1;
        }
        if (hl < 0) { if (final) err(0); break; }
        this.b = b.subarray(hl); this.bit = 0; this.st = 1; this.need = 0;
      } else if (this.st === 1) {
        if (!final && b.length < this.need) break;
        const hl = this.h.length;
        let out = new u8(hl + Math.max(b.length * 4, 32768));
        out.set(this.h);
        let done = true;
        try {
          out = inflt(b, 0, this.bit, b.length, out, hl, !final);
        } catch (e) {
          if (e !== MORE) throw e;
          done = false;
        }
        if (done) {
          const op = _ol;
          if (op > hl) outs.push(out.slice(hl, op));
          if (this.f === 1) this.crc = crc32(0, out, hl, op);
          this.b = b.subarray(_ip); this.st = 2;
        } else {
          out = _out;
          const op = _bop, bp = _bbit, by = Math.floor(bp / 8);
          if (op > hl) outs.push(out.slice(hl, op));
          this.h = out.slice(Math.max(0, op - WSIZE), op);
          const progressed = by > 0 || bp - by * 8 !== this.bit;
          this.b = b.subarray(by); this.bit = bp - by * 8;
          this.need = this.b.length + (progressed ? STREAM_CHUNK : Math.max(STREAM_CHUNK, this.b.length));
          break;
        }
      } else if (this.st === 2) {
        const tl = this.f === 1 ? 8 : this.f === 2 ? 4 : 0;
        if (b.length < tl) { if (final) err(0); break; }
        this.b = b.subarray(tl);
        this.st = 3;
        // gzip: another member may follow
        if (this.f === 1 && this.b.length && (this.b.length < 2 || (this.b[0] === 31 && this.b[1] === 139))) {
          if (this.b.length >= 2 || !final) { this.st = 0; this.reset(); continue; }
        }
      } else break;
    }
    if (final) {
      if (this.st !== 3) err(0);
      this.d = true;
    }
    for (let i = 0; i < outs.length; ++i) this.ondata(outs[i], final && i === outs.length - 1);
    if (final && !outs.length) this.ondata(new u8(0), true);
  }
}

/** Streaming raw DEFLATE decompressor. new Inflate(opts?, ondata?) */
class Inflate extends InflateStream { constructor(opts, cb) { super(0, opts, cb); } }
/** Streaming gzip decompressor (multi-member aware). */
class Gunzip extends InflateStream { constructor(opts, cb) { super(1, opts, cb); } }
/** Streaming zlib decompressor. */
class Unzlib extends InflateStream { constructor(opts, cb) { super(2, opts, cb); } }

/** Streaming decompressor that auto-detects gzip / zlib / raw DEFLATE. */
class Decompress {
  constructor(opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    this.ondata = cb;
    this.o = opts;
    this.s = null;
    this.p = new u8(0);
  }
  push(chunk, final) {
    if (!this.ondata) err(5);
    if (!this.s) {
      this.p = concat(this.p, chunk);
      if (this.p.length < 3 && !final) return;
      const d = this.p, cb = (dat, fin) => this.ondata(dat, fin);
      this.s = isGzip(d) ? new Gunzip(this.o, cb) : !isZlib(d) ? new Inflate(this.o, cb) : new Unzlib(this.o, cb);
      chunk = d;
      this.p = null;
    }
    this.s.push(chunk, final);
  }
}

// Async stream variants: same classes, but ondata(err, data, final) is
// invoked asynchronously and work is queued with setTimeout.
function asyncStream(Base) {
  return class {
    constructor(opts, cb) {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      this.ondata = cb;
      this.queuedSize = 0;
      this.t = false;
      this.s = new Base(opts, (dat, final) => { if (!this.t) this.ondata(null, dat, final); });
    }
    push(chunk, final) {
      if (!this.ondata) err(5);
      this.queuedSize += chunk.length;
      setTimeout(() => {
        this.queuedSize -= chunk.length;
        if (this.t) return;
        try { this.s.push(chunk, final); } catch (e) { this.ondata(e, null, !!final); }
        if (this.ondrain) this.ondrain(chunk.length);
      }, 0);
    }
    flush() {
      setTimeout(() => {
        if (this.t || !this.s.flush) return;
        try { this.s.flush(); } catch (e) { this.ondata(e, null, false); }
      }, 0);
    }
    terminate() { this.t = true; }
  };
}

const AsyncDeflate = asyncStream(Deflate);
const AsyncInflate = asyncStream(Inflate);
const AsyncGzip = asyncStream(Gzip);
const AsyncGunzip = asyncStream(Gunzip);
const AsyncZlib = asyncStream(Zlib);
const AsyncUnzlib = asyncStream(Unzlib);
const AsyncDecompress = asyncStream(Decompress);
const Compress = Gzip;
const AsyncCompress = AsyncGzip;

// ============================================================================
// String helpers (fflate-compatible)
// ============================================================================

const te = typeof TextEncoder !== 'undefined' && new TextEncoder();
const td = typeof TextDecoder !== 'undefined' && new TextDecoder('utf-8', { fatal: true });

/**
 * Converts a string to a Uint8Array (UTF-8, or Latin-1 if latin1 is true).
 * @param {string} str
 * @param {boolean} [latin1]
 * @returns {Uint8Array}
 */
function strToU8(str, latin1) {
  if (latin1) {
    const r = new u8(str.length);
    for (let i = 0; i < str.length; ++i) r[i] = str.charCodeAt(i);
    return r;
  }
  if (te) return te.encode(str);
  const r = new u8(str.length * 3);
  let p = 0;
  for (let i = 0; i < str.length; ++i) {
    let c = str.charCodeAt(i);
    if (c < 128) r[p++] = c;
    else if (c < 2048) { r[p++] = 192 | (c >> 6); r[p++] = 128 | (c & 63); }
    else if (c > 55295 && c < 57344 && i + 1 < str.length) {
      c = 65536 + ((c & 1023) << 10) | (str.charCodeAt(++i) & 1023);
      r[p++] = 240 | (c >> 18); r[p++] = 128 | ((c >> 12) & 63); r[p++] = 128 | ((c >> 6) & 63); r[p++] = 128 | (c & 63);
    } else { r[p++] = 224 | (c >> 12); r[p++] = 128 | ((c >> 6) & 63); r[p++] = 128 | (c & 63); }
  }
  return r.slice(0, p);
}

/**
 * Converts a Uint8Array to a string (UTF-8, or Latin-1 if latin1 is true).
 * @param {Uint8Array} dat
 * @param {boolean} [latin1]
 * @returns {string}
 */
function strFromU8(dat, latin1) {
  if (latin1) {
    let r = '';
    for (let i = 0; i < dat.length; i += 16384) r += String.fromCharCode.apply(null, dat.subarray(i, i + 16384));
    return r;
  }
  if (td) {
    try { return td.decode(dat); } catch (e) { err(8); }
  }
  let r = '';
  for (let i = 0; i < dat.length;) {
    let c = dat[i++];
    if (c < 128) r += String.fromCharCode(c);
    else if (c < 224) r += String.fromCharCode(((c & 31) << 6) | (dat[i++] & 63));
    else if (c < 240) r += String.fromCharCode(((c & 15) << 12) | ((dat[i++] & 63) << 6) | (dat[i++] & 63));
    else {
      c = (((c & 7) << 18) | ((dat[i++] & 63) << 12) | ((dat[i++] & 63) << 6) | (dat[i++] & 63)) - 65536;
      r += String.fromCharCode(55296 | (c >> 10), 56320 | (c & 1023));
    }
    if (i > dat.length) err(8);
  }
  return r;
}

/** CRC-32 of data (optionally continuing from a previous value). */
function crc32Sync(data, prev) { return crc32(prev || 0, data, 0, data.length); }
/** Adler-32 of data (optionally continuing from a previous value). */
function adler32Sync(data, prev) { return adler32(prev == null ? 1 : prev, data, 0, data.length); }

return { FlateErrorCode, deflateSync, inflateSync, gzipSync, gunzipSync, zlibSync, unzlibSync, compressSync, decompressSync, deflate, inflate, gzip, gunzip, zlib, unzlib, compress, decompress, Deflate, Gzip, Zlib, Inflate, Gunzip, Unzlib, Decompress, AsyncDeflate, AsyncInflate, AsyncGzip, AsyncGunzip, AsyncZlib, AsyncUnzlib, AsyncDecompress, Compress, AsyncCompress, strToU8, strFromU8, crc32Sync, adler32Sync };
});

/*
 * KeyPDF: upgrade the already-loaded fflate global in place. fflate.js must be
 * loaded first; its ZIP / streaming / async APIs stay as they are, and only the
 * one-shot DEFLATE / zlib / gzip functions are replaced with fast-flate's
 * (same signatures, ~1.5-3x faster). The originals are kept as fflate._fflate.
 * Kill switch: set __KP_FASTFLATE = false before this script runs.
 */
;(function (g) {
  var f = g.fflate, ff = g.fastflate;
  if (!f || !ff || f === ff || f.__fastflate || g.__KP_FASTFLATE === false) return;
  var keys = ['deflateSync', 'inflateSync', 'gzipSync', 'gunzipSync', 'zlibSync', 'unzlibSync', 'compressSync', 'decompressSync'];
  var orig = {};
  for (var i = 0; i < keys.length; i++) {
    if (typeof ff[keys[i]] === 'function') { orig[keys[i]] = f[keys[i]]; f[keys[i]] = ff[keys[i]]; }
  }
  f._fflate = orig;
  f.__fastflate = true;
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this);
