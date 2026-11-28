# Optional AI eraser model

`migan_256_int8.onnx.gz` is a weight-only INT8 conversion of the public MI-GAN
ONNX graph. It is used only when **Fast AI erase · MI-GAN INT8** is selected.

- Upstream project: [Picsart AI Research MI-GAN](https://github.com/Picsart-AI-Research/MI-GAN)
- Upstream ONNX: [andraniksargsyan/migan](https://huggingface.co/andraniksargsyan/migan)
- Shipped size: 6,002,201 bytes gzip; 7,723,675 bytes after local unpacking
- Shipped SHA-256: `091d336859dba3c0439bcde35d884936f574c7b9ff66847bdfaed9a39df7a95a`
- Resolution: 256×256

The compressed graph ships with the application and is unpacked in browser
memory on first use. It is not fetched unless the AI option is selected.
