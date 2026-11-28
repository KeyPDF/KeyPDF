/**
 * pdf-optimize-fonts.js — font subsetting for the "Reduce File Size" engine.
 *
 *   window.__pdfOptimizeFonts.subset(ctx) -> { fonts, before, after, skipped }
 *
 * 1. usage   every content stream (pages, annotation appearances, forms through
 *            Do with inherited resources and font, tiling patterns, Type 3 glyph
 *            procedures) is walked with a q/Q font stack to collect the codes
 *            each font dictionary shows.
 * 2. glyphs  codes -> TrueType glyph ids through EVERY lookup a viewer might use
 *            (cmap 3,0 incl. the F0xx range, cmap 1,0, cmap 3,1 via WinAnsi /
 *            MacRoman / Standard / Differences names, post-table names,
 *            CIDToGIDMap for CID fonts), plus composite components and glyph 0.
 *            A superset is always safe; nothing a viewer can reach is dropped.
 * 3. subset  unused glyph outlines become empty (glyph ids stay the same, so the
 *            PDF's codes, widths and CIDToGIDMap stay valid); layout tables that
 *            PDF viewers never read (GSUB/GPOS/GDEF/kern/DSIG/…) are dropped.
 *            Kept glyphs are byte-identical to the original.
 * Fonts that cannot be fully accounted for are left whole: fonts of fillable
 * form fields (/AcroForm /DR — people type new characters), fonts whose
 * content could not be read completely, non-Identity CMaps, Type 1/CFF (later).
 */
