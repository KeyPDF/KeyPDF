# Decision: stay on tesseract.js (2026-07-22)

Evaluated tesseract 5.5.2 vs the PaddleOCR family (PP-OCRv6 small via
rapidocr 2.x / onnxruntime) — full data in README.md + corpus_results.log.
EasyOCR and MMOCR eliminated on constraints (PyTorch, no browser runtime);
Surya eliminated on license (GPL / commercial restrictions).

**Decision: keep tesseract.js as the shipped OCR engine. Do NOT migrate now.**

Why:
- PP-OCRv6's accuracy edge is real but concentrated in the hard tail
  (handwriting/mixed +20pts, degraded typed scans 93→100). On typical printed
  scans the engines are near-parity (corpus F1 96.2 vs 92.8 clean, 94.2 vs
  92.0 degraded, per-page wins ~even) — and the shipped pipeline
  (ocr-layout zoning, baseline truing, font tracing) is tuned around
  tesseract and battle-tested.
- Migration cost is a multi-day project: onnxruntime-web (+~30MB models),
  DBNet polygon post-processing in JS, CTC decode, and the font tracer
  depends on tesseract's per-SYMBOL boxes (PP rec is line-level CTC).
- 3× slower per page on CPU; WebGPU would help but adds another axis.
- Launch phase: engineering time belongs to launch-critical work.

**Re-open this decision when ANY of:**
1. Real user signal: OCR-quality complaints clustering on handwriting or
   low-quality scans (the exact territory PP-OCRv6 wins).
2. Post-launch capacity: a free week for a contained prototype.
3. Ecosystem shift: onnxruntime-web WebGPU becomes default-stable, or
   PP-OCRv7+/next tesseract materially changes the gap (rerun this harness —
   it's ~an hour).

**Shape of the eventual work if reopened:** hybrid, not swap — PP-OCRv6
det+rec as a low-confidence fallback / handwriting path for the TEXT LAYER,
tesseract retained for per-glyph boxes (font tracing). Per-region routing on
tesseract confidence. Never judge the Paddle family via the old
rapidocr_onnxruntime 1.x package (PP-OCRv3 ch models — catastrophically
unrepresentative, 43% vs 97.6% on our pilot).
