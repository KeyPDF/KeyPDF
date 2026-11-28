# Save visual debug — does the SAVED PDF match what was edited?

Goal: prove that **save preserves the edit faithfully**. `edit-debug.md` proves
edit mode *renders* the page right; this proves the *other half* — that when you
**save**, the bytes you get back render the same as what you edited on screen.
A save can produce a perfectly valid PDF whose text is dropped, re-spaced,
overlapped, or whose image vanished — every structural check passes and the demo
still dies. The on-screen edit canvas is the ground truth; the saved file must
look the same.

This debug drives a **recorded action JSON** (from the Record tab), so the exact
edit the user made is reproduced — not a synthetic stand-in. You hand it the
recording + the source PDF, it replays the edit, saves, reopens, and diffs.

## Tool

```
node node/debug-save.mjs <recording.json> <source.pdf> [pageIndex=0] [--shots]
```

- Needs the dev server (`python no_cache_server.py` on :8000) and puppeteer +
  pngjs (already installed).
- What it does, in order:
  1. loads `<source.pdf>` and **replays** `<recording.json>` (enter edit + the
     edits) via `window.__keyPdfReplayActions`,
  2. screenshots the on-screen **edit canvas** (chrome hidden) — the ground truth,
  3. **saves** (`generatePdf`, the same path as the Save button) and writes the
     bytes to `/tmp/debugsave_output.pdf`,
  4. reopens the saved bytes and screenshots the **saved render**,
  5. **block-ink-density diffs** canvas vs saved and prints a verdict.
- `--shots` writes `/tmp/debugsave_{edited,saved}.png` so you can SEE the diff.
- Exit code is non-zero when the diff exceeds the garble threshold (6%).

The recording does not embed the PDF — pass the same source file the recording
was made on (its name is in `recording.document.file.name`). Replay fidelity is
best when the document matches; text edits are viewport-independent (element-based
caret) but a wildly different window size can still shift a raw canvas click.

### Report as an edited-vs-saved verdict

```
================ DEBUG-SAVE ================
  edited-canvas vs saved-render diff: 16.44%   (healthy floor ~3%, garble threshold 6%)
  VERDICT: SAVE CORRUPTED THE EDIT ✗
```

When you work on the save path, print the diff **before** your change and
**after**, so the improvement (and any regression) is visible at a glance:

| Recording | Diff% (before) | Diff% (after) | Verdict | Note |
|:----------|---------------:|--------------:|:-------:|:-----|
| brochure-title-edit | 16.44 | 3.1 | ✅ fixed | image dropped + title re-spaced |
| …         | …              | …             | …       | … |

A save is faithful only when the diff is back down near the ~3% floor.

### The metric (read this)

Identical to `edit-debug.md`. The edit canvas is drawn by the **browser (DOM)**;
the saved file is a **canvas raster** of the reopened PDF. Two different
rasterisers never match at the pixel level — a naive per-pixel diff reads ~5–17%
even for *identical* text (pure anti-aliasing). So the tool compares **ink
density over coarse blocks**, which cancels AA: a faithful save sits at its **~3%
floor**, and only real save damage (text moved / dropped / re-spaced / an image
gone) spikes it. Do NOT switch it to a raw per-pixel diff.

`0%` would be *suspicious*, not ideal — it would mean the save flattened the page
to an image (pixel-perfect but editability destroyed). Healthy is a small non-zero
number; corruption is a spike.

**Two scores are printed.** `page` is the whole-page average — good for gross
damage (a wiped table, a dropped paragraph). `worst-strip` is the worst of ~12
horizontal strips — a **localized** defect (one dropped word, a re-spaced title
line) is a tiny fraction of the whole page and averages away, but spikes its
strip. The run fails if *either* the page (>6%) or a strip (>12%) is over
threshold.

