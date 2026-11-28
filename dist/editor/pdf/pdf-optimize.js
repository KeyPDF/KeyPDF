/**
 * pdf-optimize.js — lossless "Reduce File Size" engine (pure JS, in-browser).
 *
 * Every page renders exactly as before: no image is resampled or re-encoded
 * lossily, no number is rounded. The savings come from structure only:
 *   1. strip   — page thumbnails and private app data (/PieceInfo, e.g.
 *                Illustrator's editing copy); optionally JavaScript, embedded
 *                files and XMP metadata
 *   2. collect — only objects reachable from the catalog are kept (old
 *                incremental-save copies, orphaned images and fonts are dropped)
 *   3. recompress every stream: decode its general filters (Flate, LZW, ASCII,
 *                RunLength, Brotli) and re-encode at maximum Flate, with PNG
 *                row prediction for raw images; image codecs (DCT/JPX/CCITT/
 *                JBIG2) are kept as they are. The smallest candidate wins and is
 *                decoded back and byte-compared before it is accepted.
 *   4. dedupe  — identical streams/resources (the same logo or font embedded
 *                many times, typical of merged files) are stored once
 *   5. pack    — all non-stream objects go into one compressed object stream
 *                and the cross-reference table becomes a compressed xref
 *                stream, so the only uncompressed bytes left are the header
 *                and the few stream dictionaries.
 * Optional Brotli (/BrotliDecode, PDF Association extension) compresses
 * further but only Brotli-aware readers (KeyPDF) open the result.
 *
 * Built on the pure-JS PDF reader in pdf-page-ops.js (window.__pdfPageOps).
 *
 *   window.__pdfOptimize.optimize(bytes, opts, onProgress) -> Promise<{bytes, report}>
 *   window.__pdfOptimize.inspect(bytes) -> Promise<{encrypted, signed, pages}>
 */
