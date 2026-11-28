# Multi-column recognition — post-mortem + RESOLUTION (2026-06-22)

> **RESOLVED 2026-06-22 (later same day).** `multicolumn-appended.pdf` now
> separates into clean columns on every multi-column page. The post-mortem
> below (kept for history) **mis-diagnosed the root cause** — see the
> "Actual root cause and fix" section immediately following. The dominant
> blocker was NOT un-splittable fused PDF elements; the columns arrive as
> **separate fragments** and were being wrongly **merged** in
> `flushTextFragmentsToPDFMaker`.

## Actual root cause and fix (what really worked)

Validated with real fragment geometry on `multicolumn-appended.pdf` (probe
`probe_frags.mjs`, since removed; `probe_multicol_geom.mjs` /
`probe_multicol_validate.mjs` / `probe_shot.mjs` remain at repo root). The raw
text fragments for a 2-column dictionary line are **already distinct**, with a
wide gutter gap between them — e.g. `"from war."` at x=125 (adv 39 → ends 164)
and `"swain."` at x=314, a 150px gap. They are *not* one fused element.

The bug: in `flushTextFragmentsToPDFMaker` (`pdf-to-maker.js`) the run-merge
break threshold is **median-gap-based** (`breakThreshold ≈ 8×normalGap`). On a
2-fragment line (one left-column word + one right-column word) the single
inter-fragment gap *is* the gutter, so the median equals it and the threshold
balloons to ~8× the gutter — the two columns merge into one run
(`"from war."+"swain." → "from war.swain."`). That merged element then paints
straight across the gutter, which is what the post-mortem mistook for an
un-splittable fused source element.

