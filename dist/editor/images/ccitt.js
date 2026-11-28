// CCITT Group 3 / Group 4 fax decoder (ITU-T Recommendations T.4 and T.6).
//
// Original implementation for KeyPDF, written from the ITU-T specifications.
// Supports the PDF CCITTFaxDecode filter parameters: K (<0 = Group 4 / MMR,
// 0 = Group 3 one-dimensional / MH, >0 = Group 3 mixed two-dimensional / MR),
// Columns, Rows, BlackIs1, EncodedByteAlign, EndOfLine, EndOfBlock.
//
// Exposes the same module surface the rest of the editor already consumes:
//   CCITTFaxDecoder  - streaming byte-at-a-time decoder over a {next()} source
//   decodeCcitt      - whole-buffer convenience wrapper (WASM-accelerated when
//                      the pdf-wasm module is loaded and ready)
//   parsePdfDecodeParams, decodePdfImage, createPbm

function getPdfWasmApi() {
  var api =
    (typeof globalThis != "undefined" && globalThis.__pdfWasm) ||
    (typeof window != "undefined" && window.__pdfWasm) ||
    null;
  if (api && typeof api.isReady == "function" && api.isReady()) return api;
  return null;
}

// ---------------------------------------------------------------------------
// Run-length code tables (ITU-T T.4 §4.1). Each entry is [codeString, run].
// The code strings are the exact bit sequences from the Recommendation; they
// are compiled into binary decode trees at module load.
// ---------------------------------------------------------------------------

var WHITE_CODES = [
  // Terminating codes, runs 0-63
  ["00110101", 0], ["000111", 1], ["0111", 2], ["1000", 3],
  ["1011", 4], ["1100", 5], ["1110", 6], ["1111", 7],
  ["10011", 8], ["10100", 9], ["00111", 10], ["01000", 11],
  ["001000", 12], ["000011", 13], ["110100", 14], ["110101", 15],
  ["101010", 16], ["101011", 17], ["0100111", 18], ["0001100", 19],
  ["0001000", 20], ["0010111", 21], ["0000011", 22], ["0000100", 23],
  ["0101000", 24], ["0101011", 25], ["0010011", 26], ["0100100", 27],
  ["0011000", 28], ["00000010", 29], ["00000011", 30], ["00011010", 31],
  ["00011011", 32], ["00010010", 33], ["00010011", 34], ["00010100", 35],
  ["00010101", 36], ["00010110", 37], ["00010111", 38], ["00101000", 39],
  ["00101001", 40], ["00101010", 41], ["00101011", 42], ["00101100", 43],
  ["00101101", 44], ["00000100", 45], ["00000101", 46], ["00001010", 47],
  ["00001011", 48], ["01010010", 49], ["01010011", 50], ["01010100", 51],
  ["01010101", 52], ["00100100", 53], ["00100101", 54], ["01011000", 55],
  ["01011001", 56], ["01011010", 57], ["01011011", 58], ["01001010", 59],
  ["01001011", 60], ["00110010", 61], ["00110011", 62], ["00110100", 63],
  // Make-up codes, runs 64-1728
  ["11011", 64], ["10010", 128], ["010111", 192], ["0110111", 256],
  ["00110110", 320], ["00110111", 384], ["01100100", 448], ["01100101", 512],
  ["01101000", 576], ["01100111", 640], ["011001100", 704], ["011001101", 768],
  ["011010010", 832], ["011010011", 896], ["011010100", 960], ["011010101", 1024],
  ["011010110", 1088], ["011010111", 1152], ["011011000", 1216], ["011011001", 1280],
  ["011011010", 1344], ["011011011", 1408], ["010011000", 1472], ["010011001", 1536],
  ["010011010", 1600], ["011000", 1664], ["010011011", 1728]
];

