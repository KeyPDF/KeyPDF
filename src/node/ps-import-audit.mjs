// Compare PS and imported PDF with the same renderer, without a browser/server.
// Usage: node src/node/ps-import-audit.mjs CORPUS [BASELINE_IMPORTER]
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { PNG } from 'pngjs';
const corpus = process.argv[2];
if (!corpus) throw new Error('Pass a directory containing .ps/.eps files. Requires Ghostscript.');
const importer = resolve('dist/editor/import/postscript.js');
function load(file) {
  const ctx = vm.createContext({ module: { exports: {} }, require: createRequire(file), __dirname: resolve(file, '..'), process, console, Uint8Array, ArrayBuffer, TextDecoder });
  vm.runInContext(readFileSync(file, 'utf8'), ctx);
  return input => {
    ctx.input = input; ctx.diagnostics = [];
    const pdf = vm.runInContext('module.exports.postscriptToPdfBytes(input, { diagnostics, maxSteps: 10000000 })', ctx, { timeout: 30000 });
    return { pdf, diagnostics: ctx.diagnostics };
  };
}
const convert = load(importer), baseline = process.argv[3] ? load(resolve(process.argv[3])) : null;
function render(input, eps = false, paper = 'letter') {
  const png = execFileSync('gs', ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sPAPERSIZE=' + paper, ...(eps ? ['-dEPSCrop'] : []), '-dFirstPage=1', '-dLastPage=1', '-sDEVICE=png16m', '-r36', '-sOutputFile=%stdout', '-'], { input, timeout: 30000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  return PNG.sync.read(png);
}
function difference(a, b) {
  if (a.width !== b.width || a.height !== b.height) return { dimensions: `${a.width}x${a.height} vs ${b.width}x${b.height}` };
  let error = 0, ink = 0;
  for (let i = 0; i < a.data.length; i += 4) for (let c = 0; c < 3; c++) { error += Math.abs(a.data[i + c] - b.data[i + c]); ink += 255 - b.data[i + c]; }
  return { mae: +(error / (a.width * a.height * 3)).toFixed(3), ink: +(ink / (a.width * a.height * 3)).toFixed(3) };
}
for (const name of readdirSync(corpus).filter(n => /\.(ps|eps)$/i.test(n)).sort()) {
  const row = { name };
  try {
    const input = readFileSync(join(corpus, name));
    const source = input.toString('latin1');
    const paper = /%%(?:DocumentPaperSizes|PaperSize):\s*(A4|A3|Letter|Legal)\b/i.exec(source);
    row.referencePaper = paper ? paper[1].toLowerCase() : 'letter';
    row.epsCrop = /^%!PS[^\r\n]*EPSF/.test(source);
    const reference = render(input, row.epsCrop, row.referencePaper), result = convert(input);
    row.current = difference(reference, render(result.pdf)); row.diagnostics = result.diagnostics;
    if (baseline) { try { row.before = difference(reference, render(baseline(input).pdf)); } catch (e) { row.before = { error: e.message.slice(0, 160) }; } }
  } catch (e) { row.error = e.message.slice(0, 160); }
  console.log(JSON.stringify(row));
}
