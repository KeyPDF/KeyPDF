// Brotli codec test: KeyPDF's from-scratch decoder/encoder against Node's
// reference implementation (zlib = Google's brotli).
//   node src/node/brotli-test.mjs [--enc] [--quick]
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const core = path.join(root, 'dist/editor/core');
for (const f of ['brotli-tables.js', 'brotli-dec.js', 'brotli-enc.js']) {
  const p = path.join(core, f);
  if (fs.existsSync(p)) vm.runInThisContext(fs.readFileSync(p, 'utf8'), { filename: p });
}
const dec = globalThis.__kpBrotliDec;
dec.setDictionary(new Uint8Array(fs.readFileSync(path.join(core, 'brotli-dict.bin'))));
const enc = globalThis.__kpBrotliEnc;
const args = process.argv.slice(2);
const quick = args.includes('--quick');

// ── corpus ──────────────────────────────────────────────────────────────
const corpus = [];
const add = (name, buf) => corpus.push({ name, buf: new Uint8Array(buf) });
add('empty', Buffer.alloc(0));
add('1 byte', Buffer.from('A'));
add('short text', Buffer.from('Hello, Brotli! Hello, Brotli! Hello again.'));
add('zeros 100k', Buffer.alloc(100000));
let seed = 1; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
add('random 64k', Buffer.from(Array.from({ length: 65536 }, () => (rnd() * 256) | 0)));
add('english words', Buffer.from(('the time down life left back code data show only site city open just like ' +
  'There are Many Things which the people would like to find. ').repeat(400)));
for (const f of ['dist/editor/core/brotli-dec.js', 'final.html', 'LICENSE.txt']) {
  const p = path.join(root, f);
  if (fs.existsSync(p)) add(f, fs.readFileSync(p));
}
const qdf = '/tmp/claude-1001/-home-tim-Documents-Keypdf-wasm-editon--copy/0d821588-3bf0-4670-8f38-788cecbc5b16/scratchpad/d11-qdf.pdf';
if (fs.existsSync(qdf)) add('pdf (uncompressed)', fs.readFileSync(qdf));
if (fs.existsSync('/home/tim/Downloads/demo-11.pdf')) add('pdf (flate)', fs.readFileSync('/home/tim/Downloads/demo-11.pdf'));

const eq = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
let pass = 0, fail = 0;
const failures = [];

// ── decoder vs reference encoder ────────────────────────────────────────
const qualities = quick ? [0, 5, 11] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const windows = quick ? [22] : [10, 16, 22, 24];
let tDec = 0, bytesDec = 0;
for (const c of corpus) for (const q of qualities) for (const w of windows) {
  const z = zlib.brotliCompressSync(c.buf, { params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: q,
    [zlib.constants.BROTLI_PARAM_LGWIN]: w,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: c.buf.length,
  } });
  try {
    const t0 = performance.now();
    const out = dec.decompress(new Uint8Array(z));
    tDec += performance.now() - t0; bytesDec += out.length;
    if (eq(out, c.buf)) pass++; else { fail++; failures.push(`dec ${c.name} q${q} w${w}: output differs (${out.length} vs ${c.buf.length})`); }
  } catch (e) { fail++; failures.push(`dec ${c.name} q${q} w${w}: ${e.message}`); }
}
console.log(`decoder vs reference: ${pass} pass, ${fail} fail; ${(bytesDec / 1e6 / (tDec / 1000)).toFixed(1)} MB/s`);

// ── real-world streams: PDF Association prototype files ─────────────────
let streams = 0, sFail = 0;
const protoDir = '/home/tim/Downloads/Brotli-Prototype-PDFs';
if (fs.existsSync(protoDir)) {
  for (const f of fs.readdirSync(protoDir).filter(x => x.endsWith('.pdf'))) {
    const b = fs.readFileSync(path.join(protoDir, f));
    const s = b.toString('latin1');
    const re = /\/Filter\s*\/BrotliDecode[\s\S]{0,400}?>>\s*stream\r?\n/g;
    let m;
    while ((m = re.exec(s))) {
      // find the stream's dictionary start to read /Length
      const objStart = s.lastIndexOf(' obj', m.index);
      const dict = s.slice(objStart, m.index + m[0].length);
      const lm = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
      if (!lm) continue;
      const start = m.index + m[0].length, data = b.subarray(start, start + Number(lm[1]));
      let ref; try { ref = zlib.brotliDecompressSync(data); } catch (_) { continue; }
      streams++;
      try { if (!eq(dec.decompress(new Uint8Array(data)), ref)) { sFail++; failures.push(`proto ${f} @${start}: differs`); } }
      catch (e) { sFail++; failures.push(`proto ${f} @${start}: ${e.message}`); }
    }
  }
  console.log(`prototype PDF streams: ${streams - sFail}/${streams} decoded identically`);
}

// ── encoder → reference decoder ─────────────────────────────────────────
if (enc && args.includes('--enc')) {
  let ep = 0, ef = 0, tEnc = 0, inBytes = 0, outBytes = 0, flateBytes = 0, refBytes = 0;
  for (const c of corpus) {
    try {
      const t0 = performance.now();
      const z = enc.compress(c.buf);
      tEnc += performance.now() - t0;
      const back = zlib.brotliDecompressSync(z);
      const ours = dec.decompress(z);
      if (eq(back, c.buf) && eq(ours, c.buf)) ep++; else { ef++; failures.push(`enc ${c.name}: round trip differs`); }
      inBytes += c.buf.length; outBytes += z.length;
      flateBytes += zlib.deflateSync(c.buf, { level: 6 }).length;
      refBytes += zlib.brotliCompressSync(c.buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }).length;
      console.log(`  ${c.name.padEnd(22)} ${String(c.buf.length).padStart(8)} → ours ${String(z.length).padStart(7)}  flate ${String(zlib.deflateSync(c.buf, { level: 6 }).length).padStart(7)}  ref-q5 ${String(zlib.brotliCompressSync(c.buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }).length).padStart(7)}`);
    } catch (e) { ef++; failures.push(`enc ${c.name}: ${e.message}`); }
  }
  console.log(`encoder round trips: ${ep} pass, ${ef} fail; total ${inBytes} → ours ${outBytes} (flate-6 ${flateBytes}, reference q5 ${refBytes}); ${(inBytes / 1e6 / (tEnc / 1000)).toFixed(1)} MB/s`);
}

if (failures.length) { console.log('FAILURES:\n  ' + failures.slice(0, 30).join('\n  ')); process.exitCode = 1; }
