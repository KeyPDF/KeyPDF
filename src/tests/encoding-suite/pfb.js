'use strict';
// Convert a binary PFB (printer font binary) Type1 program into the three
// segments a PDF /FontFile stream needs: Length1 (clear text), Length2 (binary
// eexec-encrypted), Length3 (trailing clear text). PFB framing is a sequence of
// records: 0x80, type (1=ascii, 2=binary, 3=eof), then a 4-byte little-endian
// length for type 1/2 records.

function parsePFB(buf) {
  const ascii1 = [];   // clear text before the binary section
  const binary = [];   // encrypted section
  const ascii2 = [];   // trailing clear text
  let sawBinary = false;
  let p = 0;
  while (p < buf.length) {
    if (buf[p] !== 0x80) throw new Error(`Bad PFB record marker at ${p}: 0x${buf[p].toString(16)}`);
    const type = buf[p + 1];
    if (type === 3) break; // EOF
    const len = buf.readUInt32LE(p + 2);
    const start = p + 6;
    const slice = buf.subarray(start, start + len);
    if (type === 1) {
      if (sawBinary) ascii2.push(slice);
      else ascii1.push(slice);
    } else if (type === 2) {
      sawBinary = true;
      binary.push(slice);
    } else {
      throw new Error(`Unknown PFB record type ${type} at ${p}`);
    }
    p = start + len;
  }
  const part1 = Buffer.concat(ascii1);
  const part2 = Buffer.concat(binary);
  const part3 = Buffer.concat(ascii2);
  return {
    data: Buffer.concat([part1, part2, part3]),
    length1: part1.length,
    length2: part2.length,
    length3: part3.length,
  };
}

module.exports = { parsePFB };
