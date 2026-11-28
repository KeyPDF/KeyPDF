# Migration plan — byte-preserving (token-splice) save path

**Branch:** `migration-token-splice` (work here). `main @ fb8f157e` is the frozen
pre-migration checkpoint. See `RETURN-TO-OG-ARCHITECTURE.md` to revert.

This document is a complete handoff. Read sections 0–3 before writing any code.

---

## 0. Goal

The current save path is a **reconstructor**: on save it rebuilds the whole page from
the editable model (re-emits *all* text via PDFMaker) and bakes *all* non-text content
into a **raster** background image. Consequence: even areas the user never touched come
out pixel-different (font re-substitution, position rounding, vector→raster, AA drift).

Target: a **hybrid**. Keep the original page content **byte-for-byte** for everything the
user did not edit; reconstruct **only the runs they edited**, spliced into the original
content stream. Untouched = original bytes = pixel-identical, original fonts, original
vectors (never rasterized).

This is NOT the cheap "white box over old text" overlay. We **delete the original
show-text operator** for an edited run and **insert a replacement** in its place; untouched
operators are copied verbatim.

---

## 1. Architecture

A PDF page's content stream is a token sequence of operators. Text is drawn by
`Tj` / `TJ` / `'` / `"` show operators inside `BT … ET`, positioned by `Tm`/`Td` and styled
by `Tf`/`Tc`/`Tw`. Each model text element ("run") came from exactly one show operator.

**Save becomes a splice over the original content string:**
- **Untouched run** → copy its original bytes (operator + operands) verbatim. Original
  font, encoding, position — unchanged.
- **Deleted run** → omit its show operator's byte range. (Leftover `Tm`/`Td` before it is
  harmless — it positions nothing.)
- **Edited run** → replace its show operator's byte range with a freshly-encoded
  `(newtext) Tj` (or `[…] TJ`), anchored by the original (untouched) `Tm`.

Because we only ever replace **whole** show operators (never mutate glyphs inside a `TJ`),
the three classic patcher bugs cannot happen:
- no BT/ET/q/Q imbalance → no "page flips";
- we never touch neighbors' operators/shared `Tm/Tc/Tw` → "other words" can't move;
- we only **encode** new text for edited runs (never decode-and-re-encode the original) →
  the encoding nightmare is confined to characters the user actually typed.

**Background/vectors/images:** stay as their **original operators/objects**. Never
rasterized. This is what fixes the untouched-pixel problem for free.

---

## 2. What's already done — slice #1 (committed `c31b5cd4`)

`tokenize(input, rawBytes, withOffsets)` in **`dist/editor/text/font-manager.js`** (~line 795).

- New opt-in 3rd arg `withOffsets`. When truthy, the JS tokenizer stamps every token with
  `{ start, end }` — byte offsets into `src` such that `src.slice(start, end)` is exactly
  that token's source text. `src` is `bytesToLatin1(rawBytes)` when `rawBytes` is given,
  else `input`. (latin1 ⇒ offsets are byte offsets.)
- The **WASM** tokenizer path is skipped when `withOffsets` is set (it can't report
  offsets). Without `withOffsets`, behavior is **byte-identical to before** (all existing
  2-arg callers unaffected).
- Implementation: a module-scope `tokStart` is set to the cursor at each token's first
  byte; a `pushTok(tok, endOverride)` helper stamps `start=tokStart`, `end=endOverride ?? i`.
  `endOverride` is used for arrays (`parsed.nextIndex`) and inline images (`endIdx+3`) where
  the cursor advances after the push.

**Verified** (node harness, openinsider page 1): 48573/48573 tokens offset-correct,
monotonic (non-overlapping), all 1032 `Tj/TJ` operators slice exactly to `"Tj"/"TJ"`.
Example: content bytes `[86083..86120)` = `(…)\nTj` — a run's full show op.

---

## 3. Key facts & gotchas (discovered this session — do not re-derive)