**Fix, in two parts:**
1. `pdf-to-maker.js flushTextFragmentsToPDFMaker`: detect the page's column
   gutters from a **fragment** x-occupancy histogram (a deep, wide vertical
   valley flanked on BOTH sides by real columns — flanks read over a WIDE
   window so a ragged column edge doesn't hide the column interior) and force a
   run break whenever a gap crosses a gutter (`crossesColumnGutter`). Stored on
   `currentPage.__columnGutters` (MediaBox-absolute). Single-column prose has no
   such two-sided valley, so nothing fires (verified no false positives on
   ordinary docs).
2. `json-page-editor.js`: plumb `__columnGutters` into `model.page` (crop-
   shifted via `shiftColumnGutters`) and have `splitGroupedLinesAtColumnGutters`
   use those authoritative gutters directly (new `splitLinesByGutters` helper)
   instead of fragilely re-deriving columns from already-merged element bounds.
   The local histogram path is kept as a fallback.

**Validated (real geometry + screenshots, not synthetic):**
`multicolumn-appended.pdf` p0 (2-col dictionary), p3 (article columns), the
4-column verb list `dataset/Academic Terms for Analytical Writing.pdf`, and the
2-column slide `dataset/10th Grade Counselor Led Lesson.pdf` p2 all separate
correctly; single-column docs (Guardian, Barbie Cast List, Answer Key, Costume
Designer) detect **no** gutter; save round-trip (`generatePdf`) produces a valid
PDF with no errors. Cache-busters bumped: `pdf-to-maker.js?v=20260622-multicol-
gutter-unbridge-1`, `json-page-editor.js?v=20260622-multicol-gutter-split-1`.

**Known limitation:** `/home/tim/Downloads/multicolum.pdf` (an old test file)
has a 2-column block flowing into a 1-column continuation with **no separator**;
the bottom single column's ink fills the top block's gutter, so a page-global
histogram sees no valley. Fixing it needs horizontal (XY-cut) banding before
gutter detection — deliberately deferred (degenerate layout, not the target).

---

## Original post-mortem (kept for history — diagnosis was wrong)

This documents a multi-column recognition rework that was **attempted and then
reverted** because it did not solve the real target file
(`multicolumn-appended.pdf`). It is kept so the next attempt doesn't repeat the
same mistakes.

## What was attempted

The editor had **three** partly-duplicated column detectors, all running a
single **global horizontal occupancy histogram** over every text row on the page:

- `dist/editor/text/text.js`: `detectPageColumnGutters`, `detectColumnBounds`
- `dist/editor/edit/json-page-editor.js`: `splitGroupedLinesAtColumnGutters`,
  `partitionLinesByColumn`

The rework:
1. Added one shared `window.__pdfDetectColumnGutters(rows, opts)` in `text.js`.
2. Added an **XY-cut** pass: cut the page into horizontal *bands* at full-width
   whitespace, then detect column gutters per band (so a full-width header
   couldn't pollute the body gutter).
3. Consolidated all three detectors onto the shared util.
4. Rewrote `partitionLinesByColumn` to assign lines to gutter-bounded intervals
   (N-column), with the old anchor clustering kept as a fallback.

## What went wrong

### 1. Validation was done against the wrong thing (the core mistake)
The change was "validated" with **synthetic geometry** and a probe
(`probe_multicol_geom.mjs`) that reconstructed page geometry from
`model.page.elements` using a **non-existent `.width` field**. Model text
elements store their advance in `sourceAdvanceWidth`, **not** `width`, so the
probe fed the detector ~1px-wide elements — degenerate data. The synthetic tests
(clean 1/2/3-column + header) all passed, which gave false confidence. The real
target file was never actually exercised until the user reported failure.

**Lesson:** validate against the actual target PDF, reading the real geometry
fields (`x`, `y`, `fontSize`, `sourceAdvanceWidth`), before claiming success.
Synthetic + a buggy probe is not validation.

### 2. The real file's failure was a different root cause than assumed
When finally driven on `multicolumn-appended.pdf` (a 2-column dictionary), the
detector found **no gutter**. Two reasons, neither addressed by XY-cut/banding:

- **Ragged columns:** the left column's line lengths vary, so the occupancy
  just outside the gutter read the column's *taper* (low), and the
  relative-valley depth guard (`minInRun <= flank*0.6`) rejected a genuine
  gutter (gutter occ 15 vs column peak 34). A wider flank-sampling window fixes
  *detection*, and was tried — it worked — but detection was only half the
  problem.
- **Bridged single elements (the real blocker):** many dictionary lines put a
  left-column word and a right-column word **on the same baseline as one fused
  PDF element with no internal gap**. No gutter detector can split an element
  that has no gap inside it. These lines stayed full-width and were bucketed as
  "full-width", which is exactly the merged-column appearance the user saw.

### 3. The grouping rewrite shifted bugs around
After widening detection and relaxing the line-split to overlap-based, the
pipeline *did* produce separate left/right column buckets — but
`partitionLinesByColumn` then mis-bucketed ~19 right-column entry head-lines back
into the full-width bucket (its own re-detection on the split pieces went wrong).
Net result was still not clean separation; one mis-grouping was traded for
another.

## Why it was reverted
The work improved the easy/synthetic cases and even fixed gutter *detection* on
the dictionary page, but it did **not** make `multicolumn-appended.pdf` pass —
the bridged-element lines remained merged, and the partition rewrite introduced
new edge cases. Carrying a large, partially-working change that doesn't solve the
target file is worse than not having it. All multi-column edits from this session
were reverted; the earlier unrelated fixes in these files (CID Unicode recovery,
reflow-indent) were kept.

## What the real fix requires (for the next attempt)
The dominant blocker is **upstream**, in `dist/editor/pdf/pdf-to-maker.js`
fragment grouping (`flushTextFragmentsToPDFMaker`, ~line 696). Separate
left-column and right-column text-show operations sharing a baseline are being
merged into one element. The fix is to **split an element (or keep fragments
separate) at a detected column gutter x** — i.e. break the run at the gutter and
place the right half at its own column x — so columns arrive as distinct elements
that grouping can trivially separate. Gutter *detection* (the ragged-column flank
fix) is a prerequisite, but element-level un-bridging is the actual work.

Validate every step on `multicolumn-appended.pdf` **page by page**, using real
`sourceAdvanceWidth` geometry and a visual check of the edit-mode textboxes — not
synthetic stand-ins.
