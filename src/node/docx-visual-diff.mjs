// VISUAL comparison of round-tripped .docx vs the ORIGINAL .docx.
// Both are rendered by LibreOffice (same renderer), page images diffed:
//   - inkDiff:    tolerant per-pixel diff (blur1/tol35) — strict, punishes
//                 font-metric differences on every glyph
//   - layoutDiff: 96px-wide grayscale downscale + blur, diff>18% of range —
//                 measures whether the same blocks of content sit in the same
//                 places (the "does it LOOK like the same document" score)
// Verdict per doc: MATCH when avg layoutDiff < 10% and page counts equal.
//   node src/node/docx-visual-diff.mjs [nameFilter]
// Side-by-side stacks for the worst page of each doc -> /tmp/docxbench/vis/
import { readdirSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, basename } from 'node:path';

const REFDIR = '/tmp/docxbench/ref';
const RTDIR = '/tmp/docxbench/rt';
const VISDIR = '/tmp/docxbench/vis';
mkdirSync(VISDIR, { recursive: true });
const filter = process.argv[2] || '';

const py = (code) => execFileSync('python3', ['-c', code], { encoding: 'utf8' }).trim();
const pageCount = (pdf) => parseInt(execFileSync('pdfinfo', [pdf], { encoding: 'utf8' }).match(/Pages:\s+(\d+)/)[1], 10);

const docs = readdirSync(RTDIR).filter(f => f.endsWith('.pdf') && f.includes(filter)).map(f => basename(f, '.pdf'));
const rows = [];
for (const name of docs) {
  const refPdf = join(REFDIR, name + '.pdf');
  const rtPdf = join(RTDIR, name + '.pdf');
  if (!existsSync(refPdf)) continue;
  const refPages = pageCount(refPdf), rtPages = pageCount(rtPdf);
  const n = Math.min(refPages, rtPages, 30); // cap work on huge docs
  execFileSync('pdftoppm', ['-r', '60', '-l', String(n), '-png', refPdf, `/tmp/dvd-ref`]);
  execFileSync('pdftoppm', ['-r', '60', '-l', String(n), '-png', rtPdf, `/tmp/dvd-rt`]);
  const out = py(`
from PIL import Image, ImageFilter
import numpy as np, glob, re
def key(f):
    return int(re.search(r'-(\\d+)\\.png$', f).group(1))
refs = sorted(glob.glob('/tmp/dvd-ref-*.png'), key=key)[:${n}]
rts  = sorted(glob.glob('/tmp/dvd-rt-*.png'), key=key)[:${n}]
inks, lays = [], []
worst, wi = -1, 0
for i, (a, b) in enumerate(zip(refs, rts)):
    A = Image.open(a).convert('RGB'); B = Image.open(b).convert('RGB')
    if B.size != A.size: B = B.resize(A.size)
    fa = np.asarray(A.filter(ImageFilter.GaussianBlur(1))).astype(int)
    fb = np.asarray(B.filter(ImageFilter.GaussianBlur(1))).astype(int)
    ink = 100.0 * ((np.abs(fa-fb).max(axis=2)) > 35).mean()
    la = A.convert('L').resize((96, int(96*A.size[1]/A.size[0]))).filter(ImageFilter.GaussianBlur(1.2))
    lb = B.convert('L').resize(la.size).filter(ImageFilter.GaussianBlur(1.2))
    lay = 100.0 * ((np.abs(np.asarray(la).astype(int)-np.asarray(lb).astype(int))) > 46).mean()
    inks.append(ink); lays.append(lay)
    if lay > worst: worst, wi = lay, i
    # side-by-side for the worst page
import shutil
if refs:
    A = Image.open(refs[wi]); B = Image.open(rts[wi])
    if B.size != A.size: B = B.resize(A.size)
    combo = Image.new('RGB', (A.size[0]*2+8, A.size[1]), 'white')
    combo.paste(A, (0,0)); combo.paste(B, (A.size[0]+8, 0))
    combo.save('/tmp/docxbench/vis/${name}-worst-p%d.png' % (wi+1))
print('%.2f %.2f %.2f %d' % (sum(inks)/len(inks), sum(lays)/len(lays), worst, wi+1))
`);
  execFileSync('bash', ['-c', 'rm -f /tmp/dvd-ref-*.png /tmp/dvd-rt-*.png']);
  const [ink, lay, worstLay, worstPage] = out.split(' ').map(Number);
  const match = lay < 10 && refPages === rtPages;
  rows.push({ name, refPages, rtPages, ink, lay, worstLay, worstPage, match });
  console.log(`${name}: pages ${rtPages}/${refPages}  inkDiff ${ink}%  layoutDiff ${lay}% (worst p${worstPage}: ${worstLay}%)  -> ${match ? 'MATCH' : 'NOT MATCH'}`);
}
console.log('\n== VISUAL VERDICTS (worst first) ==');
rows.sort((a, b) => b.lay - a.lay);
rows.forEach(r => console.log(`${r.match ? 'MATCH    ' : 'NOT MATCH'}  layout ${r.lay}%  ink ${r.ink}%  pages ${r.rtPages}/${r.refPages}  ${r.name}`));
