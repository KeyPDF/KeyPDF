# Redaction debug & quality gate

Tools for proving KeyPDF's redaction is **secure** (the removed text is truly gone
from the saved bytes) **and invisible** (removing text never nudges the surviving
text on the page). Two scripts:

- `redact-debug.js` — single-PDF diagnostic + report.
- `redact-debug-batch.mjs` — runs it over a whole folder and prints a pass/fail table.

## What "good redaction" means here

A redaction must satisfy **two independent requirements**:

1. **Security** — the redacted characters must not survive in the saved PDF.
   Verified by re-extracting text from the saved bytes (and by `pdftotext`): the
   query string must be *unrecoverable*.
2. **Visual fidelity** — redacting text must not shift, re-space, or re-render any
   *surviving* text. The gold standard is a plain black box painted on top of the
   original (text untouched, pixels identical). KeyPDF's real redaction actually
   *removes* the glyph codes, so we must prove the result is pixel-identical to
   that box-on-top baseline.

A file **PASSES** only when it is both secure **and** within the pixel budget.

## The two baselines compared

| Baseline   | How it works                                                         | Text recoverable? |
|------------|----------------------------------------------------------------------|-------------------|
| `fake`     | Routes the page through edit/save but only paints black boxes on top | **yes** (still there) |
| `advanced` | KeyPDF's real redaction — removes the glyph codes from the stream    | **no** (gone)     |

The harness renders both to bitmaps and pixel-diffs them page-by-page. Because the
`fake` baseline keeps every glyph in place, **any** diff between the two is a
positional artifact introduced by the real removal. Budget: **0.1 % of pixels**
(`--max-diff`), but healthy files score **0.0000 %**.

## How the byte-exact removal stays pixel-perfect

Removing a glyph must not move its neighbours. Two source structures, two
strategies (`redactGlyphCodesInPlace` in `dist/editor/edit/json-page-editor.js`):

- **Per-glyph `<hex> Tj`** (e.g. Google Docs exports — each glyph independently
  positioned by its own `Td`/`Tm`): the redacted glyph is blanked to `<> Tj`
  (**zero** advance). Its positioning op already ran, so nothing else moves. Every
  surviving glyph keeps its exact original bytes.
- **Kerned `[ (s) n (s) … ] TJ` arrays** (e.g. LibreOffice/print pipelines — glyphs
  share one show op with inter-glyph kerning numbers): the redacted glyph's string
  is replaced by a `-advance` movement number, so it draws nothing while every
  following glyph stays put. **All existing kerning numbers are preserved
  verbatim**; only the redacted glyph becomes a number.

If the structure isn't recognised the function returns `null` and the caller falls
back to the (re-emit) splice path.

## Running

Single file:

```bash
node src/node/redact-debug.js "/path/to/file.pdf" --query "Lorem ipsum" --out /tmp/out
#   --pdf <path>       positional or flagged
#   --query <text>     text to redact (default "Lorem ipsum")
#   --out <dir>        where report.json + before/after PNGs land
#   --max-diff <pct>   pixel budget, default 0.1
#   --headed           show the browser
```

`out/report.json` holds the match counts, per-page diff percentages, the overall
diff, and the `security` block (`advancedContainsQuery` must be `false`).

Whole folder:

```bash
node src/node/redact-debug-batch.mjs "/home/tim/Downloads/basic pdfs for edit" --max-diff 0.1
```

It finds every PDF recursively, auto-picks a query the file actually contains
(prefers "Lorem ipsum", else a distinctive two-word phrase, else a mid-length
word — scanning pages 1–2), runs `redact-debug.js`, and prints:

```
FILE                         QUERY          M  DIFF%    SECURE  RESULT
sample-local-pdf.pdf         Lorem ipsum    3  0.0000   yes     PASS
```

`summary.json` is written to `/tmp/keypdf-redact-batch`. Exit code is non-zero if
any file **FAILs**.

## Result meanings

- **PASS** — secure *and* within pixel budget. Target: `0.0000` diff.
- **FAIL** — recoverable text, or the surviving text shifted (over budget).
- **NO-MATCH** — search ran but the query wasn't on the page (adjust the query).
- **NO-TEXT** — the harness couldn't locate the query in the live document
  (a scanned/vector-only PDF, or a file whose text our search doesn't extract).
  Nothing to redact — not a redaction failure.
- **SKIP** — no query word could be derived (no extractable text at all).
- **ERROR** — the harness crashed before writing a report.

## Prerequisites

- The dev server on `http://localhost:8000` serving `final.html` (see the
  `dev-server-port-8000` note — do not restart it).
- `pdftotext` (poppler) on `PATH` for query picking and the external security check.
- Puppeteer (already a dev dependency).

## Requirement

Any change touching redaction, the splice/save path, or text encoding **must** keep
`redact-debug-batch.mjs` green (every testable PDF PASS, `0.0000` where it was
`0.0000`) before landing.
