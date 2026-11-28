/*
 * jbig2-decoder.js — KeyPDF's own JBIG2 decoder (ITU-T T.88), clean-room.
 *
 * This is now the PRIMARY (and only) JBIG2 decoder — it fully replaced the old
 * pdf.js-derived jbig2.js, which has been removed. Written from the ITU-T T.88
 * specification (and Annex E / the JBIG MQ coder); verified byte-identical vs the
 * jbig2dec reference for:
 *   - generic regions (arith, all 4 templates + TPGDON)             [M2]
 *   - symbol dictionary + text region (arithmetic)                  [M3]
 *   - MMR-coded generic regions (ITU-T T.6 via KeyPDF's CCITT)      [M4]
 *   - Huffman symbol dict + Huffman text region                     [M5]
 *   - custom Huffman tables (segment type 53, incl. in a symdict)   [M5]
 *   - pattern dictionary + halftone region (arith graycode)         [M5]
 * The standard Huffman tables (Annex B, Tables B.1–B.15) are transcribed spec
 * data.
 *
 * [M6] Refinement (§6.3/§6.5.8/§6.4.11) + MMR-coded halftone (§C.5) are now
 * IMPLEMENTED, and are ROUND-TRIP verified by this file's own test encoders:
 *   - generic refinement region (types 40/42/43, GRTEMPLATE 0/1 + TPGRON)
 *   - symbol-dict refinement/aggregate (SDREFAGG=1, REFAGGNINST=1)
 *   - text-region per-instance refinement (SBREFINE=1, the RI bit)
 *   - MMR halftone: each grayscale bitplane is a separate T.6 image terminated by
 *     EOFB — decodeMMRPlanes() decodes them with one continuous BitReader (VERIFIED
 *     byte-identical to the poppler-verified CCITT/T.6 decoder).
 * CAVEAT (honest): the arithmetic-coding CONTEXT pixel ORDER that jbig2dec expects
 * for the two refinement templates could NOT be reproduced from the spec text
 * available here (the §6.3.5.3 template *figures* are needed; the clean-room rule
 * forbids reading jbig2dec/pdf.js source), so refinement is NOT byte-verified vs
 * jbig2dec on non-uniform data (jbig2dec decodes our UNIFORM refinement regions
 * correctly). Likewise the MMR-halftone plane/EOFB convention differs from
 * jbig2dec's, so it too is round-trip-correct but not jbig2dec-byte-verified. See
 * src/jbig2-rewrite.md for the exact verified/unverified split. There is no pdf.js
 * fallback; unsupported sub-cases (Huffman+refinement, multi-instance aggregates)
 * set _incomplete and return an empty/partial bitmap rather than wrong pixels.
 *
 * Public API (matches images.js's decode-jbig2 consumer):
 *   const dec = new Jbig2Image();
 *   const packed = dec.parseChunks([{data,start,end}, ...]);  // globals + page
 *   const packed = dec.parse(fileBytes);                      // full file
 *   dec.width, dec.height                                     // page size
 *   -> packed 1bpp bitmap, rows byte-padded, bit set (1) = black.
 *
 * STATUS: M6 — every T.88 feature is now implemented (refinement + MMR halftone
 * added). M2–M5 (generic/symbol/text/Huffman/pattern/halftone) remain byte-
 * identical vs jbig2dec; refinement + MMR-halftone are round-trip verified but
 * jbig2dec-byte-verified only for the uniform/CCITT-provable slice (see caveat
 * above). Test-only ENCODERS (MQ + Huffman + T.6 + the per-feature JBIG2 file
 * emitters) generate spec-valid fixtures for the round-trip + jbig2dec cross-
 * checks; they are NOT used by the app decode path.
 */
