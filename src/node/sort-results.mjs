// sort-results.mjs — copy corpus files into per-category folders from a
// robustness-results JSONL. SAVE_GARBLED files get a diff%-prefix so an
// alphabetical sort ranks worst-first. Copies only (originals untouched).
// Usage: node node/sort-results.mjs <results.jsonl> <corpusDir> <outDir>
import { readFileSync, mkdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const [results, corpus, outDir] = process.argv.slice(2);
if (!results || !corpus || !outDir) { console.error('usage: node node/sort-results.mjs <results.jsonl> <corpusDir> <outDir>'); process.exit(2); }
if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
const counts = {};
for (const line of readFileSync(results, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  const cat = r.category || 'UNKNOWN';
  const src = join(corpus, r.file);
  if (!existsSync(src)) continue;
  const dir = join(outDir, cat);
  mkdirSync(dir, { recursive: true });
  let name = r.file;
  if (cat === 'SAVE_GARBLED' && Number.isFinite(Number(r.diffPct))) {
    name = String(Math.round(Number(r.diffPct))).padStart(3, '0') + 'pct_' + r.file;
  }
  copyFileSync(src, join(dir, name));
  counts[cat] = (counts[cat] || 0) + 1;
}
console.log('sorted into', outDir);
Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([c, n]) => console.log(`  ${c.padEnd(14)} ${n}`));