var BLACK_CODES = [
  // Terminating codes, runs 0-63
  ["0000110111", 0], ["010", 1], ["11", 2], ["10", 3],
  ["011", 4], ["0011", 5], ["0010", 6], ["00011", 7],
  ["000101", 8], ["000100", 9], ["0000100", 10], ["0000101", 11],
  ["0000111", 12], ["00000100", 13], ["00000111", 14], ["000011000", 15],
  ["0000010111", 16], ["0000011000", 17], ["0000001000", 18], ["00001100111", 19],
  ["00001101000", 20], ["00001101100", 21], ["00000110111", 22], ["00000101000", 23],
  ["00000010111", 24], ["00000011000", 25], ["000011001010", 26], ["000011001011", 27],
  ["000011001100", 28], ["000011001101", 29], ["000001101000", 30], ["000001101001", 31],
  ["000001101010", 32], ["000001101011", 33], ["000011010010", 34], ["000011010011", 35],
  ["000011010100", 36], ["000011010101", 37], ["000011010110", 38], ["000011010111", 39],
  ["000001101100", 40], ["000001101101", 41], ["000011011010", 42], ["000011011011", 43],
  ["000001010100", 44], ["000001010101", 45], ["000001010110", 46], ["000001010111", 47],
  ["000001100100", 48], ["000001100101", 49], ["000001010010", 50], ["000001010011", 51],
  ["000000100100", 52], ["000000110111", 53], ["000000111000", 54], ["000000100111", 55],
  ["000000101000", 56], ["000001011000", 57], ["000001011001", 58], ["000000101011", 59],
  ["000000101100", 60], ["000001011010", 61], ["000001100110", 62], ["000001100111", 63],
  // Make-up codes, runs 64-1728
  ["0000001111", 64], ["000011001000", 128], ["000011001001", 192], ["000001011011", 256],
  ["000000110011", 320], ["000000110100", 384], ["000000110101", 448],
  ["0000001101100", 512], ["0000001101101", 576], ["0000001001010", 640],
  ["0000001001011", 704], ["0000001001100", 768], ["0000001001101", 832],
  ["0000001110010", 896], ["0000001110011", 960], ["0000001110100", 1024],
  ["0000001110101", 1088], ["0000001110110", 1152], ["0000001110111", 1216],
  ["0000001010010", 1280], ["0000001010011", 1344], ["0000001010100", 1408],
  ["0000001010101", 1472], ["0000001011010", 1536], ["0000001011011", 1600],
  ["0000001100100", 1664], ["0000001100101", 1728]
];

// Extended make-up codes shared by both colours (T.4 Table 3).
var EXT_CODES = [
  ["00000001000", 1792], ["00000001100", 1856], ["00000001101", 1920],
  ["000000010010", 1984], ["000000010011", 2048], ["000000010100", 2112],
  ["000000010101", 2176], ["000000010110", 2240], ["000000010111", 2304],
  ["000000011100", 2368], ["000000011101", 2432], ["000000011110", 2496],
  ["000000011111", 2560]
];

var EOL_CODE = "000000000001"; // T.4 end-of-line

// Two-dimensional coding modes (T.4 §4.2.1.3 / T.6).
var MODE_PASS = 1;
var MODE_HORIZ = 2;
var MODE_V0 = 3;
var MODE_VR1 = 4;
var MODE_VR2 = 5;
var MODE_VR3 = 6;
var MODE_VL1 = 7;
var MODE_VL2 = 8;
var MODE_VL3 = 9;
var MODE_EOL = 10;

var MODE_CODES = [
  ["1", MODE_V0],
  ["011", MODE_VR1],
  ["000011", MODE_VR2],
  ["0000011", MODE_VR3],
  ["010", MODE_VL1],
  ["000010", MODE_VL2],
  ["0000010", MODE_VL3],
  ["001", MODE_HORIZ],
  ["0001", MODE_PASS],
  [EOL_CODE, MODE_EOL]
];

// Sentinels returned by tree lookups.
var SYM_EOL = -2;

function buildTree(entries) {
  var root = {};
  for (var e = 0; e < entries.length; e++) {
    var bits = entries[e][0], value = entries[e][1];
    var node = root;
    for (var i = 0; i < bits.length; i++) {
      var b = bits.charCodeAt(i) - 48;
      if (i == bits.length - 1) node[b] = { v: value };
      else {
        if (node[b] == null || node[b]["v"] != null) node[b] = node[b] || {};
        node = node[b];
      }
    }
  }
  return root;
}

var WHITE_TREE = buildTree(
  WHITE_CODES.concat(EXT_CODES).concat([[EOL_CODE, SYM_EOL]])
);
var BLACK_TREE = buildTree(
  BLACK_CODES.concat(EXT_CODES).concat([[EOL_CODE, SYM_EOL]])
);
var MODE_TREE = buildTree(MODE_CODES);

// ---------------------------------------------------------------------------
// Bit reader over a byte source ({ next() -> byte | -1 }).
// ---------------------------------------------------------------------------