1. **Per-page content is already decompressed and cached, image-free.**
   `dist/editor/core/main-pages-content.js` builds `obj._pageContentCache = { content,
   contentBytes }` per page object (~line 569–694). `content` is the page's operator stream
   (a latin1 string); images/fonts are **separate XObject objects**, NOT in it. So
   tokenizing/splicing content never decompresses images. **Peak RAM = one page's operator
   stream (KB–few MB), independent of total PDF size.**
2. **Never bulk-decompress. Never `--decode-level=all`.** That would inflate images → OOM in
   the browser. qpdf (`dist/editor/qpdf/*`, `window.__qpdfStructure`) is for repair/structure
   /merge only; it is **not** in this path. Offsets index into the already-decompressed
   per-page `content`. qpdf has no generic `--qdf` entry point exposed (only `decrypt_pdf`,
   `repair_pdf`, etc.); do not add a normalization pass unless a specific PDF's content
   stream uses a filter the JS inflate can't handle (rare, and still per-page/small).
3. **Coordinate spaces.** Text fragment `x/y` and the content's positions are in the same
   page space (parser tracks CTM). Horizontal `x` is not y-flipped; only `y` is. (This
   bit several earlier fixes — clips, save Y.)
4. **`/Contents` may be an array** of streams; the parser concatenates them into one
   `content`. Treat the concatenation as one logical stream: offsets index into it, splice
   it, and write back **one** replacement content stream. `NativePDFWriter` already replaces
   `/Contents` with a single new stream (see save path below), so this is fine.
5. **Form XObjects.** Text can be drawn inside a Form XObject's *own* stream (`/Fm0 Do` on
   the page). `pdf-to-maker` recurses into these (`addXObjectToModel`). Such a run's bytes
   are in the XObject object's stream, **not** the page content. The byte-range map MUST
   record *which stream* (a stream id), not just an offset. On save, splice the correct
   stream. (For a first version you may skip XObject-text runs — fall back to today's
   reconstruct for pages that have them — but the map should still tag them so you know.)
