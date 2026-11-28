# PostScript import audit — 2026-09-19

Scope: `dist/editor/import/postscript.js`, loaded directly by `index.html`,
`final.html`, and `debug.html`. This does not establish completeness of the
separate PDF-to-PostScript exporter. Behavior was checked against Adobe's
[PostScript Language Reference](https://www.adobe.com/jp/print/postscript/pdfs/PLRM.pdf)
and local Ghostscript.

## Implemented

- Composite objects: dictionary/array/procedure/string copy, mutable strings,
  shared intervals, overlapping copies, astore, cvs/cvrs, dictionary store.
- Execution: operator binding, executable names/strings, immediate name lookup,
  catchable errors, loop exits, bounded execution and procedure depth.
- Streaming: lazy currentfile scanning, read/readstring/readhexstring/readline,
  token grammar, ASCII85 literals, file positions and in-memory filters:
  ASCIIHex, ASCII85, RunLength, SubFile, Flate and LZW.
- Binary tokens: signed integers, fixed-point/IEEE numbers, booleans, strings,
  homogeneous numeric arrays, and literal/executable standard system names.
  setobjectformat controls binary scanning; truncated/invalid encodings fail.
  Native-real tokens use the JavaScript host's IEEE-754 byte order. Numeric type
  identity still uses the interpreter's existing JavaScript number model.
- Encoded number strings: rectangle operators, user paths and x/y/xyshow accept
  packed numeric data; undersized positioned-text arrays report rangecheck.
- Filters: TIFF predictor 2 (1/2/4/8/16-bit samples) and PNG predictors 10–15
  reconstruct rows after Flate/LZW decoding, including multi-component samples.
  Predictor parameters, row lengths and PNG tags are validated, with bounded work.
- VM: save/restore snapshots reachable dictionaries and arrays, preserving aliases.
  String edits survive restore, as required by PostScript.
- Geometry: currentpoint under CTM changes, stroke-time CTM and rectangle stroke
  matrices, flattenpath/reversepath, geometric strokepath and point hit testing.
- Clipping: retained current path, per-paint clip replay, initclip expansion,
  graphics-state restoration, clipsave/cliprestore, geometric clippath queries.
- User paths: painting preserves the caller's path; optional stroke matrices,
  upath/uappend, ustrokepath, and encoded operator strings with numeric arrays.
- Fonts: FontDirectory and resource lookup, general Type 3 BuildChar/BuildGlyph,
  glyph metrics/stringwidth, Type 1/42 outlines for charpath, encoding-specific
  PDF resources, expanded Standard/Latin1 encodings and font-matrix handling.
- Text: metric-based width, x/y/xyshow, spacing variants, kshow and cshow callbacks.
- Color/state: device, Indexed and tint-transformed Separation/DeviceN colors;
  clip, screen, strokeadjust and overprint state queries survive gsave/grestore.
  Screen state is tracked but halftone rasterization is not reproduced.
- Images: runtime string/procedure/file sources, masks, grayscale, chunky RGB/CMYK,
  8-bit planar data, ImageMatrix, and supported native PDF image filters.
  Extracted image blocks are tied to their source operator rather than execution
  sequence, allowing repeated and conditional use.
- Pages/forms: execform transforms/clipping/state, PageSize/currentpagedevice,
  showpage reset, language-level-dependent copypage, erasepage, EPS preview
  extraction, EPS crop boxes, and ordinary PS paper-vs-content bounding boxes.
- Diagnostics: operator-specific errors, strict mode, warning callback, and a
  fatal execution limit. Byte-array input preserves the complete 8-bit range.

## Verification

```
node --test src/node/ps-language-test.mjs
node src/node/ps-import-audit.mjs /tmp/pscorpus [baseline-importer.cjs]
```

166 regression tests pass. They include Ghostscript-checked language assertions,
rendered PDF checks, exact pixel comparisons for selected graphics, image samples,
multi-page copypage behavior, and execution-limit/diagnostic tests. Browser smoke
testing also exercised binary system-name execution and Flate PNG predictor
decoding with the application's fflate script, producing a PDF without diagnostics.
Predictor fixtures cover all five PNG row filters and TIFF packed/16-bit/RGB data
through both Flate and LZW. Binary fixtures cover both byte orders, mixed ASCII
and binary programs, system-name binding, disabled scanning and malformed input.

The local 10-file corpus has no reported interpreter diagnostics. Seven files
match exactly at 36 DPI: 0000000.ps, 10.ps, 18.ps, 20.ps, Brochure.ps, bell_206.ps,
and cells.ps. testprinter.ps uses EPS cropping and has mean absolute RGB error
0.022 on the 0–255 scale. demo.ps/test.ps retain visible differences despite
their prologs now executing without unresolved names.

The audit compares the first page only, using the same Ghostscript renderer for
PS and PDF. It explicitly sets Letter as the fallback paper, honors recognized
DSC paper hints for the reference, and enables EPS cropping for EPS input.
Those choices are recorded in each output row. This is not an all-pages,
full-resolution, or universal compatibility guarantee. Corpus files are temporary
local data; the self-contained regression programs are in the repository.

## Still incomplete

The importer remains a partial interpreter. In particular:

- Binary object sequences (128–131) and Display PostScript extensions (147–148)
  are not implemented. Binary writing operators remain placeholders.
- VM access permissions, local/global allocation rules, invalidrestore checks,
  execution-stack inspection and some dictionary-stack semantics are incomplete.
- General filesystem access is intentionally unavailable. Some device/file
  compatibility operators remain placeholders; absent diagnostics alone does
  not prove all operations were faithfully implemented.
- Native image pass-through works for bounded/extracted streams. Arbitrary raw
  compressed currentfile streams can consume trailing program bytes. Advanced
  image types and some planar bit depths remain incomplete. The legacy
  GIMP extraction path retains special placement.
- CID/composite fonts, Type 3 charpath, full glyph-name/reencoding coverage and
  glyphshow are incomplete. Base-font metrics/outlines depend on available fonts.
- Stroke outlines and clippath queries flatten curves; dashed joins and complex
  intersections are approximate/bounded. Stroke-adjust rasterization is not
  reproduced. Some malformed user paths are accepted more permissively than PS.
- CIE color spaces, transfer functions, halftone output, overprint rendering,
  advanced pattern/shading resources and color-management fidelity are incomplete.
- BeginPage/EndPage device callbacks, pdfmark metadata/annotations and several
  resource/device categories remain unsupported or partial.
- Embedded fonts still depend partly on source extraction. Some nested drawing
  routines retain internal error catches; diagnostics are not exhaustive.

## API

```js
const diagnostics = [];
const pdf = window.__pdfPostscriptToPdf(bytes, {
  diagnostics,              // { message, operator, count }; up to 100 unique entries
  maxSteps: 2_000_000,       // default; exhaustion always throws
  languageLevel: 2,         // default; copypage semantics differ at level 3
  strict: false,            // throw on unhandled interpreter errors
  onWarning(entry) {},      // optional; first occurrence of a diagnostic
});
```

Without a diagnostic sink, collected errors are logged once. Best-effort mode
can return partial output. Strict mode does not imply complete language support.
Fast-path PDF wrappers bypass interpreter diagnostics. Hosted bundles were not
rebuilt or deployed.
