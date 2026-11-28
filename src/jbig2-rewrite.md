# JBIG2 decoder — reference, design, and clean-room rewrite plan

This documents the JBIG2 image decoder used by KeyPDF's PDF image pipeline, and
the plan to replace the current `dist/editor/images/jbig2.js` (a minified,
pdf.js-derived module with its licence header stripped) with a clean-room
implementation KeyPDF owns outright — the same treatment CCITT already got
(`[[ccitt-rewrite]]`: our own T.4/T.6 decoder, verified byte-for-byte vs poppler).

> Status: **M6 — ALL T.88 REGION TYPES IMPLEMENTED (refinement + MMR halftone
> added).** Every JBIG2 feature now has a code path; nothing returns `null` for a
> whole feature class any more (only rare sub-cases — Huffman+refinement,
> multi-instance aggregates — still `_incomplete`). What is / is NOT byte-verified
> vs `jbig2dec 0.20`:
>
> **Byte-identical vs jbig2dec (unchanged, M2–M5):** generic (arith 4 templates +
> TPGDON, and MMR via CCITT), symbol dict + text region (arith AND Huffman),
> custom Huffman tables, pattern dict + halftone (arith graycode).
>
> **NEW in M6 — implemented + ROUND-TRIP verified, but only PARTIALLY jbig2dec-
> byte-verified (honest):**
> - **Generic refinement region** (types 40/42/43, §6.3), GRTEMPLATE 0/1 + TPGRON:
>   `decodeRefinement()` + a matched test encoder round-trip every fixture
>   (`src/node/jbig2-refine-test.mjs`). jbig2dec decodes our **uniform** refinement
>   regions byte-identically (asserted, MATCH). It DIVERGES on non-uniform data
>   because the arithmetic-coding CONTEXT pixel *order* jbig2dec uses for the two
>   refinement templates could not be reproduced: it needs the T.88 §6.3.5.3
>   template *figures* (not in the prose available), and the clean-room rule
>   forbids reading jbig2dec/pdf.js source. Extensive oracle search (H=1/H=2
>   decomposition, hill-climb, subset/permutation) failed to recover jbig2dec's
>   exact template — recorded here so nobody re-litigates it blind. **Refinement
>   context order = implemented-from-spec, jbig2dec-UNVERIFIED for non-uniform.**
> - **Symbol-dict refinement/aggregate** (SDREFAGG=1, §6.5.8, REFAGGNINST=1) and
>   **text-region per-instance refinement** (SBREFINE=1, the RI bit, §6.4.11) both
>   wired onto `decodeRefinement`; OUR round-trip verified (dict refinement + RI=0
>   placement + RI=1 actual per-instance refinement). Same jbig2dec caveat as the
>   refinement core. Multi-instance aggregates (REFAGGNINST>1) → `_incomplete`.
> - **MMR-coded halftone graycode planes** (§C.5 / §6.6.5.2): each grayscale
>   bitplane is now decoded as its OWN T.6 image terminated by EOFB, via
>   `decodeMMRPlanes()` — one continuous `BitReader` across planes, per-plane T.6
>   state reset, EOFB consumed between planes. **VERIFIED byte-identical to the
>   poppler-verified CCITT/T.6 decoder** (single-image + multi-plane round-trip,
>   and a from-scratch T.6 *encoder* `encodeT6` proven against that decoder). The
>   full MMR-halftone file round-trips in our decoder. jbig2dec's MMR-halftone
>   plane/EOFB convention differs from ours (uniform cells match, others do not),
>   so it is **round-trip-correct but jbig2dec-byte-UNVERIFIED**. The prior
>   "stacked single image" hack is gone.
>
> Tests: `src/node/jbig2-refine-test.mjs` (refinement round-trip both templates ±
> TPGRON; uniform-region jbig2dec MATCH; T.6 encoder vs CCITT; multi-plane MMR;
> full MMR-halftone round-trip; SDREFAGG dict + SBREFINE RI=0/RI=1). Regression:
> M2–M5 tests (mq/generic/symtext/huffman/halftone) still byte-identical vs
> jbig2dec; MMR generic still byte-identical; `window.Jbig2Image` still constructs
> + decodes the arith fixture headless on :8000 (verified via chromium/puppeteer).
>
> ---
>
> Earlier M5 record (byte-identical vs `jbig2dec 0.20`) retained for history:
> - **Standard Huffman tables** (Annex B, Tables B.1–B.15) — transcribed spec data;
>   canonical prefix-code assignment (B.3 algorithm) sanity-checked vs Annex B.
> - **Custom Huffman tables** (segment type 53, §7.4.13 + B.2) — round-tripped, and
>   proven end-to-end by driving a symbol dict's DW selector off a type-53 table.
> - **Huffman symbol dictionary** (§6.5, SDHUFF=1): IADH/IADW deltas + per-height-
>   class collective bitmap (uncompressed or MMR), sliced into symbols.
> - **Huffman text region** (§6.4, SBHUFF=1): runcode-built symbol-ID table (§6.4.9)
>   + FS/DS/DT tables; strip decode mirrors the arith path.
> - **Pattern dictionary** (type 16, §6.7) + **halftone region** (type 20/22/23,
>   §6.6): grayscale bitplanes (Gray-code combined, §C.5) index pattern-dict
>   patterns placed via the HGX/HGY + HRX/HRY grid vectors.
>
> Tests: `src/node/jbig2-huffman-test.mjs` (std-table sanity, Huffman symdict+text,
> custom table round-trip + in-symdict, all vs jbig2dec) and `jbig2-halftone-test.mjs`
> (pattern-dict+halftone, square hand-reference + non-square 5-level vs jbig2dec).
> Fixtures are synthesised by our own encoders (`encodeHuffmanSymbolTextJbig2`,
> `encodeHalftoneJbig2`, `encodeCustomHuffTable`). Regression: M2/M3/M4 tests
> (`jbig2-generic-test`, `jbig2-symtext-test`, MQ) still pass; MMR still
> byte-identical vs jbig2dec; `window.Jbig2Image` still constructs + decodes arith
> fixtures headless on :8000.
>
> **Still `_incomplete` (rare sub-cases only, never wrong pixels):** Huffman-coded
> refinement (SDHUFF+SDREFAGG / SBHUFF+SBREFINE) and multi-instance text-region
> aggregates (REFAGGNINST>1). Everything else has a working code path as of M6.
>
> Status: **M0 scaffold + M1 core landed.** `dist/editor/images/jbig2-decoder.js`
> exists with the exact API contract (§1), the MQ arithmetic **decoder** (Annex E,
> chigh/clow convention — matches the published DECODE/BYTEIN/EXCHANGE flowcharts
> line-for-line), the arithmetic-integer decoders (IAx/IAID), and a test-only MQ
> **encoder** for fixture generation. Namespaced as `globalThis.__jbig2New` so it
> never collides with the live old decoder. Region decoders (M2+) still stubbed;
> `images.js` keeps using the old `jbig2.js`.
>
> **Round-trip harness** (`src/node/jbig2-mq-test.mjs`): **400/400 random trials +
> all edge cases pass** ✓. The earlier ~2.5% carry-into-stuffed-byte failures were
> an encoder bug: in the byte-out carry branch, when the carried byte becomes
> 0xFF, the consumed carry bit (C bit 27) must be cleared (`C &= 0x7FFFFFF`)
> before extracting the stuffed byte — otherwise it leaks into the stuffed byte's
> high bit (the `0xFF 0x84` sequence). Fixed. The MQ decoder + encoder + integer
> decoders are now a matched, verified pair. Next: use the encoder to synthesise
> generic-region fixtures, cross-check with `jbig2dec 0.20`, and build the region
> decoders (M2+).
>
> The old decoder stays wired in and active until the new one passes §5
> verification; only swapped at M6.

