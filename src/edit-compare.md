# edit-compare — visual fix loop for edit mode

Renders a PDF page **BEFORE** (the viewer's canvas render = ground truth) and
**AFTER** (the same page in edit mode, rebuilt as real DOM text), then asks a
vision model either to **find the issue** or to **verify a fix**.

Use it to catch and confirm edit-mode regressions: missing glyphs, wrong widths,
merged/overlapping runs, wrong font/weight, mis-placed or oversized images, etc.

**Do not manually inspect the rendered PNGs.** The whole point of this harness is
that OpenRouter reads the screenshots and reports the visual issue. Use that
diagnosis, then debug from PDF internals: content streams, operator order, fonts,
encodings, ToUnicode maps, widths, clips, images, and paint order.

---

## Requirements (one-time)

- Dev server running on port 8000:
  ```
  python no_cache_server.py
  ```
- Node deps already installed (puppeteer); Python deps: `pip install openai pillow`.

---

## The two-step workflow

### 1) Find the issue
```
python3 edit-compare.py -pdf "path/to.pdf" -page 1 -request "find issue"
```
- Renders before/after and prints a precise diagnosis (what changed, bug category,
  severity, debug hint).
- Do not open or visually inspect `before.png` / `after.png`; treat the model
  output as the visual read.
- **Saves** that issue so the verify step can reuse it automatically.

### 2) Fix the ROOT cause, then verify
After you fix the real conversion bug:
```
python3 edit-compare.py -pdf "path/to.pdf" -page 1 -request "verify fix"
```
- Re-renders edit mode and reports: **`fully fixed | partially fixed | not fixed`**
  plus any regression the fix introduced.

---

## Arguments

| Flag | Required | Default | Meaning |
|------|:--------:|---------|---------|
| `-pdf` | yes | — | Path to the PDF (quote it if it has spaces) |
| `-page` | no | `1` | Page number, **1-based** (`1` = first page) |
| `-request` | yes | — | `"find issue"` or `"verify fix"` |
| `-issue` | no | saved | (verify) override the issue text instead of the saved one |
| `-model` | no | `qwen/qwen3-vl-235b-a22b-instruct` | OpenRouter vision model |
| `-max-side` | no | `900` | Resize longest image side (lower = cheaper/faster) |
| `-server` | no | `http://localhost:8000/` | Dev server URL |
| `-before` / `-after` | no | `/tmp/edit-compare/*.png` | Override the rendered PNG paths |

---

## Ground rules (printed on every run)

- BEFORE is the ground truth; AFTER must match it.
- Do not manually view the rendered screenshots. OpenRouter is the visual
  inspector; humans/agents should use its diagnosis and then inspect PDF
  structure/operator data to find the root cause.
- **Fix the root cause.** You may use `qpdf` to extract and decompress a page:
  ```
  qpdf in.pdf --pages in.pdf N -- p.pdf          # 1-based page N
  qpdf --qdf --object-streams=disable p.pdf p.qdf # decompress streams
  ```
  and inspect the content stream, fonts, encoding/ToUnicode, /Widths, clips, etc.
- **No faking.** No overlays, no drawing the rendered page image into edit mode, no
  screenshot passthrough, no special-casing one PDF to force a 100% match.
  Faithfulness must come from fixing the real decode/layout.

---

## Outputs

- Rendered images: `/tmp/edit-compare/before.png`, `/tmp/edit-compare/after.png`
  (or your `-before`/`-after` paths).
- Saved issue (per pdf+page): `/tmp/edit-compare/<hash>.json`.

---

## Example (first page of any PDF)

Find the issue:
```
python3 edit-compare.py -pdf "/path/to/your.pdf" -page 1 -request "find issue"
```

After fixing the root cause, verify:
```
python3 edit-compare.py -pdf "/path/to/your.pdf" -page 1 -request "verify fix"
```
