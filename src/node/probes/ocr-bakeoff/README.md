# OCR engine bake-off (tesseract vs PaddleOCR family) — 2026-07-22

Reproduce: python3 -m venv venv && venv/bin/pip install rapidocr pillow
(IMPORTANT: `rapidocr` 2.x with PP-OCRv6 models — the old `rapidocr_onnxruntime`
1.x package ships PP-OCRv3 ch models and scores catastrophically worse; never
judge the family by it.) System `tesseract` CLI (5.5.2, eng).

- bakeoff.py / bakeoff3.py — 3 hand-truthed hard crops (300dpi from
  src/dataset scans): printed / typed-scan / print+handwriting mix.
- select_pages.py + corpus_eval.py — 20 text-layer dataset pages, truth via
  pdftotext, clean 200dpi + degraded (rotate .7°, noise, jpeg q40) variants,
  word-seq acc + bag-F1 both engines. Results: corpus_results.log.
- trackb.py — Spanish scanned worksheet (hand truth, accent-folded scoring).

Results summary (word metrics):
  hard crops:   tesseract 89.0%  PP-OCRv6 97.6%   (handwriting 69→90)
  corpus F1:    clean 92.8 vs 96.2 · degraded 92.0 vs 94.2 (per-page W/L ~even)
  corpus seq:   tesseract ahead (order matches pdftotext) — irrelevant for
                KeyPDF (words pinned by coordinates, not stream order)
  spanish scan: 85.0 vs 86.8 (tie; both eng-model handicapped)
  speed:        tesseract ~1s/page native · PP-OCRv6 ~3.3s/page CPU python
  sizes:        PP-OCRv6 small det 9.5MB + rec 20.3MB + cls 0.6MB vs
                vendored tesseract dir 16MB total
