// Byte-exactness check for ccitt.js rewrites: decodes fixtures with the JS
// path (no wasm in Node) and prints sha256 of the output + a synthetic-case
// battery covering K<0, K=0, K>0, BlackIs1, EncodedByteAlign.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const mod = await import("../dist/editor/images/ccitt.js");

function sha(u8) { return createHash("sha256").update(u8).digest("hex").slice(0, 16); }

const big = readFileSync("/tmp/ccitt-test/big.bin");
const out = mod.decodeCcitt(new Uint8Array(big), { K: -1, Columns: 3392, Rows: 4384, BlackIs1: false, EndOfBlock: true });
console.log("big.bin K=-1:", out.length, sha(out));

// Synthetic round trips: take the decoded image rows and re-decode slices with
// varying params to exercise 1-D and mixed paths on real-ish bit data.
for (const opts of [
  { K: -1, Columns: 3392, Rows: 100, BlackIs1: true, EndOfBlock: true },
  { K: -1, Columns: 3392, Rows: 200, BlackIs1: false, EndOfBlock: false, EncodedByteAlign: true },
  { K: 0, Columns: 3392, Rows: 50, BlackIs1: false, EndOfBlock: true },
  { K: 4, Columns: 3392, Rows: 50, BlackIs1: false, EndOfBlock: true },
]) {
  const o = mod.decodeCcitt(new Uint8Array(big), opts);
  console.log(JSON.stringify(opts), "->", o.length, sha(o));
}

// Streaming class interface, as images.js/jbig2 consume it.
let off = 0;
const dec = new mod.CCITTFaxDecoder({ next: () => (off < big.length ? big[off++] : -1) }, { K: -1, Columns: 3392, Rows: 4384 });
const chunks = [];
for (;;) { const c = dec.readNextChar(); if (c === -1) break; chunks.push(c); }
console.log("streaming:", chunks.length, sha(new Uint8Array(chunks)));

// parsePdfDecodeParams / decodePdfImage / createPbm surface
console.log("params:", JSON.stringify(mod.parsePdfDecodeParams({ K: -1, BlackIs1: true })));
const img = mod.decodePdfImage(new Uint8Array(big), { Width: 3392, Height: 4384, DecodeParms: { K: -1 } });
console.log("decodePdfImage:", img.width, img.height, img.bitsPerComponent, sha(img.data));
const pbm = mod.createPbm(8, 2, new Uint8Array([1, 2]));
console.log("pbm:", sha(pbm));