---

## 1. Where it plugs in (the contract the rewrite MUST match)

JBIG2 appears in PDFs as an image XObject with `/Filter /JBIG2Decode`. The
per-image stream is a **headerless** sequence of JBIG2 *segments*; shared tables
(symbol dictionaries etc.) live in a separate `/JBIG2Globals` stream referenced
from `/DecodeParms`.

The image pipeline (`dist/editor/images/images.js`, `decode-jbig2` stage
~8142) consumes a global `Jbig2Image` class:

```js
const dec = new Jbig2Image();
// PDF path: globals + page data as separate chunks (the "embedded stream"
// organisation — NO file header). This is the primary path.
const bitmap = dec.parseChunks([
  { data: globalsBytes, start: 0, end: globalsBytes.length },   // optional
  { data: pageBytes,    start: 0, end: pageBytes.length },
]);
// Fallback path: a full JBIG2 *file* (with the 8-byte file header + flags).
const bitmap2 = dec.parse(fullFileBytes);
const w = dec.width, h = dec.height;
```

**Return value:** the page bitmap **packed 1 bit per pixel**, rows padded to a
whole byte, **bit set (1) = black**. `images.js` expands it to 8-bit gray
(`1 → 0x00`, `0 → 0xFF`) — see images.js ~8195. `dec.width`/`dec.height` are the
page dimensions in pixels.

