#!/usr/bin/env node
// Batch redaction quality gate. Runs redact-debug.js over every PDF under a
// directory and reports, per file: security (redacted text recoverable?) and the
// visual pixel difference between a real (glyph-removing) redaction and a fake
// (box-on-top) one. The suite PASSES only when every file is both secure
// (recoverable=false) AND visually within the pixel-diff budget.
//
// Usage:  node src/node/redact-debug-batch.mjs [dir] [--max-diff 0.1]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = process.argv[2] && !process.argv[2].startsWith('--')
  ? process.argv[2]
  : '/home/tim/Downloads/basic pdfs for edit';
const arg = (name, def) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; };
const maxDiff = arg('--max-diff', '0.1');
const perFileTimeout = Number(arg('--timeout', '60')) * 1000;
// Run several files at once — each is an independent headless-Chrome process, so
// the batch is otherwise dominated by per-file browser launch + the hang-case
// timeouts. Default to half the cores (Chrome is heavy), clamped to [2, 8].
const concurrency = Math.max(1, Number(arg('--concurrency',
  String(Math.min(8, Math.max(2, Math.floor((os.cpus().length || 4) / 2)))))));
const here = path.dirname(fileURLToPath(import.meta.url));
// --harness fast | browser  (fast = redact-debug-fast.js: pdftoppm render,
// deterministic; browser = redact-debug.js: headless-Chrome screenshots).
const harness = arg('--harness', 'browser');
const debugScript = path.join(here, harness === 'fast' ? 'redact-debug-fast.js' : 'redact-debug.js');
const outRoot = arg('--out', '/tmp/keypdf-redact-batch');
fs.mkdirSync(outRoot, { recursive: true });
// Incremental progress log so a long (1000-file) run can be monitored/resumed.
// With --resume, keep any rows already logged and skip those files; otherwise
// start fresh.
const resume = process.argv.includes('--resume');
const progressPath = path.join(outRoot, 'progress.jsonl');
const priorRows = [];
if (resume && fs.existsSync(progressPath)) {
  for (const line of fs.readFileSync(progressPath, 'utf8').trim().split('\n')) {
    if (line) try { priorRows.push(JSON.parse(line)); } catch { /* ignore */ }
  }
} else {
  fs.writeFileSync(progressPath, '');
}
const doneRels = new Set(priorRows.map((r) => r.rel));

function listPdfs(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...listPdfs(full));
    else if (/\.pdf$/i.test(name)) out.push(full);
  }
  return out.sort();
}

// Pick a query the PDF actually contains: a distinctive multi-word phrase if we
// can find one, else a single mid-length word. Falls back to "Lorem ipsum".
function pickQuery(pdf) {
  let text = '';
  try { text = execFileSync('pdftotext', ['-f', '1', '-l', '2', pdf, '-'], { encoding: 'utf8', maxBuffer: 1 << 24 }); }
  catch { return null; }
  const norm = text.replace(/\s+/g, ' ').trim();
  if (/lorem ipsum/i.test(norm)) return 'Lorem ipsum';
  // a two-word phrase of alphabetic tokens (>=4 chars) that occurs exactly once
  const tokens = norm.split(' ').map(t => t.replace(/[^A-Za-z]/g, '')).filter(t => t.length >= 4);
  for (let i = 0; i + 1 < tokens.length; i++) {
    const phrase = tokens[i] + ' ' + tokens[i + 1];
    if (norm.split(phrase).length === 2) return phrase;
  }
  return tokens.find(t => t.length >= 5) || tokens[0] || null;
}

const allPdfs = listPdfs(DIR);
const pdfs = allPdfs.filter((p) => !doneRels.has(path.relative(DIR, p)));
console.log(`Found ${allPdfs.length} PDF(s) under ${DIR}` +
  (doneRels.size ? ` — resuming, ${doneRels.size} already done, ${pdfs.length} left` : '') +
  ` — running ${concurrency} at a time (timeout ${perFileTimeout / 1000}s/file)\n`);
const rows = priorRows.slice();
let n = 0;

