# Instructions for AI Assistant - PDF Editor Reflow Debugging

Companion to [debug-guide.md](debug-guide.md). That guide debugs **render fidelity**
against an *external* renderer. This guide debugs **edit-mode reflow**: the layout
shift that happens when the user hits "Edit".

## The one rule that is the opposite of debug-guide.md

The editor shows a page two ways:

- **VIEW mode** paints the original PDF onto a `<canvas>` (this is the engine
  render — the same thing debug-guide.md validates against ghostscript).
- **EDIT mode** tears the canvas down and rebuilds the text as editable DOM
  ("reflow"), so the user can click and type.

These two are supposed to look identical. When they don't, the user sees the page
"jump" the moment they hit edit mode.

> **Ground truth for reflow debugging is the engine's OWN view-mode canvas
> (before reflow).** This is the one case where comparing the engine to itself is
> correct — the bug *is* the delta between view mode and edit mode. (debug-guide.md
> forbids self-comparison; that rule is about render fidelity, not reflow.)

The view-mode canvas is assumed correct here. If view mode itself is wrong, that's
a render bug — stop and use [debug-guide.md](debug-guide.md) instead.

---

## Complete Workflow

### Phase 0: Capture the reflow diff (ALWAYS START HERE)

**Before changing anything, measure the shift.** The server must be running on
`http://127.0.0.1:8000/` (e.g. `python no_cache_server.py`).

```bash
# One command does everything: loads the PDF, screenshots the page in view mode,
# enters edit mode, screenshots again, diffs them, and dumps all artifacts to
# /tmp/edit-<issue>/.
node node/edit-reflow-cli.mjs "<input.pdf>" --page <N> --target <ratio> --issue <name>

# Example:
node node/edit-reflow-cli.mjs "dataset/Brochure.pdf" --page 1 --target 0.005 --issue brochure
```

Artifacts, all under `/tmp/edit-<issue>/`:

| File | Meaning |
|------|---------|
| `before.png` | View-mode screenshot — **the reference** |
| `after.png` | Edit-mode screenshot (after reflow) |
| `diff.png` | pixelmatch overlay, changed pixels in magenta |
| `heatmap.png` | Per-pixel difference intensity, blue→green→red |
| `console.log` | All browser console + pageerror output during the run |
| `decompressed.pdf` | `qpdf --qdf` expansion for structure inspection |
| `metrics.json` | `ratio`, `changedPixels`, `pass` vs `--target` |

`--target` is the pixel-diff ratio you must reach. **The user sets the target.**
The tool exits `0` when `ratio <= target`, `1` otherwise — so you can loop on it.

**Critical rules:**
- Compare **view mode (before) vs edit mode (after)** — never against an external renderer here.
- Do **not** make the metric pass by keeping a full-page view-mode screenshot/canvas
  as the visible edit background and hiding inactive DOM textboxes. That masks
  the reflow bug instead of fixing it: the issue still appears when a textbox is
  activated/edited, and the heatmap/debug artifacts become useless because they
  no longer show the real DOM reflow delta.
- Store ALL artifacts in `/tmp/edit-<issue>/`.
- Only copy final `reflow-before.png` / `reflow-after.png` into the project dir.

---

### Phase 1: Read the heatmap before touching code

The single most important diagnostic skill: **tell AA noise from real reflow.**

```bash
# View these:  /tmp/edit-<issue>/heatmap.png  and  diff.png
```

#### Anti-aliasing noise (NOT a bug — do not chase it)
- **Heatmap**: thin, even outlines tracing every glyph edge; low intensity (blue/green).
- **Cause**: edit mode renders text as DOM, view mode renders it on canvas; their
  sub-pixel anti-aliasing differs slightly. Unavoidable.
- **Symptom in metrics**: a small baseline ratio (often ~1–2%) on text-heavy pages
  even when nothing visibly moved.
