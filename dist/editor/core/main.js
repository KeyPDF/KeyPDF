"use strict";
"use strict";
// Note: MAX_RECURSION_DEPTH accessed from window.__pdfUtils (loaded from utils.js)
const overlayRenderer = (function () {
    if (typeof renderEngineResultOverlay === 'function')
        return renderEngineResultOverlay;
    return function fallbackOverlay(ctx, result, bounds) {
        if (!result || result.ok || !ctx || !bounds)
            return;
        ctx.save();
        ctx.strokeStyle = 'rgba(255,0,0,0.8)';
        ctx.lineWidth = 2;
        ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
        ctx.restore();
    };
})();
// CFF parsing is centralized in dist/editor/text/cff.js
function __getCFFApi() {
    const source = (typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
    return {
        parseCFFFont: source && typeof source.__parseCFFFontNative === 'function'
            ? source.__parseCFFFontNative
            : (source && typeof source.parseCFFFont === 'function' && source.parseCFFFont !== parseCFFFont ? source.parseCFFFont : null),
        decodeCharStringProgram: source && typeof source.__decodeCharStringProgramNative === 'function'
            ? source.__decodeCharStringProgramNative
            : (source && typeof source.decodeCharStringProgram === 'function' && source.decodeCharStringProgram !== decodeCharStringProgram ? source.decodeCharStringProgram : null),
        parseCFFCharString: source && typeof source.__parseCFFCharStringNative === 'function'
            ? source.__parseCFFCharStringNative
            : (source && typeof source.parseCFFCharString === 'function' && source.parseCFFCharString !== parseCharString ? source.parseCFFCharString : null)
    };
}
function parseCFFFont(byteArray, forceCID = false) {
    const api = __getCFFApi();
    if (!api.parseCFFFont) {
        throw new Error('CFF parser not available (expected dist/editor/text/cff.js)');
    }
    const source = typeof window !== 'undefined' ? window : globalThis;
    const bytes = byteArray instanceof Uint8Array ? byteArray : new Uint8Array(byteArray || 0);
    const cache = source.__kpParsedCffCache instanceof Map
        ? source.__kpParsedCffCache
        : (source.__kpParsedCffCache = new Map());
    let hash = 2166136261;
    for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 16777619);
    const key = `${bytes.length}:${hash >>> 0}:${forceCID ? 1 : 0}`;
    const bucket = cache.get(key);
    if (Array.isArray(bucket)) {
        for (const entry of bucket) {
            const saved = entry.bytes;
            let equal = saved.length === bytes.length;
            for (let i = 0; equal && i < bytes.length; i++) equal = saved[i] === bytes[i];
            if (equal) return entry.parsed;
        }
    }
    const parsed = api.parseCFFFont(bytes, forceCID);
    const entry = { bytes: bytes.slice(), parsed };
    if (Array.isArray(bucket)) bucket.push(entry);
    else cache.set(key, [entry]);
    return parsed;
}
function decodeCharStringProgram(bytes) {
    const api = __getCFFApi();
    if (!api.decodeCharStringProgram) {
        throw new Error('CFF decoder not available (expected dist/editor/text/cff.js)');
    }
    return api.decodeCharStringProgram(bytes);
}
function parseCharString(name, text, subrs, globalSubrs, globalBias) {
    const api = __getCFFApi();
    if (!api.parseCFFCharString) {
        throw new Error('CFF charstring parser not available (expected dist/editor/text/cff.js)');
    }
    return api.parseCFFCharString(name, text, subrs, globalSubrs, globalBias);
}
function toLatin1String(input) {
    if (typeof input === 'string') {
        return input;
    }
    if (input instanceof Uint8Array) {
        let result = '';
        const chunkSize = 0x7fff; // avoid call stack limits
        for (let i = 0; i < input.length; i += chunkSize) {
            const slice = input.subarray(i, Math.min(i + chunkSize, input.length));
            result += String.fromCharCode.apply(null, Array.from(slice));
        }
        return result;
    }
    if (input instanceof ArrayBuffer) {
        return toLatin1String(new Uint8Array(input));
    }
    if (Array.isArray(input)) {
        const u8 = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++)
            u8[i] = Number(input[i]) & 255;
        return toLatin1String(u8);
    }
    return String(input !== null && input !== void 0 ? input : '');
}
function toUint8Array(input) {
    if (input instanceof Uint8Array)
        return input;
    if (input instanceof ArrayBuffer)
        return new Uint8Array(input);
    if (Array.isArray(input)) {
        const out = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++)
            out[i] = Number(input[i]) & 255;
        return out;
    }
    if (typeof input === 'string') {
        const str = input;
        const u8 = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++)
            u8[i] = str.charCodeAt(i) & 255;
        return u8;
    }
    return new Uint8Array(0);
}
const __pdfAsciiCache = new Map();
function asciiBytes(str) {
    const key = typeof str === 'string' ? str : toLatin1String(str);
    if (__pdfAsciiCache.has(key))
        return __pdfAsciiCache.get(key);
    const u8 = toUint8Array(key);
    __pdfAsciiCache.set(key, u8);
    return u8;
}
// Global definition to ensure availability in all scopes.
const __pdfStreamToken = (() => {
    const ascii = str => {
        if (str instanceof Uint8Array)
            return str;
        const text = toLatin1String(str);
        const u8 = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++)
            u8[i] = text.charCodeAt(i) & 255;
        return u8;
    };
    return {
        stream: ascii('stream'),
        endstream: ascii('endstream'),
        endobj: ascii('endobj')
    };
})();
const TEXT_SEARCH_TIGHT = 256;
const TEXT_SEARCH_WIDE = 8192;
const MAX_TEXT_STREAM_SCAN = 1 << 20; // 1 MB safeguard for text-based scanning
function __pdfIsWhitespaceByte(b) {
    return b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
}
function __pdfFindDelimited(bytes, token, start) {
    if (!bytes || !token || token.length === 0)
        return -1;
    const len = bytes.length;
    let pos = Math.max(0, start | 0);
    while (pos >= 0 && pos < len) {
        const searchEnd = len - token.length;
        // TypedArray#indexOf performs the long first-byte scan in native code.
        // Only compare the remaining few token bytes at actual candidates.
        let candidate = bytes.indexOf(token[0], pos);
        while (candidate !== -1 && candidate <= searchEnd) {
            let ok = true;
            for (let j = 1; j < token.length; j++) {
                if (bytes[candidate + j] !== token[j]) { ok = false; break; }
            }
            if (ok) break;
            candidate = bytes.indexOf(token[0], candidate + 1);
        }
        if (candidate === -1 || candidate > searchEnd)
            return -1;
        const beforeOk = candidate === 0 || __pdfIsWhitespaceByte(bytes[candidate - 1]);
        const afterIdx = candidate + token.length;
        const afterOk = afterIdx >= len || __pdfIsWhitespaceByte(bytes[afterIdx]);
        if (beforeOk && afterOk)
            return candidate;
        pos = candidate + 1;
    }
    return -1;
}
function __pdfKeywordHasBoundaries(text, index, len) {
    const before = index <= 0 ? 32 : text.charCodeAt(index - 1);
    const afterIdx = index + len;
    const after = afterIdx >= text.length ? 32 : text.charCodeAt(afterIdx);
    return __pdfIsWhitespaceByte(before) && __pdfIsWhitespaceByte(after);
}
function __pdfFindKeywordInText(text, keyword, start, limit) {
    if (typeof text !== 'string' || !text.length)
        return -1;
    const len = text.length;
    let from = Math.max(0, start | 0);
    const stop = typeof limit === 'number' && isFinite(limit) ? Math.min(limit, len) : len;
    const needleLen = keyword.length;
    while (from < stop) {
        const idx = text.indexOf(keyword, from);
        if (idx === -1 || idx >= stop)
            return -1;
        if (__pdfKeywordHasBoundaries(text, idx, needleLen))
            return idx;
        from = idx + 1;
    }
    return -1;
}
function __pdfEscapeRegexLiteral(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function __pdfFindObjectHeaderInText(text, num, gen, start, limit) {
    if (typeof text !== 'string' || !text.length)
        return -1;
    const from = Math.max(0, start | 0);
    const stop = typeof limit === 'number' && isFinite(limit) ? Math.min(limit, text.length) : text.length;
    if (from >= stop)
        return -1;
    const slice = text.slice(from, stop);
    const pattern = new RegExp(`(?:^|[\\u0000\\u0009\\u000A\\u000C\\u000D\\u0020])(${__pdfEscapeRegexLiteral(String(num))}\\s+${__pdfEscapeRegexLiteral(String(gen))}\\s+obj)(?=$|[^A-Za-z0-9])`);
    const match = pattern.exec(slice);
    if (!match)
        return -1;
    const relative = match.index + match[0].length - match[1].length;
    return from + relative;
}
function __pdfFindObjectHeaderInBytes(bytes, num, gen, start, limit) {
    if (!(bytes instanceof Uint8Array) || !bytes.length)
        return -1;
    const from = Math.max(0, start | 0);
    const stop = typeof limit === 'number' && isFinite(limit) ? Math.min(limit, bytes.length) : bytes.length;
    if (from >= stop)
        return -1;
    const numToken = asciiBytes(String(num));
    const genToken = asciiBytes(String(gen));
    const objToken = asciiBytes('obj');
    const matchesTokenAt = (offset, token) => {
        if (offset < 0 || offset + token.length > stop)
            return false;
        for (let i = 0; i < token.length; i++) {
            if (bytes[offset + i] !== token[i])
                return false;
        }
        return true;
    };
    for (let pos = from; pos < stop; pos++) {
        const beforeOk = pos === 0 || __pdfIsWhitespaceByte(bytes[pos - 1]);
        if (!beforeOk || !matchesTokenAt(pos, numToken))
            continue;
        let cursor = pos + numToken.length;
        if (cursor >= stop || !__pdfIsWhitespaceByte(bytes[cursor]))
            continue;
        while (cursor < stop && __pdfIsWhitespaceByte(bytes[cursor]))
            cursor++;
        if (!matchesTokenAt(cursor, genToken))
            continue;
        cursor += genToken.length;
        if (cursor >= stop || !__pdfIsWhitespaceByte(bytes[cursor]))
            continue;
        while (cursor < stop && __pdfIsWhitespaceByte(bytes[cursor]))
            cursor++;
        if (!matchesTokenAt(cursor, objToken))
            continue;
        const after = cursor + objToken.length;
        if (after < stop) {
            const next = bytes[after];
            const isAsciiAlphaNum = (next >= 48 && next <= 57) || (next >= 65 && next <= 90) || (next >= 97 && next <= 122);
            if (isAsciiAlphaNum)
                continue;
        }
        return pos;
    }
    return -1;
}
function __pdfFindObjectEnd(bytes, start, textSource) {
    if (!(bytes instanceof Uint8Array))
        return -1;
    const text = (typeof textSource === 'string' && textSource.length === bytes.length) ? textSource : null;
    if (text) {
        let pos = Math.max(0, start | 0);
        const limit = Math.min(text.length, pos + MAX_TEXT_STREAM_SCAN);
        while (pos < limit) {
            const endObjPos = __pdfFindKeywordInText(text, 'endobj', pos, limit);
            if (endObjPos === -1)
                break;
            const streamPos = __pdfFindKeywordInText(text, 'stream', pos, endObjPos);
            if (streamPos !== -1 && streamPos < endObjPos) {
                const endStreamPos = __pdfFindKeywordInText(text, 'endstream', streamPos + 6, limit);
                if (endStreamPos === -1)
                    return -1;
                pos = endStreamPos + 'endstream'.length;
                while (pos < text.length && __pdfIsWhitespaceByte(text.charCodeAt(pos)))
                    pos++;
                continue;
            }
            return endObjPos;
        }
    }
    const len = bytes.length;
    let pos = Math.max(0, start | 0);
    while (pos >= 0 && pos < len) {
        const endObjPos = __pdfFindDelimited(bytes, __pdfStreamToken.endobj, pos);
        if (endObjPos === -1)
            return -1;
        const streamPos = __pdfFindDelimited(bytes, __pdfStreamToken.stream, pos);
        if (streamPos !== -1 && streamPos < endObjPos) {
            const afterStream = streamPos + __pdfStreamToken.stream.length;
            const endStreamPos = __pdfFindDelimited(bytes, __pdfStreamToken.endstream, afterStream);
            if (endStreamPos === -1)
                return -1;
            pos = endStreamPos + __pdfStreamToken.endstream.length;
            continue;
        }
        return endObjPos;
    }
    return -1;
}
function __pdfFindMalformedObjectEnd(bytes, start, textSource) {
    if (!(bytes instanceof Uint8Array))
        return -1;
    const text = (typeof textSource === 'string' && textSource.length === bytes.length) ? textSource : null;
    if (text) {
        const limit = Math.min(text.length, Math.max(start + 1, (start | 0) + MAX_TEXT_STREAM_SCAN));
        const markers = ['xref', 'trailer', 'startxref', '%%EOF'];
        let best = -1;
        for (const marker of markers) {
            const idx = __pdfFindKeywordInText(text, marker, start, limit);
            if (idx !== -1 && (best === -1 || idx < best))
                best = idx;
        }
        if (best !== -1)
            return best;
    }
    const markerBytes = [
        __pdfStreamToken.xref,
        __pdfStreamToken.trailer,
        __pdfStreamToken.startxref,
        asciiBytes('%%EOF'),
    ];
    let best = -1;
    for (const marker of markerBytes) {
        const idx = __pdfFindDelimited(bytes, marker, start);
        if (idx !== -1 && (best === -1 || idx < best))
            best = idx;
    }
    return best;
}
if (typeof window.collectIndirectObjects !== 'function') {
    window.collectIndirectObjects = function (txt, bytes) {
        if (typeof txt !== 'string' || !txt.length)
            return;
        if (!(bytes instanceof Uint8Array) || bytes.length !== txt.length) {
            const buf = new Uint8Array(txt.length);
            for (let i = 0; i < txt.length; i++)
                buf[i] = txt.charCodeAt(i) & 255;
            bytes = buf;
        }
        const re = /(\d+)\s+(\d+)\s+obj\b/gm;
        let m;
        while ((m = re.exec(txt))) {
            const num = parseInt(m[1], 10);
            const gen = parseInt(m[2], 10);
            const bodyStart = m.index + m[0].length;
            const endIdx = __pdfFindObjectEnd(bytes, bodyStart, txt);
            if (endIdx === -1) {
                re.lastIndex = bodyStart;
                continue;
            }
            const body = txt.slice(bodyStart, endIdx).trim();
            if (typeof store === 'function') {
                store(num, gen, body, 'scan', m.index);
            }
            else {
                (window.__pendingPdfObjects || (window.__pendingPdfObjects = [])).push([num, gen, body]);
            }
            re.lastIndex = endIdx + __pdfStreamToken.endobj.length;
        }
    };
    // Helper that initPDFExplorer can call to import any pending objects
    window.__flushPendingPdfObjects = function (storeFn) {
        const list = window.__pendingPdfObjects || [];
        for (const [n, g, b] of list)
            storeFn(n, g, b);
        window.__pendingPdfObjects = [];
    };
}
function initPDFExplorer() {
    if (initPDFExplorer._initialized) return;
    initPDFExplorer._initialized = true;
    // === Performance utilities ===
    const __perf = { log: [], spans: new Map(), sections: [] };
    const shouldLogPerf = () => typeof window !== 'undefined' && window.PDF_PERF_LOGS === true;
    const perfLog = (...args) => {
        if (shouldLogPerf())
            console.log(...args);
    };
    function mark(label) {
        const t = performance.now();
        __perf.log.push({ label, t });
        try {
            perfLog(`[Perf] ${label} @ ${t.toFixed(2)}ms`);
        }
        catch { }
    }
    function spanStart(label) {
        if (!shouldLogPerf())
            return;
        __perf.spans.set(label, performance.now());
    }
    function spanEnd(label) {
        if (!shouldLogPerf())
            return 0;
        const t0 = __perf.spans.get(label);
        if (t0 != null) {
            const dt = performance.now() - t0;
            __perf.sections.push({ label, ms: dt });
            __perf.spans.delete(label);
            try {
                perfLog(`[Perf] ${label} took ${dt.toFixed(2)}ms`);
            }
            catch { }
            return dt;
        }
        return 0;
    }
    // Make performance functions globally accessible
    window.spanStart = spanStart;
    window.spanEnd = spanEnd;
    function showPerfSummary() {
        if (!shouldLogPerf())
            return;
        console.log("=== Performance Summary ===");
        for (let i = 1; i < __perf.log.length; i++) {
            const prev = __perf.log[i - 1], cur = __perf.log[i];
            console.log(`${cur.label} took ${(cur.t - prev.t).toFixed(2)}ms`);
        }
        if (__perf.log.length > 1) {
            const total = __perf.log[__perf.log.length - 1].t - __perf.log[0].t;
            console.log(`TOTAL: ${total.toFixed(2)}ms`);
        }
        if (__perf.sections.length) {
            const sorted = __perf.sections.slice().sort((a, b) => b.ms - a.ms).slice(0, 10);
            console.log("--- Slowest sections ---");
            for (const s of sorted)
                console.log(`${s.label}: ${s.ms.toFixed(2)}ms`);
        }
    }
    const $file = document.getElementById('file');
    const $pages = document.getElementById('pageSel');
    const $pageJumpInput = document.getElementById('pageJumpInput');
    const $pageJumpBtn = document.getElementById('pageJumpBtn');
    const $rootBtn = document.getElementById('rootBtn');
    const $attachmentsBtn = document.getElementById('attachmentsBtn');
    const $fontsBtn = document.getElementById('fontsBtn');
    const $debugBtn = document.getElementById('debugBtn');
    const $backBtn = document.getElementById('backBtn');
    const $out = document.getElementById('out');
    const $dropOverlay = document.getElementById('dropOverlay');
    const objects = new Map();
    const pages = [];
    const fontCache = new Map();
    const fontEntryByRef = new Map();
    let rootKey = '';
    let debugInfo = [];
    let advancedAnalyzer = null;
    let pdfAnalyzerWorker = null;
    let pdfAnalyzerWorkerRequestSeq = 1;
    const analyzerWorkerPending = new Map();
    const LATIN1_DECODER = new TextDecoder('latin1');
    if (typeof window !== 'undefined') {
        window.__pdfAppendDebug = function (...msgs) {
            // Debug capture is OPT-IN: debug.html turns it on (its drawer + the
            // node diagnostic probes read __pdfGetDebugInfo). In the product
            // shells this ran for EVERY debug message of every page render —
            // formatting + growing debugInfo without bound (profiles showed the
            // debug pipeline at ~6% of steady-state page-render CPU).
            if (window.__KEYPDF_DEBUG_CAPTURE !== true && window.PDF_DEBUG_INFO_LOGS !== true) return;
            for (const msg of msgs) {
                if (msg == null)
                    continue;
                const text = typeof msg === 'string' ? msg : (typeof msg === 'object' ? JSON.stringify(msg) : String(msg));
                if (typeof window !== 'undefined' && window.PDF_DEBUG_INFO_LOGS === true)
                    console.log('[pdf-debug]', text);
                debugInfo.push(text);
            }
        };
        // Expose debugInfo for diagnostic tools
        window.__pdfGetDebugInfo = function () {
            return debugInfo;
        };
    }
    class LazyXrefMap extends Map {
        constructor() {
            super();
            this.compactTypes = null;
            this.compactA = null;
            this.compactB = null;
            this.compactCount = 0;
        }
        installCompact(types, a, b, count) {
            this.compactTypes = types instanceof Uint8Array ? types : null;
            this.compactA = a instanceof Int32Array ? a : null;
            this.compactB = b instanceof Int32Array ? b : null;
            this.compactCount = Number(count) || 0;
        }
        clear() {
            super.clear();
            this.compactTypes = null;
            this.compactA = null;
            this.compactB = null;
            this.compactCount = 0;
        }
        get size() {
            return Math.max(super.size, this.compactCount);
        }
        get(num) {
            const explicit = super.get(num);
            if (explicit !== undefined)
                return explicit;
            const index = Number(num);
            if (!Number.isInteger(index) || index < 0 || !this.compactTypes || index >= this.compactTypes.length)
                return undefined;
            const type = this.compactTypes[index];
            if (type === 1)
                return { type: 'in-use', offset: this.compactA[index], gen: this.compactB[index] };
            if (type === 2)
                return { type: 'compressed', objStm: this.compactA[index], index: this.compactB[index] };
            return undefined;
        }
        has(num) {
            return super.has(num) || this.get(num) !== undefined;
        }
    }
    const xrefEntries = new LazyXrefMap();
    const objStmProcessing = new Set();
    let fileBytes = null;
    let fileText = '';
    const attachments = [];
    let attachmentsLoaded = false;
    let attachmentsLoadPromise = null;
    let pageIndexWarmupPromise = null;
    const viewHistory = [];
    const MAX_VIEW_HISTORY = 200;
    let imageDownloadUrls = [];
    let fontPreview = { open: async () => { } };
    const LF = 10, CR = 13, SPACE = 32;
    const ENDOBJ_BYTES = new TextEncoder().encode("endobj");
    const STREAM_BYTES = new TextEncoder().encode("stream");
    const ENDSTREAM_BYTES = new TextEncoder().encode("endstream");
    let loadSessionId = 0; // Track PDF loading sessions to cancel stale renders
    let pagesTrustedByAnalyzer = false;
    let getObjectByKey;
    let extractAndDecodeStream;
    let collectDirectPagesFromCatalogRoot;
    let collectPagesFromRoot;
    let collectPages;
    let buildUI;
    let getPageKey;
    let warmPageIndexInBackground;
    let legacyDiscoverRootAndXrefs;
    let discoverRootAndXrefs;
    let inspectLinearizationDictionary;
    let latin1ToUint8;
    let checkEncryption;
    function isWindowFlagEnabled(name) {
        return typeof window !== 'undefined' && window[name] === true;
    }
    function shouldCollectVerboseAnalyzerLogs() {
        return isWindowFlagEnabled('__PDF_VERBOSE_ANALYZER_LOGS__');
    }
    function shouldHydrateAnalyzerObjects() {
        return isWindowFlagEnabled('__PDF_HYDRATE_ANALYZER_OBJECTS__');
    }
    function shouldCollectVerboseXrefMap() {
        return isWindowFlagEnabled('__PDF_VERBOSE_XREF_MAP__');
    }
    function shouldEagerPreloadXObjects() {
        return isWindowFlagEnabled('__PDF_EAGER_XOBJECT_PRELOAD__');
    }
    function shouldForceLayoutSettledRerender() {
        return isWindowFlagEnabled('__PDF_FORCE_LAYOUT_SETTLED_RERENDER__');
    }
    function updateBackButtonState() {
        if ($backBtn)
            $backBtn.disabled = viewHistory.length <= 1;
    }
    function clearImageDownloadUrls() {
        for (const url of imageDownloadUrls) {
            try {
                URL.revokeObjectURL(url);
            }
            catch (_e) { /* ignore */ }
        }
        imageDownloadUrls = [];
    }
    function resetViewHistory() {
        viewHistory.length = 0;
        updateBackButtonState();
    }
    function recordView(entry) {
        const last = viewHistory[viewHistory.length - 1];
        if (last && last.type === entry.type && last.key === entry.key)
            return;
        viewHistory.push(entry);
        if (viewHistory.length > MAX_VIEW_HISTORY)
            viewHistory.shift();
        updateBackButtonState();
        if (typeof history !== 'undefined' && history.pushState) {
            try {
                history.pushState({ __pdf_view_nav: true, entry }, '');
            }
            catch (_) { }
        }
    }
    updateBackButtonState();
    function dedupePagesInPlace() {
        const seen = new Set();
        for (let i = pages.length - 1; i >= 0; i--) {
            const key = `${pages[i].num} ${pages[i].gen}`;
            if (seen.has(key)) {
                pages.splice(i, 1);
            }
            else {
                seen.add(key);
            }
        }
    }
    async function filterValidPagesInPlace() {
        const validPages = [];
        const seen = new Set();
        for (const page of pages) {
            if (!page)
                continue;
            const num = Number(page.num);
            const gen = Number.isFinite(page.gen) ? page.gen : 0;
            if (!Number.isFinite(num) || num < 0)
                continue;
            const key = `${num} ${gen}`;
            if (seen.has(key))
                continue;
            let obj = null;
            try {
                obj = await getObjectByKey(key);
            }
            catch (_) { /* ignore invalid page candidates */ }
            const dict = (obj && (obj.dict || obj.raw || '')) || '';
            if (!/\/Type\s*\/Page\b/.test(dict))
                continue;
            validPages.push({ num: obj.num, gen: obj.gen });
            seen.add(`${obj.num} ${obj.gen}`);
        }
        pages.length = 0;
        pages.push(...validPages);
    }
    function reset() {
        loadSessionId++; // Increment to cancel any pending renders from previous PDF
        // A JSON page-editor model from the previous document must not survive
        // a load — its hasModel() would hijack the next Save and regenerate the
        // OLD document (this is how appended PDFs silently vanished on save).
        if (typeof window !== 'undefined' && window.__pdfJsonPageEditor &&
            typeof window.__pdfJsonPageEditor.reset === 'function') {
            try { window.__pdfJsonPageEditor.reset(); } catch (_) { /* non-fatal */ }
        }
        objects.clear();
        pages.length = 0;
        fontCache.clear();
        fontEntryByRef.clear();
        rootKey = '';
        debugInfo = [];
        xrefEntries.clear();
        fileBytes = null;
        fileText = '';
        if (typeof window !== 'undefined') {
            try {
                window.__pdfFileBytes = null;
                window.__pdfFileText = '';
                window.__keypdfCanvasDoc = null;
                window.__currentPageIndex = 0;
                window.__kpParsedCffCache = new Map();
                window.__kpCffFontObjectCache = new Map();
                if (window.__pdfFontCachesByPage instanceof Map)
                    window.__pdfFontCachesByPage.clear();
                if (window.__pdfRenderTokenCache instanceof Map)
                    window.__pdfRenderTokenCache.clear();
                if (window.__pdfShared && window.__pdfShared.displayListByPage instanceof Map)
                    window.__pdfShared.displayListByPage.clear();
            }
            catch (_) { }
        }
        pagesTrustedByAnalyzer = false;
        $pages.innerHTML = '';
        $pages.disabled = true;
        if ($rootBtn)
            $rootBtn.disabled = true;
        if ($attachmentsBtn)
            $attachmentsBtn.disabled = true;
        attachmentsLoaded = false;
        attachmentsLoadPromise = null;
        pageIndexWarmupPromise = null;
        if ($out) {
            $out.classList.remove('text-file-viewer');
            delete $out.dataset.openTextFile;
            $out.textContent = 'Pick a PDF file...';
        }
        document.getElementById('outputContainer').innerHTML = '';
        attachments.length = 0;
        clearImageDownloadUrls();
        resetViewHistory();

        // Reset edit mode if active
        if (window.textEditor && window.textEditor.isEditMode) {
            window.textEditor.disableEditMode();
        }
        window.textEditor = null;

        // Reset edit mode UI
        const $editModeBtn = document.getElementById('editModeBtn');
        const $savePdfBtn = document.getElementById('savePdfBtn');
        const $cancelEditBtn = document.getElementById('cancelEditBtn');
        const $undoBtn = document.getElementById('undoBtn');
        const $redoBtn = document.getElementById('redoBtn');
        if ($editModeBtn) {
            $editModeBtn.textContent = '✏️ Edit Mode';
            $editModeBtn.disabled = true;
        }
        if ($savePdfBtn) {
            $savePdfBtn.style.display = 'none';
        }
        if ($cancelEditBtn) {
            $cancelEditBtn.style.display = 'none';
        }
        if ($undoBtn) {
            $undoBtn.style.display = 'none';
            $undoBtn.disabled = true;
            $undoBtn.title = 'Nothing to undo';
        }
        if ($redoBtn) {
            $redoBtn.style.display = 'none';
            $redoBtn.disabled = true;
            $redoBtn.title = 'Nothing to redo';
        }
    }
    function isPdfFile(file) {
        if (!file)
            return false;
        const name = (file.name || '').toLowerCase();
        return file.type === 'application/pdf' || name.endsWith('.pdf');
    }
    function fileExtension(file) {
        const name = String(file && file.name || '').toLowerCase();
        const m = name.match(/\.([^.]+)$/);
        return m ? m[1] : '';
    }
    function isSupportedImageFile(file) {
        if (!file) return false;
        const ext = fileExtension(file);
        const type = String(file.type || '').toLowerCase();
        // PostScript/EPS are handled by the PostScript importer, never the raster decoder.
        if (ext === 'ps' || ext === 'eps' || type.indexOf('postscript') !== -1) return false;
        return type.startsWith('image/') || /^(png|jpe?g|gif|webp|bmp|svg|tiff?|ico|avif)$/.test(ext);
    }
    function isTextFile(file) {
        if (!file) return false;
        const ext = fileExtension(file);
        const type = String(file.type || '').toLowerCase();
        return type.startsWith('text/') || /^(txt|text|md|markdown|csv|tsv|json|xml|css|js|mjs|cjs|ts|tsx|jsx|log|ini|yaml|yml)$/.test(ext);
    }
    function isMarkdownFile(file) {
        if (!file) return false;
        const ext = fileExtension(file);
        const type = String(file.type || '').toLowerCase();
        return /^(md|markdown)$/.test(ext) || /^(text\/markdown|text\/x-markdown)$/i.test(type);
    }
    function isHtmlFile(file) {
        if (!file) return false;
        const ext = fileExtension(file);
        const type = String(file.type || '').toLowerCase();
        return /^(html?|xhtml)$/.test(ext) || /^(text\/html|application\/xhtml\+xml)$/.test(type);
    }
    function isDocxFile(file) {
        if (!file) return false;
        const type = String(file.type || '').toLowerCase();
        return fileExtension(file) === 'docx' || type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    }
    function isEpubFile(file) {
        if (!file) return false;
        const type = String(file.type || '').toLowerCase();
        return fileExtension(file) === 'epub' || type === 'application/epub+zip';
    }
    function isPostScriptFile(file) {
        if (!file) return false;
        const ext = fileExtension(file);
        const type = String(file.type || '').toLowerCase();
        return ext === 'ps' || ext === 'eps' || type.indexOf('postscript') !== -1;
    }
    async function postscriptFileToPdfBytes(file) {
        if (typeof window === 'undefined' || typeof window.__pdfPostscriptToPdf !== 'function') {
            throw new Error('PostScript importer unavailable');
        }
        const buf = await file.arrayBuffer();
        const text = new TextDecoder('latin1').decode(new Uint8Array(buf));
        // charpath needs real glyph outlines (for stroke-outline clip bands). In
        // the browser the importer can't read TTFs off disk, so preload the base
        // fonts it maps to into window.__psFontBytes (cached, best-effort).
        if (/\bcharpath\b/.test(text)) {
            try { await preloadPostscriptFonts(); } catch (_) {}
        }
        return window.__pdfPostscriptToPdf(text);
    }
    let __psFontsPreloaded = null;
    function preloadPostscriptFonts() {
        if (__psFontsPreloaded) return __psFontsPreloaded;
        window.__psFontBytes = window.__psFontBytes || {};
        const map = {
            'Helvetica': 'LiberationSans/LiberationSans-Regular', 'Helvetica-Bold': 'LiberationSans/LiberationSans-Bold',
            'Helvetica-Oblique': 'LiberationSans/LiberationSans-Italic', 'Helvetica-BoldOblique': 'LiberationSans/LiberationSans-BoldItalic',
            'Times-Roman': 'LiberationSans/LiberationSerif-Regular', 'Times-Bold': 'LiberationSans/LiberationSerif-Bold',
            'Times-Italic': 'LiberationSans/LiberationSerif-Italic', 'Times-BoldItalic': 'LiberationSans/LiberationSerif-BoldItalic',
            'Courier': 'LiberationSans/LiberationMono-Regular', 'Courier-Bold': 'LiberationSans/LiberationMono-Bold'
        };
        __psFontsPreloaded = Promise.all(Object.keys(map).map(async (base) => {
            if (window.__psFontBytes[base]) return;
            try {
                const resp = await fetch('./basettffonts/' + map[base] + '.ttf');
                if (resp.ok) window.__psFontBytes[base] = new Uint8Array(await resp.arrayBuffer());
            } catch (_) {}
        }));
        return __psFontsPreloaded;
    }
    function asciiBytes(str) {
        return new TextEncoder().encode(String(str || ''));
    }
    function bytesFromBinaryString(str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xFF;
        return out;
    }
    function dataUrlToBytes(dataUrl) {
        const comma = String(dataUrl || '').indexOf(',');
        const meta = String(dataUrl || '').slice(0, comma);
        const payload = String(dataUrl || '').slice(comma + 1);
        if (comma < 0 || !/;base64/i.test(meta)) return new Uint8Array(0);
        return bytesFromBinaryString(atob(payload));
    }
    function buildSingleImagePdf(jpegBytes, imagePixelWidth, imagePixelHeight, displayWidth, displayHeight, sourceName, enc) {
        const imgFilter = (enc && enc.filter) || '/DCTDecode';
        const imgColorSpace = (enc && enc.colorSpace) || '/DeviceRGB';
        const builder = new PDFDocumentBuilder({
            pdfVersion: '1.7',
            info: {
                Title: sourceName || 'Imported image',
                Creator: 'KeyPDF HTML/Image Import'
            }
        });
        // Precise crop: the page is exactly the image size (in points at 72 dpi)
        // and the image fills it edge-to-edge. No margin, no letter-page fit, no
        // centering — an imported PNG/JPEG becomes a page with zero white border.
        const drawW = Math.max(1, displayWidth);
        const drawH = Math.max(1, displayHeight);
        const pageW = drawW;
        const pageH = drawH;
        const x = 0;
        const y = 0;
        const imageRef = builder.createObject({
            Type: '/XObject',
            Subtype: '/Image',
            Width: Math.max(1, Math.round(imagePixelWidth)),
            Height: Math.max(1, Math.round(imagePixelHeight)),
            ColorSpace: imgColorSpace,
            BitsPerComponent: 8,
            Filter: imgFilter
        }, jpegBytes);
        const content = `q\n${drawW.toFixed(3)} 0 0 ${drawH.toFixed(3)} ${x.toFixed(3)} ${y.toFixed(3)} cm\n/Im0 Do\nQ\n`;
        const contentRef = builder.createObject({}, asciiBytes(content));
        const pagesRef = builder.createObject({
            Type: '/Pages',
            Kids: [],
            Count: 1
        });
        const pageRef = builder.createObject({
            Type: '/Page',
            Parent: { ref: pagesRef.objNum, gen: 0 },
            MediaBox: [0, 0, Number(pageW.toFixed(3)), Number(pageH.toFixed(3))],
            Resources: {
                XObject: {
                    Im0: { ref: imageRef.objNum, gen: 0 }
                }
            },
            Contents: { ref: contentRef.objNum, gen: 0 }
        });
        const pagesObj = builder.objects.get(pagesRef.objNum);
        pagesObj.dict.Kids = [{ ref: pageRef.objNum, gen: 0 }];
        const catalogRef = builder.createObject({
            Type: '/Catalog',
            Pages: { ref: pagesRef.objNum, gen: 0 }
        });
        builder.rootNum = catalogRef.objNum;
        return builder.build();
    }
    // Open an .svg file as a TRUE-VECTOR single-page PDF (real path operators
    // via __svgToPdfVector — same engine as the editor's Add Image SVG path),
    // instead of rasterizing through imageFileToPdfBytes. The page is exactly
    // the art's intrinsic size, like the raster image import. Falls back to
    // the raster path when the SVG has no drawable geometry (e.g. SVG fonts).
    async function svgFileToPdfBytes(file) {
        const svgText = await file.text();
        const vec = (typeof window !== 'undefined' && typeof window.__svgToPdfVector === 'function')
            ? window.__svgToPdfVector(svgText)
            : null;
        if (!vec || !vec.ops) return imageFileToPdfBytes(file);
        const pageW = Math.max(1, vec.intrinsicWidth || vec.width);
        const pageH = Math.max(1, vec.intrinsicHeight || vec.height);
        const sx = pageW / (vec.width || 1);
        const sy = pageH / (vec.height || 1);
        const content = `q\n${sx.toFixed(6)} 0 0 ${sy.toFixed(6)} 0 0 cm\n${vec.ops}Q\n`;
        const builder = new PDFDocumentBuilder({
            pdfVersion: '1.7',
            info: {
                Title: file.name || 'Imported SVG',
                Creator: 'KeyPDF SVG Import'
            }
        });
        const resources = {};
        if (vec.extGStates) {
            const gs = {};
            for (const [name, st] of Object.entries(vec.extGStates)) {
                const o = builder.createObject({ Type: '/ExtGState', ca: +Number(st.ca).toFixed(3), CA: +Number(st.CA).toFixed(3) });
                gs[name] = { ref: o.objNum, gen: 0 };
            }
            resources.ExtGState = gs;
        }
        if (vec.shadings && typeof window.__svgShadingPatternDictStr === 'function') {
            // Pattern /Matrix maps to PAGE space — compose the placement cm
            // (sx/sy scale, no offset here) into each def, then inline the
            // pattern dicts directly into the /Pattern resource sub-dict
            // (serializeValue passes pre-serialized strings through as-is).
            const pat = {};
            for (const [name, def] of Object.entries(vec.shadings)) {
                const M = def.matrix;
                const FM = [sx * M[0], sy * M[1], sx * M[2], sy * M[3], sx * M[4], sy * M[5]];
                pat[name] = window.__svgShadingPatternDictStr({ type: def.type, coords: def.coords, stops: def.stops, matrix: FM });
            }
            resources.Pattern = pat;
        }
        if (vec.images && typeof PDFGenerator === 'function') {
            const generator = new PDFGenerator();
            const xo = {};
            for (const [name, dataUrl] of Object.entries(vec.images)) {
                try {
                    const r = await generator.embedImage(builder, dataUrl, 0, 0);
                    xo[name] = { ref: r.objNum, gen: 0 };
                } catch (e) {
                    console.warn('[SVG import] embedded image failed:', e && e.message);
                }
            }
            if (Object.keys(xo).length) resources.XObject = xo;
        }
        const contentRef = builder.createObject({}, asciiBytes(content));
        const pagesRef = builder.createObject({
            Type: '/Pages',
            Kids: [],
            Count: 1
        });
        const pageRef = builder.createObject({
            Type: '/Page',
            Parent: { ref: pagesRef.objNum, gen: 0 },
            MediaBox: [0, 0, Number(pageW.toFixed(3)), Number(pageH.toFixed(3))],
            Resources: resources,
            Contents: { ref: contentRef.objNum, gen: 0 }
        });
        const pagesObj = builder.objects.get(pagesRef.objNum);
        pagesObj.dict.Kids = [{ ref: pageRef.objNum, gen: 0 }];
        const catalogRef = builder.createObject({
            Type: '/Catalog',
            Pages: { ref: pagesRef.objNum, gen: 0 }
        });
        builder.rootNum = catalogRef.objNum;
        return builder.build();
    }
    async function decodeImageForImport(file) {
        const blobUrl = URL.createObjectURL(file);
        try {
            if (typeof createImageBitmap === 'function') {
                try {
                    const bitmap = await createImageBitmap(file);
                    return {
                        width: bitmap.width,
                        height: bitmap.height,
                        draw(ctx, w, h) {
                            ctx.drawImage(bitmap, 0, 0, w, h);
                            if (typeof bitmap.close === 'function') bitmap.close();
                        }
                    };
                } catch (_) { }
            }
            const img = new Image();
            img.decoding = 'async';
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = () => reject(new Error(`This browser could not decode ${file.name || 'the image file'}.`));
                img.src = blobUrl;
            });
            return {
                width: img.naturalWidth || img.width,
                height: img.naturalHeight || img.height,
                draw(ctx, w, h) { ctx.drawImage(img, 0, 0, w, h); }
            };
        } finally {
            URL.revokeObjectURL(blobUrl);
        }
    }
    // JPEG baseline/progressive SOF → component count (1 = gray, 3 = RGB), or 0.
    function jpegComponents(bytes) {
        if (!bytes || bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return 0;
        let i = 2;
        while (i + 9 < bytes.length) {
            if (bytes[i] !== 0xFF) { i++; continue; }
            const m = bytes[i + 1];
            if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
            const len = (bytes[i + 2] << 8) | bytes[i + 3];
            if ((m >= 0xC0 && m <= 0xC3) || (m >= 0xC5 && m <= 0xC7) || (m >= 0xC9 && m <= 0xCB) || (m >= 0xCD && m <= 0xCF)) {
                return bytes[i + 9];
            }
            i += 2 + len;
        }
        return 0;
    }
    async function zlibCompress(bytes) {
        if (typeof CompressionStream === 'function') {
            const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
            return new Uint8Array(await new Response(stream).arrayBuffer());
        }
        if (typeof window !== 'undefined' && window.fflate && typeof window.fflate.zlibSync === 'function') return window.fflate.zlibSync(bytes);
        return null;
    }
    // Image → one-page PDF at the image's FULL resolution. It used to squeeze
    // every image to 4096px on its longest side and re-encode it as JPEG: a
    // 1560x16080 font-preview sheet came out ~397px wide and its small text
    // was a pixel mess when zoomed. Now:
    //  - a JPEG is embedded as-is (its own bytes, no re-encode);
    //  - anything else is embedded LOSSLESSLY (raw RGB, Flate) at full size,
    //    limited only by what a browser canvas can hold.
    async function imageFileToPdfBytes(file) {
        const name = file.name || 'image';
        const type = String(file.type || '').toLowerCase();
        const isJpeg = type === 'image/jpeg' || /\.jpe?g$/i.test(name);
        if (isJpeg) {
            try {
                const raw = new Uint8Array(await file.arrayBuffer());
                const comps = jpegComponents(raw);
                if (comps === 1 || comps === 3) {
                    const probe = await decodeImageForImport(file);
                    const w = Math.max(1, probe.width || 1), h = Math.max(1, probe.height || 1);
                    return buildSingleImagePdf(raw, w, h, w, h, name,
                        { filter: '/DCTDecode', colorSpace: comps === 1 ? '/DeviceGray' : '/DeviceRGB' });
                }
            } catch (_) { /* fall through to the raster path */ }
        }
        const decoded = await decodeImageForImport(file);
        const imageW = Math.max(1, decoded.width || 1);
        const imageH = Math.max(1, decoded.height || 1);
        // Browser canvas limits (Chrome/Firefox/Safari all handle 16384/side
        // and ~268M px; stay well inside). Only images beyond that shrink.
        const maxSide = 16384, maxArea = 16384 * 8192;
        const rasterScale = Math.min(1, maxSide / Math.max(imageW, imageH), Math.sqrt(maxArea / (imageW * imageH)));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(imageW * rasterScale));
        canvas.height = Math.max(1, Math.round(imageH * rasterScale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        decoded.draw(ctx, canvas.width, canvas.height);
        let zipped = null;
        try {
            const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            const rgb = new Uint8Array(canvas.width * canvas.height * 3);
            for (let i = 0, j = 0; i < px.length; i += 4, j += 3) { rgb[j] = px[i]; rgb[j + 1] = px[i + 1]; rgb[j + 2] = px[i + 2]; }
            zipped = await zlibCompress(rgb);
        } catch (_) { zipped = null; }
        if (zipped) {
            return buildSingleImagePdf(zipped, canvas.width, canvas.height, imageW, imageH, name,
                { filter: '/FlateDecode', colorSpace: '/DeviceRGB' });
        }
        const jpegBytes = dataUrlToBytes(canvas.toDataURL('image/jpeg', 0.95));
        return buildSingleImagePdf(jpegBytes, canvas.width, canvas.height, imageW, imageH, name);
    }
    async function ensureHtml2Canvas() {
        if (typeof window !== 'undefined' && typeof window.html2canvas === 'function') return window.html2canvas;
        const loadScript = (src) => new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.dataset.keypdfHtml2canvas = 'true';
            script.src = src;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Could not load html2canvas.'));
            document.head.appendChild(script);
        });
        const existing = document.querySelector('script[data-keypdf-html2canvas]');
        if (existing) {
            await new Promise((resolve, reject) => {
                existing.addEventListener('load', resolve, { once: true });
                existing.addEventListener('error', reject, { once: true });
            });
        } else {
            try {
                await loadScript('dist/editor/vendor/html2canvas.min.js');
            } catch (_) {
                await loadScript('https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js');
            }
        }
        if (typeof window.html2canvas !== 'function') throw new Error('html2canvas did not initialize.');
        return window.html2canvas;
    }
    // The off-screen iframe is populated via doc.write(), so its base URL is
    // about:blank and relative resources (notably the @font-face Arimo TTFs)
    // never load. The browser would then lay the text out with a system
    // fallback font whose metrics differ from the Arimo we embed into the PDF,
    // baking in premature line breaks that look like words randomly wrapping in
    // view mode. Injecting a <base> pointing at the app makes the iframe resolve
    // the same fonts (and images) the PDF embeds, so layout == render.
    function injectBaseHref(html, href) {
        if (!href) return html;
        const baseTag = '<base href="' + String(href).replace(/"/g, '&quot;') + '">';
        if (/<base\b/i.test(html)) return html;
        if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, m => m + baseTag);
        if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, m => m + '<head>' + baseTag + '</head>');
        return baseTag + html;
    }
    async function htmlStringToPdfBytes(html, sourceName, opts = {}) {
        const iframe = document.createElement('iframe');
        iframe.style.position = 'fixed';
        iframe.style.left = '-10000px';
        iframe.style.top = '0';
        iframe.style.width = '816px';
        iframe.style.height = '1056px';
        iframe.style.border = '0';
        iframe.setAttribute('sandbox', 'allow-same-origin');
        document.body.appendChild(iframe);
        const __timing = typeof window !== 'undefined' && window.__KEYPDF_TIMING;
        const __t0 = __timing ? performance.now() : 0;
        try {
            const doc = iframe.contentDocument;
            doc.open();
            doc.write(injectBaseHref(html, document.baseURI));
            doc.close();
            await new Promise(resolve => {
                if (iframe.contentWindow.document.readyState === 'complete') resolve();
                else iframe.onload = resolve;
            });
            if (__timing) console.log('[import-timing] iframe write+load: ' + (performance.now() - __t0).toFixed(1) + 'ms');
            const __tFonts = __timing ? performance.now() : 0;
            if (doc.fonts && typeof doc.fonts.ready?.then === 'function') {
                await doc.fonts.ready.catch(() => {});
            }
            if (__timing) console.log('[import-timing] fonts.ready: ' + (performance.now() - __tFonts).toFixed(1) + 'ms');
            const root = doc.documentElement;
            const body = doc.body || root;
            const width = Math.max(1, root.scrollWidth || body.scrollWidth || 816);
            const height = Math.max(1, root.scrollHeight || body.scrollHeight || 1056);
            iframe.style.width = Math.min(1600, width) + 'px';
            iframe.style.height = Math.min(2400, height) + 'px';
            return await htmlDomToPdfBytes(doc, body, width, height, sourceName || 'html', opts);
        } finally {
            iframe.remove();
        }
    }
    async function htmlFileToPdfBytes(file) {
        return await htmlStringToPdfBytes(await file.text(), file.name || 'html');
    }
    async function markdownFileToPdfBytes(file) {
        const text = await file.text();
        const converter = typeof window !== 'undefined' && window.__keypdfMarkdownToHtmlDocument;
        const html = typeof converter === 'function'
            ? converter(text, file.name || 'Markdown')
            : '<!doctype html><meta charset="utf-8"><pre>' + escHtmlForImport(text) + '</pre>';
        return await htmlStringToPdfBytes(html, file.name || 'markdown');
    }
    function isCanvasFile(file) {
        const name = String((file && file.name) || '').toLowerCase();
        return /\.canvas$/.test(name);
    }
    // JSON Canvas 1.0 (Obsidian) -> a VECTOR PDF built directly with PDFMaker.
    // The page is sized exactly to the board bounds, dark Obsidian styling by
    // default (configurable via window.__keypdfCanvasBgColor), and edges are
    // real vector bezier strokes with arrowheads (not rasterized images).
    async function canvasFileToPdfBytes(file) {
        let data;
        try { data = JSON.parse(await file.text()); } catch (_) { throw new Error('Invalid .canvas JSON'); }
        const nodes = Array.isArray(data && data.nodes) ? data.nodes : [];
        const edges = Array.isArray(data && data.edges) ? data.edges : [];
        if (!nodes.length) throw new Error('Canvas has no nodes');
        if (typeof window.PDFMaker !== 'function' || typeof window.PDFGenerator !== 'function') throw new Error('PDF generator unavailable');
        window.__keypdfLastCanvasFile = file; // for the "Canvas background" re-render
        const PRESET = { '1': '#e5484d', '2': '#e79235', '3': '#e5b800', '4': '#30a46c', '5': '#2aa7c4', '6': '#8e4ec6' };
        const hexToRgb = (hex, fb) => {
            if (!hex) return fb;
            const m = /^#?([0-9a-f]{6})$/i.exec(String(hex));
            if (!m) return fb;
            const n = parseInt(m[1], 16);
            return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
        };
        const colorRgb = (c, fb) => c ? (/^#/.test(c) ? hexToRgb(c, fb) : hexToRgb(PRESET[String(c)], fb)) : fb;
        // Bounds -> page size (adjusts to the canvas content).
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        nodes.forEach((n) => {
            const x = Number(n.x) || 0, y = Number(n.y) || 0, w = Number(n.width) || 200, h = Number(n.height) || 100;
            minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
        });
        const PAD = 60;
        const boardW = Math.max(1, Math.round(maxX - minX + PAD * 2));
        const boardH = Math.max(1, Math.round(maxY - minY + PAD * 2));
        const ox = PAD - minX, oy = PAD - minY;
        const flipY = (ty) => boardH - ty; // board top-left -> PDF bottom-left
        const bg = (typeof window !== 'undefined' && hexToRgb(window.__keypdfCanvasBgColor, null)) || [0.117, 0.117, 0.129];
        const dark = (bg[0] + bg[1] + bg[2]) < 1.4;
        const cardBg = dark ? [0.16, 0.16, 0.18] : [1, 1, 1];
        const cardBorder = dark ? [0.32, 0.33, 0.36] : [0.82, 0.84, 0.86];
        const textColor = dark ? [0.90, 0.91, 0.93] : [0.09, 0.11, 0.13];
        const edgeColor = dark ? [0.60, 0.62, 0.66] : [0.42, 0.45, 0.50];
        const dotColor = dark ? [0.23, 0.23, 0.26] : [0.85, 0.86, 0.88];
        const linkColor = dark ? [0.42, 0.66, 0.98] : [0.13, 0.42, 0.86];
        const maker = new window.PDFMaker();
        maker.createPage(boardW, boardH);
        maker.addRectangle(0, 0, boardW, boardH, { fillColor: bg, strokeColor: null });
        // Optional background IMAGE (data URL), drawn full-page over the fill.
        // When present the dot grid is skipped so the image reads cleanly.
        const bgImage = (typeof window !== 'undefined' && window.__keypdfCanvasBgImage) || null;
        if (bgImage) {
            try { maker.addImageElement(bgImage, 0, 0, boardW, boardH); } catch (_) {}
        } else {
            // Dot grid (aligned to node origin so it reads like the Obsidian canvas).
            const GRID = 26;
            for (let gx = ((PAD % GRID) + GRID) % GRID; gx < boardW; gx += GRID) {
                for (let gy = ((PAD % GRID) + GRID) % GRID; gy < boardH; gy += GRID) {
                    maker.addRectangle(gx - 0.7, boardH - gy - 0.7, 1.4, 1.4, { fillColor: dotColor, strokeColor: null });
                }
            }
        }
        const byId = {}; nodes.forEach((n) => { if (n && n.id != null) byId[n.id] = n; });
        const sidePt = (n, side) => {
            const x = (Number(n.x) || 0) + ox, y = (Number(n.y) || 0) + oy, w = Number(n.width) || 0, h = Number(n.height) || 0;
            if (side === 'top') return { x: x + w / 2, y };
            if (side === 'bottom') return { x: x + w / 2, y: y + h };
            if (side === 'left') return { x, y: y + h / 2 };
            if (side === 'right') return { x: x + w, y: y + h / 2 };
            return { x: x + w / 2, y: y + h / 2 };
        };
        const sideDir = (side, p, q) => {
            if (side === 'top') return { x: 0, y: -1 };
            if (side === 'bottom') return { x: 0, y: 1 };
            if (side === 'left') return { x: -1, y: 0 };
            if (side === 'right') return { x: 1, y: 0 };
            const dx = q.x - p.x, dy = q.y - p.y, l = Math.hypot(dx, dy) || 1;
            return { x: dx / l, y: dy / l };
        };
        // Edges (behind nodes): cubic bezier bent out from each side, drawn as a
        // vector polyline, with a vector arrowhead at the destination.
        edges.forEach((e) => {
            const a = byId[e && e.fromNode], b = byId[e && e.toNode];
            if (!a || !b) return;
            const p0 = sidePt(a, e.fromSide), p3 = sidePt(b, e.toSide);
            const dist = Math.hypot(p3.x - p0.x, p3.y - p0.y);
            const d = Math.max(40, dist * 0.4);
            const d0 = sideDir(e.fromSide, p0, p3), d1 = sideDir(e.toSide, p3, p0);
            const c1 = { x: p0.x + d0.x * d, y: p0.y + d0.y * d };
            const c2 = { x: p3.x + d1.x * d, y: p3.y + d1.y * d };
            const bez = (t) => {
                const u = 1 - t;
                return {
                    x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
                    y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y
                };
            };
            const N = 26; let prev = bez(0);
            for (let i = 1; i <= N; i++) {
                const cur = bez(i / N);
                maker.addLine(prev.x, flipY(prev.y), cur.x, flipY(cur.y), { strokeColor: edgeColor, lineWidth: 2 });
                prev = cur;
            }
            const arrow = (tip, back) => {
                const ang = Math.atan2(tip.y - back.y, tip.x - back.x), ah = 9;
                maker.addLine(tip.x, flipY(tip.y), tip.x - ah * Math.cos(ang - 0.42), flipY(tip.y - ah * Math.sin(ang - 0.42)), { strokeColor: edgeColor, lineWidth: 2 });
                maker.addLine(tip.x, flipY(tip.y), tip.x - ah * Math.cos(ang + 0.42), flipY(tip.y - ah * Math.sin(ang + 0.42)), { strokeColor: edgeColor, lineWidth: 2 });
            };
            if (e.toEnd !== 'none') arrow(p3, bez(0.97));
            if (e.fromEnd === 'arrow') arrow(p0, bez(0.03));
            if (e.label) {
                const m = bez(0.5);
                maker.addTextElement(String(e.label), m.x - String(e.label).length * 3, flipY(m.y) - 4, { fontSize: 11, color: textColor });
            }
        });
        // Nodes: groups first (behind), so a group doesn't cover its children.
        const gen = new window.PDFGenerator();
        const ordered = nodes.filter((n) => n && n.type === 'group').concat(nodes.filter((n) => n && n.type !== 'group'));
        ordered.forEach((n) => {
            const x = (Number(n.x) || 0) + ox, y = (Number(n.y) || 0) + oy, w = Number(n.width) || 200, h = Number(n.height) || 100;
            const accent = colorRgb(n.color, null);
            if (n.type === 'group') {
                maker.addRectangle(x, flipY(y + h), w, h, { fillColor: null, strokeColor: accent || cardBorder, lineWidth: 1.5 });
                if (n.label) maker.addTextElement(String(n.label), x + 8, flipY(y) - 16, { fontSize: 12, color: accent || textColor });
                return;
            }
            maker.addRectangle(x, flipY(y + h), w, h, { fillColor: cardBg, strokeColor: accent || cardBorder, lineWidth: 1.5 });
            let text = '';
            if (n.type === 'link') text = String(n.url || '');
            else if (n.type === 'file') text = String(n.file || '') + (n.subpath ? String(n.subpath) : '');
            else text = String(n.text || '').replace(/^#{1,6}\s+/gm, '').replace(/\*\*/g, '').replace(/`/g, '');
            const fs = 14, pad = 12;
            const lines = gen.wrapTextForWidth(text, Math.max(1, w - pad * 2), 'Helvetica', fs, {});
            maker.addTextElement(lines.join('\n'), x + pad, flipY(y + pad + fs * 0.85), {
                fontSize: fs, color: n.type === 'link' ? linkColor : textColor,
                width: Math.max(1, w - pad * 2), lineHeight: fs * 1.35
            });
        });
        return await new window.PDFGenerator().generate(maker);
    }
    // Re-render the most-recently-opened .canvas with a new background colour
    // (hex like "#1e1e21", or null to reset to the dark default).
    if (typeof window !== 'undefined') {
        window.__keypdfSetCanvasBackground = async function (opts) {
            const f = window.__keypdfLastCanvasFile;
            if (!f) return false;
            // Back-compat: a bare string is the colour. Object form: {color, image}.
            if (typeof opts === 'string' || opts == null) opts = { color: opts };
            if ('color' in opts) window.__keypdfCanvasBgColor = opts.color || null;
            if ('image' in opts) window.__keypdfCanvasBgImage = opts.image || null;
            const pdfBytes = await canvasFileToPdfBytes(f);
            const name = (f.name || 'canvas').replace(/\.canvas$/i, '') + '.pdf';
            await loadPdfFile({
                name, type: 'application/pdf',
                async arrayBuffer() { return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength); }
            });
            return true;
        };
        window.__keypdfHasCanvasDocOpen = function () { return !!window.__keypdfLastCanvasFile; };
    }
    function pdfBytesAsFileLike(bytes, name) {
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        return {
            name,
            type: 'application/pdf',
            async arrayBuffer() {
                return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
            }
        };
    }
    // Whole-book one-shot conversion (fallback when the chapter splitter is absent).
    async function epubFileToPdfBytes(file) {
        const converter = typeof window !== 'undefined' && window.__keypdfEpubToHtmlDocument;
        if (typeof converter !== 'function') throw new Error('EPUB importer is not available.');
        const buf = new Uint8Array(await file.arrayBuffer());
        const html = converter(buf, (file.name || 'EPUB').replace(/\.epub$/i, ''));
        return await htmlStringToPdfBytes(html, file.name || 'epub');
    }
    // EPUB open in two renders so the first pages appear quickly without paying
    // the per-chapter iframe/font-subset overhead N times:
    //   Phase 1 — render ONLY the first spine document and show it (fast first
    //             paint: cover + opening pages).
    //   Phase 2 — render the WHOLE book in a single efficient pass, with each
    //             chapter aligned to a fresh PDF page (so no page mixes two
    //             chapters), then hot-swap it in at the reader's current page.
    // Because chapters are page-aligned in both renders, the first chapter's
    // pages are identical in the partial and full PDFs, so the swap is seamless.
    async function openEpubFile(file) {
        const splitter = typeof window !== 'undefined' && window.__keypdfEpubToChapterDocuments;
        const whole = typeof window !== 'undefined' && window.__keypdfEpubToHtmlDocument;
        const baseName = (file.name || 'epub').replace(/\.epub$/i, '');
        const pdfName = baseName + '.pdf';
        const buf = new Uint8Array(await file.arrayBuffer());

        const showBytes = async (bytes, targetPage) => {
            setParagraphSourceHint(true); // loadPdfFile -> reset() clears it; re-assert per show
            await loadPdfFile(pdfBytesAsFileLike(bytes, pdfName));
            if (targetPage && typeof window.__pdfGoToPageNumber === 'function') {
                requestAnimationFrame(() => window.__pdfGoToPageNumber(targetPage));
            }
        };

        // Phase 1: quick first-chapter render (skipped if we can't split or there
        // is only one spine document — then the single whole-book render below is
        // the only pass).
        let firstShown = false;
        if (typeof splitter === 'function' && typeof whole === 'function') {
            try {
                const docs = splitter(buf, baseName).chapterDocs;
                if (docs.length > 1) {
                    $out.textContent = 'Opening EPUB…';
                    const firstBytes = await htmlStringToPdfBytes(docs[0], pdfName, { pageAlignSelector: '.epub-chapter' });
                    await showBytes(firstBytes);
                    firstShown = true;
                    $out.textContent = 'Loading the rest of the book…';
                    await new Promise((r) => setTimeout(r, 0)); // let the first pages paint
                }
            } catch (e) { /* fall through to whole-book render */ }
        }

        // Phase 2: whole book, chapter-aligned. One efficient render pass.
        const html = (typeof whole === 'function')
            ? whole(buf, baseName)
            : null;
        if (!html) {
            if (!firstShown) throw new Error('EPUB importer is not available.');
            $out.textContent = '';
            return;
        }
        const fullBytes = await htmlStringToPdfBytes(html, pdfName, { pageAlignSelector: '.epub-chapter' });
        const currentPage = firstShown && typeof window.__pdfGetCurrentPageNumber === 'function'
            ? window.__pdfGetCurrentPageNumber() : 0;
        await showBytes(fullBytes, currentPage);
        $out.textContent = '';
    }
    function escHtmlForImport(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }
    function cssColorToRgb(value) {
        const s = String(value || '').trim();
        if (!s || s === 'transparent') return null;
        let m = s.match(/^rgba?\(\s*([.\d]+)\s*,\s*([.\d]+)\s*,\s*([.\d]+)(?:\s*,\s*([.\d]+))?/i);
        if (m) {
            const alpha = m[4] == null ? 1 : Number(m[4]);
            if (!(alpha > 0.01)) return null;
            return [
                Math.max(0, Math.min(255, Number(m[1]) || 0)) / 255,
                Math.max(0, Math.min(255, Number(m[2]) || 0)) / 255,
                Math.max(0, Math.min(255, Number(m[3]) || 0)) / 255
            ];
        }
        m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
        if (!m) return null;
        let hex = m[1];
        if (hex.length === 3) hex = hex.split('').map(ch => ch + ch).join('');
        return [parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255];
    }
    function cssFontToPdfFont(value) {
        const s = String(value || '').toLowerCase();
        if (/courier|mono|consola|menlo|monaco/.test(s)) return 'Courier';
        if (/times|georgia|serif/.test(s) && !/sans/.test(s)) return 'Times-Roman';
        return 'Helvetica';
    }
    function elementVisible(el, style) {
        if (!el || !style) return false;
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }
    function dataUrlFromImageElement(img) {
        try {
            const w = Math.max(1, img.naturalWidth || img.width || Math.round(img.getBoundingClientRect().width) || 1);
            const h = Math.max(1, img.naturalHeight || img.height || Math.round(img.getBoundingClientRect().height) || 1);
            const canvas = document.createElement('canvas');
            canvas.width = Math.min(4096, w);
            canvas.height = Math.max(1, Math.round(h * (canvas.width / w)));
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/png');
        } catch (_) {
            return '';
        }
    }
    function textFragmentsByRenderedLine(doc, textNode) {
        const text = String(textNode.nodeValue || '');
        if (!text.trim()) return [];
        const N = text.length;
        const range = doc.createRange();
        const finish = (groups) => {
            range.detach();
            return groups.filter(g => g.text.trim())
                .map(g => Object.assign(g, { width: Math.max(1, g.right - g.left) }));
        };
        // One getClientRects() over the whole node yields one rect per rendered
        // line box. This is dramatically cheaper than the old per-character probe
        // (which forced O(chars) rect queries plus an O(lines) scan each); we now
        // only do O(lines * log chars) work to recover where the line breaks are.
        range.setStart(textNode, 0);
        range.setEnd(textNode, N);
        const lineRects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        const L = lineRects.length;
        if (L <= 1) {
            if (!L) return finish([]);
            const r = lineRects[0];
            return finish([{ text, left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height }]);
        }
        // Number of line boxes spanned by the first k characters. Monotonic in k,
        // so the last offset on line `li` is the largest k with count <= li + 1.
        const lineCountUpTo = (k) => {
            range.setStart(textNode, 0);
            range.setEnd(textNode, k);
            let n = 0;
            const rects = range.getClientRects();
            for (let j = 0; j < rects.length; j++) {
                const r = rects[j];
                if (r.width > 0 && r.height > 0) n++;
            }
            return n;
        };
        const groups = [];
        let start = 0;
        for (let li = 0; li < L; li++) {
            let end;
            if (li === L - 1) {
                end = N;
            } else {
                let a = start + 1, b = N, ans = start + 1;
                while (a <= b) {
                    const mid = (a + b) >> 1;
                    if (lineCountUpTo(mid) <= li + 1) { ans = mid; a = mid + 1; } else { b = mid - 1; }
                }
                end = ans;
            }
            const seg = text.slice(start, end);
            start = end;
            const r = lineRects[li];
            if (seg) groups.push({ text: seg, left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height });
        }
        return finish(groups);
    }
    async function htmlDomToPdfBytes(doc, rootEl, cssWidth, cssHeight, sourceName, opts = {}) {
        if (typeof PDFMaker !== 'function' || typeof PDFGenerator !== 'function') {
            const html2canvas = await ensureHtml2Canvas();
            const canvas = await html2canvas(rootEl, { backgroundColor: '#ffffff', useCORS: true, logging: false });
            const jpegBytes = dataUrlToBytes(canvas.toDataURL('image/jpeg', 0.92));
            return buildSingleImagePdf(jpegBytes, canvas.width, canvas.height, cssWidth * 0.75, cssHeight * 0.75, sourceName);
        }
        const __timing = typeof window !== 'undefined' && window.__KEYPDF_TIMING;
        let __tPrev = __timing ? performance.now() : 0;
        const __mark = (label) => {
            if (!__timing) return;
            const now = performance.now();
            console.log('[import-timing] ' + label + ': ' + (now - __tPrev).toFixed(1) + 'ms');
            __tPrev = now;
        };
        const scale = Math.min(0.75, 612 / Math.max(1, cssWidth));
        const pageW = 612;
        const pageH = 792;
        const margin = 0;
        // Reserve a bottom margin on every page so content never runs to the
        // page edge. Items whose absTop falls in the bottom zone are slotted
        // onto the next page instead. effPageH < pageH means we use 738pt of
        // each 792pt page for content (54pt = 0.75 inch bottom margin per page).
        const effPageH = pageH - 54;
        // Optional page-boundary alignment: push each element matching
        // opts.pageAlignSelector down to the next PDF page top by inserting a
        // spacer. Used by EPUB import so each chapter starts on a fresh page and
        // no PDF page mixes content from two chapters. A page is effPageH/scale
        // CSS px tall; a spacer (not margin) avoids margin-collapse surprises.
        if (opts && opts.pageAlignSelector) {
            const pagePx = effPageH / scale;
            const els = Array.from(rootEl.querySelectorAll(opts.pageAlignSelector));
            for (let k = 0; k < els.length; k++) {
                const el = els[k];
                // The first chapter starts the document; never push it down (its
                // top sits at the column's padding, not 0, so it would otherwise
                // get a spacer and leave a blank first page).
                if (k === 0) continue;
                const d = el.getBoundingClientRect().top - rootEl.getBoundingClientRect().top;
                if (d < 1) continue; // already at the document top
                const rem = d % pagePx;
                if (rem > 1 && pagePx - rem > 1) {
                    const spacer = doc.createElement('div');
                    spacer.setAttribute('aria-hidden', 'true');
                    spacer.style.cssText = 'height:' + (pagePx - rem) + 'px;width:1px;margin:0;padding:0;';
                    el.parentNode.insertBefore(spacer, el);
                }
            }
            cssHeight = Math.max(cssHeight, rootEl.scrollHeight || cssHeight);
        }
        const pageCount = Math.max(1, Math.ceil((cssHeight * scale + margin * 2) / effPageH));
        const origin = rootEl.getBoundingClientRect();
        const maker = new PDFMaker();
        for (let i = 0; i < pageCount; i++) maker.createPage(pageW, pageH);
        const rectItems = [];
        const imageItems = [];
        const textItems = [];
        const toPdfRect = (rect) => {
            const x = margin + (rect.left - origin.left) * scale;
            const absTop = margin + (rect.top - origin.top) * scale;
            const w = Math.max(0.5, rect.width * scale);
            const h = Math.max(0.5, rect.height * scale);
            // Slot by effective page height — content in the bottom 54pt of each
            // effective zone lands at the top of the next page instead.
            const pageIndex = Math.max(0, Math.min(pageCount - 1, Math.floor(absTop / effPageH)));
            const top = absTop - pageIndex * effPageH;
            return { pageIndex, x, y: pageH - top - h, w, h, top, absTop };
        };
        const elements = Array.from(rootEl.querySelectorAll('*')).filter(el => elementVisible(el, doc.defaultView.getComputedStyle(el)));
        const bodyBg = cssColorToRgb(doc.defaultView.getComputedStyle(rootEl).backgroundColor) || cssColorToRgb(doc.defaultView.getComputedStyle(doc.body || rootEl).backgroundColor) || [1, 1, 1];
        for (let p = 0; p < pageCount; p++) {
            rectItems.push({ pageIndex: p, x: 0, y: 0, w: pageW, h: pageH, fill: bodyBg, stroke: null, lineWidth: 0 });
        }
        for (const el of elements) {
            const style = doc.defaultView.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            const pdfRect = toPdfRect(rect);
            const bg = cssColorToRgb(style.backgroundColor);
            if (bg && pdfRect.w > 0.5 && pdfRect.h > 0.5) {
                rectItems.push({ pageIndex: pdfRect.pageIndex, x: pdfRect.x, y: pdfRect.y, w: pdfRect.w, h: pdfRect.h, fill: bg, stroke: null, lineWidth: 0 });
            }
            const borderColor = cssColorToRgb(style.borderTopColor);
            const borderWidth = parseFloat(style.borderTopWidth) || 0;
            if (borderColor && borderWidth > 0 && pdfRect.w > 0.5 && pdfRect.h > 0.5) {
                rectItems.push({ pageIndex: pdfRect.pageIndex, x: pdfRect.x, y: pdfRect.y, w: pdfRect.w, h: pdfRect.h, fill: null, stroke: borderColor, lineWidth: Math.max(0.25, borderWidth * scale) });
            }
            if (el.tagName === 'IMG') {
                const src = dataUrlFromImageElement(el);
                if (src) imageItems.push({ src, rect: pdfRect });
            }
        }
        const walker = doc.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!String(node.nodeValue || '').trim()) return NodeFilter.FILTER_REJECT;
                const parent = node.parentElement;
                if (!parent) return NodeFilter.FILTER_REJECT;
                const style = doc.defaultView.getComputedStyle(parent);
                return elementVisible(parent, style) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
            }
        });
        while (walker.nextNode()) {
            const node = walker.currentNode;
            const parent = node.parentElement;
            const style = doc.defaultView.getComputedStyle(parent);
            const color = cssColorToRgb(style.color) || [0, 0, 0];
            const fontSize = Math.max(4, (parseFloat(style.fontSize) || 16) * scale);
            const fontFamily = style.fontFamily || 'Arimo, Helvetica, Arial, sans-serif';
            const font = firstHtmlFontFamily(fontFamily) || cssFontToPdfFont(fontFamily);
            const fragments = textFragmentsByRenderedLine(doc, node);
            for (const frag of fragments) {
                const rect = { left: frag.left, top: frag.top, width: frag.width, height: frag.height };
                const pdfRect = toPdfRect(rect);
                const baseline = pdfRect.y + Math.min(pdfRect.h, fontSize) * 0.2;
                textItems.push({
                    pageIndex: pdfRect.pageIndex,
                    text: frag.text.replace(/\s+/g, ' '),
                    x: pdfRect.x,
                    y: baseline,
                    width: pdfRect.w,
                    font,
                    fontFamily,
                    fontWeight: style.fontWeight || '',
                    fontStyle: style.fontStyle || '',
                    fontSize,
                    color,
                    decoration: style.textDecorationLine || style.textDecoration || ''
                });
            }
        }
        __mark('text+layout extraction');
        const charsByFont = new Map();
        const styleByFont = new Map();
        for (const item of textItems) {
            if (!item || !item.font) continue;
            if (!charsByFont.has(item.font)) {
                charsByFont.set(item.font, new Set());
                styleByFont.set(item.font, {
                    fontFamily: item.fontFamily,
                    fontWeight: item.fontWeight,
                    fontStyle: item.fontStyle
                });
            }
            const set = charsByFont.get(item.font);
            for (const ch of String(item.text || '')) set.add(ch.codePointAt(0));
        }
        const embedByFont = new Map();
        // Resolve/subset each face in parallel; these are independent fetches +
        // TTF subsetting jobs, so awaiting them serially needlessly stacked their
        // latencies on the open path.
        await Promise.all([...charsByFont].map(async ([font, usedChars]) => {
            const style = styleByFont.get(font) || {};
            const embed = await resolveHtmlEmbedFont(style.fontFamily || font, style, usedChars);
            embedByFont.set(font, embed);
        }));
        __mark('font embed/subset');
        // Per-glyph fallback: find codepoints the chosen body font can't render
        // and route them to a bundled symbol font so they appear in VIEW mode
        // (not just in edit mode's CSS fallback). See resolveSymbolFallbackFont.
        const coversByFont = new Map();
        for (const [font, embed] of embedByFont) {
            coversByFont.set(font, __makeCoverageChecker(embed && embed.full));
        }
        const fallbackCps = new Set();
        for (const [font, usedChars] of charsByFont) {
            const covers = coversByFont.get(font);
            if (!covers) continue;
            for (const cp of usedChars) {
                if (!covers(cp) && !/\s/.test(String.fromCodePoint(cp))) fallbackCps.add(cp);
            }
        }
        const symbolFallback = fallbackCps.size ? await resolveSymbolFallbackFont(fallbackCps) : null;
        if (fallbackCps.size) {
            const sample = [...fallbackCps].slice(0, 12).map(cp => 'U+' + cp.toString(16).toUpperCase()).join(' ');
            console.log('[FontReplace] IMPORT: ' + fallbackCps.size + ' codepoint(s) missing from the body font (' + sample + ') -> ' +
                (symbolFallback ? 'embedding bundled symbol fallback "' + symbolFallback.name + '" so they render in view mode.'
                    : 'no symbol fallback font available; they will render as .notdef.'));
        }
        const __measCtx = (() => {
            try { return document.createElement('canvas').getContext('2d'); } catch (_) { return null; }
        })();
        const measureSegment = (faceName, item, text) => {
            if (!__measCtx || !faceName) return 0;
            __measCtx.font = (item.fontStyle && /italic|oblique/i.test(item.fontStyle) ? 'italic ' : '') +
                ((Number(item.fontWeight) >= 700 || item.fontWeight === 'bold') ? '700 ' : '400 ') +
                Math.max(1, item.fontSize) + 'px "' + faceName + '"';
            return __measCtx.measureText(text).width || 0;
        };
        // Replace each text run with one or more sub-runs, switching to the
        // symbol fallback font for stretches the body font cannot render.
        const splitItemByCoverage = (item) => {
            const covers = coversByFont.get(item.font);
            const primaryEmbed = embedByFont.get(item.font);
            if (!covers || !symbolFallback) return [{ item, embed: primaryEmbed }];
            const text = String(item.text || '');
            const segs = [];
            for (const ch of text) {
                const cp = ch.codePointAt(0);
                const target = (!covers(cp) && symbolFallback.covers && symbolFallback.covers(cp)) ? 'fallback' : 'primary';
                const last = segs[segs.length - 1];
                if (last && last.target === target) last.text += ch;
                else segs.push({ target, text: ch });
            }
            if (segs.length === 1 && segs[0].target === 'primary') return [{ item, embed: primaryEmbed }];
            const out = [];
            let cx = item.x;
            const totalMeasured = segs.reduce((sum, s) =>
                sum + measureSegment(s.target === 'fallback' ? symbolFallback.name : (primaryEmbed && primaryEmbed.name), item, s.text), 0);
            const widthScale = (totalMeasured > 0 && item.width > 0) ? (item.width / totalMeasured) : 1;
            for (const seg of segs) {
                const isF = seg.target === 'fallback';
                const faceName = isF ? symbolFallback.name : (primaryEmbed && primaryEmbed.name);
                let w = measureSegment(faceName, item, seg.text) * widthScale;
                if (!(w > 0)) w = item.width * (seg.text.length / Math.max(1, text.length));
                out.push({
                    item: Object.assign({}, item, {
                        text: seg.text,
                        x: cx,
                        width: w,
                        font: isF ? symbolFallback.name : item.font
                    }),
                    embed: isF ? symbolFallback : primaryEmbed
                });
                cx += w;
            }
            return out;
        };
        const finalTextItems = [];
        for (const item of textItems) {
            for (const sub of splitItemByCoverage(item)) finalTextItems.push(sub);
        }
        for (let p = 0; p < pageCount; p++) {
            maker.selectPage(p);
            for (const item of rectItems.filter(item => item.pageIndex === p)) {
                maker.addRectangle(item.x, item.y, item.w, item.h, {
                    fillColor: item.fill,
                    strokeColor: item.stroke,
                    lineWidth: item.lineWidth
                });
            }
            for (const item of imageItems.filter(item => item.rect.pageIndex === p)) {
                maker.addImageElement(item.src, item.rect.x, item.rect.y, item.rect.w, item.rect.h, {});
            }
            for (const { item, embed } of finalTextItems.filter(({ item }) => item.pageIndex === p)) {
                maker.addTextElement(item.text, item.x, item.y, {
                    font: embed ? embed.name : cssFontToPdfFont(item.fontFamily, item),
                    displayFontName: item.font,
                    fontWeight: item.fontWeight,
                    fontStyle: item.fontStyle,
                    fontSize: item.fontSize,
                    color: item.color,
                    // Each textItem is already one DOM-rendered visual line from
                    // textFragmentsByRenderedLine. Don't pass width — that would
                    // let PDFMaker re-wrap using embedded-font metrics that differ
                    // slightly from the DOM measurement, splitting a final character
                    // ("o" from "would do") onto a new line.
                    textDecoration: item.decoration,
                    sourcePdfFontMetrics: embed ? {
                        embeddedFont: { type: 'truetype', name: embed.name, bytes: embed.bytes }
                    } : null
                });
            }
        }
        __mark('PDF assemble (maker fill)');
        const __bytes = await new PDFGenerator().generate(maker);
        __mark('PDFGenerator.generate');
        return __bytes;
    }
    function firstHtmlFontFamily(fontFamily) {
        return String(fontFamily || '').split(',')[0].replace(/^[\s"']+|[\s"']+$/g, '');
    }
    async function resolveHtmlEmbedFont(fontFamily, style = {}, usedChars = null) {
        const fam = firstHtmlFontFamily(fontFamily) || 'Arimo';
        const bold = Number(style.fontWeight) >= 700 || style.fontWeight === 'bold';
        const italic = style.fontStyle === 'italic';
        const arimoKey = __fontKey(fam + (bold ? '-bold' : '') + (italic ? '-italic' : ''));
        const baseFontMap = {
            arimo: {
                name: bold && italic ? 'ArimoBoldItalic' : bold ? 'ArimoBold' : italic ? 'ArimoItalic' : 'Arimo',
                path: bold && italic ? './basettffonts/sans/Arimo-BoldItalic.ttf' : bold ? './basettffonts/sans/Arimo-Bold.ttf' : italic ? './basettffonts/sans/Arimo-Italic.ttf' : './basettffonts/sans/Arimo-Regular.ttf'
            },
            helvetica: {
                name: bold && italic ? 'ArimoBoldItalic' : bold ? 'ArimoBold' : italic ? 'ArimoItalic' : 'Arimo',
                path: bold && italic ? './basettffonts/sans/Arimo-BoldItalic.ttf' : bold ? './basettffonts/sans/Arimo-Bold.ttf' : italic ? './basettffonts/sans/Arimo-Italic.ttf' : './basettffonts/sans/Arimo-Regular.ttf'
            },
            arial: {
                name: bold && italic ? 'ArimoBoldItalic' : bold ? 'ArimoBold' : italic ? 'ArimoItalic' : 'Arimo',
                path: bold && italic ? './basettffonts/sans/Arimo-BoldItalic.ttf' : bold ? './basettffonts/sans/Arimo-Bold.ttf' : italic ? './basettffonts/sans/Arimo-Italic.ttf' : './basettffonts/sans/Arimo-Regular.ttf'
            }
        };
        const base = baseFontMap[__fontKey(fam)];
        if (base) {
            if (__canvasCatalogBytes.has(arimoKey)) {
                const cached = __canvasCatalogBytes.get(arimoKey);
                if (cached && cached.bytes) {
                    return {
                        name: cached.name,
                        bytes: await subsetTtfForChars(cached.bytes, usedChars, cached.name + '.ttf'),
                        full: cached.bytes
                    };
                }
                return cached;
            }
            try {
                const res = await fetch(base.path);
                if (res.ok) {
                    const ttf = await ensureEmbeddableTtf(new Uint8Array(await res.arrayBuffer()), base.path.split('/').pop());
                    if (ttf) {
                        const full = { name: base.name, bytes: ttf };
                        await __registerMeasurementFace(base.name, ttf);
                        __canvasCatalogBytes.set(arimoKey, full);
                        return {
                            name: base.name,
                            bytes: await subsetTtfForChars(ttf, usedChars, base.name + '.ttf'),
                            full: ttf
                        };
                    }
                }
            } catch (_) { /* fall through to catalog */ }
        }
        const catalog = await resolveCanvasEmbedFont(fam, style);
        if (catalog && catalog.bytes) {
            const subset = await subsetTtfForChars(catalog.bytes, usedChars, catalog.name + '.ttf');
            return { name: catalog.name, bytes: subset, full: catalog.bytes };
        }
        return null;
    }
    // Per-glyph fallback for HTML/Markdown import. Body fonts like Arimo lack
    // many symbols (e.g. ★ U+2605 / ☆ U+2606 used in Markdown star ratings).
    // Those codepoints embed as .notdef and vanish from the rendered PDF, while
    // edit mode still shows them via the DOM's CSS font-fallback chain — the
    // "stars only in edit, not in view" bug. Route uncovered codepoints to a
    // bundled broad-coverage symbol font so VIEW matches EDIT. ISO 32000-2
    // §9.6.5.2: a glyph that is not in the selected font program renders as
    // .notdef; the fix is to select a font program that actually has the glyph.
    function __makeCoverageChecker(fullBytes) {
        if (!fullBytes || typeof window === 'undefined' || typeof window.TTF !== 'function') return null;
        let ttf = null;
        try {
            ttf = new window.TTF(fullBytes.buffer.slice(fullBytes.byteOffset, fullBytes.byteOffset + fullBytes.byteLength));
            ttf.parse();
        } catch (_) { return null; }
        if (typeof ttf.cmap !== 'function') return null;
        const cache = new Map();
        return function (cp) {
            if (cache.has(cp)) return cache.get(cp);
            let gid = 0;
            try {
                gid = ttf.cmap(cp) || 0;
                if (!gid && cp >= 0x20 && cp < 0x100) gid = ttf.cmap(0xF000 + cp) || 0;
            } catch (_) { gid = 0; }
            const ok = !!gid;
            cache.set(cp, ok);
            return ok;
        };
    }
    let __symbolFallbackFull = null; // cache of bundled symbol-fallback bytes
    async function resolveSymbolFallbackFont() {
        try {
            if (__symbolFallbackFull === false) return null;
            if (!__symbolFallbackFull) {
                // Pre-subset bundle (~95KB / 651 glyphs covering the common symbol
                // ranges) instead of the full 1.2MB / 9735-glyph Noto Sans Symbols 2.
                const urls = [
                    './basettffonts/symbol/NotoSansSymbols2-Subset.ttf',
                    './fonts-main/ofl/notosanssymbols2/NotoSansSymbols2-Regular.ttf'
                ];
                let ttf = null;
                for (const url of urls) {
                    try {
                        const res = await fetch(url);
                        if (!res.ok) continue;
                        ttf = await ensureEmbeddableTtf(new Uint8Array(await res.arrayBuffer()), 'NotoSansSymbols2.ttf');
                        if (ttf) break;
                    } catch (_) { /* try next */ }
                }
                if (!ttf) { __symbolFallbackFull = false; return null; }
                await __registerMeasurementFace('NotoSansSymbols2', ttf);
                __symbolFallbackFull = { name: 'NotoSansSymbols2', bytes: ttf, covers: __makeCoverageChecker(ttf) };
            }
            // Embed the lean pre-subset bundle as-is. Re-subsetting it through
            // keyfont per import cost ~520ms (it re-parses every glyph) for no
            // real size win, since the offline subset already dropped hinting and
            // GSUB/GPOS/GDEF. PDFMaker embeds the bytes directly.
            return __symbolFallbackFull;
        } catch (_) { return null; }
    }
    function getCanvasDoc() {
        return (typeof window !== 'undefined' && window.__keypdfCanvasDoc) || null;
    }
    function currentCanvasPage() {
        const doc = getCanvasDoc();
        if (!doc || !Array.isArray(doc.pages) || !doc.pages.length) return null;
        return doc.pages[Math.max(0, Math.min(doc.pages.length - 1, doc.currentPage || 0))];
    }
    function activeCanvasLayer() {
        const page = currentCanvasPage();
        if (!page || !Array.isArray(page.layers) || !page.layers.length) return null;
        return page.layers.find(layer => layer.id === page.activeLayerId) || page.layers[0];
    }
    function activeCanvasLayerNode() {
        const layer = activeCanvasLayer();
        return layer ? document.querySelector(`[data-canvas-layer-id="${layer.id}"]`) : null;
    }
    function normalizeCanvasHex(value, fallback = '#000000') {
        const text = String(value || '').trim();
        if (/^#[0-9a-f]{6}$/i.test(text)) return text.toLowerCase();
        if (/^#[0-9a-f]{3}$/i.test(text)) {
            return ('#' + text.slice(1).split('').map(ch => ch + ch).join('')).toLowerCase();
        }
        const rgb = text.match(/^rgba?\(([^)]+)\)$/i);
        if (rgb) {
            const parts = rgb[1].split(',').slice(0, 3).map(part => Math.max(0, Math.min(255, Number(parseFloat(part)) || 0)));
            return '#' + parts.map(part => Math.round(part).toString(16).padStart(2, '0')).join('');
        }
        return fallback;
    }
    function defaultCanvasLayerStyle(options = {}) {
        return {
            fontFamily: options.fontFamily || '"Courier New", Courier, monospace',
            fontSize: Number(options.fontSize) || 13,
            color: normalizeCanvasHex(options.color || '#111827', '#111827'),
            fontWeight: String(options.fontWeight || '400'),
            fontStyle: options.fontStyle || 'normal',
            textDecoration: options.textDecoration || 'none',
            lineHeight: Number(options.lineHeight) || 1.5,
            letterSpacing: Number(options.letterSpacing) || 0,
            textAlign: options.textAlign || 'left'
        };
    }
    function applyCanvasStyleToNode(node, style) {
        if (!node || !style) return;
        node.style.fontFamily = style.fontFamily || '"Courier New", Courier, monospace';
        node.style.fontSize = `${Number(style.fontSize) || 13}px`;
        node.style.color = style.color || '#111827';
        node.style.fontWeight = style.fontWeight || '400';
        node.style.fontStyle = style.fontStyle || 'normal';
        node.style.textDecoration = style.textDecoration || 'none';
        node.style.lineHeight = String(Number(style.lineHeight) || 1.5);
        node.style.letterSpacing = `${Number(style.letterSpacing) || 0}px`;
        node.style.textAlign = style.textAlign || 'left';
    }
    function syncCanvasPropertiesPanel() {
        const layer = activeCanvasLayer();
        const panel = document.getElementById('txt-props');
        if (!layer) {
            if (panel) panel.classList.remove('active');
            return;
        }
        const style = layer.style || (layer.style = defaultCanvasLayerStyle());
        if (panel) panel.classList.add('active');
        const font = document.getElementById('txt-font-family');
        const size = document.getElementById('txt-font-size');
        const color = document.getElementById('txt-color-hex');
        const customColor = document.getElementById('txt-color-custom');
        const colorBtn = document.getElementById('txt-color-btn');
        const lineHeight = document.getElementById('txt-line-height');
        const spacing = document.getElementById('txt-letter-spacing');
        if (font) {
            // The layer's fontFamily may not match any preset option (e.g. an
            // imported text/log defaults to Courier New). Add it on the fly so
            // the picker reflects the real font instead of falling back to the
            // first option ("Inter").
            let existing = Array.from(font.options).find(opt => opt.value === style.fontFamily);
            if (!existing && style.fontFamily) {
                existing = document.createElement('option');
                existing.value = style.fontFamily;
                existing.textContent = String(style.fontFamily).split(',')[0].replace(/^[\s"']+|[\s"']+$/g, '');
                font.appendChild(existing);
            }
            if (existing) font.value = style.fontFamily;
            if (typeof window !== 'undefined' && window.__pdfFontPicker && typeof window.__pdfFontPicker.refreshCurrent === 'function') {
                window.__pdfFontPicker.refreshCurrent();
            }
        }
        if (size) size.value = String(Number(style.fontSize) || 13);
        if (color) color.value = style.color || '#111827';
        if (customColor) customColor.value = style.color || '#111827';
        if (colorBtn) colorBtn.style.background = style.color || '#111827';
        if (lineHeight) lineHeight.value = String(Number(style.lineHeight) || 1.5);
        if (spacing) spacing.value = String(Number(style.letterSpacing) || 0);
        document.querySelectorAll('[data-txt-style]').forEach(chip => {
            const type = chip.dataset.txtStyle;
            const active = type === 'bold'
                ? Number(style.fontWeight) >= 700 || style.fontWeight === 'bold'
                : type === 'italic'
                    ? style.fontStyle === 'italic'
                    : type === 'underline'
                        ? String(style.textDecoration || '').includes('underline')
                        : type === 'strike'
                            ? String(style.textDecoration || '').includes('line-through')
                            : false;
            chip.classList.toggle('active', active);
        });
        document.querySelectorAll('[data-txt-align]').forEach(chip => {
            chip.classList.toggle('active', chip.dataset.txtAlign === (style.textAlign || 'left'));
        });
    }
    function applyCanvasFormatting(changes) {
        const layer = activeCanvasLayer();
        if (!layer) return false;
        layer.style = Object.assign(defaultCanvasLayerStyle(layer.style), changes || {});
        const node = activeCanvasLayerNode();
        applyCanvasStyleToNode(node, layer.style);
        syncCanvasPropertiesPanel();
        syncCanvasLayers();
        return true;
    }
    function deleteActiveCanvasLayer() {
        const page = currentCanvasPage();
        const layer = activeCanvasLayer();
        if (!page || !layer) return false;
        const node = activeCanvasLayerNode();
        if (node) node.remove();
        page.layers = page.layers.filter(item => item.id !== layer.id);
        page.activeLayerId = page.layers[0] ? page.layers[0].id : null;
        syncCanvasLayers();
        syncCanvasPropertiesPanel();
        return true;
    }
    function canvasFontToPdfFont(fontFamily, style = {}) {
        const fam = String(fontFamily || '').toLowerCase();
        const bold = Number(style.fontWeight) >= 700 || style.fontWeight === 'bold';
        const italic = style.fontStyle === 'italic';
        if (/courier|mono|consola|menlo|monaco/.test(fam)) {
            if (bold && italic) return 'Courier-BoldOblique';
            if (bold) return 'Courier-Bold';
            if (italic) return 'Courier-Oblique';
            return 'Courier';
        }
        if (/times|tinos|georgia|serif/.test(fam) && !/sans/.test(fam)) {
            if (bold && italic) return 'Times-BoldItalic';
            if (bold) return 'Times-Bold';
            if (italic) return 'Times-Italic';
            return 'Times-Roman';
        }
        if (bold && italic) return 'Helvetica-BoldOblique';
        if (bold) return 'Helvetica-Bold';
        if (italic) return 'Helvetica-Oblique';
        return 'Helvetica';
    }
    function hexToPdfRgb(hex) {
        const value = normalizeCanvasHex(hex, '#000000').slice(1);
        return [
            parseInt(value.slice(0, 2), 16) / 255,
            parseInt(value.slice(2, 4), 16) / 255,
            parseInt(value.slice(4, 6), 16) / 255
        ];
    }
    // ── Embeddable fonts for the canvas/text pipeline ──────────────────────
    // Imported text/log files save through exportCanvasDocToPdf(), which used
    // to map every font to a base-14 family. To honour the font the user picks
    // (Google catalog) or uploads, we resolve real TrueType bytes here and hand
    // them to PDFMaker, which embeds them as a FontFile2 (CIDFontType2). Only
    // sfnt/glyf (.ttf) can be embedded that way — .otf/CFF gracefully fall back.
    const __canvasUploadedFonts = new Map(); // familyKey -> {name, bytes}
    const __canvasCatalogBytes = new Map();  // familyKey -> {name, bytes} | null (miss cache)
    let __fontsCatalogMapPromise = null;
    function __fontKey(s) { return String(s || '').replace(/[^a-z0-9]+/gi, '').toLowerCase(); }
    function __firstFamily(v) { return String(v || '').split(',')[0].replace(/^[\s"']+|[\s"']+$/g, ''); }
    function __sanitizeFontName(name) { return String(name || '').replace(/[^A-Za-z0-9]/g, '') || 'Font'; }
    function __loadFontsCatalogMap() {
        if (!__fontsCatalogMapPromise) {
            __fontsCatalogMapPromise = fetch('./fonts-catalog.json')
                .then(r => (r.ok ? r.json() : null))
                .then(list => {
                    const m = new Map();
                    (list || []).forEach(e => { if (e && e.family) m.set(String(e.family).toLowerCase(), e); });
                    return m;
                })
                .catch(() => null);
        }
        return __fontsCatalogMapPromise;
    }
    async function __registerMeasurementFace(name, bytes) {
        // Register the embed bytes under the PDF font name so PDFMaker's
        // measureText()-based line wrapping matches the embedded glyph widths.
        if (typeof FontFace !== 'function' || !document.fonts) return;
        try {
            const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            const face = new FontFace(name, buf);
            await face.load();
            document.fonts.add(face);
        } catch (_) { /* measurement falls back to default metrics */ }
    }
    function __isGlyfTtf(bytes) {
        // FontFile2 embedding needs an sfnt with a glyf table — i.e. signature
        // 0x00010000 (TrueType outlines) or 'true'. OTTO (CFF/OpenType) does NOT
        // qualify and must be converted.
        if (!bytes || bytes.length < 4) return false;
        const sig = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
        return sig === 0x00010000 || sig === 0x74727565;
    }
    // Convert any font the keyfont bridge understands (TTF, OTF, WOFF, WOFF2,
    // CFF, PFA, PFB, SVG) into a glyf-based TrueType so it can be embedded as a
    // FontFile2. Returns null only when conversion is unavailable or fails.
    async function ensureEmbeddableTtf(bytes, fileNameHint) {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        if (!u8.length) return null;
        if (__isGlyfTtf(u8)) return u8;
        if (typeof window === 'undefined' || typeof window.keyfontConvertFontBytes !== 'function') return null;
        try {
            const res = await window.keyfontConvertFontBytes(u8, { targetFormat: 'ttf', fileName: fileNameHint });
            const out = res && res.bytes ? (res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res.bytes)) : null;
            return out && out.length && __isGlyfTtf(out) ? out : null;
        } catch (err) {
            console.warn('[canvas-font] keyfont conversion failed for', fileNameHint, err && err.message ? err.message : err);
            return null;
        }
    }
    // Shrink a glyf-TTF to only the glyphs used in the document. PDFMaker's own
    // CustomFontManager.createFontSubset is a no-op stub (it embeds the full
    // font), so we subset up-front via the keyfont bridge's keepUnicodeChars —
    // this is what dramatically reduces output size. Falls back to the full
    // font if subsetting is unavailable or fails.
    async function subsetTtfForChars(fullBytes, usedChars, fileNameHint) {
        const u8 = fullBytes instanceof Uint8Array ? fullBytes : new Uint8Array(fullBytes || 0);
        if (!u8.length) return u8;
        if (!(usedChars instanceof Set) || usedChars.size === 0) return u8;
        if (typeof window === 'undefined' || typeof window.keyfontConvertFontBytes !== 'function') return u8;
        try {
            const res = await window.keyfontConvertFontBytes(u8, {
                targetFormat: 'ttf',
                fileName: fileNameHint,
                keepUnicodeChars: usedChars
            });
            const out = res && res.bytes ? (res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res.bytes)) : null;
            const subset = (out && out.length && __isGlyfTtf(out) && out.length < u8.length) ? out : u8;
            // Strip layout/hinting-metadata tables the PDF doesn't need.
            return (typeof window.__keypdfTrimFontTables === 'function') ? window.__keypdfTrimFontTables(subset) : subset;
        } catch (err) {
            console.warn('[canvas-font] keyfont subset failed for', fileNameHint, err && err.message ? err.message : err);
            return u8;
        }
    }
    async function resolveCanvasEmbedFont(fontFamily, style = {}) {
        const fam = __firstFamily(fontFamily);
        if (!fam) return null;
        const key = __fontKey(fam);
        if (__canvasUploadedFonts.has(key)) return __canvasUploadedFonts.get(key);
        if (__canvasCatalogBytes.has(key)) return __canvasCatalogBytes.get(key);
        const map = await __loadFontsCatalogMap();
        const entry = map && map.get(fam.toLowerCase());
        let result = null;
        if (entry && Array.isArray(entry.fonts) && entry.fonts.length) {
            const wantBold = Number(style.fontWeight) >= 700 || style.fontWeight === 'bold';
            const wantItalic = style.fontStyle === 'italic';
            const pick = entry.fonts.find(f => f.weight === (wantBold ? 700 : 400) && f.style === (wantItalic ? 'italic' : 'normal'))
                || entry.fonts.find(f => f.weight === 400 && f.style === 'normal')
                || entry.fonts.find(f => f.style === 'normal')
                || entry.fonts[0];
            if (pick && pick.file) {
                try {
                    const res = await fetch('./fonts-main/' + entry.dir + '/' + pick.file);
                    if (res.ok) {
                        // .otf catalog families are converted to TTF via keyfont.
                        const ttf = await ensureEmbeddableTtf(new Uint8Array(await res.arrayBuffer()), pick.file);
                        if (ttf) {
                            const name = __sanitizeFontName(fam);
                            await __registerMeasurementFace(name, ttf);
                            result = { name, bytes: ttf };
                        }
                    }
                } catch (_) { /* fall through to base-14 */ }
            }
        }
        __canvasCatalogBytes.set(key, result);
        return result;
    }
    async function loadCanvasCustomFont(file) {
        if (!file) return null;
        const family = String(file.name || 'Custom Font').replace(/\.[^.]+$/, '') || 'Custom Font';
        const raw = new Uint8Array(await file.arrayBuffer());
        const name = __sanitizeFontName(family);
        // Accepts TTF, OTF, WOFF, WOFF2, CFF, PFA, PFB, SVG via the keyfont
        // bridge, normalised to an embeddable glyf-TTF.
        const ttf = await ensureEmbeddableTtf(raw, file.name);
        const embeddable = !!ttf;
        // Display the converted TTF when available (browsers can't FontFace a
        // raw CFF/PFA/PFB/SVG); otherwise fall back to the raw bytes.
        await __registerMeasurementFace(family, ttf || raw);
        if (embeddable) {
            await __registerMeasurementFace(name, ttf); // measurement under PDF name
            __canvasUploadedFonts.set(__fontKey(family), { name, bytes: ttf });
        }
        const sel = document.getElementById('txt-font-family');
        if (sel) {
            if (!Array.from(sel.options).some(o => o.value === family)) {
                const opt = document.createElement('option');
                opt.value = family; opt.textContent = family;
                sel.appendChild(opt);
            }
            sel.value = family;
        }
        if (window.__pdfFontPicker && typeof window.__pdfFontPicker.addCustomFont === 'function') {
            window.__pdfFontPicker.addCustomFont(family);
        }
        if (typeof window !== 'undefined' && window.__keypdfHasCanvasDoc && window.__keypdfHasCanvasDoc()) {
            applyCanvasFormatting({ fontFamily: family });
        } else if (sel) {
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const meta = document.getElementById('txt-font-meta');
        if (meta) meta.textContent = embeddable ? `${family} ready.` : `${family} (preview only — save uses a base font).`;
        return family;
    }
    async function exportCanvasDocToPdf() {
        const doc = getCanvasDoc();
        if (!doc || !Array.isArray(doc.pages) || !doc.pages.length) {
            throw new Error('No canvas document is available to export.');
        }
        if (typeof PDFMaker !== 'function' || typeof PDFGenerator !== 'function') {
            throw new Error('PDF writer is not available.');
        }
        const maker = new PDFMaker();
        // wrapTextForWidth lives on PDFGenerator (it needs the measuring canvas),
        // not PDFMaker — use one generator both for line-wrapping during layout
        // and for the final byte generation.
        const generator = new PDFGenerator();
        // The on-screen canvas page (.text-file-page / .canvas-doc-page) is a
        // US-Letter sheet rendered at 96dpi (816x1056 CSS px), while the PDF
        // page is in points (612x792). Every dimension must be converted px->pt
        // by this factor for the export to match what the user sees — the
        // margins below are already the pt equivalents of the 64px/56px CSS
        // padding, so the font size has to be scaled the same way.
        const PT_PER_PX = 72 / 96; // 0.75
        const pageWidth = 612;
        const pageHeight = 792;
        const marginX = 48;
        const marginTop = 42;
        const contentWidth = pageWidth - marginX * 2;
        // Resolve embeddable font bytes for every distinct family up-front
        // (forEach can't await); the export below then runs synchronously.
        // First aggregate the set of characters each family actually uses, so
        // we can embed a subset instead of the whole font.
        const charsByFamily = new Map();
        const styleByFamily = new Map();
        for (const pageData of doc.pages) {
            const layers = Array.isArray(pageData.layers) ? pageData.layers : [];
            for (const layer of layers) {
                if (!layer || layer.type !== 'text') continue;
                const fam = __firstFamily(defaultCanvasLayerStyle(layer.style || {}).fontFamily);
                if (!fam) continue;
                let set = charsByFamily.get(fam);
                if (!set) { set = new Set(); charsByFamily.set(fam, set); styleByFamily.set(fam, layer.style || {}); }
                for (const ch of String(layer.text || '')) set.add(ch.codePointAt(0));
            }
        }
        const embedByFamily = new Map();
        for (const [fam, usedChars] of charsByFamily) {
            const full = await resolveCanvasEmbedFont(fam, styleByFamily.get(fam) || {});
            if (full && full.bytes) {
                const subset = await subsetTtfForChars(full.bytes, usedChars, __sanitizeFontName(fam) + '.ttf');
                embedByFamily.set(fam, { name: full.name, bytes: subset });
            } else {
                embedByFamily.set(fam, null);
            }
        }
        // Bottom margin mirrors the top; a line whose baseline would fall below it
        // starts a fresh page. Without this the whole document was drawn onto ONE
        // 612x792 page (text past the page bottom was clipped away), so a long text
        // file saved as a single cropped page even though the on-screen canvas page
        // grew to show everything.
        const marginBottom = 42;
        doc.pages.forEach((pageData, pageIndex) => {
            maker.createPage(pageWidth, pageHeight);
            let cursorY = pageHeight - marginTop;
            const startNewPage = () => {
                maker.createPage(pageWidth, pageHeight);
                cursorY = pageHeight - marginTop;
            };
            const layers = Array.isArray(pageData.layers) ? pageData.layers : [];
            layers.forEach((layer) => {
                if (!layer || layer.type !== 'text') return;
                const style = defaultCanvasLayerStyle(layer.style || {});
                // style.fontSize is CSS px (it drives node.style.fontSize on
                // screen); convert to points so the saved glyphs match the
                // displayed size instead of coming out ~33% larger.
                const fontSize = Math.max(3, (Number(style.fontSize) || 13) * PT_PER_PX);
                const lineHeight = Math.max(fontSize * 0.8, fontSize * (Number(style.lineHeight) || 1.5));
                const text = String(layer.text || '');
                const embed = embedByFamily.get(__firstFamily(style.fontFamily));
                const fontName = embed ? embed.name : canvasFontToPdfFont(style.fontFamily, style);
                const charSpacing = Number(style.letterSpacing) || 0;
                const textOptions = {
                    font: fontName,
                    fontSize,
                    color: hexToPdfRgb(style.color),
                    align: style.textAlign || 'left',
                    width: contentWidth,
                    lineHeight,
                    charSpacing,
                    textDecoration: style.textDecoration === 'none' ? '' : (style.textDecoration || '')
                };
                if (embed) {
                    // Hand the real glyphs to PDFMaker for FontFile2 embedding.
                    textOptions.sourcePdfFontMetrics = {
                        embeddedFont: { type: 'truetype', bytes: embed.bytes, name: embed.name }
                    };
                }
                // Pre-wrap to the content width (honouring explicit newlines) so the
                // layer can be flowed line-by-line and broken across pages. Each
                // emitted line already fits, so it is drawn as a single line.
                const lines = [];
                String(text).split(/\r\n|\r|\n/).forEach((para) => {
                    if (para === '') { lines.push(''); return; }
                    const wrapped = generator.wrapTextForWidth(para, contentWidth, fontName, fontSize, { charSpacing });
                    if (wrapped && wrapped.length) lines.push.apply(lines, wrapped);
                    else lines.push('');
                });
                lines.forEach((line) => {
                    if (cursorY - lineHeight < marginBottom) startNewPage();
                    maker.addTextElement(line, marginX, cursorY, textOptions);
                    cursorY -= lineHeight;
                });
                cursorY -= 14; // gap between layers
            });
            if (!layers.length && pageIndex === 0) {
                maker.addTextElement('', marginX, cursorY, { width: contentWidth });
            }
        });
        const bytes = await generator.generate(maker);
        return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    }
    function setCanvasEditMode(active) {
        const doc = getCanvasDoc();
        if (!doc) return false;
        doc.editing = active === true;
        document.getElementById('outputContainer')?.classList.toggle('canvas-editing', doc.editing);
        document.querySelectorAll('.canvas-doc-layer').forEach((el) => {
            el.contentEditable = doc.editing ? 'true' : 'false';
        });
        if (typeof window !== 'undefined' && typeof window.__pdfSyncEditModeButtons === 'function') {
            window.__PDF_EDIT_MODE_ENABLED = doc.editing;
            window.__pdfSyncEditModeButtons();
        }
        if (doc.editing) syncCanvasPropertiesPanel();
        return doc.editing;
    }
    function syncCanvasLayers() {
        const page = currentCanvasPage();
        const list = document.getElementById('layerList');
        if (!list) return;
        list.innerHTML = '';
        if (!page || !Array.isArray(page.layers)) return;
        page.layers.forEach((layer, index) => {
            const row = document.createElement('div');
            row.className = 'layer-row' + (layer.id === page.activeLayerId ? ' active' : '');
            row.dataset.layerId = layer.id;
            const name = document.createElement('span');
            name.textContent = layer.name || `Layer ${index + 1}`;
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'layer-delete';
            del.textContent = 'x';
            del.title = 'Delete layer';
            del.addEventListener('click', (event) => {
                event.stopPropagation();
                page.activeLayerId = layer.id;
                deleteActiveCanvasLayer();
            });
            row.addEventListener('click', () => {
                page.activeLayerId = layer.id;
                const node = document.querySelector(`[data-canvas-layer-id="${layer.id}"]`);
                if (node && typeof node.focus === 'function') node.focus();
                syncCanvasLayers();
                syncCanvasPropertiesPanel();
            });
            row.appendChild(name);
            row.appendChild(del);
            list.appendChild(row);
        });
    }
    function syncCanvasPageUi() {
        const doc = getCanvasDoc();
        const thumbs = document.getElementById('pageThumbs');
        if (thumbs) {
            thumbs.innerHTML = '';
            if (doc && Array.isArray(doc.pages)) {
                doc.pages.forEach((page, i) => {
                    const row = document.createElement('div');
                    row.className = 'thumb-row';
                    const pageNo = document.createElement('div');
                    pageNo.className = 'page-no';
                    pageNo.textContent = String(i + 1);
                    const thumb = document.createElement('div');
                    thumb.className = 'thumb' + (i === (doc.currentPage || 0) ? ' active' : '');
                    thumb.dataset.page = String(i + 1);
                    thumb.textContent = page.title || `Page ${i + 1}`;
                    thumb.addEventListener('click', () => {
                        doc.currentPage = i;
                        renderCanvasDoc();
                    });
                    row.appendChild(pageNo);
                    row.appendChild(thumb);
                    thumbs.appendChild(row);
                });
            }
        }
        if ($pages) {
            const count = doc && Array.isArray(doc.pages) ? doc.pages.length : 0;
            $pages.disabled = count === 0;
            $pages.min = '1';
            $pages.max = String(Math.max(1, count));
            $pages.value = String((doc && (doc.currentPage || 0) + 1) || 1);
        }
        syncCanvasLayers();
    }
    function createCanvasTextLayer(text, options = {}) {
        const id = `layer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        return {
            id,
            type: 'text',
            name: options.name || 'Text',
            text: String(text || ''),
            style: defaultCanvasLayerStyle(options.style || options)
        };
    }
    function renderCanvasDoc() {
        const doc = getCanvasDoc();
        const outCont = document.getElementById('outputContainer');
        if (!doc || !outCont) return;
        outCont.innerHTML = '';
        outCont.classList.toggle('canvas-editing', doc.editing === true);
        const pageData = currentCanvasPage();
        if (!pageData) return;
        const page = document.createElement('div');
        page.className = 'pdf-page canvas-doc-page' + (doc.kind === 'text' ? ' text-file-page' : '');
        page.setAttribute('role', 'document');
        page.setAttribute('aria-label', pageData.title || 'Canvas page');
        for (const layer of pageData.layers || []) {
            const el = document.createElement(layer.type === 'text' ? 'pre' : 'div');
            el.className = 'canvas-doc-layer';
            el.dataset.canvasLayerId = layer.id;
            el.contentEditable = doc.editing ? 'true' : 'false';
            layer.style = defaultCanvasLayerStyle(layer.style || {});
            applyCanvasStyleToNode(el, layer.style);
            el.textContent = layer.text || '';
            el.addEventListener('focus', () => {
                pageData.activeLayerId = layer.id;
                syncCanvasLayers();
                syncCanvasPropertiesPanel();
            });
            el.addEventListener('input', () => {
                layer.text = el.textContent || '';
            });
            page.appendChild(el);
        }
        outCont.appendChild(page);
        syncCanvasPageUi();
    }
    function createCanvasDoc(kind, title, layers) {
        reset();
        const firstLayer = layers && layers[0] ? layers[0] : createCanvasTextLayer('', { name: 'Text' });
        if (typeof window !== 'undefined') {
            window.__keypdfCanvasDoc = {
                kind,
                title,
                currentPage: 0,
                editing: false,
                pages: [{
                    title: title || 'Page 1',
                    layers: [firstLayer],
                    activeLayerId: firstLayer.id
                }]
            };
            window.__currentPdfFileName__ = null;
            window.__keypdfCanvasPdfName = String(title || 'canvas-document').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '-').trim() + '.pdf';
            window.__pdfFileBytes = null;
            window.__pdfFileText = '';
            if (typeof window.updateFileNameDisplay === 'function') {
                window.updateFileNameDisplay(title || 'Canvas document');
            }
        }
        renderCanvasDoc();
    }
    function addCanvasTextLayer(text = 'New text') {
        const page = currentCanvasPage();
        if (!page) return false;
        const layer = createCanvasTextLayer(text, { name: `Text ${page.layers.length + 1}` });
        page.layers.push(layer);
        page.activeLayerId = layer.id;
        renderCanvasDoc();
        setCanvasEditMode(true);
        const node = document.querySelector(`[data-canvas-layer-id="${layer.id}"]`);
        if (node && typeof node.focus === 'function') node.focus();
        return true;
    }
    function bindCanvasTextPropertiesPanel() {
        if (typeof document === 'undefined' || document.documentElement.dataset.canvasTextPropertiesBound === '1') return;
        document.documentElement.dataset.canvasTextPropertiesBound = '1';
        const isCanvasActive = () => typeof window !== 'undefined'
            && typeof window.__keypdfHasCanvasDoc === 'function'
            && window.__keypdfHasCanvasDoc();
        const colorPopup = () => document.getElementById('txt-color-popup');
        const ensureColorGrid = () => {
            const grid = document.getElementById('txt-color-grid');
            if (!grid || grid.childElementCount) return;
            [
                '#000000', '#444444', '#666666', '#999999', '#cccccc', '#eeeeee', '#f3f3f3', '#ffffff', '#980000', '#ff0000',
                '#ff9900', '#ffff00', '#00ff00', '#00ffff', '#4a86e8', '#0000ff', '#9900ff', '#ff00ff', '#e6b8af', '#f4cccc',
                '#fce5cd', '#fff2cc', '#d9ead3', '#d0e0e3', '#c9daf8', '#cfe2f3', '#d9d2e9', '#ead1dc', '#dd7e6b', '#ea9999',
                '#f9cb9c', '#ffe599', '#b6d7a8', '#a2c4c9', '#a4c2f4', '#9fc5e8', '#b4a7d6', '#d5a6bd', '#cc4125', '#e06666'
            ].forEach(hex => {
                const cell = document.createElement('div');
                cell.className = 'txt-color-cell';
                cell.style.background = hex;
                cell.title = hex;
                grid.appendChild(cell);
            });
        };
        const toggleColorPopup = (force) => {
            const popup = colorPopup();
            if (!popup) return;
            const show = force !== undefined ? force : popup.style.display === 'none';
            if (show) {
                ensureColorGrid();
                // hue/sat wheel + RGB fields (built by the json editor module,
                // shared through the same popup + #txt-color-custom apply path)
                if (window.__kpEnsureColorWheel) window.__kpEnsureColorWheel();
                const wrap = document.getElementById('txt-color-wheel-wrap');
                const custom = document.getElementById('txt-color-custom');
                if (wrap && wrap.__kpSyncFromHex && custom) wrap.__kpSyncFromHex(custom.value);
            }
            popup.style.display = show ? 'block' : 'none';
        };
        const updateNumberInput = (id, delta, min, precision) => {
            const input = document.getElementById(id);
            const factor = Math.pow(10, precision || 0);
            const next = Math.max(min, Math.round(((Number(input && input.value) || 0) + delta) * factor) / factor);
            if (input) input.value = String(next);
            return next;
        };
        document.addEventListener('change', (event) => {
            if (!isCanvasActive()) return;
            const target = event.target;
            if (!target) return;
            if (target.id === 'txt-font-family') {
                applyCanvasFormatting({ fontFamily: target.value || '"Courier New", Courier, monospace' });
            } else if (target.id === 'txt-font-size') {
                applyCanvasFormatting({ fontSize: Math.max(4, Number(target.value) || 13) });
            } else if (target.id === 'txt-color-hex' || target.id === 'txt-color-custom') {
                applyCanvasFormatting({ color: normalizeCanvasHex(target.value, activeCanvasLayer()?.style?.color || '#111827') });
            } else if (target.id === 'txt-line-height') {
                applyCanvasFormatting({ lineHeight: Math.max(0.8, Number(target.value) || 1.5) });
            } else if (target.id === 'txt-letter-spacing') {
                applyCanvasFormatting({ letterSpacing: Number(target.value) || 0 });
            } else {
                return;
            }
            event.stopImmediatePropagation();
        }, true);
        document.addEventListener('mousedown', (event) => {
            if (!isCanvasActive()) return;
            const target = event.target && event.target.closest && event.target.closest('[data-txt-style], [data-txt-align], .txt-color-cell, #txt-color-btn, #txt-color-apply, #txt-size-dec, #txt-size-inc, #txt-ls-dec, #txt-ls-inc, #txt-lh-dec, #txt-lh-inc, #txt-delete-box');
            if (!target) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            const layer = activeCanvasLayer();
            const style = defaultCanvasLayerStyle(layer && layer.style || {});
            if (target.id === 'txt-color-btn') {
                toggleColorPopup();
                return;
            }
            if (target.matches('.txt-color-cell, #txt-color-apply')) {
                const custom = document.getElementById('txt-color-custom');
                const raw = target.matches('.txt-color-cell') ? window.getComputedStyle(target).backgroundColor : (custom && custom.value);
                applyCanvasFormatting({ color: normalizeCanvasHex(raw, style.color) });
                toggleColorPopup(false);
                return;
            }
            if (target.dataset.txtStyle === 'bold') {
                applyCanvasFormatting({ fontWeight: Number(style.fontWeight) >= 700 || style.fontWeight === 'bold' ? '400' : '700' });
            } else if (target.dataset.txtStyle === 'italic') {
                applyCanvasFormatting({ fontStyle: style.fontStyle === 'italic' ? 'normal' : 'italic' });
            } else if (target.dataset.txtStyle === 'underline' || target.dataset.txtStyle === 'strike') {
                const token = target.dataset.txtStyle === 'underline' ? 'underline' : 'line-through';
                let decorations = String(style.textDecoration || '').split(/\s+/).filter(Boolean).filter(value => value !== 'none');
                decorations = decorations.includes(token) ? decorations.filter(value => value !== token) : decorations.concat(token);
                applyCanvasFormatting({ textDecoration: decorations.length ? decorations.join(' ') : 'none' });
            } else if (target.dataset.txtAlign) {
                applyCanvasFormatting({ textAlign: target.dataset.txtAlign });
            } else if (target.id === 'txt-size-dec' || target.id === 'txt-size-inc') {
                applyCanvasFormatting({ fontSize: updateNumberInput('txt-font-size', target.id === 'txt-size-inc' ? 1 : -1, 4, 0) });
            } else if (target.id === 'txt-ls-dec' || target.id === 'txt-ls-inc') {
                applyCanvasFormatting({ letterSpacing: updateNumberInput('txt-letter-spacing', target.id === 'txt-ls-inc' ? 0.1 : -0.1, -999, 1) });
            } else if (target.id === 'txt-lh-dec' || target.id === 'txt-lh-inc') {
                applyCanvasFormatting({ lineHeight: updateNumberInput('txt-line-height', target.id === 'txt-lh-inc' ? 0.05 : -0.05, 0.8, 2) });
            } else if (target.id === 'txt-delete-box') {
                deleteActiveCanvasLayer();
            }
        }, true);
        document.addEventListener('mousedown', (event) => {
            if (!isCanvasActive()) return;
            const popup = colorPopup();
            if (popup && popup.style.display !== 'none'
                && !(event.target.closest && event.target.closest('#txt-color-popup, #txt-color-btn'))) {
                toggleColorPopup(false);
            }
        }, true);
        // "Upload Font" — import a custom .ttf so it can be applied on screen
        // and embedded on save (other formats register for display only).
        const uploadBtn = document.getElementById('txt-upload-font');
        const fontFileInput = document.getElementById('txt-font-file');
        if (uploadBtn && fontFileInput) {
            uploadBtn.addEventListener('mousedown', (event) => {
                event.preventDefault(); // keep any active text selection alive
                fontFileInput.click();
            });
            fontFileInput.addEventListener('change', async () => {
                const file = fontFileInput.files && fontFileInput.files[0];
                fontFileInput.value = '';
                if (!file) return;
                try {
                    await loadCanvasCustomFont(file);
                } catch (err) {
                    const meta = document.getElementById('txt-font-meta');
                    if (meta) meta.textContent = `Could not load font: ${err && err.message ? err.message : err}`;
                }
            });
        }
    }
    function newEmptyCanvasPage() {
        const doc = getCanvasDoc();
        if (doc && Array.isArray(doc.pages)) {
            const layer = createCanvasTextLayer('', { name: 'Text 1' });
            doc.pages.push({
                title: `Page ${doc.pages.length + 1}`,
                layers: [layer],
                activeLayerId: layer.id
            });
            doc.currentPage = doc.pages.length - 1;
            renderCanvasDoc();
        } else {
            createCanvasDoc('blank', 'Untitled page', [createCanvasTextLayer('', { name: 'Text 1' })]);
        }
        setCanvasEditMode(true);
    }
    async function showTextFile(file) {
        setParagraphSourceHint(true);
        const text = await file.text();
        createCanvasDoc('text', file.name || 'text file', [createCanvasTextLayer(text, { name: 'Text file' })]);
        if ($out) {
            $out.classList.remove('text-file-viewer');
            delete $out.dataset.openTextFile;
            $out.textContent = '';
        }
    }
    // Paragraph-source hint: imports whose source is inherently paragraph-flow
    // (Markdown/HTML/plaintext/Word) set this true so edit mode collapses each
    // column into a single reflowing textbox. Plain PDFs and images leave it
    // false so the geometric paragraph-vs-poster classifier decides per page.
    // Read by groupAdjacentTextLines (json-page-editor.js) at edit-mode entry.
    function setParagraphSourceHint(on) {
        if (typeof window !== 'undefined') window.__pdfParagraphSourceHint = !!on;
    }
    async function loadAnyFile(file) {
        if (!file) return;
        // Forget any prior .canvas source unless THIS open is a canvas (which
        // re-sets it in canvasFileToPdfBytes) — keeps the "Canvas Background"
        // action bound to the currently-open canvas only.
        if (typeof window !== 'undefined' && !isCanvasFile(file)) window.__keypdfLastCanvasFile = null;
        if (isPdfFile(file)) {
            setParagraphSourceHint(false);
            await loadPdfFile(file);
            return;
        }
        if (isDocxFile(file)) {
            // index.html has a Word-specific importer that also listens to this
            // input/drop event. Leave .docx to that handler to avoid duplicate loads.
            // (That handler sets the paragraph-source hint itself.)
            return;
        }
        // PostScript must be checked BEFORE images — some browsers report a .ps/.eps
        // MIME that isSupportedImageFile would otherwise swallow, routing it to the
        // raster image decoder (which can't decode PostScript → "could not decode").
        if (isPostScriptFile(file)) {
            setParagraphSourceHint(false);
            $out.textContent = 'Converting PostScript to PDF…';
            const pdfBytes = await postscriptFileToPdfBytes(file);
            const name = (file.name || 'postscript').replace(/\.(e?ps)$/i, '') + '.pdf';
            await loadPdfFile({
                name,
                type: 'application/pdf',
                async arrayBuffer() {
                    return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
                }
            });
            return;
        }
        if (isSupportedImageFile(file)) {
            setParagraphSourceHint(false);
            const isSvg = fileExtension(file) === 'svg' || String(file.type || '').toLowerCase() === 'image/svg+xml';
            $out.textContent = isSvg ? 'Converting SVG to PDF (vector)…' : 'Converting image to PDF…';
            const pdfBytes = isSvg ? await svgFileToPdfBytes(file) : await imageFileToPdfBytes(file);
            const name = (file.name || 'image').replace(/\.[^.]+$/, '') + '.pdf';
            await loadPdfFile({
                name,
                type: 'application/pdf',
                async arrayBuffer() {
                    return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
                }
            });
            return;
        }
        if (isHtmlFile(file)) {
            setParagraphSourceHint(true);
            $out.textContent = 'Rendering HTML with html2canvas…';
            const pdfBytes = await htmlFileToPdfBytes(file);
            const name = (file.name || 'html').replace(/\.[^.]+$/, '') + '.pdf';
            await loadPdfFile({
                name,
                type: 'application/pdf',
                async arrayBuffer() {
                    return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
                }
            });
            return;
        }
        if (isMarkdownFile(file)) {
            setParagraphSourceHint(true);
            $out.textContent = 'Rendering Markdown to standard pages…';
            const pdfBytes = await markdownFileToPdfBytes(file);
            const name = (file.name || 'markdown').replace(/\.(md|markdown)$/i, '') + '.pdf';
            await loadPdfFile({
                name,
                type: 'application/pdf',
                async arrayBuffer() {
                    return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
                }
            });
            return;
        }
        if (isCanvasFile(file)) {
            setParagraphSourceHint(true);
            $out.textContent = 'Rendering JSON Canvas…';
            const pdfBytes = await canvasFileToPdfBytes(file);
            const name = (file.name || 'canvas').replace(/\.canvas$/i, '') + '.pdf';
            await loadPdfFile({
                name,
                type: 'application/pdf',
                async arrayBuffer() {
                    return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
                }
            });
            return;
        }
        if (isEpubFile(file)) {
            setParagraphSourceHint(true);
            $out.textContent = 'Rendering EPUB…';
            await openEpubFile(file);
            return;
        }
        if (isTextFile(file)) {
            await showTextFile(file);
            return;
        }
        $out.textContent = `Unsupported file type: ${file.name || file.type || 'unknown file'}`;
    }
    // ISO/TS 32004 PDF MAC verify-on-open. Given the original ENCRYPTED file bytes,
    // recover the file encryption key (V5/R6) and verify the trailer /AuthCode token.
    // Surfaces result on window.__pdfMacStatus and the console; never throws.
    async function verifyPdfMacOnOpen(encBytes) {
        const setStatus = (s) => { try { window.__pdfMacStatus = s; } catch (_) { } return s; };
        const ops = (typeof window !== 'undefined') ? window.__pdfPageOps : null;
        const mac = (typeof window !== 'undefined') ? window.__pdfMac : null;
        const text = new TextDecoder('latin1').decode(encBytes);
        const hasAuthCode = /\/AuthCode\s*<</.test(text);
        const hasKdfSalt = /\/KDFSalt\b/.test(text);
        // Detect "MAC required" opt-in even when the token is absent (KDFSalt present).
        if (!hasAuthCode) {
            const reason = hasKdfSalt
                ? 'Encrypt dict declares /KDFSalt but no /AuthCode token present — MAC required but missing'
                : 'no PDF MAC token present';
            if (hasKdfSalt) console.warn('[MAC] ' + reason);
            return setStatus({ present: false, verified: false, reason });
        }
        if (!ops || !mac || typeof ops.verifyMac !== 'function' || !ops._PDFDocument) {
            const reason = 'PDF MAC token present but verifier (pdf-mac.js/pdf-page-ops.js) unavailable';
            console.warn('[MAC] ' + reason);
            return setStatus({ present: true, verified: false, reason });
        }
        // Recover the file encryption key. Try empty password first, else prompt.
        let fek = null, kdfSalt = null;
        const tryKey = async (pw) => {
            const doc = new ops._PDFDocument(encBytes).parse();
            await doc.setupDecryption(pw || '');
            const enc = doc.resolve(doc.trailer.get('Encrypt'));
            const V = Number(enc.get('V')) || 0;
            if (V < 5 || !doc.encrypt || !doc.encrypt.fek) throw new Error('MAC requires V>=5 file key');
            const salt = enc.get('KDFSalt');
            if (!salt || !salt.bytes || salt.bytes.length !== 32) throw new Error('/KDFSalt missing or not 32 bytes');
            return { fek: doc.encrypt.fek, kdfSalt: salt.bytes };
        };
        try { const r = await tryKey(''); fek = r.fek; kdfSalt = r.kdfSalt; }
        catch (e1) {
            try {
                const entered = (typeof prompt === 'function') ? prompt('Encrypted PDF — enter password to verify its integrity MAC:', '') : null;
                if (entered != null) { const r = await tryKey(entered); fek = r.fek; kdfSalt = r.kdfSalt; }
            } catch (e2) { /* fall through */ }
        }
        if (!fek || !kdfSalt) {
            const reason = 'PDF MAC token present but the file key / KDFSalt could not be recovered for verification';
            console.warn('[MAC] ' + reason);
            return setStatus({ present: true, verified: false, reason });
        }
        const res = await ops.verifyMac(encBytes, fek, kdfSalt);
        const status = { present: !!res.present, verified: !!res.verified, reason: res.reason || '', byteRange: res.byteRange || null };
        if (status.verified) console.log('[MAC] INTACT — ISO/TS 32004 PDF MAC verified');
        else console.warn('[MAC] TAMPERED / invalid — ' + status.reason);
        return setStatus(status);
    }
    // Extract CMYK→sRGB ICC profile from /OutputIntents and set window.__kpCmykIccLookup
    async function extractCmykOutputIntentIcc(catalogObj) {
        if (!catalogObj || !catalogObj.dict) return;
        const dictStr = catalogObj.dict;
        if (!dictStr.includes('/OutputIntents')) return;
        // Resolve intent dict: handle both inline array and indirect reference
        let intentKey = null;
        const inlineArr = dictStr.match(/\/OutputIntents\s*\[([^\]]*)\]/);
        if (inlineArr) {
            const refM = inlineArr[1].match(/(\d+)\s+(\d+)\s+R/);
            if (refM) intentKey = `${refM[1]} ${refM[2]}`;
        }
        if (!intentKey) {
            // /OutputIntents is an indirect reference to an array object
            const refM = dictStr.match(/\/OutputIntents\s+(\d+)\s+(\d+)\s+R/);
            if (refM) {
                const arrObj = await getObjectByKey(`${refM[1]} ${refM[2]}`);
                if (arrObj) {
                    const arrContent = arrObj.raw || arrObj.dict || '';
                    const innerRef = arrContent.match(/(\d+)\s+(\d+)\s+R/);
                    if (innerRef) intentKey = `${innerRef[1]} ${innerRef[2]}`;
                }
            }
        }
        if (!intentKey) return;
        const intentObj = await getObjectByKey(intentKey);
        if (!intentObj || !intentObj.dict) return;
        const profMatch = intentObj.dict.match(/\/DestOutputProfile\s+(\d+)\s+(\d+)\s+R/);
        if (!profMatch) return;
        const profileObj = await getObjectByKey(`${profMatch[1]} ${profMatch[2]}`);
        if (!profileObj) return;
        // Decode the ICC profile stream using the standard stream decoder
        let iccBytes = null;
        if (typeof extractAndDecodeStream === 'function') {
            try {
                await extractAndDecodeStream(profileObj, fileBytes, fileText);
                if (profileObj._decodedBytes instanceof Uint8Array && profileObj._decodedBytes.length > 100) {
                    iccBytes = profileObj._decodedBytes;
                }
            } catch (_) {}
        }
        if (!iccBytes || iccBytes.length < 100) return;
        const parseCmykIcc = typeof window !== 'undefined' && window.__pdfUtils && window.__pdfUtils.parseCmykIccProfile;
        if (typeof parseCmykIcc !== 'function') return;
        const lookup = parseCmykIcc(iccBytes);
        if (typeof lookup === 'function') {
            window.__kpCmykIccLookup = lookup;
        }
    }
    async function loadPdfFile(file, repairAttempt = false) {
        var _a;
        const openStarted = performance.now();
        if (typeof window !== 'undefined') window.__pdfOpenProfile = { startedAt: openStarted };
        reset();
        if (!file)
            return;
        if (typeof window !== 'undefined') {
            window.__pdfFirstPagePending = true;
            window.__pdfInitialPagesPending = true;
            window.__pdfRenderedPageKeysThisLoad = new Set();
            window.__pdfRenderedPageMilestones = [];
            window.__pdfFirstPageRenderedAt = 0;
        }
        // Do not start the complete bundled base-font archive here. Native page
        // rendering loads an individual standard face on demand; expanding every
        // base font during open blocks delivery of the worker parser result.
        if (typeof window !== 'undefined' && window.__PDF_BASE_FONT_LOAD_PROMISE__) {
            window.__PDF_BASE_FONT_LOAD_PROMISE__.catch((err) => {
                try {
                    debugInfo.push(`[FontCache] Browser base-font preload failed: ${err && err.message ? err.message : err}`);
                }
                catch (_) { }
            });
        }
        $out.textContent = 'Parsing…';
        const buf = await file.arrayBuffer();
        if (typeof window !== 'undefined') window.__pdfOpenProfile.readBytesMs = performance.now() - openStarted;
        // Store raw PDF bytes as a Uint8Array.  These bytes represent the entire PDF file
        // contents as selected by the user.  We also expose these bytes on the global
        // window object so that other modules (e.g. the image decoder) can access the
        // underlying PDF data when extracting embedded resources.  Without this
        // assignment, the bytes are only captured in the closure of main.js and are
        // inaccessible to scripts like images.js, which need the raw PDF data to
        // correctly extract JPEG streams.  By storing it on window, we avoid any
        // dependencies on external libraries while still keeping the data available
        // for downstream decoding.
        fileBytes = new Uint8Array(buf);
        // /BrotliDecode streams (PDF Association extension to ISO 32000-2) are
        // read NATIVELY — the file is never rewritten, so a save keeps them as
        // Brotli. Just make sure the decoder (its static dictionary) is ready
        // before parsing starts.
        if (typeof window !== 'undefined' && window.__kpBrotli && window.__kpBrotli.mentioned(fileBytes)) {
            window.__kpDocUsesBrotli = true;
            try { await window.__kpBrotli.init(); }
            catch (brErr) { console.warn('[Brotli] decoder unavailable:', brErr && brErr.message ? brErr.message : brErr); }
        }
        else if (typeof window !== 'undefined') {
            window.__kpDocUsesBrotli = false;
        }
        // Expose a copy of the PDF file bytes globally.  We attach the original
        // Uint8Array rather than cloning it to avoid unnecessary memory usage.  Note
        // that images.js will only read from this array and not mutate it.
        if (typeof window !== 'undefined') {
            try {
                window.__pdfFileBytes = fileBytes;
            }
            catch (_) {
                // In non-browser environments window may not exist, ignore.
            }
        }
        const probeStarted = performance.now();
        const probeDecoder = new TextDecoder('latin1');
        const headBytes = fileBytes.subarray(0, Math.min(fileBytes.length, 4096));
        const tailBytes = fileBytes.subarray(Math.max(0, fileBytes.length - 262144));
        const pdfProbeText = probeDecoder.decode(headBytes) + '\n' + probeDecoder.decode(tailBytes);
        fileText = '';
        if (typeof window !== 'undefined') window.__pdfOpenProfile.decodeTextMs = performance.now() - probeStarted;
        if (typeof window !== 'undefined') {
            try {
                window.__pdfFileText = '';
            }
            catch (_) {
                // In non-browser environments window may not exist, ignore.
            }
        }
        let decryptedByQpdf = false;
        if (checkEncryption(pdfProbeText)) {
            // ── ISO/TS 32004 PDF MAC verify-on-open ───────────────────────────
            // Verify the document-integrity MAC on the ORIGINAL encrypted bytes
            // (before qpdf replaces them with plaintext), independently recovering
            // the file encryption key via __pdfPageOps.setupDecryption.
            try { await verifyPdfMacOnOpen(fileBytes); }
            catch (e) { debugInfo.push('[MAC] verify-on-open error: ' + (e && e.message)); }
            $out.textContent = 'Decrypting with qpdf…';
            const decryptor = typeof window !== 'undefined' ? window.__qpdfEncryption : null;
            if (!decryptor || typeof decryptor.decryptForOpen !== 'function') {
                $out.textContent = 'PDF is encrypted, but qpdf encryption support is not loaded.';
                return;
            }
            const decrypted = await decryptor.decryptForOpen(fileBytes, file.name || 'document.pdf');
            if (!decrypted || !decrypted.ok || !(decrypted.bytes instanceof Uint8Array)) {
                const message = decrypted && decrypted.message ? decrypted.message : 'PDF is encrypted and could not be decrypted by qpdf.';
                debugInfo.push(`[QPDF Encryption] ${message}`);
                $out.textContent = message;
                return;
            }
            fileBytes = decrypted.bytes;
            fileText = new TextDecoder('latin1').decode(fileBytes);
            window.__pdfFileBytes = fileBytes;
            window.__pdfFileText = fileText;
            window.__pdfDecryptedByQpdf = true;
            decryptedByQpdf = true;
        }
        // (console.clear removed — it wiped logs on every PDF load; keep the log.)
        mark('Start PDF Parse');
        perfLog("--- Starting PDF Parse ---");
        debugInfo = [`=== PDF Parse Debug Info ===`, `File size: ${buf.byteLength} bytes`];
        if (decryptedByQpdf) {
            debugInfo.push('[QPDF Encryption] PDF decrypted before parsing.');
        }
        const linearizationInfo = inspectLinearizationDictionary(probeDecoder.decode(headBytes), buf.byteLength);
        if (typeof window !== 'undefined') {
            window.__pdfLinearizationInfo = linearizationInfo;
        }
        if (linearizationInfo.isLinearized) {
            debugInfo.push(`[Linearization] Found linearization dictionary ${linearizationInfo.objectNumber} ${linearizationInfo.generation}: /L=${linearizationInfo.fileLength}, /N=${linearizationInfo.pageCount}, /T=${linearizationInfo.mainXRefOffset}`);
            if (linearizationInfo.issues.length) {
                linearizationInfo.issues.forEach(issue => debugInfo.push(`[Linearization] WARNING: ${issue}`));
            }
        }
        else {
            debugInfo.push('[Linearization] No linearization dictionary detected in first 1024 bytes.');
        }
        debugInfo.push(`[Step 1] Lazy loading mode engaged (objects decoded on demand).`);
        const recordXrefSummary = () => {
            mark('Discovered root + xrefs');
            perfLog(`[Step 2] Parsed XRef, root key: ${rootKey || 'none'}.`);
            debugInfo.push(`[Step 2] Parsed XRef, root key: ${rootKey || 'none'}`);
            debugInfo.push(`[XRef Map] ${xrefEntries.size} total entries`);
            if (shouldCollectVerboseXrefMap()) {
                const xrefMapLines = [];
                const sortedXrefNums = Array.from(xrefEntries.keys()).sort((a, b) => a - b);
                for (const objNum of sortedXrefNums) {
                    const entry = xrefEntries.get(objNum);
                    const gen = entry.gen || 0;
                    let line = `${objNum}/${gen}: `;
                    if (entry.type === 'free')
                        line += `free; next_free = ${entry.nextFree}`;
                    else if (entry.type === 'in-use')
                        line += `uncompressed; offset = ${entry.offset}`;
                    else if (entry.type === 'compressed')
                        line += `compressed; stream = ${entry.objStm}, index = ${entry.index}`;
                    xrefMapLines.push(line);
                }
                console.log(`[XRef Map] ${xrefEntries.size} entries:`);
                xrefMapLines.slice(0, 50).forEach(line => console.log(line));
                if (xrefMapLines.length > 50) {
                    console.log(`... and ${xrefMapLines.length - 50} more entries (enable __PDF_VERBOSE_XREF_MAP__ for full detail)`);
                }
                xrefMapLines.forEach(line => debugInfo.push(line));
            }
        };
        // Once structural discovery + page collection are done, on-demand stream
        // extraction works purely from byte ranges (extractAndDecodeStream no longer
        // needs the whole-file string). Drop the ~2x-file-size latin1 string for
        // large docs so it doesn't sit in memory through the whole edit session and
        // tip the tab over. The lazy getter above rebuilds it if anything still asks.
        const releaseWholeFileText = () => {
            try {
                if (fileBytes && fileBytes.length > 32 * 1024 * 1024) {
                    fileText = '';
                    if (typeof window !== 'undefined') window.__pdfFileText = '';
                    debugInfo.push('[Memory] Released whole-file text cache after parse (on-demand byte parsing in effect).');
                }
            }
            catch (_) { }
        };
        let usedFastOpen = false;
        let needsPageIndexWarmup = false;
        let fastRootObj = null;
        try {
            const discoveryStarted = performance.now();
            await discoverRootAndXrefs(fileText, fileBytes);
            if (typeof window !== 'undefined') window.__pdfOpenProfile.discoveryTotalMs = performance.now() - discoveryStarted;
            recordXrefSummary();
            if (pagesTrustedByAnalyzer && typeof window !== 'undefined' && window.__pdfPageTreeSource === 'qpdf' && pages.length > 0) {
                usedFastOpen = true;
                debugInfo.push(`[Step 3] QPDF provided ${pages.length} page refs; skipped legacy page-tree traversal.`);
            }
            fastRootObj = rootKey ? await getObjectByKey(rootKey) : null;
            if (!usedFastOpen && rootKey && fastRootObj) {
                usedFastOpen = await collectDirectPagesFromCatalogRoot(rootKey);
                if (!usedFastOpen) {
                    await collectPagesFromRoot(rootKey, new Set(), 1);
                    usedFastOpen = pages.length > 0;
                    needsPageIndexWarmup = usedFastOpen;
                }
                usedFastOpen = pages.length > 0;
                if (usedFastOpen) {
                    if (needsPageIndexWarmup) {
                        debugInfo.push('[Step 3] Fast-open indexed the first page; full page list warming in background.');
                    }
                    else {
                        debugInfo.push(`[Step 3] Fast-open indexed all ${pages.length} pages from the top-level /Kids array.`);
                    }
                }
            }
        }
        catch (err) {
            debugInfo.push(`[FastOpen] Initial root/xref pass failed: ${err && err.message ? err.message : err}`);
        }
        if (usedFastOpen) {
            dedupePagesInPlace();
            mark('Pages collected');
            perfLog(`[Step 4] Total pages collected: ${pages.length}`);
            debugInfo.push(`[Step 4] Total pages collected: ${pages.length}`);
            perfLog("--- Parse Complete ---");
            showPerfSummary();
            // Extract CMYK output intent ICC profile BEFORE buildUI/render so images use it
            if (typeof window !== 'undefined') {
                window.__kpCmykIccLookup = null;
                try { await extractCmykOutputIntentIcc(fastRootObj); } catch (_) {}
            }
            buildUI();
            if (typeof window !== 'undefined') window.__pdfOpenProfile.loadTotalMs = performance.now() - openStarted;
            releaseWholeFileText();
            if (typeof window !== 'undefined') {
                try { window.__pdfRootKey = rootKey || ''; } catch (_) {}
                const pgListFast = pages.map((p) => ({ num: p.num, gen: p.gen }));
                try { window.__pdfCurrentLoadParams = { objects, pages: pgListFast }; } catch (_) {}
                if (typeof window.__pdfEnsureDocOutline === 'function') {
                    try {
                        window.__pdfEnsureDocOutline({ objects, pages: pgListFast });
                    } catch (_) { /* non-fatal */ }
                }
                honorOpenParamsFragment();
            }
            if (needsPageIndexWarmup && pages.length > 0) {
                const initialPageKey = getPageKey(pages[0]);
                warmPageIndexInBackground(loadSessionId, initialPageKey).catch(() => { });
            }
            return;
        }
        await discoverRootAndXrefs(fileText, fileBytes);
        recordXrefSummary();
        const rootObj = rootKey ? await getObjectByKey(rootKey) : null;
        if (typeof window !== 'undefined') { try { window.__pdfRootKey = rootKey || ''; } catch (_) {} }
        // Extract CMYK output intent ICC profile for accurate color rendering
        if (typeof window !== 'undefined') {
            window.__kpCmykIccLookup = null; // reset on each load
            try {
                await extractCmykOutputIntentIcc(rootObj);
            } catch (_) {}
        }
        // Only traverse page tree if pages weren't already populated by AdvancedPDFAnalyzer
        if (!pages.length && rootKey && rootObj) {
            perfLog("[Step 3] Traversing page tree from /Root...");
            await collectPagesFromRoot(rootKey);
            perfLog(`[Step 3] Found ${pages.length} pages via tree traversal.`);
            mark('Collected pages via root traversal');
            debugInfo.push(`[Step 3] Found ${pages.length} pages via tree traversal`);
        }
        else if (!pages.length && rootKey) {
            console.warn("[Step 3] Root object identified but not found in objects.");
            debugInfo.push(`[Step 3] WARNING: Root ${rootKey} identified but not found`);
        }
        if (!pages.length) {
            console.warn('[Step 4] No pages via /Root tree. Fallback scanning /Type /Page.');
            debugInfo.push('[Step 4] No pages via /Root tree. Fallback scanning /Type /Page.');
            await collectPages();
            perfLog(`[Step 4] Found ${pages.length} pages via fallback scan.`);
            mark('Collected pages via fallback scan');
            debugInfo.push(`[Step 4] Found ${pages.length} pages via fallback scan`);
        }
        if (!pages.length && !repairAttempt && typeof window !== 'undefined') {
            const qpdf = window.__qpdfStructure;
            if (qpdf && typeof qpdf.repairPdf === 'function' && fileBytes && fileBytes.length) {
                $out.textContent = 'Repairing damaged PDF with qpdf…';
                debugInfo.push('[QPDF Repair] No pages found via JS parsing; attempting qpdf recovery.');
                try {
                    const repaired = await qpdf.repairPdf(fileBytes);
                    if (repaired instanceof Uint8Array && repaired.length > 0) {
                        const repairedFile = {
                            name: (file && file.name) || 'document.pdf',
                            type: 'application/pdf',
                            async arrayBuffer() {
                                return repaired.buffer.slice(repaired.byteOffset, repaired.byteOffset + repaired.byteLength);
                            }
                        };
                        await loadPdfFile(repairedFile, true);
                        if (pages.length) {
                            debugInfo.push(`[QPDF Repair] Recovered ${pages.length} page(s) after qpdf repair.`);
                        }
                        return;
                    }
                    debugInfo.push('[QPDF Repair] qpdf returned no usable output; keeping original parse result.');
                }
                catch (err) {
                    debugInfo.push(`[QPDF Repair] qpdf repair failed: ${err && err.message ? err.message : err}`);
                }
            }
        }
        dedupePagesInPlace();
        if (!pagesTrustedByAnalyzer) {
            await filterValidPagesInPlace();
        }
        mark('Pages collected');
        perfLog(`[Step 4] Total pages collected: ${pages.length}`);
        debugInfo.push(`[Step 4] Total pages collected: ${pages.length}`);
        perfLog("--- Parse Complete ---");
        showPerfSummary();
        buildUI();
        releaseWholeFileText();
        // Parse the PDF's own document outline (bookmarks) — ISO 32000-2 §12.3.3.
        // Uses the finalized page list so item destinations map to page numbers.
        if (typeof window !== 'undefined') {
            const pgList = pages.map((p) => ({ num: p.num, gen: p.gen }));
            try { window.__pdfCurrentLoadParams = { objects, pages: pgList }; } catch (_) {}
            if (typeof window.__pdfEnsureDocOutline === 'function') {
                try {
                    window.__pdfEnsureDocOutline({ objects, pages: pgList });
                } catch (_) { /* non-fatal */ }
            }
            honorOpenParamsFragment();
        }
    }
    // Annex O deep-linking: after a document finishes loading, honour any PDF
    // Open Parameters in location.hash (#page=N / #nameddest=NAME / #dest= /
    // bare #N). Deferred a frame so page divs + thumbnails exist. No-ops on the
    // shells' own hash modes (embed/autoedit/kp-handoff/verbose/sp-*).
    function honorOpenParamsFragment() {
        if (typeof window === 'undefined') return;
        try {
            const hash = String(window.location && window.location.hash || '');
            if (!hash) return;
            if (typeof window.__pdfFragmentHasOpenParams === 'function'
                && !window.__pdfFragmentHasOpenParams(hash)) return;
            if (typeof window.__pdfGoToFragment !== 'function') return;
            // The initial load performs its own layout + scroll settle which can
            // reset the current page AFTER a single-frame nav. Re-assert the
            // deep-link a few times over ~700ms so it wins over that settle,
            // then stop (avoid fighting the user if they scroll away).
            let attempts = 0;
            const fire = () => {
                if (attempts++ > 5) return;
                // Bail if the hash changed out from under us (user navigated).
                const nowHash = String(window.location && window.location.hash || '');
                if (nowHash !== hash) return;
                try { window.__pdfGoToFragment(hash); } catch (_) {}
                setTimeout(fire, 150);
            };
            requestAnimationFrame(fire);
        } catch (_) { /* non-fatal */ }
    }
    if (typeof window !== 'undefined' && !window.__pdfOpenParamsHashListenerBound) {
        window.__pdfOpenParamsHashListenerBound = true;
        // Live hash changes re-navigate — but only for PDF Open Parameters, so
        // embed/autoedit/kp-handoff/sp-* hash transitions are never hijacked.
        window.addEventListener('hashchange', function () {
            try {
                if (!window.__pdfCurrentLoadParams) return; // no document open
                const hash = String(window.location && window.location.hash || '');
                if (!hash) return;
                if (typeof window.__pdfFragmentHasOpenParams === 'function'
                    && !window.__pdfFragmentHasOpenParams(hash)) return;
                if (typeof window.__pdfGoToFragment === 'function') {
                    window.__pdfGoToFragment(hash);
                }
            } catch (_) { /* non-fatal */ }
        });
    }
    if (typeof window !== 'undefined') {
        bindCanvasTextPropertiesPanel();
        window.__keypdfHasCanvasDoc = function () {
            const doc = window.__keypdfCanvasDoc;
            return !!(doc && Array.isArray(doc.pages) && doc.pages.length);
        };
        window.__keypdfToggleCanvasEditMode = function () {
            const doc = window.__keypdfCanvasDoc;
            if (!doc) return false;
            return setCanvasEditMode(doc.editing !== true);
        };
        window.__keypdfNewEmptyPage = function () {
            // With a PDF open, "+ Empty Page" must insert a REAL blank PDF page
            // (after the current one) so every normal editing tool works on it.
            // It used to switch to the separate canvas-writer doc, which visually
            // replaced the loaded document and none of the PDF tools could touch
            // it ("I create a blank page and cannot add any text").
            const qpdf = window.__qpdfStructure;
            if (pages.length && fileBytes && qpdf && typeof qpdf.buildCustomPdf === 'function') {
                (async () => {
                    try {
                        if (typeof window.__pdfAutoSaveEditsIfNeeded === 'function') {
                            try { await window.__pdfAutoSaveEditsIfNeeded(false); } catch (_) { /* keep current bytes */ }
                        }
                        const total = pages.length;
                        const cur = Math.max(1, Math.min(total, Number(typeof window.__pdfGetCurrentPageNumber === 'function' ? window.__pdfGetCurrentPageNumber() : 1) || 1));
                        // Match the current page's size; letter as a last resort.
                        let w = 612, h = 792;
                        try {
                            const box = await ctx.getPageBox(getPageKey(cur - 1));
                            if (Array.isArray(box) && box.length >= 4) {
                                const bw = Math.abs(box[2] - box[0]);
                                const bh = Math.abs(box[3] - box[1]);
                                if (bw > 1 && bh > 1) { w = bw; h = bh; }
                            }
                        } catch (_) { }
                        const dicts = [
                            '<< /Type /Catalog /Pages 2 0 R >>',
                            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
                            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << >> >>`
                        ];
                        let body = '%PDF-1.4\n';
                        const offsets = [];
                        dicts.forEach((dict, i) => {
                            offsets.push(body.length);
                            body += `${i + 1} 0 obj\n${dict}\nendobj\n`;
                        });
                        const xrefStart = body.length;
                        body += `xref\n0 ${dicts.length + 1}\n0000000000 65535 f \n`;
                        offsets.forEach((off) => { body += String(off).padStart(10, '0') + ' 00000 n \n'; });
                        body += `trailer\n<< /Size ${dicts.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
                        const blank = new TextEncoder().encode(body);
                        const srcBytes = (window.__pdfFileBytes instanceof Uint8Array && window.__pdfFileBytes.length) ? window.__pdfFileBytes : fileBytes;
                        const plan = [];
                        for (let i = 0; i < cur; i++) plan.push({ pdfIndex: 0, pageNumber: i });
                        plan.push({ pdfIndex: 1, pageNumber: 0 });
                        for (let i = cur; i < total; i++) plan.push({ pdfIndex: 0, pageNumber: i });
                        const merged = await qpdf.buildCustomPdf([srcBytes, blank], plan);
                        await window.__pdfLoadBytes(merged, window.__currentPdfFileName__ || 'document.pdf');
                        // This is a PDF now, never the previously opened .canvas.
                        window.__keypdfLastCanvasFile = null;
                        window.__keypdfCanvasBgColor = null;
                        window.__keypdfCanvasBgImage = null;
                        const insertedPage = cur + 1;
                        if (typeof window.__pdfGoToPageNumber === 'function') window.__pdfGoToPageNumber(insertedPage);
                        // Page navigation renders asynchronously. Do not leave a
                        // stale current index pointing at the old page: tools
                        // opened immediately after "+ Empty Page" must target the
                        // inserted blank page and have real page render data.
                        for (let waited = 0; waited < 10000; waited += 100) {
                            const index = insertedPage - 1;
                            const pageDiv = document.querySelector(`.pdf-page[data-page-index="${index}"]`);
                            if (pageDiv && pageDiv.__pdfPageData) {
                                // buildUI/page rendering can reset pageSel to 1
                                // after an early navigation request. Activate the
                                // inserted page only once it exists, and keep all
                                // three sources of current-page truth in sync.
                                window.__currentPageIndex = index;
                                const selector = document.getElementById('pageSel');
                                if (selector) selector.value = String(insertedPage);
                                if (typeof window.__pdfGoToPageNumber === 'function') {
                                    window.__pdfGoToPageNumber(insertedPage);
                                }
                                try { pageDiv.scrollIntoView({ block: 'nearest' }); } catch (_) { }
                                if (Number(window.__currentPageIndex) === index &&
                                    Number(typeof window.__pdfGetCurrentPageNumber === 'function'
                                        ? window.__pdfGetCurrentPageNumber() : insertedPage) === insertedPage) break;
                            }
                            await new Promise((resolve) => setTimeout(resolve, 100));
                        }
                    }
                    catch (err) {
                        console.error('[EmptyPage] blank-page insert failed:', err);
                        alert('Could not insert an empty page: ' + (err && err.message ? err.message : err));
                    }
                })();
                return true;
            }
            // No document open: start a REAL one-page blank PDF (not the canvas
            // writer doc — none of the PDF editing tools could touch that, so
            // "new page → add text" was a dead end) and drop straight into edit
            // mode so + Text / typing works immediately.
            (async () => {
                try {
                    const dicts = [
                        '<< /Type /Catalog /Pages 2 0 R >>',
                        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
                        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>'
                    ];
                    let body = '%PDF-1.4\n';
                    const offsets = [];
                    dicts.forEach((dict, i) => {
                        offsets.push(body.length);
                        body += `${i + 1} 0 obj\n${dict}\nendobj\n`;
                    });
                    const xrefStart = body.length;
                    body += `xref\n0 ${dicts.length + 1}\n0000000000 65535 f \n`;
                    offsets.forEach((off) => { body += String(off).padStart(10, '0') + ' 00000 n \n'; });
                    body += `trailer\n<< /Size ${dicts.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
                    await window.__pdfLoadBytes(new TextEncoder().encode(body), 'untitled.pdf');
                    window.__keypdfLastCanvasFile = null;
                    window.__keypdfCanvasBgColor = null;
                    window.__keypdfCanvasBgImage = null;
                    // Enter edit mode only after the page actually RENDERED —
                    // toggling against a not-yet-rendered page built the edit
                    // layer on a placeholder ("typed text invisible until a
                    // zoom forced a rebuild").
                    for (let waited = 0; waited < 8000; waited += 150) {
                        const cv = document.querySelector('.pdf-page canvas');
                        if (cv && cv.width > 8) break;
                        await new Promise((r) => setTimeout(r, 150));
                    }
                    if (typeof window.__pdfToggleEditMode === 'function' && !window.__PDF_EDIT_MODE_ENABLED) {
                        window.__pdfToggleEditMode();
                    }
                }
                catch (err) {
                    console.error('[EmptyPage] new blank document failed:', err);
                    newEmptyCanvasPage();
                }
            })();
            return true;
        };
        window.__keypdfAddTextLayer = function () {
            if (!window.__keypdfHasCanvasDoc()) {
                newEmptyCanvasPage();
                return true;
            }
            return addCanvasTextLayer();
        };
        // Add an image OR SVG file as a new object on the current page. Ensures
        // the PDF edit mode (JSON page editor) is active first, then opens the
        // file picker (which accepts image/* + SVG; SVG is rasterised to PNG).
        window.__keypdfAddImage = async function () {
            try {
                if (window.__PDF_EDIT_MODE_ENABLED !== true && typeof window.__pdfSetEditModeActive === 'function') {
                    await window.__pdfSetEditModeActive(true);
                }
                const je = window.__pdfJsonPageEditor;
                if (je && typeof je.addImageFromFile === 'function') return je.addImageFromFile();
            } catch (_) {}
            return false;
        };
        window.__keypdfExportCanvasPdf = exportCanvasDocToPdf;
        window.__pdfLoadBytes = async function (bytes, name = 'edited.pdf') {
            const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
            const fileLike = {
                name,
                type: 'application/pdf',
                async arrayBuffer() {
                    // Worker-produced PDFs normally occupy their complete backing
                    // buffer. Reuse it instead of cloning a potentially 1+ GiB file
                    // exactly when the merge tree is at peak memory.
                    if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
                        return data.buffer;
                    }
                    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
                }
            };
            await loadPdfFile(fileLike);
            // Internal PDF loads (new/inserted blank page, page organizer,
            // imported bytes) bypass loadAnyFile(), so clear .canvas routing
            // here as well. Otherwise Page Background can be sent to a stale
            // canvas source instead of the currently displayed PDF.
            window.__keypdfLastCanvasFile = null;
            if (typeof window.updateFileNameDisplay === 'function') {
                window.updateFileNameDisplay(name);
            }
            window.__currentPdfFileName__ = name;
        };
        // Convert any supported source file to PDF bytes WITHOUT loading it into
        // the viewer — the building block for the "Create PDF" tool (single-file
        // create, multi-file merge). Reuses the same converters loadAnyFile uses.
        window.__pdfConvertFileToPdfBytes = async function (file) {
            if (!file) throw new Error('No file provided');
            if (isPdfFile(file)) {
                const buf = await file.arrayBuffer();
                return new Uint8Array(buf);
            }
            if (isDocxFile(file)) {
                if (typeof window.__docxToPdf !== 'function') throw new Error('Word importer unavailable');
                return await window.__docxToPdf(file);
            }
            if (isEpubFile(file)) return await epubFileToPdfBytes(file);
            const isSvg = fileExtension(file) === 'svg' || String(file.type || '').toLowerCase() === 'image/svg+xml';
            if (isSvg) return await svgFileToPdfBytes(file);
            if (isPostScriptFile(file)) return await postscriptFileToPdfBytes(file);
            if (isSupportedImageFile(file)) return await imageFileToPdfBytes(file);
            if (isHtmlFile(file)) return await htmlFileToPdfBytes(file);
            if (isMarkdownFile(file) || isTextFile(file)) return await markdownFileToPdfBytes(file);
            throw new Error('Unsupported file type: ' + (file.name || file.type || 'unknown'));
        };
        // Every format __pdfConvertFileToPdfBytes turns into PDF — for the
        // pickers that ADD pages (Append PDF, Organize Pages → Add), so they
        // accept the same files the Open dialog does.
        window.__pdfImportAccept = '.pdf,application/pdf,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,' +
            '.epub,application/epub+zip,image/*,.svg,.ps,.eps,application/postscript,.html,.htm,.xhtml,text/html,' +
            '.md,.markdown,.txt,.text,.log,.csv,.json,.xml,text/plain,text/markdown';
        window.__pdfImportPickerTypes = [{
            description: 'PDF and other documents',
            accept: {
                'application/pdf': ['.pdf'],
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
                'application/epub+zip': ['.epub'],
                'image/*': ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.avif', '.svg'],
                'application/postscript': ['.ps', '.eps'],
                'text/html': ['.html', '.htm', '.xhtml'],
                'text/plain': ['.txt', '.text', '.log', '.md', '.markdown', '.csv', '.json', '.xml']
            }
        }];
        // Open any supported source file through the standard load path.
        window.__pdfLoadAnyFile = function (file) { return loadAnyFile(file); };
        window.__pdfGetPageCount = function () {
            const doc = getCanvasDoc();
            if (doc && Array.isArray(doc.pages)) return doc.pages.length;
            return pages.length;
        };
        window.__pdfGetCurrentPageNumber = function () {
            const doc = getCanvasDoc();
            if (doc && Array.isArray(doc.pages)) return Math.max(1, Math.min(doc.pages.length || 1, (doc.currentPage || 0) + 1));
            const input = document.getElementById('pageSel');
            const value = input ? parseInt(input.value, 10) : 1;
            return Math.max(1, Math.min(pages.length || 1, Number.isFinite(value) ? value : 1));
        };
        window.__pdfGoToPageNumber = function (pageNumber) {
            const doc = getCanvasDoc();
            if (doc && Array.isArray(doc.pages) && doc.pages.length) {
                doc.currentPage = Math.max(0, Math.min(doc.pages.length - 1, Math.floor(Number(pageNumber) || 1) - 1));
                renderCanvasDoc();
                return true;
            }
            const input = document.getElementById('pageSel');
            if (!input) return false;
            const safe = Math.max(1, Math.min(pages.length || 1, Math.floor(Number(pageNumber) || 1)));
            input.value = String(safe);
            input.dispatchEvent(new Event('change'));
            return true;
        };
    }
    function extractTopLevelDict(bodyStr) {
        // 1) Trim early; it helps later heuristics.
        let s = (bodyStr || '').trim();
        // 2) Remove stray angle brackets wrapping refs/arrays like "<3 0 R", "<[2 0 R]>"
        // s = s
        //   .replace(/<\s*(\d+\s+\d+\s+R)\s*>+/g, '$1')         // < 3 0 R >  -> 3 0 R
        //   .replace(/<\s*([[^]]*?])\s*>+/g, '$1');          // < [ ... ] > -> [ ... ]
        // 3) If a ref is immediately followed by a name, add a space: "R/Font" -> "R /Font"
        // s = s.replace(/(\d+\s+\d+\s+R)(?=\/)/g, '$1 ');
        // 4) If a name is immediately followed by a ref, add a space: "/Contents5 0 R" -> "/Contents 5 0 R"
        // s = s.replace(/\/([A-Za-z0-9\-\+]+)(?=\s*\d+\s+\d+\s+R)/g, '/$1 ');
        // 5) Ensure a space before each new name if it’s jammed into prior token: "...R/Parent" -> "...R /Parent"
        // s = s.replace(/([^<>\s])\/([A-Za-z])/g, '$1 /$2');
        // 6) Collapse silly ">>>>" runs that sometimes appear after cleanup
        // s = s.replace(/>>{3,}/g, '>>');
        // 7) If someone wrote "/Font < 4 0 R >>>>", normalize that too
        // s = s.replace(/\/(\w+)\s*<\s*(\d+\s+\d+\s+R)\s*>+/g, '/$1 $2');
        // 8) If there are accidental extra angle brackets still hugging refs, remove them
        // s = s.replace(/[<>]+(\d+\s+\d+\s+R)[<>]*/g, '$1');
        // 9) Guarantee we have a dictionary wrapper. If one already exists, find balanced "<<" ... ">>".
        //    Otherwise, wrap the whole normalized string in "<< >>".
        let start = s.indexOf('<<');
        if (start === -1) {
            // No obvious dict delimiters; wrap the normalized content.
            s = `<< ${s.trim()} >>`;
            start = 0;
        }
        // Walk to find the matching ">>" while respecting strings/hex strings.
        let nest = 0;
        let inLiteral = false, inHex = false, paren = 0, escaped = false;
        for (let i = start; i < s.length; i++) {
            const ch = s[i], nx = i + 1 < s.length ? s[i + 1] : '';
            if (escaped) {
                escaped = false;
                continue;
            }
            if (inLiteral) {
                if (ch === '\\') {
                    escaped = true;
                    continue;
                }
                if (ch === '(')
                    paren++;
                else if (ch === ')') {
                    if (paren > 0)
                        paren--;
                    else
                        inLiteral = false;
                }
                continue;
            }
            if (inHex) {
                if (ch === '>')
                    inHex = false;
                continue;
            }
            if (ch === '<') {
                if (nx === '<') {
                    nest++;
                    i++;
                } // Increment nest for '<<'
                else {
                    inHex = true;
                }
            }
            else if (ch === '>') {
                if (nx === '>') {
                    if (nest > 0) { // Only decrement if we're in a nested dict
                        nest--;
                        i++;
                    }
                    if (nest === 0) {
                        // Return the balanced dictionary slice.
                        return s.substring(start, i + 1);
                    }
                }
            }
            else if (ch === '(') {
                inLiteral = true;
                paren = 0;
            }
        }
        // If we arrive here, the dict wasn’t closed properly. Close it.
        return s.substring(start) + ' >>';
    }
    const ctx = {
        overlayRenderer,
        parseCFFFont,
        decodeCharStringProgram,
        parseCharString,
        toLatin1String,
        toUint8Array,
        asciiBytes,
        __pdfStreamToken,
        TEXT_SEARCH_TIGHT,
        TEXT_SEARCH_WIDE,
        MAX_TEXT_STREAM_SCAN,
        __pdfIsWhitespaceByte,
        __pdfFindDelimited,
        __pdfKeywordHasBoundaries,
        __pdfFindKeywordInText,
        __pdfEscapeRegexLiteral,
        __pdfFindObjectHeaderInText,
        __pdfFindObjectHeaderInBytes,
        __pdfFindObjectEnd,
        __pdfFindMalformedObjectEnd,
        mark,
        spanStart,
        spanEnd,
        showPerfSummary,
        $file,
        $pages,
        $pageJumpInput,
        $pageJumpBtn,
        $rootBtn,
        $attachmentsBtn,
        $fontsBtn,
        $debugBtn,
        $backBtn,
        $out,
        $dropOverlay,
        objects,
        pages,
        fontCache,
        fontEntryByRef,
        analyzerWorkerPending,
        LATIN1_DECODER,
        xrefEntries,
        objStmProcessing,
        attachments,
        viewHistory,
        fontPreview,
        LF,
        CR,
        SPACE,
        ENDOBJ_BYTES,
        STREAM_BYTES,
        ENDSTREAM_BYTES,
        MAX_VIEW_HISTORY,
        isWindowFlagEnabled,
        shouldCollectVerboseAnalyzerLogs,
        shouldHydrateAnalyzerObjects,
        shouldCollectVerboseXrefMap,
        shouldEagerPreloadXObjects,
        shouldForceLayoutSettledRerender,
        updateBackButtonState,
        clearImageDownloadUrls,
        resetViewHistory,
        recordView,
        dedupePagesInPlace,
        filterValidPagesInPlace,
        reset,
        isPdfFile,
        isSupportedImageFile,
        isTextFile,
        loadAnyFile,
        loadPdfFile,
        extractTopLevelDict,
        get rootKey() { return rootKey; },
        set rootKey(value) { rootKey = value; },
        get debugInfo() { return debugInfo; },
        set debugInfo(value) { debugInfo = value; },
        get advancedAnalyzer() { return advancedAnalyzer; },
        set advancedAnalyzer(value) { advancedAnalyzer = value; },
        get pdfAnalyzerWorker() { return pdfAnalyzerWorker; },
        set pdfAnalyzerWorker(value) { pdfAnalyzerWorker = value; },
        get pdfAnalyzerWorkerRequestSeq() { return pdfAnalyzerWorkerRequestSeq; },
        set pdfAnalyzerWorkerRequestSeq(value) { pdfAnalyzerWorkerRequestSeq = value; },
        get fileBytes() { return fileBytes; },
        set fileBytes(value) { fileBytes = value; },
        // fileText is the whole-file latin1 string used for structural scanning.
        // For big PDFs it is ~2x the file size (UTF-16) and we release it after
        // parsing (see releaseWholeFileText) to keep the tab alive during editing.
        // Any straggler reader transparently rebuilds it on demand from fileBytes.
        get fileText() {
            if ((!fileText || !fileText.length) && fileBytes && fileBytes.length) {
                fileText = new TextDecoder('latin1').decode(fileBytes);
                try { if (typeof window !== 'undefined') window.__pdfFileText = fileText; } catch (_) { }
            }
            return fileText;
        },
        set fileText(value) { fileText = value; },
        // Non-rebuilding peek: returns the whole-file string only if it's still
        // resident. Hot paths that already have a byte-range fallback (e.g.
        // parseObjectAtOffset) use this so they don't resurrect the released
        // string just to check whether it exists.
        get fileTextRaw() { return fileText; },
        get attachmentsLoaded() { return attachmentsLoaded; },
        set attachmentsLoaded(value) { attachmentsLoaded = value; },
        get attachmentsLoadPromise() { return attachmentsLoadPromise; },
        set attachmentsLoadPromise(value) { attachmentsLoadPromise = value; },
        get pageIndexWarmupPromise() { return pageIndexWarmupPromise; },
        set pageIndexWarmupPromise(value) { pageIndexWarmupPromise = value; },
        get imageDownloadUrls() { return imageDownloadUrls; },
        set imageDownloadUrls(value) { imageDownloadUrls = value; },
        get loadSessionId() { return loadSessionId; },
        set loadSessionId(value) { loadSessionId = value; },
        get pagesTrustedByAnalyzer() { return pagesTrustedByAnalyzer; },
        set pagesTrustedByAnalyzer(value) { pagesTrustedByAnalyzer = value; }
    };
    const attachMainModule = (name) => {
        const attach = typeof window !== 'undefined' ? window[name] : null;
        if (typeof attach !== 'function') {
            throw new Error(`Missing PDF main module: ${name}`);
        }
        Object.assign(ctx, attach(ctx) || {});
    };
    attachMainModule('__pdfAttachMainParserCore');
    attachMainModule('__pdfAttachMainFontsAnalysis');
    attachMainModule('__pdfAttachMainPagesContent');
    attachMainModule('__pdfAttachMainViewerUi');
    attachMainModule('__pdfAttachMainRenderCore');
    ({
        getObjectByKey,
        extractAndDecodeStream,
        collectDirectPagesFromCatalogRoot,
        collectPagesFromRoot,
        collectPages,
        buildUI,
        getPageKey,
        warmPageIndexInBackground,
        legacyDiscoverRootAndXrefs,
        discoverRootAndXrefs,
        inspectLinearizationDictionary,
        latin1ToUint8,
        checkEncryption,
        fontPreview
    } = ctx);
    if (typeof window !== 'undefined'
        && window.__pdfDebugFont
        && typeof window.__pdfDebugFont.setupFontPreview === 'function'
        && typeof latin1ToUint8 === 'function') {
        fontPreview = window.__pdfDebugFont.setupFontPreview({
            latin1ToUint8,
            parseCharString,
            parseCFFFont
        });
        ctx.fontPreview = fontPreview;
    }
    if (typeof window !== 'undefined') {
        window.__pdfMainCtx = ctx;
    }
}