(function (global) {
  "use strict";

  // ── MQ probability estimation state table (T.88 Table E.1 / JBIG Qe table).
  //    [Qe, NMPS, NLPS, SWITCH]. These are spec constants (not copyrightable).
  var QE = [
    [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0],
    [0x0521, 5, 29, 0], [0x0221, 38, 33, 0], [0x5601, 7, 6, 1], [0x5401, 8, 14, 0],
    [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0],
    [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0],
    [0x5101, 17, 15, 0], [0x4801, 18, 16, 0], [0x3801, 19, 17, 0], [0x3401, 20, 18, 0],
    [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
    [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0],
    [0x1201, 29, 26, 0], [0x1101, 30, 27, 0], [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0],
    [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0],
    [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0],
    [0x0049, 41, 38, 0], [0x0025, 42, 39, 0], [0x0015, 43, 40, 0], [0x0009, 44, 41, 0],
    [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0]
  ];

  // ── MQ arithmetic DECODER (T.88 Annex E software conventions). The C register
  //    is kept as two 16-bit halves (chigh:clow) — the spec's own decomposition,
  //    which also sidesteps JS 32-bit shift overflow.
  function MQDecoder(data, start, end) {
    this.data = data;
    this.bp = start | 0;
    this.end = (end == null ? data.length : end) | 0;
    // INITDEC
    this.chigh = data[this.bp] & 0xff;
    this.clow = 0;
    this.byteIn();
    this.chigh = ((this.chigh << 7) & 0xffff) | ((this.clow >> 9) & 0x7f);
    this.clow = (this.clow << 7) & 0xffff;
    this.ct -= 7;
    this.a = 0x8000;
  }
  MQDecoder.prototype.byteIn = function () {
    var data = this.data, bp = this.bp;
    if (data[bp] === 0xff) {
      if (bp + 1 >= this.end || data[bp + 1] > 0x8f) {
        this.clow += 0xff00;
        this.ct = 8;
      } else {
        bp++;
        this.clow += data[bp] << 9;
        this.ct = 7;
        this.bp = bp;
      }
    } else {
      bp++;
      this.clow += (bp < this.end ? data[bp] : 0xff) << 8;
      this.ct = 8;
      this.bp = bp;
    }
    if (this.clow > 0xffff) {
      this.chigh += this.clow >> 16;
      this.clow &= 0xffff;
    }
  };
  // cx = { index, mps } (mutated in place). Returns the decoded bit (0/1).
  MQDecoder.prototype.decode = function (cx) {
    var q = QE[cx.index], qe = q[0], d;
    this.a -= qe;
    if (this.chigh < qe) {
      // LPS exchange
      if (this.a < qe) { this.a = qe; d = cx.mps; cx.index = q[1]; }
      else { this.a = qe; d = 1 - cx.mps; if (q[3]) cx.mps = 1 - cx.mps; cx.index = q[2]; }
    } else {
      this.chigh -= qe;
      if ((this.a & 0x8000) !== 0) return cx.mps;   // no renorm
      // MPS exchange
      if (this.a < qe) { d = 1 - cx.mps; if (q[3]) cx.mps = 1 - cx.mps; cx.index = q[2]; }
      else { d = cx.mps; cx.index = q[1]; }
    }
    // RENORMD
    do {
      if (this.ct === 0) this.byteIn();
      this.a <<= 1;
      this.chigh = ((this.chigh << 1) & 0xffff) | ((this.clow >> 15) & 1);
      this.clow = (this.clow << 1) & 0xffff;
      this.ct--;
    } while ((this.a & 0x8000) === 0);
    return d;
  };
  // Allocation-free variant for the decoder's typed-array context stores. A
  // full-page bi-level scan can call this more than ten million times; creating
  // and mutating a temporary {index,mps} object for every bit dominated both CPU
  // time and garbage collection.
  MQDecoder.prototype.decodeStore = function (store, k) {
    var indexes = store.i, mpses = store.m;
    var index = indexes[k], mps = mpses[k];
    var q = QE[index], qe = q[0], d;
    this.a -= qe;
    if (this.chigh < qe) {
      if (this.a < qe) { this.a = qe; d = mps; index = q[1]; }
      else { this.a = qe; d = 1 - mps; if (q[3]) mps = 1 - mps; index = q[2]; }
    } else {
      this.chigh -= qe;
      if ((this.a & 0x8000) !== 0) return mps;
      if (this.a < qe) { d = 1 - mps; if (q[3]) mps = 1 - mps; index = q[2]; }
      else { d = mps; index = q[1]; }
    }
    do {
      if (this.ct === 0) this.byteIn();
      this.a <<= 1;
      this.chigh = ((this.chigh << 1) & 0xffff) | ((this.clow >> 15) & 1);
      this.clow = (this.clow << 1) & 0xffff;
      this.ct--;
    } while ((this.a & 0x8000) === 0);
    indexes[k] = index; mpses[k] = mps;
    return d;
  };

  // ── MQ arithmetic ENCODER (T.88 Annex E) — TEST/FIXTURE ONLY. Not used by the
  //    decode path; lets the test harness generate spec-valid MQ streams and
  //    round-trip them, and later emit whole JBIG2 segments verifiable by
  //    jbig2dec. Emits bytes into `out` (an array of 0-255).
  function MQEncoder() {
    this.a = 0x8000; this.c = 0; this.ct = 12; this.bp = 0;
    // buf[bp] is the last emitted byte, kept MUTABLE so a carry (bp buf++)
    // propagates into it. buf[0] is a sentinel that is dropped at flush.
    this.buf = [0]; this.a &= 0xffff;
  }
  MQEncoder.prototype._byteOut = function () {
    var buf = this.buf;
    if (buf[this.bp] === 0xff) {           // stuffed: reserve a carry bit (7-bit byte)
      this.bp++; buf[this.bp] = (this.c >> 20) & 0xff;
      this.c &= 0xfffff; this.ct = 7;
    } else if (this.c >= 0x8000000) {      // carry into the last byte
      buf[this.bp] = (buf[this.bp] + 1) & 0xff;
      if (buf[this.bp] === 0xff) {
        // The carry has been absorbed into this now-0xFF byte; clear it out of C
        // (bit 27) BEFORE extracting the stuffed byte, or it leaks into the
        // stuffed byte's high bit (the 0xFF 0x84 round-trip failure).
        this.c &= 0x7ffffff;
        this.bp++; buf[this.bp] = (this.c >> 20) & 0xff; this.c &= 0xfffff; this.ct = 7;
      } else { this.bp++; buf[this.bp] = (this.c >> 19) & 0xff; this.c &= 0x7ffff; this.ct = 8; }
    } else {                               // normal byte
      this.bp++; buf[this.bp] = (this.c >> 19) & 0xff;
      this.c &= 0x7ffff; this.ct = 8;
    }
  };
  MQEncoder.prototype._renorme = function () {
    do {
      this.a = (this.a << 1) & 0xffff; this.c <<= 1; this.ct--;
      if (this.ct === 0) this._byteOut();
    } while ((this.a & 0x8000) === 0);
  };
  MQEncoder.prototype.encode = function (cx, d) {
    var q = QE[cx.index], qe = q[0];
    this.a -= qe;
    if (d === cx.mps) {
      if ((this.a & 0x8000) === 0) {
        if (this.a < qe) this.a = qe; else this.c += qe;   // MPS exchange
        cx.index = q[1];
        this._renorme();
      } else {
        this.c += qe;
      }
    } else {
      if (this.a < qe) this.c += qe; else this.a = qe;      // LPS exchange
      if (q[3]) cx.mps = 1 - cx.mps;
      cx.index = q[2];
      this._renorme();
    }
  };
  MQEncoder.prototype.flush = function () {
    // SETBITS (E.2.9) then two byte-outs, then emit buf (drop the sentinel).
    var tempc = this.c + this.a;
    this.c |= 0xffff;
    if (this.c >= tempc) this.c -= 0x8000;
    this.c <<= this.ct; this._byteOut();
    this.c <<= this.ct; this._byteOut();
    this.out = this.buf.slice(1);
    return this.out;
  };

  // ── Arithmetic-integer decoders (T.88 Annex A). IAx procedures decode signed
  //    integers (or OOB); IAID decodes a symbol id of `codeLen` bits.
  function ArithIntCtx() { this.cx = new Int8Array(512).fill ? null : null; this._i = new Uint8Array(512); this._m = new Uint8Array(512); }
  ArithIntCtx.prototype.decode = function (dec) {
    var i = this._i, m = this._m, prev = 1;
    var bit = function () { var c = { index: i[prev], mps: m[prev] }; var b = dec.decode(c); i[prev] = c.index; m[prev] = c.mps; prev = prev < 256 ? (prev << 1) | b : (((prev << 1) | b) & 511) | 256; return b; };
    var s = bit(), v, n;
    if (!bit()) { n = 2; v = 0; }
    else if (!bit()) { n = 4; v = 4; }
    else if (!bit()) { n = 6; v = 20; }
    else if (!bit()) { n = 8; v = 84; }
    else if (!bit()) { n = 12; v = 340; }
    else { n = 32; v = 4436; }
    var value = 0;
    for (var k = 0; k < n; k++) value = (value << 1) | bit();
    value += v;
    if (!s) return value;              // non-negative
    if (value > 0) return -value;      // negative
    return null;                       // OOB (sign set, value 0)
  };
  function ArithIdCtx(codeLen) { this.codeLen = codeLen; this._i = new Uint8Array(1 << (codeLen + 1)); this._m = new Uint8Array(1 << (codeLen + 1)); }
  ArithIdCtx.prototype.decode = function (dec) {
    var i = this._i, m = this._m, prev = 1;
    for (var k = 0; k < this.codeLen; k++) {
      var c = { index: i[prev], mps: m[prev] };
      var b = dec.decode(c);
      i[prev] = c.index; m[prev] = c.mps;
      prev = (prev << 1) | b;
    }
    return prev - (1 << this.codeLen);
  };

  // ── Big-endian byte reader over a slice ─────────────────────────────────────
  function Reader(data, start, end) { this.data = data; this.pos = start | 0; this.end = (end == null ? data.length : end) | 0; }
  Reader.prototype.byte = function () { return this.pos < this.end ? this.data[this.pos++] : 0; };
  Reader.prototype.u16 = function () { return ((this.byte() << 8) | this.byte()) >>> 0; };
  Reader.prototype.u32 = function () { return ((this.byte() << 24) | (this.byte() << 16) | (this.byte() << 8) | this.byte()) >>> 0; };
  Reader.prototype.i8 = function () { return (this.byte() << 24) >> 24; };

  // ── MSB-first bit reader over a slice (Huffman / halftone graycode) ──────────
  //    JBIG2 Huffman streams are read most-significant-bit first. This reader is
  //    byte-aligned by construction (Huffman regions start on a byte boundary).
  function BitReader(data, start, end) {
    this.data = data; this.bytePos = start | 0;
    this.end = (end == null ? data.length : end) | 0; this.bit = 0;
  }
  BitReader.prototype.readBit = function () {
    if (this.bytePos >= this.end) return 0;
    var b = (this.data[this.bytePos] >> (7 - this.bit)) & 1;
    if (++this.bit === 8) { this.bit = 0; this.bytePos++; }
    return b;
  };
  BitReader.prototype.readBits = function (n) {
    var v = 0; for (var k = 0; k < n; k++) v = (v << 1) | this.readBit(); return v >>> 0;
  };
  BitReader.prototype.align = function () { if (this.bit) { this.bit = 0; this.bytePos++; } };
  BitReader.prototype.bytePosition = function () { return this.bytePos; };

  // ── Huffman tables (ITU-T T.88 Annex B) ─────────────────────────────────────
  // A table is an ordered list of "lines". Each line is one of:
  //   { prefLen, rangeLen, rangeLow }            — normal range line
  //   { prefLen, rangeLen, rangeLow, lower:true} — lower range line (value = rangeLow - readBits(32))
  //   { prefLen, rangeLen:32, rangeLow, upper:true } — upper 32-bit range (value = rangeLow + readBits(32))
  //   { prefLen, oob:true }                      — out-of-band (decodes to null)
  // Prefix codes are assigned from prefix lengths by the canonical algorithm
  // (T.88 §B.3): sort by (prefLen, table order), assign increasing codes.
  function HuffmanTable(lines) {
    this.lines = lines;
    this._assignCodes();
    this._buildDecode();
  }
  // T.88 B.3: assign prefix codes. LENCOUNT[i] = number of lines with prefLen i;
  // FIRSTCODE[i] = first code for length i; then codes assigned in table order.
  HuffmanTable.prototype._assignCodes = function () {
    var lines = this.lines, maxLen = 0, i;
    for (i = 0; i < lines.length; i++) if (lines[i].prefLen > maxLen) maxLen = lines[i].prefLen;
    var lenCount = new Array(maxLen + 1).fill(0);
    for (i = 0; i < lines.length; i++) if (lines[i].prefLen > 0) lenCount[lines[i].prefLen]++;
    var firstCode = new Array(maxLen + 2).fill(0);
    lenCount[0] = 0;
    var curCode = 0;
    for (var len = 1; len <= maxLen; len++) {
      firstCode[len] = curCode;
      curCode = (curCode + lenCount[len]) << 1;
    }
    // assign codes in table order per length
    var nextCode = firstCode.slice();
    for (i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (ln.prefLen > 0) { ln.code = nextCode[ln.prefLen]++; }
    }
    this.maxLen = maxLen;
  };
  HuffmanTable.prototype._buildDecode = function () {
    // map (prefLen,code) -> line, walked bit-by-bit
    this._byLen = {};
    for (var i = 0; i < this.lines.length; i++) {
      var ln = this.lines[i];
      if (ln.prefLen > 0) this._byLen[ln.prefLen + ":" + ln.code] = ln;
    }
  };
  // Decode one value from a BitReader. Returns integer, or null for OOB.
  HuffmanTable.prototype.decode = function (br) {
    var code = 0, len = 0;
    while (len < this.maxLen) {
      code = (code << 1) | br.readBit(); len++;
      var ln = this._byLen[len + ":" + code];
      if (ln) {
        if (ln.oob) return null;
        if (ln.lower) return ln.rangeLow - br.readBits(32);
        if (ln.rangeLen === 32) return ln.rangeLow + br.readBits(32);
        return ln.rangeLow + br.readBits(ln.rangeLen);
      }
    }
    return null; // no match — treat as OOB / error
  };

  // Standard tables B.1–B.15 (T.88 Annex B). Each row transcribed from the spec:
  //   normal: [prefLen, rangeLen, rangeLow]
  //   lower : [prefLen, rangeLen, rangeLow, "lower"]  (32-bit lower range)
  //   upper : [prefLen, 32, rangeLow, "upper"]        (32-bit upper range)
  //   oob   : [prefLen, "oob"]
  function stdLine(a) {
    if (a[1] === "oob") return { prefLen: a[0], oob: true };
    if (a[3] === "lower") return { prefLen: a[0], rangeLen: a[1], rangeLow: a[2], lower: true };
    if (a[3] === "upper") return { prefLen: a[0], rangeLen: 32, rangeLow: a[2], upper: true };
    return { prefLen: a[0], rangeLen: a[1], rangeLow: a[2] };
  }
  function makeStdTable(rows) { return new HuffmanTable(rows.map(stdLine)); }

  // Transcribed from ITU-T T.88 Annex B, Tables B.1 through B.15.
  var STD_TABLE_ROWS = {
    1: [[1, 4, 0], [2, 8, 16], [3, 16, 272], [3, 32, 65808, "upper"]],
    2: [[1, 0, 0], [2, 0, 1], [3, 0, 2], [4, 3, 3], [5, 6, 11], [6, 32, 75, "upper"], [6, "oob"]],
    3: [[8, 8, -256], [1, 0, 0], [2, 0, 1], [3, 0, 2], [4, 3, 3], [5, 6, 11], [8, 32, -257, "lower"], [7, 32, 75, "upper"], [6, "oob"]],
    4: [[1, 0, 1], [2, 0, 2], [3, 0, 3], [4, 3, 4], [5, 6, 12], [5, 32, 76, "upper"]],
    5: [[7, 8, -255], [1, 0, 1], [2, 0, 2], [3, 0, 3], [4, 3, 4], [5, 6, 12], [7, 32, -256, "lower"], [6, 32, 76, "upper"]],
    6: [[5, 10, -2048], [4, 9, -1024], [4, 8, -512], [4, 7, -256], [5, 6, -128], [5, 5, -64], [4, 5, -32], [2, 7, 0], [3, 7, 128], [3, 8, 256], [4, 9, 512], [4, 10, 1024], [6, 32, -2049, "lower"], [6, 32, 2048, "upper"]],
    7: [[4, 9, -1024], [3, 8, -512], [4, 7, -256], [5, 6, -128], [5, 5, -64], [4, 5, -32], [4, 5, 0], [5, 5, 32], [5, 6, 64], [4, 7, 128], [3, 8, 256], [3, 9, 512], [3, 10, 1024], [5, 32, -1025, "lower"], [5, 32, 2048, "upper"]],
    8: [[8, 3, -15], [9, 1, -7], [8, 1, -5], [9, 0, -3], [7, 0, -2], [4, 0, -1], [2, 1, 0], [5, 0, 2], [6, 0, 3], [3, 4, 4], [6, 1, 20], [4, 4, 22], [4, 5, 38], [5, 6, 70], [5, 7, 134], [6, 7, 262], [7, 8, 390], [6, 10, 646], [9, 32, -16, "lower"], [9, 32, 1670, "upper"], [2, "oob"]],
    9: [[8, 4, -31], [9, 2, -15], [8, 2, -11], [9, 1, -7], [7, 1, -5], [4, 1, -3], [3, 1, -1], [3, 1, 1], [5, 1, 3], [6, 1, 5], [3, 5, 7], [6, 2, 39], [4, 5, 43], [4, 6, 75], [5, 7, 139], [5, 8, 267], [6, 8, 523], [7, 9, 779], [6, 11, 1291], [9, 32, -32, "lower"], [9, 32, 3339, "upper"], [2, "oob"]],
    10: [[7, 4, -21], [8, 0, -5], [7, 0, -4], [5, 0, -3], [2, 2, -2], [5, 0, 2], [6, 0, 3], [7, 0, 4], [8, 0, 5], [2, 6, 6], [5, 5, 70], [6, 5, 102], [6, 6, 134], [6, 7, 198], [6, 8, 326], [6, 9, 582], [6, 10, 1094], [7, 11, 2118], [8, 32, -22, "lower"], [8, 32, 4166, "upper"], [2, "oob"]],
    11: [[1, 0, 1], [2, 1, 2], [4, 0, 4], [4, 1, 5], [5, 1, 7], [5, 2, 9], [6, 2, 13], [7, 2, 17], [7, 3, 21], [7, 4, 29], [7, 5, 45], [7, 6, 77], [7, 32, 141, "upper"]],
    12: [[1, 0, 1], [2, 0, 2], [3, 1, 3], [5, 0, 5], [5, 1, 6], [6, 1, 8], [7, 0, 10], [7, 1, 11], [7, 2, 13], [7, 3, 17], [7, 4, 25], [8, 5, 41], [8, 32, 73, "upper"]],
    13: [[1, 0, 1], [3, 0, 2], [4, 0, 3], [5, 0, 4], [4, 1, 5], [3, 3, 7], [6, 1, 15], [6, 2, 17], [6, 3, 21], [6, 4, 29], [6, 5, 45], [7, 6, 77], [7, 32, 141, "upper"]],
    14: [[3, 0, -2], [3, 0, -1], [1, 0, 0], [3, 0, 1], [3, 0, 2]],
    15: [[7, 4, -24], [6, 2, -8], [5, 1, -4], [4, 0, -2], [3, 0, -1], [1, 0, 0], [3, 0, 1], [4, 0, 2], [5, 1, 3], [6, 2, 5], [7, 4, 9], [7, 32, -25, "lower"], [7, 32, 25, "upper"]]
  };
  var _stdCache = {};
  function stdHuffTable(n) { return _stdCache[n] || (_stdCache[n] = makeStdTable(STD_TABLE_ROWS[n])); }

  // Custom Huffman table segment (type 53, T.88 §7.4.13 + B.2). Parse into a
  // HuffmanTable. Layout: 1 flags byte, HTLOW (i32), HTHIGH (i32), then lines of
  // PREFLEN (HTPS bits) [+ RANGELEN (HTRS bits)] for each range from HTLOW to
  // HTHIGH; then a lower-range line, an upper-range line, and (if OOB flag) an
  // OOB line.
  function parseCustomHuffTable(data, start, end) {
    var br = new BitReader(data, start, end);
    var flags = br.readBits(8);
    var oobUsed = flags & 1;
    var htps = ((flags >> 1) & 7) + 1;   // prefix-length size
    var htrs = ((flags >> 4) & 7) + 1;   // range-length size
    // HTLOW / HTHIGH are 32-bit signed, byte aligned (we just read at bit 0)
    var htlow = br.readBits(32) | 0;
    var hthigh = br.readBits(32) | 0;
    var lines = [], curLow = htlow;
    while (curLow < hthigh) {
      var prefLen = br.readBits(htps);
      var rangeLen = br.readBits(htrs);
      lines.push({ prefLen: prefLen, rangeLen: rangeLen, rangeLow: curLow });
      curLow += (1 << rangeLen);
    }
    // lower range line
    var lowerPref = br.readBits(htps);
    lines.push({ prefLen: lowerPref, rangeLen: 32, rangeLow: htlow - 1, lower: true });
    // upper range line
    var upperPref = br.readBits(htps);
    lines.push({ prefLen: upperPref, rangeLen: 32, rangeLow: hthigh, upper: true });
    // OOB line
    if (oobUsed) { var oobPref = br.readBits(htps); lines.push({ prefLen: oobPref, oob: true }); }
    return new HuffmanTable(lines);
  }

  // Build a symbol-ID Huffman table for the text region (T.88 §6.4.9). The
  // run-code table (35 run codes) is read first (each a 4-bit prefix length),
  // assigned prefix codes, then used to decode the SBSYMCODES prefix lengths;
  // finally SBSYMCODES prefix lengths become the symbol-ID Huffman table.
  function decodeSymbolIDHuffTable(br, numSyms) {
    // 1) 35 run-code prefix lengths, 4 bits each
    var runCodeLines = [];
    for (var i = 0; i < 35; i++) runCodeLines.push({ prefLen: br.readBits(4), rangeLen: 0, rangeLow: i });
    var runTable = new HuffmanTable(runCodeLines);
    // 2) decode numSyms symbol-code prefix lengths using the run-code table
    var codeLengths = new Array(numSyms).fill(0);
    var prevLen = 0, k = 0;
    while (k < numSyms) {
      var code = runTable.decode(br);
      if (code === null) { k++; continue; }
      if (code < 32) { codeLengths[k++] = code; prevLen = code; }
      else if (code === 32) { var n = br.readBits(2) + 3; for (var r = 0; r < n && k < numSyms; r++) codeLengths[k++] = prevLen; }
      else if (code === 33) { var n2 = br.readBits(3) + 3; for (var r2 = 0; r2 < n2 && k < numSyms; r2++) codeLengths[k++] = 0; }
      else if (code === 34) { var n3 = br.readBits(7) + 11; for (var r3 = 0; r3 < n3 && k < numSyms; r3++) codeLengths[k++] = 0; }
      else break;
    }
    // 3) build the symbol-ID table: line i has prefLen=codeLengths[i], value=i
    var symLines = [];
    for (var s = 0; s < numSyms; s++) symLines.push({ prefLen: codeLengths[s], rangeLen: 0, rangeLow: s });
    return new HuffmanTable(symLines);
  }

  // M4: MMR-coded regions (ITU-T T.88 §6.2.6 — generic regions with the MMR flag,
  // and MMR symbol/halftone bitmaps) are coded with ITU-T T.6 (Group 4, pure 2D).
  // Decode them via KeyPDF's own clean-room CCITTFaxDecoder (globalThis) — the
  // same T.6 engine used for /CCITTFaxDecode, verified byte-for-byte vs poppler.
  // Returns the JBIG2 bitmap (array of Uint8Array rows, 1 = black) or null if the
  // CCITT decoder is unavailable. K=-1 (2D), BlackIs1 (JBIG2 1==black), no EOL/EOB.
  function decodeMMR(data, start, end, w, h) {
    var CCITT = (typeof globalThis !== "undefined" && globalThis.CCITTFaxDecoder)
      || (typeof window !== "undefined" && window.CCITTFaxDecoder) || null;
    if (!CCITT || !(w > 0) || !(h > 0)) return null;
    var pos = start | 0, lim = (end == null ? data.length : end) | 0;
    var source = { next: function () { return pos < lim ? data[pos++] : -1; } };
    var dec;
    try { dec = new CCITT(source, { K: -1, Columns: w, Rows: h, BlackIs1: true, EndOfBlock: false }); }
    catch (_) { return null; }
    var bm = newBitmap(w, h, 0);
    for (var y = 0; y < h; y++) {
      var row = bm[y], cur = 0, bit = -1;
      for (var x = 0; x < w; x++) {
        if (bit < 0) { cur = dec.readNextChar(); if (cur === -1 || cur == null) cur = 0; bit = 7; }
        row[x] = (cur >> bit) & 1;   // MSB-first; BlackIs1 → 1 == black already
        bit--;
      }
    }
    return bm;
  }

  // Decode `nPlanes` consecutive MMR (ITU-T T.6) images of w×h from ONE continuous
  // bit stream (T.88 §C.5 / §6.6.5.2 MMR halftone grayscale bitplanes). Each plane
  // is its own T.6 image terminated by an EOFB (two EOLs: 000000000001×2); the
  // planes are NOT byte-aligned to each other, so a single CCITTFaxDecoder object
  // (hence a single BitReader) is reused across planes — we only reset the per-
  // image T.6 state between planes, preserving the exact bit position. Running each
  // plane with EndOfBlock=true makes the decoder consume that plane's trailing EOFB
  // (its _rowPrologue treats two consecutive EOLs as end-of-block), leaving the
  // reader positioned at the start of the next plane. Returns an array of nPlanes
  // bitmaps (each w×h), or null if the CCITT decoder is unavailable.
  function decodeMMRPlanes(data, start, end, w, h, nPlanes) {
    var CCITT = (typeof globalThis !== "undefined" && globalThis.CCITTFaxDecoder)
      || (typeof window !== "undefined" && window.CCITTFaxDecoder) || null;
    if (!CCITT || !(w > 0) || !(h > 0) || !(nPlanes > 0)) return null;
    var pos = start | 0, lim = (end == null ? data.length : end) | 0;
    var source = { next: function () { return pos < lim ? data[pos++] : -1; } };
    var dec;
    // EndOfBlock=true so each plane's decode terminates on (and consumes) its EOFB.
    try { dec = new CCITT(source, { K: -1, Columns: w, Rows: h, BlackIs1: true, EndOfBlock: true }); }
    catch (_) { return null; }
    var planes = [];
    for (var p = 0; p < nPlanes; p++) {
      if (p > 0) {
        // Reset the per-image T.6 state, KEEP dec.reader (bit position) so the next
        // plane continues from immediately after the previous plane's EOFB.
        dec.refChanges = [w, w];
        dec.rowBuffer = null; dec.rowOffset = 0; dec.rowsDecoded = 0;
        dec.done = false; dec.firstRow = true;
      }
      var bm = newBitmap(w, h, 0);
      for (var y = 0; y < h; y++) {
        var row = bm[y], cur = 0, bit = -1;
        for (var x = 0; x < w; x++) {
          if (bit < 0) { cur = dec.readNextChar(); if (cur === -1 || cur == null) cur = 0; bit = 7; }
          row[x] = (cur >> bit) & 1;
          bit--;
        }
      }
      planes.push(bm);
      // After h rows the decoder capped at Rows but has NOT consumed the trailing
      // EOFB (two EOLs). Consume it via _rowPrologue so the next plane starts clean.
      if (p < nPlanes - 1 && typeof dec._rowPrologue === "function") {
        try { dec._rowPrologue(); } catch (_) { }
      }
    }
    return planes;
  }

  // A bitmap is an array of Uint8Array rows (1 byte/pixel, 0/1). bit=1 == black.
  function newBitmap(w, h, fill) { var b = new Array(h); for (var y = 0; y < h; y++) { b[y] = new Uint8Array(w); if (fill) b[y].fill(1); } return b; }
  // Per-context {index,mps} store, indexed by the integer context label.
  function CtxStore(size) { this.i = new Uint8Array(size); this.m = new Uint8Array(size); }
  function mqBit(mq, store, k) { return mq.decodeStore(store, k); }

  // Generic-region templates (T.88 §6.2.5.3). Fixed coding pixels; AT pixels are
  // appended (nominal defaults below, or from the segment). The context label is
  // the template pixels read in (y,x)-sorted order, MSB first.
  var GB_FIXED = [
    [{ x: -1, y: -2 }, { x: 0, y: -2 }, { x: 1, y: -2 }, { x: -2, y: -1 }, { x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 }, { x: 2, y: -1 }, { x: -4, y: 0 }, { x: -3, y: 0 }, { x: -2, y: 0 }, { x: -1, y: 0 }],
    [{ x: -1, y: -2 }, { x: 0, y: -2 }, { x: 1, y: -2 }, { x: 2, y: -2 }, { x: -2, y: -1 }, { x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 }, { x: 2, y: -1 }, { x: -3, y: 0 }, { x: -2, y: 0 }, { x: -1, y: 0 }],
    [{ x: -1, y: -2 }, { x: 0, y: -2 }, { x: 1, y: -2 }, { x: -2, y: -1 }, { x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 }, { x: -2, y: 0 }, { x: -1, y: 0 }],
    [{ x: -3, y: -1 }, { x: -2, y: -1 }, { x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 }, { x: -4, y: 0 }, { x: -3, y: 0 }, { x: -2, y: 0 }, { x: -1, y: 0 }]
  ];
  var GB_AT_DEFAULT = [
    [{ x: 3, y: -1 }, { x: -3, y: -1 }, { x: 2, y: -2 }, { x: -2, y: -2 }],
    [{ x: 3, y: -1 }], [{ x: 2, y: -1 }], [{ x: 2, y: -1 }]
  ];
  var GB_TPGD_CTX = [0x9b25, 0x0795, 0x00e5, 0x0195];

  function gbTemplateSorted(template, at) {
    var t = GB_FIXED[template].concat(at && at.length ? at : GB_AT_DEFAULT[template]);
    t.sort(function (a, b) { return a.y - b.y || a.x - b.x; });
    return t;
  }
  // Arithmetic generic-region decode (T.88 §6.2.5.7), all 4 templates + TPGDON.
  function decodeGenericArith(w, h, template, tpgdon, at, mq, store, skip) {
    var bm = newBitmap(w, h, false);
    var tmpl = gbTemplateSorted(template, at), n = tmpl.length;
    var tx = new Int32Array(n), ty = new Int32Array(n);
    for (var k = 0; k < n; k++) { tx[k] = tmpl[k].x; ty[k] = tmpl[k].y; }
    var ltp = 0;
    // Template 0's standard 16-pixel neighborhood consists of three horizontal
    // windows (5 bits from y-2, 7 from y-1, 4 already-decoded bits from y). Slide
    // those windows one bit at a time instead of re-reading and bounds-checking
    // all 16 neighbors for every output pixel.
    var standardT0 = template === 0 && n === 16;
    if (standardT0) {
      var ex = [-2,-1,0,1,2, -3,-2,-1,0,1,2,3, -4,-3,-2,-1];
      var ey = [-2,-2,-2,-2,-2, -1,-1,-1,-1,-1,-1,-1, 0,0,0,0];
      for (var ek = 0; ek < 16; ek++) {
        if (tx[ek] !== ex[ek] || ty[ek] !== ey[ek]) { standardT0 = false; break; }
      }
    }
    if (standardT0 && !skip) {
      for (var fy = 0; fy < h; fy++) {
        if (tpgdon) {
          ltp ^= mqBit(mq, store, GB_TPGD_CTX[0]);
          if (ltp) { if (fy > 0) bm[fy].set(bm[fy - 1]); continue; }
        }
        var frow = bm[fy], r1 = fy > 0 ? bm[fy - 1] : null, r2 = fy > 1 ? bm[fy - 2] : null;
        var a = r2 ? ((r2[0] || 0) << 2) | ((r2[1] || 0) << 1) | (r2[2] || 0) : 0;
        var b = r1 ? ((r1[0] || 0) << 3) | ((r1[1] || 0) << 2) | ((r1[2] || 0) << 1) | (r1[3] || 0) : 0;
        var c = 0;
        for (var fx = 0; fx < w; fx++) {
          frow[fx] = mqBit(mq, store, (a << 11) | (b << 4) | c);
          a = ((a << 1) & 31) | (r2 && fx + 3 < w ? r2[fx + 3] : 0);
          b = ((b << 1) & 127) | (r1 && fx + 4 < w ? r1[fx + 4] : 0);
          c = ((c << 1) & 15) | frow[fx];
        }
      }
      return bm;
    }
    for (var y = 0; y < h; y++) {
      if (tpgdon) {
        ltp ^= mqBit(mq, store, GB_TPGD_CTX[template]);
        if (ltp) { if (y > 0) bm[y].set(bm[y - 1]); continue; }
      }
      var row = bm[y];
      for (var x = 0; x < w; x++) {
        if (skip && skip[y][x]) { row[x] = 0; continue; }
        var ctx = 0;
        for (var j = 0; j < n; j++) {
          var xx = x + tx[j], yy = y + ty[j];
          ctx = (ctx << 1) | ((xx < 0 || xx >= w || yy < 0) ? 0 : bm[yy][xx]);
        }
        row[x] = mqBit(mq, store, ctx);
      }
    }
    return bm;
  }

  // ── Refinement region (T.88 §6.3) ───────────────────────────────────────────
  //    Refines a reference bitmap into an output bitmap using 2 refinement
  //    templates + arithmetic coding, optionally with TPGRON typical prediction.
  //    A refinement context reads pixels from BOTH the destination bitmap being
  //    formed (D) and the reference bitmap (R), the latter offset by (dx,dy)
  //    (i.e. reference pixel at (x - dx + rx, y - dy + ry)). Each template pixel
  //    is {x,y,r:true} for a reference-plane pixel, else a destination pixel.
  //
  //    GRTEMPLATE 1 (T.88 Fig. 15) — 10 pixels, no AT:
  //      D: (-1,-1),(0,-1),(1,-1),(-1,0)
  //      R: (0,-1), (-1,0),(0,0),(1,0), (0,1)
  //    Assembled MSB-first in the fixed spec order below.
  var GR_TEMPLATE1 = [
    { x: -1, y: -1, r: false }, { x: 0, y: -1, r: false }, { x: 1, y: -1, r: false },
    { x: -1, y: 0, r: false },
    { x: 0, y: -1, r: true },
    { x: -1, y: 0, r: true }, { x: 0, y: 0, r: true }, { x: 1, y: 0, r: true },
    { x: 0, y: 1, r: true }
  ];
  //    GRTEMPLATE 0 (T.88 Fig. 14) — 13 pixels, AT1 (destination) + AT2 (reference).
  //    Nominal AT1 = (-1,-1) in D, AT2 = (-1,1) in R. Fixed pixels:
  //      D: (0,-1),(1,-1),(-1,0)  + AT1
  //      R: (0,-1),(1,-1), (-1,0),(0,0),(1,0), (-1,1),(0,1),(1,1)  + AT2
  function grTemplate0(at) {
    // at = [{x,y} AT1 in D, {x,y} AT2 in R]; nominal if absent.
    var at1 = (at && at[0]) ? at[0] : { x: -1, y: -1 };
    var at2 = (at && at[1]) ? at[1] : { x: -1, y: 1 };
    return [
      { x: at1.x, y: at1.y, r: false },
      { x: 0, y: -1, r: false }, { x: 1, y: -1, r: false }, { x: -1, y: 0, r: false },
      { x: 0, y: -1, r: true }, { x: 1, y: -1, r: true },
      { x: -1, y: 0, r: true }, { x: 0, y: 0, r: true }, { x: 1, y: 0, r: true },
      { x: at2.x, y: at2.y, r: true },
      { x: -1, y: 1, r: true }, { x: 0, y: 1, r: true }, { x: 1, y: 1, r: true }
    ];
  }
  // TPGRON "typical prediction" context labels (T.88 §6.3.5.6): a fixed context is
  // decoded once per row to test whether the whole row equals the reference's
  // 3x3-neighbourhood-consistent value. These constants are the spec's SLTP
  // contexts for GRTEMPLATE 0 and 1 respectively.
  var GR_TPGR_CTX = [0x0100, 0x0080];

  function refPixel(ref, dx, dy, x, y) {
    var rx = x - dx, ry = y - dy;
    if (ry < 0 || ry >= ref.length) return 0;
    var row = ref[ry];
    if (rx < 0 || rx >= row.length) return 0;
    return row[rx];
  }
  // Decode a refinement region (T.88 §6.3.5.7). w×h output, refining `ref` placed
  // at offset (dx,dy). Uses a shared MQ decoder + refinement context store.
  function decodeRefinement(w, h, template, tpgron, ref, dx, dy, at, mq, store) {
    var bm = newBitmap(w, h, 0);
    var tmpl = template === 0 ? grTemplate0(at) : GR_TEMPLATE1;
    var n = tmpl.length;
    var ltp = 0;
    for (var y = 0; y < h; y++) {
      if (tpgron) ltp ^= mqBit(mq, store, GR_TPGR_CTX[template]);
      var row = bm[y];
      for (var x = 0; x < w; x++) {
        if (tpgron && ltp) {
          // Typical prediction: if the reference's 3x3 neighbourhood is uniform,
          // copy that value; otherwise decode normally.
          var rx = x - dx, ry = y - dy, sum = 0, cnt = 0;
          for (var oy = -1; oy <= 1; oy++) for (var ox = -1; ox <= 1; ox++) {
            var yy = ry + oy, xx = rx + ox;
            var v = (yy < 0 || yy >= ref.length || xx < 0 || xx >= ref[0].length) ? 0 : ref[yy][xx];
            sum += v; cnt++;
          }
          if (sum === 0) { row[x] = 0; continue; }
          if (sum === cnt) { row[x] = 1; continue; }
        }
        var ctx = 0;
        for (var j = 0; j < n; j++) {
          var p = tmpl[j], bit;
          if (p.r) bit = refPixel(ref, dx, dy, x + p.x, y + p.y);
          else {
            var gx = x + p.x, gy = y + p.y;
            bit = (gx < 0 || gx >= w || gy < 0 || gy > y || (gy === y && gx >= x)) ? 0 : bm[gy][gx];
          }
          ctx = (ctx << 1) | bit;
        }
        row[x] = mqBit(mq, store, ctx);
      }
    }
    return bm;
  }

  // ── Segment header parser (T.88 §7.2) ───────────────────────────────────────
  function parseSegmentHeader(r) {
    var seg = {};
    seg.number = r.u32();
    var flags = r.byte();
    seg.type = flags & 0x3f;
    var pageAssoc4 = !!(flags & 0x40);
    // referred-to count + retention flags
    var rt = r.byte();
    var count = rt >> 5;
    if (count === 7) {
      r.pos--; count = r.u32() & 0x1fffffff;
      var retainBytes = 4 + Math.ceil((count + 1) / 8);
      r.pos += retainBytes - 4;
    }
    // referred-to segment numbers (size depends on THIS segment's number)
    var refSize = seg.number <= 256 ? 1 : (seg.number <= 65536 ? 2 : 4);
    seg.referredTo = [];
    for (var i = 0; i < count; i++) seg.referredTo.push(refSize === 1 ? r.byte() : (refSize === 2 ? r.u16() : r.u32()));
    seg.pageAssociation = pageAssoc4 ? r.u32() : r.byte();
    seg.length = r.u32();
    seg.headerEnd = r.pos;
    return seg;
  }
  function parseRegionInfo(r) {
    return { width: r.u32(), height: r.u32(), x: r.u32(), y: r.u32(), combOp: r.byte() & 7 };
  }
  // Composite a region bitmap onto the page at (x,y) with a combination operator.
  function composite(page, region, x, y, op) {
    for (var ry = 0; ry < region.length; ry++) {
      var py = y + ry; if (py < 0 || py >= page.length) continue;
      var pr = page[py], rr = region[ry];
      for (var rx = 0; rx < rr.length; rx++) {
        var px = x + rx; if (px < 0 || px >= pr.length) continue;
        var s = rr[rx], d = pr[px], v;
        switch (op) { case 0: v = d | s; break; case 1: v = d & s; break; case 2: v = d ^ s; break; case 3: v = (d ^ s) ^ 1; break; default: v = s; }
        pr[px] = v & 1;
      }
    }
  }

  function Jbig2Image() { this.width = 0; this.height = 0; }
  function log2ceil(n) { var c = 0, v = 1; while (v < n) { v <<= 1; c++; } return c; }

  // Read an uncompressed bitmap of w×h from a byte-aligned bit source (rows are
  // byte-padded per T.88 — a collective/height-class bitmap when BMSIZE=0).
  function readUncompressedBitmap(br, w, h) {
    br.align();
    var bm = newBitmap(w, h, 0);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) bm[y][x] = br.readBit();
      br.align();  // rows byte-aligned
    }
    return bm;
  }

  // ── Symbol dictionary decode (T.88 §6.5): arithmetic (M3) + Huffman (M5). ────
  //    customTables: array of HuffmanTable from referred-to type-53 segments,
  //    consumed in order by the SDHUFF* "custom" selectors.
  function decodeSymbolDict(data, ds, de, inputSymbols, customTables) {
    var r = new Reader(data, ds, de);
    var flags = r.u16();
    var huff = flags & 1, refagg = (flags >> 1) & 1,
      sdHuffDH = (flags >> 2) & 3, sdHuffDW = (flags >> 4) & 3,
      sdHuffBM = (flags >> 6) & 1, sdHuffAgg = (flags >> 7) & 1,
      template = (flags >> 10) & 3, rtemplate = (flags >> 12) & 1;
    // Huffman + SDREFAGG combination is not implemented here (rare); fall back.
    if (huff && refagg) return null;
    if (huff) return decodeSymbolDictHuffman(data, r, de, inputSymbols, customTables || [],
      { dh: sdHuffDH, dw: sdHuffDW, bm: sdHuffBM, agg: sdHuffAgg });
    var at = [], nAt = template === 0 ? 4 : 1, a;
    for (a = 0; a < nAt; a++) at.push({ x: r.i8(), y: r.i8() });
    // Refinement AT pixels (SDRTEMPLATE 0 → 2 AT pairs) when SDREFAGG=1.
    var rat = [];
    if (refagg && rtemplate === 0) { rat.push({ x: r.i8(), y: r.i8() }); rat.push({ x: r.i8(), y: r.i8() }); }
    var numEx = r.u32(), numNew = r.u32();
    var mq = new MQDecoder(data, r.pos, de);
    var gbStore = new CtxStore(1 << 16);
    var grStore = new CtxStore(1 << 14);
    var IADH = new ArithIntCtx(), IADW = new ArithIntCtx(), IAEX = new ArithIntCtx(), IAAI = new ArithIntCtx();
    var IARDX = new ArithIntCtx(), IARDY = new ArithIntCtx();
    var symCodeLen0 = Math.max(1, log2ceil((inputSymbols.length + numNew) || 1));
    var IAIDsd = new ArithIdCtx(symCodeLen0);
    var newSyms = [], hcHeight = 0;
    while (newSyms.length < numNew) {
      var dh = IADH.decode(mq); if (dh === null) break;
      hcHeight += dh;
      var symWidth = 0;
      while (true) {
        var dw = IADW.decode(mq);
        if (dw === null) break;                        // end of height class
        symWidth += dw;
        if (newSyms.length >= numNew || !(symWidth > 0) || !(hcHeight > 0)) break;
        if (refagg) {
          // SDREFAGG=1 (T.88 §6.5.8.2): REFAGGNINST symbols. ==1 → a single
          // refinement of a referenced symbol (IAID) offset by IARDX/IARDY.
          // >1 → a text-region aggregate (not implemented — rare, fall back).
          var nInst = IAAI.decode(mq);
          if (nInst !== 1) return null;
          var id = IAIDsd.decode(mq);
          var rdx = IARDX.decode(mq), rdy = IARDY.decode(mq);
          var allSoFar = inputSymbols.concat(newSyms);
          var refSym = allSoFar[id] || newBitmap(symWidth, hcHeight, 0);
          // Reference placed at (RDX,RDY) inside the new symbol's WxH box.
          var refined = decodeRefinement(symWidth, hcHeight, rtemplate, 0, refSym, rdx, rdy, rat, mq, grStore);
          newSyms.push(refined);
        } else {
          // Non-refinement: each symbol is a generic-region bitmap (shared GB ctx).
          newSyms.push(decodeGenericArith(symWidth, hcHeight, template, false, at, mq, gbStore));
        }
      }
    }
    // Export flags (§6.5.10): alternating non-exported/exported runs via IAEX.
    var all = inputSymbols.concat(newSyms), exported = [], exFlag = false, idx = 0, guard = 0;
    while (idx < all.length && guard++ < all.length + 4) {
      var run = IAEX.decode(mq);
      if (run === null || run < 0) break;
      if (exFlag) for (var e = 0; e < run && idx < all.length; e++) exported.push(all[idx++]);
      else idx += run;
      exFlag = !exFlag;
    }
    if (!exported.length && newSyms.length) exported = newSyms.slice(0, numEx || newSyms.length);
    return exported;
  }

  // ── Huffman symbol dictionary (T.88 §6.5 with SDHUFF=1, SDREFAGG=0) ──────────
  //    Height classes: IADH-delta heights, IADW-delta widths, and a per-height-
  //    class COLLECTIVE bitmap. TOTWIDTH = sum of the class's symbol widths; the
  //    collective bitmap is TOTWIDTH×HCHEIGHT. BMSIZE (IABMSIZE table B.1 or
  //    custom): 0 => uncompressed row-padded bitmap; else MMR-coded of BMSIZE
  //    bytes. Symbols are sliced left-to-right out of the collective bitmap.
  function decodeSymbolDictHuffman(data, r, de, inputSymbols, customTables, sel) {
    var template = 0; // template AT bytes are absent when SDHUFF=1 (no arith GB)
    var numEx = r.u32(), numNew = r.u32();
    // Select the DH / DW / BMSIZE tables (standard or custom, in referred order).
    var ci = 0;
    var tDH = sel.dh === 3 ? customTables[ci++] : stdHuffTable(sel.dh === 0 ? 4 : 5);
    var tDW = sel.dw === 3 ? customTables[ci++] : stdHuffTable(sel.dw === 0 ? 2 : 3);
    var tBM = sel.bm === 1 ? customTables[ci++] : stdHuffTable(1);
    // (aggregate table selector consumes one too, but SDREFAGG=0 so unused)
    if (!tDH || !tDW || !tBM) return null;
    var br = new BitReader(data, r.pos, de);
    var newSyms = [], hcHeight = 0, guard = 0;
    while (newSyms.length < numNew && guard++ < numNew + 64) {
      var dh = tDH.decode(br); if (dh === null) break;
      hcHeight += dh;
      var symWidth = 0, totWidth = 0, hcFirst = newSyms.length, widths = [];
      while (true) {
        var dw = tDW.decode(br);
        if (dw === null) break;                         // OOB = end of height class
        symWidth += dw;
        if (newSyms.length + widths.length >= numNew || !(symWidth > 0) || !(hcHeight > 0)) break;
        widths.push(symWidth); totWidth += symWidth;
      }
      // Read the collective bitmap for this height class.
      var bmSize = tBM.decode(br);
      br.align();
      var collective;
      if (bmSize === 0) {
        collective = readUncompressedBitmap(br, totWidth, hcHeight);
      } else {
        collective = decodeMMR(data, br.bytePosition(), br.bytePosition() + bmSize, totWidth, hcHeight);
        br.bytePos = br.bytePosition() + bmSize; br.bit = 0;
        if (!collective) return null;
      }
      // Slice symbols out of the collective bitmap left-to-right.
      var xoff = 0;
      for (var wI = 0; wI < widths.length; wI++) {
        var w = widths[wI], sub = newBitmap(w, hcHeight, 0);
        for (var yy = 0; yy < hcHeight; yy++) for (var xx = 0; xx < w; xx++) sub[yy][xx] = collective[yy][xoff + xx];
        newSyms.push(sub); xoff += w;
      }
    }
    // Export flags (§6.5.10) — Huffman uses table B.1 for the runs (per T.88 the
    // EXFLAGS are read with the IAEX equivalent = standard table B.1).
    var tEX = stdHuffTable(1);
    var all = inputSymbols.concat(newSyms), exported = [], exFlag = false, idx = 0, g2 = 0;
    while (idx < all.length && g2++ < all.length + 4) {
      var run = tEX.decode(br);
      if (run === null || run < 0) break;
      if (exFlag) for (var e = 0; e < run && idx < all.length; e++) exported.push(all[idx++]);
      else idx += run;
      exFlag = !exFlag;
    }
    if (!exported.length && newSyms.length) exported = newSyms.slice(0, numEx || newSyms.length);
    return exported;
  }

  // ── Text region decode (T.88 §6.4): arithmetic (M3) + Huffman (M5). ──────────
  function decodeTextRegion(data, ds, de, symbols, customTables) {
    var r = new Reader(data, ds, de);
    var info = parseRegionInfo(r);
    var flags = r.u16();
    var huff = flags & 1, refine = (flags >> 1) & 1, logStrip = (flags >> 2) & 3,
      refCorner = (flags >> 4) & 3, transposed = (flags >> 6) & 1, combOp = (flags >> 7) & 3,
      defPixel = (flags >> 9) & 1, dsOffset = (flags << 17) >> 27, rtemplate = (flags >> 15) & 1;
    var stripSize = 1 << logStrip;
    customTables = customTables || [];

    // Huffman flags + FS/DS/DT (+ refinement RDW/RDH/RDX/RDY/RSIZE) table select.
    var tFS, tDS, tDT;
    if (huff) {
      var hflags = r.u16(), ci = 0;
      var selFS = hflags & 3, selDS = (hflags >> 2) & 3, selDT = (hflags >> 4) & 3;
      // refinement selectors (bits 6..13) skipped — refine unsupported here
      tFS = selFS === 3 ? customTables[ci++] : stdHuffTable(selFS === 0 ? 6 : 7);
      tDS = selDS === 3 ? customTables[ci++] : stdHuffTable(selDS === 0 ? 8 : (selDS === 1 ? 9 : 10));
      tDT = selDT === 3 ? customTables[ci++] : stdHuffTable(selDT === 0 ? 11 : (selDT === 1 ? 12 : 13));
      if (!tFS || !tDS || !tDT) return null;
    }
    // Refinement AT pixels (SBRTEMPLATE 0 → 2 AT pairs) when SBREFINE=1.
    var rat = [];
    if (refine && !rtemplate) { rat.push({ x: r.i8(), y: r.i8() }); rat.push({ x: r.i8(), y: r.i8() }); }
    // Huffman + per-instance refinement is not implemented (rare); fall back.
    if (huff && refine) return null;
    var numInstances = r.u32();
    var bm = newBitmap(info.width, info.height, defPixel);

    // Value sources: arithmetic (IAx over MQ) or Huffman (tables over BitReader).
    var mq = null, br = null, IADT, IAFS, IADS, IAIT, IAID, symIdTable;
    var IARI, IARDW, IARDH, IARDX, IARDY, grStore;
    var symCodeLen = Math.max(1, log2ceil(symbols.length || 1));
    if (huff) {
      br = new BitReader(data, r.pos, de);
      symIdTable = decodeSymbolIDHuffTable(br, symbols.length || 1);
      br.align();
    } else {
      mq = new MQDecoder(data, r.pos, de);
      IADT = new ArithIntCtx(); IAFS = new ArithIntCtx(); IADS = new ArithIntCtx();
      IAIT = new ArithIntCtx(); IAID = new ArithIdCtx(symCodeLen);
      if (refine) {
        IARI = new ArithIntCtx(); IARDW = new ArithIntCtx(); IARDH = new ArithIntCtx();
        IARDX = new ArithIntCtx(); IARDY = new ArithIntCtx(); grStore = new CtxStore(1 << 14);
      }
    }
    var decDT = function () { return huff ? tDT.decode(br) : IADT.decode(mq); };
    var decFS = function () { return huff ? tFS.decode(br) : IAFS.decode(mq); };
    var decDS = function () { return huff ? tDS.decode(br) : IADS.decode(mq); };
    var decIT = function () { return huff ? br.readBits(logStrip) : IAIT.decode(mq); };
    var decID = function () { return huff ? symIdTable.decode(br) : IAID.decode(mq); };

    var stripT = -(decDT()) * stripSize, firstS = 0, inst = 0, safety = 0;
    while (inst < numInstances && safety++ < numInstances + 8) {
      stripT += decDT() * stripSize;
      firstS += decFS();
      var curS = firstS, first = true;
      while (true) {
        if (!first) { var d = decDS(); if (d === null) break; curS += d + dsOffset; }
        first = false;
        if (inst >= numInstances) break;
        var curT = stripT + (stripSize === 1 ? 0 : decIT());
        var id = decID();
        var sym = symbols[id];
        // Per-instance refinement (SBREFINE=1, T.88 §6.4.11): an RI bit; if set,
        // the placed symbol is a refinement of symbols[id] (IARDW/IARDH grow the
        // box, IARDX/IARDY offset the reference within it).
        if (refine && sym && sym.length) {
          var ri = IARI.decode(mq);
          if (ri) {
            var rdw = IARDW.decode(mq), rdh = IARDH.decode(mq);
            var rdx = IARDX.decode(mq), rdy = IARDY.decode(mq);
            var nw = sym[0].length + (rdw || 0), nh = sym.length + (rdh || 0);
            if (nw > 0 && nh > 0) {
              // Reference offset per spec: floor(RDW/2)+RDX, floor(RDH/2)+RDY.
              var ox = (rdw >> 1) + (rdx || 0), oy = (rdh >> 1) + (rdy || 0);
              sym = decodeRefinement(nw, nh, rtemplate, 0, sym, ox, oy, rat, mq, grStore);
            }
          }
        }
        if (sym && sym.length) {
          var Hh = sym.length, Wi = sym[0].length, s0, t0;
          if (transposed) {
            // S is vertical, T horizontal.
            if (refCorner === 0 || refCorner === 1) t0 = curT; else t0 = curT - Wi + 1; // left/right = x
            s0 = (refCorner === 0 || refCorner === 2) ? curS : curS; // top corners
            composite(bm, sym, t0, curS, combOp);
            curS += Hh - 1;
          } else {
            if (refCorner === 3 || refCorner === 2) curS += Wi - 1;        // right corners: advance first
            s0 = (refCorner === 3 || refCorner === 2) ? curS - Wi + 1 : curS;
            t0 = (refCorner === 0 || refCorner === 2) ? curT - Hh + 1 : curT; // bottom corners
            composite(bm, sym, s0, t0, combOp);
            if (refCorner === 1 || refCorner === 0) curS += Wi - 1;         // left corners: advance after
          }
        }
        inst++;
      }
    }
    return { info: info, bitmap: bm };
  }

  // ── Pattern dictionary (T.88 §6.7, segment type 16) ─────────────────────────
  //    Decodes the collective bitmap (generic region, arith or MMR) then splits
  //    it into GRAYMAX+1 patterns of HDPW × HDPH each. Returns Pattern[] (bitmaps).
  function decodePatternDict(data, ds, de) {
    var r = new Reader(data, ds, de);
    var flags = r.byte();
    var hdmmr = flags & 1, hdtemplate = (flags >> 1) & 3;
    var hdpw = r.byte(), hdph = r.byte();
    var grayMax = r.u32();
    var nPat = grayMax + 1;
    var collW = nPat * hdpw, collH = hdph;
    var collective;
    if (hdmmr) {
      collective = decodeMMR(data, r.pos, de, collW, collH);
      if (!collective) return null;
    } else {
      // AT pixels fixed per T.88 §6.7.5: AT1=(-HDPW,0); template-2/3 use only AT1;
      // template 0/1 also use nominal AT2=( -3,-1), AT3=(2,-2), AT4=(-2,-2).
      var at = [{ x: -hdpw, y: 0 }, { x: -3, y: -1 }, { x: 2, y: -2 }, { x: -2, y: -2 }];
      var mq = new MQDecoder(data, r.pos, de);
      var store = new CtxStore(1 << 16);
      collective = decodeGenericArith(collW, collH, hdtemplate, false, at, mq, store);
    }
    var patterns = [];
    for (var p = 0; p < nPat; p++) {
      var pat = newBitmap(hdpw, hdph, 0), xo = p * hdpw;
      for (var y = 0; y < hdph; y++) for (var x = 0; x < hdpw; x++) pat[y][x] = collective[y][xo + x];
      patterns.push(pat);
    }
    patterns.patternWidth = hdpw; patterns.patternHeight = hdph; patterns.grayMax = grayMax;
    return patterns;
  }

  // ── Halftone region (T.88 §6.6, segment types 20/22/23) ─────────────────────
  //    Decodes an HGW×HGH grayscale image (bitplanes, Gray-code combined per §C.5)
  //    then places pattern-dictionary patterns onto the region bitmap per the
  //    grayscale value and the grid vectors (HGX/HGY origin + HRX/HRY steps).
  function decodeHalftoneRegion(data, ds, de, patterns) {
    var r = new Reader(data, ds, de);
    var info = parseRegionInfo(r);
    var flags = r.byte();
    var hmmr = flags & 1, htemplate = (flags >> 1) & 3, henableskip = (flags >> 3) & 1,
      hcombop = (flags >> 4) & 7, hdefpixel = (flags >> 7) & 1;
    var hgw = r.u32(), hgh = r.u32();
    var hgx = r.u32() | 0, hgy = r.u32() | 0;   // signed
    var hrx = r.u16(), hry = r.u16();
    if (!patterns || !patterns.length) return null;
    var hpw = patterns.patternWidth, hph = patterns.patternHeight;
    var bitsPerValue = log2ceil(patterns.length); // ceil(log2(grayMax+1))

    var bm = newBitmap(info.width, info.height, hdefpixel);

    // Optional skip bitmap (§6.6.5.1): pixels whose pattern would fall entirely
    // outside the region are skipped.
    var skip = null;
    if (henableskip) {
      skip = newBitmap(hgw, hgh, 0);
      for (var m = 0; m < hgh; m++) for (var nn = 0; nn < hgw; nn++) {
        var xg = (hgx + m * hry + nn * hrx) >> 8;
        var yg = (hgy + m * hrx - nn * hry) >> 8;
        if (xg + hpw <= 0 || xg >= info.width || yg + hph <= 0 || yg >= info.height) skip[m][nn] = 1;
      }
    }

    // Decode the grayscale image (T.88 Annex C.5): bitplanes decoded MSB-first,
    // each a generic region; combined via Gray code.
    var gray = new Array(hgh);
    for (var g = 0; g < hgh; g++) gray[g] = new Int32Array(hgw);
    var planes = [];
    if (hmmr) {
      // T.88 §C.5 / §6.6.5.2: the MMR grayscale bitplanes are bitsPerValue SEPARATE
      // T.6 images (MSB plane first), each terminated by its own EOFB. Decode them
      // as a continuous multi-plane MMR stream (one BitReader across planes).
      var mmrPlanes = decodeMMRPlanes(data, r.pos, de, hgw, hgh, bitsPerValue);
      if (!mmrPlanes) { return null; }
      for (var b = 0; b < bitsPerValue; b++) planes.push(mmrPlanes[b]);
    } else {
      var at = [{ x: htemplate <= 1 ? 3 : 2, y: -1 }, { x: -3, y: -1 }, { x: 2, y: -2 }, { x: -2, y: -2 }];
      var mq = new MQDecoder(data, r.pos, de);
      var store = new CtxStore(1 << 16);
      // Planes decoded MSB-first, all sharing the same MQ decoder + GB context.
      for (var bp = 0; bp < bitsPerValue; bp++) {
        planes.push(decodeGenericArith(hgw, hgh, htemplate, false, at, mq, store, skip));
      }
    }
    // Gray-code combine (§C.5): bit = plane XOR previous combined bit, MSB first.
    for (var j = bitsPerValue - 1; j >= 0; j--) {
      var plane = planes[bitsPerValue - 1 - j];
      for (var yg2 = 0; yg2 < hgh; yg2++) for (var xg2 = 0; xg2 < hgw; xg2++) {
        var bit = plane[yg2][xg2];
        if (j < bitsPerValue - 1) bit ^= (gray[yg2][xg2] >> (j + 1)) & 1;
        gray[yg2][xg2] |= bit << j;
      }
    }
    // Place patterns onto the region bitmap (§6.6.5.2).
    for (var mm = 0; mm < hgh; mm++) {
      for (var n2 = 0; n2 < hgw; n2++) {
        if (skip && skip[mm][n2]) continue;
        var x = (hgx + mm * hry + n2 * hrx) >> 8;
        var y = (hgy + mm * hrx - n2 * hry) >> 8;
        var gv = gray[mm][n2]; if (gv < 0) gv = 0; if (gv >= patterns.length) gv = patterns.length - 1;
        composite(bm, patterns[gv], x, y, hcombop);
      }
    }
    return { info: info, bitmap: bm };
  }

  Jbig2Image.prototype.parse = function (data) {
    // Full JBIG2 file: 8-byte id, 1 flags byte, optional 4-byte page count.
    var r = new Reader(data, 0, data.length);
    r.pos = 8; var fileFlags = r.byte();
    if (!(fileFlags & 2)) r.u32(); // number of pages (present when bit1 clear)
    return this._run(data, r.pos, data.length);
  };
  Jbig2Image.prototype.parseChunks = function (chunks) {
    // PDF embedded organisation: concatenate globals + page segment streams and
    // parse sequentially (globals segments precede the page's).
    var total = 0, i;
    for (i = 0; i < chunks.length; i++) total += (chunks[i].end - chunks[i].start);
    var buf = new Uint8Array(total), off = 0;
    for (i = 0; i < chunks.length; i++) { buf.set(chunks[i].data.subarray(chunks[i].start, chunks[i].end), off); off += (chunks[i].end - chunks[i].start); }
    return this._run(buf, 0, buf.length);
  };
  // Walk segments sequentially, decode generic regions + page info, compose.
  Jbig2Image.prototype._run = function (data, start, end) {
    var r = new Reader(data, start, end);
    var page = null, pageDefault = 0, pageW = 0, pageH = 0;
    var symbolDicts = {};
    var patternDicts = {};
    var huffTables = {};
    while (r.pos < end) {
      var seg = parseSegmentHeader(r);
      if (!(seg.length > 0) || seg.pos > end) { /* unknown-length not supported yet */ }
      var dataStart = r.pos, dataEnd = Math.min(end, r.pos + seg.length);
      var dr = new Reader(data, dataStart, dataEnd);
      if (seg.type === 48) {                         // page information
        pageW = dr.u32(); pageH = dr.u32(); dr.u32(); dr.u32();
        var pflags = dr.byte(); pageDefault = (pflags >> 2) & 1;
        if (pageH === 0xffffffff) pageH = 0;         // resolved by end-of-stripe (not yet)
        if (pageW > 0 && pageH > 0) page = newBitmap(pageW, pageH, pageDefault);
      } else if (seg.type === 36 || seg.type === 38 || seg.type === 39) { // generic region
        var info = parseRegionInfo(dr);
        var gflags = dr.byte();
        var mmr = gflags & 1, tmpl = (gflags >> 1) & 3, tpgdon = (gflags >> 3) & 1;
        var at = [];
        if (!mmr) { var nAt = tmpl === 0 ? 4 : 1; for (var a = 0; a < nAt; a++) at.push({ x: dr.i8(), y: dr.i8() }); }
        var region;
        if (mmr) { region = decodeMMR(data, dr.pos, dataEnd, info.width, info.height); if (!region) this._incomplete = true; }
        else {
          var mq = new MQDecoder(data, dr.pos, dataEnd);
          var store = new CtxStore(1 << 16);
          region = decodeGenericArith(info.width, info.height, tmpl, tpgdon, at, mq, store);
        }
        if (region) {
          if (!page) { pageW = info.width; pageH = info.height; page = newBitmap(pageW, pageH, 0); }
          composite(page, region, info.x, info.y, info.combOp);
        }
      } else if (seg.type === 53) {                    // custom Huffman table
        var ht = null;
        try { ht = parseCustomHuffTable(data, dataStart, dataEnd); } catch (e) {}
        if (ht) huffTables[seg.number] = ht; else this._incomplete = true;
      } else if (seg.type === 0) {                     // symbol dictionary
        var inSyms = [], sdTables = [];
        seg.referredTo.forEach(function (nn) {
          if (symbolDicts[nn]) inSyms = inSyms.concat(symbolDicts[nn]);
          if (huffTables[nn]) sdTables.push(huffTables[nn]);
        });
        var sd = null;
        try { sd = decodeSymbolDict(data, dataStart, dataEnd, inSyms, sdTables); } catch (e) {}
        if (sd === null) { this._incomplete = true; symbolDicts[seg.number] = inSyms; } else symbolDicts[seg.number] = sd;
      } else if (seg.type === 16) {                    // pattern dictionary
        var pd = null;
        try { pd = decodePatternDict(data, dataStart, dataEnd); } catch (e) {}
        if (pd) patternDicts[seg.number] = pd; else this._incomplete = true;
      } else if (seg.type === 4 || seg.type === 6 || seg.type === 7) { // text region
        var tsyms = [], trTables = [];
        seg.referredTo.forEach(function (nn) {
          if (symbolDicts[nn]) tsyms = tsyms.concat(symbolDicts[nn]);
          if (huffTables[nn]) trTables.push(huffTables[nn]);
        });
        var tr = null;
        try { tr = decodeTextRegion(data, dataStart, dataEnd, tsyms, trTables); } catch (e) {}
        if (tr === null) this._incomplete = true;
        if (tr && tr.bitmap) {
          if (!page) { pageW = tr.info.width; pageH = tr.info.height; page = newBitmap(pageW, pageH, 0); }
          composite(page, tr.bitmap, tr.info.x, tr.info.y, tr.info.combOp);
        }
      } else if (seg.type === 40 || seg.type === 42 || seg.type === 43) { // generic refinement region
        var rinfo = parseRegionInfo(dr);
        var rrflags = dr.byte();
        var grTemplate = rrflags & 1, grTpgron = (rrflags >> 1) & 1;
        var rat = [];
        if (grTemplate === 0) { rat.push({ x: dr.i8(), y: dr.i8() }); rat.push({ x: dr.i8(), y: dr.i8() }); }
        // Reference bitmap: the region currently on the page at (x,y). Extract it.
        var refBm = newBitmap(rinfo.width, rinfo.height, 0);
        if (page) {
          for (var ry = 0; ry < rinfo.height; ry++) {
            var py = rinfo.y + ry; if (py < 0 || py >= page.length) continue;
            for (var rx = 0; rx < rinfo.width; rx++) {
              var px = rinfo.x + rx; if (px < 0 || px >= page[py].length) continue;
              refBm[ry][rx] = page[py][px];
            }
          }
        }
        var rmq = new MQDecoder(data, dr.pos, dataEnd);
        var rstore = new CtxStore(1 << 14);
        var refined = decodeRefinement(rinfo.width, rinfo.height, grTemplate, grTpgron, refBm, 0, 0, rat, rmq, rstore);
        if (refined) {
          if (!page) { pageW = rinfo.width; pageH = rinfo.height; page = newBitmap(pageW, pageH, 0); }
          // A refinement region REPLACES the reference region on the page (combOp
          // for a refinement is a replace of the refined area).
          for (var yy2 = 0; yy2 < rinfo.height; yy2++) {
            var py2 = rinfo.y + yy2; if (py2 < 0 || py2 >= page.length) continue;
            for (var xx2 = 0; xx2 < rinfo.width; xx2++) {
              var px2 = rinfo.x + xx2; if (px2 < 0 || px2 >= page[py2].length) continue;
              page[py2][px2] = refined[yy2][xx2];
            }
          }
        } else this._incomplete = true;
      } else if (seg.type === 20 || seg.type === 22 || seg.type === 23) { // halftone region
        var pats = null;
        seg.referredTo.forEach(function (nn) { if (patternDicts[nn]) pats = patternDicts[nn]; });
        var hr = null;
        try { hr = decodeHalftoneRegion(data, dataStart, dataEnd, pats); } catch (e) {}
        if (hr === null) this._incomplete = true;
        if (hr && hr.bitmap) {
          if (!page) { pageW = hr.info.width; pageH = hr.info.height; page = newBitmap(pageW, pageH, 0); }
          composite(page, hr.bitmap, hr.info.x, hr.info.y, hr.info.combOp);
        }
      }
      // Generic refinement region (40/42/43) handled above; symbol-dict SDREFAGG
      // and text-region SBREFINE handled inside their decoders via decodeRefinement.
      r.pos = dataEnd;
    }
    this.width = pageW; this.height = pageH;
    if (!page) return new Uint8Array(0);
    // Pack to 1bpp, rows byte-padded, bit set = black.
    var rowBytes = (pageW + 7) >> 3;
    var out = new Uint8Array(rowBytes * pageH);
    for (var y = 0; y < pageH; y++) {
      var row = page[y], ro = y * rowBytes;
      for (var x = 0; x < pageW; x++) if (row[x]) out[ro + (x >> 3)] |= 0x80 >> (x & 7);
    }
    return out;
  };

  // ── Integer arithmetic ENCODER (inverse of ArithIntCtx) — TEST/FIXTURE ONLY.
  function encodeInt(enc, store, value) {
    var i = store._i, m = store._m, prev = 1;
    var eb = function (b) { var c = { index: i[prev], mps: m[prev] }; enc.encode(c, b); i[prev] = c.index; m[prev] = c.mps; prev = prev < 256 ? (prev << 1) | b : (((prev << 1) | b) & 511) | 256; };
    if (value === null) { eb(1); eb(0); eb(0); eb(0); return; } // OOB: sign=1, 2-bit range, value 0
    var s = value < 0 ? 1 : 0, val = value < 0 ? -value : value, n, v;
    eb(s);
    if (val < 4) { eb(0); n = 2; v = 0; }
    else if (val < 20) { eb(1); eb(0); n = 4; v = 4; }
    else if (val < 84) { eb(1); eb(1); eb(0); n = 6; v = 20; }
    else if (val < 340) { eb(1); eb(1); eb(1); eb(0); n = 8; v = 84; }
    else if (val < 4436) { eb(1); eb(1); eb(1); eb(1); eb(0); n = 12; v = 340; }
    else { eb(1); eb(1); eb(1); eb(1); eb(1); n = 32; v = 4436; }
    var mag = val - v;
    for (var k = n - 1; k >= 0; k--) eb((mag >>> k) & 1);
  }
  function encodeId(enc, store, codeLen, id) {
    var i = store._i, m = store._m, prev = 1;
    for (var k = codeLen - 1; k >= 0; k--) { var b = (id >>> k) & 1; var c = { index: i[prev], mps: m[prev] }; enc.encode(c, b); i[prev] = c.index; m[prev] = c.mps; prev = (prev << 1) | b; }
  }
  function newStore512() { return { _i: new Uint8Array(512), _m: new Uint8Array(512) }; }

  // ── Symbol-dict + text-region ENCODER — TEST/FIXTURE ONLY. Minimal: symbols
  //    grouped into height classes (ascending height), text placed in a single
  //    strip at T=0, TOPLEFT corner, arithmetic-coded. Emits a complete JBIG2 file
  //    for cross-checking our decoder + jbig2dec.
  function encodeSymbolTextJbig2(symbols, placements, pageW, pageH) {
    var n0 = gbTemplateSorted(0, null), nn = n0.length;
    // --- symbol dictionary data (arith) ---
    var senc = new MQEncoder(), gbStore = new CtxStore(1 << 16);
    var IADH = newStore512(), IADW = newStore512(), IAEX = newStore512();
    // Height-class order: sort symbol indices by height (stable), group equal heights.
    var order = symbols.map(function (s, i) { return i; }).sort(function (a, b) { return symbols[a].length - symbols[b].length || a - b; });
    // The dictionary stores symbols in `order`; remap placement ids -> dict index.
    var dictIndexOf = {}; order.forEach(function (si, di) { dictIndexOf[si] = di; });
    var prevH = 0, k = 0;
    while (k < order.length) {
      var H = symbols[order[k]].length;
      encodeInt(senc, IADH, H - prevH); prevH = H;
      var prevW = 0;
      while (k < order.length && symbols[order[k]].length === H) {
        var sym = symbols[order[k]], W = sym[0].length;
        encodeInt(senc, IADW, W - prevW); prevW = W;
        for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
          var ctx = 0; for (var j = 0; j < nn; j++) { var xx = x + n0[j].x, yy = y + n0[j].y; ctx = (ctx << 1) | ((xx < 0 || xx >= W || yy < 0) ? 0 : sym[yy][xx]); }
          var c = { index: gbStore.i[ctx], mps: gbStore.m[ctx] }; senc.encode(c, sym[y][x]); gbStore.i[ctx] = c.index; gbStore.m[ctx] = c.mps;
        }
        k++;
      }
      encodeInt(senc, IADW, null); // OOB: end of height class
    }
    encodeInt(senc, IAEX, 0);                 // non-exported run 0
    encodeInt(senc, IAEX, symbols.length);    // exported run: all
    var symBytes = senc.flush();
    // --- text region data (arith) ---
    var tenc = new MQEncoder();
    var symCodeLen = Math.max(1, log2ceil(symbols.length || 1));
    var IADT = newStore512(), IAFS = newStore512(), IADS = newStore512();
    var IAID = { _i: new Uint8Array(1 << (symCodeLen + 1)), _m: new Uint8Array(1 << (symCodeLen + 1)) };
    encodeInt(tenc, IADT, 0);                 // initial stripT
    encodeInt(tenc, IADT, 0);                 // strip 1 delta (stripT stays 0)
    encodeInt(tenc, IAFS, placements[0].s);   // first S
    var curS = placements[0].s;
    for (var p = 0; p < placements.length; p++) {
      if (p > 0) { encodeInt(tenc, IADS, placements[p].s - curS); curS = placements[p].s; }
      encodeId(tenc, IAID, symCodeLen, dictIndexOf[placements[p].id]);
      curS += symbols[placements[p].id][0].length - 1;
    }
    encodeInt(tenc, IADS, null);              // OOB: end of strip
    var textBytes = tenc.flush();
    // --- assemble ---
    var out = [], u32 = function (v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    out.push(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01); u32(1);
    // seg 0: page info
    u32(0); out.push(48, 0x00, 0x01); u32(19); u32(pageW); u32(pageH); u32(0); u32(0); out.push(0x00, 0x00, 0x00);
    // seg 1: symbol dictionary
    var atDef = GB_AT_DEFAULT[0], atB = []; for (var a = 0; a < atDef.length; a++) atB.push(atDef[a].x & 255, atDef[a].y & 255);
    var sdData = [0x00, 0x00].concat(atB); // flags=0
    var sdU32 = function (arr, v) { arr.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    sdU32(sdData, symbols.length); sdU32(sdData, symbols.length); // numEx, numNew
    for (var b = 0; b < symBytes.length; b++) sdData.push(symBytes[b]);
    u32(1); out.push(0, 0x00, 0x01); u32(sdData.length); for (b = 0; b < sdData.length; b++) out.push(sdData[b]);
    // seg 2: immediate text region, refers to seg 1
    var trData = [];
    var trU32 = function (v) { trData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    trU32(pageW); trU32(pageH); trU32(0); trU32(0); trData.push(0x00); // region info
    trData.push(0x00, 0x10);                    // text flags: refCorner=TOPLEFT(1)<<4
    trU32(placements.length);                   // number of instances
    for (b = 0; b < textBytes.length; b++) trData.push(textBytes[b]);
    u32(2); out.push(6, 0x20, 0x01, 0x01); u32(trData.length); for (b = 0; b < trData.length; b++) out.push(trData[b]);
    // seg 3/4: end of page / end of file
    u32(3); out.push(49, 0x00, 0x01); u32(0);
    u32(4); out.push(51, 0x00, 0x01); u32(0);
    return Uint8Array.from(out);
  }

  // ── Generic-region ENCODER (template 0/1/2/3, arith) — TEST/FIXTURE ONLY.
  //    Emits a complete single-page JBIG2 *file* from a bitmap (rows of 0/1), so
  //    jbig2dec and our own decoder can be cross-checked. Mirrors the decoder's
  //    context construction exactly.
  function encodeGenericJbig2(bm, template) {
    template = template || 0;
    var h = bm.length, w = h ? bm[0].length : 0;
    var enc = new MQEncoder();
    var store = new CtxStore(1 << 16);
    var tmpl = gbTemplateSorted(template, null), n = tmpl.length;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var ctx = 0;
      for (var j = 0; j < n; j++) { var xx = x + tmpl[j].x, yy = y + tmpl[j].y; ctx = (ctx << 1) | ((xx < 0 || xx >= w || yy < 0) ? 0 : bm[yy][xx]); }
      var c = { index: store.i[ctx], mps: store.m[ctx] };
      enc.encode(c, bm[y][x]); store.i[ctx] = c.index; store.m[ctx] = c.mps;
    }
    var mqBytes = enc.flush();
    var out = [];
    var u32 = function (v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    // file header
    out.push(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01); // id + flags (seq, known pages)
    u32(1); // number of pages
    // segment 0: page info (type 48)
    u32(0); out.push(48, 0x01, 0x00); // number, flags(type48,1-byte page assoc), refCount=0, page assoc byte
    u32(19); // data length
    u32(w); u32(h); u32(0); u32(0); out.push(0x00, 0x00, 0x00); // W,H,xres,yres,flags,striping(2)
    // segment 1: immediate generic region (type 38)
    var regFlags = (template << 1);
    var atBytes = []; var atDef = GB_AT_DEFAULT[template];
    for (var a = 0; a < atDef.length; a++) atBytes.push(atDef[a].x & 255, atDef[a].y & 255);
    var regDataLen = 17 + 1 + atBytes.length + mqBytes.length;
    u32(1); out.push(38, 0x01, 0x00); u32(regDataLen);
    u32(w); u32(h); u32(0); u32(0); out.push(0x00); // region info: W,H,x,y,combOp(OR)
    out.push(regFlags);
    for (var b = 0; b < atBytes.length; b++) out.push(atBytes[b]);
    for (var m = 0; m < mqBytes.length; m++) out.push(mqBytes[m]);
    // segment 2: end of page (49) + segment 3: end of file (51)
    u32(2); out.push(49, 0x01, 0x00); u32(0);
    u32(3); out.push(51, 0x01, 0x00); u32(0);
    return Uint8Array.from(out);
  }

  // ── Refinement ENCODER (inverse of decodeRefinement) — TEST/FIXTURE ONLY. ───
  //    Encodes `bm` (the target) as a refinement of `ref` (placed at dx,dy) into
  //    an MQ byte stream. Mirrors decodeRefinement's context assembly exactly, so
  //    our own decode round-trips; jbig2dec is the oracle for spec-conformance.
  function encodeRefinementBitmap(bm, ref, template, tpgron, dx, dy, at, enc, store) {
    var h = bm.length, w = h ? bm[0].length : 0;
    var tmpl = template === 0 ? grTemplate0(at) : GR_TEMPLATE1, n = tmpl.length;
    var ltp = 0;
    for (var y = 0; y < h; y++) {
      if (tpgron) {
        // Decide LTP: a row is "typical" iff every pixel matches the reference's
        // uniform 3x3 neighbourhood prediction (so it can be coded with no bits).
        var typical = true;
        for (var xt = 0; xt < w && typical; xt++) {
          var rxt = xt - dx, ryt = y - dy, sum0 = 0, cnt0 = 0;
          for (var oy0 = -1; oy0 <= 1; oy0++) for (var ox0 = -1; ox0 <= 1; ox0++) {
            var yy0 = ryt + oy0, xx0 = rxt + ox0;
            var v0 = (yy0 < 0 || yy0 >= ref.length || xx0 < 0 || xx0 >= ref[0].length) ? 0 : ref[yy0][xx0];
            sum0 += v0; cnt0++;
          }
          if (sum0 === 0) { if (bm[y][xt] !== 0) typical = false; }
          else if (sum0 === cnt0) { if (bm[y][xt] !== 1) typical = false; }
          else typical = false;
        }
        var wantLtp = typical ? 1 : 0;
        var sltpBit = wantLtp ^ ltp;         // decoder does ltp ^= decoded bit
        var cc = { index: store.i[GR_TPGR_CTX[template]], mps: store.m[GR_TPGR_CTX[template]] };
        enc.encode(cc, sltpBit); store.i[GR_TPGR_CTX[template]] = cc.index; store.m[GR_TPGR_CTX[template]] = cc.mps;
        ltp = wantLtp;
        if (ltp) continue;                   // whole row is typical → emit no pixels
      }
      for (var x = 0; x < w; x++) {
        var ctx = 0;
        for (var j = 0; j < n; j++) {
          var p = tmpl[j], bit;
          if (p.r) bit = refPixel(ref, dx, dy, x + p.x, y + p.y);
          else {
            var gx = x + p.x, gy = y + p.y;
            bit = (gx < 0 || gx >= w || gy < 0 || gy > y || (gy === y && gx >= x)) ? 0 : bm[gy][gx];
          }
          ctx = (ctx << 1) | bit;
        }
        var c = { index: store.i[ctx], mps: store.m[ctx] };
        enc.encode(c, bm[y][x]); store.i[ctx] = c.index; store.m[ctx] = c.mps;
      }
    }
  }

  // ── SDREFAGG symbol-dict + SBREFINE text-region ENCODER — TEST/FIXTURE ONLY.
  //    Builds a symbol dict where each NEW symbol is a single-instance refinement
  //    (REFAGGNINST=1) of a prior (input) symbol, then a text region that places
  //    them with per-instance refinement (SBREFINE=1, RI=1). Exercises the
  //    decodeSymbolDict SDREFAGG path and decodeTextRegion SBREFINE path (OUR
  //    round-trip; the refinement CORE is jbig2dec-unverified — see file header).
  //    Simplifications: SDRTEMPLATE=SBRTEMPLATE=0, refCorner TOPLEFT, one strip.
  function encodeRefAggSymTextJbig2(inputSyms, newSpecs, placements, pageW, pageH) {
    // newSpecs[i] = { refId, target } — target is the refined new symbol bitmap,
    // refId indexes inputSyms. All symbols (input+new) share one dict namespace.
    var totalSyms = inputSyms.length + newSpecs.length;
    var symCodeLen = Math.max(1, log2ceil(totalSyms || 1));
    var senc = new MQEncoder();
    var IADH = newStore512(), IADW = newStore512(), IAEX = newStore512(), IAAI = newStore512();
    var IARDX = newStore512(), IARDY = newStore512();
    var grStore = new CtxStore(1 << 14);
    var IAIDsd = { _i: new Uint8Array(1 << (symCodeLen + 1)), _m: new Uint8Array(1 << (symCodeLen + 1)) };
    // Height-class encode: new symbols in given order (assume ascending height).
    var prevH = 0, k = 0;
    while (k < newSpecs.length) {
      var H = newSpecs[k].target.length;
      encodeInt(senc, IADH, H - prevH); prevH = H;
      var prevW = 0;
      while (k < newSpecs.length && newSpecs[k].target.length === H) {
        var spec = newSpecs[k], W = spec.target[0].length;
        encodeInt(senc, IADW, W - prevW); prevW = W;
        encodeInt(senc, IAAI, 1);                       // REFAGGNINST = 1
        encodeId(senc, IAIDsd, symCodeLen, spec.refId); // referenced symbol id
        encodeInt(senc, IARDX, 0); encodeInt(senc, IARDY, 0);
        var refSym = inputSyms[spec.refId];
        encodeRefinementBitmap(spec.target, refSym, 0, 0, 0, 0, null, senc, grStore);
        k++;
      }
      encodeInt(senc, IADW, null);                      // OOB end of height class
    }
    // Export: skip input syms, export all new syms.
    encodeInt(senc, IAEX, inputSyms.length);
    encodeInt(senc, IAEX, newSpecs.length);
    var symBytes = senc.flush();
    // sym dict flags: SDHUFF=0, SDREFAGG=1(bit1), SDRTEMPLATE=0(bit12).
    var sdFlags = 0x0002;
    var sdData = [(sdFlags >> 8) & 255, sdFlags & 255];
    var atDef = GB_AT_DEFAULT[0]; for (var a = 0; a < atDef.length; a++) sdData.push(atDef[a].x & 255, atDef[a].y & 255);
    // SDRTEMPLATE=0 → 2 refinement AT pairs (nominal).
    sdData.push((-1) & 255, (-1) & 255, (-1) & 255, (1) & 255);
    var sdU32 = function (v) { sdData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    sdU32(newSpecs.length); sdU32(newSpecs.length);     // numEx, numNew
    for (var b = 0; b < symBytes.length; b++) sdData.push(symBytes[b]);

    // The dict exports only new syms; the text region refers to BOTH the input
    // dict (seg for inputSyms) and this dict. To keep the fixture single-dict, we
    // instead build the text region over the exported NEW syms only.
    var tenc = new MQEncoder();
    var tCodeLen = Math.max(1, log2ceil(newSpecs.length || 1));
    var IADT = newStore512(), IAFS = newStore512(), IADS = newStore512();
    var IARI = newStore512(), tIARDW = newStore512(), tIARDH = newStore512(), tIARDX = newStore512(), tIARDY = newStore512();
    var tgrStore = new CtxStore(1 << 14);
    var IAID = { _i: new Uint8Array(1 << (tCodeLen + 1)), _m: new Uint8Array(1 << (tCodeLen + 1)) };
    encodeInt(tenc, IADT, 0); encodeInt(tenc, IADT, 0);
    encodeInt(tenc, IAFS, placements[0].s);
    var curS = placements[0].s;
    var exported = newSpecs.map(function (s) { return s.target; });
    for (var p = 0; p < placements.length; p++) {
      if (p > 0) { encodeInt(tenc, IADS, placements[p].s - curS); curS = placements[p].s; }
      // Spec order (T.88 §6.4.5/§6.4.11): CURT (implicit here), symbol ID, THEN the
      // RI refinement bit — mirror the decoder's decID()-then-IARI sequence.
      encodeId(tenc, IAID, tCodeLen, placements[p].id);
      var pl = placements[p], baseSym = exported[pl.id];
      if (pl.refineTo) {
        // RI=1: refine the placed instance to pl.refineTo (same size → RDW/RDH 0).
        encodeInt(tenc, IARI, 1);
        encodeInt(tenc, tIARDW, 0); encodeInt(tenc, tIARDH, 0);
        encodeInt(tenc, tIARDX, 0); encodeInt(tenc, tIARDY, 0);
        encodeRefinementBitmap(pl.refineTo, baseSym, 0, 0, 0, 0, null, tenc, tgrStore);
        curS += pl.refineTo[0].length - 1;
      } else {
        encodeInt(tenc, IARI, 0);                        // RI=0 → place symbol as-is
        curS += baseSym[0].length - 1;
      }
    }
    encodeInt(tenc, IADS, null);
    var textBytes = tenc.flush();
    var trData = [];
    var trU32 = function (v) { trData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    trU32(pageW); trU32(pageH); trU32(0); trU32(0); trData.push(0x00);
    // text flags: SBHUFF=0, SBREFINE=1(bit1), refCorner TOPLEFT(1)<<4, SBRTEMPLATE=0.
    var trFlags = 0x0002 | (1 << 4);
    trData.push((trFlags >> 8) & 255, trFlags & 255);
    trData.push((-1) & 255, (-1) & 255, (-1) & 255, (1) & 255); // 2 refinement AT pairs
    trU32(placements.length);
    for (b = 0; b < textBytes.length; b++) trData.push(textBytes[b]);

    // Assemble: page, input-symbol dict (plain), refagg dict, text region.
    var out = [], u32 = function (v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    out.push(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01); u32(1);
    u32(0); out.push(48, 0x00, 0x01); u32(19); u32(pageW); u32(pageH); u32(0); u32(0); out.push(0x00, 0x00, 0x00);
    // seg 1: plain symbol dict holding the INPUT symbols (refered by the refagg dict).
    var inFile = encodeSymbolDictData(inputSyms);
    u32(1); out.push(0, 0x00, 0x01); u32(inFile.length); for (b = 0; b < inFile.length; b++) out.push(inFile[b]);
    // seg 2: refagg symbol dict (refers to seg 1).
    u32(2); out.push(0, 0x20, 0x01, 0x01); u32(sdData.length); for (b = 0; b < sdData.length; b++) out.push(sdData[b]);
    // seg 3: text region (refers to seg 2 — the exported new syms).
    u32(3); out.push(6, 0x20, 0x02, 0x01); u32(trData.length); for (b = 0; b < trData.length; b++) out.push(trData[b]);
    u32(4); out.push(49, 0x00, 0x01); u32(0);
    u32(5); out.push(51, 0x00, 0x01); u32(0);
    return Uint8Array.from(out);
  }
  // Encode a plain (non-refagg) arith symbol-dict SEGMENT DATA exporting all syms.
  function encodeSymbolDictData(symbols) {
    var n0 = gbTemplateSorted(0, null), nn = n0.length;
    var senc = new MQEncoder(), gbStore = new CtxStore(1 << 16);
    var IADH = newStore512(), IADW = newStore512(), IAEX = newStore512();
    var order = symbols.map(function (s, i) { return i; }).sort(function (a, b) { return symbols[a].length - symbols[b].length || a - b; });
    var prevH = 0, k = 0;
    while (k < order.length) {
      var H = symbols[order[k]].length;
      encodeInt(senc, IADH, H - prevH); prevH = H;
      var prevW = 0;
      while (k < order.length && symbols[order[k]].length === H) {
        var sym = symbols[order[k]], W = sym[0].length;
        encodeInt(senc, IADW, W - prevW); prevW = W;
        for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
          var ctx = 0; for (var j = 0; j < nn; j++) { var xx = x + n0[j].x, yy = y + n0[j].y; ctx = (ctx << 1) | ((xx < 0 || xx >= W || yy < 0) ? 0 : sym[yy][xx]); }
          var c = { index: gbStore.i[ctx], mps: gbStore.m[ctx] }; senc.encode(c, sym[y][x]); gbStore.i[ctx] = c.index; gbStore.m[ctx] = c.mps;
        }
        k++;
      }
      encodeInt(senc, IADW, null);
    }
    encodeInt(senc, IAEX, 0); encodeInt(senc, IAEX, symbols.length);
    var symBytes = senc.flush();
    var sdData = [0x00, 0x00];
    var atDef = GB_AT_DEFAULT[0]; for (var a = 0; a < atDef.length; a++) sdData.push(atDef[a].x & 255, atDef[a].y & 255);
    var sdU32 = function (v) { sdData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    sdU32(symbols.length); sdU32(symbols.length);
    for (var b = 0; b < symBytes.length; b++) sdData.push(symBytes[b]);
    return Uint8Array.from(sdData);
  }

  // Emit a complete single-page JBIG2 file: an intermediate generic region (the
  // reference) followed by a generic refinement region that refines it in place.
  function encodeRefinementJbig2(refBm, targetBm, template, tpgron, at) {
    template = template || 0;
    var h = targetBm.length, w = h ? targetBm[0].length : 0;
    // Reference region encoded as an arith generic region (template 0).
    var refBytes = encodeGenericBitmap(refBm, 0, GB_AT_DEFAULT[0]);
    // Refinement stream.
    var renc = new MQEncoder(), rstore = new CtxStore(1 << 14);
    encodeRefinementBitmap(targetBm, refBm, template, tpgron, 0, 0, at, renc, rstore);
    var refineBytes = renc.flush();

    var out = [], u32 = function (v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    out.push(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01); u32(1);
    // seg 0: page info
    u32(0); out.push(48, 0x00, 0x01); u32(19); u32(w); u32(h); u32(0); u32(0); out.push(0x00, 0x00, 0x00);
    // seg 1: intermediate generic region (type 38 immediate — draws reference on page)
    var gAt = GB_AT_DEFAULT[0], gatB = []; for (var a = 0; a < gAt.length; a++) gatB.push(gAt[a].x & 255, gAt[a].y & 255);
    var gDataLen = 17 + 1 + gatB.length + refBytes.length;
    u32(1); out.push(38, 0x00, 0x01); u32(gDataLen);
    u32(w); u32(h); u32(0); u32(0); out.push(0x00);      // region info, combOp OR
    out.push(0x00);                                       // gen flags: MMR=0, template=0, TPGDON=0
    for (var b = 0; b < gatB.length; b++) out.push(gatB[b]);
    for (b = 0; b < refBytes.length; b++) out.push(refBytes[b]);
    // seg 2: immediate generic refinement region (type 42)
    var rflags = (template & 1) | ((tpgron ? 1 : 0) << 1);
    var ratB = [];
    if (template === 0) {
      var at1 = (at && at[0]) ? at[0] : { x: -1, y: -1 };
      var at2 = (at && at[1]) ? at[1] : { x: -1, y: 1 };
      ratB.push(at1.x & 255, at1.y & 255, at2.x & 255, at2.y & 255);
    }
    var rDataLen = 17 + 1 + ratB.length + refineBytes.length;
    u32(2); out.push(42, 0x00, 0x01); u32(rDataLen);
    u32(w); u32(h); u32(0); u32(0); out.push(0x00);      // region info, combOp (ignored — replace)
    out.push(rflags);
    for (b = 0; b < ratB.length; b++) out.push(ratB[b]);
    for (b = 0; b < refineBytes.length; b++) out.push(refineBytes[b]);
    // end of page / end of file
    u32(3); out.push(49, 0x00, 0x01); u32(0);
    u32(4); out.push(51, 0x00, 0x01); u32(0);
    return Uint8Array.from(out);
  }

  // ── MSB-first bit WRITER — TEST/FIXTURE ONLY (inverse of BitReader). ─────────
  function BitWriter() { this.bytes = []; this.cur = 0; this.bit = 0; }
  BitWriter.prototype.writeBit = function (b) {
    this.cur = (this.cur << 1) | (b & 1); this.bit++;
    if (this.bit === 8) { this.bytes.push(this.cur); this.cur = 0; this.bit = 0; }
  };
  BitWriter.prototype.writeBits = function (v, n) { for (var k = n - 1; k >= 0; k--) this.writeBit((v >>> k) & 1); };
  BitWriter.prototype.align = function () { while (this.bit) this.writeBit(0); };
  BitWriter.prototype.finish = function () { this.align(); return this.bytes; };

  // Encode a value using a HuffmanTable (find the line whose range contains it).
  function huffEncode(bw, table, value) {
    var lines = table.lines, i, ln;
    if (value === null) { for (i = 0; i < lines.length; i++) if (lines[i].oob) { bw.writeBits(lines[i].code, lines[i].prefLen); return; } throw new Error("no OOB line"); }
    for (i = 0; i < lines.length; i++) {
      ln = lines[i]; if (ln.oob) continue;
      if (ln.lower) { if (value <= ln.rangeLow) { bw.writeBits(ln.code, ln.prefLen); bw.writeBits((ln.rangeLow - value) >>> 0, 32); return; } }
      else if (ln.upper) { if (value >= ln.rangeLow) { bw.writeBits(ln.code, ln.prefLen); bw.writeBits((value - ln.rangeLow) >>> 0, 32); return; } }
      else { var hi = ln.rangeLow + (1 << ln.rangeLen) - 1; if (value >= ln.rangeLow && value <= hi) { bw.writeBits(ln.code, ln.prefLen); if (ln.rangeLen) bw.writeBits(value - ln.rangeLow, ln.rangeLen); return; } }
    }
    throw new Error("value " + value + " out of table range");
  }

  // ── Huffman symbol-dict + text-region ENCODER — TEST/FIXTURE ONLY. Uses the
  //    standard tables (DH=B.4, DW=B.2, BMSIZE=B.1 with uncompressed collective
  //    bitmaps; text FS=B.6, DS=B.8, DT=B.11) and the runcode-built symbol-ID
  //    table. Emits a complete single-page JBIG2 file for cross-check.
  function encodeHuffmanSymbolTextJbig2(symbols, placements, pageW, pageH, opts) {
    opts = opts || {};
    var order = symbols.map(function (s, i) { return i; }).sort(function (a, b) { return symbols[a].length - symbols[b].length || a - b; });
    var dictIndexOf = {}; order.forEach(function (si, di) { dictIndexOf[si] = di; });
    var tDH = stdHuffTable(4), tDW = stdHuffTable(2), tBM = stdHuffTable(1), tEX = stdHuffTable(1);
    // Optional: use a CUSTOM Huffman table (type-53 segment) for the DW selector,
    // to fixture-verify custom tables end-to-end vs jbig2dec. The custom table
    // must cover all DW values that occur. We build one over [-32,32).
    var customTableSeg = null;
    if (opts.customDW) {
      // Replicate standard Table B.3 (covers negative deltas, complete tree) as a
      // custom type-53 segment. B.3 rows (prefLen,rangeLen,rangeLow):
      //   [8,8,-256],[1,0,0],[2,0,1],[3,0,2],[4,3,3],[5,6,11],
      //   lower[8,32,-257], upper[7,32,75], oob[6].
      // As a custom table the ranges are contiguous from HTLOW; B.3's first line
      // (-256,len8) is the block starting at HTLOW=-256 with rangeLen=8 (covers
      // -256..-1), then 0,1,2 (len0), 3..10 (len3), 11..74 (len6), upper at 75.
      // Replicate standard Table B.2 (complete, ≥0): 0(len1),1(len2),2(len3),
      // 3..10(len4,rangeLen3),11..74(len5,rangeLen6), upper[75](len6), oob(len6).
      var rl = [
        { prefLen: 1, rangeLen: 0 },   // 0
        { prefLen: 2, rangeLen: 0 },   // 1
        { prefLen: 3, rangeLen: 0 },   // 2
        { prefLen: 4, rangeLen: 3 },   // 3 .. 10
        { prefLen: 5, rangeLen: 6 }    // 11 .. 74
      ];
      // lowerPref=0 (no lower range in B.2), upperPref=6, oobPref=6.
      customTableSeg = encodeCustomHuffTable(0, 75, 8, 4, rl, 0, 6, 6);
      tDW = parseCustomHuffTable(Uint8Array.from(customTableSeg), 0, customTableSeg.length);
    }
    // --- symbol dictionary data (Huffman) ---
    var bw = new BitWriter();
    var prevH = 0, k = 0;
    while (k < order.length) {
      var H = symbols[order[k]].length;
      huffEncode(bw, tDH, H - prevH); prevH = H;
      var prevW = 0, classSyms = [], totW = 0;
      while (k < order.length && symbols[order[k]].length === H) {
        var sym = symbols[order[k]], W = sym[0].length;
        huffEncode(bw, tDW, W - prevW); prevW = W;
        classSyms.push(sym); totW += W; k++;
      }
      huffEncode(bw, tDW, null); // OOB end of height class
      // BMSIZE = 0 → uncompressed collective bitmap TOTWIDTH×H, rows byte-padded.
      huffEncode(bw, tBM, 0);
      bw.align();
      for (var y = 0; y < H; y++) {
        for (var cs = 0; cs < classSyms.length; cs++) { var s2 = classSyms[cs]; for (var x = 0; x < s2[0].length; x++) bw.writeBit(s2[y][x]); }
        bw.align();
      }
    }
    // Export flags: non-exported 0, exported all.
    huffEncode(bw, tEX, 0);
    huffEncode(bw, tEX, symbols.length);
    var symBytes = bw.finish();
    // --- symbol dict segment (SDHUFF=1, DH=B.4→sel0, BM=B.1→sel0; DW sel0 or
    //     custom(3) when opts.customDW) ---
    var sdData = [];
    var sdU32 = function (v) { sdData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    // flags u16 (little end shown big-endian): SDHUFF=bit0=1; DW sel at bits4-5.
    var sdFlags = 0x0001 | (opts.customDW ? (3 << 4) : 0);
    sdData.push((sdFlags >> 8) & 255, sdFlags & 255);
    // NO AT bytes when SDHUFF=1
    sdU32(symbols.length); sdU32(symbols.length); // numEx, numNew
    for (var b = 0; b < symBytes.length; b++) sdData.push(symBytes[b]);

    // --- text region data (Huffman) ---
    var tFS = stdHuffTable(6), tDS = stdHuffTable(8), tDT = stdHuffTable(11);
    var bw2 = new BitWriter();
    var symCodeLen = Math.max(1, log2ceil(symbols.length || 1));
    // Symbol-ID Huffman table: assign each symbol a fixed prefLen=symCodeLen code
    // via the runcode mechanism (§6.4.9). We emit the 35 runcode prefix lengths,
    // then codeLengths for each symbol (all = symCodeLen, using literal codes<32).
    // runcode table: we need a code for the value symCodeLen (a literal length).
    // Use a trivial runcode assignment: runcode i has prefLen = (i===symCodeLen?1: i===0?2 : 0).
    // Simpler+robust: give runcode `symCodeLen` a 1-bit prefix, everything else 0.
    var rcLens = new Array(35).fill(0); rcLens[symCodeLen] = 1;
    // But a single-code Huffman table needs >=2 codes to be well-formed for our
    // decoder's canonical assignment; add a filler code (value 0) at length 2.
    if (symCodeLen !== 0) rcLens[0] = 2; else rcLens[1] = 1;
    // Build runcode table the same way the decoder will, to get the code for symCodeLen.
    var rcLines = []; for (var rc = 0; rc < 35; rc++) rcLines.push({ prefLen: rcLens[rc], rangeLen: 0, rangeLow: rc });
    var rcTable = new HuffmanTable(rcLines);
    // Emit 35 runcode prefix lengths (4 bits each).
    for (var rc2 = 0; rc2 < 35; rc2++) bw2.writeBits(rcLens[rc2], 4);
    // Emit codeLengths for each symbol: literal symCodeLen via runcode `symCodeLen`.
    var rcLineFor = {}; rcLines.forEach(function (l) { if (l.prefLen > 0) rcLineFor[l.rangeLow] = l; });
    var codeForLen = rcLineFor[symCodeLen];
    for (var s3 = 0; s3 < symbols.length; s3++) bw2.writeBits(codeForLen.code, codeForLen.prefLen);
    bw2.align();
    // Build the symbol-ID table (all prefLen=symCodeLen) for encoding IDs.
    var symIdLines = []; for (var s4 = 0; s4 < symbols.length; s4++) symIdLines.push({ prefLen: symCodeLen, rangeLen: 0, rangeLow: s4 });
    var symIdTable = new HuffmanTable(symIdLines);
    // Strip decode data: DT init (=0), then strip: DT delta 0, FS first, DS between, IT per-inst.
    // B.11 (DT) has no zero line; use DT_init=1 and DT_delta=1 so net T = -1+1 = 0.
    huffEncode(bw2, tDT, 1);          // SBSTRIPS init: stripT = -DT*strips = -1
    huffEncode(bw2, tDT, 1);          // strip delta: stripT += 1 → 0
    huffEncode(bw2, tFS, placements[0].s);
    var curS = placements[0].s;
    for (var p = 0; p < placements.length; p++) {
      if (p > 0) { huffEncode(bw2, tDS, placements[p].s - curS); curS = placements[p].s; }
      // logStrip=0 → SBSTRIPS=1 → no IT bits
      huffEncode(bw2, symIdTable, dictIndexOf[placements[p].id]);
      curS += symbols[placements[p].id][0].length - 1;
    }
    huffEncode(bw2, tDS, null);       // OOB end of strip
    var textBytes = bw2.finish();

    // --- text region segment data ---
    var trData = [];
    var trU32 = function (v) { trData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    trU32(pageW); trU32(pageH); trU32(0); trU32(0); trData.push(0x00); // region info
    // text flags u16: SBHUFF=bit0=1, refCorner=TOPLEFT(1)<<4 = 0x10 → 0x0011
    trData.push(0x00, 0x11);
    // huffman flags u16: FS sel=0(B.6), DS sel=0(B.8), DT sel=0(B.11), rest 0
    trData.push(0x00, 0x00);
    trU32(placements.length); // number of instances
    for (b = 0; b < textBytes.length; b++) trData.push(textBytes[b]);

    // --- assemble file ---
    var out = [], u32 = function (v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    out.push(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01); u32(1);
    // seg 0: page info
    u32(0); out.push(48, 0x00, 0x01); u32(19); u32(pageW); u32(pageH); u32(0); u32(0); out.push(0x00, 0x00, 0x00);
    var segNo = 1, tableSegNo = -1;
    if (customTableSeg) {
      // seg: custom Huffman table (type 53)
      tableSegNo = segNo;
      u32(segNo); out.push(53, 0x00, 0x01); u32(customTableSeg.length);
      for (b = 0; b < customTableSeg.length; b++) out.push(customTableSeg[b]);
      segNo++;
    }
    // seg: symbol dictionary (refers to the table segment if present).
    //   header = segnum(4), flags(1), refflags(1), refsegs(1 each), pageassoc(1)
    var symDictNo = segNo;
    if (customTableSeg) { u32(segNo); out.push(0, 0x20, tableSegNo & 255, 0x01); }
    else { u32(segNo); out.push(0, 0x00, 0x01); }
    u32(sdData.length); for (b = 0; b < sdData.length; b++) out.push(sdData[b]);
    segNo++;
    // seg: immediate text region (SBHUFF=1), refers to the symbol dict
    u32(segNo); out.push(6, 0x20, symDictNo & 255, 0x01); u32(trData.length);
    for (b = 0; b < trData.length; b++) out.push(trData[b]);
    segNo++;
    // end of page / end of file
    u32(segNo++); out.push(49, 0x00, 0x01); u32(0);
    u32(segNo++); out.push(51, 0x00, 0x01); u32(0);
    return Uint8Array.from(out);
  }

  // ── Pattern-dict + halftone ENCODER — TEST/FIXTURE ONLY. Builds a pattern
  //    dictionary of `nPat` patterns (index i = a distinct pattern) and a
  //    halftone region whose grid cell (m,n) references pattern grayImg[m][n].
  //    Grayscale coded as arithmetic generic-region bitplanes (Gray code).
  //    grid: HGX=HGY=0, HRX=patW*256, HRY=patH*256 (non-overlapping tiling),
  //    placement TOPLEFT, comb OR. Emits a complete single-page JBIG2 file.
  function encodeHalftoneJbig2(patterns, grayImg, pageW, pageH) {
    var hdpw = patterns[0][0].length, hdph = patterns[0].length, nPat = patterns.length;
    var grayMax = nPat - 1;
    var bitsPerValue = log2ceil(nPat);
    var hgh = grayImg.length, hgw = grayImg[0].length;

    // --- pattern dictionary: collective bitmap = nPat patterns side by side ---
    var collW = nPat * hdpw, collH = hdph;
    var coll = newBitmap(collW, collH, 0);
    for (var p = 0; p < nPat; p++) for (var y = 0; y < hdph; y++) for (var x = 0; x < hdpw; x++) coll[y][p * hdpw + x] = patterns[p][y][x];
    // arith-encode the collective bitmap, AT1=(-hdpw,0) nominal + template-0 rest
    var pdAt = [{ x: -hdpw, y: 0 }, { x: -3, y: -1 }, { x: 2, y: -2 }, { x: -2, y: -2 }];
    var pdBytes = encodeGenericBitmap(coll, 0, pdAt);
    var pdData = [];
    pdData.push(0x00);                 // flags: HDMMR=0, template=0
    pdData.push(hdpw & 255, hdph & 255);
    pdData.push((grayMax >>> 24) & 255, (grayMax >>> 16) & 255, (grayMax >>> 8) & 255, grayMax & 255);
    for (var b = 0; b < pdBytes.length; b++) pdData.push(pdBytes[b]);

    // --- halftone grayscale bitplanes (Gray code, MSB first) ---
    // gray value v -> gray code g = v ^ (v>>1). Plane j (MSB..LSB) bit = g bit j.
    var planes = [];
    for (var j = bitsPerValue - 1; j >= 0; j--) {
      var pl = newBitmap(hgw, hgh, 0);
      for (var m = 0; m < hgh; m++) for (var n = 0; n < hgw; n++) { var v = grayImg[m][n], g = v ^ (v >> 1); pl[m][n] = (g >> j) & 1; }
      planes.push(pl);
    }
    // Encode all planes with ONE shared MQ encoder + GB context (MSB first).
    var enc = new MQEncoder(), store = new CtxStore(1 << 16);
    var htAt = [{ x: 3, y: -1 }, { x: -3, y: -1 }, { x: 2, y: -2 }, { x: -2, y: -2 }];
    var tmpl = gbTemplateSorted(0, htAt), tn = tmpl.length;
    for (var pi = 0; pi < planes.length; pi++) {
      var pb = planes[pi];
      for (var yy = 0; yy < hgh; yy++) for (var xx = 0; xx < hgw; xx++) {
        var ctx = 0; for (var t = 0; t < tn; t++) { var ax = xx + tmpl[t].x, ay = yy + tmpl[t].y; ctx = (ctx << 1) | ((ax < 0 || ax >= hgw || ay < 0) ? 0 : pb[ay][ax]); }
        var c = { index: store.i[ctx], mps: store.m[ctx] }; enc.encode(c, pb[yy][xx]); store.i[ctx] = c.index; store.m[ctx] = c.mps;
      }
    }
    var grayBytes = enc.flush();

    // Axis-aligned tiling: x = n*HRX, y = m*HRX (HRY=0). For square patterns
    // (hdpw===hdph) this places pattern (m,n) at (n*hdpw, m*hdph) with no shear.
    var hrx = hdpw * 256, hry = 0;
    var htData = [];
    var htU32 = function (v) { htData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    var htU16 = function (v) { htData.push((v >>> 8) & 255, v & 255); };
    htU32(pageW); htU32(pageH); htU32(0); htU32(0); htData.push(0x00); // region info (combOp OR)
    htData.push(0x00);                 // halftone flags: HMMR=0, template=0, skip=0, combOp=OR(0), defpix=0
    htU32(hgw); htU32(hgh);
    htU32(0); htU32(0);                // HGX, HGY
    htU16(hrx); htU16(hry);
    for (b = 0; b < grayBytes.length; b++) htData.push(grayBytes[b]);

    // --- assemble file ---
    var out = [], u32 = function (v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    out.push(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01); u32(1);
    // seg 0: page info
    u32(0); out.push(48, 0x00, 0x01); u32(19); u32(pageW); u32(pageH); u32(0); u32(0); out.push(0x00, 0x00, 0x00);
    // seg 1: pattern dictionary (type 16)
    u32(1); out.push(16, 0x00, 0x01); u32(pdData.length); for (b = 0; b < pdData.length; b++) out.push(pdData[b]);
    // seg 2: immediate halftone region (type 22), refers to seg 1
    u32(2); out.push(22, 0x20, 0x01, 0x01); u32(htData.length); for (b = 0; b < htData.length; b++) out.push(htData[b]);
    // seg 3/4: end of page / end of file
    u32(3); out.push(49, 0x00, 0x01); u32(0);
    u32(4); out.push(51, 0x00, 0x01); u32(0);
    return Uint8Array.from(out);
  }

  // ── ITU-T T.6 (Group 4) ENCODER — TEST/FIXTURE ONLY. Encodes a bilevel bitmap
  //    (rows of 0/1, 1==black to match BlackIs1) into an MMR bitstream + trailing
  //    EOFB, MSB-first into a BitWriter. Used to synthesise MMR-halftone fixtures
  //    for cross-checking the multi-plane MMR decoder vs jbig2dec.
  //    Terminating + make-up run-length codes (T.4 Tables 1/2/3) and T.6 2D mode
  //    codes (T.6 Table 1) are spec constants.
  var T4_WHITE_TERM = ["00110101", "000111", "0111", "1000", "1011", "1100", "1110", "1111", "10011", "10100", "00111", "01000", "001000", "000011", "110100", "110101", "101010", "101011", "0100111", "0001100", "0001000", "0010111", "0000011", "0000100", "0101000", "0101011", "0010011", "0100100", "0011000", "00000010", "00000011", "00011010", "00011011", "00010010", "00010011", "00010100", "00010101", "00010110", "00010111", "00101000", "00101001", "00101010", "00101011", "00101100", "00101101", "00000100", "00000101", "00001010", "00001011", "01010010", "01010011", "01010100", "01010101", "00100100", "00100101", "01011000", "01011001", "01011010", "01011011", "01001010", "01001011", "00110010", "00110011", "00110100"];
  var T4_WHITE_MK = ["11011", "10010", "010111", "0110111", "00110110", "00110111", "01100100", "01100101", "01101000", "01100111", "011001100", "011001101", "011010010", "011010011", "011010100", "011010101", "011010110", "011010111", "011011000", "011011001", "011011010", "011011011", "010011000", "010011001", "010011010", "011000", "010011011"];
  var T4_BLACK_TERM = ["0000110111", "010", "11", "10", "011", "0011", "0010", "00011", "000101", "000100", "0000100", "0000101", "0000111", "00000100", "00000111", "000011000", "0000010111", "0000011000", "0000001000", "00001100111", "00001101000", "00001101100", "00000110111", "00000101000", "00000010111", "00000011000", "000011001010", "000011001011", "000011001100", "000011001101", "000001101000", "000001101001", "000001101010", "000001101011", "000011010010", "000011010011", "000011010100", "000011010101", "000011010110", "000011010111", "000001101100", "000001101101", "000011011010", "000011011011", "000001010100", "000001010101", "000001010110", "000001010111", "000001100100", "000001100101", "000001010010", "000001010011", "000000100100", "000000110111", "000000111000", "000000100111", "000000101000", "000001011000", "000001011001", "000000101011", "000000101100", "000001011010", "000001100110", "000001100111"];
  var T4_BLACK_MK = ["0000001111", "000011001000", "000011001001", "000001011011", "000000110011", "000000110100", "000000110101", "0000001101100", "0000001101101", "0000001001010", "0000001001011", "0000001001100", "0000001001101", "0000001110010", "0000001110011", "0000001110100", "0000001110101", "0000001110110", "0000001110111", "0000001010010", "0000001010011", "0000001010100", "0000001010101", "0000001011010", "0000001011011", "0000001100100", "0000001100101"];
  // Shared make-up codes for runs >= 1792 (T.4 Table 3), same for black & white.
  var T4_EXT_MK = ["00000001000", "00000001100", "00000001101", "000000010010", "000000010011", "000000010100", "000000010101", "000000010110", "000000010111", "000000011100", "000000011101", "000000011110", "000000011111"];
  function t6WriteRun(bw, run, black) {
    var term = black ? T4_BLACK_TERM : T4_WHITE_TERM, mk = black ? T4_BLACK_MK : T4_WHITE_MK;
    while (run >= 64) {
      var mkIdx;
      if (run >= 1792) { mkIdx = Math.min(((run >> 6) - 28), T4_EXT_MK.length - 1); bwWriteCode(bw, T4_EXT_MK[mkIdx]); run -= (mkIdx + 28) << 6; }
      else { mkIdx = (run >> 6) - 1; bwWriteCode(bw, mk[mkIdx]); run -= (mkIdx + 1) << 6; }
    }
    bwWriteCode(bw, term[run]);
  }
  function bwWriteCode(bw, s) { for (var i = 0; i < s.length; i++) bw.writeBit(s.charCodeAt(i) - 48); }
  // Encode one T.6 image (no byte alignment, ends with one EOFB = two EOLs).
  function encodeT6(bw, bm) {
    var h = bm.length, w = h ? bm[0].length : 0;
    var ref = new Int32Array(w + 2); var refN;
    // reference line for row 0 is all white → changing elements at [w, w]
    var refChanges = [w, w];
    for (var y = 0; y < h; y++) {
      var row = bm[y];
      // build this row's changing elements
      var changes = []; var prev = 0;
      for (var x = 0; x < w; x++) { if (row[x] !== prev) { changes.push(x); prev = row[x]; } }
      changes.push(w); changes.push(w);
      // 2D encode using refChanges
      var a0 = -1, color = 0; // 0=white
      while (a0 < w) {
        // a1 = next changing element on coding line > a0 with color change
        var a1 = nextChange(changes, a0, color, w);
        // b1 = first changing element on ref line to the right of a0 with opposite color of a0
        var b1 = firstB1(refChanges, a0, color, w);
        var b2 = nextRefChange(refChanges, b1, w);
        if (b2 < a1) {
          // Pass mode
          bwWriteCode(bw, "0001");
          a0 = b2;
        } else if (Math.abs(a1 - b1) <= 3) {
          // Vertical mode VL3..VR3
          var d = a1 - b1;
          var vcode = { 0: "1", 1: "011", "-1": "010", 2: "000011", "-2": "000010", 3: "0000011", "-3": "0000010" }[d];
          bwWriteCode(bw, vcode);
          a0 = a1; color ^= 1;
        } else {
          // Horizontal mode: 001 + run(a0->a1) + run(a1->a2)
          var a2 = nextChange(changes, a1, color ^ 1, w);
          bwWriteCode(bw, "001");
          var r1 = (a0 < 0 ? a1 : a1 - a0), r2 = a2 - a1;
          t6WriteRun(bw, a0 < 0 ? a1 : a1 - a0, color === 1);
          t6WriteRun(bw, a2 - a1, (color ^ 1) === 1);
          a0 = a2;
        }
      }
      refChanges = changes;
    }
    // EOFB = two EOL codes (000000000001), no byte alignment.
    bwWriteCode(bw, "000000000001");
    bwWriteCode(bw, "000000000001");
  }
  function nextChange(changes, a0, color, w) {
    // first change strictly > a0 whose position parity matches a transition to !color
    // changes[] are absolute transition columns; transitions alternate starting white->black at changes[0].
    for (var i = 0; i < changes.length; i++) {
      if (changes[i] > a0) {
        // parity: changes[0] is white->black (to color 1). transition i sets color to (i even?1:0)
        var toColor = (i % 2 === 0) ? 1 : 0;
        if (toColor !== color) return changes[i];
      }
    }
    return w;
  }
  function firstB1(refChanges, a0, color, w) {
    for (var i = 0; i < refChanges.length; i++) {
      if (refChanges[i] > a0) {
        var toColor = (i % 2 === 0) ? 1 : 0;
        if (toColor !== color) return refChanges[i];
      }
    }
    return w;
  }
  function nextRefChange(refChanges, b1, w) {
    for (var i = 0; i < refChanges.length; i++) if (refChanges[i] > b1) return refChanges[i];
    return w;
  }

  // ── MMR halftone ENCODER — TEST/FIXTURE ONLY. Like encodeHalftoneJbig2 but the
  //    pattern-dict collective bitmap AND the halftone grayscale bitplanes are
  //    MMR (T.6) coded instead of arithmetic. Each grayscale plane is a separate
  //    T.6 image + EOFB (T.88 §C.5). Emits a complete single-page JBIG2 file.
  function encodeMMRHalftoneJbig2(patterns, grayImg, pageW, pageH) {
    var hdpw = patterns[0][0].length, hdph = patterns[0].length, nPat = patterns.length;
    var grayMax = nPat - 1, bitsPerValue = log2ceil(nPat);
    var hgh = grayImg.length, hgw = grayImg[0].length;
    // Pattern dictionary collective bitmap, MMR (HDMMR=1).
    var collW = nPat * hdpw, collH = hdph;
    var coll = newBitmap(collW, collH, 0);
    for (var p = 0; p < nPat; p++) for (var y = 0; y < hdph; y++) for (var x = 0; x < hdpw; x++) coll[y][p * hdpw + x] = patterns[p][y][x];
    var pdbw = new BitWriter(); encodeT6(pdbw, coll); var pdBytes = pdbw.finish();
    var pdData = [];
    pdData.push(0x01);                 // flags: HDMMR=1
    pdData.push(hdpw & 255, hdph & 255);
    pdData.push((grayMax >>> 24) & 255, (grayMax >>> 16) & 255, (grayMax >>> 8) & 255, grayMax & 255);
    for (var b = 0; b < pdBytes.length; b++) pdData.push(pdBytes[b]);
    // Grayscale bitplanes (Gray code, MSB first), each a separate T.6 image+EOFB.
    var gbw = new BitWriter();
    for (var j = bitsPerValue - 1; j >= 0; j--) {
      var pl = newBitmap(hgw, hgh, 0);
      for (var m = 0; m < hgh; m++) for (var n = 0; n < hgw; n++) { var v = grayImg[m][n], g = v ^ (v >> 1); pl[m][n] = (g >> j) & 1; }
      encodeT6(gbw, pl);
    }
    var grayBytes = gbw.finish();
    var hrx = hdpw * 256, hry = 0;
    var htData = [];
    var htU32 = function (v) { htData.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    var htU16 = function (v) { htData.push((v >>> 8) & 255, v & 255); };
    htU32(pageW); htU32(pageH); htU32(0); htU32(0); htData.push(0x00);   // region info
    htData.push(0x01);                 // halftone flags: HMMR=1
    htU32(hgw); htU32(hgh); htU32(0); htU32(0); htU16(hrx); htU16(hry);
    for (b = 0; b < grayBytes.length; b++) htData.push(grayBytes[b]);
    var out = [], u32 = function (v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    out.push(0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01); u32(1);
    u32(0); out.push(48, 0x00, 0x01); u32(19); u32(pageW); u32(pageH); u32(0); u32(0); out.push(0x00, 0x00, 0x00);
    u32(1); out.push(16, 0x00, 0x01); u32(pdData.length); for (b = 0; b < pdData.length; b++) out.push(pdData[b]);
    u32(2); out.push(22, 0x20, 0x01, 0x01); u32(htData.length); for (b = 0; b < htData.length; b++) out.push(htData[b]);
    u32(3); out.push(49, 0x00, 0x01); u32(0);
    u32(4); out.push(51, 0x00, 0x01); u32(0);
    return Uint8Array.from(out);
  }

  // Encode a custom Huffman table SEGMENT DATA (type 53) — TEST/FIXTURE ONLY.
  //    Given lines [{prefLen,rangeLen,rangeLow}...] over [htlow,hthigh), a lower
  //    prefLen, an upper prefLen, and optional oob prefLen. Mirrors §B.2 layout.
  function encodeCustomHuffTable(htlow, hthigh, htps, htrs, rangeLines, lowerPref, upperPref, oobPref) {
    var bw = new BitWriter();
    var oobUsed = (oobPref != null) ? 1 : 0;
    var flags = oobUsed | ((htps - 1) << 1) | ((htrs - 1) << 4);
    bw.writeBits(flags, 8);
    bw.writeBits(htlow >>> 0, 32);
    bw.writeBits(hthigh >>> 0, 32);
    for (var i = 0; i < rangeLines.length; i++) { bw.writeBits(rangeLines[i].prefLen, htps); bw.writeBits(rangeLines[i].rangeLen, htrs); }
    bw.writeBits(lowerPref, htps);
    bw.writeBits(upperPref, htps);
    if (oobUsed) bw.writeBits(oobPref, htps);
    return bw.finish();
  }

  // arith-encode a bitmap into an MQ byte stream (test helper for pattern dict).
  function encodeGenericBitmap(bm, template, at) {
    var h = bm.length, w = h ? bm[0].length : 0;
    var enc = new MQEncoder(), store = new CtxStore(1 << 16);
    var tmpl = gbTemplateSorted(template, at), n = tmpl.length;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var ctx = 0; for (var j = 0; j < n; j++) { var xx = x + tmpl[j].x, yy = y + tmpl[j].y; ctx = (ctx << 1) | ((xx < 0 || xx >= w || yy < 0) ? 0 : bm[yy][xx]); }
      var c = { index: store.i[ctx], mps: store.m[ctx] }; enc.encode(c, bm[y][x]); store.i[ctx] = c.index; store.m[ctx] = c.mps;
    }
    return enc.flush();
  }

  var api = { Jbig2Image: Jbig2Image, MQDecoder: MQDecoder, MQEncoder: MQEncoder, ArithIntCtx: ArithIntCtx, ArithIdCtx: ArithIdCtx, QE: QE, encodeGenericJbig2: encodeGenericJbig2, encodeSymbolTextJbig2: encodeSymbolTextJbig2, decodeGenericArith: decodeGenericArith, CtxStore: CtxStore, newBitmap: newBitmap,
    HuffmanTable: HuffmanTable, BitReader: BitReader, BitWriter: BitWriter, huffEncode: huffEncode, stdHuffTable: stdHuffTable, STD_TABLE_ROWS: STD_TABLE_ROWS,
    encodeHuffmanSymbolTextJbig2: encodeHuffmanSymbolTextJbig2, encodeHalftoneJbig2: encodeHalftoneJbig2,
    parseCustomHuffTable: parseCustomHuffTable, encodeCustomHuffTable: encodeCustomHuffTable,
    decodeRefinement: decodeRefinement, encodeRefinementBitmap: encodeRefinementBitmap,
    encodeRefinementJbig2: encodeRefinementJbig2,
    decodeMMR: decodeMMR, decodeMMRPlanes: decodeMMRPlanes, encodeT6: encodeT6,
    encodeMMRHalftoneJbig2: encodeMMRHalftoneJbig2,
    encodeRefAggSymTextJbig2: encodeRefAggSymTextJbig2, encodeSymbolDictData: encodeSymbolDictData };
  global.__jbig2New = api;
  // This clean-room decoder is the PRIMARY JBIG2 decoder — it replaces the
  // retired pdf.js-derived jbig2.js. images.js consumes globalThis.Jbig2Image
  // (same class + parseChunks/parse/width/height contract). As of M6 it covers
  // EVERY T.88 region type: generic (arith+MMR), symbol dict + text region
  // (arith+Huffman, incl. SDREFAGG/SBREFINE refinement), custom Huffman tables,
  // pattern-dict + halftone (arith graycode AND MMR graycode), and generic
  // refinement regions (types 40/42/43). The refinement context order + the MMR-
  // halftone plane/EOFB convention are round-trip-correct but NOT jbig2dec-byte-
  // verified (see the file header caveat); the rare unsupported sub-cases
  // (Huffman+refinement, multi-instance aggregates) set _incomplete and return an
  // empty/partial bitmap so images.js renders blank rather than wrong pixels;
  // there is no pdf.js fallback.
  global.Jbig2Image = Jbig2Image;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