// Run redact-debug.js for one file (async). Kill it hard on timeout so a hung
// editor can't stall a worker slot past the budget.
function runOne(pdf) {
  return new Promise((resolve) => {
    const rel = path.relative(DIR, pdf);
    const out = path.join(outRoot, rel.replace(/[^A-Za-z0-9]+/g, '_'));
    const query = pickQuery(pdf);
    if (!query) { resolve({ rel, query: '(none)', status: 'SKIP', note: 'no query word found' }); return; }
    // detached: the child becomes its own process-group leader, so a timeout can
    // kill the WHOLE group (node + its headless-Chrome children). A plain
    // child.kill() only kills node and orphans Chrome — over 1000 files those
    // orphans pile up and exhaust RAM.
    const child = spawn('node', [debugScript, pdf, '--query', query, '--out', out, '--max-diff', maxDiff],
      { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    let stderr = '', timedOut = false, done = false;
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* */ } } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, perFileTimeout);
    child.stderr.on('data', (d) => { stderr += d; });
    const finish = () => {
      if (done) return; done = true; clearTimeout(timer);
      let report = null;
      try { report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')); } catch { /* ignore */ }
      if (!report) {
        const noText = /No matches found/i.test(stderr);
        resolve({ rel, query, status: noText ? 'NO-TEXT' : timedOut ? 'TIMEOUT' : 'ERROR',
          note: noText ? 'query not found in live text' : timedOut ? `hung >${perFileTimeout / 1000}s` : 'no report' });
      } else {
        const secure = report.security && report.security.advancedContainsQuery === false;
        const visual = report.overallDiffPercent <= Number(maxDiff);
        resolve({ rel, query, matches: report.advanced ? report.advanced.matches : 0, diff: report.overallDiffPercent, secure, visual,
          status: (report.advanced && report.advanced.matches === 0) ? 'NO-MATCH' : (secure && visual) ? 'PASS' : 'FAIL', out });
      }
    };
    child.on('close', finish);
    child.on('error', () => { stderr += ' spawn-error'; finish(); });
  });
}

// Fixed-size worker pool over the file list.
const queue = pdfs.slice();
async function worker() {
  for (;;) {
    const pdf = queue.shift();
    if (!pdf) return;
    const row = await runOne(pdf);
    rows.push(row);
    fs.appendFileSync(progressPath, JSON.stringify(row) + '\n');
    n++;
    const tag = row.status.padEnd(8);
    process.stdout.write(`[${String(n).padStart(4)}/${pdfs.length}] ${tag} ${row.diff != null ? row.diff.toFixed(4).padStart(8) : '        '}  ${row.rel}\n`);
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, pdfs.length) }, worker));

// ── Report ──
const pad = (s, w) => String(s).padEnd(w);
let pass = 0, fail = 0, other = 0;
for (const r of rows) { if (r.status === 'PASS') pass++; else if (r.status === 'FAIL') fail++; else other++; }

// Per-folder success / fail / other. "success" = PASS; "fail" = FAIL; everything
// else (NO-TEXT, NO-MATCH, SKIP, TIMEOUT, ERROR) is "other", broken out below.
const folderOf = r => { const i = r.rel.indexOf('/'); return i >= 0 ? r.rel.slice(0, i) : '.'; };
const folders = new Map();
for (const r of rows) {
  const f = folderOf(r);
  if (!folders.has(f)) folders.set(f, { total: 0, PASS: 0, FAIL: 0, other: 0, byStatus: {} });
  const g = folders.get(f);
  g.total++;
  if (r.status === 'PASS') g.PASS++; else if (r.status === 'FAIL') g.FAIL++; else g.other++;
  g.byStatus[r.status] = (g.byStatus[r.status] || 0) + 1;
}
console.log('\n── Per-folder ──');
console.log(pad('FOLDER', 20) + pad('TOTAL', 7) + pad('SUCCESS', 9) + pad('FAIL', 6) + pad('OTHER', 7) + 'BREAKDOWN');
console.log('-'.repeat(92));
for (const [f, g] of [...folders].sort((a, b) => a[0].localeCompare(b[0]))) {
  const brk = Object.entries(g.byStatus).filter(([s]) => s !== 'PASS' && s !== 'FAIL')
    .sort().map(([s, c]) => `${s}:${c}`).join('  ');
  console.log(pad(f.slice(0, 19), 20) + pad(g.total, 7) + pad(g.PASS, 9) + pad(g.FAIL, 6) + pad(g.other, 7) + brk);
}
console.log('-'.repeat(92));
console.log(`TOTAL ${rows.length}   SUCCESS ${pass}   FAIL ${fail}   OTHER ${other}   (budget ${maxDiff}% pixels)`);
console.log(`Full detail: ${path.join(outRoot, 'summary.json')} | progress log: ${progressPath}`);

// Every non-PASS file, grouped, so the fails/others are easy to open.
const notPass = rows.filter(r => r.status !== 'PASS');
if (notPass.length) {
  console.log('\n── Files needing attention (non-PASS) ──');
  for (const r of notPass.sort((a, b) => a.rel.localeCompare(b.rel))) {
    console.log(`  ${pad(r.status, 9)} ${r.diff != null ? r.diff.toFixed(4).padStart(8) + '  ' : '          '}${r.rel}`);
  }
}
fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify({ folders: Object.fromEntries(folders), rows }, null, 2));
process.exit(fail > 0 ? 1 : 0);
