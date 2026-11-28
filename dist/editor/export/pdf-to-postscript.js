// PDF → PostScript exporter (non-flattened): text stays TEXT, vector stays VECTOR,
// images stay IMAGES. Translates each page's PDF content stream into PostScript
// operators, re-embedding every font as a real Type 1 program built from the
// glyph outlines KeyPDF already parsed (window.fontCache entries). Exposes
// window.__pdfToPostScript() -> Promise<Uint8Array> operating on the loaded doc.
//
// Font model: each PDF font → one (or more, if >256 glyphs) Type 1 font we emit
// ourselves. We own the /Encoding so we can remap the content's show-strings —
// simple fonts keep their 1-byte codes; CID/Identity-H 2-byte codes get remapped
// to 1-byte slots. Outlines come from the embedded TrueType (FontFile2); no CFF
// in scope yet (none in the target corpus). Glyph advance = the PDF's own width
// so `show` reproduces PDF spacing; TJ adjustments become rmoveto kerning.
(function (global) {
  'use strict';

  // ---- small helpers --------------------------------------------------------
  function u8FromLatin1(s) { var b = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff; return b; }
  function concatU8(list) { var n = 0, i; for (i = 0; i < list.length; i++) n += list[i].length; var out = new Uint8Array(n), p = 0; for (i = 0; i < list.length; i++) { out.set(list[i], p); p += list[i].length; } return out; }
  function fnum(x) { if (!isFinite(x)) return '0'; var s = (Math.round(x * 1000) / 1000).toString(); return s; }
  function psName(s) { return String(s || 'Font').replace(/[^A-Za-z0-9_.-]/g, '_'); }
  function psString(bytes) {
    // Emit a PostScript ( ) literal string from raw byte codes, escaping specials.
    var out = '(';
    for (var i = 0; i < bytes.length; i++) {
      var c = bytes[i];
      if (c === 0x28 || c === 0x29 || c === 0x5c) out += '\\' + String.fromCharCode(c);
      else if (c < 32 || c > 126) out += '\\' + c.toString(8).padStart(3, '0');
      else out += String.fromCharCode(c);
    }
    return out + ')';
  }

  // ---- TrueType glyf outline reader -----------------------------------------
  // Returns { unitsPerEm, bbox, glyph(gid)->{contours:[[{x,y,on}]], adv} }.
  function parseTrueType(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var BL = bytes.byteLength;
    // Bounds-safe readers: a truncated/malformed embedded font must never throw
    // (a DataView RangeError would abort the ENTIRE export). Out-of-range → 0.
    function u16(o) { return (o >= 0 && o + 2 <= BL) ? dv.getUint16(o) : 0; }
    function i16(o) { return (o >= 0 && o + 2 <= BL) ? dv.getInt16(o) : 0; }
    function u32(o) { return (o >= 0 && o + 4 <= BL) ? dv.getUint32(o) : 0; }
    function i8(o) { return (o >= 0 && o < BL) ? dv.getInt8(o) : 0; }
    var numTables = u16(4), tables = {}, i;
    for (i = 0; i < numTables; i++) {
      var rec = 12 + i * 16;
      var tag = String.fromCharCode(bytes[rec], bytes[rec + 1], bytes[rec + 2], bytes[rec + 3]);
      tables[tag] = { off: u32(rec + 8), len: u32(rec + 12) };
    }
    if (!tables['glyf'] || !tables['loca'] || !tables['head']) return null;
    var head = tables['head'].off;
    var unitsPerEm = u16(head + 18) || 1000;
    var indexToLocFormat = i16(head + 50);
    var maxp = tables['maxp'].off, numGlyphs = u16(maxp + 4);
    var loca = tables['loca'].off, glyf = tables['glyf'].off;
    var locaOff = function (g) { return indexToLocFormat === 0 ? u16(loca + g * 2) * 2 : u32(loca + g * 4); };
    // hmtx advances
    var numHM = tables['hhea'] ? u16(tables['hhea'].off + 34) : 0;
    var hmtx = tables['hmtx'] ? tables['hmtx'].off : 0;
    function advance(g) { if (!hmtx || !numHM) return unitsPerEm; var idx = g < numHM ? g : numHM - 1; return u16(hmtx + idx * 4); }

    function readGlyph(gid, depth) { try { return readGlyphUnsafe(gid, depth); } catch (e) { return { contours: [], adv: advance(gid) }; } }
    function readGlyphUnsafe(gid, depth) {
      if (gid < 0 || gid >= numGlyphs || depth > 5) return { contours: [], adv: advance(gid) };
      var start = glyf + locaOff(gid), end = glyf + locaOff(gid + 1);
      if (end <= start) return { contours: [], adv: advance(gid) };
      var nc = dv.getInt16(start);
      var contours = [];
      if (nc < 0) {
        // composite glyph
        var o = start + 10; var MORE = 1;
        while (MORE) {
          var flags = u16(o), cgid = u16(o + 2); o += 4;
          var arg1, arg2;
          if (flags & 1) { arg1 = dv.getInt16(o); arg2 = dv.getInt16(o + 2); o += 4; }
          else { arg1 = dv.getInt8(o); arg2 = dv.getInt8(o + 1); o += 2; }
          var a = 1, b = 0, c = 0, d = 1;
          if (flags & 8) { a = d = dv.getInt16(o) / 16384; o += 2; }
          else if (flags & 0x40) { a = dv.getInt16(o) / 16384; d = dv.getInt16(o + 2) / 16384; o += 4; }
          else if (flags & 0x80) { a = dv.getInt16(o) / 16384; b = dv.getInt16(o + 2) / 16384; c = dv.getInt16(o + 4) / 16384; d = dv.getInt16(o + 6) / 16384; o += 8; }
          var dx = (flags & 2) ? arg1 : 0, dy = (flags & 2) ? arg2 : 0;
          var sub = readGlyph(cgid, depth + 1);
          for (var k = 0; k < sub.contours.length; k++) {
            contours.push(sub.contours[k].map(function (p) { return { x: a * p.x + c * p.y + dx, y: b * p.x + d * p.y + dy, on: p.on }; }));
          }
          MORE = flags & 0x20;
        }
        return { contours: contours, adv: advance(gid) };
      }
      var endPts = [], p = start + 10;
      for (var j = 0; j < nc; j++) { endPts.push(u16(p)); p += 2; }
      var numPts = endPts[nc - 1] + 1;
      var insLen = u16(p); p += 2 + insLen;
      var flags2 = [];
      while (flags2.length < numPts) { var f = bytes[p++]; flags2.push(f); if (f & 8) { var r = bytes[p++]; while (r-- > 0) flags2.push(f); } }
      var xs = [], x = 0;
      for (j = 0; j < numPts; j++) { var ff = flags2[j]; if (ff & 2) { var d0 = bytes[p++]; x += (ff & 16) ? d0 : -d0; } else if (!(ff & 16)) { x += dv.getInt16(p); p += 2; } xs.push(x); }
      var ys = [], y = 0;
      for (j = 0; j < numPts; j++) { var ff2 = flags2[j]; if (ff2 & 4) { var d1 = bytes[p++]; y += (ff2 & 32) ? d1 : -d1; } else if (!(ff2 & 32)) { y += dv.getInt16(p); p += 2; } ys.push(y); }
      var s = 0;
      for (j = 0; j < nc; j++) {
        var pts = [];
        for (var m = s; m <= endPts[j]; m++) pts.push({ x: xs[m], y: ys[m], on: !!(flags2[m] & 1) });
        contours.push(pts);
        s = endPts[j] + 1;
      }
      return { contours: contours, adv: advance(gid) };
    }
    return { unitsPerEm: unitsPerEm, numGlyphs: numGlyphs, glyph: readGlyph, advance: advance,
      bbox: [i16(head + 36), i16(head + 38), i16(head + 40), i16(head + 42)] };
  }

  // Convert TrueType quadratic contours → cubic path segments in 1000-em units.
  // Returns list of subpaths: {move:[x,y], segs:[{t:'l',p:[x,y]} | {t:'c',p:[..6]}]}.
  function contoursToCubic(contours, scale) {
    var paths = [];
    for (var i = 0; i < contours.length; i++) {
      var pts = contours[i]; if (!pts.length) continue;
      // ensure starts on-curve
      var start = 0; while (start < pts.length && !pts[start].on) start++;
      var ordered;
      if (start === pts.length) {
        // all off-curve: synthesize on-curve midpoints
        ordered = [];
        for (var k = 0; k < pts.length; k++) { var a = pts[k], b = pts[(k + 1) % pts.length]; ordered.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true }); ordered.push(b); }
      } else {
        ordered = pts.slice(start).concat(pts.slice(0, start));
      }
      var sx = ordered[0].x * scale, sy = ordered[0].y * scale;
      var path = { move: [sx, sy], segs: [] };
      var cur = { x: ordered[0].x, y: ordered[0].y };
      var n = ordered.length, idx = 1;
      while (idx <= n) {
        var pt = ordered[idx % n];
        if (pt.on) { path.segs.push({ t: 'l', p: [pt.x * scale, pt.y * scale] }); cur = pt; idx++; }
        else {
          var next = ordered[(idx + 1) % n];
          var nOn = next.on ? next : { x: (pt.x + next.x) / 2, y: (pt.y + next.y) / 2 };
          // quad (cur -> pt -> nOn) → cubic
          var c1x = cur.x + 2 / 3 * (pt.x - cur.x), c1y = cur.y + 2 / 3 * (pt.y - cur.y);
          var c2x = nOn.x + 2 / 3 * (pt.x - nOn.x), c2y = nOn.y + 2 / 3 * (pt.y - nOn.y);
          path.segs.push({ t: 'c', p: [c1x * scale, c1y * scale, c2x * scale, c2y * scale, nOn.x * scale, nOn.y * scale] });
          cur = nOn; idx += next.on ? 2 : 1;
        }
      }
      paths.push(path);
    }
    return paths;
  }

  // Convert the cubic commands produced by text/cff.js to the compact path
  // representation consumed by the Type 1 serializer. Coordinates stay in the
  // CFF font's native units, just like TrueType outlines above.
  function cffPathToCubic(commands) {
    var paths = [], path = null;
    commands = commands || [];
    for (var i = 0; i < commands.length; i++) {
      var c = commands[i], op = String(c.cmd || '').toUpperCase();
      if (op === 'M') {
        path = { move: [c.x || 0, c.y || 0], segs: [] };
        paths.push(path);
      } else if (op === 'L' && path) {
        path.segs.push({ t: 'l', p: [c.x || 0, c.y || 0] });
      } else if (op === 'C' && path) {
        path.segs.push({ t: 'c', p: [c.x1 || 0, c.y1 || 0, c.x2 || 0, c.y2 || 0, c.x3 || 0, c.y3 || 0] });
      }
      // Z is implicit: buildType1 closes every collected subpath.
    }
    return paths;
  }

  // ---- Type 1 font serializer -----------------------------------------------
  // glyphs: [{name, code, adv1000, paths}]  (paths from contoursToCubic)
  function buildType1(fontName, glyphs, fontBBox, upm) {
    upm = upm || 1000;
    // Type 1 charstring number encoding.
    function encNum(v) {
      v = Math.round(v);
      if (v >= -107 && v <= 107) return [v + 139];
      if (v >= 108 && v <= 1131) { v -= 108; return [(v >> 8) + 247, v & 255]; }
      if (v >= -1131 && v <= -108) { v = -v - 108; return [(v >> 8) + 251, v & 255]; }
      return [255, (v >> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
    }
    function charstring(g) {
      var cs = [], cx = 0, cy = 0, i, seg;
      // hsbw: sidebearing 0, width = advance (native units, matching FontMatrix)
      cs = cs.concat(encNum(0), encNum(g.advNative != null ? g.advNative : g.adv1000), [13]);
      for (i = 0; i < g.paths.length; i++) {
        var pth = g.paths[i];
        var dx = pth.move[0] - cx, dy = pth.move[1] - cy;
        cs = cs.concat(encNum(dx), encNum(dy), [21]); // rmoveto
        cx = pth.move[0]; cy = pth.move[1];
        for (var j = 0; j < pth.segs.length; j++) {
          seg = pth.segs[j];
          if (seg.t === 'l') { cs = cs.concat(encNum(seg.p[0] - cx), encNum(seg.p[1] - cy), [5]); cx = seg.p[0]; cy = seg.p[1]; }
          else {
            var d1x = seg.p[0] - cx, d1y = seg.p[1] - cy;
            var d2x = seg.p[2] - seg.p[0], d2y = seg.p[3] - seg.p[1];
            var d3x = seg.p[4] - seg.p[2], d3y = seg.p[5] - seg.p[3];
            cs = cs.concat(encNum(d1x), encNum(d1y), encNum(d2x), encNum(d2y), encNum(d3x), encNum(d3y), [8]);
            cx = seg.p[4]; cy = seg.p[5];
          }
        }
        cs = cs.concat([9]); // closepath
      }
      cs = cs.concat([14]); // endchar
      return cs;
    }
    function csEncrypt(charstr, R) {
      var lenIV = 4, out = [], c1 = 52845, c2 = 22719, r = R, i;
      var data = new Array(lenIV).fill(0).concat(charstr);
      for (i = 0; i < data.length; i++) { var c = data[i]; var e = c ^ (r >> 8); e &= 255; out.push(e); r = ((e + r) * c1 + c2) & 0xffff; }
      return out;
    }
    // Build the private portion (cleartext, then eexec-encrypted) — canonical
    // Type 1 layout: Private holds RD/ND/NP + hints; CharStrings is a TOP-LEVEL
    // font-dict entry (via `2 index`), closed with `end end readonly put put`.
    var priv = '';
    priv += 'dup\n/Private 15 dict dup begin\n';
    priv += '/RD {string currentfile exch readstring pop} executeonly def\n';
    priv += '/ND {noaccess def} executeonly def\n';
    priv += '/NP {noaccess put} executeonly def\n';
    priv += '/BlueValues [] def\n/MinFeature {16 16} def\n/password 5839 def\n/lenIV 4 def\n';
    priv += '2 index /CharStrings ' + (glyphs.length + 1) + ' dict dup begin\n';
    // .notdef
    var notdef = csEncrypt([].concat(encNum(0), encNum(0), [13, 14]), 4330);
    priv += '/.notdef ' + notdef.length + ' RD ' + String.fromCharCode.apply(null, notdef) + ' ND\n';
    for (var gi = 0; gi < glyphs.length; gi++) {
      var enc = csEncrypt(charstring(glyphs[gi]), 4330);
      priv += '/' + glyphs[gi].name + ' ' + enc.length + ' RD ' + String.fromCharCode.apply(null, enc) + ' ND\n';
    }
    priv += 'end end\nreadonly put\nput\n';
    priv += 'dup /FontName get exch definefont pop\nmark currentfile closefile\n';
    // eexec-encrypt the private portion (binary), then hex-encode for PFA.
    var privBytes = []; for (var pi = 0; pi < priv.length; pi++) privBytes.push(priv.charCodeAt(pi) & 255);
    var eexecEnc = (function () {
      var c1 = 52845, c2 = 22719, r = 55665, out = [], data = [0, 0, 0, 0].concat(privBytes);
      for (var i = 0; i < data.length; i++) { var c = data[i]; var e = (c ^ (r >> 8)) & 255; out.push(e); r = ((e + r) * c1 + c2) & 0xffff; }
      return out;
    })();
    var hex = ''; for (var hi = 0; hi < eexecEnc.length; hi++) { hex += (eexecEnc[hi] < 16 ? '0' : '') + eexecEnc[hi].toString(16); if ((hi + 1) % 32 === 0) hex += '\n'; }

    // Encoding vector.
    var encLines = '/Encoding 256 array\n0 1 255 {1 index exch /.notdef put} for\n';
    for (var ei = 0; ei < glyphs.length; ei++) { if (glyphs[ei].code >= 0 && glyphs[ei].code <= 255) encLines += 'dup ' + glyphs[ei].code + ' /' + glyphs[ei].name + ' put\n'; }
    encLines += 'readonly def\n';

    var head = '';
    // NB: no bare "%!..." line here — a mid-document line starting with %! makes
    // strict DSC interpreters (macOS Preview/Quartz) treat it as a new document,
    // so the font never defines and the page renders blank. The font body below
    // defines the font on its own; emitFonts() wraps it in %%BeginResource.
    head += '11 dict begin\n';
    head += '/FontInfo 4 dict dup begin /FontName (' + fontName + ') def /FullName (' + fontName + ') def /ItalicAngle 0 def /isFixedPitch false def end def\n';
    head += '/FontName /' + fontName + ' def\n/FontType 1 def\n/PaintType 0 def\n';
    head += '/FontMatrix [' + (1 / upm) + ' 0 0 ' + (1 / upm) + ' 0 0] def\n';
    head += '/FontBBox {' + fontBBox.map(function (n) { return Math.round(n); }).join(' ') + '} def\n';
    head += encLines;
    head += 'currentdict end\ncurrentfile eexec\n';
    var zeros = new Array(65).join('0');
    var tail = '\n' + zeros + '\n' + zeros + '\n' + zeros + '\n' + zeros + '\n' + zeros + '\n' + zeros + '\n' + zeros + '\n' + zeros + '\ncleartomark\n';
    return head + hex + tail;
  }

  // ---- Type 42 (raw TrueType) font emitter ----------------------------------
  // Renders IDENTICALLY to gs's rendering of the original embedded TrueType (same
  // rasteriser, same hinting) — unlike Type1 which re-approximates the outlines.
  // glyphs: [{name, code, gid}]. ttfBytes = the embedded sfnt.
  function buildType42(fontName, glyphs, ttfBytes, unitsPerEm, bbox) {
    // sfnts: hex strings of ≤65534-byte chunks (PS binary strings max 65535).
    var CH = 65534, sfnts = '';
    for (var off = 0; off < ttfBytes.length; off += CH) {
      var end = Math.min(off + CH, ttfBytes.length), s = '<';
      for (var i = off; i < end; i++) { var b = ttfBytes[i]; s += (b < 16 ? '0' : '') + b.toString(16); if ((i - off) % 40 === 39) s += '\n'; }
      sfnts += s + '>\n';   // exact bytes; strings concatenate to the raw sfnt
    }
    var enc = '/Encoding 256 array\n0 1 255 {1 index exch /.notdef put} for\n';
    var cs = '/CharStrings ' + (glyphs.length + 2) + ' dict dup begin\n/.notdef 0 def\n';
    for (var g = 0; g < glyphs.length; g++) {
      if (glyphs[g].code >= 0 && glyphs[g].code <= 255) enc += 'dup ' + glyphs[g].code + ' /' + glyphs[g].name + ' put\n';
      cs += '/' + glyphs[g].name + ' ' + glyphs[g].gid + ' def\n';
    }
    enc += 'readonly def\n'; cs += 'end readonly def\n';
    var upm = unitsPerEm || 1000;
    var out = '';
    out += '11 dict begin\n/FontName /' + fontName + ' def\n/FontType 42 def\n/PaintType 0 def\n';
    out += '/FontMatrix [' + (1 / upm) + ' 0 0 ' + (1 / upm) + ' 0 0] def\n';
    out += '/FontBBox [' + bbox.map(function (n) { return Math.round(n); }).join(' ') + '] def\n';
    out += enc + cs;
    out += '/sfnts [\n' + sfnts + '] def\n';
    out += 'FontName currentdict end definefont pop\n';
    return out;
  }

  // ---- embedded-font cmap reader (simple fonts: code/unicode -> gid) ---------
  function readCmap(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var nt = dv.getUint16(4), i, cmapOff = 0;
    for (i = 0; i < nt; i++) { var r = 12 + i * 16; if (String.fromCharCode(bytes[r], bytes[r + 1], bytes[r + 2], bytes[r + 3]) === 'cmap') cmapOff = dv.getUint32(r + 8); }
    if (!cmapOff) return null;
    var nsub = dv.getUint16(cmapOff + 2), subs = {};
    for (i = 0; i < nsub; i++) { var pid = dv.getUint16(cmapOff + 4 + i * 8), eid = dv.getUint16(cmapOff + 6 + i * 8), off = cmapOff + dv.getUint32(cmapOff + 8 + i * 8); subs[pid + '_' + eid] = off; }
    function parseSub(off) {
      var map = {}; if (!off) return map; var fmt = dv.getUint16(off);
      if (fmt === 0) { for (var c = 0; c < 256; c++) map[c] = bytes[off + 6 + c]; }
      else if (fmt === 6) { var first = dv.getUint16(off + 6), cnt = dv.getUint16(off + 8); for (var k = 0; k < cnt; k++) map[first + k] = dv.getUint16(off + 10 + k * 2); }
      else if (fmt === 4) {
        var segX2 = dv.getUint16(off + 6), seg = segX2 / 2, endO = off + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
        for (var s = 0; s < seg; s++) { var end = dv.getUint16(endO + s * 2), start = dv.getUint16(startO + s * 2), delta = dv.getUint16(deltaO + s * 2), ro = dv.getUint16(rangeO + s * 2);
          for (var cc = start; cc <= end && cc !== 0xffff; cc++) { var g; if (ro === 0) g = (cc + delta) & 0xffff; else { var gi = dv.getUint16(rangeO + s * 2 + ro + (cc - start) * 2); g = gi === 0 ? 0 : (gi + delta) & 0xffff; } if (g) map[cc] = g; } }
      } else if (fmt === 12) {
        var ng = dv.getUint32(off + 12); for (var gg = 0; gg < ng; gg++) { var b = off + 16 + gg * 12, sc = dv.getUint32(b), ec = dv.getUint32(b + 4), sg = dv.getUint32(b + 8); for (var ch = sc; ch <= ec; ch++) map[ch] = sg + (ch - sc); }
      }
      return map;
    }
    return { byCode: parseSub(subs['1_0'] || subs['3_0'] || 0), byUnicode: parseSub(subs['3_1'] || subs['0_3'] || subs['0_4'] || subs['0_6'] || 0) };
  }

  // ---- content-stream tokenizer ---------------------------------------------
  function tokenizeContent(s) {
    var toks = [], i = 0, n = s.length;
    function isDelim(c) { return c === '(' || c === ')' || c === '<' || c === '>' || c === '[' || c === ']' || c === '{' || c === '}' || c === '/' || c === '%'; }
    while (i < n) {
      var c = s[i];
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0') { i++; continue; }
      if (c === '%') { while (i < n && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
      if (c === '(') { // literal string
        var depth = 1, bytes = [], j = i + 1;
        while (j < n && depth > 0) { var ch = s[j];
          if (ch === '\\') { var e = s[j + 1]; j += 2;
            if (e === 'n') bytes.push(10); else if (e === 'r') bytes.push(13); else if (e === 't') bytes.push(9); else if (e === 'b') bytes.push(8); else if (e === 'f') bytes.push(12);
            else if (e === '(' ) bytes.push(40); else if (e === ')') bytes.push(41); else if (e === '\\') bytes.push(92);
            else if (e >= '0' && e <= '7') { var oct = e; if (s[j] >= '0' && s[j] <= '7') { oct += s[j]; j++; if (s[j] >= '0' && s[j] <= '7') { oct += s[j]; j++; } } bytes.push(parseInt(oct, 8) & 255); }
            else if (e === '\n') { } else if (e === '\r') { if (s[j] === '\n') j++; } else bytes.push(e.charCodeAt(0)); continue; }
          if (ch === '(') { depth++; bytes.push(40); j++; continue; }
          if (ch === ')') { depth--; if (depth === 0) { j++; break; } bytes.push(41); j++; continue; }
          bytes.push(ch.charCodeAt(0) & 255); j++;
        }
        toks.push({ t: 'str', v: bytes }); i = j; continue;
      }
      if (c === '<' && s[i + 1] === '<') { toks.push({ t: 'op', v: '<<' }); i += 2; continue; }
      if (c === '>' && s[i + 1] === '>') { toks.push({ t: 'op', v: '>>' }); i += 2; continue; }
      if (c === '<') { var hx = ''; var k = i + 1; while (k < n && s[k] !== '>') { if (/[0-9A-Fa-f]/.test(s[k])) hx += s[k]; k++; } if (hx.length % 2) hx += '0'; var hb = []; for (var h = 0; h < hx.length; h += 2) hb.push(parseInt(hx.substr(h, 2), 16)); toks.push({ t: 'str', v: hb }); i = k + 1; continue; }
      if (c === '[') { toks.push({ t: 'op', v: '[' }); i++; continue; }
      if (c === ']') { toks.push({ t: 'op', v: ']' }); i++; continue; }
      if (c === '/') { var nm = ''; i++; while (i < n && !/[\s()<>\[\]{}\/%]/.test(s[i])) { nm += s[i]; i++; } toks.push({ t: 'name', v: nm }); continue; }
      // number or operator token
      var tk = ''; while (i < n && !/[\s()<>\[\]{}\/%]/.test(s[i])) { tk += s[i]; i++; }
      if (tk === '') { i++; continue; }
      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tk)) toks.push({ t: 'num', v: parseFloat(tk) });
      else toks.push({ t: 'op', v: tk });
    }
    return toks;
  }

  // ---- matrix helpers -------------------------------------------------------
  function matMul(a, b) { return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]]; }
  function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
  function scaleOf(m) { return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1; }

  // ---- document font registry (build Type 1 lazily from used glyphs) --------
  function makeFontRegistry() {
    var byEntry = new Map();   // entry -> record
    var counter = 0;
    function toU8(entry) {
      if (entry.ttfBytes instanceof Uint8Array) return entry.ttfBytes;
      if (typeof entry.ttf === 'string') { var b = new Uint8Array(entry.ttf.length); for (var i = 0; i < entry.ttf.length; i++) b[i] = entry.ttf.charCodeAt(i) & 255; return b; }
      return null;
    }
    function binaryU8(value) {
      if (value instanceof Uint8Array) return value;
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      if (typeof value === 'string') { var b = new Uint8Array(value.length); for (var i = 0; i < value.length; i++) b[i] = value.charCodeAt(i) & 255; return b; }
      return null;
    }
    function cffU8(entry, sfntBytes) {
      var direct = binaryU8(entry.cffBytes) || binaryU8(entry.cff);
      if (direct) return direct;
      if (sfntBytes && typeof global.extractCFFTableFromOpenTypeBytes === 'function') {
        try { return global.extractCFFTableFromOpenTypeBytes(sfntBytes); } catch (e) { }
      }
      return null;
    }
    function type1U8(entry) { return binaryU8(entry.type1Bytes) || binaryU8(entry.type1); }
    function bytesLatin1(bytes) {
      var out = '', chunk = 0x8000;
      for (var i = 0; i < bytes.length; i += chunk) out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      return out;
    }
    // A PDF-embedded Type1 (FontFile) program carries its eexec section as RAW
    // BINARY. Ghostscript auto-detects binary eexec, but strict interpreters
    // (macOS Preview/Quartz, Adobe) inlining a Type1 font in a .ps document
    // expect the ASCII-HEX (PFA) form — a binary eexec makes them fail to
    // decrypt the font and silently fall back to a default face ("font
    // disappeared"). Convert the binary eexec to hex so the emitted font is
    // portable. Returns null (caller emits verbatim) when the program is
    // already hex, or the eexec/trailer boundaries can't be found confidently.
    function type1ToPFA(bytes) {
      try {
        var s = bytesLatin1(bytes);
        var eIdx = s.indexOf('eexec');
        if (eIdx < 0) return null;
        var binStart = eIdx + 5;
        while (binStart < s.length && (s.charCodeAt(binStart) === 0x20 || s.charCodeAt(binStart) === 0x09 ||
          s.charCodeAt(binStart) === 0x0d || s.charCodeAt(binStart) === 0x0a)) binStart++;
        // Standard Type1 clear-text trailer: 512 zeros (8×64) + cleartomark.
        // PDF FontFile streams frequently OMIT this (Length3 = 0) — legal for a
        // PDF consumer that knows the segment lengths, but a standalone PS font
        // needs it, so we synthesize it when absent (e.g. dvips/LaTeX Computer
        // Modern subsets). Without this the whole font was dropped to Helvetica
        // and every glyph advance/shape came out wrong.
        var zrow = '0000000000000000000000000000000000000000000000000000000000000000';
        var STD_TRAILER = zrow + '\n' + zrow + '\n' + zrow + '\n' + zrow + '\n' + zrow + '\n' + zrow + '\n' + zrow + '\n' + zrow + '\ncleartomark\n';
        // Locate an existing clear-text trailer (long run of ASCII '0' before cleartomark).
        var ctIdx = s.lastIndexOf('cleartomark');
        var binEnd = -1, haveTrailer = false;
        if (ctIdx > binStart) {
          var t = ctIdx - 1, zeros = 0;
          while (t >= binStart && (s.charCodeAt(t) === 0x30 || s.charCodeAt(t) === 0x20 ||
            s.charCodeAt(t) === 0x09 || s.charCodeAt(t) === 0x0d || s.charCodeAt(t) === 0x0a)) {
            if (s.charCodeAt(t) === 0x30) zeros++;
            t--;
          }
          if (zeros >= 256) { binEnd = t + 1; haveTrailer = true; }
        }
        // Already ASCII-hex eexec? (first 4 payload bytes are all hex digits.)
        var isHex = binStart + 4 <= s.length;
        for (var h = 0; isHex && h < 4; h++) { if (!/[0-9A-Fa-f]/.test(s[binStart + h])) isHex = false; }
        if (isHex) {
          // Hex + real trailer → already fully portable, emit verbatim.
          if (haveTrailer) return null;
          // Hex but no trailer → just append the standard trailer.
          return s + '\n' + STD_TRAILER;
        }
        // Binary eexec → hex-encode. With no trailer, the eexec binary runs to EOF
        // (the encrypted "currentfile closefile" already stops the interpreter).
        if (!haveTrailer) binEnd = s.length;
        var hex = '';
        for (var i = binStart; i < binEnd; i++) {
          var c = s.charCodeAt(i) & 255;
          hex += (c < 16 ? '0' : '') + c.toString(16);
          if ((i - binStart + 1) % 32 === 0) hex += '\n';
        }
        var trailer = haveTrailer ? s.slice(binEnd) : STD_TRAILER;
        return s.slice(0, eIdx + 5) + '\n' + hex + '\n' + trailer;
      } catch (e) { return null; }
    }
    function embeddedType1Name(bytes, fallback) {
      try {
        var head = bytesLatin1(bytes.subarray(0, Math.min(bytes.length, 4096)));
        var m = head.match(/\/FontName\s*\/([^\s{}()[\]<>/%]+)/);
        if (m) return m[1];
      } catch (e) { }
      return String(fallback || '').replace(/^[A-Z]{6}\+/, '');
    }
    function executableType1(bytes) {
      // A Type1 program is emittable as long as it has an eexec section:
      // type1ToPFA() hex-encodes the eexec (self-delimiting, no risk of
      // consuming following resources) and synthesizes the clear-text trailer
      // when the FontFile omitted it (Length3=0, common in dvips/LaTeX Computer
      // Modern subsets). Previously we required a pre-existing cleartomark
      // trailer and otherwise dropped the font to a base-14 Helvetica, which
      // wrecked every glyph's width and shape.
      try {
        var head = bytesLatin1(bytes.subarray(0, Math.min(bytes.length, 8192)));
        return head.indexOf('eexec') >= 0;
      } catch (e) { return false; }
    }
    function mapBase14(name) {
      var n = String(name || '').replace(/^[A-Z]{6}\+/, '');
      var bold = /bold|black|heavy|semibold/i.test(n), ital = /italic|oblique/i.test(n);
      if (/times|serif|georgia|roman|minion|garamond/i.test(n)) return bold && ital ? 'Times-BoldItalic' : bold ? 'Times-Bold' : ital ? 'Times-Italic' : 'Times-Roman';
      if (/courier|mono|consol/i.test(n)) return bold && ital ? 'Courier-BoldOblique' : bold ? 'Courier-Bold' : ital ? 'Courier-Oblique' : 'Courier';
      if (/symbol/i.test(n)) return 'Symbol';
      if (/zapf|dingbat|wingding/i.test(n)) return 'ZapfDingbats';
      return bold && ital ? 'Helvetica-BoldOblique' : bold ? 'Helvetica-Bold' : ital ? 'Helvetica-Oblique' : 'Helvetica';
    }
    function get(entry) {
      if (!entry) return null;
      if (byEntry.has(entry)) return byEntry.get(entry);
      var isCIDe = !!(entry.isCID || entry.isComposite || entry.type === 'Type0' || entry.type === 'CIDFontType2' || entry.type === 'CIDFontType0' || (typeof entry.encoding === 'string' && /Identity/.test(entry.encoding)) || entry.cidToGidMap != null || entry.cidToGid != null);
      var bytes = toU8(entry), cffBytes = cffU8(entry, bytes), type1Bytes = type1U8(entry);
      if (!bytes && !cffBytes && !type1Bytes) {
        // No embedded program: simple fonts fall back to a base-14 substitute so
        // text still renders (Helvetica/Times/Courier).  Composite fonts also
        // need a fallback: many generated PDFs use a non-embedded CJK CID font
        // for otherwise ordinary Latin text.  Dropping that font loses entire
        // paragraphs.  Keep the two-byte input decoding, then map characters
        // representable by a base-14 font to its one-byte encoding.
        var rec14 = { psName: mapBase14(entry.name || entry.baseFont), entry: entry, isBase14: true, isCID: isCIDe, used: new Map() };
        byEntry.set(entry, rec14); return rec14;
      }
      var tt = bytes ? parseTrueType(bytes) : null;
      // entry.isCID is unreliable (undefined even for Type0 fonts); a composite
      // font uses 2-byte codes iff it's Type0 / Identity-H / has a CIDToGIDMap.
      var isCID = !!(entry.isCID || entry.isComposite || entry.type === 'Type0' || entry.type === 'CIDFontType2' || entry.type === 'CIDFontType0' || (typeof entry.encoding === 'string' && /Identity/.test(entry.encoding)) || entry.cidToGidMap != null || entry.cidToGid != null);
      var rec;
      if (tt) {
        var cmap = isCID ? null : readCmap(bytes);
        rec = { kind: 'tt', psName: 'KPF' + (counter++) + '_' + psName(entry.name || 'F'), entry: entry, tt: tt, bytes: bytes, unitsPerEm: tt.unitsPerEm || 1000, scale: 1000 / (tt.unitsPerEm || 1000),
          cmap: cmap, isCID: isCID, used: new Map(), // origCode -> {gid, newCode, name, adv1000}
          nextCode: 1, subfonts: [] };
      } else if (cffBytes && typeof global.CFFFont === 'function') {
        try {
          var cff = new global.CFFFont(cffBytes);
          cff.forceCID = isCID;
          cff.parse();
          rec = { kind: 'cff', psName: 'KPF' + (counter++) + '_' + psName(entry.name || 'F'), entry: entry, cff: cff, bytes: cffBytes,
            unitsPerEm: cff.unitsPerEm || 1000, isCID: isCID, used: new Map(), nextCode: 1, subfonts: [] };
        } catch (e) { rec = null; }
      } else if (type1Bytes && !isCID && executableType1(type1Bytes)) {
        rec = { kind: 'type1raw', psName: 'KPF' + (counter++) + '_' + psName(entry.name || 'F'), sourcePSName: embeddedType1Name(type1Bytes, entry.name),
          entry: entry, bytes: type1Bytes, unitsPerEm: 1000, isCID: false, used: new Map(), nextCode: 1, subfonts: [] };
      }
      if (!rec) {
        var recFallback = { psName: mapBase14(entry.name || entry.baseFont), entry: entry, isBase14: true, isCID: isCID, used: new Map() };
        byEntry.set(entry, recFallback); return recFallback;
      }
      byEntry.set(entry, rec);
      return rec;
    }
    // Map an original show-code to a glyph, assigning a 1-byte slot. Returns the
    // remapped byte code to emit (and lazily records the glyph for Type 1 build).
    function codeToGid(rec, code) {
      if (rec.isCID) {
        var cm = rec.entry.cidToGidMap || rec.entry.cidToGid;
        if (cm instanceof Map && cm.has(code)) return cm.get(code);
        if (cm && typeof cm.length === 'number' && code < cm.length && typeof cm[code] === 'number') return cm[code];
        return code; // Identity-H without an explicit CIDToGIDMap
      }
      var g = rec.cmap && (rec.cmap.byCode[code] != null ? rec.cmap.byCode[code] : null);
      if (g == null && rec.entry.toUnicode) { var uni = luni(rec.entry.toUnicode, code); if (uni != null && rec.cmap && rec.cmap.byUnicode[uni] != null) g = rec.cmap.byUnicode[uni]; }
      if (g == null && rec.cmap && rec.cmap.byUnicode[code] != null) g = rec.cmap.byUnicode[code];
      if (g == null) g = code; // last resort
      return g;
    }
    function luni(tu, code) { try { var m = tu.map; if (!m) return null; var s = (m instanceof Map) ? m.get(code) : m[code]; if (s == null) return null; return typeof s === 'string' ? s.charCodeAt(0) : s; } catch (e) { return null; } }
    function advance1000(rec, code, gid) {
      var w = rec.entry.widths; var key = rec.isCID ? code : code;
      if (w) { var v = (w instanceof Map) ? w.get(key) : w[key]; if (typeof v === 'number') return v; }
      if (rec.kind === 'cff') {
        var cg = rec.cff.loadGlyphByCode(code, rec.entry);
        var ca = cg && cg.metrics && cg.metrics.advanceWidth;
        return typeof ca === 'number' ? Math.round(ca * 1000 / (rec.unitsPerEm || 1000)) : 500;
      }
      var g = rec.tt.glyph(gid, 0); return Math.round(g.adv * rec.scale);
    }
    function base14Adv(rec, code) {
      var w = rec.entry.widths;
      if (w) { var v = (w instanceof Map) ? w.get(code) : w[code]; if (typeof v === 'number') return v; }
      // No /Widths — the standard-14 fonts may omit it (PDF 1.0-1.7). gs then uses
      // the core AFM metrics, so we must too; a flat 500 mis-spaced every glyph.
      var base = rec.psName || mapBase14(rec.entry && (rec.entry.name || rec.entry.baseFont));
      if (/Courier/i.test(base)) return 600;   // monospace
      var tbl = (typeof window !== 'undefined' && window.STANDARD14_HELVETICA_WIDTHS)
        || (typeof global !== 'undefined' && global.STANDARD14_HELVETICA_WIDTHS) || null;
      if (tbl) {
        var bold = /Bold|Black|Heavy|Semibold/i.test(base), ital = /Italic|Oblique/i.test(base);
        var sub = bold && ital ? tbl.bolditalic : bold ? tbl.bold : ital ? tbl.italic : tbl.regular;
        if (sub && typeof sub[code] === 'number') return sub[code];
      }
      return 500;
    }
    function use(rec, origCode) {
      if (rec.isBase14) {
        // UCS-2/Identity CID fonts commonly carry ASCII/Latin code points
        // directly.  Preserve those; use '?' for characters the base-14
        // substitute cannot represent instead of silently emitting .notdef.
        var baseCode = origCode >= 32 && origCode <= 255 ? origCode : 63;
        if (!rec.used.has(origCode)) rec.used.set(origCode, { code: baseCode, adv1000: base14Adv(rec, origCode) });
        return baseCode;
      }
      if (rec.kind === 'type1raw') {
        var rawCode = origCode & 0xff;
        if (!rec.used.has(origCode)) rec.used.set(origCode, { code: rawCode, adv1000: base14Adv(rec, origCode) });
        return rawCode;
      }
      var gid = rec.kind === 'cff' ? origCode : codeToGid(rec, origCode);
      var slotKey = rec.isCID ? origCode : origCode;
      if (rec.used.has(slotKey)) return rec.used.get(slotKey).code;
      var newCode = rec.isCID ? (rec.nextCode <= 255 ? rec.nextCode++ : 0) : (origCode & 0xff);
      var g = rec.kind === 'cff' ? rec.cff.loadGlyphByCode(origCode, rec.entry) : rec.tt.glyph(gid, 0);
      // Name the glyph by its Unicode (uniXXXX) so a PostScript→PDF re-import can
      // rebuild a ToUnicode map and keep the text selectable/copyable. Fall back
      // to gGID when there's no Unicode. Keep names unique within the font.
      var uni = luni(rec.entry.toUnicode, origCode);
      // Simple (1-byte) fonts: the show code is the WinAnsi/Standard code, which
      // equals Unicode across ASCII — use it when there's no ToUnicode so the
      // re-imported text stays selectable.
      if ((uni == null || uni === 0) && !rec.isCID && origCode >= 32) uni = origCode;
      if (!rec.names) rec.names = {};
      var base = (uni != null && uni > 0) ? ('uni' + ('000' + uni.toString(16).toUpperCase()).slice(-4)) : ('g' + gid);
      var name = base, n = 1; while (rec.names[name]) name = base + '_' + (n++);
      rec.names[name] = true;
      // Keep outlines in the font's NATIVE units (no 1000-grid downscale) so the
      // charstring integers are an exact copy of the TrueType coords → sharpest
      // possible match to gs rendering the original (FontMatrix = 1/unitsPerEm).
      var adv = advance1000(rec, origCode, gid), upm = rec.unitsPerEm || 1000;
      var paths = rec.kind === 'cff' ? cffPathToCubic(g && g.path) : contoursToCubic(g.contours, 1);
      var rounded = { name: name, code: newCode, gid: gid, uni: uni || 0, adv1000: adv, advNative: Math.round(adv * upm / 1000), paths: paths,
        bounds: rec.kind === 'cff' && g ? g.bounds : null };
      rec.used.set(slotKey, rounded);
      return newCode;
    }
    // Does this sfnt carry TrueType outlines (glyf)? Type42 needs them; CFF-based
    // OpenType (FontFile3) has no glyf → must fall back to our Type1 conversion.
    function hasGlyf(bytes) { try { var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); var nt = dv.getUint16(4); for (var i = 0; i < nt; i++) { var r = 12 + i * 16; if (String.fromCharCode(bytes[r], bytes[r + 1], bytes[r + 2], bytes[r + 3]) === 'glyf') return true; } } catch (e) { } return false; }
    function emitFonts() {
      var out = '';
      // Type42 (embed original sfnt verbatim) was tested against Type1 across the
      // corpus: it either gs-rangechecks on subsetted fonts or renders WORSE (glyph
      // divergence), never better — so Type1 (our robust conversion) stays default.
      // window.__KP_PS_TYPE42=true re-enables the experiment (glyf fonts only).
      var wantT42 = !!global.__KP_PS_TYPE42;
      byEntry.forEach(function (rec) {
        if (!rec || rec.isBase14) return;   // base-14 use the interpreter's built-in fonts
        if (rec.kind === 'type1raw') {
          if (!rec.used.size) return;
          var source = psName(rec.sourcePSName || rec.entry.name || 'Font');
          // Emit the hex-eexec (PFA) form so strict PS interpreters can decrypt
          // the embedded font; fall back to the verbatim bytes if conversion
          // isn't applicable (already hex, or boundaries unclear).
          var pfa = type1ToPFA(rec.bytes);
          out += '%%BeginResource: font ' + rec.psName + '\n' + (pfa || bytesLatin1(rec.bytes)) + '\n';
          out += '/' + source + ' findfont dup length dict begin { 1 index /FID ne { def } { pop pop } ifelse } forall /FontName /' + rec.psName + ' def currentdict end /' + rec.psName + ' exch definefont pop\n%%EndResource\n';
          return;
        }
        var glyphs = []; rec.used.forEach(function (g) { glyphs.push(g); });
        if (!glyphs.length) return;
        if (wantT42 && rec.bytes && hasGlyf(rec.bytes)) {
          out += '%%BeginResource: font ' + rec.psName + '\n' + buildType42(rec.psName, glyphs, rec.bytes, rec.tt.unitsPerEm || 1000, rec.tt.bbox) + '%%EndResource\n';
        } else {
          // Native-unit bbox (paths are native now); FontMatrix = 1/upm.
          var bbox;
          if (rec.kind === 'cff') {
            var x0 = 0, y0 = 0, x1 = 0, y1 = 0;
            glyphs.forEach(function (g) { var b = g.bounds; if (!b) return; x0 = Math.min(x0, b.minX); y0 = Math.min(y0, b.minY); x1 = Math.max(x1, b.maxX); y1 = Math.max(y1, b.maxY); });
            bbox = [x0, y0, x1, y1].map(function (n) { return Math.round(n); });
          } else bbox = rec.tt.bbox.map(function (n) { return Math.round(n); });
          out += '%%BeginResource: font ' + rec.psName + '\n' + buildType1(rec.psName, glyphs, bbox, rec.unitsPerEm || 1000) + '%%EndResource\n';
        }
      });
      return out;
    }
    function fontNames() { var names = []; byEntry.forEach(function (rec) { if (rec && !rec.isBase14 && rec.used.size) names.push(rec.psName); }); return names; }
    function requiresRaster(entry) {
      if (!entry || toU8(entry) || cffU8(entry, null) || type1U8(entry)) return false;
      return !!(entry.isCID || entry.type === 'Type0' || entry.type === 'CIDFontType2' || entry.type === 'CIDFontType0' ||
        (typeof entry.encoding === 'string' && /(Identity|UCS2|CNS|GB|Japan|Korea)/i.test(entry.encoding)) || entry.cidToGidMap != null || entry.cidToGid != null);
    }
    return { get: get, use: use, emitFonts: emitFonts, fontNames: fontNames, requiresRaster: requiresRaster };
  }

  // ---- image XObjects → PostScript images -----------------------------------
  var A85 = (function () {
    return function (bytes) {
      var out = '', i, n = bytes.length;
      for (i = 0; i + 4 <= n; i += 4) {
        var v = ((bytes[i] << 24) >>> 0) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3];
        if (v === 0) { out += 'z'; } else { var c = new Array(5); for (var k = 4; k >= 0; k--) { c[k] = v % 85; v = Math.floor(v / 85); } out += String.fromCharCode(c[0] + 33, c[1] + 33, c[2] + 33, c[3] + 33, c[4] + 33); }
        if (out.length % 70 < 5) out += '\n';
      }
      var rem = n - i;
      if (rem > 0) { var t = [0, 0, 0, 0]; for (var j = 0; j < rem; j++) t[j] = bytes[i + j]; var vv = ((t[0] << 24) >>> 0) + (t[1] << 16) + (t[2] << 8) + t[3]; var cc = new Array(5); for (var kk = 4; kk >= 0; kk--) { cc[kk] = vv % 85; vv = Math.floor(vv / 85); } for (var m = 0; m <= rem; m++) out += String.fromCharCode(cc[m] + 33); }
      return out + '~>';
    };
  })();
  function strToBytesArr(s) { var a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 255; return a; }
  // Actual pixel dimensions from a JPEG's SOF marker (the DataSource must declare
  // exactly these to /image, else the filter under-/over-reads and the trailing
  // ASCII85 runs as PostScript).
  function jpegDims(bytes) {
    for (var i = 2; i + 9 < bytes.length;) {
      if (bytes[i] !== 0xff) { i++; continue; }
      var marker = bytes[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { h: (bytes[i + 5] << 8) | bytes[i + 6], w: (bytes[i + 7] << 8) | bytes[i + 8] };
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    }
    return null;
  }
  // A DCT stream is only safe to PASS THROUGH to gs if it's a complete JPEG:
  // starts with SOI (FFD8), has a real SOF frame header (jpegDims parses one),
  // and ends at/near EOI (FFD9). A truncated/partial stream makes gs abort the
  // WHOLE page with /ioerror in image (e.g. 0000082) — reject it and let the
  // caller fall back to KeyPDF's own decoder / page raster.
  function jpegLooksValid(bytes) {
    if (!bytes || bytes.length < 125) return false;
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
    var d = jpegDims(bytes); if (!d || !(d.w > 0) || !(d.h > 0)) return false;
    // EOI within the last 64 bytes (allow a little trailing padding/whitespace).
    for (var k = bytes.length - 2; k >= Math.max(2, bytes.length - 64); k--) {
      if (bytes[k] === 0xff && bytes[k + 1] === 0xd9) return true;
    }
    return false;
  }
  function jpegComponents(bytes) {
    for (var i = 2; i + 9 < bytes.length;) {
      if (bytes[i] !== 0xff) { i++; continue; }
      var marker = bytes[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return bytes[i + 9];
      if (marker === 0xd8 || marker === 0xd9) { i += 2; continue; }
      var len = (bytes[i + 2] << 8) + bytes[i + 3]; i += 2 + len;
    }
    return 3;
  }
  // Extract the value after /key: a balanced <<...>> dict, or a "N N R" ref token.
  function dictValueAfter(str, key) {
    var idx = str.indexOf('/' + key); if (idx < 0) return null;
    var i = idx + key.length + 1; while (i < str.length && /\s/.test(str[i])) i++;
    if (str[i] === '<' && str[i + 1] === '<') {
      var depth = 0, j = i;
      for (; j < str.length; j++) { if (str[j] === '<' && str[j + 1] === '<') { depth++; j++; } else if (str[j] === '>' && str[j + 1] === '>') { depth--; j++; if (depth === 0) { j++; break; } } }
      return { dict: str.slice(i, j) };
    }
    var rm = str.slice(i, i + 20).match(/^(\d+\s+\d+)\s+R/); if (rm) return { ref: rm[1] };
    return null;
  }
  async function resolveDictOrRef(v) {
    if (!v) return '';
    if (v.dict) return v.dict;
    if (v.ref) { var o = await global.__pdfGetObjectByKey(v.ref); return (o && typeof o.dict === 'string') ? o.dict : ''; }
    return '';
  }
  // Unified decode: render an XObject to an offscreen canvas via KeyPDF's own
  // image pipeline (handles JBIG2/CCITT/Indexed/CMYK/SMask — everything KeyPDF can
  // display) and read the RGBA. This is the "one standard" path: if KeyPDF opens
  // it, we export it. Returns RGB bytes (alpha composited on white) or null.
  async function decodeImageRGB(pageData, name, w, h) {
    try {
      if (typeof document === 'undefined' || typeof global.preparePageImageResources !== 'function') return null;
      var cap = 1100; var sc = Math.min(1, cap / Math.max(w, h)); var cw = Math.max(1, Math.round(w * sc)), ch = Math.max(1, Math.round(h * sc));
      var canvas = document.createElement('canvas'); canvas.width = cw; canvas.height = ch;
      var ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
      var helper = await global.preparePageImageResources(pageData, ctx);
      if (!helper || typeof helper.drawXObject !== 'function') return null;
      // PDF unit square (y-up) → canvas pixels (y-DOWN): flip Y so the image is
      // drawn right-side-up (canvas row 0 = image top), matching the PS emit's
      // ImageMatrix [w 0 0 -h 0 h] (no net flip).
      await helper.drawXObject(name, ctx, [cw, 0, 0, -ch, 0, ch]);
      // Re-encode the decoded canvas as JPEG → emit via /DCTDecode. Uncompressed
      // RGB bloats the PS (a 112-image page hit 21 MB → gs timeouts); JPEG is ~10×
      // smaller and renders correctly (alpha already composited on white above).
      var dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      var bin = atob(dataUrl.split(',')[1]);
      var jb = new Uint8Array(bin.length); for (var k = 0; k < bin.length; k++) jb[k] = bin.charCodeAt(k) & 255;
      return { w: cw, h: ch, bytes: jb, jpeg: true };
    } catch (e) { return null; }
  }
  // Recover an encoded stream byte-for-byte from the source PDF. Some object
  // helpers expose streams as strings after trimming leading whitespace; losing
  // even one byte makes CCITT/JPEG data undecodable. Direct /Length streams can
  // be sliced safely from the original file bytes.
  function rawStreamBytes(ref, od) {
    try {
      var file = global.__pdfFileBytes;
      var lm = od.match(/\/Length\s+(\d+)\b/);
      if (!(file instanceof Uint8Array) || !lm || !ref) return null;
      var len = parseInt(lm[1], 10); if (!(len >= 0) || len > file.length) return null;
      var needle = String(ref).trim() + ' obj', nb = [];
      for (var ni = 0; ni < needle.length; ni++) nb.push(needle.charCodeAt(ni));
      outer: for (var i = 0; i + nb.length < file.length; i++) {
        if (i && file[i - 1] > 32) continue;
        for (var j = 0; j < nb.length; j++) if (file[i + j] !== nb[j]) continue outer;
        var limit = Math.min(file.length, i + nb.length + 65536), sp = -1;
        for (var k = i + nb.length; k + 6 <= limit; k++) {
          if (file[k] === 115 && file[k + 1] === 116 && file[k + 2] === 114 && file[k + 3] === 101 && file[k + 4] === 97 && file[k + 5] === 109) { sp = k + 6; break; }
        }
        if (sp < 0) return null;
        // PDF requires stream to be followed by LF or CRLF (accept bare CR too).
        if (file[sp] === 13 && file[sp + 1] === 10) sp += 2;
        else if (file[sp] === 10 || file[sp] === 13) sp++;
        else return null;
        return sp + len <= file.length ? file.slice(sp, sp + len) : null;
      }
    } catch (e) { }
    return null;
  }
  async function parseImageObj(obj, od, name, pageData, ref) {
    var w = +(od.match(/\/Width\s+(\d+)/) || [])[1], h = +(od.match(/\/Height\s+(\d+)/) || [])[1];
    if (!w || !h) return null;
    var bpc = +(od.match(/\/BitsPerComponent\s+(\d+)/) || [])[1] || (/\/ImageMask\s+true/.test(od) ? 1 : 8);
    var filter = (od.match(/\/Filter\s*\/(\w+)/) || [])[1] || '';
    var mask = /\/ImageMask\s+true/.test(od);
    var streamStr = obj.stream || obj.decoded || '';
    var rawBytes = rawStreamBytes(ref, od);
    var bytes = rawBytes || (streamStr ? strToBytesArr(streamStr) : new Uint8Array(0));
    var comps, cs;
    if (mask) { comps = 1; cs = 'mask'; }
    else if (/DCTDecode/.test(filter)) { comps = jpegComponents(bytes); cs = comps === 1 ? 'DeviceGray' : comps === 4 ? 'DeviceCMYK' : 'DeviceRGB'; }
    else { var csm = od.match(/\/ColorSpace\s*\/(DeviceRGB|DeviceGray|DeviceCMYK|CalRGB|CalGray)/); var csn = csm ? csm[1] : null; if (csn === 'DeviceGray' || csn === 'CalGray') { comps = 1; cs = 'DeviceGray'; } else if (csn === 'DeviceCMYK') { comps = 4; cs = 'DeviceCMYK'; } else if (csn === 'DeviceRGB' || csn === 'CalRGB') { comps = 3; cs = 'DeviceRGB'; } else { comps = 3; cs = 'DeviceRGB'; } }
    var rowBytes = mask ? Math.ceil(w / 8) : Math.ceil(w * comps * bpc / 8), expected = rowBytes * h;
    // Images with a soft mask (/SMask alpha) MUST go through KeyPDF's decoder so
    // the transparency is applied — a passthrough ignores it (e.g. a black ink
    // layer with alpha renders as a solid black page). Same for explicit /Mask.
    var hasSoftMask = /\/SMask\s+\d+\s+\d+\s+R/.test(od) || /\/Mask\s+\d+\s+\d+\s+R/.test(od);
    // Clean fast paths (need the actual encoded/raw bytes): raw samples, 1-bit
    // mask, or JPEG passthrough. Otherwise fall through to KeyPDF's own decoder.
    if (streamStr && !hasSoftMask) {
      // CCITT G3/G4 fax passthrough → gs' OWN CCITTFaxDecode (KeyPDF's decoder
      // renders many of these solid BLACK). obj.stream is the raw compressed data
      // (≪ decoded size), so hand it to gs with the original DecodeParms.
      if (/CCITTFaxDecode/.test(filter) && bytes.length > 64 && bytes.length < 8000000 && bytes.length < expected * 0.5) {
        var dpStr = (od.match(/\/DecodeParms\s*<<([\s\S]*?)>>/) || [])[1] || '';
        if (!dpStr) { var dpr = od.match(/\/DecodeParms\s+(\d+\s+\d+)\s+R/); if (dpr) { var dpo = await global.__pdfGetObjectByKey(dpr[1]); dpStr = (dpo && typeof dpo.dict === 'string') ? dpo.dict : ''; } }
        return { w: w, h: h, bpc: 1, comps: 1, cs: mask ? 'mask' : 'DeviceGray', mask: mask, mode: 'ccitt', bytes: bytes,
          ccitt: { K: (dpStr.match(/\/K\s+(-?\d+)/) || [])[1] || '0', cols: (dpStr.match(/\/Columns\s+(\d+)/) || [])[1] || String(w), rows: (dpStr.match(/\/Rows\s+(\d+)/) || [])[1] || null, blackIs1: /\/BlackIs1\s+true/.test(dpStr), eba: /\/EncodedByteAlign\s+true/.test(dpStr) } };
      }
      if (!mask && bytes.length >= expected * 0.9 && bytes.length <= expected * 1.3 && (cs === 'DeviceGray' || cs === 'DeviceRGB')) {
        if (bytes.length !== expected) { var exact = new Uint8Array(expected); exact.set(bytes.subarray(0, Math.min(bytes.length, expected))); bytes = exact; }
        return { w: w, h: h, bpc: bpc, comps: comps, cs: cs, mask: false, mode: 'raw', bytes: bytes };
      }
      if (mask && bytes.length >= expected * 0.9) { if (bytes.length !== expected) { var ex2 = new Uint8Array(expected); ex2.set(bytes.subarray(0, Math.min(bytes.length, expected))); bytes = ex2; } return { w: w, h: h, bpc: 1, comps: 1, cs: 'mask', mask: true, mode: 'raw', bytes: bytes }; }
      // DCTDecode is native to both PDF and PostScript. Preserve CMYK JPEGs too:
      // browser/canvas conversion to RGB changes their colour substantially and
      // needlessly recompresses them, while direct DeviceCMYK passthrough keeps
      // the original samples and rendering intent.
      if (/DCTDecode/.test(filter) && (comps === 1 || comps === 3 || comps === 4) && jpegLooksValid(bytes)) return { w: w, h: h, bpc: bpc, comps: comps, cs: cs, mask: false, mode: 'jpeg', bytes: bytes };
    }
    // Everything else (CMYK, Indexed, CCITT, JBIG2, JPX, SMask) → KeyPDF's own
    // decoder via the real pageData: one uniform DeviceRGB image ("one standard").
    // Default ON (net-positive after the y-flip fix); window.__KP_PS_RGBA=false off.
    if ((typeof global.__KP_PS_RGBA === 'undefined' || global.__KP_PS_RGBA) && pageData && pageData.objects) {
      var dec = await decodeImageRGB(pageData, name, w, h);
      if (dec && dec.bytes && dec.bytes.length) return { w: dec.w, h: dec.h, bpc: 8, comps: 3, cs: 'DeviceRGB', mask: false, mode: 'jpeg', bytes: dec.bytes };
    }
    return null;
  }
  // Resolve BOTH image and FORM XObjects referenced by a content stream, from a
  // /Resources string. Forms recurse (own content + Matrix + resources) so their
  // vectors/text get inlined instead of dropped. Returns {images, forms}.
  // __pdfGetObjectByKey returns some objects with their stream NOT yet decoded
  // (lazy-loaded, e.g. a Form XObject near the file end). obj.decoded/obj.stream
  // are then empty and the object gets silently dropped (a whole page can go
  // blank). Force the decode via the viewer's own extractor when that happens.
  async function ensureDecoded(obj, pageData) {
    if (!obj) return;
    if ((obj.decoded && obj.decoded.length) || (obj.stream && obj.stream.length)) return;
    if (typeof obj.raw === 'string' && obj.raw.indexOf('stream') !== -1 && typeof global.__pdfExtractAndDecodeStream === 'function') {
      try { await global.__pdfExtractAndDecodeStream(obj, (pageData && pageData.fileBytes) || global.__pdfFileBytes, global.__pdfFileText); } catch (e) { }
    }
  }
  async function resolveXObjects(resStr, content, depth, pageData) {
    var out = { images: {}, forms: {} };
    if (typeof global.__pdfGetObjectByKey !== 'function' || depth > 6) return out;
    try {
      var xoStr = await resolveDictOrRef(dictValueAfter(resStr, 'XObject'));
      var refByName = {}, mm, re = /\/([A-Za-z0-9_.]+)\s+(\d+\s+\d+)\s+R/g;
      while ((mm = re.exec(xoStr))) refByName[mm[1]] = mm[2];
      var used = {}, um, ure = /\/([A-Za-z0-9_.]+)\s+Do\b/g;
      while ((um = ure.exec(content))) used[um[1]] = 1;
      for (var name in used) {
        var ref = refByName[name]; if (!ref) continue;
        var obj = await global.__pdfGetObjectByKey(ref);
        await ensureDecoded(obj, pageData);
        var od = (obj && typeof obj.dict === 'string') ? obj.dict : '';
        if (/\/Subtype\s*\/Image/.test(od)) { var img = await parseImageObj(obj, od, name, pageData, ref); if (img) out.images[name] = img; }
        else if (/\/Subtype\s*\/Form/.test(od)) {
          var fc = obj.decoded || obj.stream || ''; if (!fc) continue;
          var mtx = [1, 0, 0, 1, 0, 0];
          var fmM = od.match(/\/Matrix\s*\[([^\]]+)\]/); if (fmM) { var a = fmM[1].trim().split(/\s+/).map(parseFloat); if (a.length === 6) mtx = a; }
          var fResStr = await resolveDictOrRef(dictValueAfter(od, 'Resources'));
          var sub = await resolveXObjects(fResStr, fc, depth + 1, pageData);
          out.forms[name] = { content: fc, matrix: mtx, sub: sub };
        }
      }
    } catch (e) { }
    return out;
  }
  // ---- shadings (gradients) → PS shfill --------------------------------------
  // Translate a PDF function object to a PS function dict. Types 2 (exponential)
  // and 3 (stitching) cover the vast majority of gradient functions; 0/4 return
  // null (shading skipped). PS FunctionType syntax matches PDF's.
  function arrayBodyAfter(d, key) {
    var at = d.indexOf('/' + key); if (at < 0) return '';
    var start = d.indexOf('[', at); if (start < 0) return '';
    var square = 0, dict = 0;
    for (var i = start; i < d.length; i++) {
      if (d[i] === '<' && d[i + 1] === '<') { dict++; i++; continue; }
      if (d[i] === '>' && d[i + 1] === '>') { dict--; i++; continue; }
      if (!dict && d[i] === '[') square++;
      else if (!dict && d[i] === ']' && --square === 0) return d.slice(start + 1, i);
    }
    return '';
  }
  async function translateFnDict(d, depth) {
    if (depth > 6 || !d) return null;
    var ft = +(d.match(/\/FunctionType\s+(\d+)/) || [])[1];
    var domain = (d.match(/\/Domain\s*\[([^\]]+)\]/) || [])[1] || '0 1';
    if (ft === 2) {
      var c0 = (d.match(/\/C0\s*\[([^\]]+)\]/) || [])[1] || '0';
      var c1 = (d.match(/\/C1\s*\[([^\]]+)\]/) || [])[1] || '1';
      var n = (d.match(/\/N\s+([-\d.]+)/) || [])[1] || '1';
      return '<< /FunctionType 2 /Domain [' + domain + '] /C0 [' + c0 + '] /C1 [' + c1 + '] /N ' + n + ' >>';
    }
    if (ft === 3) {
      var body = arrayBodyAfter(d, 'Functions'), subs = [], i = 0;
      while (i < body.length) {
        while (i < body.length && /\s/.test(body[i])) i++;
        if (body[i] === '<' && body[i + 1] === '<') {
          var begin = i, dd = 0;
          for (; i < body.length; i++) {
            if (body[i] === '<' && body[i + 1] === '<') { dd++; i++; }
            else if (body[i] === '>' && body[i + 1] === '>') { dd--; i++; if (!dd) { i++; break; } }
          }
          var direct = await translateFnDict(body.slice(begin, i), depth + 1); if (!direct) return null; subs.push(direct); continue;
        }
        var rm = body.slice(i).match(/^(\d+\s+\d+)\s+R/);
        if (rm) { var indirect = await translateFn(rm[1], depth + 1); if (!indirect) return null; subs.push(indirect); i += rm[0].length; continue; }
        i++;
      }
      if (!subs.length) return null;
      var bounds = (d.match(/\/Bounds\s*\[([^\]]*)\]/) || [])[1] || '';
      var encode = (d.match(/\/Encode\s*\[([^\]]*)\]/) || [])[1] || '';
      return '<< /FunctionType 3 /Domain [' + domain + '] /Functions [' + subs.join(' ') + '] /Bounds [' + bounds + '] /Encode [' + encode + '] >>';
    }
    return null; // Type 0 (sampled) / 4 (PS calc) — skip for now
  }
  async function translateFn(ref, depth) {
    if (depth > 6) return null;
    var obj = await global.__pdfGetObjectByKey(ref); if (!obj) return null;
    return translateFnDict((typeof obj.dict === 'string') ? obj.dict : '', depth);
  }
  // How many colour components a PDF function outputs (= the shading colour
  // space's component count). Getting this wrong makes shfill /rangecheck.
  async function functionArity(ref, depth) {
    depth = depth || 0; if (depth > 6) return 3;
    var obj = await global.__pdfGetObjectByKey(ref); var d = (obj && typeof obj.dict === 'string') ? obj.dict : '';
    var ft = +(d.match(/\/FunctionType\s+(\d+)/) || [])[1];
    if (ft === 2) { var c0 = ((d.match(/\/C0\s*\[([^\]]+)\]/) || [])[1] || '').trim().split(/\s+/).filter(Boolean); return c0.length || 3; }
    if (ft === 3) { var fm = d.match(/\/Functions\s*\[([\s\S]*?)\]/); if (fm) { var r = fm[1].match(/(\d+\s+\d+)\s+R/); if (r) return await functionArity(r[1], depth + 1); } }
    if (ft === 0 || ft === 4) { var rng = ((d.match(/\/Range\s*\[([^\]]+)\]/) || [])[1] || '').trim().split(/\s+/).filter(Boolean); if (rng.length >= 2) return rng.length / 2; }
    return 3;
  }
  // Translate a shading DICT string → PS shading dict (axial/radial only).
  async function translateShadingDict(d) {
    var st = +(d.match(/\/ShadingType\s+(\d+)/) || [])[1];
    if (st !== 2 && st !== 3) return null;
    var coords = (d.match(/\/Coords\s*\[([^\]]+)\]/) || [])[1]; if (!coords) return null;
    var fnValue = dictValueAfter(d, 'Function'), fn = null;
    if (fnValue && fnValue.ref) fn = await translateFn(fnValue.ref, 0);
    else if (fnValue && fnValue.dict) fn = await translateFnDict(fnValue.dict, 0);
    if (!fn) return null;
    var ext = (d.match(/\/Extend\s*\[([^\]]+)\]/) || [])[1] || 'false false';
    var domain = (d.match(/\/Domain\s*\[([^\]]+)\]/) || [])[1] || '0 1';
    // Prefer the shading's declared device space. For unusual/indirect spaces,
    // fall back to the function output arity so shfill does not rangecheck.
    var csm = d.match(/\/ColorSpace\s*\/(DeviceGray|DeviceRGB|DeviceCMYK)/), arity = 3;
    if (!csm && fnValue && fnValue.ref) arity = await functionArity(fnValue.ref, 0);
    else if (!csm && fnValue && fnValue.dict) {
      var c0m = fnValue.dict.match(/\/C0\s*\[([^\]]+)\]/);
      if (c0m) arity = c0m[1].trim().split(/\s+/).filter(Boolean).length || 3;
    }
    var cs = csm ? csm[1] : arity === 1 ? 'DeviceGray' : arity === 4 ? 'DeviceCMYK' : 'DeviceRGB';
    return '<< /ShadingType ' + st + ' /ColorSpace /' + cs + ' /Coords [' + coords + '] /Domain [' + domain + '] /Function ' + fn + ' /Extend [' + ext + '] >>';
  }
  async function resolveShadings(resStr) {
    var map = {};
    try {
      var shStr = await resolveDictOrRef(dictValueAfter(resStr, 'Shading'));
      if (!shStr) return map;
      var refByName = {}, mm, re = /\/([A-Za-z0-9_.]+)\s+(\d+\s+\d+)\s+R/g;
      while ((mm = re.exec(shStr))) refByName[mm[1]] = mm[2];
      for (var name in refByName) {
        var obj = await global.__pdfGetObjectByKey(refByName[name]); if (!obj) continue;
        var ps = await translateShadingDict((typeof obj.dict === 'string') ? obj.dict : '');
        if (ps) map[name] = ps;
      }
    } catch (e) { }
    return map;
  }
  // Shading PATTERNS (PatternType 2): `/P scn` + fill → clip to path, shfill.
  async function resolvePatterns(resStr) {
    var map = {};
    try {
      var patStr = await resolveDictOrRef(dictValueAfter(resStr, 'Pattern'));
      if (!patStr) return map;
      var refByName = {}, directByName = {}, mm, re = /\/([A-Za-z0-9_.]+)\s+(\d+\s+\d+)\s+R/g;
      while ((mm = re.exec(patStr))) refByName[mm[1]] = mm[2];
      var dre = /\/([A-Za-z0-9_.]+)\s*<</g, dm;
      while ((dm = dre.exec(patStr))) {
        var start = patStr.indexOf('<<', dm.index), depth = 0, end = -1;
        for (var di = start; di < patStr.length; di++) {
          if (patStr[di] === '<' && patStr[di + 1] === '<') { depth++; di++; }
          else if (patStr[di] === '>' && patStr[di + 1] === '>') { depth--; di++; if (!depth) { end = di + 1; break; } }
        }
        if (end > start) directByName[dm[1]] = patStr.slice(start, end);
      }
      var names = {}; Object.keys(refByName).forEach(function (n) { names[n] = 1; }); Object.keys(directByName).forEach(function (n) { names[n] = 1; });
      for (var name in names) {
        var d = directByName[name] || '';
        if (!d && refByName[name]) { var obj = await global.__pdfGetObjectByKey(refByName[name]); d = (obj && typeof obj.dict === 'string') ? obj.dict : ''; }
        if (!/\/PatternType\s+2/.test(d)) continue; // shading patterns only
        var shv = dictValueAfter(d, 'Shading'); var shd = await resolveDictOrRef(shv); if (!shd) continue;
        var ps = await translateShadingDict(shd); if (!ps) continue;
        var mtx = (d.match(/\/Matrix\s*\[([^\]]+)\]/) || [])[1] || '1 0 0 1 0 0';
        map[name] = { shading: ps, matrix: mtx.trim().split(/\s+/).map(parseFloat) };
      }
    } catch (e) { }
    return map;
  }
  // ---- colour spaces (Separation/DeviceN/ICCBased/Lab) → RGB ---------------
  // Named colour spaces from a page's /Resources /ColorSpace let `scn`/`sc` set a
  // fill in a spot / CIE space. We resolve each to a descriptor with toRGB() so
  // the exporter can bake a plain setrgbcolor (gs' oracle renders that identically).
  function parseNums(s) { return String(s || '').trim().split(/\s+/).map(parseFloat).filter(function (v) { return !isNaN(v); }); }
  function cmyk2rgb(c) { var k = c[3] || 0; return [(1 - Math.min(1, (c[0] || 0) + k)), (1 - Math.min(1, (c[1] || 0) + k)), (1 - Math.min(1, (c[2] || 0) + k))]; }
  function lab2rgb(L, a, b) {
    var fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    function g(t) { var t3 = t * t * t; return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787; }
    var Xn = 0.9505, Yn = 1.0, Zn = 1.089;
    var X = Xn * g(fx), Y = Yn * g(fy), Z = Zn * g(fz);
    var r = X * 3.2406 - Y * 1.5372 - Z * 0.4986, gg = -X * 0.9689 + Y * 1.8758 + Z * 0.0415, bb = X * 0.0557 - Y * 0.2040 + Z * 1.0570;
    function gam(u) { u = u < 0 ? 0 : u > 1 ? 1 : u; return u <= 0.0031308 ? 12.92 * u : 1.055 * Math.pow(u, 1 / 2.4) - 0.055; }
    return [gam(r), gam(gg), gam(bb)];
  }
  function interpol(x, a0, a1, b0, b1) { return b0 + (x - a0) * (b1 - b0) / ((a1 - a0) || 1); }
  // Pre-resolve a PDF function (all refs fetched) into a SYNC evaluator
  // fn(inputs)->outputs. Supports Type 2 (exponential) and Type 3 (stitching);
  // returns null for Type 0/4 so callers fall back to raw components.
  async function compileFunction(spec, depth) {
    depth = depth || 0; if (depth > 8) return null;
    var d;
    if (spec && spec.ref) { var or = await global.__pdfGetObjectByKey(spec.ref); d = (or && typeof or.dict === 'string') ? or.dict : ''; }
    else if (spec && spec.dict) d = spec.dict;
    else if (typeof spec === 'string' && /^\d+\s+\d+$/.test(spec.trim())) { var o = await global.__pdfGetObjectByKey(spec.trim()); d = (o && typeof o.dict === 'string') ? o.dict : ''; }
    else d = spec || '';
    var ft = +(d.match(/\/FunctionType\s+(\d+)/) || [])[1];
    if (ft === 2) {
      var c0 = parseNums((d.match(/\/C0\s*\[([^\]]+)\]/) || [])[1] || '0');
      var c1 = parseNums((d.match(/\/C1\s*\[([^\]]+)\]/) || [])[1] || '1');
      var N = parseFloat((d.match(/\/N\s+([-\d.]+)/) || [])[1] || '1');
      return function (inputs) { var xn = Math.pow(inputs[0], N), out = []; for (var i = 0; i < Math.max(c0.length, c1.length); i++) { var a = c0[i] || 0, b = c1[i] || 0; out.push(a + xn * (b - a)); } return out; };
    }
    if (ft === 3) {
      var fm = d.match(/\/Functions\s*\[([\s\S]*?)\]/), refs = []; if (fm) { var rr, rre = /(\d+\s+\d+)\s+R/g; while ((rr = rre.exec(fm[1]))) refs.push(rr[1]); }
      var subs = []; for (var si = 0; si < refs.length; si++) { var sf = await compileFunction(refs[si], depth + 1); if (!sf) return null; subs.push(sf); }
      var bounds = parseNums((d.match(/\/Bounds\s*\[([^\]]*)\]/) || [])[1] || '');
      var encode = parseNums((d.match(/\/Encode\s*\[([^\]]*)\]/) || [])[1] || '');
      var domain = parseNums((d.match(/\/Domain\s*\[([^\]]+)\]/) || [])[1] || '0 1');
      return function (inputs) {
        var x = inputs[0], k = 0; while (k < bounds.length && x >= bounds[k]) k++;
        var lo = k === 0 ? domain[0] : bounds[k - 1], hi = k < bounds.length ? bounds[k] : domain[1];
        var e0 = encode[2 * k] !== undefined ? encode[2 * k] : 0, e1 = encode[2 * k + 1] !== undefined ? encode[2 * k + 1] : 1;
        return subs[k] ? subs[k]([interpol(x, lo, hi, e0, e1)]) : null;
      };
    }
    return null; // Type 0/4 → caller falls back to raw components
  }
  // Resolve a colour-space spec (dict/array string or "n g" ref) → { n, toRGB }.
  async function resolveColorSpaceDesc(spec, depth) {
    depth = depth || 0; if (depth > 6) return null;
    var s = spec;
    if (s && s.ref) { var oo = await global.__pdfGetObjectByKey(s.ref); s = oo ? ((typeof oo.raw === 'string' && oo.raw.trim()[0] === '[') ? oo.raw : (oo.dict || oo.raw || '')) : ''; }
    if (s && s.dict) s = s.dict;
    s = String(s || '').trim();
    if (/^\/?DeviceRGB\b/.test(s) || /^\/?CalRGB\b/.test(s)) return { n: 3, toRGB: function (c) { return [c[0], c[1], c[2]]; } };
    if (/^\/?DeviceGray\b/.test(s) || /^\/?CalGray\b/.test(s) || /^\/?G\b/.test(s)) return { n: 1, toRGB: function (c) { return [c[0], c[0], c[0]]; } };
    if (/^\/?DeviceCMYK\b/.test(s)) return { n: 4, toRGB: function (c) { return cmyk2rgb(c); } };
    if (/^\[?\s*\/Lab\b/.test(s)) return { n: 3, toRGB: function (c) { return lab2rgb(c[0], c[1] || 0, c[2] || 0); } };
    if (/\/ICCBased/.test(s)) {
      var iccRef = (s.match(/\/ICCBased\s+(\d+\s+\d+)\s+R/) || [])[1];
      var nComp = 3;
      if (iccRef) { var io = await global.__pdfGetObjectByKey(iccRef); var idict = (io && typeof io.dict === 'string') ? io.dict : ''; nComp = +(idict.match(/\/N\s+(\d+)/) || [])[1] || 3; var altv = dictValueAfter(idict, 'Alternate'); if (altv) { var altd = await resolveColorSpaceDesc(altv, depth + 1); if (altd) return altd; } }
      if (nComp === 1) return { n: 1, toRGB: function (c) { return [c[0], c[0], c[0]]; } };
      if (nComp === 4) return { n: 4, toRGB: function (c) { return cmyk2rgb(c); } };
      return { n: 3, toRGB: function (c) { return [c[0], c[1], c[2]]; } };
    }
    if (/\/Separation/.test(s) || /\/DeviceN/.test(s)) {
      var isN = /\/DeviceN/.test(s);
      // [/Separation name alt tint]  or  [/DeviceN [names] alt tint]. alt and tint
      // are each either a ref (N G R) or an inline object ([...] / <<...>>).
      var nIn = 1, after;
      if (isN) { var nm = s.match(/\/DeviceN\s*\[([^\]]*)\]/); nIn = nm ? (nm[1].match(/\//g) || []).length : 1; after = s.slice(s.indexOf(']', s.indexOf('/DeviceN')) + 1); }
      else { var sm = s.match(/\/Separation\s*\/[^\s\/\]\[<]+/); after = sm ? s.slice(sm.index + sm[0].length) : s.replace(/\/Separation/, ''); }
      // tint transform = trailing inline dict (<<...>>) OR trailing ref (N G R)
      var altSpec, tintSpec, dictIdx = after.indexOf('<<');
      function parseAltSpec(str) { str = String(str || '').trim().replace(/^\]+|\[?\s*$/g, '').trim(); var rm = str.match(/^(\d+\s+\d+)\s+R/); if (rm) return { ref: rm[1] }; if (str[0] === '[') return str; if (str[0] === '/') return str; return str || '/DeviceCMYK'; }
      if (dictIdx >= 0) { tintSpec = { dict: after.slice(dictIdx, after.lastIndexOf('>>') + 2) }; altSpec = parseAltSpec(after.slice(0, dictIdx)); }
      else { var refs = [], rr, rre = /(\d+\s+\d+)\s+R/g; while ((rr = rre.exec(after))) refs.push(rr[1]); tintSpec = refs.length ? { ref: refs[refs.length - 1] } : null; altSpec = parseAltSpec(after.replace(/(\d+\s+\d+)\s+R\s*\]?\s*$/, '')); }
      var altDesc = await resolveColorSpaceDesc(altSpec, depth + 1);
      if (!altDesc) altDesc = { n: 4, toRGB: function (c) { return cmyk2rgb(c); } };
      var tintFn = tintSpec ? await compileFunction(tintSpec, 0) : null;
      return { n: nIn, sep: true, toRGB: function (tints) { if (!tintFn) return null; var alt = tintFn(tints); if (!alt) return null; return altDesc.toRGB(alt); } };
    }
    if (/\/Indexed/.test(s)) return null; // index colours are rare in scn; skip
    return null;
  }
  async function resolveColorSpaces(resStr) {
    var map = {};
    try {
      var csStr = await resolveDictOrRef(dictValueAfter(resStr, 'ColorSpace'));
      if (!csStr) return map;
      // named entries: /Name ref  OR  /Name [ ... ]
      var re = /\/([A-Za-z0-9_.\-]+)\s+(\d+\s+\d+\s+R|\[)/g, mm;
      while ((mm = re.exec(csStr))) {
        var name = mm[1], spec;
        if (mm[2] === '[') { var depth = 0, j = mm.index + mm[0].length - 1, k; for (k = j; k < csStr.length; k++) { if (csStr[k] === '[') depth++; else if (csStr[k] === ']') { depth--; if (depth === 0) { k++; break; } } } spec = csStr.slice(j, k); }
        else spec = { ref: mm[2].replace(/\s+R$/, '') };
        try { var desc = await resolveColorSpaceDesc(spec, 0); if (desc) map[name] = desc; } catch (e) { }
      }
    } catch (e) { }
    return map;
  }
  // ---- form fields (AcroForm widgets) → flattened appearance XObjects ---------
  // PostScript has no interactive forms, so we bake each field's /AP /N appearance
  // (its filled value / check mark) into the page content as a placed Form XObject,
  // exactly like the viewer flattens it. Handles checkbox/radio /AS states and the
  // standard BBox→Rect placement (PDF 12.5.5). Returns synthetic form entries + the
  // content ops to append, and merges the appearance fonts into the page fontMap.
  async function collectWidgetForms(pageKey, pageData, fontMap) {
    var res = { forms: {}, append: '' };
    if (typeof global.__pdfGetObjectByKey !== 'function' || !pageKey) return res;
    try {
      var po = await global.__pdfGetObjectByKey(pageKey);
      var pd = (po && (typeof po.dict === 'string' ? po.dict : po.raw)) || '';
      // /Annots is an ARRAY (inline `[...]` or a ref to an array object) —
      // dictValueAfter only handles dict/ref values, so extract it directly.
      var annotsStr = '';
      var aInline = pd.match(/\/Annots\s*\[([\s\S]*?)\]/);
      if (aInline) annotsStr = aInline[1];
      else { var aRef = pd.match(/\/Annots\s+(\d+\s+\d+)\s+R/); if (aRef) { var aObj = await global.__pdfGetObjectByKey(aRef[1]); annotsStr = (aObj && (typeof aObj.dict === 'string' ? aObj.dict : aObj.raw)) || ''; } }
      if (!annotsStr) return res;
      var refs = [], rm, rre = /(\d+)\s+(\d+)\s+R/g;
      while ((rm = rre.exec(annotsStr))) refs.push(rm[1] + ' ' + rm[2]);
      var seq = 0;
      for (var ri = 0; ri < refs.length; ri++) {
        var a = await global.__pdfGetObjectByKey(refs[ri]);
        var ad = (a && (typeof a.dict === 'string' ? a.dict : a.raw)) || '';
        if (!/\/Subtype\s*\/Widget/.test(ad) && !/\/AP\b/.test(ad)) continue;
        // skip Hidden (flag bit 2 =2) / NoView (bit 6 =32)
        var fFlag = +((ad.match(/\/F\s+(\d+)/) || [])[1] || 0);
        if (fFlag & 2 || fFlag & 32) continue;
        var rectM = ad.match(/\/Rect\s*\[([^\]]+)\]/); if (!rectM) continue;
        var rect = rectM[1].trim().split(/\s+/).map(parseFloat); if (rect.length < 4) continue;
        var apStr = await resolveDictOrRef(dictValueAfter(ad, 'AP')); if (!apStr) continue;
        // /N is either a direct stream ref, or a subdict of appearance states.
        var nRef = null;
        var nDirect = apStr.match(/\/N\s+(\d+\s+\d+)\s+R/);
        if (nDirect) nRef = nDirect[1];
        else {
          var nDict = await resolveDictOrRef(dictValueAfter(apStr, 'N'));
          var asName = (ad.match(/\/AS\s*\/([^\s/>\]]+)/) || [])[1];
          if (nDict && asName) { var stM = nDict.match(new RegExp('/' + asName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+(\\d+\\s+\\d+)\\s+R')); if (stM) nRef = stM[1]; }
          if (!nRef && asName && /^Off$/i.test(asName)) continue; // unchecked → nothing to draw
        }
        if (!nRef) continue;
        var apObj = await global.__pdfGetObjectByKey(nRef);
        await ensureDecoded(apObj, pageData);
        var apd = (apObj && typeof apObj.dict === 'string') ? apObj.dict : '';
        var apContent = apObj && (apObj.decoded || apObj.stream) || '';
        if (!apContent) continue;
        var bboxM = apd.match(/\/BBox\s*\[([^\]]+)\]/); var bbox = bboxM ? bboxM[1].trim().split(/\s+/).map(parseFloat) : [0, 0, rect[2] - rect[0], rect[3] - rect[1]];
        var mtx = [1, 0, 0, 1, 0, 0]; var mM = apd.match(/\/Matrix\s*\[([^\]]+)\]/); if (mM) { var av = mM[1].trim().split(/\s+/).map(parseFloat); if (av.length === 6) mtx = av; }
        // transform BBox corners by Matrix → transformed bounds
        function tp(x, y) { return [mtx[0] * x + mtx[2] * y + mtx[4], mtx[1] * x + mtx[3] * y + mtx[5]]; }
        var cs = [tp(bbox[0], bbox[1]), tp(bbox[2], bbox[1]), tp(bbox[2], bbox[3]), tp(bbox[0], bbox[3])];
        var txmin = Math.min(cs[0][0], cs[1][0], cs[2][0], cs[3][0]), txmax = Math.max(cs[0][0], cs[1][0], cs[2][0], cs[3][0]);
        var tymin = Math.min(cs[0][1], cs[1][1], cs[2][1], cs[3][1]), tymax = Math.max(cs[0][1], cs[1][1], cs[2][1], cs[3][1]);
        var rx0 = Math.min(rect[0], rect[2]), ry0 = Math.min(rect[1], rect[3]), rw = Math.abs(rect[2] - rect[0]), rh = Math.abs(rect[3] - rect[1]);
        var sx = (txmax - txmin) > 1e-6 ? rw / (txmax - txmin) : 1, sy = (tymax - tymin) > 1e-6 ? rh / (tymax - tymin) : 1;
        var A = [sx, 0, 0, sy, rx0 - sx * txmin, ry0 - sy * tymin];
        var nm = 'WF' + (++seq) + '_' + (pageKey.replace(/\s/g, '_'));
        var apResStr = await resolveDictOrRef(dictValueAfter(apd, 'Resources'));
        var sub = await resolveXObjects(apResStr, apContent, 1, pageData);
        res.forms[nm] = { content: apContent, matrix: mtx, sub: sub };
        res.append += ' q ' + A.map(function (z) { return (Math.round(z * 1000) / 1000); }).join(' ') + ' cm /' + nm + ' Do Q';
        // merge appearance fonts (their names, e.g. /Helv, differ from page fonts)
        try {
          if (typeof global.cacheFontsFromResources === 'function' && fontMap instanceof Map && apResStr) {
            var fc = await global.cacheFontsFromResources(apResStr, nm);
            if (fc instanceof Map) fc.forEach(function (v, k) { if (!fontMap.has(k)) fontMap.set(k, v); });
          }
        } catch (e) { }
      }
    } catch (e) { }
    return res;
  }
  async function resolvePageXObjects(pageKey, content, pageIndex) {
    if (typeof global.__pdfGetObjectByKey !== 'function' || !pageKey) return { images: {}, forms: {} };
    try {
      var po = await global.__pdfGetObjectByKey(pageKey);
      var dictStr = (po && (typeof po.dict === 'string' ? po.dict : (typeof po.raw === 'string' ? po.raw : ''))) || '';
      var resStr = await resolveDictOrRef(dictValueAfter(dictStr, 'Resources'));
      // Transparency page → rastered whole (textOnly translation): skip ALL image/
      // form/shading resolution. It's wasted work (the full-page raster supplies the
      // imagery) AND decoding many images here can exhaust canvas contexts, leaving
      // the subsequent renderPdfToImages page render BLANK.
      var needsRaster = await pageUsesSoftMask(resStr);
      if (needsRaster) return { images: {}, forms: {}, shadings: {}, patterns: {}, colorSpaces: {}, needsRaster: true };
      // Real pageData (objects store) so KeyPDF's image decoder can resolve+decode
      // any image type; fall back to a stub if the accessor is unavailable.
      var pageData = null;
      if (typeof global.__pdfGetPageData === 'function' && typeof pageIndex === 'number') { try { pageData = await global.__pdfGetPageData(pageIndex); } catch (e) { } }
      if (!pageData) pageData = { pageDict: dictStr, resources: resStr };
      else if (!pageData.pageDict) pageData.pageDict = dictStr;
      var xo = await resolveXObjects(resStr, content, 0, pageData);
      xo.shadings = await resolveShadings(resStr);
      xo.patterns = await resolvePatterns(resStr);
      xo.colorSpaces = await resolveColorSpaces(resStr);
      xo.needsRaster = false;
      // forms may reference their own shadings — merge nested (best-effort)
      return xo;
    } catch (e) { return { images: {}, forms: {}, shadings: {}, patterns: {}, colorSpaces: {} }; }
  }
  // True if an ExtGState dict string declares transparency flat PostScript can't
  // reproduce: a soft-mask group, a non-Normal blend mode, or constant alpha < 1.
  function hasTransparentGS(d) {
    // Soft-mask groups and non-Normal blend modes CANNOT be reproduced in flat PS
    // → raster. Constant alpha (/ca,/CA < 1) alone is NOT a trigger: it's usually a
    // single faint element that vector rendering approximates fine, and rasterising
    // the whole page for it regresses an otherwise-clean vector page (e.g. 0000119).
    if (/\/SMask\s+\d+\s+\d+\s+R/.test(d)) return true;
    if (/\/SMask\s*<</.test(d)) return true;
    var bm = d.match(/\/BM\s*(?:\/([A-Za-z]+)|\[\s*\/([A-Za-z]+))/);
    if (bm && !/^(Normal|Compatible)$/.test(bm[1] || bm[2] || '')) return true;
    return false;
  }
  // Detect transparency the flat-PostScript path can't composite (soft masks,
  // blend modes, constant alpha, or many soft-masked images) — anywhere in the
  // page's resources OR one level into its Form XObjects. Such pages are rendered
  // by KeyPDF's own compositor and embedded as a raster (hybrid mode).
  async function resStrHasTransparency(resStr, depth) {
    if (depth > 2) return false;
    try {
      var egStr = await resolveDictOrRef(dictValueAfter(resStr, 'ExtGState'));
      if (egStr) {
        if (hasTransparentGS(egStr)) return true;
        var refs = {}, mm, re = /\/([A-Za-z0-9_.]+)\s+(\d+\s+\d+)\s+R/g;
        while ((mm = re.exec(egStr))) refs[mm[1]] = mm[2];
        for (var k in refs) { var o = await global.__pdfGetObjectByKey(refs[k]); var d = (o && typeof o.dict === 'string') ? o.dict : ''; if (hasTransparentGS(d)) return true; }
      }
      var xoStr = await resolveDictOrRef(dictValueAfter(resStr, 'XObject'));
      if (xoStr) {
        var cnt = 0, m2, r2 = /\/([A-Za-z0-9_.]+)\s+(\d+\s+\d+)\s+R/g, formRes = [];
        while ((m2 = r2.exec(xoStr))) {
          var oo = await global.__pdfGetObjectByKey(m2[2]); var dd = (oo && typeof oo.dict === 'string') ? oo.dict : '';
          // A soft-masked image NESTED inside a form (depth ≥ 1) can't be composited
          // by the page-level decoder — its resource name doesn't resolve in the page
          // context, so it renders blank (a whole cover page vanished). Raster those.
          // At the page level, only the many-tile fake-alpha trick (≥3) needs raster.
          if (/\/Subtype\s*\/Image/.test(dd) && (/\/SMask\s+\d+\s+\d+\s+R/.test(dd) || /\/Mask\s+\d+\s+\d+\s+R/.test(dd))) { cnt++; if (cnt >= (depth >= 1 ? 1 : 3)) return true; }
          else if (/\/Subtype\s*\/Form/.test(dd)) { var fr = dictValueAfter(dd, 'Resources'); if (fr) formRes.push(fr); }
        }
        for (var fi = 0; fi < formRes.length && fi < 24; fi++) { var frs = await resolveDictOrRef(formRes[fi]); if (frs && await resStrHasTransparency(frs, depth + 1)) return true; }
      }
    } catch (e) { }
    return false;
  }
  async function pageUsesSoftMask(resStr) {
    if (typeof global.__KP_PS_HYBRID !== 'undefined' && !global.__KP_PS_HYBRID) return false;
    return await resStrHasTransparency(resStr, 0);
  }

  function parseBox(ds, key) {
    var m = ds.match(new RegExp('\\/' + key + '\\s*\\[([^\\]]+)\\]'));
    if (!m) return null;
    var a = m[1].trim().split(/\s+/).map(parseFloat);
    return (a.length >= 4 && a.slice(0, 4).every(function (x) { return !isNaN(x); })) ? a.slice(0, 4) : null;
  }
  // The TRUE /MediaBox (walking /Parent), NOT the CropBox. Ghostscript renders a
  // PDF to its MediaBox by default, so the exporter must size pages the same way
  // — __pdfGetPageMediaBox returns the (possibly much smaller) CropBox, which for
  // cropped pages mis-sizes/mis-places everything vs the gs reference.
  async function getPageMediaBoxTrue(pageKey) {
    if (typeof global.__pdfGetObjectByKey !== 'function' || !pageKey) return null;
    try {
      var po = await global.__pdfGetObjectByKey(pageKey);
      var ds = String((po && (po.dict || po.raw)) || '');
      var mb = parseBox(ds, 'MediaBox'); if (mb) return mb;
      var pm = ds.match(/\/Parent\s+(\d+\s+\d+)\s+R/), guard = 0;
      while (pm && guard++ < 8) { var pp = await global.__pdfGetObjectByKey(pm[1]); var pds = String((pp && (pp.dict || pp.raw)) || ''); var pmb = parseBox(pds, 'MediaBox'); if (pmb) return pmb; pm = pds.match(/\/Parent\s+(\d+\s+\d+)\s+R/); }
    } catch (e) { }
    return null;
  }

  async function getPageRotate(pageKey) {
    if (typeof global.__pdfGetObjectByKey !== 'function' || !pageKey) return 0;
    try {
      var po = await global.__pdfGetObjectByKey(pageKey);
      var ds = String((po && (po.dict || po.raw)) || '');
      var rm = ds.match(/\/Rotate\s+(-?\d+)/);
      if (rm) return ((parseInt(rm[1], 10) % 360) + 360) % 360;
      var pm = ds.match(/\/Parent\s+(\d+\s+\d+)\s+R/);
      if (pm) { var pp = await global.__pdfGetObjectByKey(pm[1]); var pds = String((pp && (pp.dict || pp.raw)) || ''); var prm = pds.match(/\/Rotate\s+(-?\d+)/); if (prm) return ((parseInt(prm[1], 10) % 360) + 360) % 360; }
    } catch (e) { }
    return 0;
  }

  // ---- main: translate a loaded PDF to PostScript ---------------------------
  async function pdfToPostScript(opts) {
    opts = opts || {};
    if (typeof global.__pdfGetPageCount !== 'function' || typeof global.__pdfGetPageContentString !== 'function') throw new Error('No PDF loaded / viewer API unavailable');
    var pageCount = await global.__pdfGetPageCount();
    var reg = makeFontRegistry();
    var pageBodies = [], pageBoxes = [], pageRots = [], pageRaster = [];
    for (var pi = 0; pi < pageCount; pi++) {
      var cs = await global.__pdfGetPageContentString(pi);
      var content = (cs && cs.content) || '';
      var pageKey = cs ? (cs.num + ' ' + cs.gen) : null;
      var fontMap = (global.__pdfFontCachesByPage instanceof Map && pageKey) ? global.__pdfFontCachesByPage.get(pageKey) : null;
      if (!(fontMap instanceof Map) && pageKey && typeof global.__pdfGetOrBuildPageFontCache === 'function' && typeof global.__pdfGetObjectByKey === 'function') {
        try {
          var pageObj = await global.__pdfGetObjectByKey(pageKey);
          fontMap = await global.__pdfGetOrBuildPageFontCache(pageObj, pageKey, content);
        } catch (e) { }
      }
      if (!(fontMap instanceof Map)) fontMap = global.fontCache instanceof Map ? global.fontCache : new Map();
      // Prefer the TRUE MediaBox (gs renders to it); fall back to the viewer's
      // box accessor (CropBox) only if the page dict has no parseable MediaBox.
      var box = null; try { box = await getPageMediaBoxTrue(pageKey); } catch (e) { }
      if (!box || box.length < 4) { try { box = await global.__pdfGetPageMediaBox(pi); } catch (e) { } }
      if (!box || box.length < 4) box = [0, 0, 612, 792];
      pageBoxes.push(box);
      var rotate = await getPageRotate(pageKey);
      pageRots.push(rotate);
      var xobjs = await resolvePageXObjects(pageKey, content, pi);
      // Flatten AcroForm field appearances (filled values, check marks) into the
      // page — PostScript has no interactive forms.
      if (!xobjs.needsRaster) {
        try {
          var pgData = (typeof global.__pdfGetPageData === 'function') ? await global.__pdfGetPageData(pi).catch(function () { return null; }) : null;
          var wf = await collectWidgetForms(pageKey, pgData, fontMap);
          if (wf.append) { if (!xobjs.forms) xobjs.forms = {}; for (var wk in wf.forms) xobjs.forms[wk] = wf.forms[wk]; content += '\n' + wf.append; }
        } catch (e) { }
      }
      // A non-embedded composite font cannot be represented faithfully in a
      // self-contained PostScript file (the recipient may not own the CJK font).
      // Rasterise the visible page, while retaining the best-effort text layer
      // underneath, instead of dropping text or substituting distorted glyphs.
      var tfRe = /\/([^\s/<>\[\]()]+)\s+[-+]?(?:\d+\.?\d*|\.\d+)\s+Tf\b/g, tfm, missingComposite = false;
      while ((tfm = tfRe.exec(content))) {
        var tfEntry = fontMap.get(tfm[1]);
        if (reg.requiresRaster(tfEntry)) { missingComposite = true; break; }
      }
      if (missingComposite) xobjs.needsRaster = true;
      // Base CTM = shift MediaBox origin to 0,0 then apply /Rotate.
      var pw0 = box[2] - box[0], ph0 = box[3] - box[1];
      var rotCTM = rotate === 90 ? [0, -1, 1, 0, 0, pw0] : rotate === 180 ? [-1, 0, 0, -1, pw0, ph0] : rotate === 270 ? [0, 1, -1, 0, ph0, 0] : [1, 0, 0, 1, 0, 0];
      var baseCTM = matMul([1, 0, 0, 1, -box[0], -box[1]], rotCTM);
      // Full-fidelity mode (__KP_PS_FULL_RASTER): rasterise EVERY page's appearance
      // — the only way to guarantee the PS looks like the PDF within ~0.1%, since
      // re-interpreting text/vector always leaves a sub-pixel floor. A selectable
      // vector text layer is still emitted UNDER the image (translatePage textOnly),
      // so the result stays searchable/copyable despite being pixel-exact.
      var raster = !!xobjs.needsRaster || global.__KP_PS_FULL_RASTER === true;
      pageRaster.push(raster);
      // Raster pages: emit ONLY a selectable text layer here; the full-page image
      // is composed in below (image ON TOP of the text so it's hidden but extractable).
      pageBodies.push(translatePage(content, fontMap, reg, box, xobjs, baseCTM, raster));
    }
    // Full-fidelity rasters for the transparency pages (KeyPDF composites them
    // correctly where flat PostScript can't). renderPdfToImages re-parses the doc
    // and resets state, so it runs AFTER the text/vector pass has read everything.
    var rasterMap = {};
    var flagged = []; for (var fp = 0; fp < pageRaster.length; fp++) if (pageRaster[fp]) flagged.push(fp + 1);
    if (flagged.length) {
      try {
        var fb = global.__pdfFileBytes;
        var scale = Number(global.__KP_PS_RASTER_SCALE) || 2;
        if (fb instanceof Uint8Array && typeof global.renderPdfToImages === 'function') {
          global.__pdfPsDidReset = true; // renderPdfToImages resets the loaded doc
          var rres = await global.renderPdfToImages(fb, { format: 'jpeg', outputScale: scale, pages: flagged });
          (rres || []).forEach(function (r) {
            if (r && r.ok !== false && r.dataUrl) {
              var b64 = r.dataUrl.split(',')[1] || ''; var bin = (typeof atob === 'function') ? atob(b64) : '';
              var u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i) & 255;
              rasterMap[r.pageIndex] = { bytes: u, w: r.width, h: r.height };
            }
          });
        }
      } catch (e) { }
    }
    function fullPageImagePS(img, mw, mh) {
      // Trust the JPEG's own SOF dimensions, not the renderer's reported size.
      var jd = jpegDims(img.bytes) || { w: img.w, h: img.h };
      var iw = jd.w, ih = jd.h;
      return 'gsave\n[' + fnum(mw) + ' 0 0 ' + fnum(mh) + ' 0 0] concat\n/DeviceRGB setcolorspace\n'
        + '<< /ImageType 1 /Width ' + iw + ' /Height ' + ih + ' /BitsPerComponent 8 /Decode [0 1 0 1 0 1] /ImageMatrix ['
        + iw + ' 0 0 ' + (-ih) + ' 0 ' + ih + '] /DataSource currentfile /ASCII85Decode filter /DCTDecode filter >> image\n'
        + A85(img.bytes) + '\ngrestore\n';
    }
    // Assemble DSC PostScript (conformant so strict viewers — macOS Preview/
    // Quartz — render it, not just the lenient Ghostscript).
    var fontsPS = reg.emitFonts();
    var suppliedFonts = reg.fontNames();
    var maxW = 0, maxH = 0;
    pageBoxes.forEach(function (b) { maxW = Math.max(maxW, b[2] - b[0]); maxH = Math.max(maxH, b[3] - b[1]); });
    var head = '%!PS-Adobe-3.0\n%%Creator: KeyPDF\n%%Title: KeyPDF export\n';
    head += '%%LanguageLevel: 3\n%%Pages: ' + pageCount + '\n';
    head += '%%BoundingBox: 0 0 ' + Math.ceil(maxW) + ' ' + Math.ceil(maxH) + '\n';
    if (suppliedFonts.length) head += '%%DocumentSuppliedResources: font ' + suppliedFonts.join(' ') + '\n';
    head += '%%EndComments\n';
    head += '%%BeginProlog\n%%EndProlog\n';
    head += '%%BeginSetup\n' + fontsPS + '%%EndSetup\n';
    var body = '';
    for (var p = 0; p < pageBodies.length; p++) {
      var b = pageBoxes[p], rot = pageRots[p] || 0;
      var pw = b[2] - b[0], ph = b[3] - b[1];
      // /Rotate 90/270 swaps the rendered page dimensions.
      var mw = (rot === 90 || rot === 270) ? ph : pw, mh = (rot === 90 || rot === 270) ? pw : ph;
      body += '%%Page: ' + (p + 1) + ' ' + (p + 1) + '\n%%PageBoundingBox: 0 0 ' + Math.ceil(mw) + ' ' + Math.ceil(mh) + '\n%%BeginPageSetup\n';
      // Set THIS page's media size FIRST (before save) so gs/viewers render at the
      // real dimensions — setpagedevice inside a save/restore is silently dropped.
      body += '<< /PageSize [' + fnum(mw) + ' ' + fnum(mh) + '] >> setpagedevice\n';
      body += '/pgsave save def\n';
      body += '%%EndPageSetup\n';
      body += pageBodies[p];
      // Hybrid: lay the full-page raster over the (hidden) selectable text layer.
      if (pageRaster[p] && rasterMap[p]) body += fullPageImagePS(rasterMap[p], mw, mh);
      body += 'pgsave restore\nshowpage\n';
    }
    var ps = head + body + '%%Trailer\n%%EOF\n';
    return u8FromLatin1(ps);
  }

  // Translate one page's content stream into PostScript (coordinates baked to
  // page space via a JS-tracked CTM; q/Q -> gsave/grestore to scope clip/colour).
  // textOnly: emit ONLY the text `show` runs (no fills/strokes/clips/images/
  // shadings). Used to lay a selectable, extractable text layer UNDER a full-page
  // raster on transparency pages the vector path can't composite (hybrid mode).
  function translatePage(content, fontMap, reg, box, xobjs, baseCTM, textOnly) {
    xobjs = xobjs || { images: {}, forms: {} };
    var imageMap = xobjs.images || {}, formMap = xobjs.forms || {}, shadingMap = xobjs.shadings || {}, patternMap = xobjs.patterns || {}, csMap = xobjs.colorSpaces || {};
    var toks = tokenizeContent(content);
    var out = [];
    var ctm = baseCTM ? baseCTM.slice() : [1, 0, 0, 1, 0, 0], ctmStack = [], gsStack = [];
    var fill = [0], stroke = [0]; // gray by default
    var fillPattern = null; // active PatternType-2 shading fill (from /Pattern cs + scn)
    var fillIsPattern = false; // current fill colorspace is /Pattern
    var fillCS = null, strokeCS = null; // named Separation/DeviceN/ICC colour-space descriptors
    var lineWidth = 1;
    var path = []; // baked subpath commands as PS strings
    var curUser = [0, 0];
    // text state
    var tm = [1, 0, 0, 1, 0, 0], tlm = [1, 0, 0, 1, 0, 0];
    var tf = null, tfSize = 0, tc = 0, tw = 0, th = 100, tl = 0, trise = 0, trender = 0;
    var stack = []; // operand stack (numbers/strings/names/arrays)
    var arrMode = null;

    function num(v) { return typeof v === 'number' ? v : 0; }
    function colorPS(c) { if (c.length === 1) return fnum(c[0]) + ' setgray'; if (c.length === 3) return fnum(c[0]) + ' ' + fnum(c[1]) + ' ' + fnum(c[2]) + ' setrgbcolor'; if (c.length === 4) return fnum(c[0]) + ' ' + fnum(c[1]) + ' ' + fnum(c[2]) + ' ' + fnum(c[3]) + ' setcmykcolor'; return '0 setgray'; }
    function bake(x, y) { var p = apply(ctm, x, y); return fnum(p[0]) + ' ' + fnum(p[1]); }

    function flushFill(eo) {
      if (!path.length) return;
      if (textOnly) { path = []; return; }
      // In a /Pattern colour space with no resolved shading pattern (e.g. a
      // PatternType 1 tiling pattern we don't emit) DON'T paint the stale/default
      // colour — that turns an unhandled full-page pattern fill into a BLACK page.
      if (fillIsPattern && !fillPattern) { path = []; return; }
      if (fillPattern) {
        // Shading pattern: clip to the path, then paint the gradient inside it.
        // Pattern matrix maps pattern space → the page's default (base) space, so
        // compose it with the base CTM (NOT the current cm) per PDF §8.7.3.1.
        var pm = matMul(fillPattern.matrix, baseCTM || [1, 0, 0, 1, 0, 0]);
        out.push('gsave'); out.push('newpath'); out.push(path.join('\n')); out.push(eo ? 'eoclip' : 'clip');
        out.push('[' + pm.map(fnum).join(' ') + '] concat');
        // stopped/cleartomark guard: a malformed shading (rangecheck in shfill)
        // must not abort the whole page — skip it and keep everything else.
        out.push('mark { ' + fillPattern.shading + ' shfill } stopped cleartomark');
        out.push('grestore');
        path = []; return;
      }
      out.push(colorPS(fill)); out.push('newpath'); out.push(path.join('\n')); out.push(eo ? 'eofill' : 'fill'); path = [];
    }
    function flushStroke() { if (!path.length) return; if (textOnly) { path = []; return; } out.push(colorPS(stroke)); out.push(fnum(lineWidth * scaleOf(ctm)) + ' setlinewidth'); out.push('newpath'); out.push(path.join('\n')); out.push('stroke'); path = []; }
    function flushClip(eo) {
      if (textOnly) { path = []; return; }
      if (!path.length) return;
      // Skip a degenerate (zero-area) clip: clipping to a collapsed point/line
      // blanks everything after it. The source renders fine, so a collapsed path
      // is a baking artefact, not intent — dropping the clip is the safe choice.
      var xs = [], ys = [];
      for (var ci = 0; ci < path.length; ci++) { var mm = path[ci].match(/-?\d+\.?\d*/g); if (mm) for (var q = 0; q + 1 < mm.length; q += 2) { xs.push(parseFloat(mm[q])); ys.push(parseFloat(mm[q + 1])); } }
      if (xs.length) { var w = Math.max.apply(null, xs) - Math.min.apply(null, xs), h = Math.max.apply(null, ys) - Math.min.apply(null, ys); if (w < 0.01 && h < 0.01) { return; } }
      out.push('newpath'); out.push(path.join('\n')); out.push(eo ? 'eoclip' : 'clip');
    }

    function showText(bytes) {
      if (!tf) return;
      var rec = reg.get(tf); if (!rec) return;
      var bpc = rec.isCID ? 2 : 1;
      var i;
      var draw = (trender !== 3 && trender !== 7);
      // Font orientation is constant across the run (only the text translation
      // changes), so set the font once, then bake each glyph's own origin.
      var linear = matMul(matMul([tfSize * (th / 100), 0, 0, tfSize, 0, trise], tm), ctm);
      var fontSet = false;
      for (i = 0; i + bpc <= bytes.length; i += bpc) {
        var code = bpc === 2 ? (bytes[i] << 8 | bytes[i + 1]) : bytes[i];
        var newCode = reg.use(rec, code);
        var g = rec.used.get(code);
        var w0 = (g ? g.adv1000 : 0) / 1000;
        if (draw) {
          var trm = matMul(matMul([tfSize * (th / 100), 0, 0, tfSize, 0, trise], tm), ctm);
          if (!fontSet) { out.push(colorPS(trender === 1 || trender === 5 ? stroke : fill)); out.push('/' + rec.psName + ' findfont [' + [linear[0], linear[1], linear[2], linear[3], 0, 0].map(fnum).join(' ') + '] makefont setfont'); fontSet = true; }
          out.push(fnum(trm[4]) + ' ' + fnum(trm[5]) + ' moveto ' + psString([newCode]) + ' show');
        }
        // advance text matrix in text space
        var tx = (w0 * tfSize + tc + (code === 32 && bpc === 1 ? tw : 0)) * (th / 100);
        tm = matMul([1, 0, 0, 1, tx, 0], tm);
      }
    }

    for (var ti = 0; ti < toks.length; ti++) {
      var t = toks[ti];
      if (t.t === 'num') { stack.push(t.v); continue; }
      if (t.t === 'str') { stack.push({ str: t.v }); continue; }
      if (t.t === 'name') { stack.push({ name: t.v }); continue; }
      var op = t.v;
      if (op === '[') { arrMode = []; stack.push({ arrStart: true }); continue; }
      if (op === ']') { var arr = []; while (stack.length && !stack[stack.length - 1].arrStart) arr.unshift(stack.pop()); if (stack.length) stack.pop(); stack.push({ arr: arr }); continue; }
      if (op === '<<') { stack.push({ dictStart: true }); continue; }
      if (op === '>>') { while (stack.length && !stack[stack.length - 1].dictStart) stack.pop(); if (stack.length) stack.pop(); stack.push({ dict: true }); continue; }
      var a = stack;
      function n(k) { var v = a[a.length - k]; return typeof v === 'number' ? v : 0; }
      switch (op) {
        // graphics state
        // q/Q save/restore the FULL graphics state — not just the CTM. We track
        // colour/colour-space/line-width in JS and emit them per-paint, so they
        // must be stacked too, else a `q 0 g … Q` leaks black past the restore
        // (line-background boxes filled with the wrong, stale colour).
        case 'q': ctmStack.push(ctm.slice()); gsStack.push({ fill: fill.slice(), stroke: stroke.slice(), fillPattern: fillPattern, fillIsPattern: fillIsPattern, fillCS: fillCS, strokeCS: strokeCS, lineWidth: lineWidth, tc: tc, tw: tw, th: th, tl: tl, trise: trise, trender: trender, tf: tf, tfSize: tfSize }); out.push('gsave'); break;
        case 'Q': if (ctmStack.length) ctm = ctmStack.pop(); if (gsStack.length) { var gsv = gsStack.pop(); fill = gsv.fill; stroke = gsv.stroke; fillPattern = gsv.fillPattern; fillIsPattern = gsv.fillIsPattern; fillCS = gsv.fillCS; strokeCS = gsv.strokeCS; lineWidth = gsv.lineWidth; tc = gsv.tc; tw = gsv.tw; th = gsv.th; tl = gsv.tl; trise = gsv.trise; trender = gsv.trender; tf = gsv.tf; tfSize = gsv.tfSize; } out.push('grestore'); break;
        case 'cm': ctm = matMul([n(6), n(5), n(4), n(3), n(2), n(1)], ctm); break;
        case 'w': lineWidth = n(1); break;
        case 'J': out.push(Math.round(n(1)) + ' setlinecap'); break;
        case 'j': out.push(Math.round(n(1)) + ' setlinejoin'); break;
        case 'M': out.push(fnum(n(1)) + ' setmiterlimit'); break;
        case 'd': break; // dash: TODO
        case 'gs': break; // ext gstate: ignore
        case 'ri': case 'i': break;
        // color
        case 'g': fill = [n(1)]; fillPattern = null; fillIsPattern = false; break;
        case 'G': stroke = [n(1)]; break;
        case 'rg': fill = [n(3), n(2), n(1)]; fillPattern = null; fillIsPattern = false; break;
        case 'RG': stroke = [n(3), n(2), n(1)]; break;
        case 'k': fill = [n(4), n(3), n(2), n(1)]; fillPattern = null; fillIsPattern = false; break;
        case 'K': stroke = [n(4), n(3), n(2), n(1)]; break;
        case 'sh': { if (textOnly) break; var shn = null; for (var shi = a.length - 1; shi >= 0; shi--) { if (a[shi] && a[shi].name) { shn = a[shi].name; break; } } var shd = shn && shadingMap[shn]; if (shd) { out.push('gsave'); out.push('[' + [ctm[0], ctm[1], ctm[2], ctm[3], ctm[4], ctm[5]].map(fnum).join(' ') + '] concat'); out.push('mark { ' + shd + ' shfill } stopped cleartomark'); out.push('grestore'); } break; }
        case 'cs': { var csn = null; for (var ci = a.length - 1; ci >= 0; ci--) { if (a[ci] && a[ci].name) { csn = a[ci].name; break; } } fillIsPattern = (csn === 'Pattern'); if (!fillIsPattern) fillPattern = null; fillCS = (csn && csMap[csn]) || null; break; }
        case 'CS': { var csn2 = null; for (var ci2 = a.length - 1; ci2 >= 0; ci2--) { if (a[ci2] && a[ci2].name) { csn2 = a[ci2].name; break; } } strokeCS = (csn2 && csMap[csn2]) || null; break; }
        case 'sc': case 'scn': {
          // /Pattern colorspace: last name operand names a shading pattern.
          if (fillIsPattern) { var pn = null; for (var pi2 = a.length - 1; pi2 >= 0; pi2--) { if (a[pi2] && a[pi2].name) { pn = a[pi2].name; break; } } fillPattern = (pn && patternMap[pn]) || null; break; }
          fillPattern = null;
          var vals = []; for (var vi = 0; vi < a.length; vi++) if (typeof a[vi] === 'number') vals.push(a[vi]);
          if (fillCS && fillCS.toRGB && vals.length) { try { var rgb = fillCS.toRGB(vals); if (rgb && rgb.length === 3) { fill = rgb; break; } } catch (e) { } }
          if (vals.length >= 1 && vals.length <= 4) fill = vals.slice(-4); break;
        }
        case 'SC': case 'SCN': {
          var vals2 = []; for (var vj = 0; vj < a.length; vj++) if (typeof a[vj] === 'number') vals2.push(a[vj]);
          if (strokeCS && strokeCS.toRGB && vals2.length) { try { var rgb2 = strokeCS.toRGB(vals2); if (rgb2 && rgb2.length === 3) { stroke = rgb2; break; } } catch (e) { } }
          if (vals2.length >= 1 && vals2.length <= 4) stroke = vals2.slice(-4); break;
        }
        // path construction (bake to page space)
        case 'm': { var p0 = apply(ctm, n(2), n(1)); curUser = [n(2), n(1)]; path.push(fnum(p0[0]) + ' ' + fnum(p0[1]) + ' moveto'); break; }
        case 'l': { var p1 = apply(ctm, n(2), n(1)); curUser = [n(2), n(1)]; path.push(fnum(p1[0]) + ' ' + fnum(p1[1]) + ' lineto'); break; }
        case 'c': { var c1 = apply(ctm, n(6), n(5)), c2 = apply(ctm, n(4), n(3)), c3 = apply(ctm, n(2), n(1)); curUser = [n(2), n(1)]; path.push([c1[0], c1[1], c2[0], c2[1], c3[0], c3[1]].map(fnum).join(' ') + ' curveto'); break; }
        case 'v': { var v2 = apply(ctm, curUser[0], curUser[1]), v3 = apply(ctm, n(4), n(3)), v4 = apply(ctm, n(2), n(1)); curUser = [n(2), n(1)]; path.push([v2[0], v2[1], v3[0], v3[1], v4[0], v4[1]].map(fnum).join(' ') + ' curveto'); break; }
        case 'y': { var y2 = apply(ctm, n(4), n(3)), y4 = apply(ctm, n(2), n(1)); curUser = [n(2), n(1)]; path.push([y2[0], y2[1], y4[0], y4[1], y4[0], y4[1]].map(fnum).join(' ') + ' curveto'); break; }
        case 're': { var x = n(4), yy = n(3), w = n(2), h = n(1); var r0 = apply(ctm, x, yy), r1 = apply(ctm, x + w, yy), r2 = apply(ctm, x + w, yy + h), r3 = apply(ctm, x, yy + h); path.push(fnum(r0[0]) + ' ' + fnum(r0[1]) + ' moveto'); path.push(fnum(r1[0]) + ' ' + fnum(r1[1]) + ' lineto'); path.push(fnum(r2[0]) + ' ' + fnum(r2[1]) + ' lineto'); path.push(fnum(r3[0]) + ' ' + fnum(r3[1]) + ' lineto'); path.push('closepath'); break; }
        case 'h': path.push('closepath'); break;
        // path painting
        case 'n': path = []; break;
        case 'f': case 'F': flushFill(false); break;
        case 'f*': flushFill(true); break;
        case 'S': flushStroke(); break;
        case 's': path.push('closepath'); flushStroke(); break;
        case 'B': case 'B*': { if (textOnly) { path = []; break; } var eo = op === 'B*'; var saved = path.slice(); out.push(colorPS(fill)); out.push('newpath'); out.push(saved.join('\n')); out.push(eo ? 'eofill' : 'fill'); out.push(colorPS(stroke)); out.push(fnum(lineWidth * scaleOf(ctm)) + ' setlinewidth'); out.push('newpath'); out.push(saved.join('\n')); out.push('stroke'); path = []; break; }
        case 'b': case 'b*': { if (textOnly) { path = []; break; } path.push('closepath'); var eo2 = op === 'b*'; var saved2 = path.slice(); out.push(colorPS(fill)); out.push('newpath'); out.push(saved2.join('\n')); out.push(eo2 ? 'eofill' : 'fill'); out.push(colorPS(stroke)); out.push('newpath'); out.push(saved2.join('\n')); out.push('stroke'); path = []; break; }
        case 'W': out._pendClip = false; flushClip(false); break;
        case 'W*': flushClip(true); break;
        // text
        case 'BT': tm = [1, 0, 0, 1, 0, 0]; tlm = tm.slice(); break;
        case 'ET': break;
        case 'Tc': tc = n(1); break;
        case 'Tw': tw = n(1); break;
        case 'Tz': th = n(1); break;
        case 'TL': tl = n(1); break;
        case 'Ts': trise = n(1); break;
        case 'Tr': trender = n(1); break;
        case 'Tf': { var fname = null; for (var fi = a.length - 1; fi >= 0; fi--) { if (a[fi] && a[fi].name) { fname = a[fi].name; break; } } tfSize = n(1); tf = fname && fontMap.get(fname); break; }
        case 'Td': { tlm = matMul([1, 0, 0, 1, n(2), n(1)], tlm); tm = tlm.slice(); break; }
        case 'TD': { tl = -n(1); tlm = matMul([1, 0, 0, 1, n(2), n(1)], tlm); tm = tlm.slice(); break; }
        case 'Tm': { tlm = [n(6), n(5), n(4), n(3), n(2), n(1)]; tm = tlm.slice(); break; }
        case 'T*': { tlm = matMul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm.slice(); break; }
        case 'Tj': { var sv = null; for (var si = a.length - 1; si >= 0; si--) if (a[si] && a[si].str) { sv = a[si].str; break; } if (sv) showText(sv); break; }
        case "'": { tlm = matMul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm.slice(); var sv2 = null; for (var s2 = a.length - 1; s2 >= 0; s2--) if (a[s2] && a[s2].str) { sv2 = a[s2].str; break; } if (sv2) showText(sv2); break; }
        case '"': { tw = n(3); tc = n(2); tlm = matMul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm.slice(); var sv3 = null; for (var s3 = a.length - 1; s3 >= 0; s3--) if (a[s3] && a[s3].str) { sv3 = a[s3].str; break; } if (sv3) showText(sv3); break; }
        case 'TJ': { var arrv = null; for (var ai = a.length - 1; ai >= 0; ai--) if (a[ai] && a[ai].arr) { arrv = a[ai].arr; break; } if (arrv) { for (var ei = 0; ei < arrv.length; ei++) { var el = arrv[ei]; if (el && el.str) showText(el.str); else if (typeof el === 'number') { var dx = -el / 1000 * tfSize * (th / 100); tm = matMul([1, 0, 0, 1, dx, 0], tm); } } } break; }
        case 'BI': { /* inline image: skip to EI */ while (ti < toks.length && toks[ti].v !== 'EI') ti++; break; }
        case 'Do': {
          var xn = null; for (var di = a.length - 1; di >= 0; di--) { if (a[di] && a[di].name) { xn = a[di].name; break; } }
          var fm = xn && formMap[xn];
          if (fm) {
            // Inline the form: recurse with CTM = form.Matrix ∘ current CTM. Output
            // is already baked to device space, so just scope state with gsave/grestore.
            var formCTM = matMul(fm.matrix, ctm);
            out.push('gsave');
            out.push(translatePage(fm.content, fontMap, reg, box, fm.sub, formCTM, textOnly));
            out.push('grestore');
            break;
          }
          if (textOnly) break; // raster page: the full-page image supplies all imagery
          var im = xn && imageMap[xn];
          if (im) {
            // The image fills the unit square under the current CTM. ImageMatrix
            // [W 0 0 -H 0 H] maps that square to the W×H sample grid (top-down).
            // CRASH-SAFETY: buffer the ASCII85 data into a ReusableStream (this
            // ALWAYS consumes the inline data up to ~>, so the stream position
            // stays valid) then run `image` inside `stopped` — a bad filter/params
            // can't ioerror the whole page (which would blank the text too).
            out.push('gsave');
            out.push('[' + [ctm[0], ctm[1], ctm[2], ctm[3], ctm[4], ctm[5]].map(fnum).join(' ') + '] concat');
            var a85 = A85(im.bytes);
            var srcFilter = ' /ASCII85Decode filter' + (im.flate ? ' /FlateDecode filter' : '') + (im.mode === 'jpeg' ? ' /DCTDecode filter' : '');
            if (im.mode === 'ccitt') { var cc = im.ccitt; srcFilter = ' /ASCII85Decode filter << /K ' + cc.K + ' /Columns ' + cc.cols + (cc.rows ? ' /Rows ' + cc.rows : '') + (cc.blackIs1 ? ' /BlackIs1 true' : '') + (cc.eba ? ' /EncodedByteAlign true' : '') + ' >> /CCITTFaxDecode filter'; }
            // For JPEG data, /Width /Height MUST equal the JPEG's own SOF dims — the
            // PDF /Width /Height can differ, and a mismatch makes `image` under-read
            // so the trailing ASCII85 runs as PostScript (produces a whole broken file).
            var iw = im.w, ih = im.h;
            if (im.mode === 'jpeg') { var jdm = jpegDims(im.bytes); if (jdm && jdm.w && jdm.h) { iw = jdm.w; ih = jdm.h; } }
            var mtxImg = '[' + iw + ' 0 0 ' + (-ih) + ' 0 ' + ih + ']';
            if (im.mask) {
              out.push(colorPS(fill));
              out.push('<< /ImageType 1 /Width ' + iw + ' /Height ' + ih + ' /ImageMask true /BitsPerComponent 1 /Decode [0 1] /ImageMatrix ' + mtxImg + ' /DataSource currentfile' + srcFilter + ' >> imagemask');
            } else {
              out.push('/' + im.cs + ' setcolorspace');
              var dec = im.cs === 'DeviceCMYK' ? '[0 1 0 1 0 1 0 1]' : im.cs === 'DeviceGray' ? '[0 1]' : '[0 1 0 1 0 1]';
              out.push('<< /ImageType 1 /Width ' + iw + ' /Height ' + ih + ' /BitsPerComponent ' + im.bpc + ' /Decode ' + dec + ' /ImageMatrix ' + mtxImg + ' /DataSource currentfile' + srcFilter + ' >> image');
            }
            out.push(a85);
            out.push('grestore');
          }
          break;
        }
        default: break;
      }
      stack = [];
      a = stack;
    }
    // Self-balance gsave/grestore: some content streams (esp. pdfTeX Form XObjects)
    // leave a `q` open, relying on the form/page implicit restore. When we inline a
    // form, that stray gsave would leak and corrupt clip/CTM for everything after it
    // (a whole page can go blank). Close any still-open q here so each translatePage
    // returns a balanced fragment.
    while (ctmStack.length) { ctmStack.pop(); out.push('grestore'); }
    return out.join('\n') + '\n';
  }

  // ---- UI: "Save as PostScript" → build + download a .ps ---------------------
  async function savePostScriptDownload() {
    var status = (typeof document !== 'undefined') && document.getElementById('out');
    try {
      if (status) status.textContent = 'Converting to PostScript…';
      var bytes = await pdfToPostScript();
      var srcName = (global.__pdfCurrentFileName || (typeof document !== 'undefined' && document.getElementById('fileName') && document.getElementById('fileName').textContent) || 'document');
      var base = String(srcName).replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_') || 'document';
      var blob = new Blob([bytes], { type: 'application/postscript' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a'); a.href = url; a.download = base + '.ps';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      if (status) status.textContent = 'Saved ' + base + '.ps';
      // The hybrid raster path calls renderPdfToImages, which resets the loaded
      // document state. Reload so the open editor keeps working after the save.
      if (global.__pdfPsDidReset && global.__pdfFileBytes instanceof Uint8Array && typeof global.__pdfLoadBytes === 'function') {
        global.__pdfPsDidReset = false;
        try { await global.__pdfLoadBytes(global.__pdfFileBytes, srcName); } catch (_) { }
      }
    } catch (e) {
      console.error('[pdf-to-postscript] export failed:', e);
      if (status) status.textContent = 'PostScript export failed: ' + (e && e.message || e);
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('click', function (ev) {
      var el = ev.target && ev.target.closest && ev.target.closest('[data-pdf-action="save-postscript"]');
      if (el) { ev.preventDefault(); savePostScriptDownload(); }
    });
  }

  var internals = { parseTrueType: parseTrueType, contoursToCubic: contoursToCubic, buildType1: buildType1, psString: psString, tokenizeContent: tokenizeContent, readCmap: readCmap };
  global.__pdfToPostScriptInternals = internals;
  global.__pdfToPostScript = pdfToPostScript;
  global.__pdfSavePostScript = savePostScriptDownload;
  if (typeof module !== 'undefined' && module.exports) module.exports = internals;
})(typeof window !== 'undefined' ? window : this);