(function () {
  'use strict';
  var G = typeof window !== 'undefined' ? window : globalThis;
  if (G.__pdfOptimize) return;

  function ops() {
    var o = G.__pdfPageOps;
    if (!o || !o._model) throw new Error('pdf-optimize: pdf-page-ops.js is not loaded');
    return o;
  }
  function ff() {
    var f = G.fflate;
    if (!f) throw new Error('pdf-optimize: fflate is not available');
    return f;
  }

  var DEFAULTS = {
    stripThumbnails: false,
    stripPrivateData: false,
    stripJavaScript: false,
    stripEmbeddedFiles: false,
    stripMetadata: false,
    removeUnused: true,
    dedupe: true,
    recompress: true,
    compactContent: true,
    subsetFonts: true,
    mergeTextBlocks: true,
    objectStreams: true,
    brotli: false
  };

  var GENERIC = {
    FlateDecode: 'flate', Fl: 'flate', LZWDecode: 'lzw', LZW: 'lzw',
    ASCIIHexDecode: 'ahx', AHx: 'ahx', ASCII85Decode: 'a85', A85: 'a85',
    RunLengthDecode: 'rl', RL: 'rl', BrotliDecode: 'brotli'
  };

  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }
  function now() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

  // ── Compact serializer (lossless: numbers keep full precision) ─────────────
  function isRegularCode(c) {
    return !(c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32 ||
      c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 ||
      c === 123 || c === 125 || c === 47 || c === 37);
  }
  function fmtNum(n) {
    if (!isFinite(n)) return '0';
    if (Number.isInteger(n)) return String(n);
    var s = String(n);
    if (/e/i.test(s)) s = n.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  function nameTok(n) {
    var out = '/';
    for (var i = 0; i < n.length; i++) {
      var c = n.charCodeAt(i) & 0xff;
      if (c < 0x21 || c > 0x7e || c === 0x23 || !isRegularCode(c)) out += '#' + (c < 16 ? '0' : '') + c.toString(16);
      else out += String.fromCharCode(c);
    }
    return out;
  }
  // Literal string holding the raw bytes: only ( ) \ and CR are escaped (an
  // unescaped CR would be read back as LF). Shorter than hex or octal escapes,
  // and it compresses better than either.
  function strTok(bytes) {
    var s = '(';
    for (var i = 0; i < bytes.length; i++) {
      var c = bytes[i];
      if (c === 0x28 || c === 0x29 || c === 0x5c) s += '\\' + String.fromCharCode(c);
      else if (c === 0x0d) s += '\\r';
      else s += String.fromCharCode(c);
    }
    return s + ')';
  }
  // Serialize a direct value to a latin1 string. refFn(ref) -> "N G R" text or null.
  function ser(v, refFn) {
    var M = ops()._model, out = [], last = 0;
    function emit(tok) {
      if (!tok) return;
      if (last && isRegularCode(last) && isRegularCode(tok.charCodeAt(0))) out.push(' ');
      out.push(tok);
      last = tok.charCodeAt(tok.length - 1);
    }
    (function walk(x) {
      if (x === M.NULL || x == null) { emit('null'); return; }
      if (typeof x === 'number') { emit(fmtNum(x)); return; }
      if (typeof x === 'boolean') { emit(x ? 'true' : 'false'); return; }
      if (x instanceof M.Name) { emit(nameTok(x.name)); return; }
      if (x instanceof M.Ref) { emit(refFn ? refFn(x) : x.num + ' ' + (x.gen || 0) + ' R'); return; }
      if (x instanceof M.PStr) { emit(strTok(x.bytes)); return; }
      if (Array.isArray(x)) { emit('['); for (var i = 0; i < x.length; i++) walk(x[i]); emit(']'); return; }
      if (x instanceof M.PStream) { walk(x.dict); return; }
      if (x instanceof Map) { emit('<<'); x.forEach(function (val, k) { emit(nameTok(k)); walk(val); }); emit('>>'); return; }
      emit('null');
    })(v);
    return out.join('');
  }
  function latin1(s) { var u = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff; return u; }

  // ── Filter decoding (fast paths; anything doubtful → keep original stream) ──
  function inflate(bytes) {
    var f = ff();
    try { return f.unzlibSync(bytes); } catch (e) { return f.inflateSync(bytes); }
  }
  function brotliDecode(bytes) {
    var b = G.__kpBrotli;
    if (!b || !b.ready) throw new Error('brotli decoder not ready');
    return b.decompress(bytes);
  }
  function predParams(pm) {
    return {
      predictor: Number(pm.get('Predictor')) || 1,
      colors: Number(pm.get('Colors')) || 1,
      bpc: Number(pm.get('BitsPerComponent')) || 8,
      columns: Number(pm.get('Columns')) || 1
    };
  }
  function unpredict(data, p) {
    if (p.predictor < 2) return data;
    var bpp = Math.max(1, Math.ceil(p.colors * p.bpc / 8));
    var rowLen = Math.ceil(p.colors * p.bpc * p.columns / 8);
    if (p.predictor === 2) {
      if (p.bpc !== 8) throw new Error('TIFF predictor bpc ' + p.bpc);
      var o2 = data.slice(), rows2 = Math.floor(o2.length / rowLen);
      for (var r2 = 0; r2 < rows2; r2++) {
        var base = r2 * rowLen;
        for (var x2 = p.colors; x2 < rowLen; x2++) o2[base + x2] = (o2[base + x2] + o2[base + x2 - p.colors]) & 0xff;
      }
      return o2;
    }
    var rows = Math.floor(data.length / (rowLen + 1));
    if (rows * (rowLen + 1) !== data.length && Math.ceil(data.length / (rowLen + 1)) !== rows) { /* partial last row */ }
    var out = new Uint8Array(rows * rowLen), prevOff = -1;
    for (var r = 0; r < rows; r++) {
      var si = r * (rowLen + 1), ft = data[si], di = r * rowLen;
      for (var x = 0; x < rowLen; x++) {
        var raw = data[si + 1 + x];
        var a = x >= bpp ? out[di + x - bpp] : 0;
        var b = prevOff >= 0 ? out[prevOff + x] : 0;
        var c = (x >= bpp && prevOff >= 0) ? out[prevOff + x - bpp] : 0;
        var v;
        switch (ft) {
          case 0: v = raw; break;
          case 1: v = raw + a; break;
          case 2: v = raw + b; break;
          case 3: v = raw + ((a + b) >> 1); break;
          case 4: { var pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
          default: throw new Error('bad PNG filter ' + ft);
        }
        out[di + x] = v & 0xff;
      }
      prevOff = di;
    }
    return out;
  }
  // PNG prediction (Predictor 15): per row, the filter with the smallest sum of
  // absolute signed residuals (the libpng heuristic).
  function pngPredict(data, rowLen, bpp, rows) {
    var out = new Uint8Array(rows * (rowLen + 1));
    var x, v, sum, res, a, b, c, p, pa, pb, pc;
    for (var r = 0; r < rows; r++) {
      var di = r * rowLen, pi = di - rowLen, hasUp = r > 0;
      // score each filter with its own tight loop; stop once it can't win
      var best = 0, bestSum = 0;
      for (x = 0; x < rowLen; x++) { v = data[di + x]; bestSum += v < 128 ? v : 256 - v; }
      // 1: Sub
      sum = 0;
      for (x = 0; x < rowLen && sum < bestSum; x++) {
        res = (data[di + x] - (x >= bpp ? data[di + x - bpp] : 0)) & 0xff; sum += res < 128 ? res : 256 - res;
      }
      if (sum < bestSum) { bestSum = sum; best = 1; }
      if (hasUp) {
        // 2: Up
        sum = 0;
        for (x = 0; x < rowLen && sum < bestSum; x++) {
          res = (data[di + x] - data[pi + x]) & 0xff; sum += res < 128 ? res : 256 - res;
        }
        if (sum < bestSum) { bestSum = sum; best = 2; }
      }
      // 3: Average
      sum = 0;
      for (x = 0; x < rowLen && sum < bestSum; x++) {
        a = x >= bpp ? data[di + x - bpp] : 0; b = hasUp ? data[pi + x] : 0;
        res = (data[di + x] - ((a + b) >> 1)) & 0xff; sum += res < 128 ? res : 256 - res;
      }
      if (sum < bestSum) { bestSum = sum; best = 3; }
      // 4: Paeth
      sum = 0;
      for (x = 0; x < rowLen && sum < bestSum; x++) {
        a = x >= bpp ? data[di + x - bpp] : 0; b = hasUp ? data[pi + x] : 0; c = (x >= bpp && hasUp) ? data[pi + x - bpp] : 0;
        p = a + b - c; pa = p > a ? p - a : a - p; pb = p > b ? p - b : b - p; pc = p > c ? p - c : c - p;
        res = (data[di + x] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff; sum += res < 128 ? res : 256 - res;
      }
      if (sum < bestSum) { bestSum = sum; best = 4; }
      if (!hasUp && best === 2) best = 0;
      // emit the winner
      var o = r * (rowLen + 1);
      out[o++] = best;
      if (best === 0) { out.set(data.subarray(di, di + rowLen), o); continue; }
      for (x = 0; x < rowLen; x++) {
        a = x >= bpp ? data[di + x - bpp] : 0; b = hasUp ? data[pi + x] : 0;
        if (best === 1) p = a;
        else if (best === 2) p = b;
        else if (best === 3) p = (a + b) >> 1;
        else { c = (x >= bpp && hasUp) ? data[pi + x - bpp] : 0; p = a + b - c; pa = p > a ? p - a : a - p; pb = p > b ? p - b : b - p; pc = p > c ? p - c : c - p; p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        out[o + x] = (data[di + x] - p) & 0xff;
      }
    }
    return out;
  }
  // Streams in flight at once, scaled to the device: one per CPU core (2-10),
  // halved on low-memory devices since each lane holds a decoded stream.
  function recompressLanes() {
    var forced = Number(G.__KP_OPT_LANES);
    if (forced >= 1) return Math.floor(forced);
    var nav = G.navigator || {};
    var cores = Number(nav.hardwareConcurrency) || 4;
    var lanes = Math.max(2, Math.min(10, cores));
    var mem = Number(nav.deviceMemory);                 // GB, Chromium only
    if (mem && mem <= 2) lanes = Math.max(2, Math.floor(lanes / 2));
    return lanes;
  }
  // ── Flate encoder + per-stream chooser (shared by main thread and workers) ──
  // Native zlib (CompressionStream) is ~10x faster than fflate level 9 and
  // compresses tighter; tiny streams stay on fflate (stream setup dominates).
  var nativeDeflateOk = typeof CompressionStream === 'function' && typeof Response === 'function';
  async function nativeDeflate(data) {
    var cs = new CompressionStream('deflate');
    var w = cs.writable.getWriter();
    w.write(data).catch(function () {}); w.close().catch(function () {});
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  }
  async function deflateBest(data) {
    if (nativeDeflateOk && G.__KP_OPT_NATIVE_DEFLATE !== false && data.length >= 2048) {
      try { return await nativeDeflate(data); } catch (e) { nativeDeflateOk = false; }
    }
    return ff().zlibSync(data, { level: 9, mem: 12 });
  }
  // Smallest verified encoding of one decoded stream payload, or null to keep
  // the original. job = { payload, origSize, hasRest, img: {w,h,bpc,colors}|null, brotli }
  // result = { raw, plain } (drop the generic layer) | { raw, predict } | { raw }
  async function encodeBest(job) {
    var payload = job.payload;
    var enc = job.brotli ? function (d) { return G.__kpBrotli.compress(d); } : deflateBest;
    var dec = job.brotli ? brotliDecode : inflate;
    var best = null, size = job.origSize;
    // a payload already compressed by an image codec may not need a layer at all
    if (job.hasRest && payload.length < size) { best = { raw: payload, plain: true }; size = payload.length; }
    var flat = await enc(payload);
    if (flat.length < size && sameBytes(dec(flat), payload)) { best = { raw: flat }; size = flat.length; }
    // PNG prediction for raw image samples. Never under Brotli: readers such
    // as pdf.js ignore /DecodeParms on /BrotliDecode and would show garbage.
    var im = job.brotli ? null : job.img;
    if (im) {
      var rowLen = Math.ceil(im.colors * im.bpc * im.w / 8), bpp = Math.max(1, Math.ceil(im.colors * im.bpc / 8));
      if (payload.length === rowLen * im.h) {
        var flatP = await enc(pngPredict(payload, rowLen, bpp, im.h));
        if (flatP.length < size) {
          var pp = { predictor: 15, colors: im.colors, bpc: im.bpc, columns: im.w };
          if (sameBytes(unpredict(dec(flatP), pp), payload)) { best = { raw: flatP, predict: pp }; size = flatP.length; }
        }
      }
    }
    return best;
  }
  // Web Worker pool so recompression runs on several cores at once.
  function workerUrl() {
    if (typeof Worker !== 'function' || typeof document === 'undefined') return null;
    try { return new URL('dist/editor/pdf/pdf-optimize-worker.js?v=20261003-optimize-6', document.baseURI).href; } catch (e) { return null; }
  }
  function WorkerPool(n) {
    var url = workerUrl();
    this.workers = []; this.pending = new Map(); this.seq = 0; this.rr = 0; this.dead = !url;
    if (!url) return;
    var self = this;
    for (var i = 0; i < n; i++) {
      var w;
      try { w = new Worker(url); } catch (e) { this.dead = true; break; }
      w.onmessage = function (e) {
        var m = e.data || {}, p = self.pending.get(m.id);
        if (!p) return;
        self.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error)); else p.resolve(m.best || null);
      };
      w.onerror = function () {          // script failed to load (CSP, missing file)
        self.dead = true;
        self.pending.forEach(function (p) { p.reject(new Error('optimize worker failed')); });
        self.pending.clear();
      };
      this.workers.push(w);
    }
    if (!this.workers.length) this.dead = true;
  }
  WorkerPool.prototype.run = function (job) {
    if (this.dead) return Promise.reject(new Error('optimize worker unavailable'));
    var self = this, id = ++this.seq, w = this.workers[this.rr++ % this.workers.length];
    return new Promise(function (resolve, reject) {
      self.pending.set(id, { resolve: resolve, reject: reject });
      job.id = id;
      // stream bytes are views into the whole file: send a tight copy, transferred
      var raw = job.raw.slice();
      job.raw = raw;
      w.postMessage(job, [raw.buffer]);
    });
  };
  WorkerPool.prototype.close = function () { this.workers.forEach(function (w) { w.terminate(); }); this.workers = []; this.dead = true; };

  function sameBytes(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function hashBytes(u) {
    var h1 = 0x811c9dc5, h2 = 0x01000193 ^ u.length;
    for (var i = 0; i < u.length; i++) {
      h1 = Math.imul(h1 ^ u[i], 0x01000193);
      h2 = Math.imul(h2 + u[i], 0x5bd1e995) ^ (h2 >>> 15);
    }
    return (h1 >>> 0).toString(36) + '.' + (h2 >>> 0).toString(36) + '.' + u.length;
  }

  // ── Main ───────────────────────────────────────────────────────────────────
  async function openDoc(bytes) {
    var O = ops();
    var doc = O._internals.toDoc(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    if (doc.trailer && doc.trailer.get('Encrypt') != null) {
      var e = new Error('This PDF is protected (encrypted). Remove its protection first, then reduce its size.');
      e.code = 'ENCRYPTED';
      throw e;
    }
    if (G.__kpBrotli && !G.__kpBrotli.ready && G.__kpBrotli.mentioned && G.__kpBrotli.mentioned(bytes)) {
      try { await G.__kpBrotli.init(); } catch (_) {}
    }
    return doc;
  }

  function nameOf(doc, v) { v = doc.resolve(v); return v && v.name != null && v instanceof ops()._model.Name ? v.name : null; }

  async function inspect(bytes) {
    var doc;
    try { doc = await openDoc(bytes); }
    catch (e) { return { encrypted: e.code === 'ENCRYPTED', error: e.message }; }
    var root = doc.resolve(doc.trailer.get('Root'));
    var signed = false;
    try {
      var af = root && doc.resolve(root.get('AcroForm'));
      if (af && (Number(doc.resolve(af.get('SigFlags'))) & 1)) signed = true;
    } catch (_) {}
    var pages = 0;
    try { pages = doc.collectPages().length; } catch (_) {}
    return { encrypted: false, signed: signed, pages: pages };
  }

  async function optimize(input, userOpts, onProgress) {
    var t0 = now();
    var opts = Object.assign({}, DEFAULTS, userOpts || {});
    var O = ops(), M = O._model, Name = M.Name, Ref = M.Ref, PStream = M.PStream, NULL = M.NULL;
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    var progress = typeof onProgress === 'function' ? onProgress : function () {};
    var lastYield = now();
    async function maybeYield() { if (now() - lastYield > 30) { await tick(); lastYield = now(); } }

    if (opts.brotli) {
      if (!G.__kpBrotli || !G.__kpBrotliEnc) throw new Error('Brotli encoder is not loaded');
    }
    progress({ phase: 'Reading document', done: 0, total: 1 });
    var doc = await openDoc(bytes);
    var rootRef = doc.trailer.get('Root');
    if (!(rootRef instanceof Ref)) throw new Error('PDF has no document catalog');
    var infoRef = doc.trailer.get('Info');
    var origObjCount = 0;
    doc.xref.forEach(function (e) { if (e && (e.type === 'n' || e.type === 'c')) origObjCount++; });

    var isDict = function (v) { return v instanceof Map; };
    var isStream = function (v) { return v instanceof PStream; };
    var dictOf = function (v) { return isStream(v) ? v.dict : (isDict(v) ? v : null); };
    var report = {
      originalSize: bytes.length, removed: [], strippedThumbnails: 0, strippedPrivate: 0,
      strippedJS: 0, strippedFiles: 0, strippedMetadata: 0,
      recompressed: 0, streamsKept: 0, duplicates: 0, unusedObjects: 0, warnings: []
    };

    // ── 1+2. strip while walking everything reachable from the trailer ──────
    function isJsAction(v) {
      var d = doc.resolve(v);
      return isDict(d) && nameOf(doc, d.get('S')) === 'JavaScript';
    }
    var strippedVals = [];
    function del(d, k) { strippedVals.push(d.get(k)); d.delete(k); }
    function stripDict(d, isCatalog) {
      if (opts.stripThumbnails && d.has('Thumb')) { del(d, 'Thumb'); report.strippedThumbnails++; }
      if (opts.stripPrivateData && d.has('PieceInfo')) { del(d, 'PieceInfo'); report.strippedPrivate++; }
      if (opts.stripJavaScript) {
        if (d.has('AA')) { del(d, 'AA'); report.strippedJS++; }
        if (d.has('A') && isJsAction(d.get('A'))) { del(d, 'A'); report.strippedJS++; }
        if (d.has('OpenAction') && isJsAction(d.get('OpenAction'))) { del(d, 'OpenAction'); report.strippedJS++; }
        if (isCatalog) {
          var names = doc.resolve(d.get('Names'));
          if (isDict(names) && names.has('JavaScript')) { del(names, 'JavaScript'); report.strippedJS++; }
        }
      }
      if (opts.stripEmbeddedFiles) {
        if (isCatalog) {
          var names2 = doc.resolve(d.get('Names'));
          if (isDict(names2) && names2.has('EmbeddedFiles')) { del(names2, 'EmbeddedFiles'); report.strippedFiles++; }
          if (d.has('AF')) del(d, 'AF');
        }
        var annots = d.get('Annots');
        var arr = doc.resolve(annots);
        if (Array.isArray(arr)) {
          var kept = arr.filter(function (a) { var ad = doc.resolve(a); return !(isDict(ad) && nameOf(doc, ad.get('Subtype')) === 'FileAttachment'); });
          if (kept.length !== arr.length) {
            strippedVals.push(arr.filter(function (a) { return kept.indexOf(a) < 0; }));
            report.strippedFiles += arr.length - kept.length;
            if (annots instanceof Ref) arr.splice.apply(arr, [0, arr.length].concat(kept)); else d.set('Annots', kept);
          }
        }
      }
      if (opts.stripMetadata && d.has('Metadata')) { del(d, 'Metadata'); report.strippedMetadata++; }
    }
    function stripDeep(v, isCatalog) {
      if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) stripDeep(v[i], false); return; }
      var d = dictOf(v);
      if (!d) return;
      stripDict(d, isCatalog);
      d.forEach(function (val) { if (!(val instanceof Ref)) stripDeep(val, false); });
    }

    var objs = new Map();          // num -> value (stripped, reachable)
    var category = new Map();      // num -> 'image' | 'font' | 'content' | 'other' (streams)
    function refsIn(v, cb, key) {
      if (v instanceof Ref) { cb(v, key); return; }
      if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) refsIn(v[i], cb, key); return; }
      var d = dictOf(v);
      if (d) d.forEach(function (val, k) { refsIn(val, cb, k); });
    }
    progress({ phase: 'Finding used objects', done: 0, total: 1 });
    var queue = [{ ref: rootRef, key: 'Root' }];
    if (infoRef instanceof Ref) queue.push({ ref: infoRef, key: 'Info' });
    var visited = new Set();
    for (var qi = 0; qi < queue.length; qi++) {
      var item = queue[qi], num = item.ref.num;
      if (visited.has(num)) continue;
      visited.add(num);
      var val;
      try { val = doc.getObject(num, item.ref.gen); } catch (e) { val = NULL; }
      if (val === NULL || val === undefined) continue;
      var d0 = dictOf(val);
      var tn = d0 ? nameOf(doc, d0.get('Type')) : null;
      if (tn === 'XRef' || tn === 'ObjStm') continue;
      stripDeep(val, num === rootRef.num);
      objs.set(num, val);
      if (isStream(val)) {
        var st = nameOf(doc, val.dict.get('Subtype'));
        var cat = st === 'Image' ? 'image'
          : (/^FontFile/.test(item.key) || val.dict.has('Length1') || val.dict.has('Length2') || st === 'Type1C' || st === 'CIDFontType0C' || st === 'OpenType') ? 'font'
          : (st === 'Form' || item.key === 'Contents') ? 'content' : 'other';
        category.set(num, cat);
      }
      refsIn(val, function (r, k) { if (!visited.has(r.num)) queue.push({ ref: r, key: k }); });
      if ((qi & 255) === 0) await maybeYield();
    }
    // unused = xref entries never reached, not counting the file's own xref and
    // object-stream containers (they are rebuilt, not "removed content")
    // objects only reachable through removed entries count as removed data, not old versions
    var strippedSet = new Set(), sq = [];
    strippedVals.forEach(function (v) { refsIn(v, function (r) { sq.push(r.num); }); });
    while (sq.length) {
      var sn0 = sq.pop();
      if (strippedSet.has(sn0) || visited.has(sn0)) continue;
      strippedSet.add(sn0);
      var sv; try { sv = doc.getObject(sn0); } catch (_) { continue; }
      refsIn(sv, function (r) { if (!strippedSet.has(r.num)) sq.push(r.num); });
    }
    var unused = 0;
    doc.xref.forEach(function (e, n) {
      if (!e || (e.type !== 'n' && e.type !== 'c') || n < 1 || visited.has(n) || strippedSet.has(n)) return;
      var v; try { v = doc.getObject(n); } catch (_) { return; }
      var dd = dictOf(v), t = dd ? nameOf(doc, dd.get('Type')) : null;
      if (v === NULL || t === 'XRef' || t === 'ObjStm') return;
      unused++;
    });
    report.unusedObjects = unused;
    // stream lengths become direct (an indirect /Length object would survive GC)
    objs.forEach(function (v) { if (isStream(v)) v.dict.set('Length', v.raw.length); });

    // size accounting (before): stream bytes per category; the rest is structure
    var before = { image: 0, font: 0, content: 0, other: 0 };
    objs.forEach(function (v, n) { if (isStream(v)) before[category.get(n)] += v.raw.length; });

    // ── 3. recompress streams ──────────────────────────────────────────────
    function componentsOf(cs) {
      cs = doc.resolve(cs);
      var n = cs instanceof Name ? cs.name : (Array.isArray(cs) ? nameOf(doc, cs[0]) : null);
      switch (n) {
        case 'DeviceGray': case 'G': case 'CalGray': case 'Indexed': case 'I': case 'Separation': case 'Pattern': return 1;
        case 'DeviceRGB': case 'RGB': case 'CalRGB': case 'Lab': return 3;
        case 'DeviceCMYK': case 'CMYK': return 4;
        case 'ICCBased': {
          var s = doc.resolve(cs[1]);
          var nn = s && isStream(s) ? Number(doc.resolve(s.dict.get('N'))) : 0;
          return nn > 0 ? nn : 0;
        }
        case 'DeviceN': { var names = doc.resolve(cs[1]); return Array.isArray(names) ? names.length : 0; }
        default: return 0;
      }
    }
    async function encodeGeneric(data) { return opts.brotli ? G.__kpBrotli.compress(data) : deflateBest(data); }
    function decodeGeneric(data) { return opts.brotli ? brotliDecode(data) : inflate(data); }
    var genericName = opts.brotli ? 'BrotliDecode' : 'FlateDecode';

    // fully decode a stream whose filters are all general-purpose; null otherwise
    function decodeAllGeneric(stm) {
      var dict = stm.dict;
      if (dict.has('F') || dict.has('FFilter')) return null;
      var filter = doc.resolve(dict.get('Filter'));
      var filters = filter == null ? [] : (Array.isArray(filter) ? filter.map(function (f) { return doc.resolve(f); }) : [filter]);
      var parms = doc.resolve(dict.get('DecodeParms') || dict.get('DP'));
      var parmsArr = Array.isArray(parms) ? parms.map(function (p) { return doc.resolve(p); }) : [parms];
      var data = stm.raw;
      for (var k = 0; k < filters.length; k++) {
        var kind = GENERIC[filters[k] instanceof Name ? filters[k].name : String(filters[k])];
        if (!kind) return null;
        var pm = isDict(parmsArr[k]) ? parmsArr[k] : null;
        if (kind === 'flate') data = inflate(data);
        else if (kind === 'brotli') data = brotliDecode(data);
        else if (kind === 'lzw') data = doc.lzwDecode(data, pm && pm.has('EarlyChange') ? (Number(doc.resolve(pm.get('EarlyChange'))) ? 1 : 0) : 1);
        else if (kind === 'ahx') data = doc.asciiHex(data);
        else if (kind === 'a85') data = doc.ascii85(data);
        else if (kind === 'rl') data = doc.runLength(data);
        if (pm && (kind === 'flate' || kind === 'lzw' || kind === 'brotli') && Number(doc.resolve(pm.get('Predictor'))) > 1) data = unpredict(data, predParams(pm));
      }
      return data;
    }

    async function recompressStream(stm, num) {
      var dict = stm.dict;
      if (dict.has('F') || dict.has('FFilter')) return false;                   // external data
      var tn = nameOf(doc, dict.get('Type'));
      if (tn === 'Metadata') return false;                                      // PDF/A: keep XMP as is
      var filter = doc.resolve(dict.get('Filter'));
      var filters = filter == null ? [] : (Array.isArray(filter) ? filter.map(function (f) { return doc.resolve(f); }) : [filter]);
      var parmsKey = dict.has('DecodeParms') ? 'DecodeParms' : (dict.has('DP') ? 'DP' : null);
      var parms = parmsKey ? doc.resolve(dict.get(parmsKey)) : null;
      var parmsArr = Array.isArray(parms) ? parms.map(function (p) { return doc.resolve(p); }) : [parms];
      var fnames = filters.map(function (f) { return f instanceof Name ? f.name : String(f); });
      if (fnames.indexOf('Crypt') >= 0) return false;
      // the leading generic filters (decoded below, here or in a worker)
      var k = 0;
      while (k < fnames.length && GENERIC[fnames[k]]) k++;
      var restF = filters.slice(k), restP = parmsArr.slice(k);
      // raw image samples get a PNG-predicted candidate too
      var img = null, st = nameOf(doc, dict.get('Subtype'));
      if (!restF.length && st === 'Image' && opts.predictImages !== false) {
        var w = Number(doc.resolve(dict.get('Width'))) || 0, h = Number(doc.resolve(dict.get('Height'))) || 0;
        var mask = doc.resolve(dict.get('ImageMask')) === true;
        var bpc = mask ? 1 : (Number(doc.resolve(dict.get('BitsPerComponent'))) || 0);
        var colors = mask ? 1 : componentsOf(dict.get('ColorSpace'));
        if (w > 1 && h > 0 && bpc > 0 && colors > 0) img = { w: w, h: h, bpc: bpc, colors: colors };
      }
      var best = null, viaWorker = false;
      // Flate-only chains of real size go to the worker pool (it inflates too)
      if (pool && !pool.dead && !opts.brotli && stm.raw.length >= (G.__KP_OPT_WORKER_MIN != null ? G.__KP_OPT_WORKER_MIN : 1024) && fnames.slice(0, k).every(function (n) { return GENERIC[n] === 'flate'; })) {
        var chain = [];
        for (var c = 0; c < k; c++) {
          var cpm = isDict(parmsArr[c]) ? parmsArr[c] : null;
          chain.push(cpm && Number(doc.resolve(cpm.get('Predictor'))) > 1 ? predParams(cpm) : null);
        }
        try { best = await pool.run({ raw: stm.raw, chain: chain, hasRest: restF.length > 0, img: img }); viaWorker = true; }
        catch (e) { /* worker unavailable → same work on this thread */ }
      }
      if (!viaWorker) {
        var data = stm.raw;
        for (var d = 0; d < k; d++) {
          var kind = GENERIC[fnames[d]];
          var pm = isDict(parmsArr[d]) ? parmsArr[d] : null;
          if (kind === 'flate') data = inflate(data);
          else if (kind === 'brotli') data = brotliDecode(data);
          else if (kind === 'lzw') {
            var ec = pm && pm.has('EarlyChange') ? (Number(doc.resolve(pm.get('EarlyChange'))) ? 1 : 0) : 1;
            data = doc.lzwDecode(data, ec);
          }
          else if (kind === 'ahx') data = doc.asciiHex(data);
          else if (kind === 'a85') data = doc.ascii85(data);
          else if (kind === 'rl') data = doc.runLength(data);
          if (pm && (kind === 'flate' || kind === 'lzw' || kind === 'brotli') && Number(doc.resolve(pm.get('Predictor'))) > 1) {
            data = unpredict(data, predParams(pm));
          }
        }
        best = await encodeBest({ payload: data, origSize: stm.raw.length, hasRest: restF.length > 0, img: img, brotli: !!opts.brotli });
      }
      if (!best) return false;
      best.filter = best.plain ? null : genericName;
      best.parm = null;
      if (best.predict) {
        best.parm = new Map();
        best.parm.set('Predictor', 15); best.parm.set('Colors', best.predict.colors);
        best.parm.set('BitsPerComponent', best.predict.bpc); best.parm.set('Columns', best.predict.columns);
      }
      // rebuild the filter chain
      var nf = [], np = [];
      if (best.filter) { nf.push(new Name(best.filter)); np.push(best.parm || NULL); }
      for (var r = 0; r < restF.length; r++) { nf.push(restF[r]); np.push(restP[r] || NULL); }
      dict.delete('DP'); dict.delete('DecodeParms'); dict.delete('Filter');
      if (nf.length === 1) {
        dict.set('Filter', nf[0]);
        if (np[0] !== NULL) dict.set('DecodeParms', np[0]);
      } else if (nf.length > 1) {
        dict.set('Filter', nf);
        if (np.some(function (p) { return p !== NULL; })) dict.set('DecodeParms', np);
      }
      stm.raw = best.raw;
      return true;
    }

    // ── 3a. subset embedded fonts to the glyphs actually drawn ─────────────
    var FS = G.__pdfOptimizeFonts;
    if (opts.subsetFonts && FS && G.__pdfOptimizeContent) {
      progress({ phase: 'Subsetting fonts', done: 0, total: 1 });
      try {
        var fst = await FS.subset({
          doc: doc, objs: objs, Name: Name, Ref: Ref, NULL: NULL, isStream: isStream, isDict: isDict,
          decode: decodeAllGeneric, lex: G.__pdfOptimizeContent._lex,
          progress: function (d, t) { progress({ phase: 'Subsetting fonts', done: d, total: t }); }
        });
        report.fontsSubset = fst.fonts;
        report.fontBytesSaved = fst.before - fst.after;
        if (fst.skipped.length) report.fontNotes = fst.skipped;
      } catch (e) { report.warnings.push('font subsetting skipped: ' + (e && e.message)); }
    }

    // ── 3b. compact page content streams (exact rewrite) ───────────────────
    var CC = G.__pdfOptimizeContent;
    if (opts.compactContent && CC) {
      var contentNums = [];
      objs.forEach(function (v, n) { if (isStream(v) && category.get(n) === 'content') contentNums.push(n); });
      report.contentCompacted = 0; report.glyphBlocksMerged = 0;
      for (var ki = 0; ki < contentNums.length; ki++) {
        progress({ phase: 'Compacting page content', done: ki, total: contentNums.length });
        var cs0 = objs.get(contentNums[ki]);
        try {
          var dec0 = decodeAllGeneric(cs0);
          if (!dec0) continue;
          var res0 = CC.compact(dec0, { merge: opts.mergeTextBlocks !== false, td: opts.textDeltas !== false, tdAnchor: opts.tdAnchor });
          if (!res0 || res0.bytes.length >= dec0.length) continue;
          cs0.raw = res0.bytes;
          cs0.dict.delete('Filter'); cs0.dict.delete('DecodeParms'); cs0.dict.delete('DP'); cs0.dict.delete('DL');
          cs0.dict.set('Length', cs0.raw.length);
          report.contentCompacted++;
          report.glyphBlocksMerged += res0.stats.merged;
        } catch (e) { /* keep original */ }
        await maybeYield();
      }
    }

    if (opts.recompress) {
      var streamNums = [];
      objs.forEach(function (v, n) { if (isStream(v)) streamNums.push(n); });
      // a few streams in flight so native deflate overlaps the JS decode work
      var nextSi = 0, doneSi = 0;
      async function recompressWorker() {
        while (nextSi < streamNums.length) {
          var sn = streamNums[nextSi++];
          try {
            if (await recompressStream(objs.get(sn), sn)) report.recompressed++; else report.streamsKept++;
          } catch (e) { report.streamsKept++; }
          progress({ phase: 'Recompressing streams', done: ++doneSi, total: streamNums.length });
          await maybeYield();
        }
      }
      progress({ phase: 'Recompressing streams', done: 0, total: streamNums.length });
      // one worker per lane; each lane keeps two streams queued on its worker
      var laneCount = recompressLanes();
      var pool = G.__KP_OPT_WORKERS === false ? null : new WorkerPool(laneCount);
      var lanes = [];
      for (var li = 0; li < laneCount * 2; li++) lanes.push(recompressWorker());
      try { await Promise.all(lanes); } finally {
        report.recompressWorkers = pool && !pool.dead ? pool.workers.length : 0;
        if (pool) pool.close();
      }
    }

    // ── 4. dedupe identical objects ────────────────────────────────────────
    var canon = new Map();         // num -> canonical num
    var canonOf = function (n) { var c = canon.get(n); return c == null ? n : c; };
    var IDENTITY_TYPES = { Page: 1, Pages: 1, Catalog: 1, Annot: 1, OCG: 1, OCMD: 1, StructTreeRoot: 1, StructElem: 1, Outlines: 1, Thread: 1, Bead: 1, Sig: 1, MCR: 1, OBJR: 1 };
    var IDENTITY_KEYS = ['Parent', 'P', 'Kids', 'FT', 'T', 'Rect', 'Annots', 'K', 'Pg', 'Next', 'Prev', 'First', 'Last', 'Names', 'Nums', 'Dest', 'D'];
    function dedupable(v) {
      if (!isStream(v) && !isDict(v)) return Array.isArray(v);
      var d = dictOf(v);
      var tn = nameOf(doc, d.get('Type'));
      if (tn && IDENTITY_TYPES[tn]) return false;
      if (tn === 'Metadata') return true;
      if (isStream(v)) return true;
      for (var i = 0; i < IDENTITY_KEYS.length; i++) if (d.has(IDENTITY_KEYS[i])) return false;
      return true;
    }
    if (opts.dedupe) {
      var candNums = [];
      objs.forEach(function (v, n) { if (dedupable(v)) candNums.push(n); });
      var refText = function (r) { return 'R' + canonOf(r.num); };
      var rawHash = new Map();
      for (var pass = 0; pass < 8; pass++) {
        progress({ phase: 'Merging duplicates', done: pass, total: 8 });
        var bySig = new Map(), changed = false;
        for (var ci = 0; ci < candNums.length; ci++) {
          var cn = candNums[ci];
          if (canonOf(cn) !== cn) continue;
          var cv = objs.get(cn), sig = ser(cv, refText);
          if (isStream(cv)) {
            var hh = rawHash.get(cn);
            if (!hh) { hh = hashBytes(cv.raw); rawHash.set(cn, hh); }
            sig = 'S' + hh + sig;
          }
          var prev = bySig.get(sig);
          if (prev == null) { bySig.set(sig, cn); continue; }
          if (isStream(cv) && !sameBytes(cv.raw, objs.get(prev).raw)) continue;
          canon.set(cn, prev);
          report.duplicates++;
          changed = true;
          if ((ci & 63) === 0) await maybeYield();
        }
        if (!changed) break;
      }
    }

    // ── 5. renumber (GC through canon) and write ───────────────────────────
    progress({ phase: 'Writing', done: 0, total: 1 });
    var newNum = new Map();        // old canonical num -> new num
    var order = [];
    function assign(oldNum) {
      oldNum = canonOf(oldNum);
      if (!objs.has(oldNum)) return 0;
      var n = newNum.get(oldNum);
      if (n) return n;
      n = opts.keepNumbers ? oldNum : order.length + 1;   // keepNumbers: diagnostics only
      newNum.set(oldNum, n);
      order.push(oldNum);
      return n;
    }
    assign(rootRef.num);
    for (var oi = 0; oi < order.length; oi++) {
      refsIn(objs.get(order[oi]), function (r) { assign(r.num); });
    }
    var newInfo = 0;
    if (infoRef instanceof Ref && objs.has(infoRef.num)) {
      newInfo = assign(infoRef.num);
      for (; oi < order.length; oi++) refsIn(objs.get(order[oi]), function (r) { assign(r.num); });
    }
    var dropped = objs.size - order.length;
    if (dropped > 0 && !opts.dedupe) report.unusedObjects += dropped;
    var refOut = function (r) {
      var n = newNum.get(canonOf(r.num));
      return n ? n + ' 0 R' : 'null';
    };

    // header version: keep the original's, at least 1.5 (object streams)
    var ver = '1.7';
    try {
      var hm = /%PDF-(\d\.\d)/.exec(String.fromCharCode.apply(null, bytes.subarray(0, 32)));
      if (hm) ver = hm[1];
    } catch (_) {}
    if (opts.objectStreams && parseFloat(ver) < 1.5) ver = '1.5';
    if (opts.brotli && parseFloat(ver) < 2) ver = '2.0';

    var chunks = [], len = 0;
    function push(u) { if (typeof u === 'string') u = latin1(u); chunks.push(u); len += u.length; }
    push('%PDF-' + ver + '\n%\xe2\xe3\xcf\xd3\n');
    var total = 0;
    order.forEach(function (o) { var nn0 = newNum.get(o); if (nn0 > total) total = nn0; });
    var xref = new Array(total + 1);   // index = new num -> [type, f2, f3]
    var after = { image: 0, font: 0, content: 0, other: 0 };
    var packable = [], packObj = new Map();
    for (var wi = 0; wi < order.length; wi++) {
      var on = order[wi], ov = objs.get(on), nn = newNum.get(on);
      if (isStream(ov)) {
        ov.dict.set('Length', ov.raw.length);
        xref[nn] = [1, len, 0];
        push(nn + ' 0 obj\n' + ser(ov.dict, refOut) + '\nstream\n');
        push(ov.raw);
        push('\nendstream\nendobj\n');
        after[category.get(on) || 'other'] += ov.raw.length;
      } else if (opts.objectStreams) {
        packable.push(nn); packObj.set(nn, ov);
      } else {
        xref[nn] = [1, len, 0];
        push(nn + ' 0 obj\n' + ser(ov, refOut) + '\nendobj\n');
      }
      if ((wi & 1023) === 0) await maybeYield();
    }
    var nextNum = total + 1;
    if (packable.length) {
      // one object stream holding every non-stream object
      var stmNum = nextNum++;
      var head = [], body = [], off = 0;
      for (var pi = 0; pi < packable.length; pi++) {
        var pn = packable[pi];
        var txt = ser(packObj.get(pn), refOut) + '\n';
        head.push(pn + ' ' + off);
        body.push(txt);
        off += txt.length;
        xref[pn] = [2, stmNum, pi];
      }
      var headTxt = head.join(' ') + '\n';
      var payloadStr = headTxt + body.join('');
      var payload = latin1(payloadStr);
      var enc = await encodeGeneric(payload);
      if (!sameBytes(decodeGeneric(enc), payload)) throw new Error('object stream re-encode check failed');
      var sd = new Map();
      sd.set('Type', new Name('ObjStm'));
      sd.set('N', packable.length);
      sd.set('First', headTxt.length);
      sd.set('Filter', new Name(genericName));
      sd.set('Length', enc.length);
      xref[stmNum] = [1, len, 0];
      push(stmNum + ' 0 obj\n' + ser(sd) + '\nstream\n');
      push(enc);
      push('\nendstream\nendobj\n');
      report.objectStreamObjects = packable.length;
    }

    // trailer ID: keep the original's first element
    var id = doc.resolve(doc.trailer.get('ID'));
    var idArr;
    if (Array.isArray(id) && id.length === 2 && id[0] instanceof M.PStr) idArr = [id[0], new M.PStr(randomId(), true)];
    else { var r0 = randomId(); idArr = [new M.PStr(r0, true), new M.PStr(r0, true)]; }

    var tr = new Map();
    if (opts.objectStreams) {
      var xrNum = nextNum++;
      var size = xrNum + 1;
      xref[xrNum] = [1, len, 0];
      var maxF2 = len, maxF3 = 65535;
      for (var xi = 1; xi < size; xi++) { var e = xref[xi]; if (e && e[2] > maxF3) maxF3 = e[2]; if (e && e[1] > maxF2) maxF2 = e[1]; }
      var w2 = bytesFor(maxF2), w3 = bytesFor(maxF3), rowW = 1 + w2 + w3;
      var rows = new Uint8Array(size * rowW);
      for (var xj = 0; xj < size; xj++) {
        var ent = xj === 0 ? [0, 0, 65535] : (xref[xj] || [0, 0, 0]);
        var o = xj * rowW;
        rows[o] = ent[0];
        putBE(rows, o + 1, w2, ent[1]);
        putBE(rows, o + 1 + w2, w3, ent[2]);
      }
      // no predictor under Brotli (pdf.js ignores its /DecodeParms → no /Root)
      var xrEnc = await encodeGeneric(opts.brotli ? rows : pngPredict(rows, rowW, 1, size));
      tr.set('Type', new Name('XRef'));
      tr.set('Size', size);
      tr.set('W', [1, w2, w3]);
      tr.set('Root', new Ref(newNum.get(canonOf(rootRef.num)), 0));
      if (newInfo) tr.set('Info', new Ref(newInfo, 0));
      tr.set('ID', idArr);
      tr.set('Filter', new Name(genericName));
      if (!opts.brotli) {
        var dp = new Map(); dp.set('Predictor', 12); dp.set('Columns', rowW);
        tr.set('DecodeParms', dp);
      }
      tr.set('Length', xrEnc.length);
      var xrOff = len;
      push(xrNum + ' 0 obj\n' + ser(tr) + '\nstream\n');
      push(xrEnc);
      push('\nendstream\nendobj\nstartxref\n' + xrOff + '\n%%EOF\n');
    } else {
      var size2 = total + 1, xo = len, lines = ['xref\n0 ' + size2 + '\n0000000000 65535 f \n'];
      for (var xk = 1; xk < size2; xk++) lines.push(xref[xk] ? ('0000000000' + xref[xk][1]).slice(-10) + ' 00000 n \n' : '0000000000 65535 f \n');
      push(lines.join(''));
      tr.set('Size', size2);
      tr.set('Root', new Ref(newNum.get(canonOf(rootRef.num)), 0));
      if (newInfo) tr.set('Info', new Ref(newInfo, 0));
      tr.set('ID', idArr);
      push('trailer\n' + ser(tr) + '\nstartxref\n' + xo + '\n%%EOF\n');
    }

    var out = new Uint8Array(len), p = 0;
    for (var c = 0; c < chunks.length; c++) { out.set(chunks[c], p); p += chunks[c].length; }

    // never hand back a bigger file
    var usedOriginal = false;
    if (out.length >= bytes.length && !opts.force) { out = bytes; usedOriginal = true; }

    function sum(o) { return o.image + o.font + o.content + o.other; }
    report.objectsBefore = origObjCount;
    report.objectsAfter = usedOriginal ? origObjCount : order.length;
    report.optimizedSize = out.length;
    report.usedOriginal = usedOriginal;
    report.breakdown = {
      images: [before.image, after.image],
      fonts: [before.font, after.font],
      content: [before.content, after.content],
      other: [before.other, after.other],
      structure: [bytes.length - sum(before), usedOriginal ? bytes.length - sum(before) : out.length - sum(after)]
    };
    report.ms = Math.round(now() - t0);
    progress({ phase: 'Done', done: 1, total: 1 });
    return { bytes: out, report: report };
  }

  function bytesFor(n) { var b = 1; while (n >= Math.pow(256, b)) b++; return b; }
  function putBE(u, off, w, v) { for (var i = w - 1; i >= 0; i--) { u[off + i] = v & 0xff; v = Math.floor(v / 256); } }
  function randomId() {
    var u = new Uint8Array(16);
    try { (G.crypto || {}).getRandomValues(u); } catch (_) { for (var i = 0; i < 16; i++) u[i] = (Math.random() * 256) | 0; }
    return u;
  }

  G.__pdfOptimize = { optimize: optimize, inspect: inspect, DEFAULTS: DEFAULTS, _ser: ser, _pngPredict: pngPredict, _unpredict: unpredict, _worker: { inflate: inflate, unpredict: unpredict, encodeBest: encodeBest }, _lanes: recompressLanes };
})();
