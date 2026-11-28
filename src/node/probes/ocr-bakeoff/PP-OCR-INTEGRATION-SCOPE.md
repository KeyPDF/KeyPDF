# PP-OCR (RapidOCR / PP-OCRv6) integration scope — hybrid text + given-text boxes

Continuation of `DECISION.md` (which chose to stay on tesseract in 2026-07). This is the
concrete build plan for the reopened path: **PP-OCR for the text layer, a given-text
geometric segmenter for per-glyph boxes, KeyPDF's existing grouping + font tracer unchanged.**

Prototype status: the given-text segmenter is **proven feasible** (23/23 glyph boxes on a
real line crop, no tesseract, projection + known-char-count). PP-OCR in-browser is the
unbuilt heavy half.

---

## 1. Goal & non-goals

**Goal:** replace/augment the recognition front-end so the *text* is PP-OCR-accurate
(~97.6% vs 89% word acc on the hard tail), while keeping KeyPDF 100% local and keeping the
per-glyph geometry the font tracer needs.

**Non-goals:** changing the grouping (`ocr-layout` zoning + line→word→textbox), the font
tracer (`ocr-font-builder`), the reveal/edit pipeline, or the save path. No 3rd-party PDF
library. (onnxruntime-web is an ML runtime, not a PDF lib — allowed.)

