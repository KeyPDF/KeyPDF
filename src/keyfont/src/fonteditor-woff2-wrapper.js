// This file is custom project glue code only.
// The WOFF2 encode/decode implementation is provided by `fonteditor-core`
// and its bundled WASM codec. We keep the integration layer here small so
// ownership is clear: app wiring is ours, codec internals are third-party.

import { woff2, ttftowoff2, woff2tottf } from 'fonteditor-core';
import wasmBytes from '../node_modules/fonteditor-core/woff2/woff2.wasm';

function toExactArrayBuffer(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function toExactUint8Array(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : new Uint8Array(bytes);
}

function toUint8Array(output) {
  return output instanceof Uint8Array ? output : new Uint8Array(output);
}

let wasmBlobUrl = null;
function getWasmUrl() {
  if (!wasmBlobUrl && typeof URL !== 'undefined' && typeof Blob !== 'undefined') {
    wasmBlobUrl = URL.createObjectURL(
      new Blob([toExactUint8Array(wasmBytes)], { type: 'application/wasm' })
    );
  }
  return wasmBlobUrl || '';
}

const api = {
  async init() {
    if (!woff2.isInited()) {
      await woff2.init(getWasmUrl());
    }
    return true;
  },

  async encode(input) {
    await this.init();
    return toUint8Array(ttftowoff2(toExactArrayBuffer(input)));
  },

  async decode(input) {
    await this.init();
    return toUint8Array(woff2tottf(toExactArrayBuffer(input)));
  }
};

if (typeof window !== 'undefined') {
  window.KeyfontFontEditorWoff2 = api;
}

export default api;
