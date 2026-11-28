// brotli-enc.js — Brotli encoder (RFC 7932), written from the RFC for KeyPDF.
// Pure JS, synchronous, no dependencies. Produces standard Brotli streams that
// any conforming decoder reads (verified against Google's reference decoder).
//
// Design: LZ77 with hash chains over a 4 MiB window (one-step lazy matching);
// per meta-block one Huffman code each for literals, insert&copy commands and
// distances, built from that block's own statistics (max 15 bits). A match
// reusing the previous distance costs no distance bits. A meta-block that
// would not shrink is stored uncompressed.
//
//   __kpBrotliEnc.compress(Uint8Array, { chain?: number }) -> Uint8Array
(function (root) {
  'use strict';

  var WBITS = 22;
  var MAX_BACKWARD = (1 << WBITS) - 16;
  var MAX_METABLOCK = 1 << 24;           // MLEN fits 6 nibbles
  var MIN_MATCH = 4, HASH_BITS = 16;

  // ── bit writer: LSB-first ───────────────────────────────────────────────
  function BitWriter(size) { this.buf = new Uint8Array(Math.max(256, size | 0)); this.pos = 0; this.acc = 0; this.nacc = 0; }
  BitWriter.prototype.grow = function (k) {
    if (this.pos + k < this.buf.length) return;
    var nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + k + 256)); nb.set(this.buf.subarray(0, this.pos)); this.buf = nb;
  };
  BitWriter.prototype.writeBits = function (v, n) {
    while (n > 0) {
      var take = n > 16 ? 16 : n;
      this.acc |= (v & ((1 << take) - 1)) << this.nacc;
      this.nacc += take; v = Math.floor(v / (1 << take)); n -= take;
      while (this.nacc >= 8) { this.grow(1); this.buf[this.pos++] = this.acc & 255; this.acc >>>= 8; this.nacc -= 8; }
    }
  };
  BitWriter.prototype.alignToByte = function () { if (this.nacc > 0) this.writeBits(0, 8 - this.nacc); };
  BitWriter.prototype.writeBytes = function (bytes) {
    this.alignToByte(); this.grow(bytes.length); this.buf.set(bytes, this.pos); this.pos += bytes.length;
  };
  BitWriter.prototype.bitLength = function () { return this.pos * 8 + this.nacc; };
  // append another writer's bits (it was started at a byte boundary)
  BitWriter.prototype.appendWriter = function (w) {
    for (var i = 0; i < w.pos; i++) this.writeBits(w.buf[i], 8);
    if (w.nacc) this.writeBits(w.acc, w.nacc);
  };
  BitWriter.prototype.finish = function () { this.alignToByte(); return this.buf.slice(0, this.pos); };

  // ── Huffman code lengths (length-limited) ───────────────────────────────
  function codeLengths(freq, maxBits) {
    var n = freq.length, lengths = new Uint8Array(n), syms = [], i;
    for (i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
    if (syms.length === 0) return lengths;
    if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
    var f = new Float64Array(n);
    for (i = 0; i < n; i++) f[i] = freq[i];
    for (;;) {
      // build a Huffman tree over the used symbols
      var nodes = syms.map(function (s) { return { w: f[s], s: s, l: null, r: null }; });
      nodes.sort(function (a, b) { return a.w - b.w; });
      var q2 = [], qi = 0, q2i = 0;
      var take = function () {
        if (qi < nodes.length && (q2i >= q2.length || nodes[qi].w <= q2[q2i].w)) return nodes[qi++];
        return q2[q2i++];
      };
      var remaining = nodes.length;
      while (remaining > 1) { var a = take(), b = take(); q2.push({ w: a.w + b.w, s: -1, l: a, r: b }); remaining--; }
      var rootNode = q2.length ? q2[q2.length - 1] : nodes[0];
      var maxLen = 0, stack = [[rootNode, 0]];
      while (stack.length) {
        var it = stack.pop(), node = it[0], d = it[1];
        if (node.s >= 0) { lengths[node.s] = d; if (d > maxLen) maxLen = d; }
        else { stack.push([node.l, d + 1]); stack.push([node.r, d + 1]); }
      }
      if (maxLen <= maxBits) return lengths;
      // too deep: flatten the distribution and rebuild
      for (i = 0; i < syms.length; i++) f[syms[i]] = Math.floor(f[syms[i]] / 2) + 1;
    }
  }
  // canonical codes, stored bit-reversed (the decoder reads MSB-first)
  function canonicalCodes(lengths) {
    var n = lengths.length, count = new Int32Array(16), next = new Int32Array(16), codes = new Uint32Array(n), i;
    for (i = 0; i < n; i++) if (lengths[i]) count[lengths[i]]++;
    var code = 0;
    for (i = 1; i <= 15; i++) { code = (code + count[i - 1]) << 1; next[i] = code; }
    for (i = 0; i < n; i++) {
      var l = lengths[i];
      if (!l) continue;
      var c = next[l]++, rev = 0;
      for (var b = 0; b < l; b++) rev |= ((c >>> (l - 1 - b)) & 1) << b;
      codes[i] = rev;
    }
    return codes;
  }

  // fixed code for code-length-code lengths: value -> [bits, nbits]
  var CLCL_ENC = [[0, 2], [7, 4], [3, 3], [2, 2], [1, 2], [15, 4]];
  var CL_ORDER = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15];

  function alphabetBits(size) { var b = 0; while ((1 << b) < size) b++; return b; }

  // Write a prefix code (RFC 7932 3.4/3.5). Returns { codes, lengths } for
  // writing symbols; a one-symbol code takes 0 bits per symbol.
  function writePrefixCode(bw, freq, alphabetSize) {
    var used = [], i;
    for (i = 0; i < alphabetSize; i++) if (freq[i] > 0) used.push(i);
    if (used.length === 0) { used.push(0); }
    var abits = alphabetBits(alphabetSize);
    if (used.length === 1) {
      bw.writeBits(1, 2); bw.writeBits(0, 2); bw.writeBits(used[0], abits);
      var l1 = new Uint8Array(alphabetSize);
      return { codes: new Uint32Array(alphabetSize), lengths: l1 };
    }
    var lengths = codeLengths(freq.subarray ? freq.subarray(0, alphabetSize) : freq.slice(0, alphabetSize), 15);
    if (used.length <= 4) {
      // simple prefix code: list symbols so the RFC's fixed length shapes
      // (1,1) / (1,2,2) / (2,2,2,2) / (1,2,3,3) match our lengths
      var order = used.slice().sort(function (a, b) { return lengths[a] - lengths[b] || a - b; });
      var shape = order.map(function (s) { return lengths[s]; }).join(',');
      var ok = { '1,1': 0, '1,2,2': 0, '2,2,2,2': 0, '1,2,3,3': 1 };
      if (shape in ok) {
        bw.writeBits(1, 2); bw.writeBits(used.length - 1, 2);
        for (i = 0; i < order.length; i++) bw.writeBits(order[i], abits);
        if (used.length === 4) bw.writeBits(ok[shape], 1);
        return { codes: canonicalCodes(lengths), lengths: lengths };
      }
    }
    // complex prefix code: RLE the code lengths (zero runs via 17)
    var last = alphabetSize - 1;
    while (last > 0 && lengths[last] === 0) last--;
    var rle = [], extra = [];
    for (i = 0; i <= last;) {
      var v = lengths[i];
      if (v !== 0) { rle.push(v); extra.push(0); i++; continue; }
      var run = 0;
      while (i + run <= last && lengths[i + run] === 0) run++;
      i += run;
      while (run > 0) {
        if (run >= 3) {
          var take = run > 10 ? 10 : run;
          rle.push(17); extra.push(take - 3); run -= take;
          // two 17s in a row combine (RFC 7932 3.5); break the chain with a literal 0
          if (run >= 3) { rle.push(0); extra.push(0); run--; }
        } else { rle.push(0); extra.push(0); run--; }
      }
    }
    var clFreq = new Uint32Array(18);
    for (i = 0; i < rle.length; i++) clFreq[rle[i]]++;
    var clUsed = 0, clOnly = 0;
    for (i = 0; i < 18; i++) if (clFreq[i]) { clUsed++; clOnly = i; }
    var clLens;
    if (clUsed === 1) { clLens = new Uint8Array(18); clLens[clOnly] = 1; }
    else clLens = codeLengths(clFreq, 5);
    bw.writeBits(0, 2); // HSKIP = 0 (complex code, no skipped entries)
    // code-length-code lengths in the fixed order; the decoder stops as soon
    // as the code is complete (or reads all 18 for a one-symbol code)
    var lastOrd = 17;
    if (clUsed > 1) { lastOrd = 0; for (i = 0; i < 18; i++) if (clLens[CL_ORDER[i]]) lastOrd = i; }
    for (i = 0; i <= lastOrd; i++) { var e = CLCL_ENC[clLens[CL_ORDER[i]]]; bw.writeBits(e[0], e[1]); }
    var clCodes = canonicalCodes(clLens);
    for (i = 0; i < rle.length; i++) {
      var s = rle[i];
      if (clUsed > 1) bw.writeBits(clCodes[s], clLens[s]);
      if (s === 17) bw.writeBits(extra[i], 3);
    }
    return { codes: canonicalCodes(lengths), lengths: lengths };
  }

  // ── command alphabet ────────────────────────────────────────────────────
  var INS_BASE = [0, 1, 2, 3, 4, 5, 6, 8, 10, 14, 18, 26, 34, 50, 66, 98, 130, 194, 322, 578, 1090, 2114, 6210, 22594];
  var INS_EXTRA = [0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 12, 14, 24];
  var COPY_BASE = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 18, 22, 30, 38, 54, 70, 102, 134, 198, 326, 582, 1094, 2118];
  var COPY_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 24];
  var CELL_EXPLICIT = [[2, 3, 6], [4, 5, 8], [7, 9, 10]]; // [insert range][copy range] -> cell
  var CELL_INS = [0, 0, 0, 0, 8, 8, 0, 16, 8, 16, 16];
  var CELL_COPY = [0, 8, 0, 8, 0, 8, 16, 0, 16, 8, 16];
  function lengthCode(base, v) { var c = 0; while (c + 1 < base.length && base[c + 1] <= v) c++; return c; }
  function commandSymbol(insCode, copyCode, implicitDist) {
    var cell;
    if (implicitDist) cell = copyCode < 8 ? 0 : 1;
    else cell = CELL_EXPLICIT[insCode >> 3][copyCode >> 3];
    return cell * 64 + ((insCode - CELL_INS[cell]) << 3) + (copyCode - CELL_COPY[cell]);
  }
  // explicit distance (NPOSTFIX = 0, NDIRECT = 0) -> [symbol, extra, nbits]
  function distanceCode(dist) {
    var d = dist + 3;                       // = (2 + top bit) << nbits + extra
    var top = 31 - Math.clz32(d);           // position of the leading 1
    var nbits = top - 1;
    var x = 2 * (nbits - 1) + ((d >>> nbits) & 1);
    return [16 + x, d & ((1 << nbits) - 1), nbits];
  }

  // ── LZ77 parse ──────────────────────────────────────────────────────────
  function hash4(b, i) {
    var v = (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
    return Math.imul(v, 0x1E35A7BD) >>> (32 - HASH_BITS);
  }
  function Matcher(data, chain) {
    this.d = data; this.head = new Int32Array(1 << HASH_BITS).fill(-1);
    this.prev = new Int32Array(data.length); this.chain = chain; this.inserted = 0;
  }
  Matcher.prototype.insertUpTo = function (pos) {
    var d = this.d, end = Math.min(pos, d.length - 3);
    for (var i = this.inserted; i < end; i++) { var h = hash4(d, i); this.prev[i] = this.head[h]; this.head[h] = i; }
    if (end > this.inserted) this.inserted = end;
  };
  // longest match at pos, not crossing `limit`; prefers the last distance on ties
  Matcher.prototype.find = function (pos, limit, lastDist) {
    var d = this.d;
    if (pos + MIN_MATCH > limit) return null;
    this.insertUpTo(pos);
    var bestLen = 0, bestDist = 0, maxLen = limit - pos;
    // try the previous distance first: it is free to encode
    if (lastDist > 0 && lastDist <= pos) {
      var c0 = pos - lastDist, l0 = 0;
      while (l0 < maxLen && d[c0 + l0] === d[pos + l0]) l0++;
      if (l0 >= MIN_MATCH) { bestLen = l0; bestDist = lastDist; }
    }
    var cand = this.head[hash4(d, pos)], steps = this.chain;
    while (cand >= 0 && steps-- > 0) {
      var dist = pos - cand;
      if (dist > MAX_BACKWARD) break;
      if (d[cand + bestLen] === d[pos + bestLen]) {
        var l = 0;
        while (l < maxLen && d[cand + l] === d[pos + l]) l++;
        // a longer match must pay for its distance bits: require 1 more byte
        if (l > bestLen + (bestDist === lastDist && dist !== lastDist ? 1 : 0)) { bestLen = l; bestDist = dist; if (l === maxLen) break; }
      }
      cand = this.prev[cand];
    }
    return bestLen >= MIN_MATCH ? { len: bestLen, dist: bestDist } : null;
  }

  // ── meta-block ──────────────────────────────────────────────────────────
  function writeMetaHeader(bw, mlen, isLast, uncompressed) {
    bw.writeBits(isLast ? 1 : 0, 1);
    if (isLast) bw.writeBits(0, 1); // ISLASTEMPTY = 0
    var v = mlen - 1, nibbles = 4;
    while (nibbles < 6 && (v >>> (4 * nibbles)) !== 0) nibbles++;
    bw.writeBits(nibbles - 4, 2);
    for (var i = 0; i < nibbles; i++) bw.writeBits((v >>> (4 * i)) & 15, 4);
    if (!isLast) bw.writeBits(uncompressed ? 1 : 0, 1);
  }

  function compress(input, opts) {
    var data = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    var chain = (opts && opts.chain) || 48;
    var bw = new BitWriter(data.length / 2 + 64);
    // window: WBITS 22 -> 1, then 3 bits (22 - 17)
    bw.writeBits(1, 1); bw.writeBits(WBITS - 17, 3);
    if (data.length === 0) { bw.writeBits(1, 1); bw.writeBits(1, 1); return bw.finish(); }
    var matcher = new Matcher(data, chain);
    var lastDist = 4; // the decoder's distance ring starts with 4 as the last distance
    for (var start = 0; start < data.length; start += MAX_METABLOCK) {
      var end = Math.min(data.length, start + MAX_METABLOCK);
      var isLastBlock = end === data.length;
      // 1. parse into commands
      var cmds = [], pos = start, litStart = start, ld = lastDist;
      while (pos < end) {
        var m = matcher.find(pos, end, ld);
        if (m && pos + 1 < end) {
          // one-step lazy evaluation: a better match one byte later wins
          var m2 = matcher.find(pos + 1, end, ld);
          if (m2 && m2.len > m.len + 1) { pos++; m = m2; }
        }
        if (!m) { pos++; continue; }
        cmds.push({ ins: pos - litStart, lit: litStart, copy: m.len, dist: m.dist, implicit: m.dist === ld });
        if (m.dist !== ld) ld = m.dist; // explicit non-zero codes push onto the ring
        pos += m.len; litStart = pos;
        matcher.insertUpTo(pos);
      }
      if (litStart < end) cmds.push({ ins: end - litStart, lit: litStart, copy: 0, dist: 0, trailing: true });
      // 2. statistics
      var litF = new Uint32Array(256), cmdF = new Uint32Array(704), distF = new Uint32Array(64);
      for (var ci = 0; ci < cmds.length; ci++) {
        var c = cmds[ci];
        for (var k = 0; k < c.ins; k++) litF[data[c.lit + k]]++;
        c.insCode = lengthCode(INS_BASE, c.ins);
        c.copyCode = c.trailing ? 0 : lengthCode(COPY_BASE, c.copy);
        var canImplicit = c.implicit && c.insCode < 8 && c.copyCode < 16;
        c.sym = commandSymbol(c.insCode, c.copyCode, canImplicit && !c.trailing);
        c.distMode = c.trailing ? 'none' : canImplicit ? 'implicit' : c.implicit ? 'zero' : 'explicit';
        if (c.distMode === 'zero') distF[0]++;
        else if (c.distMode === 'explicit') { c.dc = distanceCode(c.dist); distF[c.dc[0]]++; }
        cmdF[c.sym]++;
      }
      // 3. encode into a scratch writer, then keep it or store uncompressed
      var mw = new BitWriter(end - start);
      writeMetaHeader(mw, end - start, isLastBlock, false);
      mw.writeBits(0, 1); mw.writeBits(0, 1); mw.writeBits(0, 1); // NBLTYPES L/I/D = 1
      mw.writeBits(0, 2); mw.writeBits(0, 4);                     // NPOSTFIX = 0, NDIRECT = 0
      mw.writeBits(0, 2);                                         // CMODE[0] = LSB6
      mw.writeBits(0, 1); mw.writeBits(0, 1);                     // NTREESL = NTREESD = 1
      var lit = writePrefixCode(mw, litF, 256);
      var cmd = writePrefixCode(mw, cmdF, 704);
      var dst = writePrefixCode(mw, distF, 64);
      for (ci = 0; ci < cmds.length; ci++) {
        c = cmds[ci];
        mw.writeBits(cmd.codes[c.sym], cmd.lengths[c.sym]);
        mw.writeBits(c.ins - INS_BASE[c.insCode], INS_EXTRA[c.insCode]);
        mw.writeBits(c.trailing ? 0 : c.copy - COPY_BASE[c.copyCode], COPY_EXTRA[c.copyCode]);
        for (k = 0; k < c.ins; k++) { var byte = data[c.lit + k]; mw.writeBits(lit.codes[byte], lit.lengths[byte]); }
        if (c.distMode === 'zero') mw.writeBits(dst.codes[0], dst.lengths[0]);
        else if (c.distMode === 'explicit') {
          mw.writeBits(dst.codes[c.dc[0]], dst.lengths[c.dc[0]]);
          mw.writeBits(c.dc[1], c.dc[2]);
        }
      }
      var compressedBits = mw.bitLength();
      if (compressedBits > (end - start) * 8 + (isLastBlock ? 48 : 32)) {
        // store uncompressed; the decoder sees none of this block's matches,
        // so its distance ring (our lastDist) stays as it was
        writeMetaHeader(bw, end - start, false, true);
        bw.writeBytes(data.subarray(start, end));
        // an uncompressed block can't be the last one: close with an empty one
        if (isLastBlock) { bw.writeBits(1, 1); bw.writeBits(1, 1); }
      } else {
        bw.appendWriter(mw);
        lastDist = ld;
      }
    }
    return bw.finish();
  }

  root.__kpBrotliEnc = { compress: compress };
})(typeof globalThis !== 'undefined' ? globalThis : this);
