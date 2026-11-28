# OCR-rebuild visual debug — per-area fidelity vs the original pixels

Goal: prove that the **reconstructed OCR text reproduces the original scan**, one
area at a time. The viewer's render of the scan is the ground truth; the traced
font rebuild must land on the same ink. A whole-page number hides *which* line
broke — so we crop and diff **each OCR text line individually**. If lines 1,2,3
are near-0% but line 4 is 60%, line 4's word was traced or placed wrong and that
60% tells you exactly where to look.

This is the OCR sibling of [edit-debug.md](edit-debug.md): same ink-density
metric and BEFORE/AFTER screenshot machinery, but the "after" state is the OCR
rebuild revealed **pinned in place** (not reflowed), and the "before" is the
scan itself (not the viewer's text render).

## Tool

```
node src/node/debug-ocr.mjs <pdf> [pageIndex=0] [targetPct=0.5] [--flatten] [--dpi=200] [--shots] [--all]
```

- Needs the dev server (`python no_cache_server.py` on :8000) and puppeteer +
  pixelmatch + pngjs (already installed). `--flatten` also needs `gs`.
- It screenshots the page **as the viewer renders the scan** (ground truth),
  enters edit mode (which OCRs the page), then reveals the rebuild via
  `window.__pdfJsonPageEditor.debugOcrCompareMode(true)` and screenshots again.
  For every OCR **line** it crops the same region from both and reports a
  per-area diff %, worst-first. Exit code is non-zero if any area exceeds the
  target.
- `--shots` writes `/tmp/ocrdbg_box<N>_{scan,recon,diff}.png` for each FAILING
  area so you can SEE the difference and classify it.
- `--all` lists every area, not just the failures + top 8.

### Two modes

- **(default) scanned input** — the PDF is already a scan / image-only /
  invisible-OCR-layer page. Loaded as-is; edit mode OCRs it.
- **`--flatten` real-PDF input** — the PDF is a *digital* (vector/text) document.
  `gs -sDEVICE=pdfimage24` rasterises the page to an image-only PDF first (no
  text layer — exactly what a scanner produces), so the editor must OCR it from
  scratch. The rebuild is then compared back to that same raster (== the
  original's appearance). This is the end-to-end "does OCR faithfully round-trip
  a real document" test. Raise `--dpi` for cleaner OCR at the cost of size.

### The compare mode (read this)

`debugOcrCompareMode(true)` renders the rebuild **exactly as the product commits
it**: it white-covers the scanned text and draws the traced glyphs in their ink
colour — but **PINNED** (no reflow) so each glyph sits where the scan ink was.
Crucially it leaves **non-text graphics** (icons, photos, QR codes) untouched,
so those regions pixel-match the scan (~0%) and only **text fidelity** is
measured. Do NOT switch it to "hide the whole scan": that penalises every icon
and logo OCR can't reproduce and drowns out the text signal.

### The metric (read this)

The scan is a **canvas raster**; the rebuild is **browser (DOM)** text. Two
rasterisers never match at the pixel level — a naive per-pixel diff reads ~10%
even for identical ink (pure anti-aliasing). So the tool compares **ink density
over ~8px blocks**, which cancels AA: a faithfully-reconstructed line approaches
**0%**, and only real breakage — a missing word, a mistraced glyph, a misplaced
line, wrong advance width — moves ink between blocks and spikes it. That is what
makes the "near-0 good / 60 broken" rule work; do NOT switch it back to a raw
per-pixel diff.

### Report as a BEFORE/AFTER table

The pass bar is **every OCR area ≤ target% diff**. When you work on the rebuild,
print the per-area table **before** and **after** your change so the improvement
(and any regressions) is visible at a glance:

| Area | Diff% (before) | Diff% (after) | Status | Text |
|-----:|---------------:|--------------:|:------:|:-----|
| #4   | 78.6           | …             | …       | Add, replace, or delete images |
| #11  | 51.1           | …             | …       | Private. Secure. In your browser. |
| …    | …              | …             | …       | … |

## Workflow when an area FAILS

1. Re-run with `--shots`, open the area's `_scan.png` (truth) vs `_recon.png`
   (rebuild) and `_diff.png` (red = differing blocks).
2. **Classify the issue** (you MUST state which — see taxonomy below).
3. If it's an OCR-*text* problem, trace it in the OCR pipeline
   ([ocr-engine.js](dist/editor/edit/ocr-engine.js) → per-glyph elements) and the
   scan-font builder ([ocr-font-builder.js](dist/editor/edit/ocr-font-builder.js)).
   If it's a *geometry* problem (drift/width/baseline), the placement is built in
   [json-page-editor.js](dist/editor/edit/json-page-editor.js) (`buildOcrTextElements`,
   the pinned span `style.left = run.x`, and the per-glyph advance widths).
4. Change only `dist/editor/**`, re-run, and compare the table.

## Issue taxonomy — name the type

When an area fails, say **which** of these it is (the fix differs per type):

- **Horizontal drift / wrong advance width** — the words are right but the
  traced line stretches or compresses so glyphs slide off the scan
  progressively (the `_diff.png` shows the same text doubled and fanning out to
  the right). This is the dominant, highest-leverage failure: fix the per-glyph
  advance widths so the traced line matches the scan's pitch.
- **OCR misread** — tesseract returned wrong characters (garbled words, a
  stylized logo read as noise). No placement fix helps; the source text is wrong.
- **Column/line merge** — text from two columns (e.g. an icon label column and a
  body column) is grouped into one OCR line, so the rebuilt line crams unrelated
  words together. Fix the line/column grouping.
- **Icon/graphic read as text** — OCR invented text over a non-text glyph (icon,
  QR) and white-covered it. The rebuild should not touch non-text regions.
- **Tofu / missing glyph** — the traced font has no glyph for a character and
  renders a solid box. Fix the scan-font builder's glyph set.
- **Baseline / size mismatch** — right text and pitch but the line sits too
  high/low or is too tall/short; fix the OCR baseline / font-size derivation.

## Reality check on the target

`0.5%` is the **design goal** of the tracer (the scan-font builder traces the
*actual* letterforms, so in principle a perfect trace + perfect placement is
near-identical pixels). It is a demanding bar: expect designed pages with
stylized logos, icon columns and QR codes to be dominated by *OCR-misread* and
*graphic-as-text* areas that no geometry fix can rescue — those cap the average.
Body-text lines are where the *drift/width* fixes pay off and where near-0% is
actually reachable. Drive the fixable areas down first and call out the
OCR-accuracy-bound ones explicitly rather than reporting a single blended number.

## Benchmark: keypdf business-card2.pdf (hardest case: logo + icons + QR + colored panels)

```
node src/node/debug-ocr.mjs "/home/tim/Downloads/keypdf buiesness-card2.pdf" 0 0.5 --flatten --all
```

Progress log (avg match across areas):

| Date | avg | change |
|------|----:|--------|
| 2026-07-16 baseline | 39.6% | per-line elements, no zoning |
| + layout zoning (ocr-layout.js) | 49.4% | icons/QR/logo masked before tesseract; OCR text reads clean |
| + object classifier v2 (icon clusters/columns, enclosure, ink-mask) | ~42%* | *text cleaner but exposed render bugs |
| + per-word pinning + **baseline self-truing** | **80.9%** | the big one — see below |
| + row-merge + symbol-stat em correction | 80.8% | fixes K/eyPDF fragmentation, columns intact |

Best per-area: "(510) 458-1268" 97.9%, "Edit PDF text…" 92.3%, one area 100%.

Key lessons (why the score was stuck at ~40% for so long):
1. **Baseline truing was the dominant error, not width drift.** The traced
   scan-font's ascent = max ink-top over ALL its glyphs, so one tall outlier
   glyph pushed every rendered line ~40% below the scan. Span boxes were
   pixel-correct; the glyphs sat low INSIDE them. Fixed by measuring the real
   font ascent (canvas `fontBoundingBoxAscent`) and offsetting each span
   (`ocrTrueSpanBaseline`).
2. **Zoning must be ink-level, not bbox-level** (an outline's bbox encloses
   text), with adaptive local thresholding (global Otsu marks colored panels
   as ink and masks the whole page).
3. **Tesseract's row metrics lie on display text** — row_height under-reported
   ~40% on "Tim R."; correct the em from median symbol cap/x-heights.

Remaining tail: display-text cluster fonts, traced glyph weight slightly heavy,
tight-hug solid icons (phone/mail/globe) leak 1 junk char each.

### Metric nuance: trace-faithful vs typographically-correct (read before tuning)

A traced glyph whose vertical offset reproduces its sample's tesseract-baseline
error SELF-CANCELS when revealed over its own home line — the overlay metric
rewards keeping such quirks, but the same glyph then JUMPS on every other line
and in typed text (user-visible "Edi**t** P**DF**" bouncing). Fixing the look by
snapping all alphanumerics to the baseline cost ~8 metric points; the correct
fix is rejecting DAMAGED samples (ink bottom far off its line's baseline) in
the sample picker so only clean, on-baseline samples win the consensus. When
the metric and visible typography disagree, typography wins — but prefer fixes
that don't trade one for the other (filter bad inputs, don't distort good ones).