function BitReader(source) {
  this.source = source;
  this.byte = 0;
  this.avail = 0; // bits left in `byte`
  this.stack = []; // unread bits, next readBit pops from the end
  this.eof = false;
}
BitReader.prototype.readBit = function() {
  if (this.stack.length) return this.stack.pop();
  if (this.avail == 0) {
    var b = this.source.next();
    if (b == null || b == -1) {
      this.eof = true;
      return -1;
    }
    this.byte = b & 0xff;
    this.avail = 8;
  }
  this.avail--;
  return (this.byte >> this.avail) & 1;
}
// Push bits back so subsequent readBit() calls return them in order.
BitReader.prototype.unreadBits = function(bits) {
  for (var i = bits.length - 1; i >= 0; i--) this.stack.push(bits[i]);
}
BitReader.prototype.alignToByte = function() {
  this.stack.length = 0;
  this.avail = 0;
}

// Walk a decode tree bit-by-bit. Returns the leaf value, or null on EOF /
// invalid code.
function readCode(reader, root) {
  var node = root;
  while (true) {
    var bit = reader.readBit();
    if (bit < 0) return null;
    node = node[bit];
    if (node == null) return null; // invalid code
    if (node["v"] != null) return node.v;
  }
}

// Read a full run of one colour: zero or more make-up codes followed by a
// terminating code. Returns { run } or { eol: true } or null on EOF/error.
function readRun(reader, isBlack) {
  var tree = isBlack ? BLACK_TREE : WHITE_TREE;
  var total = 0;
  while (true) {
    var value = readCode(reader, tree);
    if (value == null) return null;
    if (value == SYM_EOL) return { eol: true };
    total += value;
    if (value < 64) return { run: total }; // terminating code ends the run
    // make-up code (>= 64): continue with another code of the same colour
  }
}

// ---------------------------------------------------------------------------
// CCITTFaxDecoder: streams the decoded, packed 1-bpp image one byte at a time
// via readNextChar(), matching the interface the editor already uses.
// ---------------------------------------------------------------------------

function CCITTFaxDecoder(source, options) {
  if (options == null) options = {};
  if (source == null || typeof source.next != "function")
    throw new Error("CCITTFaxDecoder - invalid \"source\" parameter.");
  this.reader = new BitReader(source);
  this.columns = options.Columns || 1728;
  this.rows = options.Rows || 0;
  this.k = options.K || 0;
  this.blackIs1 = options.BlackIs1 || false;
  this.byteAlign = options.EncodedByteAlign || false;
  this.endOfLine = options.EndOfLine || false;
  var eob = options.EndOfBlock;
  if (eob == null) eob = true;
  this.endOfBlock = eob;

  // Reference line: change positions (colour flips) of the previous row.
  // An imaginary all-white line precedes the first row.
  this.refChanges = [this.columns, this.columns];
  this.rowBuffer = null;
  this.rowOffset = 0;
  this.rowsDecoded = 0;
  this.done = false;
  this.firstRow = true;
}

CCITTFaxDecoder.prototype.readNextChar = function() {
  if (this.rowBuffer && this.rowOffset < this.rowBuffer.length)
    return this.rowBuffer[this.rowOffset++];
  if (this.done) return -1;
  if (this.rows > 0 && this.rowsDecoded >= this.rows && !this.endOfBlock) {
    this.done = true;
    return -1;
  }
  var changes = this._decodeRow();
  if (!changes) {
    this.done = true;
    return -1;
  }
  this.rowBuffer = this._packRow(changes);
  this.rowOffset = 0;
  this.rowsDecoded++;
  if (this.rows > 0 && this.rowsDecoded >= this.rows) this.done = true;
  this.refChanges = changes;
  return this.rowBuffer[this.rowOffset++];
}

// Try to consume one EOL code (fill zeros + at least 11 zeros + a 1).
// Returns "eol" when consumed, "none" when the next bits are row data
// (nothing is consumed — the scanned bits are unread), "eof" at stream end.
// Unambiguous because no run/mode code in T.4/T.6 begins with 8+ zeros.
CCITTFaxDecoder.prototype._tryReadEOL = function() {
  var reader = this.reader;
  var rec = [];
  var zeros = 0;
  while (true) {
    var bit = reader.readBit();
    if (bit < 0) return "eof";
    rec.push(bit);
    if (bit == 0) {
      zeros++;
      if (zeros > 64 * 12) return "eof"; // runaway fill
      continue;
    }
    if (zeros >= 11) return "eol";
    reader.unreadBits(rec);
    return "none";
  }
}

