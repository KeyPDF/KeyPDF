# Instructions for AI Assistant - PDF Engine Development & Debugging

## Complete Workflow for Feature Requests and Bug Fixes

When the user requests a feature, fix, or enhancement, follow this exact workflow:

### Phase 0: PDF Comparison (ALWAYS START HERE)

**Before doing anything else, compare the PDF outputs:**

```bash
# 1. Create debug directory in /tmp
mkdir -p /tmp/debug-<issue-name>

# 2. Decompress PDF if needed (for inspection/modification)
qpdf --qdf --object-streams=disable "<input.pdf>" "/tmp/debug-<issue-name>/decompressed.pdf"

# 3. Generate reference image (external renderer = ground truth)
# IMPORTANT: use 144 DPI to match engine render resolution and avoid resize-noise in diff
gs -dNOPAUSE -dBATCH -sDEVICE=png16m -r144 \
  -dFirstPage=<N> -dLastPage=<N> \
  -sOutputFile="/tmp/debug-<issue-name>/<base>-page-<N>-ref.png" \
  "<input.pdf>"

# 4. Run diagnostic comparison (our engine vs reference)
node node/debug-toolkit-cli.js diagnose "<input.pdf>" -p <N> -o /tmp/debug-<issue-name> --reference /tmp/debug-<issue-name>/<base>-page-<N>-ref.png
```

**Alternative reference renderers if Ghostscript unavailable:**
```bash
# Using mutool
mutool draw -o "/tmp/debug-<issue-name>/<base>-page-<N>-ref.png" -r 144 "<input.pdf>" <N>

```

**Critical Rules:**
- **NEVER** compare the engine against itself
- `node/chromium-pdf-to-image.js` renders OUR engine and is **NOT** a reference
- Only external renderers (ghostscript, mutool) are valid references
- Store ALL debug artifacts in `/tmp/debug-<issue-name>/`
- Only copy final `diff-before.png` and `diff-after.png` to project directory

---

### Phase 1: Find Specification & Documentation

**Use `split/map.txt` to locate relevant PDF spec sections:**

1. **Open `split/map.txt`** - Find which PDF sections relate to the request
2. **Read relevant PDFs** from `split/` folder
3. **Understand the specification** according to ISO 32000-2:2020

**Example mappings:**
- Text rendering → `9_Text/`
- Images → `8_Graphics/8.9_Images.pdf`
- Annotations → `12_Interactive_features/12.5_Annotations.pdf`
- Colors → `8_Graphics/8.6_Colour_spaces.pdf`
- Fonts → `9_Text/9.2_Organisation_and_use_of_fonts.pdf`
- Transparency → `11_Transparency/`

**Rules:**
- Always read the spec PDF first
- Never guess - the PDF has the answer
- Quote table/section numbers when implementing
- Follow PDF 2.0 spec exactly
- **DO NOT use existing PDF libraries** - implement from scratch based on spec
- **DO NOT add 3rd party libraries** - only with explicit user permission

---

### Phase 2: Analyze Diagnostic Results

**Review the diagnostic output from Phase 0:**

```bash
# Check diagnostic JSON
cat /tmp/debug-<issue-name>/<pdf>-p<N>-diagnostic.json | jq '.issues'

# View diff images
# diff.png shows visual differences
# heatmap.png shows intensity of differences
```

**Analyze trace data for common patterns:**

#### SPACING_ZERO_WIDTH (Most Common)
```json
{
  "subsystem": "text",
  "event": "glyph_render",
  "glyphName": "...",
  "width": 0,
  "expectedWidth": "> 0"
}
```
- **Location**: [dist/editor/font-manager.js](dist/editor/font-manager.js) (advance-width logic in `renderStringToken`)
- **Symptom**: Overlapping text, horizontal strips
- **Root cause**: CFF fonts with missing Width arrays
- **Fix strategy**: `adjust_spacing`

