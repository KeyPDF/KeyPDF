# Instructions for AI Assistant - Textbox Detection Improvement

## Goal

Improve the textbox recognition algorithm in `dist/editor/edit-core/textbox-recognition.js` so that the **actual** output matches the **expected** output provided in test files.

## Test Data Format

Test data is generated from `debug.html` using the "Draw boxes" tool. Each `.txt` file follows this format:

```
textbox1 actual "First auto-detected textbox content"
textbox2 actual "Second auto-detected textbox content"
textbox3 actual "Third auto-detected textbox content"

textbox1 expected "First manually-drawn textbox content"
textbox2 expected "Second manually-drawn textbox content"

----- Content Stream -----
BT /F1 12 Tf ...
```

- **actual** = what `recognizeTextboxes()` currently produces (auto-detection)
- **expected** = what the correct textbox grouping should be (human-drawn rectangles with auto-snapped text)
- **Content Stream** = the raw PDF content stream for the page, for analysis

## Common Failure Modes

The most frequent mismatches between actual and expected:

1. **Over-merging**: Algorithm groups too many lines into one textbox (e.g., 3 lines merged when user expects 2 separate textboxes)
2. **Under-splitting**: A heading + body paragraph stay as one block instead of splitting
3. **Wrong column detection**: Lines from different visual columns get merged
4. **Gap threshold too aggressive**: Small vertical gaps between logical textboxes are ignored

## How to Generate Test Data

1. Open `debug.html` in a browser
2. Load a PDF file
3. Check "Show textboxes" to see auto-detected boxes (red outlines = actual)
4. Click "Draw boxes: Off" to toggle drawing mode on
5. Drag rectangles over text to define correct textbox boundaries — text is auto-captured
6. Click "Next" after each box to move to the next slot
7. Click "Redraw" if a box needs to be re-drawn
8. Click "Save textboxes" to export the `.txt` file (also copies to clipboard)

## Algorithm Overview

File: `dist/editor/edit-core/textbox-recognition.js`

The algorithm has 5 phases:

| Phase | Function | Purpose |
|-------|----------|---------|
| 1 | `buildLines()` | Group text runs into lines by baseline Y |
| 2 | `detectColumns()` | Cluster line left-edges into columns |
| 3 | `groupIntoBlocks()` | Group lines into raw blocks per column (gap-based) |
| 4 | `splitParagraphSegments()` | Split body paragraphs out of mixed visual blocks |
| 4a | `splitSpecialHeadingBlocks()` | Split top-level and numbered-list headings |
| 4aa | `splitStructuredContentBlocks()` | Split prose, section headings, dense lists |
| 4b | `mergeSectionBlocks()` | Merge adjacent section fragments |
| 4c | `mergeParagraphStacks()` | Recombine stacked prose paragraphs |
| 5 | `buildTextbox()` | Compute final textbox properties |

Entry point: `recognizeTextboxes(model, options)` (line ~1007)

## Workflow for Fixing a Mismatch

1. **Parse the test file** — identify which actual textboxes differ from expected
2. **Analyze the content stream** — understand the text layout (fonts, positions, spacing)
3. **Determine which phase is wrong** — add `console.log` in each phase to trace where lines get grouped incorrectly
4. **Fix the relevant phase** — adjust gap thresholds, split logic, or merge conditions
5. **Verify** — run the automated Puppeteer export-and-compare check
6. **Regression check** — test other PDFs to make sure the fix doesn't break existing correct detection

## Automated Verification

Use the Puppeteer verifier in `node/verify-debug-textboxes.js`.

What it does:

1. Opens `debug.html` from a local static server
2. Loads the PDF you specify
3. Jumps to the page you specify
4. Clicks `Copy All Textboxes`
5. Waits for the downloaded `*-all-textboxes.txt`
6. Moves that downloaded file into `/tmp` via a temp work directory
7. Parses the exported actual textboxes
8. Parses the expected textboxes from the file or URL you provide
9. Writes a text and JSON comparison report under the same `/tmp` temp directory

Command:

```bash
node node/verify-debug-textboxes.js /absolute/path/to/file.pdf 3 /absolute/path/to/expected.txt
```

Expected source can also be an `http://` or `https://` URL:

```bash
node node/verify-debug-textboxes.js /absolute/path/to/file.pdf 3 https://example.com/expected.txt
```

Exit behavior:

- exit code `0` = actual matches expected
- exit code `1` = mismatch or verification failure

Console output includes paths to:

- the downloaded actual textbox dump in `/tmp`
- `comparison-report.txt`
- `comparison.json`

Comparison rules:

- expected textboxes are parsed from lines like `textbox1 expected "..."` or `textbox 1 expected "..."`
- actual exported textboxes are parsed from the `Copy All Textboxes` dump lines like `textbox 1 "..."`
- text order and textbox count must match

## Key Data Structures

### model (input)
```javascript
{
  runs: [{ x, y, width, height, text, fontName, fontSize, color, ... }],
  pageWidth: 612,
  pageHeight: 792
}
```

### line (Phase 1 output)
```javascript
{
  y: 100,           // baseline Y
  runs: [...],      // runs on this line
  left: 72,         // leftmost x
  right: 540,       // rightmost x + width
  height: 12,       // line height
  fontSize: 12
}
```

### block (Phase 3 output)
```javascript
{
  col: 0,           // column index
  lines: [...],     // lines in this block
  top: 100,         // top Y
  bottom: 200       // bottom Y
}
```

### textbox (Phase 5 output)
```javascript
{
  id: 1,
  text: "Full textbox content",
  left: 72, top: 100, width: 468, height: 50,
  lines: [...],
  runIds: [0, 1, 2],
  fontName: "Helvetica",
  fontSize: 12,
  alignment: "left"
}
```

## Important Notes

- The content stream is included in test files so you can compute exact glyph positions if needed
- Focus changes on the splitting/merging phases (3, 4, 4a-4c) — Phase 1 and 5 rarely need changes
- When adjusting gap thresholds, use ratios relative to `fontSize` or `lineHeight`, not absolute pixel values
- Test with diverse PDFs: single-column, multi-column, mixed headings+body, tables, lists
