window.__pdfAttachMainParserCore = function __pdfAttachMainParserCore(ctx) {
    return (function () {
        with (ctx) {
    const STORE_PRIORITY = { direct: 3, analyzer: 2, scan: 1, objstm: 0, unknown: -1 };
    function store(num, gen, body, source = 'direct', offset = -1) {
        var _j, _k, _l;
        const key = `${num} ${gen}`;
        const existing = objects.get(key);
        if (existing) {
            const existingPri = (_j = STORE_PRIORITY[existing._source || 'unknown']) !== null && _j !== void 0 ? _j : STORE_PRIORITY.unknown;
            const newPri = (_k = STORE_PRIORITY[source]) !== null && _k !== void 0 ? _k : STORE_PRIORITY.unknown;
            if (existingPri > newPri)
                return;
            if (existingPri === newPri) {
                const existingOffset = Number(existing._offset);
                const newOffset = Number(offset);
                if (Number.isFinite(existingOffset) && Number.isFinite(newOffset) && newOffset <= existingOffset)
                    return;
                if (!Number.isFinite(existingOffset) || !Number.isFinite(newOffset))
                    return;
            }
        }
        const dict = extractTopLevelDict(body);
        objects.set(key, { num, gen, dict, raw: body, stream: '', decoded: '', streamError: '', streamInfo: '', processed: false, _source: source, _sourcePriority: (_l = STORE_PRIORITY[source]) !== null && _l !== void 0 ? _l : STORE_PRIORITY.unknown, _offset: Number.isFinite(offset) ? offset : -1 });
    }
    function parseObjectAtOffset(offset, expectedNum = null, expectedGen = null) {
        if (!(fileBytes instanceof Uint8Array))
            return null;
        if (!Number.isFinite(offset) || offset < 0 || offset >= fileBytes.length)
            return null;
        // Use fileTextRaw (non-rebuilding peek): if the whole-file string has been
        // released for a large doc, fall through to the byte-range path below
        // instead of forcing a 305 MB rebuild on every lazy object load.
        const textSource = (typeof fileTextRaw === 'string' && fileTextRaw.length === fileBytes.length) ? fileTextRaw : null;
        const headerSlice = textSource
            ? textSource.substring(offset, Math.min(textSource.length, offset + 64))
            : toLatin1String(fileBytes.subarray(offset, Math.min(fileBytes.length, offset + 64)));
        const headerMatch = headerSlice.match(/^(\d+)\s+(\d+)\s+obj/);
        const num = expectedNum !== null && expectedNum !== void 0 ? expectedNum : (headerMatch ? parseInt(headerMatch[1], 10) : null);
        const gen = expectedGen !== null && expectedGen !== void 0 ? expectedGen : (headerMatch ? parseInt(headerMatch[2], 10) : 0);
        if (num == null || !Number.isFinite(num))
            return null;
        const key = `${num} ${gen}`;
        const existing = objects.get(key);
        if (existing && existing._source === 'direct' && Number(existing._offset) === Number(offset))
            return existing;
        const objStart = findObjectStartOffset(num, gen, fileBytes, offset);
        if (objStart === -1) {
            debugInfo.push(`[LazyLoad] Failed to locate object ${key} at offset ${offset}`);
            return null;
        }
        const objHeaderSlice = textSource
            ? textSource.substring(objStart, Math.min(textSource.length, objStart + 64))
            : toLatin1String(fileBytes.subarray(objStart, Math.min(fileBytes.length, objStart + 64)));
        const objHeaderMatch = objHeaderSlice.match(/^(\d+)\s+(\d+)\s+obj\b/);
        let bodyStart = objStart + (objHeaderMatch ? objHeaderMatch[0].length : 0);
        while (bodyStart < fileBytes.length && __pdfIsWhitespaceByte(fileBytes[bodyStart]))
            bodyStart++;
        const bodyEnd = __pdfFindObjectEnd(fileBytes, bodyStart, textSource);
        const resolvedBodyEnd = bodyEnd !== -1
            ? bodyEnd
            : __pdfFindMalformedObjectEnd(fileBytes, bodyStart, textSource);
        if (resolvedBodyEnd === -1) {
            debugInfo.push(`[LazyLoad] Unable to find endobj for ${key} starting at ${bodyStart}`);
            return null;
        }
        if (bodyEnd === -1) {
            debugInfo.push(`[LazyLoad] Recovered malformed object ${key} without endobj (fallback boundary at ${resolvedBodyEnd}).`);
        }
        let rawStr = '';
        if (textSource)
            rawStr = textSource.substring(bodyStart, resolvedBodyEnd).trim();
        else
            rawStr = toLatin1String(fileBytes.subarray(bodyStart, resolvedBodyEnd)).trim();
        store(num, gen, rawStr, 'direct', objStart);
        return objects.get(key) || null;
    }
    async function loadObject(num, gen) {
        var _j, _k;
        const key = `${num} ${gen}`;
        const tryScanRecover = () => {
            if (!(fileBytes instanceof Uint8Array))
                return null;
            // Try the requested generation, the generation recorded in xref,
            // then the common malformed-reference fallback to generation 0.
            // Keep insertion order while avoiding duplicate full-file scans.
            const currentEntry = xrefEntries.get(num);
            const xrefGen = currentEntry && currentEntry.type === 'in-use'
                ? (currentEntry.gen >>> 0)
                : null;
            const tryGens = Array.from(new Set([
                Number.isFinite(gen) ? gen : null,
                Number.isFinite(xrefGen) ? xrefGen : null,
                0
            ].filter(g => Number.isFinite(g))));
            for (const g of tryGens) {
                const scannedStart = findObjectStartOffset(num, g, fileBytes, 0);
                if (scannedStart === -1)
                    continue;
                const recovered = parseObjectAtOffset(scannedStart, num, g);
                if (recovered) {
                    debugInfo.push(`[LazyLoad] Recovered object ${num} ${g} via full scan (xref fallback).`);
                    return recovered;
                }
            }
            return null;
        };
        const existing = objects.get(key);
        const entry = xrefEntries.get(num);
        const desiredSource = (entry && entry.type === 'compressed') ? 'objstm' : 'direct';
        const desiredPri = (_j = STORE_PRIORITY[desiredSource]) !== null && _j !== void 0 ? _j : STORE_PRIORITY.unknown;
        if (existing) {
            const existingPri = (_k = STORE_PRIORITY[existing._source || 'unknown']) !== null && _k !== void 0 ? _k : STORE_PRIORITY.unknown;
            const targetOffset = entry && entry.type === 'in-use' ? entry.offset : NaN;
            const existingOffsetMatches = Number.isFinite(targetOffset)
                ? Number(existing._offset) === Number(targetOffset)
                : true;
            if (!entry || (existingPri > desiredPri) || (existingPri === desiredPri && existingOffsetMatches))
                return existing;
        }
        if (!entry) {
            debugInfo.push(`[LazyLoad] No xref entry for ${key}`);
            return tryScanRecover();
        }
        if (entry.type === 'free') {
            debugInfo.push(`[LazyLoad] Object ${key} is marked free in xref`);
            return tryScanRecover();
        }
        if (entry.type === 'in-use') {
            const targetGen = Number.isFinite(gen) ? gen : (entry.gen >>> 0);
            const obj = parseObjectAtOffset(entry.offset, num, targetGen);
            if (!obj) {
                debugInfo.push(`[LazyLoad] Failed to load in-use object ${key} from offset ${entry.offset}`);
                const recovered = tryScanRecover();
                if (recovered && Number.isFinite(recovered._offset) && recovered._offset >= 0) {
                    xrefEntries.set(num, { type: 'in-use', offset: recovered._offset, gen: recovered.gen >>> 0 });
                    debugInfo.push(`[LazyLoad] Updated xref entry for ${key} to recovered offset ${recovered._offset}.`);
                }
                return recovered;
            }
            return obj;
        }
        if (entry.type === 'compressed') {
            await processObjStmIfNeeded(num, gen);
            return objects.get(key) || null;
        }
        return null;
    }
    async function getObjectByKey(key) {
        const parts = key.trim().split(/\s+/);
        const num = parseInt(parts[0] || '0', 10);
        const gen = parseInt(parts[1] || '0', 10);
        if (!Number.isFinite(num) || num < 0)
            return null;
        const requestedGen = Number.isFinite(gen) ? gen : 0;
        const loaded = await loadObject(num, requestedGen);
        // loadObject deliberately recovers malformed or stale references by
        // scanning another generation. Return that recovered object instead
        // of turning a successful recovery into an apparent missing object.
        return objects.get(`${num} ${requestedGen}`) || loaded || null;
    }
    // Expose the lazy-loading object accessor so other modules (e.g. the image
    // helper) can force nested XObjects out of object streams before use.
    if (typeof window !== 'undefined') {
        window.__pdfGetObjectByKey = getObjectByKey;
        // Some callers still expect a global getObjectByKey; expose a safe alias.
        if (!(window).getObjectByKey)
            (window).getObjectByKey = getObjectByKey;
    }
    if (typeof globalThis !== 'undefined') {
        const g = globalThis;
        if (!(g).getObjectByKey)
            (g).getObjectByKey = getObjectByKey;
    }
    function findKeywordBytes(data, keywordBytes, start = 0) {
        const searchEnd = data.length - keywordBytes.length;
        for (let i = start; i <= searchEnd; i++) {
            let ok = true;
            for (let j = 0; j < keywordBytes.length; j++) {
                if (data[i + j] !== keywordBytes[j]) {
                    ok = false;
                    break;
                }
            }
            if (ok)
                return i;
        }
        return -1;
    }
    function extractDictAndStreamBoundsRough(objectBytes, globalStartOffset) {
        if (!objectBytes || objectBytes.length === 0)
            return { dictStr: null, streamStartOffset: -1, streamEndOffset: -1 };
        const wasm = getPdfWasmApi();
        if (wasm && typeof wasm.extractDictAndStreamBounds === 'function') {
            try {
                const parsed = wasm.extractDictAndStreamBounds(objectBytes);
                return {
                    dictStr: parsed.dictStr,
                    streamStartOffset: parsed.streamStart >= 0 ? (globalStartOffset + parsed.streamStart) : -1,
                    streamEndOffset: parsed.streamEnd >= 0 ? (globalStartOffset + parsed.streamEnd) : -1
                };
            }
            catch (_a) { }
        }
        let dictStart = -1;
        for (let i = 0; i < objectBytes.length - 1; i++) {
            if (objectBytes[i] === 60 && objectBytes[i + 1] === 60) {
                dictStart = i;
                break;
            }
        }
        if (dictStart === -1)
            return { dictStr: null, streamStartOffset: -1, streamEndOffset: -1 };
        let dictEnd = -1;
        let nestingLevel = 0;
        let inLiteralString = false;
        let inHexString = false;
        let parenNesting = 0;
        for (let i = dictStart; i < objectBytes.length; i++) {
            const b = objectBytes[i];
            if (inLiteralString) {
                if (b === 92) {
                    i++;
                    continue;
                }
                if (b === 40) {
                    parenNesting++;
                }
                else if (b === 41) {
                    if (parenNesting > 0)
                        parenNesting--;
                    else
                        inLiteralString = false;
                }
                continue;
            }
            if (inHexString) {
                if (b === 62)
                    inHexString = false;
                continue;
            }
            if (b === 60) {
                if (i + 1 < objectBytes.length && objectBytes[i + 1] === 60) {
                    nestingLevel++;
                    i++;
                }
                else {
                    inHexString = true;
                }
            }
            else if (b === 62) {
                if (i + 1 < objectBytes.length && objectBytes[i + 1] === 62) {
                    nestingLevel--;
                    i++;
                    if (nestingLevel === 0) {
                        dictEnd = i + 1;
                        break;
                    }
                }
            }
            else if (b === 40) {
                inLiteralString = true;
                parenNesting = 0;
            }
        }
        if (dictEnd === -1)
            return { dictStr: null, streamStartOffset: -1, streamEndOffset: -1 };
        const dictStr = new TextDecoder('latin1').decode(objectBytes.slice(dictStart, dictEnd));
        const streamKeywordOffsetRel = findKeywordBytes(objectBytes, STREAM_BYTES, dictEnd);
        if (streamKeywordOffsetRel === -1)
            return { dictStr, streamStartOffset: -1, streamEndOffset: -1 };
        let streamStartOffsetRel = streamKeywordOffsetRel + STREAM_BYTES.length;
        while (streamStartOffsetRel < objectBytes.length) {
            const byte = objectBytes[streamStartOffsetRel];
            if (byte === CR || byte === LF || byte === SPACE)
                streamStartOffsetRel++;
            else
                break;
        }
        if (streamStartOffsetRel >= objectBytes.length)
            return { dictStr, streamStartOffset: -1, streamEndOffset: -1 };
        const endStreamKeywordOffsetRel = findKeywordBytes(objectBytes, ENDSTREAM_BYTES, streamStartOffsetRel);
        if (endStreamKeywordOffsetRel === -1)
            return { dictStr, streamStartOffset: -1, streamEndOffset: -1 };
        let streamEndOffsetRel = endStreamKeywordOffsetRel;
        while (streamEndOffsetRel > streamStartOffsetRel) {
            const byte = objectBytes[streamEndOffsetRel - 1];
            if (byte === CR || byte === LF || byte === SPACE)
                streamEndOffsetRel--;
            else
                break;
        }
        return {
            dictStr,
            streamStartOffset: globalStartOffset + streamStartOffsetRel,
            streamEndOffset: globalStartOffset + streamEndOffsetRel
        };
    }
    function resolveIndirectLength(txt, objNum, genNum) {
        const re = new RegExp(`\\b${objNum}\\s+${genNum}\\s+obj\\b([\\s\\S]*?)endobj`, 'm');
        const m = txt.match(re);
        if (!m)
            return -1;
        const body = m[1].trim();
        const num = parseInt(body, 10);
        return isNaN(num) ? -1 : num;
    }
    // Byte-range equivalent of resolveIndirectLength: resolve an indirect /Length
    // object by jumping straight to its xref offset and decoding a tiny window,
    // instead of regex-scanning a whole-file string. This lets on-demand stream
    // extraction work WITHOUT the ~2x-file-size latin1 string the parser used to
    // hold for the entire session (the thing that OOM'd the tab on huge PDFs).
    function resolveIndirectLengthFromBytes(bytes, objNum, genNum) {
        const xe = xrefEntries.get(objNum);
        if (!xe || xe.type !== 'in-use' || !Number.isFinite(xe.offset) || xe.offset < 0 || xe.offset >= bytes.length)
            return -1;
        const end = Math.min(bytes.length, xe.offset + 160);
        const region = new TextDecoder('latin1').decode(bytes.subarray(xe.offset, end));
        const m = region.match(new RegExp(`\\b${objNum}\\s+${genNum}\\s+obj\\b\\s*(\\d+)`));
        return m ? parseInt(m[1], 10) : -1;
    }
    function parseFilters(dictStr) {
        if (!dictStr)
            return [];
        // Array form: /Filter [/FlateDecode /DCTDecode]
        const arr = dictStr.match(/\/Filter\s*\[([^\]]+)\]/i);
        if (arr && arr[1]) {
            const names = [];
            const re = /\/([A-Za-z0-9_.-]+)/g;
            let m;
            while ((m = re.exec(arr[1])))
                names.push(m[1]);
            return names;
        }
        // Single name form: /Filter /FlateDecode
        const single = dictStr.match(/\/Filter\s*\/([A-Za-z0-9_.-]+)/i);
        if (single)
            return [single[1]];
        return [];
    }
    function getPdfWasmApi() {
        const api = (typeof window !== 'undefined' && window.__pdfWasm)
            || (typeof globalThis !== 'undefined' && globalThis.__pdfWasm)
            || null;
        if (api && typeof api.isReady === 'function' && api.isReady()) {
            return api;
        }
        return null;
    }
    async function decodeStreamBytesByFilters(streamBytes, filters, context) {
        let current = streamBytes instanceof Uint8Array ? streamBytes : toUint8Array(streamBytes);
        const applied = [];
        for (let i = 0; i < filters.length; i++) {
            const rawName = filters[i] || '';
            const name = rawName.replace(/^\//, '');
            let decoded = null;
            if (name === 'FlateDecode' || name === 'Fl') {
                decoded = await decodeFlateBytes(current, {
                    allowHeuristics: i === 0 && context && context.allowHeuristics,
                    bytes: context === null || context === void 0 ? void 0 : context.bytes,
                    start: context === null || context === void 0 ? void 0 : context.start,
                    primaryEnd: context === null || context === void 0 ? void 0 : context.primaryEnd,
                    endByEndstream: context === null || context === void 0 ? void 0 : context.endByEndstream,
                    usedBy: context === null || context === void 0 ? void 0 : context.usedBy,
                    obj: context === null || context === void 0 ? void 0 : context.obj
                });
            }
            else if (name === 'BrotliDecode') {
                // PDF Association extension (ISO 32000-2): Brotli, decoded
                // natively by KeyPDF's RFC 7932 decoder. Like the Flate branch
                // above, predictors (DecodeParms) are applied by the caller.
                const br = (typeof window !== 'undefined' && window.__kpBrotli) || (typeof globalThis !== 'undefined' && globalThis.__kpBrotli);
                if (!br || !br.ready) throw new Error('BrotliDecode stream: decoder not loaded');
                decoded = br.decompress(current);
            }
            else if (name === 'DCTDecode' || name === 'DCT') {
                // DCTDecode (JPEG) is the terminal stage. For inspection/download
                // we keep the current bytes (often the JPEG produced by earlier
                // filters such as Flate) and just move on.
                decoded = current;
            }
            else if (name === 'ASCIIHexDecode' || name === 'AHx') {
                const wasm = getPdfWasmApi();
                decoded = wasm && typeof wasm.decodeAsciiHex === 'function'
                    ? wasm.decodeAsciiHex(current)
                    : asciiHexDecodeBytes(current);
            }
            else if (name === 'ASCII85Decode' || name === 'A85') {
                const wasm = getPdfWasmApi();
                decoded = wasm && typeof wasm.decodeAscii85 === 'function'
                    ? wasm.decodeAscii85(current)
                    : ascii85DecodeBytes(current);
            }
            else if (name === 'LZWDecode' || name === 'LZW') {
                const wasm = getPdfWasmApi();
                decoded = wasm && typeof wasm.decodeLzw === 'function'
                    ? wasm.decodeLzw(current, 1)
                    : lzwDecodeBytes(current, 1);
            }
            else if (name === 'CCITTFaxDecode' || name === 'CCF') {
                // CCITTFaxDecode is image-specific (like DCTDecode). Don't decode here;
                // the image renderer needs the compressed data + Width/Height/ColorSpace to decode properly.
                // Just pass through the current bytes unchanged.
                decoded = current;
            }
            else if (name === 'Crypt') {
                // §7.4.10: the Crypt filter selects a crypt filter for decryption,
                // which is applied *before* the filter chain runs. Within the chain
                // it is an Identity passthrough (Identity CFM or already-decrypted).
                decoded = current;
            }
            else if (name === 'RunLengthDecode' || name === 'RL') {
                decoded = runLengthDecodeBytes(current);
            }
            else {
                throw new Error(`Unsupported filter ${rawName || '(unknown)'}`);
            }
            if (!(decoded instanceof Uint8Array)) {
                throw new Error(`Filter ${rawName} did not return bytes`);
            }
            applied.push(name);
            current = decoded;
        }
        return { bytes: current, applied };
    }
    // Native inflate via DecompressionStream. DEFLATE output is bit-deterministic,
    // so any successful decode is identical to what the wasm decoder would
    // produce — only the SPEED differs.
    async function __dsInflate(input, fmt) {
        const ds = new DecompressionStream(fmt);
        const writer = ds.writable.getWriter();
        writer.write(input).catch(() => { });
        writer.close().catch(() => { });
        const reader = ds.readable.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.length;
        }
        if (!total) return null;
        const out = new Uint8Array(total);
        let o = 0;
        for (const c of chunks) { out.set(c, o); o += c.length; }
        return out;
    }
    async function decodeFlateBytes(streamBytes, options = {}) {
        var _a;
        const allowHeuristics = !!options.allowHeuristics;
        // Benchmark bucket: total inflate time regardless of which phase asked
        // for it (spread across content/xobject/font phases otherwise).
        const __kpP = (typeof window !== 'undefined' && window.__kpPageProf) || null;
        const __kpT0 = __kpP ? performance.now() : 0;
        const __kpDone = (out) => {
            if (__kpP) __kpP['flate total'] = (__kpP['flate total'] || 0) + (performance.now() - __kpT0);
            return out;
        };
        // FAST PATH (measured on a real corpus doc: wasm 6-31MB/s vs
        // DecompressionStream 213-703MB/s = 18-36x, fflate ~190MB/s = 7-10x; the
        // wasm flate walks a Huffman tree per symbol and dominated every cold
        // page render at ~45% CPU). Try native DecompressionStream first for
        // non-tiny buffers (zlib wrapper, then raw deflate), then sync fflate;
        // ANY failure falls through to the original wasm path below — including
        // its corrupt-stream heuristics — so behavior on weird streams is
        // unchanged. KILL SWITCH: window.__KP_FAST_INFLATE = false.
        const fastOk = !(typeof window !== 'undefined' && window.__KP_FAST_INFLATE === false)
            && streamBytes && streamBytes.length > 0;
        // fast-flate (fflate upgraded by fast-flate.js) decodes synchronously at
        // ~500MB/s - faster than DecompressionStream's per-call async overhead
        // on real PDF streams. Failures fall through to the paths below unchanged.
        const ffx = (typeof window !== 'undefined' && window.fflate)
            || (typeof globalThis !== 'undefined' && globalThis.fflate) || null;
        if (fastOk && ffx && ffx.__fastflate) {
            try { const o = ffx.unzlibSync(streamBytes); if (o && o.length) return __kpDone(o); }
            catch (_) { }
            try { const o = ffx.inflateSync(streamBytes); if (o && o.length) return __kpDone(o); }
            catch (_) { }
        }
        if (fastOk && streamBytes.length >= 1024 && typeof DecompressionStream === 'function') {
            for (const fmt of ['deflate', 'deflate-raw']) {
                try {
                    const out = await __dsInflate(streamBytes, fmt);
                    if (out && out.length) return __kpDone(out);
                }
                catch (_) { /* fall through */ }
            }
        }
        if (fastOk) {
            const ffFast = (typeof window !== 'undefined' && window.fflate)
                || (typeof globalThis !== 'undefined' && globalThis.fflate) || null;
            if (ffFast) {
                try { const o = ffFast.unzlibSync(streamBytes); if (o && o.length) return __kpDone(o); }
                catch (_) { }
                try { const o = ffFast.inflateSync(streamBytes); if (o && o.length) return __kpDone(o); }
                catch (_) { }
            }
        }
        const wasmBoot = (typeof window !== 'undefined' && window.__pdfWasm)
            || (typeof globalThis !== 'undefined' && globalThis.__pdfWasm)
            || null;
        if (wasmBoot && typeof wasmBoot.ready === 'function') {
            try {
                await wasmBoot.ready();
            }
            catch (_b) { }
        }
        const wasm = getPdfWasmApi();
        if (wasm && typeof wasm.decodeFlate === 'function') {
            try {
                return __kpDone(wasm.decodeFlate(streamBytes, allowHeuristics));
            }
            catch (_c) { }
        }
        const tryDecode = (input) => {
            if (!input || input.length === 0)
                return null;
            try {
                return fflate.unzlibSync(input);
            }
            catch (_) {
                try {
                    return fflate.inflateSync(input);
                }
                catch (err) {
                    return null;
                }
            }
        };
        let decoded = tryDecode(streamBytes);
        if (decoded || !allowHeuristics)
            return decoded;
        for (let trim = 1; trim <= 64 && !decoded && streamBytes.length - trim > 8; trim++) {
            decoded = tryDecode(streamBytes.subarray(0, streamBytes.length - trim));
        }
        if (!decoded) {
            for (let skip = 1; skip <= 2 && !decoded && streamBytes.length - skip > 8; skip++) {
                decoded = tryDecode(streamBytes.subarray(skip));
            }
        }
        if (!decoded && (options === null || options === void 0 ? void 0 : options.usedBy) === 'Length' && (options === null || options === void 0 ? void 0 : options.endByEndstream) > (options === null || options === void 0 ? void 0 : options.primaryEnd) && (options === null || options === void 0 ? void 0 : options.bytes)) {
            try {
                let retryBytes = options.bytes.slice(options.start, options.endByEndstream);
                const dec = window.__pdfDecrypt;
                if (dec && dec.enabled) {
                    const key = dec.key;
                    const o3 = new Uint8Array([options.obj.num & 255, (options.obj.num >>> 8) & 255, (options.obj.num >>> 16) & 255]);
                    const g2 = new Uint8Array([options.obj.gen & 255, (options.obj.gen >>> 8) & 255]);
                    const base = new Uint8Array(key.length + 5);
                    base.set(key, 0);
                    base.set(o3, key.length);
                    base.set(g2, key.length + 3);
                    const cfm = (dec.cf && dec.cf.stmCFM) ? dec.cf.stmCFM : 'V2';
                    if (cfm === 'V2') {
                        const md = window.__md5(base);
                        const objKey = md.subarray(0, Math.min(16, key.length + 5));
                        retryBytes = window.__rc4(objKey, retryBytes);
                    }
                    else if (cfm === 'AESV2' && retryBytes.length >= 16 && ((_a = window.crypto) === null || _a === void 0 ? void 0 : _a.subtle)) {
                        const sAlT = new Uint8Array([0x73, 0x41, 0x6c, 0x54]);
                        const cat = new Uint8Array(base.length + 4);
                        cat.set(base, 0);
                        cat.set(sAlT, base.length);
                        const md = window.__md5(cat);
                        const objKey = md.subarray(0, 16);
                        const iv = retryBytes.subarray(0, 16);
                        const data = retryBytes.subarray(16);
                        const cryptoKey = await crypto.subtle.importKey('raw', objKey, { name: 'AES-CBC' }, false, ['decrypt']);
                        const plainBuf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data);
                        let plain = new Uint8Array(plainBuf);
                        const pad = plain[plain.length - 1];
                        if (pad > 0 && pad <= 16 && pad <= plain.length)
                            plain = plain.subarray(0, plain.length - pad);
                        retryBytes = plain;
                    }
                }
                decoded = tryDecode(retryBytes);
                if (!decoded && wasm && typeof wasm.decodeFlate === 'function') {
                    try {
                        decoded = wasm.decodeFlate(retryBytes, allowHeuristics);
                    }
                    catch (_d) { }
                }
            }
            catch (err) {
                decoded = decoded || null;
            }
        }
        return decoded;
    }
    function asciiHexDecodeBytes(data) {
        let text = toLatin1String(data);
        const end = text.indexOf('>');
        if (end !== -1)
            text = text.substring(0, end);
        const hex = text.replace(/[\s\r\n\t\f0x]/gi, '').replace(/>/g, '');
        if (hex.length === 0)
            return new Uint8Array();
        const clean = (hex.length % 2 === 0) ? hex : `${hex}0`;
        const out = new Uint8Array(clean.length / 2);
        for (let i = 0; i < clean.length; i += 2) {
            const byte = parseInt(clean.substring(i, i + 2), 16);
            out[i / 2] = isNaN(byte) ? 0 : byte & 255;
        }
        return out;
    }
    function ascii85DecodeBytes(data) {
        let text = toLatin1String(data).trim();
        if (text.startsWith('<~'))
            text = text.substring(2);
        const endMarker = text.indexOf('~>');
        if (endMarker !== -1)
            text = text.substring(0, endMarker);
        text = text.replace(/[\s\r\n\t\f]+/g, '');
        const output = [];
        let value = 0;
        let count = 0;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === 'z') {
                if (count !== 0)
                    throw new Error('Invalid ASCII85 sequence: z inside group');
                output.push(0, 0, 0, 0);
                continue;
            }
            const code = ch.charCodeAt(0);
            if (code < 33 || code > 117)
                continue;
            value = value * 85 + (code - 33);
            count++;
            if (count === 5) {
                output.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
                value = 0;
                count = 0;
            }
        }
        if (count > 0) {
            for (let i = count; i < 5; i++)
                value = value * 85 + 84;
            for (let i = 0; i < count - 1; i++) {
                const shift = 24 - (i * 8);
                output.push((value >>> shift) & 0xff);
            }
        }
        return new Uint8Array(output);
    }
    function runLengthDecodeBytes(data) {
        // §7.4.5: length byte then a literal run (0–127 → run+1 bytes) or a
        // repeated byte (129–255 → 257−len copies); 128 = end-of-data.
        const out = [];
        for (let i = 0; i < data.length;) {
            const len = data[i++] & 0xff;
            if (len === 128)
                break;
            if (len < 128) {
                const run = len + 1;
                for (let r = 0; r < run && i < data.length; r++, i++)
                    out.push(data[i]);
            }
            else {
                const rep = 257 - len;
                const v = i < data.length ? data[i++] : 0;
                for (let q = 0; q < rep; q++)
                    out.push(v);
            }
        }
        return new Uint8Array(out);
    }
    function lzwDecodeBytes(data, earlyChange = 1) {
        if (!data || data.length === 0)
            return new Uint8Array();
        const CLEAR = 256;
        const EOD = 257;
        const MAX_BITS = 12;
        let codeSize = 9;
        let nextCode = 258;
        let bitBuffer = 0;
        let bitLength = 0;
        let bytePos = 0;
        const dictionary = [];
        const resetDictionary = () => {
            dictionary.length = 0;
            for (let i = 0; i < 256; i++)
                dictionary[i] = [i];
            nextCode = 258;
            codeSize = 9;
        };
        const readCode = () => {
            while (bitLength < codeSize) {
                if (bytePos >= data.length)
                    return -1;
                bitBuffer = (bitBuffer << 8) | data[bytePos++];
                bitLength += 8;
            }
            const mask = (1 << codeSize) - 1;
            const code = (bitBuffer >> (bitLength - codeSize)) & mask;
            bitLength -= codeSize;
            return code;
        };
        const appendEntry = (base, value) => {
            const result = base.slice();
            result.push(value);
            return result;
        };
        const outputBytes = [];
        resetDictionary();
        let prevCode = null;
        while (true) {
            const code = readCode();
            if (code === -1)
                break;
            if (code === CLEAR) {
                resetDictionary();
                prevCode = null;
                continue;
            }
            if (code === EOD)
                break;
            let entry;
            if (dictionary[code]) {
                entry = dictionary[code];
            }
            else if (code === nextCode && prevCode !== null && dictionary[prevCode]) {
                const prevEntry = dictionary[prevCode];
                entry = appendEntry(prevEntry, prevEntry[0]);
            }
            else {
                break;
            }
            outputBytes.push(...entry);
            if (prevCode !== null && dictionary[prevCode]) {
                const prevEntry = dictionary[prevCode];
                if (nextCode < (1 << MAX_BITS)) {
                    dictionary[nextCode] = appendEntry(prevEntry, entry[0]);
                    nextCode++;
                    const threshold = (1 << codeSize) - (earlyChange ? 1 : 0);
                    if (nextCode === threshold && codeSize < MAX_BITS) {
                        codeSize++;
                    }
                }
            }
            prevCode = code;
        }
        return new Uint8Array(outputBytes);
    }
    const __asciiCache = new Map();
    function asciiBytes(str) {
        const key = typeof str === 'string' ? str : toLatin1String(str);
        if (__asciiCache.has(key))
            return __asciiCache.get(key);
        const u8 = toUint8Array(key);
        __asciiCache.set(key, u8);
        return u8;
    }
    function findObjectStartOffset(num, gen, bytes, hintOffset = -1) {
        // Non-rebuilding peek so a released whole-file string isn't resurrected;
        // the byte-scan path below is a complete fallback.
        const ft = fileTextRaw;
        const textAvailable = typeof ft === 'string' && ft.length === bytes.length;
        if (textAvailable && Number.isFinite(num) && Number.isFinite(gen) &&
            Number.isFinite(hintOffset) && hintOffset >= 0 && hintOffset < ft.length) {
            const windows = [
                [Math.max(0, hintOffset - 64), Math.min(ft.length, hintOffset + TEXT_SEARCH_TIGHT)],
                [Math.max(0, hintOffset - TEXT_SEARCH_WIDE), Math.min(ft.length, hintOffset + TEXT_SEARCH_WIDE)]
            ];
            for (const [start, end] of windows) {
                if (start >= end)
                    continue;
                const idx = __pdfFindObjectHeaderInText(ft, num, gen, start, end);
                if (idx !== -1)
                    return idx;
            }
        }
        let pos = -1;
        if (Number.isFinite(hintOffset) && hintOffset >= 0 && hintOffset < bytes.length) {
            pos = __pdfFindObjectHeaderInBytes(bytes, num, gen, hintOffset, Math.min(bytes.length, hintOffset + TEXT_SEARCH_TIGHT));
            if (pos === -1 && hintOffset > 0) {
                const rewind = Math.max(0, hintOffset - 32);
                pos = __pdfFindObjectHeaderInBytes(bytes, num, gen, rewind, Math.min(bytes.length, hintOffset + TEXT_SEARCH_TIGHT));
            }
        }
        if (pos === -1)
            pos = __pdfFindObjectHeaderInBytes(bytes, num, gen, 0, bytes.length);
        return pos;
    }
    async function extractAndDecodeStream(obj, bytes, txt) {
        var _a, _b;
        spanStart(`extractAndDecodeStream ${obj.num} ${obj.gen}`);
        // Decode just the small dict region from bytes rather than slicing the
        // (possibly absent) whole-file string. Offsets are byte offsets, so this
        // is exact. Keeps stream extraction working when txt has been released.
        const decodeRange = (s, e) => {
            try {
                const a = Math.max(0, s | 0);
                const b = Math.max(a, e | 0);
                return new TextDecoder('latin1').decode(bytes.subarray(a, b));
            }
            catch (_) { return ''; }
        };
        const resolveLen = (oNum, gNum) => {
            let len = resolveIndirectLengthFromBytes(bytes, oNum, gNum);
            if (len < 0 && typeof txt === 'string' && txt.length)
                len = resolveIndirectLength(txt, oNum, gNum);
            return len;
        };
        const xe = xrefEntries.get(obj.num);
        // Check if stream was already decoded (e.g., by AdvancedPDFAnalyzer or from ObjStm)
        if (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length > 0) {
            // Honor the cache when it is trustworthy:
            //  - compressed (ObjStm-embedded) objects: bytes came from the container;
            //  - `_decodedBytesExact`: OUR byte-exact decode set it (below) — the
            //    "re-extract in-use streams" discard was a guard against
            //    codepage-mangled string-path decodes from pre-analyzers, but it
            //    also nuked memoization for EVERY ordinary stream: each call
            //    re-inflated it. On a 1826-page doc one cold page re-ran 13-42
            //    inflates (27-33MB decompressed, ~0.6-0.8s of wasm) for streams
            //    already decoded before. KILL SWITCH: __KP_STREAM_MEMO = false
            //    restores the old always-re-extract behavior.
            const memoOk = obj._decodedBytesExact === true &&
                !(typeof window !== 'undefined' && window.__KP_STREAM_MEMO === false);
            if (!xe || xe.type === 'compressed' || memoOk) {
                // Already has decoded stream data - update decoded string and skip
                // extraction. Skip building the latin1 string for huge binary data
                // (1MB — same threshold as LARGE_BINARY_STREAM in the decode path
                // below; that const is declared later in this function, TDZ here).
                if ((!obj.decoded || obj.decoded.length === 0) && obj._decodedBytes.length <= (1 << 20)) {
                    // WHATWG aliases "latin1" to Windows-1252, so bytes in the
                    // 0x80-0x9f range are changed into Unicode punctuation here.
                    // PDF content streams are binary and their string operands
                    // must retain the original character-code bytes exactly.
                    obj.decoded = toLatin1String(obj._decodedBytes);
                }
                spanEnd(`extractAndDecodeStream ${obj.num} ${obj.gen}`);
                return;
            }
            debugInfo.push(`[Stream] Re-extracting in-use stream ${obj.num} ${obj.gen} from file bytes (discarding pre-decoded cache).`);
            obj._decodedBytes = undefined;
            // Already has decoded stream data - update decoded string and skip extraction
            obj.decoded = '';
        }
        obj.streamError = '';
        obj.streamInfo = '';
        obj.stream = '';
        obj.decoded = '';
        obj._fileStreamBytes = undefined;
        obj._decryptedStreamBytes = undefined;
        obj._decodedBytes = undefined;
        const raw = typeof obj.raw === 'string' ? obj.raw : '';
        const si = raw.indexOf('stream');
        if (si === -1) {
            // Some pre-analyzed object snapshots don't include raw stream text.
            // Continue with byte-level extraction from file offsets.
            obj.streamInfo += 'Raw dictionary/stream text missing; using byte scan. ';
        }
        const objHeader = `${obj.num} ${obj.gen} obj`;
        // Skip extraction for compressed objects (embedded in ObjStm)
        if (xe && xe.type === 'compressed') {
            obj.streamError = 'Object is compressed in ObjStm - stream should be extracted from container';
            debugInfo.push(`[Stream] SKIP ${obj.num} ${obj.gen}: compressed object, stream extraction from ObjStm required`);
            spanEnd(`extractAndDecodeStream ${obj.num} ${obj.gen}`);
            return;
        }
        // Event-loop yield on a time budget — placed HERE, after every cached /
        // trivial early-return above, so it fires only when a REAL byte-scan +
        // stream decode is about to run. Long documents decode THOUSANDS of
        // streams back-to-back through await-chains; awaits only yield to the
        // MICROTASK queue, so macrotasks (input, scrolling, timers) starve and
        // the tab reads as frozen for ~10s+ even though everything is "async".
        // A real setTimeout(0) hop (at most ~40x/sec) keeps the UI responsive.
        // It must NOT sit at the function top: cache-hit calls happen many times
        // during a single page paint, and yielding there let the browser flush
        // partial canvas frames — pages visibly painted "line by line" and took
        // ~1s+ each. KILL SWITCH: window.__KP_DECODE_YIELD = false.
        const initialVisiblePagesPending = typeof window !== 'undefined' &&
            (window.__pdfFirstPagePending === true ||
                window.__pdfInitialPagesPending === true ||
                Number(window.__pdfForegroundThumbnailPending) > 0);
        if (!initialVisiblePagesPending &&
            !(typeof window !== 'undefined' && window.__KP_DECODE_YIELD === false)) {
            const nowY = (typeof performance !== 'undefined' ? performance.now() : Date.now());
            if (nowY - (extractAndDecodeStream.__lastYield || 0) > 24) {
                extractAndDecodeStream.__lastYield = nowY;
                await new Promise((r) => setTimeout(r, 0));
            }
        }
        const hint = (xe && xe.type === 'in-use' && Number.isFinite(xe.offset) && xe.offset >= 0 && xe.offset < bytes.length) ? xe.offset : -1;
        const objStartOffset = findObjectStartOffset(obj.num, obj.gen, bytes, hint);
        if (objStartOffset === -1) {
            obj.streamError = 'Could not find object start in file text.';
            debugInfo.push(`[Stream] ERROR ${obj.num} ${obj.gen}: unable to locate object header (xref hint was ${hint}).`);
            spanEnd(`extractAndDecodeStream ${obj.num} ${obj.gen}`);
            return;
        }
        if (hint >= 0 && objStartOffset !== hint) {
            debugInfo.push(`[Stream] XRef hint ${hint} for ${obj.num} ${obj.gen} adjusted to ${objStartOffset}`);
        }
        else if (hint >= 0) {
            debugInfo.push(`[Stream] Using xref offset ${hint} for ${obj.num} ${obj.gen}`);
        }
        else {
            debugInfo.push(`[Stream] Located ${obj.num} ${obj.gen} via full scan at offset ${objStartOffset}`);
        }
        const isWs = (b) => b === CR || b === LF || b === SPACE || b === 9 || b === 12 || b === 0;
        let sTok = -1, eTok = -1, endObjTok = -1;
        let insideStream = false;
        for (let i = objStartOffset; i < bytes.length; i++) {
            if (sTok === -1 && i + 6 <= bytes.length &&
                bytes[i] === 115 && bytes[i + 1] === 116 && bytes[i + 2] === 114 &&
                bytes[i + 3] === 101 && bytes[i + 4] === 97 && bytes[i + 5] === 109) {
                const prev = i > 0 ? bytes[i - 1] : 0;
                const next = (i + 6) < bytes.length ? bytes[i + 6] : 0;
                if ((i === 0 || isWs(prev)) && (i + 6 >= bytes.length || isWs(next))) {
                    sTok = i;
                    insideStream = true;
                    i += 5;
                    continue;
                }
            }
            if (insideStream && eTok === -1 && i + 9 <= bytes.length &&
                bytes[i] === 101 && bytes[i + 1] === 110 && bytes[i + 2] === 100 &&
                bytes[i + 3] === 115 && bytes[i + 4] === 116 && bytes[i + 5] === 114 &&
                bytes[i + 6] === 101 && bytes[i + 7] === 97 && bytes[i + 8] === 109) {
                const prev = i > 0 ? bytes[i - 1] : 0;
                const next = (i + 9) < bytes.length ? bytes[i + 9] : 0;
                if ((i === 0 || isWs(prev)) && (i + 9 >= bytes.length || isWs(next))) {
                    eTok = i;
                    insideStream = false;
                    i += 8;
                    continue;
                }
            }
            if (!insideStream && i + 6 <= bytes.length &&
                bytes[i] === 101 && bytes[i + 1] === 110 && bytes[i + 2] === 100 &&
                bytes[i + 3] === 111 && bytes[i + 4] === 98 && bytes[i + 5] === 106) {
                const prev = i > 0 ? bytes[i - 1] : 0;
                const next = (i + 6) < bytes.length ? bytes[i + 6] : 0;
                if ((i === 0 || isWs(prev)) && (i + 6 >= bytes.length || isWs(next))) {
                    endObjTok = i;
                    break;
                }
            }
        }
        let lengthBoundStream = null;
        if (endObjTok === -1 && sTok !== -1) {
            let sAbs = sTok + 6;
            while (sAbs < bytes.length) {
                const b = bytes[sAbs];
                if (b === CR || b === LF || b === SPACE)
                    sAbs++;
                else
                    break;
            }
            const preText = decodeRange(objStartOffset, sTok);
            const preDict = extractTopLevelDict(preText);
            const lengthMatch = preDict && preDict.match(/\/Length\b\s*(?:(\d+)\s+(\d+)\s+R|(\d+))/);
            let officialLength = -1;
            if (lengthMatch) {
                if (lengthMatch[1] && lengthMatch[2])
                    officialLength = resolveLen(+lengthMatch[1], +lengthMatch[2]);
                else
                    officialLength = parseInt(lengthMatch[3], 10);
            }
            if (officialLength >= 0) {
                const eAbs = sAbs + officialLength;
                let after = eAbs;
                while (after < bytes.length && isWs(bytes[after]))
                    after++;
                const hasEndstream = after + 9 <= bytes.length &&
                    bytes[after] === 101 && bytes[after + 1] === 110 && bytes[after + 2] === 100 &&
                    bytes[after + 3] === 115 && bytes[after + 4] === 116 && bytes[after + 5] === 114 &&
                    bytes[after + 6] === 101 && bytes[after + 7] === 97 && bytes[after + 8] === 109;
                if (hasEndstream) {
                    after += 9;
                    while (after < bytes.length && isWs(bytes[after]))
                        after++;
                    const hasEndobj = after + 6 <= bytes.length &&
                        bytes[after] === 101 && bytes[after + 1] === 110 && bytes[after + 2] === 100 &&
                        bytes[after + 3] === 111 && bytes[after + 4] === 98 && bytes[after + 5] === 106;
                    if (hasEndobj) {
                        endObjTok = after;
                        lengthBoundStream = { start: sAbs, end: eAbs, dictStr: preDict };
                        debugInfo.push(`[Stream] Used /Length boundary for ${obj.num} ${obj.gen} after byte scan hit embedded stream markers.`);
                    }
                }
            }
        }
        if (endObjTok === -1) {
            obj.streamError = 'Could not locate endobj for object.';
            debugInfo.push(`[Stream] ERROR ${obj.num} ${obj.gen}: no endobj found`);
            return;
        }
        let streamStartOffset = -1, streamEndOffset = -1, dictStr = '';
        // --- Fallback to rough method if primary fails ---
        if (lengthBoundStream) {
            streamStartOffset = lengthBoundStream.start;
            streamEndOffset = lengthBoundStream.end;
            dictStr = lengthBoundStream.dictStr;
        }
        else if (sTok === -1 || eTok === -1) {
            debugInfo.push(`[Stream] Robust search failed for ${obj.num} ${obj.gen}. Falling back to rough parser.`);
            // Use an expanded view of the file so we can recover even if the
            // provisional endobj landed inside the stream data (which happens when
            // the byte pattern "endobj" appears inside compressed bytes).
            const objectBytes = bytes.subarray(objStartOffset);
            const rough = extractDictAndStreamBoundsRough(objectBytes, objStartOffset);
            if (rough.dictStr && rough.streamStartOffset !== -1) {
                dictStr = rough.dictStr;
                streamStartOffset = rough.streamStartOffset;
                streamEndOffset = rough.streamEndOffset;
                debugInfo.push(`[Stream] Fallback parser succeeded for ${obj.num} ${obj.gen}.`);
            }
            else {
                obj.streamError = 'Could not extract dictionary or stream boundaries.';
                debugInfo.push(`[Stream] ERROR ${obj.num} ${obj.gen}: both robust and fallback parsers failed.`);
                spanEnd(`extractAndDecodeStream ${obj.num} ${obj.gen}`);
                return;
            }
        }
        else {
            let sAbs = sTok + 6;
            while (sAbs < bytes.length) {
                const b = bytes[sAbs];
                if (b === CR || b === LF || b === SPACE)
                    sAbs++;
                else
                    break;
            }
            let eAbs = eTok;
            while (eAbs > sAbs) {
                const b = bytes[eAbs - 1];
                if (b === CR || b === LF || b === SPACE)
                    eAbs--;
                else
                    break;
            }
            streamStartOffset = sAbs;
            streamEndOffset = eAbs;
            const preText = decodeRange(objStartOffset, sTok);
            dictStr = extractTopLevelDict(preText);
        }
        debugInfo.push(`[Stream] Extract ${obj.num} ${obj.gen}: objStart=${objStartOffset}, objEnd=${endObjTok}`);
        if (!dictStr)
            dictStr = obj.dict || obj.raw || '';
        const filters = parseFilters(dictStr);
        const filterLabel = filters.length ? filters.join(' -> ') : 'None';
        obj.streamInfo = `Filter: ${filterLabel}`;
        const lengthMatch = dictStr.match(/\/Length\b\s*(?:(\d+)\s+(\d+)\s+R|(\d+))/);
        let officialLength = -1;
        if (lengthMatch) {
            if (lengthMatch[1] && lengthMatch[2]) {
                officialLength = resolveLen(+lengthMatch[1], +lengthMatch[2]);
                obj.streamInfo += `, Length: Indirect -> ${officialLength}`;
            }
            else {
                officialLength = parseInt(lengthMatch[3], 10);
                obj.streamInfo += `, Length: Direct -> ${officialLength}`;
            }
        }
        const start = streamStartOffset;
        let endByEndstream = streamEndOffset;
        const endByLength = officialLength >= 0 ? (start + officialLength) : -1;
        // The endstream scan trims trailing CR/LF/space, which can eat the
        // stream's own last byte (Flate shrugs that off; Brotli doesn't). When
        // /Length reaches past the trimmed end by whitespace only, trust it.
        if (endByLength > endByEndstream && endByLength - endByEndstream <= 3) {
            let wsOnly = true;
            for (let i = endByEndstream; i < endByLength; i++) {
                const b = bytes[i];
                if (b !== CR && b !== LF && b !== SPACE) { wsOnly = false; break; }
            }
            if (wsOnly)
                endByEndstream = endByLength;
        }
        const primaryEnd = (endByLength > 0) ? Math.min(endByLength, endByEndstream) : endByEndstream;
        if (!(primaryEnd > start)) {
            obj.streamError = `Invalid stream bounds (start: ${start}, end: ${primaryEnd}).`;
            spanEnd(`extractAndDecodeStream ${obj.num} ${obj.gen}`);
            return;
        }
        // Large image XObjects (e.g. a single 305 MB raw RGB poster) must not be
        // duplicated in memory. Retaining a private .slice() of _fileStreamBytes,
        // streamBytes and _decodedBytes meant THREE extra 305 MB copies of the
        // same pixels plus a ~610 MB latin1 string — over 1.8 GB for one object,
        // which crashed the tab. For these we keep cheap subarray VIEWS over the
        // already-resident file buffer instead; consumers (fetchXObjectBytes)
        // .slice() on demand before use, so the shared buffer is never mutated.
        const dictForType = dictStr || obj.dict || '';
        const isImageStream = /\/Subtype\s*\/Image\b/.test(dictForType);
        const LARGE_BINARY_STREAM = 1 << 20; // 1 MB
        const skipBinaryString = isImageStream && (primaryEnd - start) > LARGE_BINARY_STREAM;
        const fileSlice = skipBinaryString
            ? bytes.subarray(start, endByEndstream)
            : bytes.slice(start, endByEndstream);
        obj._fileStreamBytes = fileSlice;
        obj._streamStart = start;
        obj._streamEnd = primaryEnd;
        obj._streamEndRaw = endByEndstream;
        obj._streamLength = primaryEnd > start ? (primaryEnd - start) : -1;
        debugInfo.push(`[Stream] ${obj.num} ${obj.gen}: streamStart=${start}, endByLen=${endByLength}, endByEndstream=${endByEndstream}, primaryEnd=${primaryEnd}`);
        let streamBytes = skipBinaryString
            ? bytes.subarray(start, primaryEnd)
            : bytes.slice(start, primaryEnd);
        let usedBy = (endByLength > 0) ? 'Length' : 'endstream';
        try {
            const dec = window.__pdfDecrypt;
            if (dec && dec.enabled) {
                const key = dec.key;
                const o3 = new Uint8Array([obj.num & 255, (obj.num >>> 8) & 255, (obj.num >>> 16) & 255]);
                const g2 = new Uint8Array([obj.gen & 255, (obj.gen >>> 8) & 255]);
                const base = new Uint8Array(key.length + 5);
                base.set(key, 0);
                base.set(o3, key.length);
                base.set(g2, key.length + 3);
                const cfm = (dec.cf && dec.cf.stmCFM) ? dec.cf.stmCFM : 'V2';
                if (cfm === 'V2') {
                    const md = window.__md5(base);
                    const objKey = md.subarray(0, Math.min(16, key.length + 5));
                    streamBytes = window.__rc4(objKey, streamBytes);
                    try {
                        obj._decryptedStreamBytes = window.__rc4(objKey, fileSlice);
                    }
                    catch (_) { }
                }
                else if (cfm === 'AESV2') {
                    const sAlT = new Uint8Array([0x73, 0x41, 0x6c, 0x54]);
                    const cat = new Uint8Array(base.length + 4);
                    cat.set(base, 0);
                    cat.set(sAlT, base.length);
                    const md = window.__md5(cat);
                    const objKey = md.subarray(0, 16);
                    if (streamBytes.length >= 16 && ((_a = window.crypto) === null || _a === void 0 ? void 0 : _a.subtle)) {
                        const iv = streamBytes.subarray(0, 16);
                        const data = streamBytes.subarray(16);
                        const cryptoKey = await crypto.subtle.importKey('raw', objKey, { name: 'AES-CBC' }, false, ['decrypt']);
                        const plainBuf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data);
                        let plain = new Uint8Array(plainBuf);
                        const pad = plain[plain.length - 1];
                        if (pad > 0 && pad <= 16 && pad <= plain.length)
                            plain = plain.subarray(0, plain.length - pad);
                        streamBytes = plain;
                        try {
                            if (fileSlice.length >= 16 && ((_b = window.crypto) === null || _b === void 0 ? void 0 : _b.subtle)) {
                                const iv2 = fileSlice.subarray(0, 16);
                                const data2 = fileSlice.subarray(16);
                                const cryptoKey2 = await crypto.subtle.importKey('raw', objKey, { name: 'AES-CBC' }, false, ['decrypt']);
                                const plainBuf2 = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv2 }, cryptoKey2, data2);
                                let p2 = new Uint8Array(plainBuf2);
                                const pad2 = p2[p2.length - 1];
                                if (pad2 > 0 && pad2 <= 16 && pad2 <= p2.length)
                                    p2 = p2.subarray(0, p2.length - pad2);
                                obj._decryptedStreamBytes = p2;
                            }
                        }
                        catch (_) { }
                    }
                    else {
                        debugInfo.push('[Decrypt] AESV2 requires WebCrypto and IV.');
                    }
                }
                else if (cfm === 'AESV3') {
                    // AES-256: the file key IS the object key (no per-object salt).
                    // Stream = IV(16) || AES-256-CBC ciphertext (PKCS7 padded).
                    const objKey = key; // 32 bytes
                    if (streamBytes.length >= 16 && ((_a = window.crypto) === null || _a === void 0 ? void 0 : _a.subtle)) {
                        const iv = streamBytes.subarray(0, 16);
                        const data = streamBytes.subarray(16);
                        const cryptoKey = await crypto.subtle.importKey('raw', objKey, { name: 'AES-CBC' }, false, ['decrypt']);
                        const plainBuf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data);
                        let plain = new Uint8Array(plainBuf);
                        streamBytes = plain;
                        try {
                            if (fileSlice.length >= 16) {
                                const iv2 = fileSlice.subarray(0, 16);
                                const data2 = fileSlice.subarray(16);
                                const cryptoKey2 = await crypto.subtle.importKey('raw', objKey, { name: 'AES-CBC' }, false, ['decrypt']);
                                const plainBuf2 = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv2 }, cryptoKey2, data2);
                                obj._decryptedStreamBytes = new Uint8Array(plainBuf2);
                            }
                        }
                        catch (_) { }
                    }
                    else {
                        debugInfo.push('[Decrypt] AESV3 requires WebCrypto and IV.');
                    }
                }
                else if (cfm === 'Identity') {
                }
                else {
                    debugInfo.push(`[Decrypt] Unsupported CFM ${cfm}`);
                }
            }
        }
        catch (e) {
            debugInfo.push(`[Decrypt] Stream decrypt failed for ${obj.num} ${obj.gen}: ${e && e.message}`);
        }
        try {
            // For unencrypted streams _decryptedStreamBytes is just a copy of the
            // raw bytes and is only read as a fallback; skip the copy for large
            // images (we keep _fileStreamBytes / _decodedBytes for any consumer).
            // Image streams are also never needed as a latin1 string (see above),
            // so skipBinaryString suppresses that ~610 MB allocation too.
            if (!(obj._decryptedStreamBytes instanceof Uint8Array) && !skipBinaryString)
                obj._decryptedStreamBytes = streamBytes.slice();
        }
        catch (_) { }
        obj.stream = skipBinaryString ? '' : toLatin1String(streamBytes);
        let decodedBytes = null;
        let decodeError = null;
        if (filters.length > 0) {
            spanStart(`DecodeFilters ${obj.num} ${obj.gen}`);
            try {
                const result = await decodeStreamBytesByFilters(streamBytes, filters, {
                    allowHeuristics: true,
                    bytes,
                    start,
                    primaryEnd,
                    endByEndstream,
                    usedBy,
                    obj
                });
                decodedBytes = result.bytes;
            }
            catch (err) {
                decodeError = err;
            }
            spanEnd(`DecodeFilters ${obj.num} ${obj.gen}`);
        }
        if (decodedBytes) {
            obj._decodedBytes = decodedBytes;
            // This decode ran on exact FILE BYTES (not a codepage-mangled string),
            // so the cache is trustworthy — mark it so the next call returns it
            // instead of re-inflating. See the memo check at the function top.
            obj._decodedBytesExact = true;
            // Same rationale as above: a Flate-compressed image can inflate to
            // hundreds of MB. Don't build the latin1 string for big image data.
            const skipDecodedString = isImageStream && decodedBytes.length > LARGE_BINARY_STREAM;
            obj.decoded = skipDecodedString ? '' : toLatin1String(decodedBytes);
            obj.streamInfo += `, Decoded successfully (${decodedBytes.length} bytes)`;
            if (/\/Type\s*\/ObjStm\b/.test(dictStr || obj.dict || '')) {
                const preview = obj.decoded.slice(0, 120).replace(/\s+/g, ' ').trim();
                debugInfo.push(`[StreamPeek] ObjStm ${obj.num} ${obj.gen} decoded ${decodedBytes.length} bytes; first 120 chars: "${preview}"`);
            }
        }
        else {
            try {
                // streamBytes already holds bytes.slice(start, primaryEnd) (or the
                // decrypted equivalent). Reuse it instead of slicing the file again
                // — for a 305 MB image that redundant copy was another 305 MB.
                obj._decodedBytes = (streamBytes instanceof Uint8Array)
                    ? streamBytes
                    : bytes.slice(start, primaryEnd);
                obj._decodedBytesExact = true; // raw file bytes — byte-exact by definition
            }
            catch (_) { }
            obj.decoded = obj.stream;
            obj.streamInfo += `, Raw stream used as is`;
            if (filters.length && decodeError) {
                const errMsg = (decodeError && decodeError.message) ? decodeError.message : String(decodeError || 'unknown error');
                obj.streamError = `Decoding failed (${filterLabel}): ${errMsg}`;
            }
            if (/\/Type\s*\/ObjStm\b/.test(dictStr || obj.dict || '')) {
                const preview = obj.decoded.slice(0, 120).replace(/\s+/g, ' ').trim();
                debugInfo.push(`[StreamPeek] ObjStm ${obj.num} ${obj.gen} raw stream ${primaryEnd - start} bytes; first 120 chars: "${preview}"`);
            }
        }
        spanEnd(`extractAndDecodeStream ${obj.num} ${obj.gen}`);
    }
    // Expose extractAndDecodeStream globally for __pdfDrawXObject
    if (typeof window !== 'undefined') {
        window.__pdfExtractAndDecodeStream = extractAndDecodeStream;
    }
    function checkEncryption(txt) {
        if (typeof txt !== 'string' || !txt.length)
            return false;
        const hasEncryptEntry = (chunk) => /\/Encrypt\b\s+(?:\d+\s+\d+\s+R|<<|\[|\/[A-Za-z0-9_.-]+)/.test(chunk || '');
        let pos = txt.lastIndexOf('trailer');
        while (pos !== -1) {
            if (hasEncryptEntry(txt.slice(pos, Math.min(txt.length, pos + 8192))))
                return true;
            pos = txt.lastIndexOf('trailer', pos - 1);
        }
        // PDFs that use xref streams carry trailer entries in the xref stream
        // dictionary rather than a traditional trailer block.
        pos = txt.indexOf('/Type');
        while (pos !== -1) {
            const chunk = txt.slice(Math.max(0, pos - 2048), Math.min(txt.length, pos + 8192));
            if (/\/Type\s*\/XRef\b/.test(chunk) && hasEncryptEntry(chunk))
                return true;
            pos = txt.indexOf('/Type', pos + 5);
        }
        return false;
    }
    // --- Minimal Standard Security Handler (R=2 RC4) support ---
    // Supports user password (including empty) for V=1/2, R=2 (40--128 bit RC4).
    // Decrypts streams on the fly in extractAndDecodeStream. Strings are left as-is.
    (function () {
        // MD5 (compact implementation)
        function md5bytes(input) {
            const sec = ((typeof globalThis !== 'undefined' && globalThis.__SECURITY_TABLES) ||
                (typeof window !== 'undefined' && window.__SECURITY_TABLES) || null);
            if (!sec || typeof sec.md5Bytes !== 'function') {
                throw new Error('MD5 helper missing (expected dist/editor/core/table-map.js)');
            }
            return sec.md5Bytes(input);
        }
        function md5cat() {
            let total = new Uint8Array(0);
            for (const part of arguments) {
                const u8 = (part instanceof Uint8Array) ? part : new Uint8Array(part);
                const tmp = new Uint8Array(total.length + u8.length);
                tmp.set(total, 0);
                tmp.set(u8, total.length);
                total = tmp;
            }
            return md5bytes(total);
        }
        // RC4
        function rc4(key, data) {
            const S = new Uint8Array(256);
            for (let i = 0; i < 256; i++)
                S[i] = i;
            let j = 0;
            for (let i = 0; i < 256; i++) {
                j = (j + S[i] + key[i % key.length]) & 255;
                const t = S[i];
                S[i] = S[j];
                S[j] = t;
            }
            const out = new Uint8Array(data.length);
            let i = 0;
            j = 0;
            for (let n = 0; n < data.length; n++) {
                i = (i + 1) & 255;
                j = (j + S[i]) & 255;
                const t = S[i];
                S[i] = S[j];
                S[j] = t;
                const K = S[(S[i] + S[j]) & 255];
                out[n] = data[n] ^ K;
            }
            return out;
        }
        const PAD = new Uint8Array([0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08, 0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A]);
        function padPassword(pw) {
            const te = new TextEncoder();
            const raw = te.encode(pw || '');
            const out = new Uint8Array(32);
            const n = Math.min(raw.length, 32);
            out.set(raw.subarray(0, n));
            if (n < 32)
                out.set(PAD.subarray(0, 32 - n), n);
            return out;
        }
        function le32(n) { const u8 = new Uint8Array(4); const dv = new DataView(u8.buffer); dv.setInt32(0, n, true); return u8; }
        function parseHex(str) {
            const m = str && str.match(/<([0-9A-Fa-f]+)>/);
            if (!m)
                return new Uint8Array(0);
            const hex = m[1];
            const out = new Uint8Array(hex.length / 2);
            for (let i = 0; i < hex.length; i += 2)
                out[i / 2] = parseInt(hex.substr(i, 2), 16) & 255;
            return out;
        }
        function parseLiteralStringToBytes(lit) {
            // lit includes surrounding parentheses or not; accept both
            let s = String(lit || '');
            if (s[0] === '(' && s[s.length - 1] === ')')
                s = s.slice(1, -1);
            // Decode escapes similar to PDF string rules
            const out = [];
            for (let i = 0; i < s.length; i++) {
                const ch = s[i];
                if (ch === '\\') {
                    i++;
                    if (i >= s.length)
                        break;
                    const n = s[i];
                    if (/[0-7]/.test(n)) {
                        let oct = n;
                        if (/[0-7]/.test(s[i + 1] || '')) {
                            i++;
                            oct += s[i];
                            if (/[0-7]/.test(s[i + 1] || '')) {
                                i++;
                                oct += s[i];
                            }
                        }
                        out.push((parseInt(oct, 8)) & 255);
                        continue;
                    }
                    if (n === 'n') {
                        out.push(0x0A);
                        continue;
                    }
                    if (n === 'r') {
                        out.push(0x0D);
                        continue;
                    }
                    if (n === 't') {
                        out.push(0x09);
                        continue;
                    }
                    if (n === 'b') {
                        out.push(0x08);
                        continue;
                    }
                    if (n === 'f') {
                        out.push(0x0C);
                        continue;
                    }
                    // Escaped parens or backslash
                    out.push(n.charCodeAt(0) & 255);
                    continue;
                }
                else {
                    out.push(ch.charCodeAt(0) & 255);
                }
            }
            return new Uint8Array(out);
        }
        function parsePDFStringOrHexToken(dict, key) {
            // A regex cannot safely parse a PDF literal string: escaped and nested
            // parentheses are legal, and binary owner keys commonly contain them.
            const pos = String(dict || '').search(new RegExp('/' + key + '\\b'));
            if (pos < 0)
                return new Uint8Array(0);
            let start = pos + key.length + 1;
            while (start < dict.length && /\s/.test(dict[start])) start++;
            if (dict[start] === '<') {
                const end = dict.indexOf('>', start + 1);
                return end >= 0 ? parseHex(dict.slice(start, end + 1)) : new Uint8Array(0);
            }
            if (dict[start] !== '(')
                return new Uint8Array(0);
            let depth = 0;
            for (let i = start; i < dict.length; i++) {
                const ch = dict[i];
                if (ch === '\\') { i++; continue; }
                if (ch === '(') depth++;
                else if (ch === ')' && --depth === 0)
                    return parseLiteralStringToBytes(dict.slice(start, i + 1));
            }
            return new Uint8Array(0);
        }
        function findEncryptRef(txt) { const m = txt.match(/\/Encrypt\s+(\d+)\s+(\d+)\s+R/); return m ? { num: +m[1], gen: +m[2] } : null; }
        function findTrailerID(txt) {
            const m = txt.match(/\/ID\s*\[\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\]/);
            if (!m)
                return null;
            const a = m[1];
            const out = new Uint8Array(a.length / 2);
            for (let i = 0; i < a.length; i += 2)
                out[i / 2] = parseInt(a.substr(i, 2), 16) & 255;
            return out;
        }
        async function setupEncryption(password = '', options = null) {
            const setEncryptStatus = (ok, message, extra = null) => {
                if (typeof window === 'undefined')
                    return;
                window.__pdfEncryptionStatus = Object.assign({ ok: !!ok, message: String(message || '') }, extra || {});
            };
            const failEncryption = (message, extra = null) => {
                setEncryptStatus(false, message, extra);
                return false;
            };
            setEncryptStatus(false, 'PDF is encrypted.');
            const encRef = findEncryptRef(fileText);
            if (!encRef) {
                debugInfo.push('[Encrypt] No /Encrypt entry found in trailer.');
                return failEncryption('PDF references encryption, but the /Encrypt entry could not be resolved.');
            }
            // The Encrypt dictionary is explicitly not encrypted. Read it directly
            // from the file first: malformed linearization/xref hints can make the
            // general object loader chase the same unresolved entry indefinitely
            // before a document key exists (seen in Illustrator linearized files).
            // Keep the object-loader path for PDFs whose dictionary cannot be found
            // directly (for example, unusual container layouts).
            let dict = '';
            const directRe = new RegExp(`${encRef.num}\\s+${encRef.gen}\\s+obj([\\s\\S]*?)endobj`);
            const directMatch = directRe.exec(fileText);
            if (directMatch) {
                dict = directMatch[1];
                debugInfo.push('[Encrypt] Parsed /Encrypt dictionary directly from file text.');
            }
            let encObj = null;
            if (!dict) {
                encObj = await getObjectByKey(`${encRef.num} ${encRef.gen}`);
                dict = (encObj === null || encObj === void 0 ? void 0 : encObj.dict) || (encObj === null || encObj === void 0 ? void 0 : encObj.raw) || '';
            }
            if (!dict) {
                // Fallback: locate the Encrypt object directly in the PDF text
                const re = new RegExp(`${encRef.num}\\s+${encRef.gen}\\s+obj([\\s\\S]*?)endobj`);
                const m = re.exec(fileText);
                if (m) {
                    dict = m[1];
                    debugInfo.push('[Encrypt] Fallback: parsed /Encrypt dictionary directly from file text.');
                }
            }
            if (!dict) {
                debugInfo.push('[Encrypt] ERROR: /Encrypt object not found.');
                return failEncryption('PDF is encrypted, but the /Encrypt dictionary could not be read.');
            }
            // --- Public-key (certificate) security handler (§7.6.5) ---
            if (/\/Filter\s*\/Adobe\.PubSec\b/.test(dict)) {
                const pubsec = (typeof window !== 'undefined') ? window.__pdfPubSec : null;
                if (!pubsec || typeof pubsec.setup !== 'function') {
                    debugInfo.push('[Encrypt] Adobe.PubSec detected but pdf-pubsec.js is not loaded.');
                    return failEncryption('PDF is certificate-encrypted (/Adobe.PubSec), but the public-key handler is not loaded.', { filter: 'Adobe.PubSec' });
                }
                try {
                    const res = await pubsec.setup(dict);
                    if (res && res.ok && res.decrypt) {
                        window.__pdfDecrypt = res.decrypt;
                        setEncryptStatus(true, res.status.message, { R: res.decrypt.R, V: res.decrypt.V, pubsec: true });
                        debugInfo.push(`[Encrypt] Enabled Adobe.PubSec (V=${res.decrypt.V}, CFM=${res.decrypt.cf.stmCFM}).`);
                        return true;
                    }
                    // Clean degrade: certificate-encrypted, recipient key required / mismatched.
                    const msg = (res && res.status && res.status.message) ||
                                'PDF is certificate-encrypted; a recipient private key is required.';
                    debugInfo.push('[Encrypt] Adobe.PubSec: ' + msg);
                    return failEncryption(msg, { filter: 'Adobe.PubSec', needKey: !!(res && res.needKey), pubsec: true });
                } catch (e) {
                    debugInfo.push('[Encrypt] Adobe.PubSec setup error: ' + (e && e.message));
                    return failEncryption('PDF is certificate-encrypted (/Adobe.PubSec); handler error: ' + (e && e.message) + '.', { filter: 'Adobe.PubSec', pubsec: true });
                }
            }
            if (!/\/Filter\s*\/Standard\b/.test(dict)) {
                debugInfo.push('[Encrypt] Unsupported /Filter (non-Standard).');
                const filterName = (dict.match(/\/Filter\s*\/([^\s/<>()[\]]+)/) || [])[1] || 'unknown';
                return failEncryption(`PDF is encrypted with unsupported filter /${filterName}.`, { filter: filterName });
            }
            const R = +(dict.match(/\/R\s+(\d+)/) || [])[1] || 0;
            const V = +(dict.match(/\/V\s+(\d+)/) || [])[1] || 0;
            // V=4 dictionaries often put /CF (whose nested /Length is in BYTES)
            // before the top-level encryption /Length (in BITS). Taking the first
            // regex match turned `/Length 16 ... /Length 128` into a 40-bit key.
            // The top-level bit length is the largest encryption-dictionary value.
            const lengthValues = Array.from(dict.matchAll(/\/Length\s+(\d+)/g), m => Number(m[1])).filter(Number.isFinite);
            const L = lengthValues.length ? Math.max(...lengthValues) : 40;
            const O = parsePDFStringOrHexToken(dict, 'O');
            const U = parsePDFStringOrHexToken(dict, 'U');
            const OE = parsePDFStringOrHexToken(dict, 'OE');
            const UE = parsePDFStringOrHexToken(dict, 'UE');
            const Perms = parsePDFStringOrHexToken(dict, 'Perms');
            const P = parseInt((dict.match(/\/P\s+(-?\d+)/) || [])[1] || '-1', 10);
            const id0 = findTrailerID(fileText) || new Uint8Array(0);
            const keyLen = Math.max(5, Math.min(16, L / 8 | 0));
            const encMeta = !/\/EncryptMetadata\s+false\b/i.test(dict);
            debugInfo.push(`[Encrypt] Parsed params: R=${R}, V=${V}, Length=${L}, P=${P}, O.len=${O.length}, U.len=${U.length}, id.len=${id0.length}`);
            // Check if PDF only restricts editing, not viewing
            // For owner-only password PDFs, P is typically negative (most permission bits set)
            // Bit 3 (value 4) = print, bit 5 (value 32) = copy/extract content
            const viewingAllowed = P < 0 || (P & 36) !== 0; // Negative P or bits 3+5 set
            // Try empty password first, else prompt
            let pw = password == null ? '' : String(password);
            function deriveKey_R2(pwStr) {
                const parts = [padPassword(pwStr), O, le32(P), id0];
                if (!encMeta)
                    parts.push(new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF]));
                const digest = md5cat.apply(null, parts);
                return digest.subarray(0, keyLen);
            }
            function deriveKey_R3(pwStr) {
                const parts = [padPassword(pwStr), O, le32(P), id0];
                if (!encMeta)
                    parts.push(new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF]));
                let digest = md5cat.apply(null, parts);
                let k = digest.subarray(0, keyLen);
                for (let i = 0; i < 50; i++) {
                    digest = md5cat(k);
                    k = digest.subarray(0, keyLen);
                }
                return k;
            }
            function deriveKey_R2_fromPadded(padded) {
                const parts = [padded, O, le32(P), id0];
                if (!encMeta)
                    parts.push(new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF]));
                const digest = md5cat.apply(null, parts);
                return digest.subarray(0, keyLen);
            }
            function deriveKey_R3_fromPadded(padded) {
                const parts = [padded, O, le32(P), id0];
                if (!encMeta)
                    parts.push(new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF]));
                let digest = md5cat.apply(null, parts);
                let k = digest.subarray(0, keyLen);
                for (let i = 0; i < 50; i++) {
                    digest = md5cat(k);
                    k = digest.subarray(0, keyLen);
                }
                return k;
            }
            function verify_R2(key) {
                const u = rc4(key, PAD);
                for (let i = 0; i < Math.min(32, U.length); i++) {
                    if (U[i] !== u[i])
                        return false;
                }
                return true;
            }
            function verify_R3(key) {
                let val = md5cat(PAD, id0).slice(0, 16);
                val = rc4(key, val);
                for (let i = 1; i <= 19; i++) {
                    const kk = new Uint8Array(key.length);
                    for (let j = 0; j < kk.length; j++)
                        kk[j] = key[j] ^ i;
                    val = rc4(kk, val);
                }
                for (let i = 0; i < 16; i++) {
                    if (U[i] !== val[i])
                        return false;
                }
                return true;
            }
            
    //=== R=6 (AES-256) ENCRYPTION SUPPORT ===
    // Auto-generated by integrate_r6.js
    let wasmModule_R6 = null;

    async function loadWasmModule_R6() {
        if (wasmModule_R6) return wasmModule_R6;
        try {
            const response = await fetch('./dist/editor/pdf_wasm.wasm');
            const bytes = await response.arrayBuffer();
            const wasm = await WebAssembly.instantiate(bytes, {});
            wasmModule_R6 = wasm.instance.exports;
            console.log('[Encrypt] R=6 WASM module loaded');
            return wasmModule_R6;
        } catch (err) {
            console.error('[Encrypt] Failed to load R=6 WASM:', err);
            throw err;
        }
    }

    function allocateInWasm_R6(wasm, data) {
        const ptr = wasm.wasm_alloc(data.length);
        const memory = new Uint8Array(wasm.memory.buffer, ptr, data.length);
        memory.set(data);
        return { ptr, len: data.length };
    }

    function getWasmOutput_R6(wasm) {
        const ptr = wasm.wasm_output_ptr();
        const len = wasm.wasm_output_len();
        const data = new Uint8Array(wasm.memory.buffer, ptr, len);
        return new Uint8Array(data);
    }

    async function deriveKey_R6(password, encryptParams) {
        console.log('[Encrypt] deriveKey_R6 called');
        const wasm = await loadWasmModule_R6();
        console.log('[Encrypt] WASM module ready');

        const hexEncode = (arr) => Array.from(arr).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('');

        const dictStr = `<<
/Filter /Standard
/V ${encryptParams.V}
/R ${encryptParams.R}
/Length ${encryptParams.Length || 256}
/O <${hexEncode(encryptParams.O)}>
/U <${hexEncode(encryptParams.U)}>
/UE <${hexEncode(encryptParams.UE)}>
/OE <${hexEncode(encryptParams.OE)}>
/CF <<
/StdCF <<
/CFM /AESV3
/Length ${encryptParams.Length || 256}
>>
>>
/StmF /StdCF
/StrF /StdCF
/Perms <${hexEncode(encryptParams.Perms)}>
>>`;

        console.log('[Encrypt] Allocating WASM memory');
        const dictAlloc = allocateInWasm_R6(wasm, new TextEncoder().encode(dictStr));
        const pwdAlloc = allocateInWasm_R6(wasm, new TextEncoder().encode(password));

        console.log('[Encrypt] Calling WASM decrypt function');
        const success = wasm.wasm_try_decrypt_with_password(
            dictAlloc.ptr, dictAlloc.len,
            pwdAlloc.ptr, pwdAlloc.len
        );
        console.log('[Encrypt] WASM function returned:', success);

        console.log('[Encrypt] Freeing memory');
        wasm.wasm_free(dictAlloc.ptr, dictAlloc.len);
        wasm.wasm_free(pwdAlloc.ptr, pwdAlloc.len);

        console.log('[Encrypt] Checking result');
        if (!success) {
            const errPtr = wasm.wasm_last_error_ptr();
            const errLen = wasm.wasm_last_error_len();
            if (errLen > 0) {
                const errData = new Uint8Array(wasm.memory.buffer, errPtr, errLen);
                const errMsg = new TextDecoder().decode(errData);
                throw new Error(errMsg);
            }
            throw new Error('R=6 decryption failed');
        }

        console.log('[Encrypt] Getting output from WASM');
        const output = getWasmOutput_R6(wasm);
        console.log('[Encrypt] Got output, length:', output.length, 'first byte:', output[0]);
        if (output[0] === 0) {
            console.log('[Encrypt] Authentication failed (output[0] = 0)');
            return null; // Password authentication failed
        }

        // Return the 32-byte key (output[1..33])
        const key = output.slice(1, 33);
        console.log('[Encrypt] Returning decryption key, key length:', key.length);
        return key;
    }
    //=== END R=6 SUPPORT ===

    // Try as user password
            let key;
            if (R === 2)
                key = deriveKey_R2(pw);
            else if (R >= 3 && R <= 4)
                key = deriveKey_R3(pw);
            else if (R === 6 && V === 5) {
                // R=6 (AES-256) encryption support - added by integration script
                debugInfo.push('[Encrypt] Using R=6 (AES-256) decryption');
                try {
                    key = await deriveKey_R6(pw, {O, U, OE, UE, Perms, V, R, Length: keyLen * 8});
                    console.log('[Encrypt] deriveKey_R6 returned, key:', key ? key.length + ' bytes' : 'null');
                    if (!key) {
                        debugInfo.push('[Encrypt] R=6 empty password failed, will prompt user');
                        key = new Uint8Array(32); // Dummy key, will be rejected by ok check
                    } else {
                        debugInfo.push('[Encrypt] R=6 key derived successfully');
                        console.log('[Encrypt] Key first 4 bytes:', Array.from(key.slice(0, 4)).map(b => b.toString(16).padStart(2,'0')).join(''));
                    }
                } catch (err) {
                    debugInfo.push('[Encrypt] R=6 error: ' + err.message);
                    return failEncryption('R=6 decryption error: ' + err.message);
                }
            }
            
            else {
                debugInfo.push(`[Encrypt] Unsupported R=${R}`);
                const aesLike = V >= 5 || R >= 5;
                const algoLabel = aesLike ? 'AES-256' : 'unsupported security handler';
                return failEncryption(`PDF is encrypted with unsupported Standard security revision R=${R} (V=${V}, ${algoLabel}).`, { R, V });
            }
            // For R=6, check if we got a real key (not dummy) from successful auth
            let ok = (R === 6) ? (key && key.some(b => b !== 0)) : ((R === 2) ? verify_R2(key) : verify_R3(key));
            console.log('[Encrypt] R=' + R + ', ok=' + ok, 'key has non-zero:', key ? key.some(b => b !== 0) : 'null');
            // If user failed, try owner password recovery with empty password first
            // (handles PDFs with owner-only password / edit-only restrictions)
            if (!ok) {
                try {
                    // Try treating empty password as OWNER to recover user password
                    let ownerKey;
                    if (R === 2) {
                        const digest = md5cat(padPassword(''));
                        ownerKey = digest.subarray(0, 5);
                        const userPadded = rc4(ownerKey, O);
                        const ku = deriveKey_R2_fromPadded(userPadded);
                        if (verify_R2(ku)) {
                            key = ku;
                            ok = true;
                        }
                    }
                    else {
                        let digest = md5cat(padPassword(''));
                        let k = digest.subarray(0, keyLen);
                        for (let i = 0; i < 50; i++) {
                            digest = md5cat(k);
                            k = digest.subarray(0, keyLen);
                        }
                        ownerKey = k;
                        let data = O.slice();
                        for (let i = 19; i >= 0; i--) {
                            const kk = new Uint8Array(ownerKey.length);
                            for (let j = 0; j < kk.length; j++)
                                kk[j] = ownerKey[j] ^ i;
                            data = rc4(kk, data);
                        }
                        const userPadded = data;
                        const ku = deriveKey_R3_fromPadded(userPadded);
                        if (verify_R3(ku)) {
                            key = ku;
                            ok = true;
                        }
                    }
                }
                catch (e) {
                    debugInfo.push(`[Encrypt] Empty owner password recovery failed: ${e && e.message}`);
                }
            }
            // If still not ok, prompt user even if permissions appear permissive
            if (!ok) {
                if (options && options.noPrompt) {
                    return failEncryption('PDF password was incorrect or is required.', { R, V, needPassword: true });
                }
                try {
                    const entered = prompt('PDF is encrypted. Enter password (user or owner):', '');
                    if (entered === null) {
                        debugInfo.push('[Encrypt] Password prompt cancelled.');
                        return failEncryption('PDF is encrypted and password entry was cancelled.', { R, V });
                    }
                    pw = entered.toString();
                    if (R === 2)
                        key = deriveKey_R2(pw);
                    else if (R === 6 && V === 5)
                        key = await deriveKey_R6(pw, {O, U, OE, UE, Perms, V, R, Length: keyLen * 8});
                    else
                        key = deriveKey_R3(pw);
                    ok = (R === 6) ? (key && key.some(b => b !== 0)) : ((R === 2) ? verify_R2(key) : verify_R3(key));
                }
                catch (e) {
                    debugInfo.push(`[Encrypt] Prompt handling failed: ${e && e.message}`);
                    return failEncryption('PDF is encrypted and password prompting failed.', { R, V });
                }
            }
            if (!ok) {
                // Treat entered password as OWNER and recover user padded password from O
                try {
                    // Build owner RC4 key
                    let ownerKey;
                    if (R === 2) {
                        const digest = md5cat(padPassword(pw));
                        ownerKey = digest.subarray(0, 5);
                        // Decrypt O in one pass
                        const userPadded = rc4(ownerKey, O);
                        const ku = deriveKey_R2_fromPadded(userPadded);
                        if (verify_R2(ku)) {
                            key = ku;
                            ok = true;
                        }
                    }
                    else {
                        // R>=3 owner key
                        let digest = md5cat(padPassword(pw));
                        let k = digest.subarray(0, keyLen);
                        for (let i = 0; i < 50; i++) {
                            digest = md5cat(k);
                            k = digest.subarray(0, keyLen);
                        }
                        ownerKey = k;
                        // Decrypt O: 20 iterations with key^i starting from i=19 down to 0
                        let data = O.slice();
                        for (let i = 19; i >= 0; i--) {
                            const kk = new Uint8Array(ownerKey.length);
                            for (let j = 0; j < kk.length; j++)
                                kk[j] = ownerKey[j] ^ i;
                            data = rc4(kk, data);
                        }
                        const userPadded = data; // 32 bytes
                        const ku = deriveKey_R3_fromPadded(userPadded);
                        if (verify_R3(ku)) {
                            key = ku;
                            ok = true;
                        }
                    }
                }
                catch (e) {
                    debugInfo.push(`[Encrypt] Owner path failed: ${e && e.message}`);
                }
            }
            // Parse crypt filters for V=4
            function parseCF(dict) {
                const out = { strCFM: 'V2', stmCFM: 'V2', keyBits: L };
                const m = dict.match(/\/CF\s*<<([\s\S]*?)>>/);
                if (m) {
                    const df = m[1].match(/\/DefaultCryptFilter\s*<<([\s\S]*?)>>/);
                    if (df) {
                        const body = df[1];
                        const cfm = (body.match(/\/CFM\s*\/(\w+)/) || [])[1] || 'V2';
                        const len = +(body.match(/\/Length\s+(\d+)/) || [])[1] || L;
                        out.strCFM = out.stmCFM = cfm;
                        out.keyBits = len;
                    }
                }
                const strF = dict.match(/\/StrF\s*\/(\w+)/);
                const stmF = dict.match(/\/StmF\s*\/(\w+)/);
                if (strF && /Identity/.test(strF[1]))
                    out.strCFM = 'Identity';
                if (stmF && /Identity/.test(stmF[1]))
                    out.stmCFM = 'Identity';
                return out;
            }
            const cf = parseCF(dict);
            if (!ok) {
                debugInfo.push('[Encrypt] Final verification failed; incorrect password or unsupported encryption.');
                alert('Password incorrect or unsupported encryption.');
                return failEncryption('PDF password was incorrect or this encryption mode is unsupported.', { R, V });
            }
            window.__pdfDecrypt = { enabled: true, R, V, key, keyLen, cf };
            setEncryptStatus(true, `PDF decrypted with Standard security revision R=${R}.`, { R, V });
            debugInfo.push(`[Encrypt] Enabled R=${R} (V=${V}), StrF=${cf.strCFM}, StmF=${cf.stmCFM}`);
            // ── ISO/TS 32004 PDF MAC verify-on-open (Standalone) ──────────────
            // For V5/R6 the recovered `key` IS the file encryption key (IKM for §6.4).
            try { await verifyPdfMacOnOpen(dict, key, V); }
            catch (e) { debugInfo.push('[MAC] verify error: ' + (e && e.message)); }
            return true;
        }

        // Verify (or flag the absence of) an ISO/TS 32004 Standalone PDF MAC token
        // against the just-recovered file encryption key. Surfaces the result on
        // window.__pdfMacStatus and the console; never blocks opening the document.
        async function verifyPdfMacOnOpen(encDictText, fileKey, V) {
            const setStatus = (s) => { try { window.__pdfMacStatus = s; } catch (_) { } return s; };
            const rawBytes = (typeof window !== 'undefined' && window.__pdfFileBytes) || null;
            const mac = (typeof window !== 'undefined') ? window.__pdfMac : null;
            const ops = (typeof window !== 'undefined') ? window.__pdfPageOps : null;
            // Detect "MAC required" (Perms bit 13 = 0). The decrypted Perms was already
            // used for the doc key; here we only look at the presence of AuthCode and
            // whether the Encrypt dict opted into MAC via /KDFSalt.
            const hasAuthCode = !!(rawBytes && /\/AuthCode\s*<</.test(new TextDecoder('latin1').decode(rawBytes)));
            const hasKdfSalt = /\/KDFSalt\b/.test(encDictText || '');
            if (!hasAuthCode) {
                // No token present. If the document opted into MAC (KDFSalt) it is a
                // "MAC required but missing" condition worth flagging.
                const reason = hasKdfSalt
                    ? 'Encrypt dict declares /KDFSalt but no /AuthCode token is present — MAC required but missing'
                    : 'no PDF MAC token present';
                if (hasKdfSalt) console.warn('[MAC] ' + reason);
                return setStatus({ present: false, verified: false, reason });
            }
            if (!mac || !ops || typeof ops.verifyMac !== 'function') {
                const reason = 'PDF MAC token present but pdf-mac.js/pdf-page-ops.js verifier unavailable';
                console.warn('[MAC] ' + reason);
                return setStatus({ present: true, verified: false, reason });
            }
            if (V < 5 || !fileKey || fileKey.length !== 32) {
                const reason = 'PDF MAC requires V>=5 with a 32-byte file key; cannot verify';
                console.warn('[MAC] ' + reason);
                return setStatus({ present: true, verified: false, reason });
            }
            // KDFSalt is a direct byte string on the (unencrypted) Encrypt dict.
            let kdfSalt = null;
            const hx = encDictText.match(/\/KDFSalt\s*<([0-9A-Fa-f\s]*)>/);
            if (hx) {
                const clean = hx[1].replace(/[^0-9A-Fa-f]/g, '');
                kdfSalt = new Uint8Array(clean.length / 2);
                for (let i = 0; i < kdfSalt.length; i++) kdfSalt[i] = parseInt(clean.substr(i * 2, 2), 16) & 0xff;
            } else {
                const lit = encDictText.match(/\/KDFSalt\s*\(/);
                if (lit) kdfSalt = parseLiteralStringToBytes(encDictText.slice(encDictText.indexOf('(', encDictText.indexOf('/KDFSalt'))));
            }
            if (!kdfSalt || kdfSalt.length !== 32) {
                const reason = 'PDF MAC token present but /KDFSalt is missing or not 32 bytes';
                console.warn('[MAC] ' + reason);
                return setStatus({ present: true, verified: false, reason });
            }
            const res = await ops.verifyMac(rawBytes, fileKey, kdfSalt);
            const status = { present: !!res.present, verified: !!res.verified, reason: res.reason || '', byteRange: res.byteRange || null };
            if (status.verified) console.log('[MAC] INTACT — ISO/TS 32004 PDF MAC verified (' + status.reason + ')');
            else console.warn('[MAC] TAMPERED / invalid — ' + status.reason);
            debugInfo.push('[MAC] ' + (status.verified ? 'verified' : 'FAILED') + ': ' + status.reason);
            return setStatus(status);
        }
        window.__setupPdfEncryption = setupEncryption;
        window.__rc4 = rc4;
        window.__md5 = md5bytes;
    })();
    async function expandObjStm(obj) {
        if (!/\/ObjStm\b/.test(obj.dict || ''))
            return;
        if (!obj.decoded) {
            debugInfo.push(`[expandObjStm] No decoded stream for /ObjStm ${obj.num} ${obj.gen}`);
            return;
        }
        const N_match = obj.dict.match(/\/N\s+(\d+)/);
        const F_match = obj.dict.match(/\/First\s+(\d+)/);
        const N = N_match ? +N_match[1] : 0;
        const F = F_match ? +F_match[1] : 0;
        if (!N || !F) {
            debugInfo.push(`[expandObjStm] Missing /N or /First in ${obj.num} ${obj.gen}`);
            return;
        }
        // Robust header parsing: use bytes, then extract only integer tokens
        const headerBytes = obj._decodedBytes ? obj._decodedBytes.subarray(0, Math.min(F, obj._decodedBytes.length))
            : new TextEncoder().encode(obj.decoded.slice(0, F));
        const headerPreview = new TextDecoder('latin1').decode(headerBytes);
        debugInfo.push(`[expandObjStm] /ObjStm ${obj.num} ${obj.gen} N=${N} F=${F}, header preview: "${headerPreview}"`);
        const wasm = getPdfWasmApi();
        let parsedEntries = [];
        if (wasm && typeof wasm.parseObjStreamHeader === 'function') {
            try {
                const bytes = obj._decodedBytes ? obj._decodedBytes : new TextEncoder().encode(obj.decoded);
                parsedEntries = wasm.parseObjStreamHeader(bytes, F, N);
            }
            catch (_a) { }
        }
        const numTokens = parsedEntries.length > 0
            ? parsedEntries.flatMap(entry => [entry.objNum, entry.offset])
            : (headerPreview.match(/-?\d+/g) || []).map(s => parseInt(s, 10));
        if (numTokens.length < 2) {
            debugInfo.push(`[expandObjStm] No numeric tokens found in header; cannot expand ${obj.num} ${obj.gen}`);
            return;
        }
        let effectiveN = N;
        if (numTokens.length < N * 2) {
            effectiveN = Math.floor(numTokens.length / 2);
            debugInfo.push(`[expandObjStm] Header provides only ${numTokens.length} ints; proceeding with ${effectiveN} of ${N} objects.`);
        }
        const header = numTokens.slice(0, effectiveN * 2);
        let extractedCount = 0;
        for (let i = 0; i < effectiveN; i++) {
            const num = header[2 * i];
            const off = header[2 * i + 1];
            const start = F + off;
            const end = (i === effectiveN - 1) ? obj.decoded.length : F + header[2 * (i + 1) + 1];
            if (isNaN(num) || isNaN(off) || start < F || start > obj.decoded.length || start > end) {
                debugInfo.push(`[expandObjStm] Invalid entry at index ${i}: num=${num}, off=${off}, start=${start}, end=${end}`);
                continue;
            }
            const body = obj.decoded.slice(start, end).trim();
            if (body) {
                store(num, 0, body, 'objstm');
                extractedCount++;
            }
            else {
                debugInfo.push(`[expandObjStm] Empty body for obj ${num} at index ${i}`);
            }
        }
        debugInfo.push(`[expandObjStm] Expanded /ObjStm ${obj.num} ${obj.gen}: extracted ${extractedCount} of ${N} objects`);
    }
    async function processObjStmIfNeeded(objNum, gen) {
        const entry = xrefEntries.get(objNum);
        if (!entry || entry.type !== 'compressed')
            return;
        const objStmNum = entry.objStm;
        // Resolve generation for the object stream from xref if available (default 0)
        const hostEntry = xrefEntries.get(objStmNum);
        const objStmGen = hostEntry && hostEntry.type === 'in-use' ? (hostEntry.gen >>> 0) : 0;
        const objStmKey = `${objStmNum} ${objStmGen}`;
        if (objStmProcessing.has(objStmKey)) {
            debugInfo.push(`[LazyLoad] Detected recursive /ObjStm cycle at ${objStmKey}; skipping to avoid infinite loop`);
            return;
        }
        objStmProcessing.add(objStmKey);
        try {
            await loadObject(objStmNum, objStmGen);
        }
        finally {
            objStmProcessing.delete(objStmKey);
        }
        const objStm = objects.get(objStmKey);
        if (!objStm) {
            debugInfo.push(`[LazyLoad] /ObjStm ${objStmKey} not found for obj ${objNum} ${gen}`);
            return;
        }
        // Guard: ensure this really is an object stream
        if (!/\/ObjStm\b/.test(objStm.dict || '')) {
            debugInfo.push(`[LazyLoad] Target ${objStmKey} is not /ObjStm; skipping.`);
            return;
        }
        if (objStm.processed && objStm.decoded && objStm._expanded)
            return;
        debugInfo.push(`[LazyLoad] Decompressing /ObjStm ${objStmKey} for obj ${objNum} ${gen}`);
        spanStart(`ObjStm decode ${objStm.num} ${objStm.gen}`);
        await extractAndDecodeStream(objStm, fileBytes, fileTextRaw);
        spanEnd(`ObjStm decode ${objStm.num} ${objStm.gen}`);
        objStm.processed = true;
        if (objStm.decoded) {
            debugInfo.push(`[LazyLoad] /ObjStm ${objStmKey} decoded, expanding objects.`);
            spanStart(`ObjStm expand ${objStm.num} ${objStm.gen}`);
            await expandObjStm(objStm);
            spanEnd(`ObjStm expand ${objStm.num} ${objStm.gen}`);
            objStm._expanded = true;
        }
        else {
            debugInfo.push(`[LazyLoad] Failed to decode /ObjStm ${objStmKey}: ${objStm.streamError || 'No decoded stream'}`);
        }
    }
    function readBytes(bytes, start, length) {
        const utils = (typeof window !== 'undefined' && window.__pdfXrefUtils) || (typeof globalThis !== 'undefined' && globalThis.__pdfXrefUtils);
        if (utils && typeof utils.readBytes === 'function') {
            return utils.readBytes(bytes, start, length);
        }
        let val = 0;
        for (let i = 0; i < length; i++)
            val = val * 256 + bytes[start + i];
        return val;
    }
    function parseTraditionalXref(xrefText) {
        const utils = (typeof window !== 'undefined' && window.__pdfXrefUtils) || (typeof globalThis !== 'undefined' && globalThis.__pdfXrefUtils);
        if (utils && typeof utils.parseTraditionalXref === 'function') {
            utils.parseTraditionalXref(xrefText, xrefEntries, debugInfo);
            return;
        }
        const lines = xrefText.split(/\r?\n/);
        let i = 0;
        while (i < lines.length) {
            const line = lines[i].trim();
            if (line === 'xref') {
                i++;
                continue;
            }
            const subsectionMatch = line.match(/^(\d+)\s+(\d+)$/);
            if (subsectionMatch) {
                const firstObj = parseInt(subsectionMatch[1], 10);
                const numObjs = parseInt(subsectionMatch[2], 10);
                for (let j = 0; j < numObjs; j++) {
                    i++;
                    const entryLine = lines[i] && lines[i].trim();
                    if (!entryLine)
                        continue;
                    const entryMatch = entryLine.match(/^(\d{10}) (\d{5}) ([fn])$/);
                    if (entryMatch) {
                        const offset = parseInt(entryMatch[1], 10);
                        const gen = parseInt(entryMatch[2], 10);
                        const status = entryMatch[3];
                        const objNum = firstObj + j;
                        if (!xrefEntries.has(objNum)) {
                            if (status === 'f')
                                xrefEntries.set(objNum, { type: 'free', nextFree: offset, gen });
                            else if (status === 'n')
                                xrefEntries.set(objNum, { type: 'in-use', offset, gen });
                        }
                    }
                }
            }
            i++;
        }
        debugInfo.push(`Parsed ${xrefEntries.size} entries from traditional xref table`);
    }
    function normalizeMalformedDict(bodyStr) {
        let s = (bodyStr || '').trim();
        // Remove stray angle brackets around refs/arrays
        // s = s
        //   .replace(/<\s*(\d+\s+\d+\s+R)\s*>+/g, '$1')
        //   .replace(/<\s*([[^]]*?])\s*>+/g, '$1');
        // Space between "R" and next name: "5 0 R/Font" -> "5 0 R /Font"
        // s = s.replace(/(\d+\s+\d+\s+R)(?=\/)/g, '$1 ');
        // Space between name and ref: "/Contents5 0 R" -> "/Contents 5 0 R"
        // s = s.replace(/\/([A-Za-z0-9\-\+]+)(?=\s*\d+\s+\d+\s+R)/g, '/$1 ');
        // Add a space when a name is jammed onto prior token: "...R/Parent" -> "...R /Parent"
        // s = s.replace(/([^<>\s])\/([A-Za-z])/g, '$1 /$2');
        // Cases like "/Font <4 0 R>>>>" -> "/Font 4 0 R"
        // s = s.replace(/\/(\w+)\s*<\s*(\d+\s+\d+\s+R)\s*>+/g, '/$1 $2');
        // Collapse overlong closers
        // s = s.replace(/>>{3,}/g, '>>');
        // Ensure it's wrapped as a dictionary
        // if (!/<<[\s\S]*>>/.test(s)) s = `<< ${s.trim()} >>`;
        return s;
    }
    function parseXrefStream(xrefStreamObj) {
        const utils = (typeof window !== 'undefined' && window.__pdfXrefUtils) || (typeof globalThis !== 'undefined' && globalThis.__pdfXrefUtils);
        if (utils && typeof utils.parseXrefStream === 'function') {
            utils.parseXrefStream(xrefStreamObj, xrefEntries, debugInfo);
            return;
        }
        if (!xrefStreamObj.decoded) {
            debugInfo.push(`Cannot parse XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen}: not decoded.`);
            return;
        }
        const dict = xrefStreamObj.dict;
        const wMatch = dict.match(/\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/);
        const indexMatch = dict.match(/\/Index\s*\[([^]]*)\]/);
        const sizeMatch = dict.match(/\/Size\s+(\d+)/);
        if (!wMatch) {
            debugInfo.push(`XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen} missing /W field.`);
            return;
        }
        const W = wMatch.slice(1, 4).map(Number);
        const Index = indexMatch ? indexMatch[1].trim().split(/\s+/).map(Number).filter(n => !isNaN(n)) : [0, sizeMatch ? parseInt(sizeMatch[1]) : 0];
        const data = new Uint8Array(xrefStreamObj.decoded.length);
        for (let i = 0; i < xrefStreamObj.decoded.length; i++)
            data[i] = xrefStreamObj.decoded.charCodeAt(i);
        const [w0, w1, w2] = W;
        const entrySize = w0 + w1 + w2;
        let byteIdx = 0;
        for (let i = 0; i < Index.length; i += 2) {
            const startObj = Index[i];
            const count = Index[i + 1];
            for (let j = 0; j < count; j++) {
                if (byteIdx + entrySize > data.length)
                    break;
                const type = w0 ? readBytes(data, byteIdx, w0) : 1;
                const field1 = readBytes(data, byteIdx + w0, w1);
                const field2 = readBytes(data, byteIdx + w0 + w1, w2);
                byteIdx += entrySize;
                const objNum = startObj + j;
                if (!xrefEntries.has(objNum)) {
                    if (type === 0)
                        xrefEntries.set(objNum, { type: 'free', nextFree: field1, gen: field2 });
                    else if (type === 1)
                        xrefEntries.set(objNum, { type: 'in-use', offset: field1, gen: field2 });
                    else if (type === 2)
                        xrefEntries.set(objNum, { type: 'compressed', objStm: field1, index: field2 });
                }
            }
        }
        debugInfo.push(`Parsed ${xrefEntries.size} entries from XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen}`);
    }
            return { store, parseObjectAtOffset, loadObject, getObjectByKey, findKeywordBytes, extractDictAndStreamBoundsRough, resolveIndirectLength, parseFilters, getPdfWasmApi, decodeStreamBytesByFilters, decodeFlateBytes, asciiHexDecodeBytes, ascii85DecodeBytes, lzwDecodeBytes, extractAndDecodeStream, checkEncryption, expandObjStm, processObjStmIfNeeded, readBytes, parseTraditionalXref, normalizeMalformedDict, parseXrefStream };
        }
    }).call(ctx);
};