#### MISSING_GLYPH
```json
{
  "subsystem": "text",
  "event": "glyph_lookup_failed",
  "unicode": "U+XXXX",
  "fontName": "..."
}
```
- **Location**: [dist/editor/font-manager.js](dist/editor/font-manager.js) (glyph lookup paths for TTF/CFF/Type1)
- **Symptom**: Tofu characters (small boxes)
- **Possible causes**:
  - Font doesn't contain glyph (missing in font file)
  - Character mapping issues (incorrect CMap or Encoding)
  - Encoding problems (wrong /Encoding in font dictionary)
  - Unicode→GlyphID mapping failure
- **Fix strategies**: `substitute_font`, `fix_encoding`, `rebuild_toUnicode`

#### COLORSPACE_DECODE_FAIL
```json
{
  "subsystem": "image",
  "event": "colorspace_conversion_error",
  "colorSpace": "/DeviceCMYK",
  "error": "..."
}
```
- **Location**: [dist/editor/images.js:450-580](dist/editor/images.js#L450-L580)
- **Symptom**: Wrong colors (high SSIM but high pixel diff)
- **Root cause**: CMYK→RGB conversion failure
- **Fix strategy**: `fix_colorspace`

#### IMAGE_DECODE_FAIL
```json
{
  "subsystem": "image",
  "event": "decode_error",
  "filter": "/CCITTFaxDecode",
  "error": "..."
}
```
- **Location**: [dist/editor/images.js](dist/editor/images.js), [dist/editor/ccitt.js](dist/editor/ccitt.js)
- **Symptom**: Missing images, blank spaces
- **Possible causes**:
  - Decoder error (corrupted image data)
  - Unsupported filter (e.g., /JBIG2Decode, /JPXDecode not implemented)
  - Unsupported filter parameters (e.g., CCITT K parameter, predictor values)
  - Filter chain errors (multiple filters applied incorrectly)
- **Fix strategies**: `reencode_images`, `simplify_filter_params`, `flatten_filter_chain`

#### TRANSFORM_ANOMALY
```json
{
  "subsystem": "text",
  "event": "transform_applied",
  "matrix": [a, b, c, d, e, f],
  "anomaly": "near-zero determinant"
}
```
- **Location**: [dist/editor/utils.js](dist/editor/utils.js), [dist/editor/operator-manager.js](dist/editor/operator-manager.js)
- **Symptom**: Misplaced text, rotated incorrectly
- **Root cause**: Invalid transformation matrix
- **Fix strategy**: `fix_transform_matrix`

---

### Phase 3: Implement Fix

#### Step 3.1: Compare to Current Code

**Check current implementation:**
1. Review code in [dist/](dist/), [index.html](index.html), or [maker.html](maker.html)
2. Compare with what the spec says (from Phase 1)
3. Identify discrepancies

#### Step 3.2: Choose Fix Strategy

**Try automated fix first:**
```bash
node node/debug-toolkit-cli.js fix "<input.pdf>" -p <N> -o /tmp/fix-<issue-name>
```

**If automated fix doesn't work (Pages fixed = 0):**
- Implement manual fix in [dist/](dist/) or [index.html](index.html)
- **NEVER modify files in `node/` directory** (those are tools, not engine)
- Follow the spec exactly
- Keep changes minimal and focused

**Available automated strategies:**
- `adjust_spacing` → SPACING_ZERO_WIDTH (missing/zero font widths)
- `substitute_font` → MISSING_GLYPH (font missing characters)
- `fix_encoding` → MISSING_GLYPH (character mapping issues)
- `rebuild_toUnicode` → MISSING_GLYPH (unicode mapping broken)
- `fix_colorspace` → COLORSPACE_DECODE_FAIL
- `reencode_images` → IMAGE_DECODE_FAIL (unsupported/corrupted)
- `simplify_filter_params` → IMAGE_DECODE_FAIL (bad parameters)
- `flatten_filter_chain` → IMAGE_DECODE_FAIL (filter chain errors)
- `simplify_path` → VECTOR_PATH_ERROR
- `rebuild_xref` → XREF_PARSE_ERROR

#### Step 3.3: Modify Decompressed PDF (If Needed)

If you need to modify the PDF structure itself:
```bash
# Edit /tmp/debug-<issue-name>/decompressed.pdf
# Then recompress
qpdf "/tmp/debug-<issue-name>/decompressed.pdf" "/tmp/debug-<issue-name>/fixed.pdf"
```

---

### Phase 4: Validate Fix (MANDATORY)

**This phase is NOT optional. Every fix MUST be validated.**

#### Step 4.1: Generate New Diagnostic

```bash
# Render fixed PDF
node node/debug-toolkit-cli.js diagnose "/tmp/debug-<issue-name>/fixed.pdf" -p <N> -o /tmp/debug-after --reference /tmp/debug-<issue-name>/<base>-page-<N>-ref.png
```

#### Step 4.2: Compare Before/After

```bash
# Copy diff images to project directory (ONLY these files)
cp /tmp/debug-<issue-name>/<pdf>-p<N>-diff.png diff-before.png
cp /tmp/debug-after/<pdf>-p<N>-diff.png diff-after.png
```

**Validation Checklist:**
- [ ] **Visual diff improved**: `diff-after.png` shows fewer/smaller red regions
- [ ] **Metrics within threshold**: SSIM > 0.95, pixel diff < 1%
- [ ] **Reference match**: Fixed output matches external reference
- [ ] **Trace clean**: No new anomalies in diagnostic JSON
- [ ] **Regression check**: Other pages still render correctly
- [ ] **Diff images stored**: `diff-before.png` and `diff-after.png` in project directory
- [ ] **Temporary files cleaned**: All other files remain in `/tmp`

#### Step 4.3: Regression Testing

```bash
# Test multiple pages
node node/debug-toolkit-cli.js diagnose "<input.pdf>" -p 1 2 3 -o /tmp/debug-regress

# Full document test (create batch config)
cat > /tmp/batch.json << 'EOF'
{
  "autoFix": false,
  "validateFix": false,
  "jobs": [
    { "pdf": "<input.pdf>", "pages": [1, 2, 3, 4, 5] }
  ]
}
EOF

node node/debug-toolkit-cli.js batch /tmp/batch.json -o /tmp/debug-regress
```

**If ANY validation step fails, the fix is NOT complete.**

---

## Critical Ground Rules

### 1. External Renderer Output is Ground Truth
- **ALWAYS** use an external renderer as the reference (ghostscript preferred; mutool acceptable)
- `node/chromium-pdf-to-image.js` renders **our engine** and must NOT be used as reference
- Any discrepancy between your fix and external reference means your fix is wrong
- Never compare the engine against itself

### 2. Reference Renderer is Correct by Default
- The external reference render is the **ground truth**
- The engine loaded from [index.html](index.html) and [dist/](dist/) **can be wrong**
- Focus fixes on **actual root cause** based on evidence
- If code change needed, keep it **strictly** in [dist/](dist/) or [index.html](index.html) (never in `node/` tools)

### 3. Project Architecture
- **Main entry point**: [index.html](index.html) (browser) or [node/chromium-pdf-to-image.js](node/chromium-pdf-to-image.js) (Node.js)
- **Core modules**: [dist/](dist/) directory (split modules, loaded in specific order)
- **Text pipeline is split**: [ttf.js](dist/editor/ttf.js), [cff.js](dist/editor/cff.js), [type1.js](dist/editor/type1.js), [font-manager.js](dist/editor/font-manager.js), [operator-manager.js](dist/editor/operator-manager.js), [text.js](dist/editor/text.js)
- **Script loading order is CRITICAL** - see [index.html](index.html)
- **This is NOT Mozilla's pdf.js** - it's a custom engine

### 4. Validation is MANDATORY
- **NEVER** announce a fix without validation
- A fix is only complete when all validation checkboxes are checked
- Saying "this should fix it" without testing is **unacceptable**

### 5. Keep Project Directory Clean
- **ALL** temporary files go in `/tmp/debug-<issue-name>/`
- **ONLY** `diff-before.png` and `diff-after.png` in project directory
- **NEVER** clutter project directory with test files, scripts, or intermediate images

### 6. qpdf for PDF Decompression
- Use qpdf when you need to inspect or modify PDF structure
- Decompressed PDFs are easier to read and edit
- Always work on decompressed version in `/tmp`, then recompress

---

## Common Examples

### Example 1: Fix Text Rendering Bug

User: "Fix text rendering bug on page 3"

**Workflow:**
```bash
# Phase 0: Compare
mkdir -p /tmp/debug-text
gs -dNOPAUSE -dBATCH -sDEVICE=png16m -r144 \
  -dFirstPage=3 -dLastPage=3 \
  -sOutputFile="/tmp/debug-text/input-page-3-ref.png" \
  "input.pdf"
node node/debug-toolkit-cli.js diagnose "input.pdf" -p 3 -o /tmp/debug-text --reference /tmp/debug-text/input-page-3-ref.png

# Phase 1: Find spec
# Check split/map.txt → see 9_Text/
# Read split/9_Text/9.3_Text_state_parameters_and_operators.pdf

# Phase 2: Analyze
cat /tmp/debug-text/input-p3-diagnostic.json | jq '.issues'
# Found: SPACING_ZERO_WIDTH issue

# Phase 3: Fix
# Edit dist/editor/font-manager.js based on spec
# OR try automated fix:
node node/debug-toolkit-cli.js fix "input.pdf" -p 3 -o /tmp/fix-text

# Phase 4: Validate
node node/debug-toolkit-cli.js diagnose "/tmp/fix-text/input-fixed.pdf" -p 3 -o /tmp/debug-after --reference /tmp/debug-text/input-page-3-ref.png
cp /tmp/debug-text/input-p3-diff.png diff-before.png
cp /tmp/debug-after/input-fixed-p3-diff.png diff-after.png
# Verify SSIM improved, pixel diff reduced
# Test other pages for regressions
```

### Example 2: Add Annotation Support

User: "Add annotation support"

**Workflow:**
```bash
# Phase 0: Compare (if user provides sample PDF with annotations)
mkdir -p /tmp/debug-annot
gs -dNOPAUSE -dBATCH -sDEVICE=png16m -r144 \
  -dFirstPage=1 -dLastPage=1 \
  -sOutputFile="/tmp/debug-annot/annotated-page-1-ref.png" \
  "annotated.pdf"
node node/debug-toolkit-cli.js diagnose "annotated.pdf" -p 1 -o /tmp/debug-annot --reference /tmp/debug-annot/annotated-page-1-ref.png

# Phase 1: Find spec
# Check split/map.txt → see 12_Interactive_features/
# Read split/12_Interactive_features/12.5_Annotations.pdf

# Phase 2: Analyze
# Review diagnostic to see what annotation features are missing

# Phase 3: Implement
# Implement annotation rendering in dist/ based on spec
# Quote section numbers from 12.5_Annotations.pdf

# Phase 4: Validate
node node/debug-toolkit-cli.js diagnose "annotated.pdf" -p 1 -o /tmp/debug-after --reference /tmp/debug-annot/annotated-page-1-ref.png
# Compare before/after, verify annotations render correctly
```

---

## Advanced Debugging Techniques

### Browser Console Inspection

Open [index.html](index.html) in browser, use DevTools:

```javascript
// Check trace data
console.log(window.__PDF_ENGINE_TRACE__.events);

// Filter by page
console.log(window.__PDF_ENGINE_TRACE__.byPage(0));

// Filter by subsystem
console.log(window.__PDF_ENGINE_TRACE__.bySubsystem('text'));

// Check current PDF
console.log(window.__pdfFileBytes.length);

// Check debug overlay
console.log(window.__PDF_IMAGE_DEBUG_OVERLAY__);
```

### Step-by-Step Page Rendering

```javascript
// In browser console
const pdfBytes = await fetch('test.pdf').then(r => r.arrayBuffer());
window.__pdfFileBytes = new Uint8Array(pdfBytes);

// Clear trace
window.__PDF_ENGINE_TRACE__.events = [];

// Render page
const container = document.getElementById('canvas-container');
await window.renderPage({ pageIndex: 0 }, container, { scale: 1.5 });

// Inspect trace
console.table(window.__PDF_ENGINE_TRACE__.events);
```

### Font Debugging

```javascript
// Check loaded fonts
console.log(window.__loadedFonts);

// Check font cache
caches.open('standard-fonts').then(cache => cache.keys().then(console.log));

// Force font reload
caches.delete('standard-fonts').then(() => location.reload());

// Disable specific parsers
window.__pdfDisableTTF = true;
window.__pdfDisableCFF = true;
window.__pdfDisableType1 = true;
window.__pdfDisableFontFallback = true;
```

### Image Debugging Overlay

```javascript
// Enable image debug overlay
window.__PDF_IMAGE_DEBUG_OVERLAY__ = true;

// Re-render page
// Images will show metadata overlays with:
// - Object ID
// - Dimensions
// - Color space
// - Filter
// - Decode parameters
```

---

## Architecture Reference

### Script Loading Order ([index.html](index.html))

**CRITICAL**: Scripts must load in this exact order due to dependencies:

1. `fflate.js` - Decompression library
2. [dist/editor/jpeg-js.js](dist/editor/jpeg-js.js) - JPEG decoder
3. [dist/editor/utils.js](dist/editor/utils.js) - Shared utilities → `window.__pdfUtils`
4. [dist/editor/ccitt.js](dist/editor/ccitt.js) - CCITT decoder
5. [dist/editor/vector.js](dist/editor/vector.js) - Vector graphics
6. [dist/editor/opentype.js](dist/editor/opentype.js) - Font parsing
7. [dist/editor/agl-data.js](dist/editor/agl-data.js) - Glyph data
8. [dist/editor/glyph-names.js](dist/editor/glyph-names.js) - Glyph name mapping
9. [dist/editor/ttf.js](dist/editor/ttf.js) - TrueType parser
10. [dist/editor/cff.js](dist/editor/cff.js) - CFF parser
11. [dist/editor/type1.js](dist/editor/type1.js) - Type 1 parser
12. [dist/editor/font-manager.js](dist/editor/font-manager.js) - Font orchestration + glyph rendering
13. [dist/editor/operator-manager.js](dist/editor/operator-manager.js) - PDF operator execution
14. [dist/editor/text.js](dist/editor/text.js) - Text orchestrator → `window.renderPage`
15. [dist/editor/images.js](dist/editor/images.js) - Image rendering → wraps `window.renderPage`
16. [dist/editor/pdfwriter.js](dist/editor/pdfwriter.js) - PDF writing
17. [dist/editor/editor.js](dist/editor/editor.js) - PDF editing
18. [dist/editor/pdfmaker.js](dist/editor/pdfmaker.js) - PDF creation
19. [dist/editor/pdfanalyzer.js](dist/editor/pdfanalyzer.js) - PDF analysis
20. [dist/editor/font-preview.js](dist/editor/font-preview.js) - Font preview overlay/UI helpers
21. [dist/editor/main-core-parse.js](dist/editor/main-core-parse.js) - Core parsing/primitives for the explorer
22. [dist/editor/main-core-explorer-chunk1.js](dist/editor/main-core-explorer-chunk1.js) - Explorer source chunk
23. [dist/editor/main-core-explorer-chunk2.js](dist/editor/main-core-explorer-chunk2.js) - Explorer source chunk
24. [dist/editor/main-core-explorer-chunk3.js](dist/editor/main-core-explorer-chunk3.js) - Explorer source chunk
25. [dist/editor/main-core-explorer.js](dist/editor/main-core-explorer.js) - Explorer chunk loader (evals chunks)
26. [dist/editor/main-core.js](dist/editor/main-core.js) - Loader that stitches the split core pieces
27. [dist/editor/main-viewport-adv.js](dist/editor/main-viewport-adv.js) - Advanced viewport/zoom controller
28. [dist/editor/main.js](dist/editor/main.js) - Legacy loader shim (keeps single-script compatibility)
29. [dist/editor/viewport.js](dist/editor/viewport.js) - Zoom/pan fallback (no-op when advanced controller is active)

### Key Global Variables

```javascript
window.__pdfFileBytes              // Current PDF buffer (Uint8Array)
window.__pdfDecrypt                 // Decryption state
window.__PDF_ENGINE_TRACE__         // Trace system
window.__pdfAppendDebug()           // Add to debug output
window.__PDF_IMAGE_DEBUG_OVERLAY__  // Image overlay flag
window.renderPage()                 // Main render function
window.renderPdfToImages()          // Node.js batch render
window.__pdfUtils                   // Shared utilities
window.__loadedFonts                // Font cache
```

### Module Responsibilities

| Module | Size | Responsibility |
|--------|------|----------------|
| [main-core-parse.js](dist/editor/main-core-parse.js) | ~1200 lines | Core parsing utilities and shared primitives |
| [main-core-explorer-chunk1.js](dist/editor/main-core-explorer-chunk1.js) | ~5 lines (data) | Explorer source chunk (stringified) |
| [main-core-explorer-chunk2.js](dist/editor/main-core-explorer-chunk2.js) | ~5 lines (data) | Explorer source chunk (stringified) |
| [main-core-explorer-chunk3.js](dist/editor/main-core-explorer-chunk3.js) | ~5 lines (data) | Explorer source chunk (stringified) |
| [main-core-explorer.js](dist/editor/main-core-explorer.js) | ~30 lines | Explorer chunk loader/evaluator |
| [main-core.js](dist/editor/main-core.js) | ~70 lines | Loader that stitches the split core pieces |
| [main-viewport-adv.js](dist/editor/main-viewport-adv.js) | ~700 lines | Advanced viewport/zoom/pan controller + render hooks |
| [font-preview.js](dist/editor/font-preview.js) | ~1100 lines | Font preview overlay, downloads, glyph preview |
| [main.js](dist/editor/main.js) | 48 lines | Legacy loader that stitches the split chunks |
| [text.js](dist/editor/text.js) | ~400 lines | Text orchestration + selection layer |
| [font-manager.js](dist/editor/font-manager.js) | ~1600 lines | Font decoding, glyph rendering, spacing logic |
| [operator-manager.js](dist/editor/operator-manager.js) | ~950 lines | PDF operator execution |
| [ttf.js](dist/editor/ttf.js) | ~400 lines | TrueType parser |
| [cff.js](dist/editor/cff.js) | ~1200 lines | CFF parser |
| [type1.js](dist/editor/type1.js) | ~840 lines | Type 1 parser |
| [images.js](dist/editor/images.js) | ~6050 lines | Image decoding (JPEG, CCITT, PNG, Flate) |
| [pdfanalyzer.js](dist/editor/pdfanalyzer.js) | ~2400 lines | XRef parsing, linearized PDF support |
| [vector.js](dist/editor/vector.js) | ~325 lines | Path drawing, graphics state |
| [utils.js](dist/editor/utils.js) | ~150 lines | Matrix math, array utils |

---

## Fix Strategy Decision Tree

```
Visual diff detected
│
├─ Colors wrong? (high pixel diff, mid SSIM)
│  └─ Strategy: fix_colorspace
│
├─ Text overlapping? (trace shows width=0)
│  └─ Strategy: adjust_spacing
│
├─ Missing characters? (tofu boxes)
│  ├─ Check trace for glyph_lookup_failed
│  ├─ Inspect font Encoding/CMap
│  └─ Strategies:
│     ├─ Glyph not in font → substitute_font
│     ├─ Mapping issue → fix_encoding
│     └─ Unicode broken → rebuild_toUnicode
│
├─ Missing images? (blank spaces)
│  ├─ Check trace for filter type
│  ├─ Inspect image XObject
│  └─ Strategies:
│     ├─ Unsupported filter (JBIG2/JPX) → reencode_images
│     ├─ Corrupted data → reencode_images
│     ├─ Bad parameters → simplify_filter_params
│     └─ Filter chain error → flatten_filter_chain
│
├─ Text misplaced? (wrong position/rotation)
│  └─ Strategy: fix_transform_matrix
│
└─ Subtle differences? (high SSIM, low pixel diff)
   └─ Check: transparency, blend modes, anti-aliasing
      └─ Strategy: fix_blend_mode or accept (may be rendering difference)
```

---

## Common Pitfalls for AI Agents

### ❌ Pitfall 1: Trusting Your Fix Without Testing
**Wrong:**
```
"I've adjusted the spacing calculation in font-manager.js. This should fix the overlapping text issue."
```

**Correct:**
```
"I've adjusted the spacing calculation in font-manager.js. Let me validate:
[runs external reference render]
[runs test render]
[compares with debug-toolkit-cli]
SSIM improved from 0.82 to 0.98. Pixel diff reduced from 5.2% to 0.3%.
See diff-before.png and diff-after.png for visual proof.
Fix verified."
```

### ❌ Pitfall 2: Modifying Core Rendering Logic Without Evidence
**Wrong:**
```javascript
// In dist/editor/font-manager.js
// "Fixed" glyph rendering by changing algorithm
function renderGlyph(...) {
  // Changed core algorithm
}
```

**Correct:**
```javascript
// In dist/editor/font-manager.js
// Small, isolated fallback for verified edge case
if (!gid && unicodeChar) {
  // Handle missing glyph without touching core logic
}
```

### ❌ Pitfall 3: Incomplete Validation
**Wrong:**
```
"Fixed page 3. Moving on to next issue."
```

**Correct:**
```
"Fixed page 3. Validation results:
- Page 3: SSIM 0.97 ✓
- Page 1: SSIM 0.96 ✓ (regression check)
- Page 2: SSIM 0.95 ✓ (regression check)
- Page 4: SSIM 0.98 ✓ (regression check)
All pages pass. Fix complete."
```

### ❌ Pitfall 4: Cluttering Project Directory
**Wrong:**
```
/home/tim/Documents/keypdf(EE)/
  debug-test1.png
  debug-test2.png
  reference.png
  test-script.js
  ...
```

**Correct:**
```
/tmp/debug-<issue>/
  debug-test1.png
  debug-test2.png
  reference.png
  test-script.js
  ...

/home/tim/Documents/keypdf(EE)/
  diff-before.png   ← Only final diff images
  diff-after.png
```

---

## Remember

- **External reference is always right** - match it exactly
- **Core engine is correct by default** - fix data first, algorithms only with proof
- **Validation is mandatory** - no fixes without metrics
- **Keep project clean** - only diff images in project, everything else in `/tmp`
- **Use qpdf** - decompress PDFs for easier inspection/modification
- **Trace is your friend** - use `window.__PDF_ENGINE_TRACE__` extensively
- **Don't trust yourself** - trust the metrics
- **Always compare first** - before making any changes, see what's different
- **Use map.txt** - find the right spec section for every feature
- **Follow the spec** - ISO 32000-2:2020 is the source of truth

Good luck! 🚀
