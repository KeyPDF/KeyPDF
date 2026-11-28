// brotli.js — /BrotliDecode stream filter support (PDF Association extension
// to ISO 32000-2: Brotli-compressed streams, DecodeParms/predictors exactly as
// FlateDecode).
//
// KeyPDF's own Brotli codec, written from RFC 7932 (no vendored code):
//   brotli-tables.js  the RFC's fixed tables (context LUTs, word transforms)
//   brotli-dec.js     decoder   (window.__kpBrotliDec)
//   brotli-enc.js     encoder   (window.__kpBrotliEnc)
//   brotli-dict.bin   the RFC's 122,784-byte static dictionary, fetched the
//                     first time a PDF mentions /BrotliDecode
//
//   window.__kpBrotli.init()          -> Promise (loads the dictionary; idempotent)
//   window.__kpBrotli.ready           -> boolean
//   window.__kpBrotli.decompress(u8)  -> Uint8Array (sync; throws if not ready)
//   window.__kpBrotli.compress(u8)    -> Uint8Array (sync; needs no dictionary)
//   window.__kpBrotli.mentioned(u8)   -> does the file contain "BrotliDecode"?
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__kpBrotli) return;
  var initPromise = null;
  var NEEDLE = [66, 114, 111, 116, 108, 105, 68, 101, 99, 111, 100, 101]; // "BrotliDecode"

  function dictUrl() {
    try { return new URL('dist/editor/core/brotli-dict.bin', document.baseURI).href; }
    catch (_) { return 'dist/editor/core/brotli-dict.bin'; }
  }

  var api = {
    ready: false,
    init: function () {
      if (api.ready) return Promise.resolve(api);
      if (initPromise) return initPromise;
      if (!window.__kpBrotliDec) return Promise.reject(new Error('Brotli decoder script not loaded'));
      initPromise = fetch(dictUrl()).then(function (r) {
        if (!r.ok) throw new Error('Brotli dictionary: HTTP ' + r.status);
        return r.arrayBuffer();
      }).then(function (buf) {
        window.__kpBrotliDec.setDictionary(new Uint8Array(buf));
        api.ready = true;
        return api;
      }).catch(function (e) { initPromise = null; throw e; });
      return initPromise;
    },
    // Workers: load the dictionary synchronously (sync XHR is allowed there).
    initSync: function (url) {
      if (api.ready) return api;
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url || dictUrl(), false);
      xhr.responseType = 'arraybuffer';
      xhr.send(null);
      if (xhr.status && xhr.status !== 200) throw new Error('Brotli dictionary: HTTP ' + xhr.status);
      window.__kpBrotliDec.setDictionary(new Uint8Array(xhr.response));
      api.ready = true;
      return api;
    },
    decompress: function (bytes) {
      if (!api.ready && typeof importScripts === 'function' && typeof XMLHttpRequest !== 'undefined') {
        api.initSync(self.__kpBrotliDictUrl); // inside a worker
      }
      if (!api.ready) throw new Error('Brotli decoder not initialised');
      return window.__kpBrotliDec.decompress(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0));
    },
    compress: function (bytes, opts) {
      if (!window.__kpBrotliEnc) throw new Error('Brotli encoder script not loaded');
      return window.__kpBrotliEnc.compress(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0), opts);
    },
    // Decoded bytes as a STORED zlib stream (RFC 1950/1951 type-0 blocks, no
    // compression work). Lets a decoder's existing Flate path — predictors
    // and all — consume a /BrotliDecode stage unchanged, in memory only.
    asStoredZlib: function (raw) {
      var n = raw.length, blocks = Math.max(1, Math.ceil(n / 65535));
      var out = new Uint8Array(2 + n + blocks * 5 + 4), o = 0;
      out[o++] = 0x78; out[o++] = 0x01;
      for (var b = 0; b < blocks; b++) {
        var start = b * 65535, len = Math.min(65535, n - start);
        out[o++] = b === blocks - 1 ? 1 : 0;
        out[o++] = len & 255; out[o++] = len >>> 8;
        out[o++] = ~len & 255; out[o++] = (~len >>> 8) & 255;
        out.set(raw.subarray(start, start + len), o); o += len;
      }
      var a = 1, c = 0;
      for (var i = 0; i < n; i++) { a = (a + raw[i]) % 65521; c = (c + a) % 65521; }
      out[o++] = c >>> 8; out[o++] = c & 255; out[o++] = a >>> 8; out[o++] = a & 255;
      return out;
    },
    // decode a /BrotliDecode stage straight to a stored zlib stream
    decompressAsZlib: function (bytes) { return api.asStoredZlib(api.decompress(bytes)); },
    mentioned: function (bytes) {
      if (!bytes || !bytes.length) return false;
      var n = NEEDLE, first = n[0];
      for (var i = 0, end = bytes.length - n.length; i <= end; i++) {
        if (bytes[i] !== first) continue;
        var k = 1;
        while (k < n.length && bytes[i + k] === n[k]) k++;
        if (k === n.length) return true;
      }
      return false;
    }
  };
  window.__kpBrotli = api;
  if (typeof globalThis !== 'undefined') globalThis.__kpBrotli = api;
})();
