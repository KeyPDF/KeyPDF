# KeyPDF

A PDF editor that runs entirely in the browser: rendering, true text editing,
OCR for scanned pages, forms, redaction, merge/split/encrypt, PDF/A + PDF/UA,
PostScript import/export and more, all client-side in plain JavaScript (plus a
small Rust→WASM core).

**Try it at [keypdf.net](https://keypdf.net)**, no install or signup needed.

![KeyPDF — edit and redact a PDF right in your browser](https://raw.githubusercontent.com/yasirwhite/opendemo-media/main/KeyPDF-KeyPDF/keypdf-demo.gif)

## Run

```sh
python3 no_cache_server.py      # then open http://localhost:8000
```

`index.html` / `final.html` is the editor. `dist/editor/` holds the engine,
`src/rust/pdf_wasm` the WASM core (`src/scripts/build-pdf-wasm.sh`),
`src/node/` the test and benchmark harnesses (`npm install` first).

## Layout

- `dist/editor/` — renderer, editor, OCR, PDF ops, import/export
- `dist/keyfont/`, `src/keyfont/` — KeyFont font engine
- `embed/`, `sdk/` — `<keypdf-editor>` embed + npm SDK
- `enterprise/` — hosted dashboard (Firebase)
- `keypdf-extension/`, `nextcloud-keypdf/` — browser extension, Nextcloud app
- `src/build/` — host bundle build (`npm run build:host`)

## License

MIT — see [LICENSE](LICENSE). Bundled third-party components (OCR models,
ONNX Runtime, tesseract, fonts, …) keep their own licenses; see
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
