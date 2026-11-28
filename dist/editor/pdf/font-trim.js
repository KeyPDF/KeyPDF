// Strip non-essential sfnt tables from a TrueType font before PDF embedding.
//
// Subsetting (keyfont keepUnicodeChars) empties the `glyf` table but keeps
// every other table at full size — for fonts like Ubuntu that means GPOS
// (~78KB), hdmx (~35KB), kern (~32KB), GSUB (~14KB), post (~11KB) etc. ride
// along, so a "subset" still embeds ~185KB. A PDF FontFile2 only needs the
// glyph/metric/char-map tables, so we drop the layout/hinting-metadata ones.
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  // Tables a CIDFontType2/FontFile2 embed actually needs. `cmap` is required
  // because CustomFontManager.embedFontInPDF reads it to build the CID→GID map;
  // cvt/fpgm/prep are the (small) hinting programs, kept for render quality.
  var KEEP = {
    'glyf': 1, 'loca': 1, 'head': 1, 'hhea': 1, 'hmtx': 1, 'maxp': 1,
    'cmap': 1, 'cvt ': 1, 'fpgm': 1, 'prep': 1, 'OS/2': 1
  };

  function u32(b, o) { return ((b[o] * 0x1000000) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]) >>> 0; }
  function writeU32(b, o, v) { b[o] = (v >>> 24) & 255; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; }
  function pad4(n) { return (n + 3) & ~3; }

  function trimSfntTables(input) {
    var b = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    if (b.length < 12) return b;
    var sfntVer = u32(b, 0);
    // Only glyf-flavoured TrueType (0x00010000 / 'true'). Leave CFF/OTTO alone.
    if (sfntVer !== 0x00010000 && sfntVer !== 0x74727565) return b;

    var numTables = (b[4] << 8) | b[5];
    var dir = [];
    for (var i = 0; i < numTables; i++) {
      var o = 12 + i * 16;
      var tag = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
      if (KEEP[tag]) {
        dir.push({ tag: tag, checksum: u32(b, o + 4), offset: u32(b, o + 8), length: u32(b, o + 12) });
      }
    }
    if (!dir.length || dir.length === numTables) return b; // nothing to strip

    dir.sort(function (a, c) { return a.tag < c.tag ? -1 : a.tag > c.tag ? 1 : 0; });

    var n = dir.length;
    var sr = 1, es = 0;
    while (sr * 2 <= n) { sr *= 2; es++; }
    sr *= 16;
    var rs = n * 16 - sr;

    var headerSize = 12 + n * 16;
    var bodySize = 0;
    dir.forEach(function (t) { bodySize += pad4(t.length); });

    var out = new Uint8Array(headerSize + bodySize);
    writeU32(out, 0, sfntVer);
    out[4] = (n >> 8) & 255; out[5] = n & 255;
    out[6] = (sr >> 8) & 255; out[7] = sr & 255;
    out[8] = (es >> 8) & 255; out[9] = es & 255;
    out[10] = (rs >> 8) & 255; out[11] = rs & 255;

    var pos = headerSize;
    var headOut = -1;
    dir.forEach(function (t, idx) {
      out.set(b.subarray(t.offset, t.offset + t.length), pos);
      var e = 12 + idx * 16;
      out[e] = t.tag.charCodeAt(0); out[e + 1] = t.tag.charCodeAt(1);
      out[e + 2] = t.tag.charCodeAt(2); out[e + 3] = t.tag.charCodeAt(3);
      writeU32(out, e + 4, t.checksum);
      writeU32(out, e + 8, pos);
      writeU32(out, e + 12, t.length);
      if (t.tag === 'head') headOut = pos;
      pos += pad4(t.length);
    });

    // Recompute head.checkSumAdjustment = 0xB1B0AFBA - sum(font as uint32).
    if (headOut >= 0) {
      writeU32(out, headOut + 8, 0);
      var sum = 0;
      for (var p = 0; p < out.length; p += 4) sum = (sum + u32(out, p)) >>> 0;
      writeU32(out, headOut + 8, (0xB1B0AFBA - sum) >>> 0);
    }
    return out;
  }

  window.__keypdfTrimFontTables = function (bytes) {
    try { return trimSfntTables(bytes); }
    catch (err) { console.warn('[font-trim] failed; keeping full font:', err && err.message ? err.message : err); return bytes; }
  };
}());
