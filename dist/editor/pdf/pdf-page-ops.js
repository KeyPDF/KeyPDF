/**
 * pdf-page-ops.js — pure-JS PDF page operations (merge, split/reorder, page
 * count, encrypt) built directly against the PDF spec (ISO 32000-1/2), to
 * replace the qpdf WASM for these features.
 *
 * Self-contained: a typed PDF object model + tokenizer + xref reader (classic
 * tables AND cross-reference streams AND object streams) + a serializer.
 * Flate via the global fflate (unzlibSync/zlibSync). Crypto via WebCrypto.
 *
 * Exposes window.__pdfPageOps with the async op API mirroring __qpdfStructure:
 *   getPageCount(bytes) -> number
 *   mergePdfs(a, b) -> Uint8Array
 *   buildCustomPdf(sources[], plan[{pdfIndex, pageNumber}]) -> Uint8Array
 *   encryptPdf(bytes, userPw, ownerPw) -> Uint8Array
 */
(function () {
  "use strict";
  if (typeof window !== "undefined" && window.__pdfPageOps) return;

  // ── Flate hook (fflate: unzlibSync = inflate zlib, zlibSync = deflate zlib) ──
  function ff() {
    var f = (typeof globalThis !== "undefined" && globalThis.fflate) ||
            (typeof window !== "undefined" && window.fflate);
    if (!f) throw new Error("pdf-page-ops: fflate is not available");
    return f;
  }
  function inflate(bytes) {
    var f = ff();
    try { return f.unzlibSync(bytes); }
    catch (e) { try { return f.inflateSync(bytes); } catch (e2) { throw e; } }
  }
  function deflate(bytes) { return ff().zlibSync(bytes, { level: 6 }); }
  function brotliDecode(bytes) {
    var b = (typeof globalThis !== "undefined" && globalThis.__kpBrotli) || (typeof window !== "undefined" && window.__kpBrotli);
    if (!b || !b.ready) throw new Error("BrotliDecode stream: decoder not loaded");
    return b.decompress(bytes);
  }

  // ── Typed object model ──────────────────────────────────────────────────────
  function Name(n) { this.name = n; }                 // /Foo
  function Ref(num, gen) { this.num = num; this.gen = gen; }   // N G R
  function PStr(bytes, hex) { this.bytes = bytes; this.hex = !!hex; } // (..) or <..>
  function PStream(dict, raw) { this.dict = dict; this.raw = raw; }   // stream (raw = encoded bytes)
  var NULL = { __pdfNull: true };
  function isDict(v) { return v instanceof Map; }
  function isRef(v) { return v instanceof Ref; }
  function isName(v) { return v instanceof Name; }
  function isStream(v) { return v instanceof PStream; }

  // Byte-code helpers
  function isWs(c) { return c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20; }
  function isDelim(c) {
    return c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b ||
           c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
  }
  function isRegular(c) { return !isWs(c) && !isDelim(c); }

  // ── Lexer/parser over a Uint8Array ──────────────────────────────────────────
  // Parses ONE value starting at `pos`. Returns { value, pos } (pos after value).
  // Ref detection (N G R) uses integer lookahead. `obj`/`endobj`/`stream` are
  // handled by the object extractor, not here.
  function Lexer(buf) { this.b = buf; }
  Lexer.prototype.skipWs = function (pos) {
    var b = this.b;
    for (;;) {
      while (pos < b.length && isWs(b[pos])) pos++;
      if (pos < b.length && b[pos] === 0x25) {          // % comment to EOL
        while (pos < b.length && b[pos] !== 0x0a && b[pos] !== 0x0d) pos++;
        continue;
      }
      break;
    }
    return pos;
  };
  Lexer.prototype.parseValue = function (pos) {
    var b = this.b;
    pos = this.skipWs(pos);
    if (pos >= b.length) return { value: NULL, pos: pos };
    var c = b[pos];
    if (c === 0x3c) {                                    // <
      if (b[pos + 1] === 0x3c) return this.parseDict(pos + 2);
      return this.parseHexString(pos + 1);
    }
    if (c === 0x5b) return this.parseArray(pos + 1);     // [
    if (c === 0x28) return this.parseLiteralString(pos + 1); // (
    if (c === 0x2f) return this.parseName(pos + 1);      // /
    if (c === 0x2b || c === 0x2d || c === 0x2e || (c >= 0x30 && c <= 0x39)) return this.parseNumberOrRef(pos);
    // keyword: true / false / null / R / obj / endobj / stream ...
    var kw = this.readKeyword(pos);
    if (kw.word === "true") return { value: true, pos: kw.pos };
    if (kw.word === "false") return { value: false, pos: kw.pos };
    if (kw.word === "null") return { value: NULL, pos: kw.pos };
    // Unknown token — treat as terminator/keyword; return as a raw keyword marker.
    return { value: { __kw: kw.word }, pos: kw.pos };
  };
  Lexer.prototype.readKeyword = function (pos) {
    var b = this.b, start = pos;
    while (pos < b.length && isRegular(b[pos])) pos++;
    var word = "";
    for (var i = start; i < pos; i++) word += String.fromCharCode(b[i]);
    return { word: word, pos: pos };
  };
  Lexer.prototype.parseNumberOrRef = function (pos) {
    var b = this.b, start = pos;
    while (pos < b.length && isRegular(b[pos])) pos++;
    var tok = ""; for (var i = start; i < pos; i++) tok += String.fromCharCode(b[i]);
    var num = parseFloat(tok);
    // integer? try "gen R" lookahead
    if (/^[+-]?\d+$/.test(tok)) {
      var save = pos;
      var p2 = this.skipWs(pos);
      var s2 = p2;
      while (p2 < b.length && b[p2] >= 0x30 && b[p2] <= 0x39) p2++;
      if (p2 > s2) {
        var gen = parseInt(this.sub(s2, p2), 10);
        var p3 = this.skipWs(p2);
        if (b[p3] === 0x52 && (p3 + 1 >= b.length || !isRegular(b[p3 + 1]))) { // 'R'
          return { value: new Ref(parseInt(tok, 10), gen), pos: p3 + 1 };
        }
      }
      pos = save;
    }
    return { value: num, pos: pos };
  };
  Lexer.prototype.sub = function (a, z) {
    var s = ""; for (var i = a; i < z; i++) s += String.fromCharCode(this.b[i]); return s;
  };
  Lexer.prototype.parseName = function (pos) {
    var b = this.b, out = "";
    while (pos < b.length && isRegular(b[pos])) {
      if (b[pos] === 0x23 && pos + 2 < b.length) {       // #XX hex escape
        var h = parseInt(String.fromCharCode(b[pos + 1], b[pos + 2]), 16);
        if (!isNaN(h)) { out += String.fromCharCode(h); pos += 3; continue; }
      }
      out += String.fromCharCode(b[pos]); pos++;
    }
    return { value: new Name(out), pos: pos };
  };
  Lexer.prototype.parseArray = function (pos) {
    var arr = [];
    for (;;) {
      pos = this.skipWs(pos);
      if (pos >= this.b.length) break;
      if (this.b[pos] === 0x5d) { pos++; break; }        // ]
      var r = this.parseValue(pos);
      if (r.value && r.value.__kw) break;                // safety
      arr.push(r.value); pos = r.pos;
    }
    return { value: arr, pos: pos };
  };
  Lexer.prototype.parseDict = function (pos) {
    var m = new Map();
    for (;;) {
      pos = this.skipWs(pos);
      if (pos + 1 < this.b.length && this.b[pos] === 0x3e && this.b[pos + 1] === 0x3e) { pos += 2; break; }
      if (pos >= this.b.length) break;
      if (this.b[pos] !== 0x2f) { pos++; continue; }     // expect a /Name key
      var kr = this.parseName(pos + 1);
      var vr = this.parseValue(kr.pos);
      m.set(kr.value.name, vr.value);
      pos = vr.pos;
    }
    return { value: m, pos: pos };
  };
  Lexer.prototype.parseLiteralString = function (pos) {
    var b = this.b, depth = 1, out = [];
    while (pos < b.length) {
      var c = b[pos++];
      if (c === 0x5c) {                                  // backslash escape
        var n = b[pos++];
        if (n === 0x6e) out.push(0x0a);
        else if (n === 0x72) out.push(0x0d);
        else if (n === 0x74) out.push(0x09);
        else if (n === 0x62) out.push(0x08);
        else if (n === 0x66) out.push(0x0c);
        else if (n === 0x28) out.push(0x28);
        else if (n === 0x29) out.push(0x29);
        else if (n === 0x5c) out.push(0x5c);
        else if (n >= 0x30 && n <= 0x37) {               // octal \ddd
          var o = n - 0x30, k = 0;
          while (k < 2 && b[pos] >= 0x30 && b[pos] <= 0x37) { o = o * 8 + (b[pos] - 0x30); pos++; k++; }
          out.push(o & 0xff);
        } else if (n === 0x0a) { /* line continuation */ }
        else if (n === 0x0d) { if (b[pos] === 0x0a) pos++; }
        else out.push(n);
      } else if (c === 0x28) { depth++; out.push(c); }
      else if (c === 0x29) { depth--; if (depth === 0) break; out.push(c); }
      else out.push(c);
    }
    return { value: new PStr(Uint8Array.from(out), false), pos: pos };
  };
  Lexer.prototype.parseHexString = function (pos) {
    var b = this.b, hex = "";
    while (pos < b.length && b[pos] !== 0x3e) {
      var c = b[pos++];
      if (!isWs(c)) hex += String.fromCharCode(c);
    }
    pos++; // skip >
    if (hex.length % 2) hex += "0";
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
    return { value: new PStr(out, true), pos: pos };
  };

  // ── Document reader ─────────────────────────────────────────────────────────
  function PDFDocument(bytes) {
    this.b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.lex = new Lexer(this.b);
    this.xref = new Map();      // objNum -> {type:'n', offset} | {type:'c', stmNum, idx}
    this.trailer = null;        // Map
    this.cache = new Map();     // objNum -> value (dict|array|PStream|...)
    this.objStmCache = new Map();
    this.encrypt = null;        // decryption context (set by setupDecryption)
  }

  PDFDocument.prototype.parse = function () {
    var so = this.findStartXref();
    var seen = {};
    var queue = [so];
    var trailers = [];
    while (queue.length) {
      var off = queue.shift();
      if (off == null || seen[off]) continue;
      seen[off] = true;
      var tr = this.readXrefAt(off);
      if (!tr) continue;
      trailers.push(tr);
      var prev = tr.get("Prev");
      var xrefStm = tr.get("XRefStm");
      if (typeof xrefStm === "number") queue.push(xrefStm);
      if (typeof prev === "number") queue.push(prev);
    }
    // Merge trailers: newest (first) wins for /Root,/Info,/ID,/Encrypt.
    this.trailer = new Map();
    for (var i = trailers.length - 1; i >= 0; i--) {
      trailers[i].forEach(function (v, k) { this.trailer.set(k, v); }, this);
    }
    if (!this.xref.size || !this.trailer.get("Root")) this.recoverByScan();
    return this;
  };

  PDFDocument.prototype.findStartXref = function () {
    var b = this.b, tail = Math.max(0, b.length - 2048);
    var s = ""; for (var i = b.length - 1; i >= tail; i--) s = String.fromCharCode(b[i]) + s;
    var m = s.lastIndexOf("startxref");
    if (m < 0) return null;
    var rest = s.slice(m + 9);
    var mm = rest.match(/\d+/);
    return mm ? parseInt(mm[0], 10) : null;
  };

  // Read either a classic xref table or an xref stream at `off`. Returns trailer Map.
  PDFDocument.prototype.readXrefAt = function (off) {
    var b = this.b;
    var p = this.lex.skipWs(off);
    if (b[p] === 0x78 && this.lex.sub(p, p + 4) === "xref") {
      return this.readClassicXref(p + 4);
    }
    // else: "N G obj <</Type/XRef ...>> stream"
    var obj = this.extractObjectAt(off);
    if (obj && isStream(obj.value)) return this.readXrefStream(obj.value);
    return null;
  };

  PDFDocument.prototype.readClassicXref = function (p) {
    var b = this.b, lex = this.lex;
    for (;;) {
      p = lex.skipWs(p);
      if (this.lex.sub(p, p + 7) === "trailer") { p += 7; break; }
      // subsection header: start count
      var s1 = p; while (b[p] >= 0x30 && b[p] <= 0x39) p++;
      if (p === s1) break;
      var start = parseInt(lex.sub(s1, p), 10);
      p = lex.skipWs(p);
      var s2 = p; while (b[p] >= 0x30 && b[p] <= 0x39) p++;
      var count = parseInt(lex.sub(s2, p), 10);
      p = lex.skipWs(p);
      for (var i = 0; i < count; i++) {
        // 20-byte entries, but be tolerant of spacing
        var s3 = p; while (b[p] >= 0x30 && b[p] <= 0x39) p++;
        var offset = parseInt(lex.sub(s3, p), 10);
        p = lex.skipWs(p);
        var s4 = p; while (b[p] >= 0x30 && b[p] <= 0x39) p++;
        var gen = parseInt(lex.sub(s4, p), 10);
        p = lex.skipWs(p);
        var t = b[p]; p++;                                // 'n' or 'f'
        var num = start + i;
        if (t === 0x6e && !this.xref.has(num)) this.xref.set(num, { type: "n", offset: offset, gen: gen });
        p = lex.skipWs(p);
      }
    }
    var tr = lex.parseValue(lex.skipWs(p));
    return isDict(tr.value) ? tr.value : new Map();
  };

  PDFDocument.prototype.readXrefStream = function (stm) {
    var dict = stm.dict;
    var data = this.decodeStream(stm);
    var W = (dict.get("W") || []).map(Number);
    var size = Number(dict.get("Size")) || 0;
    var index = dict.get("Index");
    var subsections = [];
    if (Array.isArray(index)) { for (var i = 0; i < index.length; i += 2) subsections.push([Number(index[i]), Number(index[i + 1])]); }
    else subsections.push([0, size]);
    var w0 = W[0], w1 = W[1], w2 = W[2], rw = w0 + w1 + w2, pos = 0;
    var read = function (n) { var v = 0; for (var k = 0; k < n; k++) v = v * 256 + data[pos++]; return v; };
    for (var s = 0; s < subsections.length; s++) {
      var objNum = subsections[s][0], cnt = subsections[s][1];
      for (var j = 0; j < cnt; j++) {
        if (pos + rw > data.length) break;
        var f0 = w0 ? read(w0) : 1;                      // default type 1
        var f1 = read(w1), f2 = w2 ? read(w2) : 0;
        var n2 = objNum + j;
        if (!this.xref.has(n2)) {
          if (f0 === 1) this.xref.set(n2, { type: "n", offset: f1, gen: f2 });
          else if (f0 === 2) this.xref.set(n2, { type: "c", stmNum: f1, idx: f2 });
        }
      }
    }
    return dict;
  };

  // Last-ditch: scan the whole file for "N G obj" to rebuild xref (damaged files).
  PDFDocument.prototype.recoverByScan = function () {
    var b = this.b, re = /(\d+)\s+(\d+)\s+obj\b/g, txt = this.lex.decoder ? null : null;
    var s = ""; // build a latin1 view lazily via TextDecoder for regex scan
    s = new TextDecoder("latin1").decode(b);
    var m;
    while ((m = re.exec(s))) {
      var num = parseInt(m[1], 10);
      this.xref.set(num, { type: "n", offset: m.index, gen: parseInt(m[2], 10) });
    }
    if (!this.trailer) this.trailer = new Map();
    if (!this.trailer.get("Root")) {
      // find a /Type /Catalog
      var cm = /\/Type\s*\/Catalog/.exec(s);
      if (cm) {
        var om = /(\d+)\s+(\d+)\s+obj/.exec(s.slice(0, cm.index).split("").reverse().join(""));
        // fallback: scan forward mapping — simpler: linear search
        for (var num2 of this.xref.keys()) {
          var v = this.getObject(num2);
          if (isDict(v) && v.get("Type") instanceof Name && v.get("Type").name === "Catalog") { this.trailer.set("Root", new Ref(num2, 0)); break; }
        }
      }
    }
  };

  // Extract "N G obj <value> [stream ... endstream] endobj" starting at file offset.
  PDFDocument.prototype.extractObjectAt = function (off) {
    var lex = this.lex, b = this.b;
    var p = lex.skipWs(off);
    // skip "N G obj"
    var s1 = p; while (b[p] >= 0x30 && b[p] <= 0x39) p++;
    p = lex.skipWs(p);
    while (b[p] >= 0x30 && b[p] <= 0x39) p++;
    p = lex.skipWs(p);
    if (lex.sub(p, p + 3) === "obj") p += 3;
    var vr = lex.parseValue(p);
    var value = vr.value; p = vr.pos;
    // stream?
    var after = lex.skipWs(p);
    if (lex.sub(after, after + 6) === "stream") {
      var sp = after + 6;
      if (b[sp] === 0x0d) sp++;
      if (b[sp] === 0x0a) sp++;
      var len = this.resolve(isDict(value) ? value.get("Length") : null);
      var raw;
      if (typeof len === "number" && len >= 0 && sp + len <= b.length) {
        raw = b.subarray(sp, sp + len);
        // sanity: endstream should follow (allow ws)
      } else {
        // find "endstream"
        var es = this.indexOf(b, "endstream", sp);
        var end = es < 0 ? b.length : es;
        // trim single EOL before endstream
        var e2 = end;
        if (b[e2 - 1] === 0x0a) e2--;
        if (b[e2 - 1] === 0x0d) e2--;
        raw = b.subarray(sp, e2);
      }
      value = new PStream(value, raw);
    }
    return { value: value };
  };

  PDFDocument.prototype.indexOf = function (b, str, from) {
    var target = []; for (var i = 0; i < str.length; i++) target.push(str.charCodeAt(i));
    outer: for (var p = from; p <= b.length - target.length; p++) {
      for (var j = 0; j < target.length; j++) if (b[p + j] !== target[j]) continue outer;
      return p;
    }
    return -1;
  };

  PDFDocument.prototype.getObject = function (num, gen) {
    if (this.cache.has(num)) return this.cache.get(num);
    var e = this.xref.get(num);
    if (!e) { this.cache.set(num, NULL); return NULL; }
    var val;
    if (e.type === "n") {
      var r = this.extractObjectAt(e.offset);
      val = r ? r.value : NULL;
      if (this.encrypt) val = this.decryptObject(val, num, e.gen || 0);
    } else if (e.type === "c") {
      val = this.getCompressed(num, e.stmNum, e.idx);
    } else val = NULL;
    this.cache.set(num, val);
    return val;
  };

  PDFDocument.prototype.getCompressed = function (num, stmNum, idx) {
    var od = this.objStmCache.get(stmNum);
    if (!od) {
      var stm = this.getObject(stmNum);
      if (!isStream(stm)) return NULL;
      var data = this.decodeStream(stm);
      var n = Number(stm.dict.get("N")) || 0;
      var first = Number(stm.dict.get("First")) || 0;
      var hdrLex = new Lexer(data), p = 0, offs = [];
      for (var i = 0; i < n; i++) {
        p = hdrLex.skipWs(p); var a = p; while (data[p] >= 0x30 && data[p] <= 0x39) p++;
        var onum = parseInt(hdrLex.sub(a, p), 10);
        p = hdrLex.skipWs(p); var c = p; while (data[p] >= 0x30 && data[p] <= 0x39) p++;
        var ooff = parseInt(hdrLex.sub(c, p), 10);
        offs.push({ num: onum, off: first + ooff });
      }
      od = { data: data, offs: offs, lex: new Lexer(data) };
      this.objStmCache.set(stmNum, od);
    }
    // find by idx or num
    var entry = od.offs[idx] && od.offs[idx].num === num ? od.offs[idx] : od.offs.find(function (o) { return o.num === num; });
    if (!entry) return NULL;
    return od.lex.parseValue(entry.off).value;
  };

  // resolve a value if it's a Ref
  PDFDocument.prototype.resolve = function (v) {
    var guard = 0;
    while (isRef(v) && guard++ < 100) v = this.getObject(v.num, v.gen);
    return v;
  };
  PDFDocument.prototype.dget = function (dict, key) { return this.resolve(dict.get(key)); };

  // Decode a stream's bytes applying /Filter (Flate only + passthrough).
  PDFDocument.prototype.decodeStream = function (stm) {
    var raw = stm.raw, dict = stm.dict;
    var filter = this.resolve(dict.get("Filter"));
    if (!filter) return raw;
    var filters = Array.isArray(filter) ? filter : [filter];
    var parms = this.resolve(dict.get("DecodeParms") || dict.get("DP"));
    var parmsArr = Array.isArray(parms) ? parms : [parms];
    var data = raw;
    for (var i = 0; i < filters.length; i++) {
      var f = this.resolve(filters[i]);
      var fn = isName(f) ? f.name : String(f);
      if (fn === "FlateDecode" || fn === "Fl") {
        data = inflate(data);
        var pm = this.resolve(parmsArr[i]);
        if (isDict(pm) && Number(pm.get("Predictor")) > 1) data = this.applyPredictor(data, pm);
      } else if (fn === "BrotliDecode") {
        // PDF Association extension: Brotli, DecodeParms exactly as Flate
        data = brotliDecode(data);
        var pmB = this.resolve(parmsArr[i]);
        if (isDict(pmB) && Number(pmB.get("Predictor")) > 1) data = this.applyPredictor(data, pmB);
      } else if (fn === "LZWDecode" || fn === "LZW") {
        var pmL = this.resolve(parmsArr[i]);
        var ec = 1;
        if (isDict(pmL) && pmL.has("EarlyChange")) ec = Number(pmL.get("EarlyChange")) ? 1 : 0;
        data = this.lzwDecode(data, ec);
        if (isDict(pmL) && Number(pmL.get("Predictor")) > 1) data = this.applyPredictor(data, pmL);
      } else if (fn === "ASCIIHexDecode" || fn === "AHx") {
        data = this.asciiHex(data);
      } else if (fn === "ASCII85Decode" || fn === "A85") {
        data = this.ascii85(data);
      } else if (fn === "RunLengthDecode" || fn === "RL") {
        data = this.runLength(data);
      } else if (fn === "Crypt") {
        // §7.4.10: decryption is applied before the filter chain runs, so a
        // /Crypt entry in the chain is an Identity passthrough here.
      } else {
        // Unsupported image filter (DCT/CCITT/JPX/JBIG2): leave as-is. Page ops
        // don't need to decode image content, only structure streams.
        return data;
      }
    }
    return data;
  };
  PDFDocument.prototype.asciiHex = function (data) {
    var hex = ""; for (var i = 0; i < data.length; i++) { var c = data[i]; if (c === 0x3e) break; if (!isWs(c)) hex += String.fromCharCode(c); }
    if (hex.length % 2) hex += "0";
    var out = new Uint8Array(hex.length / 2);
    for (var j = 0; j < out.length; j++) out[j] = parseInt(hex.substr(j * 2, 2), 16) || 0;
    return out;
  };
  // ASCII85Decode (§7.4.3): <~…~> framed, base-85, `z` = four zero bytes.
  PDFDocument.prototype.ascii85 = function (data) {
    var text = "";
    for (var i = 0; i < data.length; i++) text += String.fromCharCode(data[i]);
    text = text.replace(/^\s+/, "");
    if (text.substr(0, 2) === "<~") text = text.substring(2);
    var end = text.indexOf("~>");
    if (end !== -1) text = text.substring(0, end);
    var out = [], value = 0, count = 0;
    for (var k = 0; k < text.length; k++) {
      var ch = text[k];
      if (ch === "z") { if (count === 0) out.push(0, 0, 0, 0); continue; }
      var code = ch.charCodeAt(0);
      if (code < 33 || code > 117) continue; // skip whitespace/others
      value = value * 85 + (code - 33);
      count++;
      if (count === 5) { out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff); value = 0; count = 0; }
    }
    if (count > 0) {
      for (var j = count; j < 5; j++) value = value * 85 + 84;
      for (var m = 0; m < count - 1; m++) out.push((value >>> (24 - m * 8)) & 0xff);
    }
    return Uint8Array.from(out);
  };
  // RunLengthDecode (§7.4.5): length byte then literal run / repeat; 128 = EOD.
  PDFDocument.prototype.runLength = function (data) {
    var out = [];
    for (var i = 0; i < data.length;) {
      var len = data[i++] & 0xff;
      if (len === 128) break;
      if (len < 128) { var run = len + 1; for (var r = 0; r < run && i < data.length; r++, i++) out.push(data[i]); }
      else { var rep = 257 - len; var v = i < data.length ? data[i++] : 0; for (var q = 0; q < rep; q++) out.push(v); }
    }
    return Uint8Array.from(out);
  };
  // LZWDecode (§7.4.4) with variable code width + EarlyChange (default 1).
  PDFDocument.prototype.lzwDecode = function (data, earlyChange) {
    if (!data || data.length === 0) return new Uint8Array();
    if (earlyChange === undefined) earlyChange = 1;
    var CLEAR = 256, EOD = 257, MAX_BITS = 12;
    var codeSize = 9, nextCode = 258, bitBuffer = 0, bitLength = 0, bytePos = 0;
    var dict = [];
    function reset() { dict.length = 0; for (var i = 0; i < 256; i++) dict[i] = [i]; nextCode = 258; codeSize = 9; }
    function readCode() {
      while (bitLength < codeSize) { if (bytePos >= data.length) return -1; bitBuffer = (bitBuffer << 8) | data[bytePos++]; bitLength += 8; }
      var mask = (1 << codeSize) - 1, code = (bitBuffer >> (bitLength - codeSize)) & mask; bitLength -= codeSize; return code;
    }
    function append(base, value) { var res = base.slice(); res.push(value); return res; }
    var out = []; reset(); var prevCode = null;
    while (true) {
      var code = readCode();
      if (code === -1) break;
      if (code === CLEAR) { reset(); prevCode = null; continue; }
      if (code === EOD) break;
      var entry;
      if (dict[code]) entry = dict[code];
      else if (code === nextCode && prevCode !== null && dict[prevCode]) { var pe = dict[prevCode]; entry = append(pe, pe[0]); }
      else break;
      for (var e = 0; e < entry.length; e++) out.push(entry[e]);
      if (prevCode !== null && dict[prevCode]) {
        var pe2 = dict[prevCode];
        if (nextCode < (1 << MAX_BITS)) {
          dict[nextCode] = append(pe2, entry[0]); nextCode++;
          var threshold = (1 << codeSize) - (earlyChange ? 1 : 0);
          if (nextCode === threshold && codeSize < MAX_BITS) codeSize++;
        }
      }
      prevCode = code;
    }
    return Uint8Array.from(out);
  };
  PDFDocument.prototype.applyPredictor = function (data, pm) {
    var predictor = Number(pm.get("Predictor")) || 1;
    if (predictor < 2) return data;
    var colors = Number(pm.get("Colors")) || 1;
    var bpc = Number(pm.get("BitsPerComponent")) || 8;
    var columns = Number(pm.get("Columns")) || 1;
    var bpp = Math.ceil(colors * bpc / 8);
    var rowLen = Math.ceil(colors * bpc * columns / 8);
    if (predictor === 2) {
      // TIFF Predictor 2 (§7.4.4.4): horizontal differencing, sample += sample
      // to the left (one pixel = `colors` components). Implemented for 8-bit
      // components (the common structure-stream case).
      if (bpc !== 8) return data;
      var out2 = data.slice ? data.slice() : Uint8Array.from(data);
      var rows = Math.floor(out2.length / rowLen);
      for (var row = 0; row < rows; row++) {
        var base = row * rowLen;
        for (var x = colors; x < rowLen; x++) out2[base + x] = (out2[base + x] + out2[base + x - colors]) & 0xff;
      }
      return out2;
    }
    // PNG predictors: each row prefixed with a filter-type byte
    var out = [], prev = new Uint8Array(rowLen), pos = 0;
    while (pos + 1 + rowLen <= data.length + 0) {
      if (pos >= data.length) break;
      var ft = data[pos++];
      var row = new Uint8Array(rowLen);
      for (var i = 0; i < rowLen; i++) row[i] = data[pos + i] || 0;
      pos += rowLen;
      for (var x = 0; x < rowLen; x++) {
        var a = x >= bpp ? row[x - bpp] : 0, bb = prev[x], cc = x >= bpp ? prev[x - bpp] : 0, r = row[x];
        var val;
        if (ft === 0) val = r;
        else if (ft === 1) val = r + a;
        else if (ft === 2) val = r + bb;
        else if (ft === 3) val = r + ((a + bb) >> 1);
        else if (ft === 4) { var pp = a + bb - cc, pa = Math.abs(pp - a), pbb = Math.abs(pp - bb), pcc = Math.abs(pp - cc); val = r + (pa <= pbb && pa <= pcc ? a : pbb <= pcc ? bb : cc); }
        else val = r;
        row[x] = val & 0xff;
      }
      for (var k = 0; k < rowLen; k++) out.push(row[k]);
      prev = row;
    }
    return Uint8Array.from(out);
  };

  // Placeholder decrypt hooks (filled in by the encryption section).
  PDFDocument.prototype.decryptObject = function (v) { return v; };

  // ── Number tree (§7.9.7) ────────────────────────────────────────────────────
  // Generic /Nums + /Kids + /Limits walker mirroring the name-tree walk used for
  // /EmbeddedFiles. Calls cb(key, value) for every integer-keyed leaf entry in
  // ascending key order. Returns an array of [key, value] pairs.
  PDFDocument.prototype.walkNumberTree = function (node, cb) {
    var self = this, out = [], seen = new Set();
    (function walk(n, depth) {
      if (depth > 60) return;
      var ref = isRef(n) ? (n.num + " " + (n.gen || 0)) : null;
      if (ref) { if (seen.has(ref)) return; seen.add(ref); }
      var d = self.resolve(n);
      if (!isDict(d)) return;
      var nums = self.resolve(d.get("Nums"));
      if (Array.isArray(nums)) {
        for (var i = 0; i + 1 < nums.length; i += 2) {
          var key = Number(self.resolve(nums[i]));
          var val = self.resolve(nums[i + 1]);
          out.push([key, val]);
          if (cb) cb(key, val);
        }
      }
      var kids = self.resolve(d.get("Kids"));
      if (Array.isArray(kids)) for (var k = 0; k < kids.length; k++) walk(kids[k], depth + 1);
    })(node, 0);
    out.sort(function (a, b) { return a[0] - b[0]; });
    return out;
  };

  // /PageLabels (§12.4.2) is a number tree keyed by page index → label dict
  // (/S style, /P prefix, /St start). Demonstrates the number-tree walker.
  PDFDocument.prototype.readPageLabels = function () {
    var root = this.resolve(this.trailer.get("Root"));
    if (!isDict(root) || !root.has("PageLabels")) return null;
    var entries = this.walkNumberTree(root.get("PageLabels"));
    var self = this;
    return entries.map(function (e) {
      var d = self.resolve(e[1]);
      var rec = { page: e[0] };
      if (isDict(d)) {
        var s = d.get("S"); if (isName(s)) rec.style = s.name;
        var pfx = d.get("P"); if (pfx instanceof PStr) rec.prefix = String.fromCharCode.apply(null, Array.from(pfx.bytes));
        if (d.has("St")) rec.start = Number(self.resolve(d.get("St")));
      }
      return rec;
    });
  };

  // ── Extensions dictionary (§7.12) ───────────────────────────────────────────
  // Read catalog /Extensions → per-developer-prefix sub-dicts carrying
  // /BaseVersion and /ExtensionLevel (and optionally /ExtensionRevision,
  // /URL for PDF 2.0). Surfaced so the version-extension info is parsed rather
  // than ignored; it already survives opaquely on save (writer reachability).
  PDFDocument.prototype.readExtensions = function () {
    var root = this.resolve(this.trailer.get("Root"));
    if (!isDict(root) || !root.has("Extensions")) return null;
    var ext = this.resolve(root.get("Extensions"));
    if (!isDict(ext)) return null;
    var self = this, out = {};
    ext.forEach(function (v, prefix) {
      var arr = self.resolve(v);
      // An extension entry may be a single dict or an array of dicts (PDF 2.0).
      var dicts = Array.isArray(arr) ? arr : [arr];
      out[prefix] = dicts.map(function (dv) {
        var d = self.resolve(dv);
        if (!isDict(d)) return null;
        var rec = {};
        var bv = d.get("BaseVersion"); if (isName(bv)) rec.baseVersion = bv.name; else if (bv != null) rec.baseVersion = String(bv);
        if (d.has("ExtensionLevel")) rec.extensionLevel = Number(self.resolve(d.get("ExtensionLevel")));
        if (d.has("ExtensionRevision")) { var er = self.resolve(d.get("ExtensionRevision")); rec.extensionRevision = er instanceof PStr ? String.fromCharCode.apply(null, Array.from(er.bytes)) : er; }
        if (d.has("URL")) { var u = self.resolve(d.get("URL")); rec.url = u instanceof PStr ? String.fromCharCode.apply(null, Array.from(u.bytes)) : u; }
        return rec;
      }).filter(Boolean);
    });
    return out;
  };

  // Ordered list of pages with resolved inherited attributes. Each entry:
  // { ref: Ref to the page, inherited: {MediaBox,CropBox,Resources,Rotate} }.
  PDFDocument.prototype.collectPages = function () {
    var root = this.resolve(this.trailer.get("Root"));
    if (!isDict(root)) throw new Error("no /Root catalog");
    var pagesRef = root.get("Pages");
    var out = [], self = this, seen = new Set();
    var INHERIT = ["MediaBox", "CropBox", "Resources", "Rotate"];
    (function walk(node, inh, depth) {
      if (depth > 60) return;
      var ref = isRef(node) ? node : null;
      if (ref) { var k = ref.num + " " + (ref.gen || 0); if (seen.has(k)) return; seen.add(k); }
      var d = self.resolve(node);
      if (!isDict(d)) return;
      var merged = {};
      INHERIT.forEach(function (a) { merged[a] = d.has(a) ? d.get(a) : inh[a]; });
      var t = d.get("Type");
      var tn = isName(t) ? t.name : null;
      var kids = self.resolve(d.get("Kids"));
      if (tn === "Page" || (!Array.isArray(kids) && d.has("Contents")) || (!Array.isArray(kids) && tn !== "Pages")) {
        out.push({ ref: ref || node, inherited: merged });
        return;
      }
      (kids || []).forEach(function (kid) { walk(kid, merged, depth + 1); });
    })(pagesRef, {}, 0);
    return out;
  };

  // ── Object-graph copy (renumber into a Writer) ──────────────────────────────
  // Copies a value from srcDoc into the writer, remapping every indirect ref.
  // refMap: "num gen" -> new Ref (per source doc). Refs to /Page or /Pages nodes
  // are NOT followed unless already pre-registered in refMap — this prevents a
  // page's link/dest to another page from dragging that whole page (and its
  // images) into the output; such off-page dests become null (harmless).
  function copyValue(srcDoc, v, writer, refMap) {
    if (isRef(v)) return copyRef(srcDoc, v, writer, refMap);
    if (Array.isArray(v)) { var a = new Array(v.length); for (var i = 0; i < v.length; i++) a[i] = copyValue(srcDoc, v[i], writer, refMap); return a; }
    if (isStream(v)) {
      var sd = copyValue(srcDoc, v.dict, writer, refMap);
      sd.set("Length", v.raw.length);
      return new PStream(sd, v.raw);
    }
    if (isDict(v)) { var m = new Map(); v.forEach(function (val, k) { m.set(k, copyValue(srcDoc, val, writer, refMap)); }); return m; }
    return v; // number, boolean, Name, PStr, NULL
  }
  function copyRef(srcDoc, ref, writer, refMap) {
    var key = ref.num + " " + (ref.gen || 0);
    if (refMap.has(key)) return refMap.get(key);
    var target = srcDoc.getObject(ref.num, ref.gen);
    if (isDict(target) || isStream(target)) {
      var d = isStream(target) ? target.dict : target;
      var t = d.get("Type");
      var tn = isName(t) ? t.name : null;
      if (tn === "Pages" || tn === "Page") return NULL; // don't drag other pages
    }
    var newNum = writer.alloc();
    var newRef = new Ref(newNum, 0);
    refMap.set(key, newRef);
    writer.put(newNum, copyValue(srcDoc, target, writer, refMap));
    return newRef;
  }

  // ── Writer / serializer ─────────────────────────────────────────────────────
  function Writer() { this.nextNum = 1; this.objs = new Map(); /* num -> value */ }
  Writer.prototype.alloc = function () { return this.nextNum++; };
  Writer.prototype.put = function (num, value) { this.objs.set(num, value); };
  Writer.prototype.add = function (value) { var n = this.alloc(); this.put(n, value); return new Ref(n, 0); };

  function latin1(str) { var u = new Uint8Array(str.length); for (var i = 0; i < str.length; i++) u[i] = str.charCodeAt(i) & 0xff; return u; }
  function fmtNum(n) {
    if (Number.isInteger(n)) return String(n);
    var s = n.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
    return s;
  }
  function nameEsc(n) {
    var out = "/";
    for (var i = 0; i < n.length; i++) {
      var c = n.charCodeAt(i);
      if (c < 0x21 || c > 0x7e || c === 0x23 || c === 0x2f || c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x25)
        out += "#" + (c < 16 ? "0" : "") + c.toString(16);
      else out += n[i];
    }
    return out;
  }
  function litStr(bytes) {
    var out = "(";
    for (var i = 0; i < bytes.length; i++) {
      var c = bytes[i];
      if (c === 0x28 || c === 0x29 || c === 0x5c) out += "\\" + String.fromCharCode(c);
      else if (c === 0x0a) out += "\\n";
      else if (c === 0x0d) out += "\\r";
      else if (c === 0x09) out += "\\t";
      else if (c < 0x20 || c > 0x7e) out += "\\" + ("00" + c.toString(8)).slice(-3);
      else out += String.fromCharCode(c);
    }
    return out + ")";
  }
  function hexStr(bytes) { var s = "<"; for (var i = 0; i < bytes.length; i++) s += ("0" + bytes[i].toString(16)).slice(-2); return s + ">"; }

  // Serialize a value to an array of chunks (strings or Uint8Array).
  function serVal(v, chunks) {
    if (v === NULL || v == null) { chunks.push("null"); return; }
    if (typeof v === "number") { chunks.push(fmtNum(v)); return; }
    if (typeof v === "boolean") { chunks.push(v ? "true" : "false"); return; }
    if (v instanceof Name) { chunks.push(nameEsc(v.name)); return; }
    if (v instanceof Ref) { chunks.push(v.num + " " + (v.gen || 0) + " R"); return; }
    if (v instanceof PStr) { chunks.push(v.hex ? hexStr(v.bytes) : litStr(v.bytes)); return; }
    if (Array.isArray(v)) { chunks.push("["); for (var i = 0; i < v.length; i++) { if (i) chunks.push(" "); serVal(v[i], chunks); } chunks.push("]"); return; }
    if (v instanceof PStream) { serDict(v.dict, chunks); chunks.push("\nstream\n"); chunks.push(v.raw); chunks.push("\nendstream"); return; }
    if (v instanceof Map) { serDict(v, chunks); return; }
    chunks.push("null");
  }
  function serDict(m, chunks) {
    chunks.push("<<");
    m.forEach(function (val, k) { chunks.push(nameEsc(k) + " "); serVal(val, chunks); chunks.push(" "); });
    chunks.push(">>");
  }

  Writer.prototype.build = function (rootRef, infoRef) {
    var chunks = [], len = 0;
    var push = function (c) { var u = typeof c === "string" ? latin1(c) : c; chunks.push(u); len += u.length; };
    push("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
    var nums = Array.from(this.objs.keys()).sort(function (a, b) { return a - b; });
    var offsets = new Map();
    for (var i = 0; i < nums.length; i++) {
      var num = nums[i];
      offsets.set(num, len);
      push(num + " 0 obj\n");
      var vc = [];
      serVal(this.objs.get(num), vc);
      for (var j = 0; j < vc.length; j++) push(vc[j]);
      push("\nendobj\n");
    }
    var xrefOff = len;
    var maxNum = nums.length ? nums[nums.length - 1] : 0;
    var size = maxNum + 1;
    push("xref\n0 " + size + "\n");
    push("0000000000 65535 f \n");
    for (var n = 1; n < size; n++) {
      if (offsets.has(n)) push(("0000000000" + offsets.get(n)).slice(-10) + " 00000 n \n");
      else push("0000000000 65535 f \n");
    }
    var trailer = new Map();
    trailer.set("Size", size);
    trailer.set("Root", rootRef);
    if (infoRef) trailer.set("Info", infoRef);
    if (this._id) trailer.set("ID", this._id);
    if (this._encrypt) trailer.set("Encrypt", this._encrypt);
    var tc = ["trailer\n"]; serDict(trailer, tc); tc.push("\nstartxref\n" + xrefOff + "\n%%EOF\n");
    for (var t = 0; t < tc.length; t++) push(tc[t]);
    var out = new Uint8Array(len), o = 0;
    for (var c = 0; c < chunks.length; c++) { out.set(chunks[c], o); o += chunks[c].length; }
    return out;
  };

  // Large-output serializer. It emits the same classic-xref PDF as build(), but
  // keeps only an 8 MiB staging buffer instead of retaining every serialized
  // chunk and then allocating a second file-sized Uint8Array.
  Writer.prototype.writeTo = async function (writable, rootRef, infoRef) {
    var buffer = new Uint8Array(8 * 1024 * 1024), used = 0, len = 0;
    async function flush() {
      if (!used) return;
      await writable.write(buffer.slice(0, used));
      used = 0;
    }
    async function push(value) {
      var bytes = typeof value === "string" ? latin1(value) : value;
      len += bytes.length;
      var offset = 0;
      while (offset < bytes.length) {
        if (!used && bytes.length - offset >= buffer.length) {
          var end = Math.min(bytes.length, offset + buffer.length);
          await writable.write(bytes.subarray(offset, end));
          offset = end;
          continue;
        }
        var take = Math.min(buffer.length - used, bytes.length - offset);
        buffer.set(bytes.subarray(offset, offset + take), used);
        used += take;
        offset += take;
        if (used === buffer.length) await flush();
      }
    }

    await push("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
    var nums = Array.from(this.objs.keys()).sort(function (a, b) { return a - b; });
    var offsets = new Map();
    for (var i = 0; i < nums.length; i++) {
      var num = nums[i];
      offsets.set(num, len);
      await push(num + " 0 obj\n");
      var valueChunks = [];
      serVal(this.objs.get(num), valueChunks);
      for (var j = 0; j < valueChunks.length; j++) await push(valueChunks[j]);
      await push("\nendobj\n");
      // Give the worker event loop a regular breath on very large object graphs.
      if ((i & 1023) === 1023) await new Promise(function (resolve) { setTimeout(resolve, 0); });
    }
    var xrefOff = len;
    var maxNum = nums.length ? nums[nums.length - 1] : 0;
    var size = maxNum + 1;
    await push("xref\n0 " + size + "\n");
    await push("0000000000 65535 f \n");
    for (var n = 1; n < size; n++) {
      await push(offsets.has(n)
        ? ("0000000000" + offsets.get(n)).slice(-10) + " 00000 n \n"
        : "0000000000 65535 f \n");
    }
    var trailer = new Map();
    trailer.set("Size", size);
    trailer.set("Root", rootRef);
    if (infoRef) trailer.set("Info", infoRef);
    if (this._id) trailer.set("ID", this._id);
    if (this._encrypt) trailer.set("Encrypt", this._encrypt);
    var trailerChunks = ["trailer\n"];
    serDict(trailer, trailerChunks);
    trailerChunks.push("\nstartxref\n" + xrefOff + "\n%%EOF\n");
    for (var t = 0; t < trailerChunks.length; t++) await push(trailerChunks[t]);
    await flush();
    return len;
  };

  // ── Build with an ISO/TS 32004 Standalone PDF MAC token ─────────────────────
  // Writes the file with a trailer /AuthCode dictionary containing a pre-allocated
  // /MAC <hex> gap, then computes the CMS token over the ByteRange (whole file
  // minus the MAC value bytes) and patches it in place. fileKey is the AESV3 file
  // encryption key; kdfSalt is the 32-byte /KDFSalt already written on /Encrypt.
  Writer.prototype.buildWithMac = async function (rootRef, infoRef, fileKey, kdfSalt) {
    var mac = (typeof window !== "undefined" && window.__pdfMac) ||
              (typeof globalThis !== "undefined" && globalThis.__pdfMac);
    if (!mac) throw new Error("pdf-mac.js (__pdfMac) not loaded — cannot embed PDF MAC");
    var tokenLen = await mac.tokenByteLength();     // fixed byte length of the DER token
    var hexLen = tokenLen * 2;                       // hex chars between < and >
    var placeholderHex = new Array(hexLen + 1).join("0");

    var chunks = [], len = 0;
    var push = function (c) { var u = typeof c === "string" ? latin1(c) : c; chunks.push(u); len += u.length; };
    push("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
    var nums = Array.from(this.objs.keys()).sort(function (a, b) { return a - b; });
    var offsets = new Map();
    for (var i = 0; i < nums.length; i++) {
      var num = nums[i];
      offsets.set(num, len);
      push(num + " 0 obj\n");
      var vc = [];
      serVal(this.objs.get(num), vc);
      for (var j = 0; j < vc.length; j++) push(vc[j]);
      push("\nendobj\n");
    }
    var xrefOff = len;
    var maxNum = nums.length ? nums[nums.length - 1] : 0;
    var size = maxNum + 1;
    push("xref\n0 " + size + "\n");
    push("0000000000 65535 f \n");
    for (var n = 1; n < size; n++) {
      if (offsets.has(n)) push(("0000000000" + offsets.get(n)).slice(-10) + " 00000 n \n");
      else push("0000000000 65535 f \n");
    }
    // Trailer with a hand-serialized AuthCode so we control the exact byte layout
    // and the MAC gap position. ByteRange numbers are written padded to a fixed
    // width so patching them never shifts later offsets.
    var trailer = new Map();
    trailer.set("Size", size);
    trailer.set("Root", rootRef);
    if (infoRef) trailer.set("Info", infoRef);
    if (this._id) trailer.set("ID", this._id);
    if (this._encrypt) trailer.set("Encrypt", this._encrypt);
    var tc = ["trailer\n<<"];
    trailer.forEach(function (val, k) { tc.push(nameEsc(k) + " "); var vv = []; serVal(val, vv); for (var q = 0; q < vv.length; q++) tc.push(vv[q]); tc.push(" "); });
    // AuthCode dictionary. Fixed-width (10-digit) ByteRange integers.
    var W = 10;
    var pad = function (x) { return ("0000000000" + x).slice(-W); };
    tc.push("/AuthCode <<");
    tc.push("/MACLocation /Standalone");
    tc.push("/ByteRange [ ");             // placeholder, patched below
    var brChunkIndex = tc.length;         // index of the byterange-values chunk
    tc.push(pad(0) + " " + pad(0) + " " + pad(0) + " " + pad(0));
    tc.push(" ] ");
    tc.push("/MAC <");
    var macChunkIndex = tc.length;        // index of the placeholder-hex chunk
    tc.push(placeholderHex);
    tc.push(">");
    tc.push(" >>");
    tc.push(">>\nstartxref\n" + xrefOff + "\n%%EOF\n");
    for (var t = 0; t < tc.length; t++) push(tc[t]);

    var out = new Uint8Array(len), o = 0;
    // Track byte offset of the MAC-hex chunk and the byterange chunk while flattening.
    var macHexOffset = -1, brOffset = -1, runOff = 0;
    var headerChunks = 2 /* %PDF + comment merged? no, single push */;
    // Recompute offsets precisely by re-walking chunks in push order.
    var flatOff = 0, chunkOffsets = [];
    for (var c2 = 0; c2 < chunks.length; c2++) { chunkOffsets.push(flatOff); flatOff += chunks[c2].length; }
    for (var c = 0; c < chunks.length; c++) { out.set(chunks[c], o); o += chunks[c].length; }

    // The trailer chunks were pushed AFTER the fixed prefix chunks. Their absolute
    // offset = chunkOffsets[prefixChunkCount + index_within_tc]. Count prefix chunks:
    // every push() before the trailer loop created exactly one chunk.
    var prefixChunkCount = chunks.length - tc.length;
    macHexOffset = chunkOffsets[prefixChunkCount + macChunkIndex];
    brOffset = chunkOffsets[prefixChunkCount + brChunkIndex];

    // ByteRange: [0, L1, S, L2] where [L1..S) is exactly the hex gap between < and >.
    var L1 = macHexOffset;                 // bytes before the hex value
    var S = macHexOffset + hexLen;         // first byte after the hex value (the '>')
    var L2 = len - S;                      // remaining bytes to EOF
    // Patch ByteRange numbers in place (same widths → no offset shift).
    var brStr = pad(0) + " " + pad(L1) + " " + pad(S) + " " + pad(L2);
    var brBytes = latin1(brStr);
    out.set(brBytes, brOffset);

    // Digest the covered bytes and compute the token.
    var covered = mac.byteRangeBytes(out, [0, L1, S, L2]);
    var res = await mac.computeToken({ fileKey: fileKey, kdfSalt: kdfSalt, byteRangeBytes: covered });
    if (res.token.length !== tokenLen) throw new Error("MAC token length drift: " + res.token.length + " != " + tokenLen);
    var tokenHex = mac._bytes.toHex(res.token);   // lowercase hex, length hexLen
    out.set(latin1(tokenHex), macHexOffset);
    return out;
  };

  // ── Assemble a PDF from an ordered list of {doc, pageIndex} ─────────────────
  function assemble(pageSpecs) {
    if (!pageSpecs.length) throw new Error("no pages selected");
    var writer = new Writer();
    var catalogNum = writer.alloc();
    var pagesNum = writer.alloc();
    var perDoc = new Map();
    var refMapFor = function (doc) { var r = perDoc.get(doc); if (!r) { r = new Map(); perDoc.set(doc, r); } return r; };
    // Pre-reserve each selected page's new number so cross-page links resolve.
    var specs = pageSpecs.map(function (s) {
      var pages = s.doc.__pages || (s.doc.__pages = s.doc.collectPages());
      var pinfo = pages[s.pageIndex];
      if (!pinfo) throw new Error("page index out of range: " + s.pageIndex);
      var ref = pinfo.ref;
      var refMap = refMapFor(s.doc);
      var num = writer.alloc();
      refMap.set(ref.num + " " + (ref.gen || 0), new Ref(num, 0));
      return { doc: s.doc, ref: ref, inherited: pinfo.inherited, num: num, refMap: refMap };
    });
    var kids = [];
    specs.forEach(function (sp) {
      var pageObj = sp.doc.getObject(sp.ref.num, sp.ref.gen);
      var nd = new Map();
      if (isDict(pageObj)) {
        pageObj.forEach(function (val, k) {
          if (k === "Parent") return;
          nd.set(k, copyValue(sp.doc, val, writer, sp.refMap));
        });
      }
      ["MediaBox", "CropBox", "Resources", "Rotate"].forEach(function (k) {
        if (!nd.has(k) && sp.inherited[k] != null) nd.set(k, copyValue(sp.doc, sp.inherited[k], writer, sp.refMap));
      });
      nd.set("Type", new Name("Page"));
      nd.set("Parent", new Ref(pagesNum, 0));
      writer.put(sp.num, nd);
      kids.push(new Ref(sp.num, 0));
    });
    var pagesDict = new Map();
    pagesDict.set("Type", new Name("Pages"));
    pagesDict.set("Kids", kids);
    pagesDict.set("Count", kids.length);
    writer.put(pagesNum, pagesDict);
    var cat = new Map();
    cat.set("Type", new Name("Catalog"));
    cat.set("Pages", new Ref(pagesNum, 0));
    writer.put(catalogNum, cat);
    return { writer: writer, rootRef: new Ref(catalogNum, 0) };
  }

  function toDoc(bytes) { return new PDFDocument(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0)).parse(); }

  // Page trees are frequently stored in object streams.  For encrypted PDFs
  // those streams must be decrypted before FlateDecode; attempting to inspect
  // them first produces the misleading "invalid zlib data" error.  Most PDFs
  // that only restrict printing/copying use an empty user password, so make the
  // public page-operation path transparently unlock those documents.  A real
  // open password still rejects with "wrong password" so UI callers can prompt.
  async function toReadyDoc(bytes, password) {
    var doc = toDoc(bytes);
    if (doc.trailer && doc.trailer.get("Encrypt") != null) {
      await doc.setupDecryption(password || "");
    }
    return doc;
  }

  async function getPageCount(bytes) { return (await toReadyDoc(bytes, "")).collectPages().length; }

  function isEncrypted(bytes) {
    var doc = toDoc(bytes);
    return !!(doc.trailer && doc.trailer.get("Encrypt") != null);
  }

  // Ordered [objNum, gen] list of pages + the catalog ref — the shape the app's
  // page-organizer (rotation patch) and fonts-analysis consume from qpdf.
  async function pageOrder(bytes) {
    var profileStart = typeof performance !== "undefined" ? performance.now() : 0;
    var doc = await toReadyDoc(bytes, "");
    var parsedAt = typeof performance !== "undefined" ? performance.now() : profileStart;
    var pages = doc.collectPages();
    var pagesAt = typeof performance !== "undefined" ? performance.now() : parsedAt;
    var pageBoxes = new Float64Array(pages.length * 4);
    var pageRotations = new Int16Array(pages.length);
    for (var pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      var inherited = pages[pageIndex].inherited || {};
      var box = doc.resolve(inherited.CropBox || inherited.MediaBox);
      if (!Array.isArray(box) || box.length < 4) box = [0, 0, 612, 792];
      for (var boxIndex = 0; boxIndex < 4; boxIndex++) {
        var coordinate = Number(doc.resolve(box[boxIndex]));
        pageBoxes[pageIndex * 4 + boxIndex] = Number.isFinite(coordinate)
          ? coordinate
          : (boxIndex < 2 ? 0 : (boxIndex === 2 ? 612 : 792));
      }
      var rotation = Number(doc.resolve(inherited.Rotate)) || 0;
      pageRotations[pageIndex] = ((rotation % 360) + 360) % 360;
    }
    var root = doc.trailer.get("Root");
    var maxObjectNumber = 0;
    doc.xref.forEach(function (_, num) {
      if (Number.isFinite(Number(num)) && Number(num) > maxObjectNumber) maxObjectNumber = Number(num);
    });
    var xrefTypes = new Uint8Array(maxObjectNumber + 1);
    var xrefA = new Int32Array(maxObjectNumber + 1);
    var xrefB = new Int32Array(maxObjectNumber + 1);
    doc.xref.forEach(function (entry, num) {
      if (!entry || !Number.isFinite(Number(num))) return;
      num = Number(num);
      if (entry.type === "n") {
        xrefTypes[num] = 1;
        xrefA[num] = Number(entry.offset) || 0;
        xrefB[num] = Number(entry.gen) || 0;
      } else if (entry.type === "c") {
        xrefTypes[num] = 2;
        xrefA[num] = Number(entry.stmNum) || 0;
        xrefB[num] = Number(entry.idx) || 0;
      }
    });
    var xrefAt = typeof performance !== "undefined" ? performance.now() : pagesAt;
    return { keypdf: {
      pageOrder: pages.map(function (p) { return [p.ref.num, p.ref.gen || 0]; }),
      pageBoxes: pageBoxes,
      pageRotations: pageRotations,
      root: isRef(root) ? [root.num, root.gen || 0] : null,
      xrefTypes: xrefTypes,
      xrefA: xrefA,
      xrefB: xrefB,
      xrefCount: doc.xref.size,
      profile: {
        parseMs: parsedAt - profileStart,
        pagesMs: pagesAt - parsedAt,
        xrefMs: xrefAt - pagesAt
      }
    } };
  }

  async function mergePdfs(a, b) {
    var docs = await Promise.all([toReadyDoc(a, ""), toReadyDoc(b, "")]);
    var da = docs[0], db = docs[1];
    var specs = [];
    da.collectPages().forEach(function (_, i) { specs.push({ doc: da, pageIndex: i }); });
    db.collectPages().forEach(function (_, i) { specs.push({ doc: db, pageIndex: i }); });
    var built = assemble(specs);
    return built.writer.build(built.rootRef);
  }

  async function mergePdfsToFile(a, b, handle) {
    if (!handle || typeof handle.createWritable !== "function") throw new Error("output handle unavailable");
    var docs = await Promise.all([toReadyDoc(a, ""), toReadyDoc(b, "")]);
    var da = docs[0], db = docs[1], specs = [];
    da.collectPages().forEach(function (_, i) { specs.push({ doc: da, pageIndex: i }); });
    db.collectPages().forEach(function (_, i) { specs.push({ doc: db, pageIndex: i }); });
    var built = assemble(specs);
    var writable = await handle.createWritable();
    try {
      var size = await built.writer.writeTo(writable, built.rootRef);
      await writable.close();
      return { saved: true, size: size };
    } catch (error) {
      try { await writable.abort(); } catch (_) {}
      throw error;
    }
  }

  async function buildCustomPdf(sources, plan) {
    var docs = await Promise.all((sources || []).map(function (source) {
      return toReadyDoc(source, "");
    }));
    var specs = (plan || []).map(function (item) {
      return { doc: docs[Number(item.pdfIndex) || 0], pageIndex: Number(item.pageNumber) || 0 };
    });
    var built = assemble(specs);
    return built.writer.build(built.rootRef);
  }

  // ── Encryption: AES-256, V5/R6 (ISO 32000-2 §7.6.4) via WebCrypto ───────────
  function webcrypto() { var c = (typeof globalThis !== "undefined" && globalThis.crypto) || (typeof window !== "undefined" && window.crypto); if (!c || !c.subtle) throw new Error("WebCrypto unavailable"); return c; }
  function randomBytes(n) { var u = new Uint8Array(n); webcrypto().getRandomValues(u); return u; }
  function utf8(s) { return new TextEncoder().encode(String(s == null ? "" : s)); }
  function concatU8() { var t = 0, i; for (i = 0; i < arguments.length; i++) t += arguments[i] ? arguments[i].length : 0; var o = new Uint8Array(t), p = 0; for (i = 0; i < arguments.length; i++) { if (arguments[i]) { o.set(arguments[i], p); p += arguments[i].length; } } return o; }
  var ZERO16 = new Uint8Array(16);
  async function sha(algo, data) { return new Uint8Array(await webcrypto().subtle.digest(algo, data)); }
  async function aesCbcEncrypt(keyBytes, iv, data) {
    var key = await webcrypto().subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["encrypt"]);
    return new Uint8Array(await webcrypto().subtle.encrypt({ name: "AES-CBC", iv: iv }, key, data));
  }
  // No-padding CBC via WebCrypto: PKCS7 output of a block-multiple input is the
  // no-pad ciphertext followed by ONE extra pad block — drop it.
  async function aesCbcNoPad(keyBytes, iv, data) { var ct = await aesCbcEncrypt(keyBytes, iv, data); return ct.slice(0, data.length); }

  // Algorithm 2.B — the R6 "hardened" hash.
  async function hash2B(pw, salt, udata) {
    var input = concatU8(pw, salt, udata || new Uint8Array(0));
    var K = await sha("SHA-256", input);
    var round = 0;
    for (;;) {
      var seq = concatU8(pw, K, udata || new Uint8Array(0));
      var K1 = new Uint8Array(seq.length * 64);
      for (var i = 0; i < 64; i++) K1.set(seq, i * seq.length);
      var E = await aesCbcNoPad(K.slice(0, 16), K.slice(16, 32), K1);
      var mod = 0; for (var j = 0; j < 16; j++) mod += E[j]; mod %= 3;
      K = await sha(mod === 0 ? "SHA-256" : mod === 1 ? "SHA-384" : "SHA-512", E);
      round++;
      if (round >= 64 && E[E.length - 1] <= round - 32) break;
    }
    return K.slice(0, 32);
  }

  async function buildEncryptDict(FEK, userPw, ownerPw, macOpts) {
    var upw = utf8(userPw), opw = utf8(ownerPw);
    var uVS = randomBytes(8), uKS = randomBytes(8);
    var U = concatU8(await hash2B(upw, uVS, null), uVS, uKS);   // 48
    var UE = await aesCbcNoPad(await hash2B(upw, uKS, null), ZERO16, FEK); // 32
    var oVS = randomBytes(8), oKS = randomBytes(8);
    var O = concatU8(await hash2B(opw, oVS, U), oVS, oKS);      // 48
    var OE = await aesCbcNoPad(await hash2B(opw, oKS, U), ZERO16, FEK);    // 32
    // P: all permissions allowed. When a PDF MAC is embedded and the producer wants
    // to signal "MAC required in all revisions", bit 13 is cleared (ISO/TS 32004 §5.1).
    var P = -4;                                                 // all permissions allowed
    if (macOpts && macOpts.macRequired) P = P & ~(1 << 12);    // clear bit 13 (1-based)
    var perm = new Uint8Array(16);
    new DataView(perm.buffer).setInt32(0, P, true);
    perm[4] = perm[5] = perm[6] = perm[7] = 0xff;
    perm[8] = 0x54; perm[9] = 0x61; perm[10] = 0x64; perm[11] = 0x62; // 'T','a','d','b'
    perm.set(randomBytes(4), 12);
    var Perms = (await aesCbcNoPad(FEK, ZERO16, perm)).slice(0, 16); // AES-256 ECB(one block)
    var dict = new Map();
    dict.set("Filter", new Name("Standard"));
    dict.set("V", 5); dict.set("R", 6); dict.set("Length", 256);
    var std = new Map(); std.set("CFM", new Name("AESV3")); std.set("AuthEvent", new Name("DocOpen")); std.set("Length", 32);
    var cf = new Map(); cf.set("StdCF", std);
    dict.set("CF", cf); dict.set("StmF", new Name("StdCF")); dict.set("StrF", new Name("StdCF"));
    dict.set("U", new PStr(U, false)); dict.set("O", new PStr(O, false));
    dict.set("UE", new PStr(UE, false)); dict.set("OE", new PStr(OE, false));
    dict.set("P", P); dict.set("Perms", new PStr(Perms, false));
    dict.set("EncryptMetadata", true);
    var kdfSalt = null;
    if (macOpts && macOpts.mac) {
      kdfSalt = randomBytes(32);                                // §5.1.1 /KDFSalt (direct 32B)
      dict.set("KDFSalt", new PStr(kdfSalt, true));             // hex string (matches Annex C ex.)
    }
    var id = [new PStr(randomBytes(16), false), new PStr(randomBytes(16), false)];
    return { dict: dict, id: id, kdfSalt: kdfSalt };
  }

  // Add the ISO/TS 32004 developer-extension entry to the catalog /Extensions
  // (§4, Table 1). Idempotent-ish: appends to the ISO_ array if present.
  function addIso32004Extension(catalog) {
    if (!isDict(catalog)) return;
    var ext = catalog.get("Extensions");
    if (!(ext instanceof Map)) { ext = new Map(); catalog.set("Extensions", ext); }
    var entry = new Map();
    entry.set("Type", new Name("DeveloperExtensions"));
    entry.set("BaseVersion", new Name("2.0"));
    entry.set("ExtensionLevel", 32004);
    entry.set("ExtensionRevision", new PStr(latin1ToU8(":2024"), false));
    entry.set("URL", new PStr(latin1ToU8("https://www.iso.org/standard/45877.html"), false));
    var iso = ext.get("ISO_");
    if (Array.isArray(iso)) iso.push(entry);
    else if (iso instanceof Map) ext.set("ISO_", [iso, entry]);
    else ext.set("ISO_", [entry]);
  }
  function latin1ToU8(s) { var u = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff; return u; }

  // AESV3 string/stream encryption: random 16-byte IV + AES-256-CBC(PKCS7).
  async function encAESV3(FEK, bytes) {
    var iv = randomBytes(16);
    var ct = await aesCbcEncrypt(FEK, iv, bytes);           // PKCS7-padded
    return concatU8(iv, ct);
  }
  async function encryptValue(v, FEK) {
    if (v instanceof PStr) return new PStr(await encAESV3(FEK, v.bytes), false);
    if (v instanceof PStream) { var d = await encryptValue(v.dict, FEK); var raw = await encAESV3(FEK, v.raw); d.set("Length", raw.length); return new PStream(d, raw); }
    if (Array.isArray(v)) { var a = new Array(v.length); for (var i = 0; i < v.length; i++) a[i] = await encryptValue(v[i], FEK); return a; }
    if (v instanceof Map) { var m = new Map(); var ents = Array.from(v.entries()); for (var j = 0; j < ents.length; j++) m.set(ents[j][0], await encryptValue(ents[j][1], FEK)); return m; }
    return v;
  }

  // encryptPdf(bytes, userPw, ownerPw[, opts])
  //   opts.mac (bool)         → also embed an ISO/TS 32004 Standalone PDF MAC token
  //                             (writes /KDFSalt, trailer /AuthCode, ISO_ extension).
  //   opts.macRequired (bool) → clear Perms bit 13 ("MAC required in all revisions").
  async function encryptPdf(bytes, userPw, ownerPw, opts) {
    opts = opts || {};
    var doc = toDoc(bytes);
    if (doc.trailer.get("Encrypt")) throw new Error("input is already encrypted — decrypt it first");
    var FEK = randomBytes(32);
    var enc = await buildEncryptDict(FEK, userPw || "", ownerPw || userPw || "",
                                     { mac: !!opts.mac, macRequired: !!opts.macRequired });
    var rootRef = doc.trailer.get("Root");
    var rootNum = isRef(rootRef) ? rootRef.num : -1;
    var writer = new Writer();
    var maxNum = 0;
    var nums = Array.from(doc.xref.keys());
    for (var i = 0; i < nums.length; i++) {
      var num = nums[i];
      var val = doc.getObject(num);
      if (val === NULL) continue;
      var d = isStream(val) ? val.dict : (isDict(val) ? val : null);
      if (d) { var t = d.get("Type"); var tn = isName(t) ? t.name : null; if (tn === "XRef" || tn === "ObjStm") continue; }
      // Inject the ISO_ 32004 developer extension into the catalog before encrypting.
      if (opts.mac && num === rootNum && isDict(val)) addIso32004Extension(val);
      writer.put(num, await encryptValue(val, FEK));
      if (num > maxNum) maxNum = num;
    }
    writer.nextNum = maxNum + 1;
    var encRef = writer.add(enc.dict);      // /Encrypt object — itself NOT encrypted
    writer._encrypt = encRef;
    writer._id = enc.id;
    var infoRef = doc.trailer.get("Info");
    if (opts.mac) {
      return await writer.buildWithMac(rootRef, isRef(infoRef) ? infoRef : null, FEK, enc.kdfSalt);
    }
    return writer.build(rootRef, isRef(infoRef) ? infoRef : null);
  }

  // ── Compact JS crypto for DECRYPTION (MD5/RC4/AES — sync, self-contained) ───
  // MD5 (RFC 1321).
  function md5(bytes) {
    function rl(x, c) { return (x << c) | (x >>> (32 - c)); }
    var s = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
    var K = []; for (var i = 0; i < 64; i++) K[i] = (Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296)) >>> 0;
    var ml = bytes.length; var withOne = ml + 1; var padLen = ((withOne + 8 + 63) & ~63);
    var m = new Uint8Array(padLen); m.set(bytes); m[ml] = 0x80;
    var bits = ml * 8; for (var k = 0; k < 4; k++) m[padLen - 8 + k] = (bits >>> (8 * k)) & 0xff;
    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (var off = 0; off < padLen; off += 64) {
      var M = []; for (var j = 0; j < 16; j++) M[j] = (m[off + j * 4]) | (m[off + j * 4 + 1] << 8) | (m[off + j * 4 + 2] << 16) | (m[off + j * 4 + 3] << 24);
      var A = a0, B = b0, C = c0, D = d0;
      for (var g = 0; g < 64; g++) {
        var F, gi;
        if (g < 16) { F = (B & C) | (~B & D); gi = g; }
        else if (g < 32) { F = (D & B) | (~D & C); gi = (5 * g + 1) & 15; }
        else if (g < 48) { F = B ^ C ^ D; gi = (3 * g + 5) & 15; }
        else { F = C ^ (B | ~D); gi = (7 * g) & 15; }
        F = (F + A + K[g] + M[gi]) >>> 0;
        A = D; D = C; C = B; B = (B + rl(F, s[g])) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    var out = new Uint8Array(16);
    [a0, b0, c0, d0].forEach(function (v, idx) { for (var q = 0; q < 4; q++) out[idx * 4 + q] = (v >>> (8 * q)) & 0xff; });
    return out;
  }
  function rc4crypt(key, data) {
    var S = new Uint8Array(256); for (var i = 0; i < 256; i++) S[i] = i;
    var j = 0; for (i = 0; i < 256; i++) { j = (j + S[i] + key[i % key.length]) & 255; var t = S[i]; S[i] = S[j]; S[j] = t; }
    var out = new Uint8Array(data.length); i = 0; j = 0;
    for (var n = 0; n < data.length; n++) { i = (i + 1) & 255; j = (j + S[i]) & 255; var tt = S[i]; S[i] = S[j]; S[j] = tt; out[n] = data[n] ^ S[(S[i] + S[j]) & 255]; }
    return out;
  }
  // AES (FIPS-197) — enough for CBC decrypt (128/256).
  var AES = (function () {
    var sbox = new Uint8Array(256), inv = new Uint8Array(256);
    (function () {
      var p = 1, q = 1;
      do {
        p = p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0);
        p &= 0xff;
        q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09; q &= 0xff;
        var x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4)) ^ 0x63;
        x &= 0xff; sbox[p] = x; inv[x] = p;
      } while (p !== 1);
      sbox[0] = 0x63; inv[0x63] = 0;
    })();
    function xtime(a) { return ((a << 1) ^ (a & 0x80 ? 0x11b : 0)) & 0xff; }
    function mul(a, b) { var r = 0; for (var i = 0; i < 8; i++) { if (b & 1) r ^= a; var hi = a & 0x80; a = (a << 1) & 0xff; if (hi) a ^= 0x1b; b >>= 1; } return r & 0xff; }
    function expandKey(key) {
      var Nk = key.length / 4, Nr = Nk + 6, w = new Array(4 * (Nr + 1));
      for (var i = 0; i < Nk; i++) w[i] = [key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]];
      var rcon = 1;
      for (i = Nk; i < 4 * (Nr + 1); i++) {
        var temp = w[i - 1].slice();
        if (i % Nk === 0) { temp = [temp[1], temp[2], temp[3], temp[0]].map(function (b) { return sbox[b]; }); temp[0] ^= rcon; rcon = xtime(rcon); }
        else if (Nk > 6 && i % Nk === 4) { temp = temp.map(function (b) { return sbox[b]; }); }
        w[i] = [0, 1, 2, 3].map(function (k) { return w[i - Nk][k] ^ temp[k]; });
      }
      return { w: w, Nr: Nr };
    }
    function decryptBlock(block, ks) {
      var Nr = ks.Nr, w = ks.w, s = [[], [], [], []];
      for (var i = 0; i < 16; i++) s[i % 4][(i / 4) | 0] = block[i];
      function addRK(round) { for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) s[r][c] ^= w[round * 4 + c][r]; }
      addRK(Nr);
      for (var round = Nr - 1; round >= 1; round--) {
        // inv shift rows
        for (var r = 1; r < 4; r++) { var row = [s[r][0], s[r][1], s[r][2], s[r][3]]; for (var c = 0; c < 4; c++) s[r][c] = row[(c - r + 4) % 4]; }
        for (i = 0; i < 4; i++) for (var cc = 0; cc < 4; cc++) s[i][cc] = inv[s[i][cc]];
        addRK(round);
        for (cc = 0; cc < 4; cc++) {
          var a0 = s[0][cc], a1 = s[1][cc], a2 = s[2][cc], a3 = s[3][cc];
          s[0][cc] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
          s[1][cc] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
          s[2][cc] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
          s[3][cc] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
        }
      }
      for (r = 1; r < 4; r++) { var row2 = [s[r][0], s[r][1], s[r][2], s[r][3]]; for (c = 0; c < 4; c++) s[r][c] = row2[(c - r + 4) % 4]; }
      for (i = 0; i < 4; i++) for (cc = 0; cc < 4; cc++) s[i][cc] = inv[s[i][cc]];
      addRK(0);
      var out = new Uint8Array(16); for (i = 0; i < 16; i++) out[i] = s[i % 4][(i / 4) | 0];
      return out;
    }
    return {
      cbcDecrypt: function (key, iv, data, stripPad) {
        var ks = expandKey(key), out = new Uint8Array(data.length), prev = iv;
        for (var off = 0; off + 16 <= data.length; off += 16) {
          var block = data.subarray(off, off + 16), dec = decryptBlock(block, ks);
          for (var k = 0; k < 16; k++) out[off + k] = dec[k] ^ prev[k];
          prev = block;
        }
        var len = data.length - (data.length % 16);
        if (stripPad && len >= 16) { var pad = out[len - 1]; if (pad >= 1 && pad <= 16) len -= pad; }
        return out.subarray(0, len);
      }
    };
  })();

  var STD_PAD = new Uint8Array([0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);
  function padPw(pw) { var b = utf8Latin1(pw), out = new Uint8Array(32); for (var i = 0; i < 32; i++) out[i] = i < b.length ? b[i] : STD_PAD[i - b.length]; return out; }
  function utf8Latin1(s) { s = String(s == null ? "" : s); var u = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff; return u; }

  // Set up decryption from /Encrypt using `password`. Sets this.encrypt = {alg, key|fek, ...}.
  PDFDocument.prototype.setupDecryption = async function (password) {
    var encRef = this.trailer.get("Encrypt");
    if (encRef == null) return false;
    var enc = this.resolve(encRef);
    if (!isDict(enc)) return false;
    var encObjNum = isRef(encRef) ? encRef.num : -1;
    var V = Number(enc.get("V")) || 0, R = Number(enc.get("R")) || 0;
    var idArr = this.trailer.get("ID");
    var id0 = (Array.isArray(idArr) && idArr[0] instanceof PStr) ? idArr[0].bytes : new Uint8Array(0);
    var ctx = { encObjNum: encObjNum, V: V, R: R };
    // crypt filter method
    var stmF = "V2";
    if (V >= 4) {
      var cf = this.resolve(enc.get("CF"));
      var stmName = enc.get("StmF"); stmName = isName(stmName) ? stmName.name : "Identity";
      if (stmName === "Identity") ctx.identity = true;
      else if (isDict(cf)) { var f = this.resolve(cf.get(stmName)); if (isDict(f)) { var m = f.get("CFM"); stmF = isName(m) ? m.name : "V2"; } }
    }
    ctx.cfm = V >= 5 ? "AESV3" : (V === 4 ? stmF : "V2");
    var oStr = enc.get("O"), uStr = enc.get("U");
    var O = oStr instanceof PStr ? oStr.bytes : new Uint8Array(0);
    var U = uStr instanceof PStr ? uStr.bytes : new Uint8Array(0);
    if (V >= 5) {
      var pw = new TextEncoder().encode(String(password || ""));
      var uHash = await hash2B(pw, U.slice(32, 40), null);
      if (eqBytes(uHash, U.slice(0, 32))) {
        var ik = await hash2B(pw, U.slice(40, 48), null);
        ctx.fek = AES.cbcDecrypt(ik, ZERO16, (enc.get("UE").bytes), false).slice(0, 32);
      } else {
        var oHash = await hash2B(pw, O.slice(32, 40), U);
        if (!eqBytes(oHash, O.slice(0, 32))) throw new Error("wrong password");
        var ik2 = await hash2B(pw, O.slice(40, 48), U);
        ctx.fek = AES.cbcDecrypt(ik2, ZERO16, (enc.get("OE").bytes), false).slice(0, 32);
      }
    } else {
      var P = Number(enc.get("P")) | 0;
      var len = (Number(enc.get("Length")) || 40) / 8;
      var encMeta = enc.get("EncryptMetadata"); encMeta = encMeta === false ? false : true;
      // Try the password as the USER password; verify via Algorithm 4/5. If it
      // doesn't validate, treat it as the OWNER password (recover the user pw
      // from /O, Algorithm 7) and verify that. computeRC4Key always returns a
      // key, so verification is what actually distinguishes right from wrong.
      var uKey = computeRC4Key(padPw(password), O, P, id0, R, len, encMeta);
      if (verifyUserKey(uKey, U, id0, R)) ctx.key = uKey;
      else {
        var oKey = recoverWithOwner(password, O, P, id0, R, len, encMeta);
        if (oKey && verifyUserKey(oKey, U, id0, R)) ctx.key = oKey;
        else throw new Error("wrong password");
      }
    }
    this.encrypt = ctx;
    this.cache.clear();          // re-fetch objects now that decryption is active
    this.objStmCache.clear();
    return true;
  };

  function eqBytes(a, b) { if (a.length !== b.length) return false; for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
  function computeRC4Key(paddedPw, O, P, id0, R, len, encMeta) {
    var parts = [paddedPw, O.subarray(0, 32), new Uint8Array([P & 0xff, (P >> 8) & 0xff, (P >> 16) & 0xff, (P >> 24) & 0xff]), id0];
    if (R >= 4 && !encMeta) parts.push(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
    var h = md5(concatU8.apply(null, parts));
    if (R >= 3) for (var i = 0; i < 50; i++) h = md5(h.subarray(0, len));
    return h.subarray(0, len);
  }
  // Algorithm 4 (R2) / 5 (R3+): recompute /U from a candidate key and compare.
  function verifyUserKey(key, U, id0, R) {
    if (!key || !U || !U.length) return false;
    if (R === 2) { return eqBytes(rc4crypt(key, STD_PAD), U.subarray(0, 32)); }
    var h = md5(concatU8(STD_PAD, id0));
    var x = rc4crypt(key, h);
    for (var i = 1; i <= 19; i++) { var k = new Uint8Array(key.length); for (var j = 0; j < key.length; j++) k[j] = key[j] ^ i; x = rc4crypt(k, x); }
    return eqBytes(x.subarray(0, 16), U.subarray(0, 16));
  }
  function recoverWithOwner(password, O, P, id0, R, len, encMeta) {
    // Owner path: derive RC4 key from owner pw, decrypt /O to the padded user pw.
    var oh = md5(padPw(password));
    if (R >= 3) for (var i = 0; i < 50; i++) oh = md5(oh.subarray(0, len));
    var okey = oh.subarray(0, len);
    var userPad = O.slice(0, 32);
    if (R === 2) userPad = rc4crypt(okey, userPad);
    else for (var r = 19; r >= 0; r--) { var k = new Uint8Array(okey.length); for (var j = 0; j < k.length; j++) k[j] = okey[j] ^ r; userPad = rc4crypt(k, userPad); }
    return computeRC4Key(userPad, O, P, id0, R, len, encMeta);
  }

  PDFDocument.prototype.objKeyV4 = function (num, gen, isAES) {
    var key = this.encrypt.key;
    var ext = new Uint8Array(key.length + 5 + (isAES ? 4 : 0));
    ext.set(key, 0);
    ext[key.length] = num & 0xff; ext[key.length + 1] = (num >> 8) & 0xff; ext[key.length + 2] = (num >> 16) & 0xff;
    ext[key.length + 3] = gen & 0xff; ext[key.length + 4] = (gen >> 8) & 0xff;
    if (isAES) { ext[key.length + 5] = 0x73; ext[key.length + 6] = 0x41; ext[key.length + 7] = 0x6c; ext[key.length + 8] = 0x54; }
    return md5(ext).subarray(0, Math.min(key.length + 5, 16));
  };
  PDFDocument.prototype.decBytes = function (bytes, num, gen) {
    var e = this.encrypt; if (!e || e.identity) return bytes;
    if (e.cfm === "AESV3") { if (bytes.length < 16) return bytes; return AES.cbcDecrypt(e.fek, bytes.subarray(0, 16), bytes.subarray(16), true); }
    if (e.cfm === "AESV2") { var k = this.objKeyV4(num, gen, true); if (bytes.length < 16) return bytes; return AES.cbcDecrypt(k, bytes.subarray(0, 16), bytes.subarray(16), true); }
    return rc4crypt(this.objKeyV4(num, gen, false), bytes); // RC4
  };
  PDFDocument.prototype.decryptObject = function (value, num, gen) {
    if (!this.encrypt || num === this.encrypt.encObjNum) return value;
    var self = this;
    function walk(v) {
      if (v instanceof PStr) return new PStr(self.decBytes(v.bytes, num, gen), false);
      if (v instanceof PStream) { var d = walk(v.dict); return new PStream(d, self.decBytes(v.raw, num, gen)); }
      if (Array.isArray(v)) return v.map(walk);
      if (v instanceof Map) { var m = new Map(); v.forEach(function (val, k) { m.set(k, walk(val)); }); return m; }
      return v;
    }
    return walk(value);
  };

  async function decryptPdf(bytes, password) {
    var doc = toDoc(bytes);
    if (!doc.trailer.get("Encrypt")) return doc.b.slice ? doc.b.slice() : new Uint8Array(doc.b); // already plaintext
    await doc.setupDecryption(password || "");
    var writer = new Writer();
    var maxNum = 0, nums = Array.from(doc.xref.keys());
    for (var i = 0; i < nums.length; i++) {
      var num = nums[i];
      if (num === doc.encrypt.encObjNum) continue;      // drop /Encrypt object
      var val = doc.getObject(num);
      if (val === NULL) continue;
      var d = isStream(val) ? val.dict : (isDict(val) ? val : null);
      if (d) { var t = d.get("Type"); var tn = isName(t) ? t.name : null; if (tn === "XRef" || tn === "ObjStm") continue; }
      if (isStream(val)) val.dict.set("Length", val.raw.length);
      writer.put(num, val);
      if (num > maxNum) maxNum = num;
    }
    writer.nextNum = maxNum + 1;
    var rootRef = doc.trailer.get("Root");
    var infoRef = doc.trailer.get("Info");
    return writer.build(rootRef, isRef(infoRef) ? infoRef : null);
  }

  // ── Verify an ISO/TS 32004 Standalone PDF MAC (Annex B) ─────────────────────
  // Reads the trailer /AuthCode from the raw file bytes, recomputes the ByteRange
  // digest, and verifies the CMS token against the supplied file encryption key.
  //   fileKey: the AESV3 file key (32 bytes) — recovered via setupDecryption.
  // Returns { present, verified, reason, byteRange, macRequired } (never throws).
  function parseAuthCodeFromBytes(bytes) {
    // Locate the LAST /AuthCode << ... >> in the trailer region.
    var text = new TextDecoder("latin1").decode(bytes);
    var idx = text.lastIndexOf("/AuthCode");
    if (idx < 0) return null;
    // MACLocation
    var region = text.slice(idx, Math.min(text.length, idx + 4096 + 2 * 4096));
    var loc = (region.match(/\/MACLocation\s*\/([A-Za-z0-9_.]+)/) || [])[1] || null;
    var brm = region.match(/\/ByteRange\s*\[\s*([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)\s*\]/);
    var byteRange = brm ? [ +brm[1], +brm[2], +brm[3], +brm[4] ] : null;
    // MAC hex value: find /MAC <...> — measure exact byte offsets in the raw file.
    var macTag = region.indexOf("/MAC");
    var macHex = null, macValStart = -1, macValEnd = -1;
    if (macTag >= 0) {
      var lt = region.indexOf("<", macTag);
      var gt = region.indexOf(">", lt);
      if (lt >= 0 && gt > lt) {
        macHex = region.slice(lt + 1, gt).replace(/[^0-9A-Fa-f]/g, "");
        macValStart = idx + lt + 1;
        macValEnd = idx + gt;
      }
    }
    return { location: loc, byteRange: byteRange, macHex: macHex, macValStart: macValStart, macValEnd: macValEnd };
  }
  async function verifyMac(bytes, fileKey, kdfSalt) {
    var out = { present: false, verified: false, reason: "no /AuthCode present" };
    var mac = (typeof window !== "undefined" && window.__pdfMac) ||
              (typeof globalThis !== "undefined" && globalThis.__pdfMac);
    if (!mac) { out.reason = "pdf-mac.js not loaded"; return out; }
    var ac = parseAuthCodeFromBytes(bytes);
    if (!ac) return out;
    out.present = true;
    if (ac.location !== "Standalone") { out.reason = "unsupported MACLocation " + ac.location; return out; }
    if (!ac.byteRange) { out.reason = "AuthCode missing /ByteRange (invalid MAC)"; return out; }
    if (!ac.macHex) { out.reason = "AuthCode missing /MAC value"; return out; }
    out.byteRange = ac.byteRange;
    // Coverage check (Annex B.2.2.2): ByteRange must cover the whole file except the MAC value.
    var br = ac.byteRange;
    var coversWholeFile = (br[0] === 0) && (br[0] + br[1] === ac.macValStart) &&
                          (br[2] === ac.macValEnd) && (br[2] + br[3] === bytes.length);
    if (!coversWholeFile) { out.reason = "ByteRange does not cover the whole file (stale or tampered MAC)"; return out; }
    var covered = mac.byteRangeBytes(bytes, br);
    var dataDigest = new Uint8Array(await mac.sha256(covered));
    var token = mac._bytes.fromHex(ac.macHex);
    var vr = await mac.verifyToken(token, fileKey, kdfSalt, dataDigest);
    out.verified = vr.verified;
    out.reason = vr.reason;
    out.detail = vr;
    return out;
  }

  // Repair: re-parse (with scan recovery) and re-emit every live object with a
  // clean classic xref. Fixes broken xref/startxref, stray bytes, etc.
  // /BrotliDecode → /FlateDecode: rewrite every Brotli-compressed stream as an
  // ordinary Flate stream (the Brotli stage is decoded, re-deflated, and its
  // DecodeParms kept — predictors mean the same thing for both filters), so
  // every other decoder in the app reads the file unchanged. Object and xref
  // streams are resolved into plain objects, exactly as repairPdf does.
  async function transcodeBrotli(bytes) {
    var doc = await toReadyDoc(bytes, "");
    var writer = new Writer();
    var maxNum = 0, nums = Array.from(doc.xref.keys()), changed = 0;
    for (var i = 0; i < nums.length; i++) {
      var num = nums[i]; if (num < 1) continue;
      var val;
      try { val = doc.getObject(num); } catch (e) { continue; }
      if (val === NULL) continue;
      var d = isStream(val) ? val.dict : (isDict(val) ? val : null);
      if (d) {
        var t = d.get("Type"); var tn = isName(t) ? t.name : null;
        if (tn === "XRef" || tn === "ObjStm") {
          // Its objects are written out individually below; a Brotli object /
          // xref stream (PDF Association prototype FileB/FileC) must still
          // trigger the rewrite — the app's own parser can't read it.
          var sf = isStream(val) ? doc.resolve(val.dict.get("Filter")) : null;
          var sfl = sf ? (Array.isArray(sf) ? sf : [sf]) : [];
          if (sfl.some(function (f) { f = doc.resolve(f); return isName(f) && f.name === "BrotliDecode"; })) changed++;
          continue;
        }
      }
      if (isStream(val)) {
        var filter = doc.resolve(val.dict.get("Filter"));
        var filters = filter ? (Array.isArray(filter) ? filter.slice() : [filter]) : [];
        var names = filters.map(function (f) { f = doc.resolve(f); return isName(f) ? f.name : String(f); });
        var k = names.lastIndexOf("BrotliDecode");
        if (k >= 0) {
          var parmsKey = val.dict.has("DecodeParms") ? "DecodeParms" : (val.dict.has("DP") ? "DP" : null);
          var parms = parmsKey ? doc.resolve(val.dict.get(parmsKey)) : null;
          var parmsArr = Array.isArray(parms) ? parms.slice() : (parms ? [parms] : []);
          // decode stages 0..k WITHOUT stage k's predictor (it stays as the
          // new Flate stage's DecodeParms)
          var head = new PStream(new Map(val.dict), val.raw);
          head.dict.set("Filter", filters.slice(0, k + 1));
          var headParms = parmsArr.slice(0, k + 1);
          if (headParms.length) headParms[k] = null;
          head.dict.set("DecodeParms", headParms);
          head.dict.delete("DP");
          var data = doc.decodeStream(head);
          var raw = deflate(data);
          var restF = filters.slice(k + 1), restP = parmsArr.slice(k + 1);
          var nd = new Map(val.dict);
          nd.set("Filter", restF.length ? [new Name("FlateDecode")].concat(restF) : new Name("FlateDecode"));
          var stageParms = parmsArr[k] || null;
          if (parmsKey) nd.delete(parmsKey);
          if (restF.length) {
            if (stageParms || restP.some(Boolean)) nd.set("DecodeParms", [stageParms || NULL].concat(restP.map(function (x) { return x || NULL; })));
          } else if (stageParms) {
            nd.set("DecodeParms", stageParms);
          }
          nd.set("Length", raw.length);
          val = new PStream(nd, raw);
          changed++;
        } else {
          val.dict.set("Length", val.raw.length);
        }
      }
      writer.put(num, val);
      if (num > maxNum) maxNum = num;
    }
    if (!changed) return bytes;
    var rootRef = doc.trailer.get("Root");
    var infoRef = doc.trailer.get("Info");
    writer.nextNum = maxNum + 1;
    return writer.build(rootRef, isRef(infoRef) ? infoRef : null);
  }

  async function repairPdf(bytes) {
    var doc = await toReadyDoc(bytes, "");
    var writer = new Writer();
    var maxNum = 0, nums = Array.from(doc.xref.keys());
    for (var i = 0; i < nums.length; i++) {
      var num = nums[i]; if (num < 1) continue;
      var val;
      try { val = doc.getObject(num); } catch (e) { continue; }
      if (val === NULL) continue;
      var d = isStream(val) ? val.dict : (isDict(val) ? val : null);
      if (d) { var t = d.get("Type"); var tn = isName(t) ? t.name : null; if (tn === "XRef" || tn === "ObjStm") continue; }
      if (isStream(val)) val.dict.set("Length", val.raw.length);
      writer.put(num, val);
      if (num > maxNum) maxNum = num;
    }
    var rootRef = doc.trailer.get("Root");
    var infoRef = doc.trailer.get("Info");
    if (!isRef(rootRef)) {                               // find a catalog
      var keys = Array.from(doc.xref.keys());
      for (var j = 0; j < keys.length; j++) { var o = doc.getObject(keys[j]); if (isDict(o) && isName(o.get("Type")) && o.get("Type").name === "Catalog") { rootRef = new Ref(keys[j], 0); break; } }
    }
    writer.nextNum = maxNum + 1;
    return writer.build(rootRef, isRef(infoRef) ? infoRef : null);
  }

  // Expose for testing/next stages.
  var API = {
    _PDFDocument: PDFDocument, _Writer: Writer, _crypto: { md5: md5, rc4: rc4crypt, AES: AES },
    _model: { Name: Name, Ref: Ref, PStr: PStr, PStream: PStream, NULL: NULL },
    _internals: { assemble: assemble, copyValue: copyValue, toDoc: toDoc, hash2B: hash2B },
    isEncrypted: function (b) { return Promise.resolve(isEncrypted(b)); },
    getPageCount: function (b) { return getPageCount(b); },
    mergePdfs: function (a, b) { return mergePdfs(a, b); },
    mergePdfsToFile: function (a, b, h) { return mergePdfsToFile(a, b, h); },
    buildCustomPdf: function (s, p) { return buildCustomPdf(s, p); },
    encryptPdf: function (b, u, o, opts) { return encryptPdf(b, u, o, opts); },
    decryptPdf: function (b, p) { return decryptPdf(b, p); },
    repairPdf: function (b) { return repairPdf(b); },
    transcodeBrotli: function (b) { return transcodeBrotli(b); },
    verifyMac: function (b, fileKey, kdfSalt) { return verifyMac(b, fileKey, kdfSalt); },
    _parseAuthCode: parseAuthCodeFromBytes,
    parsePageOrder: function (b) { return pageOrder(b); },
    parseStructure: function (b) { return pageOrder(b); }
  };
  if (typeof window !== "undefined") window.__pdfPageOps = API;
  if (typeof globalThis !== "undefined") globalThis.__pdfPageOps = API;
})();