// Consume any EOLs/fill before a row. Returns { eof } at end of block or
// stream, { twoDim } for K>0 (the tag bit after each EOL picks the coding),
// {} when plain row data follows.
CCITTFaxDecoder.prototype._rowPrologue = function() {
  if (this.byteAlign) this.reader.alignToByte();
  var eols = 0;
  while (true) {
    var r = this._tryReadEOL();
    if (r == "eof") return { eof: true };
    if (r == "none") break;
    eols++;
    if (this.k > 0) {
      // EOFB/RTC: another EOL immediately after (before the tag bit).
      var r2 = this._tryReadEOL();
      if (r2 == "eof" || r2 == "eol") return { eof: true };
      var tag = this.reader.readBit();
      if (tag < 0) return { eof: true };
      return { twoDim: tag == 0 };
    }
    // K<=0: two consecutive EOLs = end of block (EOFB / RTC).
    if (eols >= 2) return { eof: true };
  }
  if (this.k > 0) return { twoDim: false }; // no EOL before row: 1-D
  return {};
}

CCITTFaxDecoder.prototype._decodeRow = function() {
  var pro = this._rowPrologue();
  if (pro.eof) return null;
  this.firstRow = false;
  if (this.k < 0) return this._decode2DRow();
  if (this.k > 0 && pro.twoDim) return this._decode2DRow();
  return this._decode1DRow();
}

CCITTFaxDecoder.prototype._decode1DRow = function() {
  var reader = this.reader;
  var columns = this.columns;
  var changes = [];
  var pos = 0;
  var black = false;
  while (pos < columns) {
    var res = readRun(reader, black);
    if (!res) return changes.length ? this._closeRow(changes) : null;
    if (res.eol) {
      if (!changes.length && pos == 0) { black = false; continue; }
      return this._closeRow(changes);
    }
    pos += res.run;
    if (pos > columns) pos = columns;
    changes.push(pos);
    black = !black;
  }
  return this._closeRow(changes);
}

CCITTFaxDecoder.prototype._decode2DRow = function() {
  var reader = this.reader;
  var columns = this.columns;
  var ref = this.refChanges;
  var changes = [];
  var a0 = -1;
  var black = false;
  var refIndex = 0;

  var findB1 = function() {
    // First changing element on the reference line strictly right of a0
    // with the opposite colour of a0's colour: for a white a0 that is a
    // white->black flip (even index), for black an odd index.
    var i = refIndex;
    var wantParity = black ? 1 : 0;
    while (i < ref.length && (ref[i] <= a0 || (i & 1) != wantParity)) i++;
    // The (i & 1) walk above can skip past; normalize by scanning simply:
    if (i >= ref.length) return { b1: columns, b2: columns };
    return { b1: ref[i], b2: i + 1 < ref.length ? ref[i + 1] : columns };
  };

  while (true) {
    if (a0 >= columns) break;
    var mode = readCode(reader, MODE_TREE);
    if (mode == null)
      return changes.length ? this._closeRow(changes) : null;
    if (mode == MODE_EOL)
      return changes.length || a0 > -1 ? this._closeRow(changes) : null;
    var b = findB1();
    switch (mode) {
      case MODE_PASS:
        a0 = b.b2; // colour unchanged, skip past the reference pair
        break;
      case MODE_HORIZ:
        var r1 = readRun(reader, black);
        if (!r1 || r1.eol) return this._closeRow(changes);
        var r2 = readRun(reader, !black);
        if (!r2 || r2.eol) return this._closeRow(changes);
        var start = a0 < 0 ? 0 : a0;
        var a1 = start + r1.run;
        var a2 = a1 + r2.run;
        if (a1 > columns) a1 = columns;
        if (a2 > columns) a2 = columns;
        changes.push(a1, a2);
        a0 = a2;
        break;
      case MODE_V0:
      case MODE_VR1:
      case MODE_VR2:
      case MODE_VR3:
      case MODE_VL1:
      case MODE_VL2:
      case MODE_VL3:
        var delta =
          mode == MODE_V0 ? 0 :
          mode == MODE_VR1 ? 1 : mode == MODE_VR2 ? 2 : mode == MODE_VR3 ? 3 :
          mode == MODE_VL1 ? -1 : mode == MODE_VL2 ? -2 : -3;
        var av = b.b1 + delta;
        if (av < 0) av = 0;
        if (av > columns) av = columns;
        changes.push(av);
        black = !black;
        a0 = av;
        break;
      default:
        return this._closeRow(changes);
    }
    if (a0 >= columns) break;
  }
  return this._closeRow(changes);
}

// Normalize a change list: strictly non-decreasing, capped at columns, and
// terminated so the reference-line lookups always find a pair.
CCITTFaxDecoder.prototype._closeRow = function(changes) {
  var columns = this.columns;
  var out = [];
  var last = 0;
  for (var i = 0; i < changes.length; i++) {
    var c = changes[i];
    if (c < last) c = last;
    if (c > columns) c = columns;
    out.push(c);
    last = c;
  }
  out.push(columns, columns);
  return out;
}

