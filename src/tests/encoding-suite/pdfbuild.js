'use strict';
const zlib = require('zlib');

// Low-level PDF writer. Builds indirect objects, tracks byte offsets, and
// emits a classic xref table + trailer. Bodies are latin1/binary Buffers so
// that embedded font programs survive untouched.

class PDFBuilder {
  constructor() {
    this.objects = []; // index i -> Buffer for object (i+1), or null if not yet set
  }

  alloc() {
    this.objects.push(null);
    return this.objects.length;
  }

  set(num, body) {
    this.objects[num - 1] = Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1');
  }

  add(body) {
    const n = this.alloc();
    this.set(n, body);
    return n;
  }

  // Stream object from a dict-body string (without << >>) plus raw data bytes.
  addStream(dictBody, data, { compress = false } = {}) {
    let bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
    let extra = '';
    if (compress) {
      bytes = zlib.deflateSync(bytes);
      extra = ' /Filter /FlateDecode';
    }
    const head = Buffer.from(`<< ${dictBody}${extra} /Length ${bytes.length} >>\nstream\n`, 'latin1');
    const tail = Buffer.from('\nendstream', 'latin1');
    return this.add(Buffer.concat([head, bytes, tail]));
  }

  build(rootNum) {
    const parts = [];
    let offset = 0;
    const push = (buf) => {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'latin1');
      parts.push(b);
      offset += b.length;
    };
    push('%PDF-1.7\n');
    push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // binary marker comment

    const offsets = new Array(this.objects.length + 1).fill(0);
    for (let i = 0; i < this.objects.length; i++) {
      const num = i + 1;
      const body = this.objects[i];
      if (!body) throw new Error(`Object ${num} was allocated but never set`);
      offsets[num] = offset;
      push(`${num} 0 obj\n`);
      push(body);
      push('\nendobj\n');
    }

    const xrefOffset = offset;
    const count = this.objects.length + 1;
    let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let n = 1; n < count; n++) {
      xref += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
    }
    push(xref);
    push(`trailer\n<< /Size ${count} /Root ${rootNum} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
    return Buffer.concat(parts);
  }
}

// Escape bytes for a PDF literal string "( ... )". `bytes` is an array of ints.
function literalString(bytes) {
  let out = '(';
  for (const c of bytes) {
    if (c === 0x28) out += '\\(';
    else if (c === 0x29) out += '\\)';
    else if (c === 0x5c) out += '\\\\';
    else if (c >= 0x20 && c < 0x7f) out += String.fromCharCode(c);
    else out += '\\' + c.toString(8).padStart(3, '0');
  }
  return out + ')';
}

function hexString(bytes) {
  return '<' + bytes.map((c) => c.toString(16).padStart(2, '0')).join('') + '>';
}

module.exports = { PDFBuilder, literalString, hexString };