Globals to expose (classic-script, same as today): `globalThis.Jbig2Image`
(the class) and, best-effort, `globalThis.jb2Image` (a File→Image helper — used
by nothing in the app; can be dropped or kept minimal).

Anything the rewrite returns that differs from this packing silently corrupts
every scanned JBIG2 page, so **conformance to this contract is milestone 0.**

---

## 2. JBIG2 format primer (ITU-T T.88)

### 2.1 Segment structure
A JBIG2 file/stream is a list of **segments**. Each segment has a header:

| Field | Size | Meaning |
|---|---|---|
| Segment number | 4 | unique id |
| Flags | 1 | bit0-5 = **type**; bit6 = page-assoc size (4 vs 1 byte); bit7 = deferred-non-retain |
| Referred-to count + retention flags | 1 or 5+ | how many prior segments this one references (short form ≤4, long form for more) |
| Referred-to segment numbers | 1/2/4 bytes each | ids of referenced segments (width depends on this segment's number) |
| Page association | 1 or 4 | which page this segment belongs to |
| Data length | 4 | segment data byte count (0xFFFFFFFF = unknown, only for immediate generic regions — length must be searched) |

The segment **data** follows (contiguously in a file; in the PDF "embedded"
organisation, all headers can precede all data — "random access" — flagged in
the file header, but for per-image streams it's normally sequential).

### 2.2 Segment types (T.88 §7.3) — what we must handle
| # | Type | Priority |
|---|---|---|
| 0 | Symbol dictionary | **HIGH** (scanned text) |
| 4/6/7 | Intermediate / Immediate / Immediate-lossless **text region** | **HIGH** |
| 16 | Pattern dictionary | med (halftone) |
| 20/22/23 | Halftone region | med |
| 36/38/39 | Generic region | **HIGH** (non-text, masks) |
| 40/42/43 | Generic **refinement** region | low |
| 48 | Page information | **HIGH** (page size, default pixel, combine op) |
| 49 | End of page | trivial |
| 50 | End of stripe | trivial |
| 51 | End of file | trivial |
| 52 | Profiles | ignore |
| 53 | Tables (custom Huffman) | low (only huffman-coded streams) |
| 62 | Extension | ignore |

Real scanner output is overwhelmingly **symbol dictionary + text region** (the
whole reason JBIG2 beats G4: repeated glyphs coded once) plus **generic region**
for the rest, all **arithmetic-coded** (Huffman-coded JBIG2 is rare). So the
critical path is: page info → symbol dict → text region → generic region, MQ
arithmetic coder, done. Huffman + halftone + refinement are lower priority but
needed for full conformance.

### 2.3 The MQ arithmetic decoder (T.88 Annex E, == JPEG2000 / JBIG)
A binary arithmetic decoder driven by a 47-entry **Qe probability-estimation
state table**. Per context: an index + MPS bit. Operations `DECODE`, `BYTEIN`,
`RENORMD`. This is the beating heart — every region's pixels/symbols come from
it. It has a **published test sequence** (T.82/T.88) we can unit-test against
without any real JBIG2 file (see §5.1).

### 2.4 Generic region decoding (T.88 §6.2)
Bilevel bitmap coded either by **MMR** (== CCITT T.6 / Group 4 — we already own
that in ccitt.js) or by the **arithmetic** coder with one of 4 **templates**
(GBTEMPLATE 0-3) and adaptive template pixels (AT). Optional **TPGDON**
(typical-prediction) row-skip. Template 0 has a hot inner loop worth optimising.

### 2.5 Symbol dictionary (§6.5) + text region (§6.4)
- **Symbol dictionary**: decodes a set of small bilevel symbol bitmaps (glyphs),
  each via generic-region or refinement decoding, with height-class grouping.
  Can import symbols from referenced dictionaries. Arithmetic-integer decoders
  IADH/IADW/IAEX/IAAI + IAID drive it.
- **Text region**: places symbol instances onto the region bitmap at
  arithmetic-decoded (IADT/IAFS/IADS/IAIT + symbol-ID) strip/S/T coordinates,
  with a combine operator, optional per-instance refinement.

Both have a Huffman variant (custom or standard tables) — deferred.

### 2.6 Pattern dict (§6.7) + halftone (§6.6), refinement (§6.3)
Halftone = a grid of greyscale values indexing a pattern dictionary; used for
scanned photos. Refinement = re-code a bitmap against a reference (used for
lossy→lossless and per-symbol refinement). Both lower priority.

### 2.7 Page composition
Page-info segment gives width/height (height may be 0xFFFFFFFF "unknown",
resolved by end-of-stripe), default pixel value, and a default combination
operator (OR/AND/XOR/XNOR/REPLACE). Each region segment draws its bitmap onto the
page buffer at its (x,y) with its combine op.

---

## 3. Target architecture (the new file)

`dist/editor/images/jbig2-decoder.js` — a single classic-script IIFE, no
dependencies except the CCITT decoder we already own (for MMR generic regions,
via `globalThis.CCITTFaxDecoder`, exactly like the old code did). Internal shape:

```
Reader            byte/bit reader over a segment's data slice
MQDecoder         Annex E arithmetic decoder (+ Qe table)
ArithIntCtx       IAx integer decoders (IADH/IADW/IAEX/IAAI/IADT/…) + IAID
decodeGeneric()   §6.2 templates 0-3 (+ MMR via CCITT) + TPGDON
decodeRefinement()§6.3
decodeSymbolDict()§6.5  -> Symbol[] (bitmaps)
decodeTextRegion()§6.4  -> region bitmap
decodePatternDict()/decodeHalftone()  §6.6/6.7
HuffmanTable      §Annex B standard tables + custom (type-53) — later
parseSegmentHeader() / parseSegments()   §7
SegmentVisitor    dispatch by type, accumulate symbol dicts/patterns, compose page
Jbig2Image        public class: parse(fileBytes) / parseChunks(chunks),
                  sets .width/.height, returns packed 1bpp (bit=black)
```

Clean-room rule: written from ITU-T T.88 (and the JBIG spec for the MQ coder),
NOT transliterated from pdf.js. Structural similarity is unavoidable (the spec
dictates the algorithm) but no copied identifiers/comments/code.

---

## 4. What PDFs actually use — rewrite priority

1. **MQ decoder** (everything needs it) + **page info** + **generic region
   (arith, templates 0-3, TPGDON)** → covers generic-region-only JBIG2 and is
   the substrate for the rest.
2. **Symbol dictionary + text region (arith)** → covers the ~90% case (scanned
   text). After this, most real-world JBIG2 PDFs render.
3. **MMR** paths (generic + symbol via CCITT), **refinement**, **pattern dict +
   halftone** → full generic/photo conformance.
4. **Huffman-coded** JBIG2 + **custom tables (type 53)** → rare; last.

---

## 5. Verification strategy (no rewrite lands unverified)

Three independent oracles, strongest first:

### 5.1 MQ-decoder unit test — the published test sequence
T.82/T.88 give a canonical arithmetic test input and the exact decoded bit
sequence. Implement `MQDecoder`, feed the test input, assert the output bits.
This validates the hardest, most bug-prone core **before any JBIG2 file exists**.

### 5.2 `jbig2dec` reference (installed: `jbig2dec 0.20`)
The C reference decoder poppler/ghostscript use. For any `.jbig2`/embedded
stream, `jbig2dec -o out.pbm stream.jbig2` gives the golden bitmap. Compare our
packed output (after unpacking to PBM) byte-for-byte.

### 5.3 Old JS decoder as oracle (`jbig2.js`, still active)
Decode the same fixture with both old and new in the browser; assert identical
`width/height` and packed bytes. Fast in-repo regression check (matches the
CCITT rewrite's `[[jbig2-globals-blank-scan]]`-style probes).

### Fixture acquisition (the current gate)
No JBIG2 PDF is on disk and no encoder (`jbig2enc`) is installed. Options, in
order of preference:
- install/build `jbig2enc` (leptonica) → encode PNGs to `.jbig2` (both generic
  and symbol/text modes) → known-good fixtures decodable by jbig2dec + old JS;
- hand-craft minimal segment streams (page-info + a tiny arith generic region)
  using our own MQ *encoder* helper (small, spec Annex E) and confirm jbig2dec
  accepts them;
- obtain a real scanned JBIG2 PDF and extract the stream + globals
  (`/JBIG2Globals`), as `probe_jbig2_*.mjs` did with `/tmp/jb2-*.bin`.

Probes live in `src/_probes/probe_jbig2_direct.mjs` (uses `.parse` + file
header) and `probe_jbig2_chunks.mjs` (uses `.parseChunks`).

---

## 6. Milestones

- **M0 — contract + scaffold:** new file exposes `Jbig2Image` with the exact
  API/packing of §1; segment header parser (§7); page composition skeleton.
- **M1 — MQ core:** `MQDecoder` + `ArithIntCtx`, green against the §5.1 test
  vector.
- **M2 — generic region (arith, T0-3, TPGDON):** generic-only JBIG2 renders;
  verified vs jbig2dec + old JS.
- **M3 — symbol dict + text region (arith):** scanned-text JBIG2 renders
  (~90% of real files); verified.
- **M4 — MMR paths:** generic region via ccitt.js (T.6). ✓ Refinement (§6.3) still
  deferred (rare; sets `_incomplete`).
- **M5 — pattern dict + halftone; Huffman + custom tables:** ✓ DONE, verified vs
  jbig2dec. Only remaining gaps to full conformance: refinement regions and
  MMR-coded halftone graycode planes.
- **M6 — swap in:** replace `jbig2.js` with `jbig2-decoder.js` in the shells,
  delete the pdf.js-derived file, bundle it (classic script → into
  keypdf.bundle, like ccitt now is), keep the old file one release as `.bak` off
  the load path. Update `THIRD_PARTY` in make-bundles (jbig2 stops being
  third-party).

Until M6, `images.js` keeps calling the old `Jbig2Image`; the new decoder is
exercised only by probes.

Related: [[ccitt-rewrite]], [[jbig2-globals-blank-scan]], [[scanned-embedded-ocr-layer]].
