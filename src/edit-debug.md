# Edit-mode visual debug — per-textbox regression

Goal: prove that **edit mode reproduces the page faithfully**, one textbox at a time.
The viewer's render is the ground truth; edit mode must look the same. A
whole-page diff hides *which* box broke — so we crop and diff **each textbox
individually**. If boxes 1, 2, 3 are <1% but box 4 is 25%, box 4's text was
reconstructed wrong and that 25% tells you exactly where to look.

## Tool

```
node node/edit-debug.mjs <pdf> [pageIndex=0] [thresholdPct=1] [--shots]
```

- Needs the dev server (`python no_cache_server.py` on :8000) and puppeteer +
  pixelmatch + pngjs (already installed).
- It screenshots the page **BEFORE edit** (viewer render) and **AFTER edit** (the
  editable layer), then for every `.json-edit-textbox` it crops the same region
  from both and reports a per-box diff %, worst-first. Exit code is non-zero if
  any box exceeds the threshold.
- `--shots` writes `/tmp/editdbg_box<N>_{view,edit,diff}.png` for each failing
  box so you can SEE the difference and classify it.

### Report as a BEFORE/AFTER table

The pass bar is **every textbox ≥ 98% match** (diff ≤ 2%). When you work on a page,
always print the per-textbox match table **before** your changes and **after**, so
the improvement (and any regressions) is visible at a glance. Use `--all` to list
every box, e.g.:

```
node node/edit-debug.mjs <pdf> <page> 2 --all
```

| Box | Match% (before) | Match% (after) | Status | Text |
|----:|----------------:|---------------:|:------:|:-----|
| #8  | 42.0            | 99.1           | ✅ fixed | INSTRUCTIONS … |
| #7  | 74.1            | 98.6           | ✅ fixed | 1040 (and … |
| …   | …               | …              | …       | … |

A box is done only when it reaches ≥ 98%. Off-page proof/draft markers (negative
y) trivially read 100% (both crops empty) — that's expected, not a real pass.

### The metric (read this)

Edit text is drawn by the **browser (DOM)**; the viewer is a **canvas raster**.
Two different rasterisers never match at the pixel level — a naive per-pixel diff
reads ~5–17% even for *identical* text (pure anti-aliasing). So the tool compares
**ink density over coarse blocks**, which cancels AA: a faithfully reconstructed
box sits at **~0%**, and only real structural breakage (text moved between cells)
spikes it. That is what makes the "<1% good / 25% broken" rule actually work — do
NOT switch it back to a raw per-pixel diff.

## Workflow when a box FAILS

1. Re-run with `--shots`, open the box's `_view.png` (truth) vs `_edit.png`
   (edit) and `_diff.png`.
2. **Classify the issue** (you MUST state which one it is — see taxonomy below).
3. Extract & decompress that page to find the cause, comparing what the content
   stream actually draws vs what edit produced:
   ```
   qpdf --pages INPUT.pdf N -- /tmp/page.pdf      # 1-based page N
   qpdf --qdf --object-streams=disable /tmp/page.pdf /tmp/page.qdf   # decompress streams
   ```
   Read `/tmp/page.qdf`: the text operators (`Tf`/`Tj`/`TJ`/`Td`/`Tm`), the
   `/Font` resources, `/Encoding`/`/Differences`, `/Widths`/`/W`, `ToUnicode`.
   Then trace why the edit model (pdf-to-maker.js → json-page-editor.js) diverged
   from that for the failing run.

## Issue taxonomy — name the type

When a box fails, say **which** of these it is (the fix differs per type):

- **All text missing** — the box is blank in edit (decode produced nothing; e.g.
  Form-XObject text not recursed, vectorized/outlined text, encrypted, control-char
  codes).
- **Characters missing** — some glyphs gone (e.g. `ñ`, accented/symbol chars the
  substitute font lacks, or a glyph name that didn't resolve to Unicode).
- **Wrong font** — different typeface than the render (substitute swapped for the
  embedded face, or wrong family chosen).
- **Wrong font style** — bold→regular or italic→upright (weight/slant not detected
  from the font name, e.g. abbreviations `-Bd`/`-It`).
- **Wrong width** — glyph advances off, so the line is too tight/loose vs render
  (missing `/Widths`, Type3 FontMatrix, CID width keyed by code not CID, etc.).
- **2 texts merged into one** — runs that were separate (e.g. a left-aligned byline
  and a right-aligned date) concatenated with no gap.
- **Gaps between texts** — a single word/run split with extra space, or inter-run
  word spaces lost/added.
- **Text overlapping** — runs drawn on top of each other (bad x/positioning).
- **Position shift** — the whole box is offset from where the render has it.

## ⛔ STRICTLY PROHIBITED — no "fake convert"

Do **NOT** "fix" failures by making edit mode display the *rendered page itself*
(the canvas image, or a screenshot of the render) and only swapping in real
editable text once the user actually starts editing. That trivially drives every
box's diff to 0% — **100% of textboxes would look perfect while the real edit
pipeline is still broken**. It defeats the entire purpose of this debug, hides
every genuine decode/layout bug (wrong font, missing chars, wrong width, merges,
overlaps, gaps), and deceives whoever runs it. The edit layer being diffed MUST be
the actual reconstructed editable text/DOM, exactly as the user will edit it.
Faithfulness has to come from fixing the conversion, never from showing the render.

A clean run is one where genuinely-correct boxes are ~0% **because the edit model
truly rebuilt them right** — not because the comparison was rigged.