6. **Save path today** (the thing you're changing):
   `json-page-editor.js generatePatchedPdf` (~7352) → `editedPage()` (~7221, builds the
   model: text elements + **one baked background image**) → `PDFGenerator.createPageContent`
   (`pdfmaker.js` ~644) → `addTextToStream` per element (~740) → `NativePDFWriter` patches
   the page's `/Contents` to the new stream. **This whole-page rebuild is what we replace.**
7. **Parse → element provenance.** `pdf-to-maker.js` walks tokens; `Tj`(~321) / `TJ`(~353) /
   `'`/`"`(~471) build a fragment via `buildTextFragment`, pushed to `textFragments`
   (3 sites, currently stamped with `fragment.clip`). `flushTextFragmentsToPDFMaker` (~757)
   groups fragments into runs and calls `addTextToPDFMaker` (~1353), which creates the model
   element and copies fields (`sourceAdvanceWidth`, `sourceEncoding`, `sourceClipLeft/Right`,
   …). **This is the chain that must carry the new byte range through to the element.**
8. **Encoding for re-emit is already captured.** `textState.sourceEncoding`
   (`{ mode:'cid', bytesPerChar, unicodeToCodeMap }`) and `sourcePdfFontMetrics` are on each
   element. Edited-run re-encoding reuses these; the export subset path
   (`elementsWithExportFonts`, `__exportFontSubsets`) already embeds subsets for new glyphs.

---

## 4. Slice #2 — build the run→byte-range map

**Objective:** every model text element carries the byte range of the show operation that
produced it: `element.__src = { stream: <id>, opStart, opEnd, operandStart }` where
`content.slice(operandStart, opEnd)` is the run's `(…)\nTj` (or `[…]\nTJ`).

**Steps:**
1. In `pdf-to-maker.js`, find where the content is tokenized (the parse entry that produces
   the token array it iterates — search for `window.tokenize(` / `tokenize(`). Pass
   `withOffsets = true`. (If it uses cached viewer tokens, tokenize a fresh offset-aware copy
   for the edit path; do not disturb the viewer's cached tokens.)
2. In the operator loop, track `operandStart`: when the operand stack is empty and the first
   operand token of a new operation arrives, remember its `.start`. (Simplest: record the
   `.start` of each token pushed onto `operands`; the first one since the last operator is
   `operandStart`.)
3. In the `Tj`/`TJ`/`'`/`"` handlers, after building the fragment, set
   `fragment.__src = { stream: currentStreamId, operandStart, opStart: <operatorToken.start>,
   opEnd: <operatorToken.end> }`. You need the operator token object — make the loop carry
   the current token (not just `op` string) so you can read its `start/end`.
   - `currentStreamId`: `'page'` for the page content; for Form XObject recursion
     (`addXObjectToModel`), pass a stable id (the XObject object number or name) so the
     range is attributed to the right stream.
4. Thread `__src` through `flushTextFragmentsToPDFMaker` → `addTextToPDFMaker`:
   - A *run* may merge several same-cell fragments. For the map, keep the run's `__src` as
     the **span covering all its fragments** in the same stream: `operandStart = min`,
     `opEnd = max`. (For the common case — one fragment per run — it's just that fragment's
     span.) If a run merges fragments from *different* operators, store the **list** of
     ranges, or mark the run `__srcMulti = true` (treated as "must reconstruct" later).
   - In `addTextToPDFMaker`, copy `textState.__src` onto `element.__src` (mirror how
     `sourceClipLeft/Right` are copied).
5. Stash the source string on the page model so save can slice it:
   `this.pdfMaker.currentPage.__sourceContent = content` (and per-XObject streams in a
   `__sourceStreams` map keyed by stream id). Thread to `state.model.page` so it survives to
   save (`editedPage`).

**Verification (node, zero save-path risk):** drive the real edit pipeline headlessly
(puppeteer, pattern in section 8): enter edit mode on openinsider page 1, then for every
`state.model.page.elements` text element assert:
- `element.__src` exists with finite `operandStart < opEnd`;
- `page.__sourceContent.slice(operandStart, opEnd)` re-tokenizes (with `withOffsets`) to a
  token sequence ending in a `Tj`/`TJ`/`'`/`"` operator;
- the decoded text of that operand equals the element's original text (before any edit).
Target: 100% of non-XObject text elements mapped; report count of XObject-text elements
(allowed to be unmapped in v1).

Commit as "migration slice 2: run→byte-range map".

---

## 5. Slice #3 — splice on save (the fidelity win)

**Objective:** produce the new page content stream by splicing the original, replacing only
edited/deleted runs.

**Where:** add a new save mode alongside `editedPage`/`createPageContent`. Do **not** delete
the reconstructor — keep it as the fallback (pages with unsupported features route to it).

**Algorithm (per edited page):**
1. Start from `page.__sourceContent` (original bytes of the page content stream).
2. Collect "edits" from the model: for each text element compare to its original
   (`element.__src` + a stored original text/encoding) →
   - unchanged → no-op;
   - text changed → an edit at `[operandStart, opEnd)` with replacement bytes;
   - omitted (`__jsonOmitted`) → a deletion of `[operandStart, opEnd)` (or
     `[opStart_of_its_BT?, opEnd)` — simplest is just the operand+operator range);
   - newly added element (no `__src`) → an insertion (append a fresh `BT … Tm … (text) Tj
     ET` block; position from `element.x/y`).
3. Sort edits by `operandStart` descending and apply by string splice (descending so earlier
   offsets stay valid). Everything between edits is copied verbatim.
4. Build replacement bytes for an edited run: re-encode the new text using the element's
   `sourceEncoding` (CID → hex `<…>`, simple → `(…)` with escaping) and emit
   `'<hex> Tj'` / `'(lit) Tj'`. Keep it as a `Tj` even if the original was `TJ` (you're
   replacing the whole op; a single `Tj` at the original `Tm` is fine and drops the original
   per-glyph kerning, which is acceptable for an edited run — or rebuild a `TJ` if you want
   to preserve intra-run spacing).
5. Recompress the spliced content stream (Flate) and write it back via `NativePDFWriter`
   exactly like `generatePatchedPdf` does today — but the new stream is the **splice**, not a
   PDFMaker rebuild. **Do not** add the baked background image; the original vector/image
   operators are still in the spliced content and the original XObjects are untouched.
6. **Fonts:** untouched runs reference original font resources (still present — you didn't
   remove them). Edited runs: if every new glyph exists in the original font's subset, reuse
   it; otherwise embed a supplementary font for that run (reuse `elementsWithExportFonts` /
   `__exportFontSubsets`) and emit a `Tf` for it inside the replacement (wrap the replacement
   in `q … Tf … Q` or set/restore font so you don't disturb following runs).

**Verification:** the real test of the whole migration. Headlessly:
- (a) **No-edit save**: enter edit mode, save immediately, render saved page vs the original
  viewer render → expect **near-zero** pixel diff (only Flate-repacking, no content change).
  This is the headline metric — today it's several % from AA/raster; target ≈0.
- (b) **One-word edit**: change a single cell, save, render → only that cell's pixels differ;
  every other pixel identical to the original.
- (c) Round-trip the saved PDF through `qpdf --check` (or the WASM `repair`/`parseStructure`)
  → valid, no warnings.

Commit as "migration slice 3: splice-on-save (fidelity)".

---

## 6. Slice #4+ — edit operations & reflow

- **Same-width text edit** (replace chars): dirty unit = the single run. Done by slice #3.
- **Width-changing edit / reflow within a line**: re-emit the affected **line's** runs fresh
  (cover none — you removed the originals), positioned from the model; other lines stay
  original bytes. Bound the dirty unit to the paragraph, never the page.
- **New glyphs outside subset**: supplementary font embed per edited run (section 5.6).
- **Delete run**: section 5 step 2. Verify the surrounding `Tm/Td` left behind is inert.

---

## 7. Hard cases — explicit handling

| Case | Handling in v1 |
|------|----------------|
| Text inside Form XObject (`Do`) | Tag run `__src.stream = <xobj id>`; splice that stream. If not implemented yet, route the page to the **reconstructor fallback**. |
| `/Contents` as array | Concatenated into one `content`; splice the concatenation; write one stream. Already handled by NativePDFWriter. |
| New glyph not in original subset | Supplementary subset embed for that run. |
| Type3 / vertical / exotic encoding run, when **edited** | Reconstructor fallback for that run/page. |
| Encrypted PDF | Decrypt via existing `decryptPdf` first (already in pipeline), then splice the decrypted content. |
| OCR / scanned pages | Out of scope for splice (no source text runs); keep current OCR path. |

**Routing rule:** a page is splice-eligible only if every *edited* run maps cleanly
(`__src` present, encoding supported). Otherwise fall back to `editedPage`/`createPageContent`
for that page. Unedited pages are never rewritten at all.

---

## 8. Verification methodology (reuse for every slice)

- **Node-only logic tests** where possible (like slice #1): load the module in a `vm`
  sandbox with a `window`/`document` shim, call the function, assert. Keeps tokenizer/splice
  logic provable without a browser.
- **Headless pipeline probe** (for model/save behavior): puppeteer, run from the **repo dir**
  (puppeteer is in repo `node_modules`, not `/tmp`). Pattern:
  ```js
  await page.goto('http://localhost:8000/');           // dev server (no_cache_server) must be up — do not restart it
  await page.waitForFunction(()=>typeof window.__pdfLoadBytes==='function');
  await page.evaluate(b64 => window.__pdfLoadBytes(toBytes(b64),'x.pdf'), pdfB64);
  await page.evaluate(async () => { window.__currentPageIndex=0; await window.__pdfJsonPageEditor.enter(); });
  const out = await page.evaluate(() => window.__pdfJsonPageEditor.state.model.page.elements.map(e=>({...})));
  ```
  `window.__pdfJsonPageEditor.state` exposes the live model. `generatePdf()` triggers save.
- **Pixel comparison**: render original-viewer vs saved-PDF-reopened; compare with the
  existing harness style (`edit-compare.py` renders before/after; adapt to render the *saved*
  file). The headline metric is the **no-edit save diff → ≈0**.
- Test PDFs:
  - `/home/tim/Downloads/openinsider_100k_5years_clean - …-extracted.pdf` — dense ruled
    table, mixed alignment, per-cell clips.
  - **`/home/tim/Documents/pdf tools/issues to fix/works/may2025.pdf`** — the canonical
    encoding-fidelity bar. It embeds **custom-encoded TrueType subsets**
    (`HOEPAP+Arial` with a `/Differences` encoding) + a Symbol Type1. Under the current
    reconstructor, editing a **single character** produces three failures (all of which
    the migration must eliminate):
    1. **Encoding break** — text re-embedded as CID/Identity-H subsets *missing most
       glyphs*, so most letters render as □ ("PDF Bookmark Sample" → "□□□ □□□K□□□K …").
    2. **Invalid content** — `pdftoppm`/poppler reports `Arg #0 to 'TJ' is wrong type
       (string)`: the writer emitted `(text) TJ` instead of `[…] TJ`. (Not from
       `showTextArray`, which always brackets — a separate reconstructor path; moot once
       untouched runs keep original bytes.)
    3. **Font substitution** — base-14 `Helvetica`/`Helvetica-Bold`/`Times-Roman` appear in
       the output though they were never in the original.
    **Acceptance:** edit one character on a page of `may2025.pdf`, save, and: no □ anywhere,
    `qpdf --check` and `pdftoppm` clean (no TJ error), no Helvetica/Times in the font list,
    and every glyph outside the edited run pixel-identical to the original (original
    `HOEPAP+Arial` subset preserved verbatim). The original (good) and a current broken save
    are at `/tmp/og_page-1.png` vs `/tmp/ed_page-1.png` for reference.

---

## 9. Safety / restore

- All work on `migration-token-splice`. Commit each slice with a clear message.
- `main @ fb8f157e` and `keypdf-backup-pre-migration-20260627-1205.zip` are the restore
  points (`RETURN-TO-OG-ARCHITECTURE.md`).
- **Never delete the reconstructor.** It is the fallback for non-splice-eligible pages and
  the escape hatch if splice misbehaves. The migration is *additive*: a new save path chosen
  per-page, with the old one always available.
- Do not `git clean -fd` (removes untracked vendored tesseract binaries).

---

## 10. File / function index

| What | File | Symbol |
|------|------|--------|
| Offset tokenizer (done) | `dist/editor/text/font-manager.js` | `tokenize(input, rawBytes, withOffsets)`, `pushTok` |
| Per-page decompressed content | `dist/editor/core/main-pages-content.js` | `_pageContentCache.{content,contentBytes}` |
| Content parse → fragments | `dist/editor/pdf/pdf-to-maker.js` | operator loop `Tj`/`TJ`/`'`/`"`, `buildTextFragment`, `textFragments` |
| Fragments → runs → elements | `dist/editor/pdf/pdf-to-maker.js` | `flushTextFragmentsToPDFMaker`, `addTextToPDFMaker` |
| Form XObject recursion | `dist/editor/pdf/pdf-to-maker.js` | `addXObjectToModel`, `addFormXObjectToModel` |
| Live model | `dist/editor/edit/json-page-editor.js` | `state.model.page.elements`, `window.__pdfJsonPageEditor.state` |
| Save orchestration | `dist/editor/edit/json-page-editor.js` | `generatePatchedPdf`, `editedPage` |
| Reconstructor content build (fallback) | `dist/editor/pdf/pdfmaker.js` | `createPageContent`, `addTextToStream` |
| Page /Contents patch + incremental write | `dist/editor/pdf/pdf-native-writer.js` | `NativePDFWriter`, `build()` |
| qpdf (repair/structure only) | `dist/editor/qpdf/qpdf-structure.js` | `window.__qpdfStructure` |
| Encoding/subset for re-emit | `dist/editor/edit/json-page-editor.js` | `elementsWithExportFonts`, `__exportFontSubsets` |

---

## Definition of done

A user edits one cell on the openinsider page, saves, and: that cell shows the new text;
**every other pixel on the page is byte-for-byte identical to the original**; the file passes
`qpdf --check`; and a save with **no** edits produces a ≈0 pixel diff vs the original. Pages
with unsupported features still save correctly via the unchanged reconstructor fallback.