**Blind spot — inspect the shots, don't trust the number alone.** A *very* small
shift — e.g. a 2-character re-spacing that nudges a title word ~10px — is only a
handful of blocks even within one strip, so it can read a few points above the ~3%
floor yet under the strip threshold. It is still a real defect. Whenever `worst-strip`
sits noticeably above ~3–4%, open `/tmp/debugsave_{edited,saved}.png` and eyeball
the elevated strip.

### Render settle (why the tool waits)

The saved PDF is reopened and rasterised fresh; **large images decode
asynchronously after the first paint**. Screenshotting too early captures a
half-rendered page and reports a *false* "image dropped / corrupted". The tool
therefore **waits until the render stops changing** (two consecutive shots match)
before capturing both the edited canvas and the saved render. If you see an image
flagged as missing, confirm it isn't just slow decode: reopen
`/tmp/debugsave_output.pdf` and give it a few seconds. (The saved file having the
image XObject — `qpdf --qdf … | grep '/Subtype /Image'` — but the shot missing it
is the tell-tale of a settle problem, not a save bug.)

## Workflow when the save FAILS (diff spikes)

1. Re-run with `--shots`; open `/tmp/debugsave_edited.png` (truth) vs
   `/tmp/debugsave_saved.png`.
2. **Classify the issue** (you MUST state which one — see taxonomy below).
3. Inspect the actual saved bytes to find the cause:
   ```
   qpdf --check /tmp/debugsave_output.pdf                                   # errors vs warnings
   qpdf --qdf --object-streams=disable /tmp/debugsave_output.pdf /tmp/out.qdf   # decompress
   ```
   Read `/tmp/out.qdf`: the edited page's content stream (the spliced/blanked
   text operators + any appended reconstruct fragment `q … Q`), the `/Font`
   resources it references, and whether an image XObject the edit touched is
   still drawn. Then trace why `buildSplicedPageContentResult` /
   `buildReconstructFragment` (json-page-editor.js) diverged from the on-screen
   model for the edited run.
4. Re-run debug-save after the fix; the diff must return to the ~3% floor.

## Issue taxonomy — name the type

When the save fails, say **which** of these it is (the fix differs per type):

- **Edit lost** — the typed change isn't in the saved file (the run reverted to
  its original bytes; the splice didn't pick up the model change).
- **Text dropped** — text present while editing is gone from the save (a blanked
  operator whose reconstruct fragment never re-emitted it; e.g. a whole table or
  paragraph wiped).
- **Re-spaced / word split** — the edited run's spacing broke (`Brochxu re` vs
  `Brochxure`): reconstruct pinned segments to old x, or lost inter-run spaces.
- **Text overlapping** — reconstructed runs drawn on top of each other (bad
  x/positioning or a font-swap width mismatch).
- **Image dropped / moved** — an image that rendered while editing is missing or
  shifted in the save (splice touched an operator range that also drew the image,
  or the reconstruct didn't preserve it).
- **Wrong font / □ boxes** — the saved run re-embedded under the wrong font or a
  subset missing the glyph (font-swap or missing-glyph path).
- **Whole box rebuilt** — a tiny edit re-emitted the entire box (many operators
  changed for one keystroke) — position drift or an omitted-sibling cascade
  forcing everything through reconstruct.

## ⛔ STRICTLY PROHIBITED — no "fake save"

Do **NOT** "fix" a failing diff by making save **rasterise the edited page to an
image** and embed that (or otherwise bake the on-screen canvas into the PDF). It
trivially drives the diff to ~0% while **destroying editability and text
selection** — the saved file is now a picture, not a document. That defeats the
entire purpose of this debug, hides every real splice/reconstruct bug (lost
edits, dropped text, broken spacing, font boxes, gone images), and deceives
whoever runs it. The saved bytes being diffed MUST be the real byte-preserving
save (token-splice + reconstruct), exactly what the user downloads.

A clean run is one where the save is faithful **because the splice/reconstruct
truly preserved the edit** — never because the comparison was rigged.