- **Action**: set `--target` *above* this floor. Establish the floor by running a
  PDF you know is fine. Do not "fix" AA noise.

#### Real reflow (the actual bug)
- **Heatmap**: solid hot blocks (red/yellow) where text used to be AND where it
  landed — the same words lit up twice, displaced.
- **diff.png**: whole lines/paragraphs shifted, wrong wrap points, words piled up,
  changed line count.
- **Action**: this is what you fix. Proceed to Phase 2.

---

### Phase 2: Locate the reflow stage that broke

The edit pipeline turns canvas glyph runs into positioned DOM textboxes. Failures
cluster into a few stages. Match the visual symptom to the stage:

#### GROUPING — wrong lines merged or split into a box
- **Symptom**: a textbox spans columns it shouldn't (multi-column body pulled into
  one box), or one paragraph breaks into many boxes.
- **Location**: [dist/editor/text/text.js](dist/editor/text/text.js) (gutter-split
  + grouping), [dist/editor/edit/json-page-editor.js](dist/editor/edit/json-page-editor.js).
- **See**: memory `textbox-detection-architecture`.

#### ALIGNMENT — text re-justified to the wrong edge
- **Symptom**: centered/right/justified text snaps to left (or vice-versa) on edit;
  ragged edge moves.
- **Location**: `window.__pdfInferGroupAlignment` —
  [dist/editor/text/text.js:4709](dist/editor/text/text.js#L4709) (`__pdfInferGroupAlignmentImpl`),
  tunables near [text.js:4693](dist/editor/text/text.js#L4693).
- **See**: memory `alignment-detector-consolidation`.

#### LINE-WRAP — different break points than the original
- **Symptom**: same text, but wraps at a different word; line count differs;
  last word drops to next line.
- **Cause**: edit-mode box width or font metrics differ from the original run, so
  the browser wraps differently than the canvas did.
- **Location**: textbox width/measure in
  [dist/editor/edit/json-page-editor.js](dist/editor/edit/json-page-editor.js),
  width logic in [dist/editor/text/font-manager.js](dist/editor/text/font-manager.js).

#### METRICS / BASELINE — text right place, wrong size or vertical offset
- **Symptom**: text slightly larger/smaller, or sits a few px high/low; whole box
  shifts uniformly.
- **Cause**: font size, line-height, or baseline-to-top conversion mismatch between
  canvas glyph placement and CSS box.
- **Location**: [dist/editor/text/font-manager.js](dist/editor/text/font-manager.js),
  box CSS in [dist/editor/edit/json-page-editor.js](dist/editor/edit/json-page-editor.js).

#### FONT SUBSTITUTION — glyph shapes/widths change on edit
- **Symptom**: characters change width (text gets wider/narrower → cascading wrap),
  or visibly different typeface in the box.
- **Cause**: edit mode falls back to a system font instead of the embedded one.
- **Location**: font resolution in
  [dist/editor/text/font-manager.js](dist/editor/text/font-manager.js); see also
  memory `font-picker`.

**Confirm the stage with evidence, not a guess:**
```bash
# console.log captures everything the edit pipeline logged
grep -iE "align|group|wrap|width|font|fallback|reflow" /tmp/edit-<issue>/console.log

# inspect the structure if a specific run looks wrong
less /tmp/edit-<issue>/decompressed.pdf
```

---

### Phase 3: Fix

- Keep the change in the **edit pipeline** modules above. Never touch view-mode
  render to make the diff go down — view mode is the reference; if you change it
  you've moved the goalposts.
- Keep changes minimal and stage-scoped (alignment fix in the alignment fn, wrap
  fix in the width logic, etc.).
- Never modify files in `node/` (those are tools).
- Beware the build/dist gotcha noted in memory `textbox-detection-architecture`:
  edit the file that's actually loaded by the running server.
- **Mandatory rule check after every proposed or applied change:** before
  validating or continuing, explicitly state whether the change violates any rule
  in this guide. If it masks edit-mode DOM reflow with view-mode canvas/screenshot
  pixels, changes view-mode output, hides inactive textboxes to pass the metric,
  or otherwise moves the goalposts, revert it immediately and continue with a
  real edit-pipeline fix.

---

### Phase 4: Validate (MANDATORY — loop until target met)

**The fix is not done until `metrics.json.pass === true` at the user's target.**

```bash
# Re-run the exact same command. Iterate until it exits 0.
node node/edit-reflow-cli.mjs "<input.pdf>" --page <N> --target <ratio> --issue <name>
echo "exit=$?"   # 0 = pass

# Optional loop scaffold while iterating on code between runs:
until node node/edit-reflow-cli.mjs "<input.pdf>" --page <N> --target <ratio> --issue <name>; do
  echo "still failing — inspect /tmp/edit-<name>/heatmap.png, edit code, retry"
  break   # remove break to auto-retry after you've made a code change
done
```

**Validation checklist:**
- [ ] `metrics.json.ratio <= target` (the number the user gave you)
- [ ] `heatmap.png` shows only thin glyph-edge AA noise, no solid displaced blocks
- [ ] `console.log` has no new `[pageerror]` / `[error]`
- [ ] **Regression**: re-run on 3–5 other `dataset/` PDFs; their ratios didn't rise
- [ ] Copied `reflow-before.png` / `reflow-after.png` to project dir; everything else stays in `/tmp`

```bash
# Quick corpus regression (ranks the whole dataset by reflow diff):
node probe_batch.mjs
```

**If any step fails, the fix is NOT complete.**

---

## Critical Ground Rules

1. **View-mode canvas is ground truth** — for reflow only. Never compare against an
   external renderer here; never "fix" view mode to shrink the diff.
2. **Read the heatmap first** — AA noise is not a bug. Set `--target` above the noise
   floor (measure it on a known-good PDF). Chase only solid displaced blocks.
3. **The user sets the target ratio** — that is the definition of done. Loop until met.
4. **Validation is mandatory** — no "this should fix it." Report the before/after ratio.
5. **Keep the project dir clean** — all artifacts in `/tmp/edit-<issue>/`; only
   `reflow-before.png` / `reflow-after.png` in the project.
6. **Edit the file the server actually serves** — mind the dist/build duplication.
7. **Self-audit every fix against this guide** — after proposing or applying a
   change, explicitly answer: "Does this violate the debug-edit rules?" If yes,
   revert that change before running validation.

---

## Common Examples

### Example 1: "Centered title jumps left when I hit edit"
```bash
# Phase 0
node node/edit-reflow-cli.mjs "dataset/Flyer.pdf" --page 1 --target 0.01 --issue flyer
# Phase 1: heatmap shows the title lit up twice (centered + left) → real reflow, alignment stage
# Phase 2: grep align /tmp/edit-flyer/console.log → detector returned 'left'
# Phase 3: fix __pdfInferGroupAlignmentImpl threshold (text.js:4709)
# Phase 4: re-run until exit 0; check 4 other PDFs didn't regress
```

### Example 2: "Paragraph rewraps and pushes a line off the page"
```bash
node node/edit-reflow-cli.mjs "dataset/Report.pdf" --page 2 --target 0.008 --issue report
# heatmap: body block shifted down, last line newly appeared → LINE-WRAP stage
# cause: edit-mode box width 2px narrower than original run → earlier wrap
# fix: box width/measure in json-page-editor.js; revalidate to target
```

---

## Remember

- **The bug is the delta** — view vs edit, measured in pixels.
- **Heatmap separates AA noise from real reflow** — don't chase the noise.
- **The user's target ratio is the finish line** — loop on the tool's exit code.
- **Artifacts live in `/tmp/edit-<issue>/`** — keep the project clean.
- **Companion guide**: [debug-guide.md](debug-guide.md) for view-mode render bugs.
