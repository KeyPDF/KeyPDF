// Node test harness for pdf-page-ops.js (loads fflate + the module into globalThis).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { TextDecoder, TextEncoder } from 'node:util';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
globalThis.fflate = require(join(ROOT, 'fflate.js'));
globalThis.TextDecoder = globalThis.TextDecoder || TextDecoder;
globalThis.TextEncoder = globalThis.TextEncoder || TextEncoder;
vm.runInThisContext(readFileSync(join(ROOT, 'dist/editor/pdf/pdf-page-ops.js'), 'utf8'), { filename: 'pdf-page-ops.js' });
export const ops = globalThis.__pdfPageOps;
export const root = ROOT;
export function load(path) { return new ops._PDFDocument(readFileSync(path)).parse(); }