**Success metric:** A-B on the `debug-ocr.mjs --flatten` harness (word acc + per-box pixel
fidelity) AND a real-scan regression set (must not regress the product's actual use case).

---

## 2. Integration boundary (what changes, what doesn't)

Current invocation in `edit/json-page-editor.js buildOcrTextElements`:
```
zoning:   __pdfOcrLayout.analyze(img,W,H) -> maskGraphics(canvas)     [UNCHANGED]
recog:    lines = await __pdfOcr.recognizeCanvas(ocrCanvas)           [SWAP THIS]
font:     __pdfOcrFontBuilder.buildFromRecognition(img,W,H,lines)     [UNCHANGED]
group:    lines -> per-word elements (uses line.chars for geometry)   [UNCHANGED]
```

The ONLY contract to satisfy: `recognizeCanvas(canvas) -> Promise<Array<line>>` where
```
line = { text, x0, y0, x1, y1, fontHeight, baselineY,
         chars: [ { text, x0, y0, x1, y1, wordStart } ] }   // per-glyph boxes
```
Build a new `window.__pdfOcrPP` exposing the same `recognizeCanvas` + `looksLikeOcrPage` +
`terminate`, and route to it (see §6). PP gives `text` + line box; the given-text segmenter
fills `chars[]`. Everything downstream is byte-for-byte the same code path.

---

## 3. Assets (models + runtime), sizes, licensing, offline vendoring

Vendor under `dist/editor/vendor/ppocr/` mirroring the tesseract vendor pattern
(`ocr-engine.js` resolves `VENDOR_BASE` from its own script URL for fully-offline load).

| Asset | File | Size | Notes |
|---|---|---|---|
| Detection (DBNet) | `det.onnx` | ~9.5 MB | PP-OCRv5/v6 mobile det |
| Recognition (SVTR/CRNN, CTC) | `rec.onnx` | ~20.3 MB | English rec; **int8-quantize → ~5–8 MB** |
| Angle classifier (optional) | `cls.onnx` | 0.6 MB | 0/180° only; can skip for digital rasters |
| Char dictionary | `en_dict.txt` | ~few KB | rec label map for CTC decode |
| ONNX runtime | `ort-wasm-simd-threaded.{wasm,mjs}` | ~10–12 MB | onnxruntime-web |

- **Footprint:** ~40 MB naive; **~25 MB with int8 rec + skipping cls**. vs tesseract 16 MB.
- **Licensing (all permissive, OK to vendor):** PaddleOCR models Apache-2.0, RapidOCR
  Apache-2.0, onnxruntime-web MIT.
- **Lazy-load:** fetch models only on first OCR (first scanned-page edit), like the deferred
  basefonts.zip pattern — keeps the critical boot payload unchanged.
- **Sourcing:** export from RapidOCR 2.x model zoo (the exact set the bake-off used) → run
  the ONNX quantizer (onnxruntime int8 dynamic) offline → commit the quantized files. Record
  provenance + sha256 in a `MODELS.md`.

---

## 4. Pipeline stages (all in JS/WASM, no lib beyond ORT)

1. **Preprocess (det):** RGB, resize to a multiple of 32 (keep aspect), normalize
   `(px/255 - mean)/std` (PaddleOCR mean=[.485,.456,.406] std=[.229,.224,.225]), NCHW.
2. **DBNet inference:** ORT `session.run` → probability map (H×W, 0..1).
3. **DBNet post-processing (the fiddly part flagged in DECISION.md):**
   - binarize prob map at ~0.3;
   - connected-components / border-following to get text-region contours;
   - min-area rectangle per contour;
   - **unclip** (dilate the box outward by `unclip_ratio≈1.6` via a Vatti/offset approx);
   - filter by min size/score → **text-line boxes** (quads). ~few hundred lines JS, no lib.
4. **Crop + rectify:** perspective-warp each quad to a fixed-height strip (h=48, w∝aspect),
   grayscale/RGB per the rec model.
5. **Recognition inference:** ORT → per-timestep logits `[T, num_classes]`.
6. **CTC greedy decode:** argmax per timestep, collapse repeats, drop blank(0), map via
   `en_dict` → line `text` + a per-line confidence (mean max-softmax).
7. **Line assembly:** each det box + its rec text = one `line` (box → x0/y0/x1/y1;
   fontHeight from box height; baselineY ≈ y1 − descender est). Reading order is loose
   (KeyPDF pins by coords).
8. **Given-text segmenter (§5):** fill `chars[]` per line from the crop + `text`.
9. **Shape to contract** and return the `lines[]` array.

---

## 5. Given-text character segmenter (the "tiny piece", prototyped)

Input: line crop (grayscale) + known `text`. Output: `chars[]` per-glyph boxes.
Prototype (proven): Otsu binarize → column ink-projection → ink-run detection → merge
AA-split runs (< 0.28·approx-glyph-width) → force count to `len(non-space chars)` by
splitting widest at the nearest ink valley / merging narrowest → per-box vertical extent →
`wordStart` from the spaces in `text`.

**Tuning needed for production quality:**
- valley detection weighted by ink-derivative (cut at true inter-glyph minima, not midpoint);
- width priors per character (i/l/. narrow; m/w/M wide) from a canonical metrics table to
  bias splits;
- keep i/j dots and accents with their stem (vertical overlap grouping, already done in the
  font tracer's connected-component step — reuse `ocr-font-builder` helpers);
- italic shear handling (slanted split lines).
Target: box IoU vs tesseract symbol boxes ≥ ~0.8 on printed lines (measurable now).

**Bonus:** this segmenter can also clean up tesseract's jittery symbol boxes today
(standalone win, ship-able before PP).

---

## 6. Hybrid / routing (two options)

- **Option PP-only (smallest, ~25 MB):** drop tesseract entirely; PP text + segmenter boxes
  for everything. Best text, smallest footprint, but the segmenter is the sole box source →
  must be robust.
- **Option Hybrid (safest, ~40 MB incl. tesseract):** PP primary; keep tesseract available
  and route per-region on PP confidence — low-confidence/handwriting lines fall back to
  tesseract (text AND its symbol boxes). Matches the DECISION.md recommended shape.
  Per-line: if PP conf < τ or det/rec disagree, use tesseract for that line.

Recommendation: **build PP-only behind a flag first** (proves the ceiling + smallest size);
add the tesseract fallback only if the real-scan regression shows PP weak spots.

---

## 7. Threading / perf / memory

- onnxruntime-web threads need **cross-origin isolation** (SharedArrayBuffer → COOP:
  same-origin + COEP: require-corp). The dev server / hosting must send these headers, or ORT
  falls back to single-thread (works, ~2–3× slower). **Action:** verify/add headers in
  `no_cache_server.py` + hosting (the embed already sets a CORP header — extend).
- Run in a **Web Worker** (mirror tesseract's worker) so inference doesn't block the UI.
- **WebGPU EP** optional later for speed; start with WASM-SIMD-threaded for portability.
- Memory: models resident ~25–40 MB + activation buffers; release between pages if needed
  (existing OCR raster memory notes apply). Lazy-load + terminate on edit exit.

---

## 8. Testing / A-B methodology

- **Recognition:** rerun `ocr-bakeoff` (hard crops + 20-page corpus) — PP vs tesseract word
  acc, must reproduce ~97.6 vs 89 in-browser (not just Python).
- **Pixel fidelity:** `debug-ocr.mjs --flatten` on the fixed 12-file eval set + the full 100
  — A-B PP vs tesseract per-box match% and per-file avg. (Baseline: mean 80.0 / median 82.3.)
- **Segmenter:** box-IoU vs tesseract symbol boxes on printed lines.
- **Real-scan regression (critical):** a set of ACTUAL scanned PDFs (src/dataset scans, not
  --flatten digital rasters) — confirm PP+segmenter doesn't regress the real product use
  case (the harness rasters are crisper than real scans; guard against overfitting).
- **Perf:** ms/page WASM-threads vs single-thread vs WebGPU.

---

## 9. Milestones (each independently verifiable)

- **M0 — ORT offline load** (~0.5 d): vendor onnxruntime-web + a trivial model; prove it runs
  in KeyPDF's page context offline; confirm COOP/COEP threading (or accept single-thread).
- **M1 — DBNet detection** (~1–1.5 d): det inference + post-proc → line boxes; overlay-verify
  on flattened pages.
- **M2 — Recognition + CTC** (~1 d): rec inference + CTC decode → line text; A-B word acc vs
  tesseract on bake-off + a --flatten subset (proves the gain in-browser).
- **M3 — Segmenter to production** (~0.5–1 d): polish the prototype; box-IoU ≥ 0.8.
- **M4 — Contract + wiring** (~0.5 d): `__pdfOcrPP.recognizeCanvas` returns the `lines[]`
  shape; route at the call site behind `window.__KP_OCR_ENGINE='pp'`.
- **M5 — End-to-end fidelity A-B** (~0.5 d): font tracer + grouping + reveal on PP output;
  `--flatten` pixel A-B vs tesseract on the 100-file set.
- **M6 — Hybrid + real-scan regression + perf** (~1 d): confidence routing (if needed),
  real-scan set, lazy-load, worker, optional WebGPU.

**Total ~5–7 focused days.** (Matches DECISION.md's "multi-day project".)

---

## 10. Risks & unknowns (ranked)

1. **DBNet post-processing correctness** — the unclip/contour step is the classic PP-port
   pain point; budget iteration.
2. **COOP/COEP threading** on the hosted site — if unavailable, single-thread perf hit.
3. **Segmenter robustness** on touching/italic/decorative glyphs — the sole box source in
   PP-only mode.
4. **Overfitting to crisp --flatten rasters** — must validate on real scans.
5. **Perf** — ~3× slower on CPU; acceptable for edit-time OCR? WebGPU as mitigation.
6. **Recognition ceiling for pixel-fidelity** — better text ≠ pixel-perfect glyphs; the
   traced-font-shape gap remains, so the `--flatten` average will improve but **98% remains
   unlikely** on dense printed docs.

---

## 11. What this buys (honest)

- **Text/recognition:** the real win — fewer wrong characters, big gains on the hard tail
  (handwriting/degraded), which directly improves the reconstruction where tesseract mis-reads.
- **Pixel-fidelity `--flatten`:** improves (plausibly into high-80s/low-90s on clean printed)
  but is **not** a route to 98% — that's a traced-font-shape ceiling, not a recognition one.
- **Footprint:** +9 MB (PP-only, int8) to +24 MB (hybrid) over today's 16 MB; lazy-loaded.
- **Constraints:** stays 100% local; no 3rd-party PDF lib; all assets permissively licensed.
