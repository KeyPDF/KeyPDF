// brotli-dec.js — Brotli decoder (RFC 7932), written from the RFC for KeyPDF.
// Pure JS, synchronous, no dependencies beyond the spec's fixed data:
// brotli-tables.js (context LUTs, word transforms) and brotli-dict.bin (the
// 122,784-byte static dictionary), supplied via __kpBrotliDec.setDictionary().
//
// Output is decoded into one growing buffer (PDF streams fit in memory), so
// back-references read previously decoded bytes directly.
//
//   __kpBrotliDec.decompress(Uint8Array) -> Uint8Array   (throws on bad data)
(function (root) {
  'use strict';

  var DICT = null;
  var T = root.__kpBrotliTables;

  // ── bit reader: LSB-first ──────────────────────────────────────────────
  function BitReader(buf) { this.buf = buf; this.pos = 0; this.bit = 0; this.len = buf.length; }
  BitReader.prototype.readBits = function (n) {
    var v = 0, shift = 0;
    while (n > 0) {
      if (this.pos >= this.len) throw new Error('brotli: unexpected end of input');
      var avail = 8 - this.bit;
      var take = n < avail ? n : avail;
      var bits = (this.buf[this.pos] >>> this.bit) & ((1 << take) - 1);
      v |= bits << shift;
      shift += take; n -= take; this.bit += take;
      if (this.bit === 8) { this.bit = 0; this.pos++; }
    }
    return v >>> 0;
  };
  BitReader.prototype.readBit = function () {
    if (this.pos >= this.len) throw new Error('brotli: unexpected end of input');
    var b = (this.buf[this.pos] >>> this.bit) & 1;
    if (++this.bit === 8) { this.bit = 0; this.pos++; }
    return b;
  };
  BitReader.prototype.alignToByte = function () {
    if (this.bit !== 0) {
      // RFC 7932 9.2: the padding bits must be zero
      if ((this.buf[this.pos] >>> this.bit) !== 0) throw new Error('brotli: non-zero padding');
      this.bit = 0; this.pos++;
    }
  };

  // ── prefix codes ───────────────────────────────────────────────────────
  // Canonical codes; the first bit read is the code's most significant bit.
  // Decoding table: entries for every ROOT-bit pattern (bit-reversed code),
  // value = symbol << 4 | length; longer codes chain to sub-tables.
  var ROOT = 8;
  function buildCode(lengths, n) {
    var maxLen = 0, count = new Int32Array(16), i;
    for (i = 0; i < n; i++) { var l = lengths[i]; if (l) { count[l]++; if (l > maxLen) maxLen = l; } }
    if (maxLen === 0) return null;
    // canonical first code per length
    var next = new Int32Array(16), code = 0;
    for (i = 1; i <= 15; i++) { code = (code + count[i - 1]) << 1; next[i] = code; }
    count[0] = 0;
    var syms = [];
    for (i = 0; i < n; i++) if (lengths[i]) syms.push(i);
    // flat table for short codes, two-level for long ones
    var rootBits = maxLen < ROOT ? maxLen : ROOT;
    var table = new Int32Array(1 << rootBits);
    var subs = [];
    for (var k = 0; k < syms.length; k++) {
      var s = syms[k], len = lengths[s];
      var c = next[len]++;
      var rev = 0;
      for (var b = 0; b < len; b++) rev |= ((c >>> (len - 1 - b)) & 1) << b;
      if (len <= rootBits) {
        for (var r = rev; r < (1 << rootBits); r += (1 << len)) table[r] = (s << 4) | len;
      } else {
        var lo = rev & ((1 << rootBits) - 1);
        var entry = table[lo];
        var sub;
        if (entry < 0) sub = subs[-entry - 1];
        else {
          sub = { bits: maxLen - rootBits, t: new Int32Array(1 << (maxLen - rootBits)) };
          subs.push(sub);
          table[lo] = -subs.length;
        }
        var hi = rev >>> rootBits, hlen = len - rootBits;
        for (var r2 = hi; r2 < (1 << sub.bits); r2 += (1 << hlen)) sub.t[r2] = (s << 4) | len;
      }
    }
    return { table: table, rootBits: rootBits, subs: subs, single: syms.length === 1 ? syms[0] : -1 };
  }

  function readSymbol(code, br) {
    if (code.zeroBits) return code.single; // one-symbol code: 0 bits
    var bits = peekBits(br, code.rootBits);
    var entry = code.table[bits];
    if (entry >= 0) { skipBits(br, entry & 15); return entry >>> 4; }
    var sub = code.subs[-entry - 1];
    var hi = peekBitsAt(br, code.rootBits, sub.bits);
    var e2 = sub.t[hi];
    skipBits(br, e2 & 15);
    return e2 >>> 4;
  }
  function peekBits(br, n) { return peekBitsAt(br, 0, n); }
  function peekBitsAt(br, k, n) {
    var v = 0;
    for (var i = 0; i < n; i++) v |= peekBit(br, k + i) << i;
    return v;
  }
  function peekBit(br, k) {
    var bitPos = br.bit + k, pos = br.pos + (bitPos >>> 3);
    if (pos >= br.len) return 0; // past the end: only padding can follow
    return (br.buf[pos] >>> (bitPos & 7)) & 1;
  }
  function skipBits(br, n) {
    var t = br.bit + n;
    br.pos += t >>> 3; br.bit = t & 7;
    if (br.pos > br.len || (br.pos === br.len && br.bit > 0)) throw new Error('brotli: unexpected end of input');
  }

  function alphabetBits(size) { var b = 0; while ((1 << b) < size) b++; return b; }

  // fixed code for the code-length-code lengths (RFC 7932 3.5)
  var CLCL_LEN = [2, 2, 2, 3, 2, 2, 2, 4, 2, 2, 2, 3, 2, 2, 2, 4];
  var CLCL_VAL = [0, 4, 3, 2, 0, 4, 3, 1, 0, 4, 3, 2, 0, 4, 3, 5];
  var CL_ORDER = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15];

  function readPrefixCode(br, alphabetSize) {
    var lengths = new Uint8Array(alphabetSize);
    var hskip = br.readBits(2);
    if (hskip === 1) {
      // simple prefix code
      var nsym = br.readBits(2) + 1, abits = alphabetBits(alphabetSize), syms = [];
      for (var i = 0; i < nsym; i++) {
        var s = br.readBits(abits);
        if (s >= alphabetSize) throw new Error('brotli: simple code symbol out of range');
        syms.push(s);
      }
      for (var a = 0; a < syms.length; a++) for (var b2 = a + 1; b2 < syms.length; b2++) if (syms[a] === syms[b2]) throw new Error('brotli: duplicate simple code symbol');
      if (nsym === 1) {
        var c1 = buildCode(oneLen(alphabetSize, syms[0]), alphabetSize);
        c1.zeroBits = true;
        return c1;
      }
      if (nsym === 2) { lengths[syms[0]] = 1; lengths[syms[1]] = 1; }
      else if (nsym === 3) { lengths[syms[0]] = 1; lengths[syms[1]] = 2; lengths[syms[2]] = 2; }
      else if (br.readBits(1) === 0) { lengths[syms[0]] = 2; lengths[syms[1]] = 2; lengths[syms[2]] = 2; lengths[syms[3]] = 2; }
      else { lengths[syms[0]] = 1; lengths[syms[1]] = 2; lengths[syms[2]] = 3; lengths[syms[3]] = 3; }
      return buildCode(lengths, alphabetSize);
    }
    // complex prefix code: first the code-length code
    var clLens = new Uint8Array(18), space = 32, numCodes = 0;
    for (var o = hskip; o < 18; o++) {
      var p = 0, k;
      // read the fixed variable-length code (up to 4 bits)
      for (k = 0; k < 4; k++) p |= peekBit(br, k) << k;
      skipBits(br, CLCL_LEN[p]);
      var v = CLCL_VAL[p];
      clLens[CL_ORDER[o]] = v;
      if (v !== 0) { space -= 32 >> v; numCodes++; if (space <= 0) break; }
    }
    if (!(numCodes === 1 || space === 0)) throw new Error('brotli: invalid code length code');
    var clCode;
    if (numCodes === 1) {
      var only = 0; for (var q = 0; q < 18; q++) if (clLens[q]) only = q;
      clCode = buildCode(oneLen(18, only), 18); clCode.zeroBits = true;
    } else clCode = buildCode(clLens, 18);
    // then the symbol code lengths, with repeat codes 16 / 17
    var symbol = 0, prev = 8, repeat = 0, repeatLen = 0, sp = 32768;
    while (symbol < alphabetSize && sp > 0) {
      var cl = readSymbol(clCode, br);
      if (cl < 16) {
        repeat = 0;
        lengths[symbol++] = cl;
        if (cl !== 0) { prev = cl; sp -= 32768 >> cl; }
      } else {
        var extra = cl === 16 ? 2 : 3;
        var newLen = cl === 16 ? prev : 0;
        if (repeatLen !== newLen) { repeat = 0; repeatLen = newLen; }
        var old = repeat;
        if (repeat > 0) { repeat -= 2; repeat <<= extra; }
        repeat += br.readBits(extra) + 3;
        var delta = repeat - old;
        if (symbol + delta > alphabetSize) throw new Error('brotli: code length repeat overflow');
        for (var d = 0; d < delta; d++) lengths[symbol++] = repeatLen;
        if (repeatLen !== 0) sp -= delta << (15 - repeatLen);
      }
    }
    if (sp !== 0) throw new Error('brotli: incomplete prefix code');
    return buildCode(lengths, alphabetSize);
  }
  function oneLen(n, s) { var l = new Uint8Array(n); l[s] = 1; return l; }

  // ── fixed tables (RFC 7932) ────────────────────────────────────────────
  var BLOCK_LEN_BASE = [1, 5, 9, 13, 17, 25, 33, 41, 49, 65, 81, 97, 113, 145, 177, 209, 241, 305, 369, 497, 753, 1265, 2289, 4337, 8433, 16625];
  var BLOCK_LEN_EXTRA = [2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 10, 11, 12, 13, 24];
  var INS_BASE = [0, 1, 2, 3, 4, 5, 6, 8, 10, 14, 18, 26, 34, 50, 66, 98, 130, 194, 322, 578, 1090, 2114, 6210, 22594];
  var INS_EXTRA = [0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 12, 14, 24];
  var COPY_BASE = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 18, 22, 30, 38, 54, 70, 102, 134, 198, 326, 582, 1094, 2118];
  var COPY_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 24];
  // insert-and-copy cells: [insert code offset, copy code offset]; cells 0-1 imply distance code 0
  var CELL_INS = [0, 0, 0, 0, 8, 8, 0, 16, 8, 16, 16];
  var CELL_COPY = [0, 8, 0, 8, 0, 8, 16, 0, 16, 8, 16];
  // static dictionary: words of length 4..24, 2^NDBITS[len] words each
  var NDBITS = [0, 0, 0, 0, 10, 10, 11, 11, 10, 10, 10, 10, 10, 9, 9, 8, 7, 7, 8, 7, 7, 6, 6, 5, 5];
  var DOFFSET = new Int32Array(25);
  (function () { var off = 0; for (var l = 4; l <= 24; l++) { DOFFSET[l] = off; off += l << NDBITS[l]; } })();

  function readVarLenUint8(br) {
    if (br.readBits(1) === 0) return 0;
    var n = br.readBits(3);
    if (n === 0) return 1;
    return (1 << n) + br.readBits(n);
  }
  function readBlockLength(code, br) {
    var s = readSymbol(code, br);
    return BLOCK_LEN_BASE[s] + br.readBits(BLOCK_LEN_EXTRA[s]);
  }

  // context map (RFC 7932 7.3): RLE of zeros + optional inverse move-to-front
  function readContextMap(br, size, ntrees) {
    var map = new Uint8Array(size);
    var rlemax = 0;
    if (br.readBits(1)) rlemax = br.readBits(4) + 1;
    var code = readPrefixCode(br, ntrees + rlemax);
    for (var i = 0; i < size;) {
      var s = readSymbol(code, br);
      if (s === 0) { map[i++] = 0; }
      else if (s <= rlemax) {
        var run = (1 << s) + br.readBits(s);
        if (i + run > size) throw new Error('brotli: context map overflow');
        for (var r = 0; r < run; r++) map[i++] = 0;
      } else map[i++] = s - rlemax;
    }
    if (br.readBits(1)) inverseMTF(map);
    return map;
  }
  function inverseMTF(v) {
    var mtf = new Uint8Array(256), i;
    for (i = 0; i < 256; i++) mtf[i] = i;
    for (i = 0; i < v.length; i++) {
      var idx = v[i], val = mtf[idx];
      v[i] = val;
      for (; idx > 0; idx--) mtf[idx] = mtf[idx - 1];
      mtf[0] = val;
    }
  }

  // ── dictionary word transforms (RFC 7932 8) ────────────────────────────
  function ferment(w, p, end) {
    if (w[p] < 192) { if (w[p] >= 97 && w[p] <= 122) w[p] ^= 32; return 1; }
    if (w[p] < 224) { if (p + 1 < end) w[p + 1] ^= 32; return 2; }
    if (p + 2 < end) w[p + 2] ^= 5;
    return 3;
  }
  function transformWord(wordOff, len, ti) {
    var t = T.TRANSFORMS[ti], prefix = t[0], type = t[1], suffix = t[2];
    var start = 0, wlen = len;
    if (type >= 1 && type <= 9) wlen = Math.max(0, len - type);
    else if (type >= 12) { start = Math.min(len, type - 11); wlen = len - start; }
    var out = new Uint8Array(prefix.length + wlen + suffix.length), o = 0, i;
    for (i = 0; i < prefix.length; i++) out[o++] = prefix.charCodeAt(i);
    var ws = o;
    for (i = 0; i < wlen; i++) out[o++] = DICT[wordOff + start + i];
    if (type === 10) ferment(out, ws, ws + wlen);
    else if (type === 11) { var p = ws; while (p < ws + wlen) p += ferment(out, p, ws + wlen); }
    for (i = 0; i < suffix.length; i++) out[o++] = suffix.charCodeAt(i);
    return out;
  }

  // ── output buffer ──────────────────────────────────────────────────────
  function Out(hint) { this.buf = new Uint8Array(Math.max(1024, hint | 0)); this.n = 0; }
  Out.prototype.ensure = function (k) {
    if (this.n + k <= this.buf.length) return;
    var size = this.buf.length * 2;
    while (size < this.n + k) size *= 2;
    var nb = new Uint8Array(size); nb.set(this.buf.subarray(0, this.n)); this.buf = nb;
  };

  // ── decoder ────────────────────────────────────────────────────────────
  function decompress(input) {
    if (!T) T = root.__kpBrotliTables;
    if (!T) throw new Error('brotli: tables not loaded');
    var br = new BitReader(input instanceof Uint8Array ? input : new Uint8Array(input || 0));
    // window size (RFC 7932 9.1)
    var wbits;
    if (br.readBits(1) === 0) wbits = 16;
    else {
      var n = br.readBits(3);
      if (n !== 0) wbits = 17 + n;
      else {
        var m = br.readBits(3);
        if (m === 1) throw new Error('brotli: large-window streams are not supported');
        wbits = m !== 0 ? 8 + m : 17;
      }
    }
    var maxBackward = (1 << wbits) - 16;
    var out = new Out(input.length * 4);
    var distRing = [16, 15, 11, 4]; // distRing[3] = last distance
    var ringIdx = 3;                // index of the last distance

    for (;;) {
      var isLast = br.readBits(1);
      if (isLast && br.readBits(1)) break; // ISLASTEMPTY
      var mnibbles = br.readBits(2);
      if (mnibbles === 3) {
        // metadata block: skip it
        if (br.readBits(1)) throw new Error('brotli: reserved bit set');
        var skipBytes = br.readBits(2), skipLen = 0;
        for (var sb = 0; sb < skipBytes; sb++) {
          var byte = br.readBits(8);
          if (sb + 1 === skipBytes && skipBytes > 1 && byte === 0) throw new Error('brotli: exuberant metadata nibble');
          skipLen |= byte << (8 * sb);
        }
        if (skipBytes) skipLen += 1;
        br.alignToByte();
        br.pos += skipLen;
        if (br.pos > br.len) throw new Error('brotli: unexpected end of input');
        if (isLast) break;
        continue;
      }
      var nibbles = mnibbles + 4, mlen = 0;
      for (var ni = 0; ni < nibbles; ni++) {
        var nib = br.readBits(4);
        if (ni + 1 === nibbles && nibbles > 4 && nib === 0) throw new Error('brotli: exuberant nibble');
        mlen |= nib << (4 * ni);
      }
      mlen += 1;
      if (!isLast && br.readBits(1)) {
        // uncompressed block
        br.alignToByte();
        if (br.pos + mlen > br.len) throw new Error('brotli: unexpected end of input');
        out.ensure(mlen);
        out.buf.set(br.buf.subarray(br.pos, br.pos + mlen), out.n);
        out.n += mlen; br.pos += mlen;
        continue;
      }
      decodeMetaBlock(br, out, mlen);
      if (isLast) break;
    }
    return out.buf.slice(0, out.n);

    function decodeMetaBlock(br, out, mlen) {
      // block types and counts for literals (0), insert&copy (1), distances (2)
      var nbl = [], btCode = [], blCode = [], blen = [], btype = [0, 0, 0], btRing = [[1, 0], [1, 0], [1, 0]]; // [second-to-last, last] (RFC 7932 6)
      for (var c = 0; c < 3; c++) {
        nbl[c] = readVarLenUint8(br) + 1;
        if (nbl[c] >= 2) {
          btCode[c] = readPrefixCode(br, nbl[c] + 2);
          blCode[c] = readPrefixCode(br, 26);
          blen[c] = readBlockLength(blCode[c], br);
        } else blen[c] = 1 << 28;
      }
      var npostfix = br.readBits(2);
      var ndirect = br.readBits(4) << npostfix;
      var postfixMask = (1 << npostfix) - 1;
      var cmode = new Uint8Array(nbl[0]);
      for (var t = 0; t < nbl[0]; t++) cmode[t] = br.readBits(2);
      var ntreesL = readVarLenUint8(br) + 1;
      var cmapL = ntreesL >= 2 ? readContextMap(br, 64 * nbl[0], ntreesL) : new Uint8Array(64 * nbl[0]);
      var ntreesD = readVarLenUint8(br) + 1;
      var cmapD = ntreesD >= 2 ? readContextMap(br, 4 * nbl[2], ntreesD) : new Uint8Array(4 * nbl[2]);
      var litCodes = [], icCodes = [], distCodes = [];
      for (var i = 0; i < ntreesL; i++) litCodes.push(readPrefixCode(br, 256));
      for (i = 0; i < nbl[1]; i++) icCodes.push(readPrefixCode(br, 704));
      var distAlphabet = 16 + ndirect + (48 << npostfix);
      for (i = 0; i < ntreesD; i++) distCodes.push(readPrefixCode(br, distAlphabet));

      function switchBlock(c) {
        var s = readSymbol(btCode[c], br), r = btRing[c], typ;
        if (s === 0) typ = r[0];
        else if (s === 1) typ = r[1] + 1;
        else typ = s - 2;
        if (typ >= nbl[c]) typ -= nbl[c];
        r[0] = r[1]; r[1] = typ;
        btype[c] = typ;
        blen[c] = readBlockLength(blCode[c], br);
      }

      var end = out.n + mlen;
      out.ensure(mlen);
      var buf = out.buf;
      var LUT0 = T.LUT0, LUT1 = T.LUT1, LUT2 = T.LUT2;
      while (out.n < end) {
        if (blen[1] === 0) switchBlock(1);
        blen[1]--;
        var cmd = readSymbol(icCodes[btype[1]], br);
        var cell = cmd >>> 6;
        var insCode = CELL_INS[cell] + ((cmd >>> 3) & 7);
        var copyCode = CELL_COPY[cell] + (cmd & 7);
        var insLen = INS_BASE[insCode] + br.readBits(INS_EXTRA[insCode]);
        var copyLen = COPY_BASE[copyCode] + br.readBits(COPY_EXTRA[copyCode]);
        // literals
        for (var k = 0; k < insLen; k++) {
          if (out.n >= end) throw new Error('brotli: insert past meta-block end');
          if (blen[0] === 0) switchBlock(0);
          blen[0]--;
          var p1 = out.n > 0 ? buf[out.n - 1] : 0, p2 = out.n > 1 ? buf[out.n - 2] : 0, ctx;
          switch (cmode[btype[0]]) {
            case 0: ctx = p1 & 63; break;
            case 1: ctx = p1 >>> 2; break;
            case 2: ctx = LUT0[p1] | LUT1[p2]; break;
            default: ctx = (LUT2[p1] << 3) | LUT2[p2];
          }
          buf[out.n++] = readSymbol(litCodes[cmapL[btype[0] * 64 + ctx]], br);
        }
        if (out.n >= end) break; // meta-block complete: the copy part is unused
        // distance
        var dist, dcode = 0;
        if (cell < 2) {
          dist = distRing[ringIdx];
        } else {
          if (blen[2] === 0) switchBlock(2);
          blen[2]--;
          var dctx = copyLen > 4 ? 3 : copyLen - 2;
          dcode = readSymbol(distCodes[cmapD[btype[2] * 4 + dctx]], br);
          if (dcode < 16) {
            var r0 = distRing[ringIdx], r1 = distRing[(ringIdx + 3) & 3];
            switch (dcode) {
              case 0: dist = r0; break;
              case 1: dist = r1; break;
              case 2: dist = distRing[(ringIdx + 2) & 3]; break;
              case 3: dist = distRing[(ringIdx + 1) & 3]; break;
              case 4: dist = r0 - 1; break; case 5: dist = r0 + 1; break;
              case 6: dist = r0 - 2; break; case 7: dist = r0 + 2; break;
              case 8: dist = r0 - 3; break; case 9: dist = r0 + 3; break;
              case 10: dist = r1 - 1; break; case 11: dist = r1 + 1; break;
              case 12: dist = r1 - 2; break; case 13: dist = r1 + 2; break;
              case 14: dist = r1 - 3; break; default: dist = r1 + 3;
            }
            if (dist <= 0) throw new Error('brotli: invalid distance');
          } else if (dcode < 16 + ndirect) {
            dist = dcode - 15;
          } else {
            var x = dcode - ndirect - 16;
            var nbits = 1 + (x >>> (npostfix + 1));
            var hcode = x >>> npostfix, lcode = x & postfixMask;
            var offset = ((2 + (hcode & 1)) << nbits) - 4;
            dist = ((offset + br.readBits(nbits)) << npostfix) + lcode + ndirect + 1;
          }
        }
        var maxDist = out.n < maxBackward ? out.n : maxBackward;
        if (dist > maxDist) {
          // static dictionary reference
          if (copyLen < 4 || copyLen > 24) throw new Error('brotli: invalid dictionary reference');
          if (!DICT) throw new Error('brotli: static dictionary not loaded');
          var wordId = dist - maxDist - 1;
          var nb = NDBITS[copyLen];
          var wordIdx = wordId & ((1 << nb) - 1), ti = wordId >>> nb;
          if (ti >= 121) throw new Error('brotli: invalid transform');
          var word = transformWord(DOFFSET[copyLen] + wordIdx * copyLen, copyLen, ti);
          if (out.n + word.length > end) throw new Error('brotli: dictionary word past meta-block end');
          buf.set(word, out.n); out.n += word.length;
          // dictionary references never enter the distance ring
        } else {
          if (out.n + copyLen > end) throw new Error('brotli: copy past meta-block end');
          // distance code 0 (implicit or explicit) does not update the ring
          if (!(cell < 2 || dcode === 0)) { ringIdx = (ringIdx + 1) & 3; distRing[ringIdx] = dist; }
          var from = out.n - dist;
          for (var j = 0; j < copyLen; j++) buf[out.n++] = buf[from + j];
        }
      }
      if (out.n !== end) throw new Error('brotli: meta-block length mismatch');
    }
  }

  root.__kpBrotliDec = {
    decompress: decompress,
    setDictionary: function (bytes) {
      if (!bytes || bytes.length !== 122784) throw new Error('brotli: dictionary must be 122,784 bytes');
      DICT = bytes;
    },
    hasDictionary: function () { return !!DICT; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