// Pack a change list into bytes. PDF convention: with BlackIs1 false
// (default) black pixels decode to 0 bits, white to 1.
CCITTFaxDecoder.prototype._packRow = function(changes) {
  var columns = this.columns;
  var bytes = new Uint8Array((columns + 7) >> 3);
  var pos = 0;
  var black = false;
  for (var i = 0; i < changes.length && pos < columns; i++) {
    var next = Math.min(changes[i], columns);
    if (black)
      for (var p = pos; p < next; p++) bytes[p >> 3] |= 0x80 >> (p & 7);
    pos = next;
    black = !black;
  }
  if (!this.blackIs1) {
    // black = 0 bits: invert (we set bits for black above), and also make
    // any padding bits in the final byte white (1).
    for (var j = 0; j < bytes.length; j++) bytes[j] = ~bytes[j] & 0xff;
    // no need to force padding: inversion already leaves padding at 1
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Whole-buffer helpers (unchanged public API).
// ---------------------------------------------------------------------------

function decodeCcitt(buffer, options) {
  var wasm = getPdfWasmApi();
  if (wasm && typeof wasm.decodeCcitt == "function") {
    try {
      var wbytes =
        buffer instanceof Uint8Array
          ? buffer
          : buffer instanceof ArrayBuffer
            ? new Uint8Array(buffer)
            : new Uint8Array(buffer || 0);
      return wasm.decodeCcitt(wbytes, options || {});
    } catch (_err) {
      // Fall through to the JS decoder path.
    }
  }
  var offset = 0;
  var source = {
    next: function() {
      return offset < buffer.length ? buffer[offset++] : -1;
    }
  };

  var decoder = new CCITTFaxDecoder(source, options);
  var columns = options.Columns;
  var rows = options.Rows;
  var bytesPerRow = (columns + 7) >> 3;
  var output = new Uint8Array(bytesPerRow * rows);

  var fill = options.BlackIs1 ? 0 : 0xff; // missing rows decode to white
  var i = 0;
  for (; i < output.length; i++) {
    var value = decoder.readNextChar();
    if (value == -1) break;
    output[i] = value;
  }
  for (; i < output.length; i++) output[i] = fill;

  return output;
}

function parsePdfDecodeParams(decodeParms) {
  return {
    K: decodeParms["K"] == null ? 0 : decodeParms.K,
    Columns: decodeParms["Columns"] == null ? 1728 : decodeParms.Columns,
    Rows: decodeParms["Rows"] == null ? 0 : decodeParms.Rows,
    BlackIs1: decodeParms["BlackIs1"] == null ? false : decodeParms.BlackIs1,
    EndOfBlock: decodeParms["EndOfBlock"] == null ? true : decodeParms.EndOfBlock,
    EndOfLine: decodeParms["EndOfLine"] == null ? false : decodeParms.EndOfLine,
    EncodedByteAlign: decodeParms["EncodedByteAlign"] == null ? false : decodeParms.EncodedByteAlign
  };
}

function decodePdfImage(streamData, xobject) {
  var width = xobject.Width;
  var height = xobject.Height;
  var decodeParms = Array.isArray(xobject.DecodeParms)
    ? xobject.DecodeParms[0]
    : xobject.DecodeParms || {};

  var options = parsePdfDecodeParams(decodeParms);
  options.Columns = width;
  options.Rows = height;

  var decoded = decodeCcitt(streamData, options);

  return {
    width: width,
    height: height,
    data: decoded,
    bitsPerComponent: xobject["BitsPerComponent"] == null ? 1 : xobject.BitsPerComponent
  };
}

function createPbm(width, height, data) {
  var header = "P4\n" + width + " " + height + "\n";
  var headerBytes = new TextEncoder().encode(header);
  var output = new Uint8Array(headerBytes.length + data.length);
  output.set(headerBytes);
  output.set(data, headerBytes.length);
  return output;
}

// Classic-script consumers (images.js decodeCcittFax, jbig2.js MMR regions)
// resolve the class through the global object.
if (typeof globalThis != "undefined") {
  globalThis.CCITTFaxDecoder = CCITTFaxDecoder;
  if (typeof window != "undefined" && typeof window.initCcittModule == "function") {
    try {
      window.initCcittModule();
    } catch (_) { /* ignore */ }
  }
}

export { CCITTFaxDecoder, decodeCcitt, parsePdfDecodeParams, decodePdfImage, createPbm };
