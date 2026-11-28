# Font classifier (scanned-text typeface suggestions)

`model_fp16.onnx` is an FP16 conversion (onnxconverter-common, keep_io_types)
of the public font-classify model: EfficientNet-B3, 320×320 RGB input,
3,473 Google Fonts classes (`classnames.json`, file stems of the Google Fonts
repository — the same files KeyPDF's font server serves).

- Upstream project: https://github.com/Storia-AI/font-classify (MIT)
- Upstream ONNX: https://huggingface.co/storia/font-classify-onnx (MIT)
- FP16 accuracy == FP32 on our reference set (top-1 41/66, top-5 51/66);
  INT8 dynamic quantization was tried and destroys the model (0/66) — do not use.

Loaded only when a scanned page's fonts are being identified. Its top-5
guesses are added to the font matcher's candidate list; the pixel matcher
still decides, so a wrong guess cannot win over a better-fitting font.
