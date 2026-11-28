// Round-trip test for the clean-room MQ arithmetic coder (jbig2-decoder.js).
// Encodes random bit sequences under evolving contexts, then decodes and asserts
// identical output. Validates the hardest core (Annex E) with no external fixture.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { MQDecoder, MQEncoder } = require('../../dist/editor/images/jbig2-decoder.js');

function trial(nBits, nCtx, seed) {
  // simple deterministic PRNG (mulberry32) so failures are reproducible
  let s = seed >>> 0;
  const rnd = () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const bits = Array.from({ length: nBits }, () => (rnd() < 0.5 ? 0 : 1));
  const ctxOf = (k) => k % nCtx;

  const enc = new MQEncoder();
  const encCx = Array.from({ length: nCtx }, () => ({ index: 0, mps: 0 }));
  for (let k = 0; k < nBits; k++) enc.encode(encCx[ctxOf(k)], bits[k]);
  const bytes = Uint8Array.from(enc.flush());

  const dec = new MQDecoder(bytes, 0, bytes.length);
  const decCx = Array.from({ length: nCtx }, () => ({ index: 0, mps: 0 }));
  for (let k = 0; k < nBits; k++) {
    const b = dec.decode(decCx[ctxOf(k)]);
    if (b !== bits[k]) return { ok: false, at: k, expected: bits[k], got: b, bytes: bytes.length };
  }
  return { ok: true, bytes: bytes.length };
}

let pass = 0, fail = 0, firstFail = null;
for (let t = 0; t < 400; t++) {
  const nBits = 50 + (t * 37) % 6000;
  const nCtx = 1 + (t % 32);
  const r = trial(nBits, nCtx, t * 2654435761);
  if (r.ok) pass++; else { fail++; if (!firstFail) firstFail = { t, nBits, nCtx, ...r }; }
}
// edge cases: all-zeros, all-ones, single bit
const edge = (arr) => { const enc = new MQEncoder(); const cx = { index: 0, mps: 0 }; arr.forEach(b => enc.encode(cx, b)); const by = Uint8Array.from(enc.flush()); const dec = new MQDecoder(by, 0, by.length); const cx2 = { index: 0, mps: 0 }; return arr.every(b => dec.decode(cx2) === b); };
const e1 = edge(new Array(1000).fill(0));
const e2 = edge(new Array(1000).fill(1));
const e3 = edge([1]);
console.log(`random trials: ${pass} pass / ${fail} fail`);
if (firstFail) console.log('first failure:', JSON.stringify(firstFail));
console.log(`edge all-0: ${e1}  all-1: ${e2}  single: ${e3}`);
console.log(pass === 400 && e1 && e2 && e3 ? 'MQ CODER OK ✓' : 'MQ CODER FAILED ✗');