(function () {
  'use strict';
  var G = typeof window !== 'undefined' ? window : globalThis;
  if (G.__pdfOptimizeFonts) return;

  // ── encodings as Unicode (union of candidates; a superset is safe) ─────────
  var CP1252 = [0x20AC, 0, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017D, 0,
    0, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0, 0x017E, 0x0178];
  var MACROMAN = [0xC4, 0xC5, 0xC7, 0xC9, 0xD1, 0xD6, 0xDC, 0xE1, 0xE0, 0xE2, 0xE4, 0xE3, 0xE5, 0xE7, 0xE9, 0xE8,
    0xEA, 0xEB, 0xED, 0xEC, 0xEE, 0xEF, 0xF1, 0xF3, 0xF2, 0xF4, 0xF6, 0xF5, 0xFA, 0xF9, 0xFB, 0xFC,
    0x2020, 0xB0, 0xA2, 0xA3, 0xA7, 0x2022, 0xB6, 0xDF, 0xAE, 0xA9, 0x2122, 0xB4, 0xA8, 0x2260, 0xC6, 0xD8,
    0x221E, 0xB1, 0x2264, 0x2265, 0xA5, 0xB5, 0x2202, 0x2211, 0x220F, 0x3C0, 0x222B, 0xAA, 0xBA, 0x3A9, 0xE6, 0xF8,
    0xBF, 0xA1, 0xAC, 0x221A, 0x192, 0x2248, 0x2206, 0xAB, 0xBB, 0x2026, 0xA0, 0xC0, 0xC3, 0xD5, 0x152, 0x153,
    0x2013, 0x2014, 0x201C, 0x201D, 0x2018, 0x2019, 0xF7, 0x25CA, 0xFF, 0x178, 0x2044, 0x20AC, 0x2039, 0x203A, 0xFB01, 0xFB02,
    0x2021, 0xB7, 0x201A, 0x201E, 0x2030, 0xC2, 0xCA, 0xC1, 0xCB, 0xC8, 0xCD, 0xCE, 0xCF, 0xCC, 0xD3, 0xD4,
    0xF8FF, 0xD2, 0xDA, 0xDB, 0xD9, 0x131, 0x2C6, 0x2DC, 0xAF, 0x2D8, 0x2D9, 0x2DA, 0xB8, 0x2DD, 0x2DB, 0x2C7];
  var STANDARD_HI = { 0x27: 0x2019, 0x60: 0x2018, 0xA1: 0xA1, 0xA2: 0xA2, 0xA3: 0xA3, 0xA4: 0x2044, 0xA5: 0xA5, 0xA6: 0x192, 0xA7: 0xA7,
    0xA8: 0xA4, 0xA9: 0x27, 0xAA: 0x201C, 0xAB: 0xAB, 0xAC: 0x2039, 0xAD: 0x203A, 0xAE: 0xFB01, 0xAF: 0xFB02, 0xB1: 0x2013,
    0xB2: 0x2020, 0xB3: 0x2021, 0xB4: 0xB7, 0xB6: 0xB6, 0xB7: 0x2022, 0xB8: 0x201A, 0xB9: 0x201E, 0xBA: 0x201D, 0xBB: 0xBB,
    0xBC: 0x2026, 0xBD: 0x2030, 0xBF: 0xBF, 0xC1: 0x60, 0xC2: 0xB4, 0xC3: 0x2C6, 0xC4: 0x2DC, 0xC5: 0xAF, 0xC6: 0x2D8,
    0xC7: 0x2D9, 0xC8: 0xA8, 0xCA: 0x2DA, 0xCB: 0xB8, 0xCD: 0x2DD, 0xCE: 0x2DB, 0xCF: 0x2C7, 0xD0: 0x2014, 0xE1: 0xC6,
    0xE3: 0xAA, 0xE8: 0x141, 0xE9: 0xD8, 0xEA: 0x152, 0xEB: 0xBA, 0xF1: 0xE6, 0xF5: 0x131, 0xF8: 0x142, 0xF9: 0xF8,
    0xFA: 0x153, 0xFB: 0xDF };
  // FreeType's auto-hinter (used by Ghostscript and others) measures these
  // reference letters to set the font's blue zones; emptying one shifts the
  // hinting of every other glyph by a pixel, so they always stay.
  var AUTOFIT_REF = 'THEZOCQSLUfijkdbhxzroescpqgyo0123456789' +
    '\u0411\u0412\u0415\u041f\u0417\u041e\u0421\u042d\u0428\u0445\u043f\u043d\u0448\u0435\u0437\u043e\u0441\u0440\u0443\u0444' +
    '\u0393\u0392\u0395\u0396\u0398\u039f\u03a9\u0394\u039e\u03b2\u03b8\u03b4\u03b6\u03bb\u03be\u03b1\u03b5\u03b9\u03bf\u03c0\u03c3\u03c4\u03c9\u03b3\u03b7\u03bc\u03c1\u03c6\u03c7\u03c8';
  function codeUnicodes(c) {
    var out = [c];
    if (c >= 0x80 && c <= 0x9F && CP1252[c - 0x80]) out.push(CP1252[c - 0x80]);
    if (c >= 0x80) out.push(MACROMAN[c - 0x80]);
    if (STANDARD_HI[c]) out.push(STANDARD_HI[c]);
    if (c === 0x2D) out.push(0xAD, 0x2212);
    if (c === 0x20) out.push(0xA0);
    return out;
  }
  function nameUnicode(name) {
    var m = /^uni([0-9A-Fa-f]{4,})$/.exec(name) || /^u([0-9A-Fa-f]{4,6})$/.exec(name);
    if (m) return parseInt(m[1].slice(0, 6), 16);
    var A = G.AGL_MAPPINGS;
    if (A && A[name]) return A[name].codePointAt(0);
    if (typeof G.glyphNameToUnicode === 'function') {
      try { var s = G.glyphNameToUnicode(name); if (s) return String(s).codePointAt(0); } catch (_) {}
    }
    return 0;
  }

  // ── TrueType reading ──────────────────────────────────────────────────────
  function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function i16(b, o) { var v = u16(b, o); return v & 0x8000 ? v - 0x10000 : v; }
  function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
  function tag(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

  function parseSfnt(b) {
    var ver = u32(b, 0);
    if (ver !== 0x00010000 && ver !== 0x74727565) return null;            // TrueType outlines only
    var n = u16(b, 4), tables = {};
    for (var i = 0; i < n; i++) {
      var o = 12 + i * 16, t = tag(b, o), off = u32(b, o + 8), len = u32(b, o + 12);
      if (off + len > b.length) return null;
      tables[t] = { off: off, len: len };
    }
    if (!tables.glyf || !tables.loca || !tables.head || !tables.maxp) return null;
    var numGlyphs = u16(b, tables.maxp.off + 4);
    var longLoca = i16(b, tables.head.off + 50) === 1;
    var loca = new Array(numGlyphs + 1), lo = tables.loca.off;
    for (var g = 0; g <= numGlyphs; g++) {
      if (longLoca) { if (lo + g * 4 + 4 > b.length) return null; loca[g] = u32(b, lo + g * 4); }
      else { if (lo + g * 2 + 2 > b.length) return null; loca[g] = u16(b, lo + g * 2) * 2; }
    }
    return { b: b, tables: tables, numGlyphs: numGlyphs, loca: loca };
  }
  function glyphBytes(f, g) {
    var s = f.loca[g], e = f.loca[g + 1];
    if (!(e > s)) return null;
    var o = f.tables.glyf.off + s;
    return f.b.subarray(o, Math.min(f.b.length, f.tables.glyf.off + e));
  }
  function componentsOf(f, g) {
    var gb = glyphBytes(f, g), out = [];
    if (!gb || gb.length < 10 || i16(gb, 0) >= 0) return out;           // simple glyph
    var p = 10, flags;
    do {
      if (p + 4 > gb.length) break;
      flags = u16(gb, p); out.push(u16(gb, p + 2)); p += 4;
      p += (flags & 1) ? 4 : 2;                                          // ARG_1_AND_2_ARE_WORDS
      if (flags & 8) p += 2; else if (flags & 0x40) p += 4; else if (flags & 0x80) p += 8;
    } while (flags & 0x20);                                              // MORE_COMPONENTS
    return out;
  }
  // cmaps: { '3,1': lookup(code)->gid, ... }
  function parseCmaps(f) {
    var out = {}, t = f.tables.cmap;
    if (!t) return out;
    var b = f.b, base = t.off, n = u16(b, base + 2);
    for (var i = 0; i < n; i++) {
      var pid = u16(b, base + 4 + i * 8), eid = u16(b, base + 6 + i * 8), off = base + u32(b, base + 8 + i * 8);
      var key = pid + ',' + eid;
      if (out[key]) continue;
      var map = readSubtable(b, off);
      if (map) out[key] = map;
    }
    return out;
  }
  function readSubtable(b, o) {
    var fmt = u16(b, o), m = new Map();
    if (fmt === 0) { for (var c = 0; c < 256; c++) m.set(c, b[o + 6 + c]); return m; }
    if (fmt === 4) {
      var segX2 = u16(b, o + 6), segs = segX2 / 2;
      var ends = o + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ranges = deltas + segX2;
      for (var s = 0; s < segs; s++) {
        var end = u16(b, ends + s * 2), start = u16(b, starts + s * 2), delta = i16(b, deltas + s * 2), ro = u16(b, ranges + s * 2);
        if (start === 0xFFFF) continue;
        for (var cc = start; cc <= end; cc++) {
          var g;
          if (ro === 0) g = (cc + delta) & 0xFFFF;
          else {
            var gi = ranges + s * 2 + ro + (cc - start) * 2;
            if (gi + 1 >= b.length) continue;
            g = u16(b, gi); if (g) g = (g + delta) & 0xFFFF;
          }
          if (g) m.set(cc, g);
        }
      }
      return m;
    }
    if (fmt === 6) {
      var first = u16(b, o + 6), cnt = u16(b, o + 8);
      for (var k = 0; k < cnt; k++) { var g6 = u16(b, o + 10 + k * 2); if (g6) m.set(first + k, g6); }
      return m;
    }
    if (fmt === 12) {
      var groups = u32(b, o + 12);
      for (var q = 0; q < groups; q++) {
        var go = o + 16 + q * 12, sc = u32(b, go), ec = u32(b, go + 4), sg = u32(b, go + 8);
        if (ec - sc > 0x10000) continue;
        for (var x = sc; x <= ec; x++) m.set(x, sg + (x - sc));
      }
      return m;
    }
    return null;
  }
  var MAC_GLYPHS = '.notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore grave a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave acircumflex adieresis atilde aring ccedilla eacute egrave ecircumflex edieresis iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis otilde uacute ugrave ucircumflex udieresis dagger degree cent sterling section bullet paragraph germandbls registered copyright trademark acute dieresis notequal AE Oslash infinity plusminus lessequal greaterequal yen mu partialdiff summation product pi integral ordfeminine ordmasculine Omega ae oslash questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft guillemotright ellipsis nonbreakingspace Agrave Atilde Otilde OE oe endash emdash quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis Ydieresis fraction currency guilsinglleft guilsinglright fi fl daggerdbl periodcentered quotesinglbase quotedblbase perthousand Acircumflex Ecircumflex Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve dotaccent ring cedilla hungarumlaut ogonek caron Lslash lslash Scaron scaron Zcaron zcaron brokenbar Eth eth Yacute yacute Thorn thorn minus multiply onesuperior twosuperior threesuperior onehalf onequarter threequarters franc Gbreve gbreve Idotaccent Scedilla scedilla Cacute cacute Ccaron ccaron dcroat'.split(' ');
  function postNames(f) {
    var t = f.tables.post, m = new Map();
    if (!t || u32(f.b, t.off) !== 0x00020000) return m;
    var b = f.b, o = t.off + 32, n = u16(b, o), idx = [], p = o + 2 + n * 2, extra = [];
    for (var i = 0; i < n; i++) idx.push(u16(b, o + 2 + i * 2));
    while (p < t.off + t.len) { var l = b[p]; extra.push(String.fromCharCode.apply(null, b.subarray(p + 1, p + 1 + l))); p += 1 + l; }
    for (var g = 0; g < n; g++) {
      var name = idx[g] < 258 ? MAC_GLYPHS[idx[g]] : extra[idx[g] - 258];
      if (name && !m.has(name)) m.set(name, g);
    }
    return m;
  }

  // ── TrueType writing: empty unused glyphs, drop layout tables ─────────────
  var DROP = { GSUB: 1, GPOS: 1, GDEF: 1, BASE: 1, JSTF: 1, MATH: 1, kern: 1, DSIG: 1, morx: 1, mort: 1, kerx: 1, feat: 1, meta: 1, hdmx: 1, VDMX: 1, LTSH: 1, PCLT: 1 };
  function checksum(b, o, len) {
    var sum = 0, n = (len + 3) & ~3;
    for (var i = 0; i < n; i += 4) sum = (sum + (((b[o + i] || 0) << 24) >>> 0) + ((b[o + i + 1] || 0) << 16) + ((b[o + i + 2] || 0) << 8) + (b[o + i + 3] || 0)) >>> 0;
    return sum;
  }
  function writeSubset(f, keep) {
    // new glyf + loca
    var parts = [], offs = new Array(f.numGlyphs + 1), pos = 0;
    for (var g = 0; g < f.numGlyphs; g++) {
      offs[g] = pos;
      if (keep.has(g)) { var gb = glyphBytes(f, g); if (gb) { parts.push(gb); pos += gb.length; if (pos & 1) { parts.push(new Uint8Array(1)); pos++; } } }
    }
    offs[f.numGlyphs] = pos;
    var glyf = new Uint8Array(pos), q = 0;
    for (var i = 0; i < parts.length; i++) { glyf.set(parts[i], q); q += parts[i].length; }
    var longLoca = pos > 0x1FFFE;
    var loca = new Uint8Array((f.numGlyphs + 1) * (longLoca ? 4 : 2));
    for (var k = 0; k <= f.numGlyphs; k++) {
      if (longLoca) { var v = offs[k]; loca[k * 4] = v >>> 24; loca[k * 4 + 1] = (v >>> 16) & 255; loca[k * 4 + 2] = (v >>> 8) & 255; loca[k * 4 + 3] = v & 255; }
      else { var h = offs[k] >> 1; loca[k * 2] = h >> 8; loca[k * 2 + 1] = h & 255; }
    }
    var head = f.b.slice(f.tables.head.off, f.tables.head.off + f.tables.head.len);
    head[50] = 0; head[51] = longLoca ? 1 : 0;
    head[8] = head[9] = head[10] = head[11] = 0;                         // checksumAdjustment, fixed below
    var tabs = [];
    Object.keys(f.tables).sort().forEach(function (t) {
      if (DROP[t]) return;
      var data = t === 'glyf' ? glyf : t === 'loca' ? loca : t === 'head' ? head : f.b.subarray(f.tables[t].off, f.tables[t].off + f.tables[t].len);
      tabs.push({ tag: t, data: data });
    });
    var nT = tabs.length, hdr = 12 + nT * 16, total = hdr;
    tabs.forEach(function (t) { total += (t.data.length + 3) & ~3; });
    var out = new Uint8Array(total);
    out.set(f.b.subarray(0, 4), 0);
    var es = 0, sr = 1; while (sr * 2 <= nT) { sr *= 2; es++; }
    out[4] = nT >> 8; out[5] = nT & 255;
    out[6] = (sr * 16) >> 8; out[7] = (sr * 16) & 255; out[8] = 0; out[9] = es;
    var rs = nT * 16 - sr * 16; out[10] = rs >> 8; out[11] = rs & 255;
    var off = hdr, headOff = 0;
    tabs.forEach(function (t, i) {
      var d = 12 + i * 16;
      for (var c = 0; c < 4; c++) out[d + c] = t.tag.charCodeAt(c);
      out.set(t.data, off);
      var cs = checksum(out, off, t.data.length);
      put32(out, d + 4, cs); put32(out, d + 8, off); put32(out, d + 12, t.data.length);
      if (t.tag === 'head') headOff = off;
      off += (t.data.length + 3) & ~3;
    });
    if (headOff) put32(out, headOff + 8, (0xB1B0AFBA - checksum(out, 0, out.length)) >>> 0);
    return out;
  }
  function put32(b, o, v) { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; }

  function fp(u) {
    var h1 = 0x811c9dc5, h2 = u.length;
    for (var i = 0; i < u.length; i++) { h1 = Math.imul(h1 ^ u[i], 0x01000193); h2 = Math.imul(h2 + u[i], 0x5bd1e995) ^ (h2 >>> 15); }
    return (h1 >>> 0) + ':' + (h2 >>> 0) + ':' + u.length;
  }

  // ── usage scan ───────────────────────────────────────────────────────────
  function decodeName(raw) {
    var s = raw.charAt(0) === '/' ? raw.slice(1) : raw;
    return s.replace(/#([0-9A-Fa-f]{2})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); });
  }

  /**
   * ctx: { doc, objs, Name, Ref, NULL, isStream, isDict, nameOf, decode(stream)->bytes|null,
   *        lex(bytes)->ops (throws), rootNum, progress }
   */
  async function subset(ctx) {
    var doc = ctx.doc, Name = ctx.Name, Ref = ctx.Ref, isStream = ctx.isStream, isDict = ctx.isDict;
    var R = function (v) { return doc.resolve(v); };
    var nameOf = function (v) { v = R(v); return v instanceof Name ? v.name : null; };
    var stats = { fonts: 0, before: 0, after: 0, skipped: [] };
    var usage = new Map();                 // font dict -> { codes:Set, unsafe:bool }
    var abort = null;
    function use(fd) { var u = usage.get(fd); if (!u) { u = { codes: new Set(), unsafe: false }; usage.set(fd, u); } return u; }
    function markScopeUnsafe(res) {
      var fonts = res && R(res.get('Font'));
      if (isDict(fonts)) fonts.forEach(function (v) { var fd = R(v); if (isDict(fd)) use(fd).unsafe = true; });
    }
    var lexCache = new Map();
    function opsOf(stm) {
      if (lexCache.has(stm)) return lexCache.get(stm);
      var ops = null;
      try { var d = ctx.decode(stm); if (d) ops = ctx.lex(d); } catch (e) { ops = null; }
      lexCache.set(stm, ops);
      return ops;
    }
    var scanned = new Set();
    function scan(ops, res, font, depth) {
      if (depth > 20) { abort = 'form nesting too deep'; return; }
      var stack = [], cur = font;
      var fontsDict = res ? R(res.get('Font')) : null;
      function show(bytes) {
        if (!cur) { abort = 'text shown with no font set'; return; }
        var u = use(cur);
        if (u.wide == null) {
          var st = nameOf(cur.get('Subtype'));
          u.wide = st === 'Type0';
          if (u.wide) { var enc = nameOf(cur.get('Encoding')); if (enc !== 'Identity-H' && enc !== 'Identity-V') u.unsafe = true; }
        }
        if (u.wide) { for (var i = 0; i + 1 < bytes.length; i += 2) u.codes.add((bytes[i] << 8) | bytes[i + 1]); if (bytes.length & 1) u.unsafe = true; }
        else for (var j = 0; j < bytes.length; j++) u.codes.add(bytes[j]);
      }
      for (var i = 0; i < ops.length && !abort; i++) {
        var o = ops[i], a = o.args;
        switch (o.op) {
          case 'q': stack.push(cur); break;
          case 'Q': if (stack.length) cur = stack.pop(); break;
          case 'Tf': {
            var nm = a[0] && a[0].t === '/' ? decodeName(a[0].s) : null;
            var fd = nm && isDict(fontsDict) ? R(fontsDict.get(nm)) : null;
            if (!isDict(fd)) { abort = 'unknown font /' + nm; break; }
            cur = fd; break;
          }
          case 'gs': {
            var gsn = a[0] && a[0].t === '/' ? decodeName(a[0].s) : null;
            var gss = res && R(res.get('ExtGState')), g = gsn && isDict(gss) ? R(gss.get(gsn)) : null;
            if (isDict(g) && g.has('Font')) { var fa = R(g.get('Font')); var gf = Array.isArray(fa) ? R(fa[0]) : null; if (isDict(gf)) { cur = gf; use(gf).unsafe = true; } }
            break;
          }
          case 'Tj': case "'": if (a.length && a[a.length - 1].t === 's') show(a[a.length - 1].b); break;
          case '"': if (a.length && a[a.length - 1].t === 's') show(a[a.length - 1].b); break;
          case 'TJ': if (a[0] && a[0].t === '[') a[0].v.forEach(function (t) { if (t.t === 's') show(t.b); }); break;
          case 'Do': {
            var xn = a[0] && a[0].t === '/' ? decodeName(a[0].s) : null;
            var xo = res && R(res.get('XObject')), x = xn && isDict(xo) ? R(xo.get(xn)) : null;
            if (isStream(x) && nameOf(x.dict.get('Subtype')) === 'Form') {
              var xres = R(x.dict.get('Resources')) || res;
              var xops = opsOf(x);
              scanned.add(x);
              if (!xops) { markScopeUnsafe(xres); if (cur) use(cur).unsafe = true; }
              else scan(xops, isDict(xres) ? xres : null, cur, depth + 1);
            }
            break;
          }
        }
      }
    }
    // pages + annotation appearances
    var pages;
    try { pages = doc.collectPages(); } catch (e) { return stats; }
    for (var pi = 0; pi < pages.length && !abort; pi++) {
      var pg = R(pages[pi].ref), res = R(pages[pi].inherited.Resources);
      var contents = R(pg.get('Contents')), list = Array.isArray(contents) ? contents.map(R) : (contents ? [contents] : []);
      var all = [], ok = true;
      for (var ci = 0; ci < list.length; ci++) {
        if (!isStream(list[ci])) continue;
        scanned.add(list[ci]);
        var ops = opsOf(list[ci]);
        if (!ops) { ok = false; break; }
        all = all.concat(ops);
      }
      if (!ok) markScopeUnsafe(isDict(res) ? res : null);
      else scan(all, isDict(res) ? res : null, null, 0);
      var annots = R(pg.get('Annots'));
      (Array.isArray(annots) ? annots : []).forEach(function (ar) {
        var an = R(ar), ap = isDict(an) ? R(an.get('AP')) : null;
        if (!isDict(ap)) return;
        ap.forEach(function (v) {
          v = R(v);
          var streams = isStream(v) ? [v] : (isDict(v) ? Array.from(v.values()).map(R).filter(isStream) : []);
          streams.forEach(function (s) {
            scanned.add(s);
            var sres = R(s.dict.get('Resources')), sops = opsOf(s);
            if (!sops) markScopeUnsafe(sres); else scan(sops, isDict(sres) ? sres : null, null, 0);
          });
        });
      });
      if (ctx.progress && (pi & 15) === 0) { ctx.progress(pi, pages.length); await new Promise(function (r) { setTimeout(r, 0); }); }
    }
    // everything else that holds content, standalone with its own resources
    ctx.objs.forEach(function (v) {
      if (abort || !isStream(v) || scanned.has(v)) return;
      var st = nameOf(v.dict.get('Subtype')), pt = R(v.dict.get('PatternType'));
      if (st !== 'Form' && pt !== 1) return;
      var sres = R(v.dict.get('Resources')), sops = opsOf(v);
      if (!sops) markScopeUnsafe(sres); else scan(sops, isDict(sres) ? sres : null, null, 0);
    });
    ctx.objs.forEach(function (v) {                                      // Type 3 glyph procedures
      if (abort || !isDict(v) || nameOf(v.get('Subtype')) !== 'Type3') return;
      var procs = R(v.get('CharProcs')), tres = R(v.get('Resources'));
      if (isDict(procs)) procs.forEach(function (p) {
        p = R(p);
        if (!isStream(p)) return;
        var pops = opsOf(p);
        if (!pops) markScopeUnsafe(tres); else scan(pops, isDict(tres) ? tres : null, null, 0);
      });
    });
    if (abort) { stats.skipped.push('all: ' + abort); return stats; }
    // fonts of fillable fields stay whole
    var root = R(doc.trailer.get('Root')), af = isDict(root) ? R(root.get('AcroForm')) : null;
    var dr = isDict(af) ? R(af.get('DR')) : null;
    markScopeUnsafe(isDict(dr) ? dr : null);

    // font program -> required glyphs
    var programs = new Map();             // FontFile2 stream -> { gids:Set|null(unsafe), fonts:[] }
    function prog(stm) { var p = programs.get(stm); if (!p) { p = { needs: [], unsafe: false }; programs.set(stm, p); } return p; }
    // every font dict pointing at a program must be accounted for
    ctx.objs.forEach(function (v) {
      if (!isDict(v) || nameOf(v.get('Type')) !== 'Font') return;
      var st = nameOf(v.get('Subtype'));
      if (st === 'TrueType') {
        var fdsc = R(v.get('FontDescriptor')), ff = isDict(fdsc) ? R(fdsc.get('FontFile2')) : null;
        if (isStream(ff)) prog(ff).needs.push({ kind: 'simple', font: v, desc: fdsc });
      } else if (st === 'Type0') {
        var desc = R(v.get('DescendantFonts')), cf = Array.isArray(desc) ? R(desc[0]) : null;
        if (!isDict(cf) || nameOf(cf.get('Subtype')) !== 'CIDFontType2') return;
        var cdsc = R(cf.get('FontDescriptor')), cff = isDict(cdsc) ? R(cdsc.get('FontFile2')) : null;
        if (isStream(cff)) prog(cff).needs.push({ kind: 'cid', font: v, cid: cf });
      } else if (st === 'CIDFontType2') {
        // reached through a Type0 above; a CID font used directly is invalid anyway
      }
    });

    // identical programs (the same font embedded many times, common in merged
    // files) are subset ONCE with the union of their glyphs, so the copies stay
    // identical and the dedupe step still stores them once
    var groups = new Map();
    programs.forEach(function (p, stm) {
      var raw;
      try { raw = ctx.decode(stm); } catch (e) { raw = null; }
      if (!raw) return;
      var key = fp(raw), gr = groups.get(key);
      if (!gr) { gr = { raw: raw, streams: [], needs: [] }; groups.set(key, gr); }
      gr.streams.push(stm);
      gr.needs = gr.needs.concat(p.needs);
    });
    var done = 0;
    for (var entry of groups) {
      var p = entry[1], raw = p.raw;
      if (p.needs.some(function (n) { var u = usage.get(n.font); return u && u.unsafe; })) { stats.skipped.push('font used where it cannot be tracked'); continue; }
      var f = parseSfnt(raw);
      if (!f) continue;
      var keep = new Set([0]), cm = null, post = null;
      for (var ni = 0; ni < p.needs.length; ni++) {
        var need = p.needs[ni], u = usage.get(need.font);
        if (!u || !u.codes.size) continue;
        if (need.kind === 'cid') {
          var map = R(need.cid.get('CIDToGIDMap')), mapBytes = null;
          if (isStream(map)) { try { mapBytes = ctx.decode(map); } catch (e) { mapBytes = null; } if (!mapBytes) { keep = null; break; } }
          u.codes.forEach(function (cid) {
            if (mapBytes) { if (cid * 2 + 1 < mapBytes.length) keep.add((mapBytes[cid * 2] << 8) | mapBytes[cid * 2 + 1]); }
            else keep.add(cid);
          });
        } else {
          if (!cm) { cm = parseCmaps(f); post = postNames(f); }
          var enc = R(need.font.get('Encoding')), diffs = new Map();
          if (isDict(enc)) {
            var da = R(enc.get('Differences')), code = 0;
            (Array.isArray(da) ? da : []).forEach(function (x) { x = R(x); if (typeof x === 'number') code = x; else if (x instanceof Name) { diffs.set(code, x.name); code++; } });
          }
          u.codes.forEach(function (c) {
            var t30 = cm['3,0'], t10 = cm['1,0'], t31 = cm['3,1'] || cm['0,3'] || cm['0,4'] || cm['3,10'];
            if (t30) [c, 0xF000 + c, 0xF100 + c, 0xF200 + c].forEach(function (k) { var g = t30.get(k); if (g) keep.add(g); });
            if (t10) { var g10 = t10.get(c); if (g10) keep.add(g10); }
            var unis = codeUnicodes(c), dn = diffs.get(c);
            if (dn) {
              var un = nameUnicode(dn); if (un) unis.push(un);
              if (post.has(dn)) keep.add(post.get(dn));
              var gm = /^(?:g|glyph|index)(\d+)$/.exec(dn); if (gm) keep.add(+gm[1]);
            }
            if (t31) unis.forEach(function (x) { var g = t31.get(x); if (g) keep.add(g); });
            if (!t30 && !t10 && !t31) keep.add(c);                       // no usable cmap: code = glyph id
          });
        }
      }
      if (!keep) continue;
      if (keep.size > 1) {
        if (!cm) { cm = parseCmaps(f); post = postNames(f); }
        var uniMap = cm['3,1'] || cm['0,3'] || cm['0,4'] || cm['3,10'];
        if (uniMap) for (var ai = 0; ai < AUTOFIT_REF.length; ai++) { var ag = uniMap.get(AUTOFIT_REF.charCodeAt(ai)); if (ag) keep.add(ag); }
      }
      if (keep.size === 1) continue;            // no usage found at all: leave it alone
      // composite components
      var queue = Array.from(keep);
      while (queue.length) { var g0 = queue.pop(); if (g0 >= f.numGlyphs) continue; componentsOf(f, g0).forEach(function (c) { if (!keep.has(c)) { keep.add(c); queue.push(c); } }); }
      var out;
      try { out = writeSubset(f, keep); } catch (e) { continue; }
      // re-parse and confirm every kept glyph is byte-identical
      var f2 = parseSfnt(out), ok = !!f2 && f2.numGlyphs === f.numGlyphs;
      if (ok) keep.forEach(function (g) {
        if (!ok || g >= f.numGlyphs) return;
        var a = glyphBytes(f, g), b = glyphBytes(f2, g);
        if (!a !== !b) { ok = false; return; }
        if (a) for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) { ok = false; return; }
      });
      if (!ok || out.length >= raw.length) continue;
      p.streams.forEach(function (stm) {
        stats.before += raw.length; stats.after += out.length; stats.fonts++;
        stm.raw = out;
        ['Filter', 'DecodeParms', 'DP', 'DL'].forEach(function (k) { stm.dict.delete(k); });
        stm.dict.set('Length1', out.length);
        stm.dict.set('Length', out.length);
      });
      if (++done % 4 === 0) await new Promise(function (r) { setTimeout(r, 0); });
    }
    return stats;
  }

  G.__pdfOptimizeFonts = { subset: subset, _parseSfnt: parseSfnt };
})();
