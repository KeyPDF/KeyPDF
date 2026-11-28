'use strict';
// Minimal TrueType reader: enough to embed a full font and resolve
// unicode -> glyph id -> advance width. Used by the encoding-suite generator.

class TrueTypeFont {
  constructor(buffer) {
    this.b = buffer;
    this.tables = {};
    const numTables = buffer.readUInt16BE(4);
    for (let i = 0; i < numTables; i++) {
      const o = 12 + i * 16;
      const tag = buffer.toString('latin1', o, o + 4);
      this.tables[tag] = { off: buffer.readUInt32BE(o + 8), len: buffer.readUInt32BE(o + 12) };
    }
    const head = this.tables.head.off;
    this.unitsPerEm = buffer.readUInt16BE(head + 18);
    this.indexToLocFormat = buffer.readInt16BE(head + 50);
    this.numGlyphs = buffer.readUInt16BE(this.tables.maxp.off + 4);
    this.numHMetrics = buffer.readUInt16BE(this.tables.hhea.off + 34);
    this.bbox = {
      xMin: buffer.readInt16BE(head + 36),
      yMin: buffer.readInt16BE(head + 38),
      xMax: buffer.readInt16BE(head + 40),
      yMax: buffer.readInt16BE(head + 42),
    };
    this._loadCmap();
  }

  _loadCmap() {
    const b = this.b;
    const c = this.tables.cmap.off;
    const n = b.readUInt16BE(c + 2);
    let chosen = null;
    for (let i = 0; i < n; i++) {
      const o = c + 4 + i * 8;
      const plat = b.readUInt16BE(o);
      const enc = b.readUInt16BE(o + 2);
      const sub = c + b.readUInt32BE(o + 4);
      const fmt = b.readUInt16BE(sub);
      // Prefer Windows Unicode BMP (3,1) format 4.
      if (plat === 3 && enc === 1 && fmt === 4) { chosen = sub; break; }
      if (chosen === null && fmt === 4) chosen = sub;
    }
    if (chosen === null) throw new Error('No format-4 cmap subtable found');
    this._parseFormat4(chosen);
  }

  _parseFormat4(sub) {
    const b = this.b;
    const segCount = b.readUInt16BE(sub + 6) / 2;
    let p = sub + 14;
    const endCode = [];
    for (let i = 0; i < segCount; i++) endCode.push(b.readUInt16BE(p + i * 2));
    p += segCount * 2 + 2; // skip reservedPad
    const startCode = [];
    for (let i = 0; i < segCount; i++) startCode.push(b.readUInt16BE(p + i * 2));
    p += segCount * 2;
    const idDelta = [];
    for (let i = 0; i < segCount; i++) idDelta.push(b.readInt16BE(p + i * 2));
    p += segCount * 2;
    const idRangeOffsetPos = p;
    const idRangeOffset = [];
    for (let i = 0; i < segCount; i++) idRangeOffset.push(b.readUInt16BE(p + i * 2));
    this._cmap = { segCount, endCode, startCode, idDelta, idRangeOffset, idRangeOffsetPos };
  }

  // Unicode code point -> glyph id (0 = missing glyph).
  gidForCode(code) {
    const m = this._cmap;
    for (let i = 0; i < m.segCount; i++) {
      if (m.endCode[i] >= code && m.startCode[i] <= code) {
        if (m.idRangeOffset[i] === 0) return (code + m.idDelta[i]) & 0xffff;
        const addr = m.idRangeOffsetPos + i * 2 + m.idRangeOffset[i] + 2 * (code - m.startCode[i]);
        const g = this.b.readUInt16BE(addr);
        return g === 0 ? 0 : (g + m.idDelta[i]) & 0xffff;
      }
    }
    return 0;
  }

  // Advance width of a glyph in font units.
  advanceForGid(gid) {
    const hmtx = this.tables.hmtx.off;
    if (gid < this.numHMetrics) return this.b.readUInt16BE(hmtx + gid * 4);
    return this.b.readUInt16BE(hmtx + (this.numHMetrics - 1) * 4);
  }

  // Advance width scaled to the PDF 1000-unit glyph space.
  widthForGid(gid) {
    return Math.round((this.advanceForGid(gid) * 1000) / this.unitsPerEm);
  }

  scale(v) {
    return Math.round((v * 1000) / this.unitsPerEm);
  }
}

module.exports = { TrueTypeFont };
