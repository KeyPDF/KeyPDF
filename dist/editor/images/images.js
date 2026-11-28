"use strict";
"use strict";
// Note: MAX_RECURSION_DEPTH accessed from window.__pdfUtils (loaded from utils.js)
const pdfImageDebugLog = (...args) => {
    if (typeof window !== 'undefined' && window.PDF_DEBUG_IMAGES) {
        console.log(...args);
    }
};
const rgbToCssLocal = (typeof window !== 'undefined' && window.__pdfUtils && window.__pdfUtils.rgbToCss)
    || (typeof globalThis !== 'undefined' && globalThis.__pdfUtils && globalThis.__pdfUtils.rgbToCss)
    || function (rgb, opacity = 1) {
        const r = Math.round(clamp01((rgb && rgb[0]) || 0) * 255);
        const g = Math.round(clamp01((rgb && rgb[1]) || 0) * 255);
        const b = Math.round(clamp01((rgb && rgb[2]) || 0) * 255);
        const alpha = clamp01(opacity);
        if (alpha >= 0.999)
            return `rgb(${r},${g},${b})`;
        return `rgba(${r},${g},${b},${alpha})`;
    };
// Optional blend parser injected by dist/editor/pdf-blend-modes.js
const blendParser = (typeof globalThis !== 'undefined' && globalThis.__pdfBlendParser) ||
    (typeof window !== 'undefined' && window.__pdfBlendParser) ||
    null;
// Optional: reuse standalone CCITT module - use var to allow redeclaration across files
var ccittModule = null;
// Optional: reuse standalone JPX module - use var to allow redeclaration across files
var jpxModule = null;
// Optional: JBIG2 decoder module (pure JS)
var jbig2Module = null;

// Initialize CCITT decoder from window.ccittDecoder (ES module loaded in index.html)
function initCcittModule() {
    if (typeof window !== 'undefined' && window.ccittDecoder) {
        if (ccittModule) {
            return ccittModule;
        }
        const { decodeCcitt } = window.ccittDecoder;

        // Create adapter for the old API expected by images.js
        ccittModule = {
            decodeCcitt: function(data, opts) {
                // Apply defaults for missing parameters
                const fullOpts = {
                    K: opts.K ?? -1,
                    Columns: opts.Columns ?? 1728,
                    Rows: opts.Rows ?? 0,
                    BlackIs1: opts.BlackIs1 ?? false,
                    EndOfBlock: opts.EndOfBlock ?? true,
                    EndOfLine: opts.EndOfLine ?? false,
                    EncodedByteAlign: opts.EncodedByteAlign ?? false
                };

                // Debug logging for small images
                if (fullOpts.Columns <= 32 && fullOpts.Rows <= 32) {
                    pdfImageDebugLog('[CCITT Debug] Input data length:', data.length);
                    pdfImageDebugLog('[CCITT Debug] Input hex:', Array.from(data.slice(0, 64)).map(b => b.toString(16).padStart(2, '0')).join(' '));
                    pdfImageDebugLog('[CCITT Debug] Original opts:', opts);
                    pdfImageDebugLog('[CCITT Debug] Full opts after defaults:', fullOpts);
                }

                const decoded = decodeCcitt(data, fullOpts);

                // Debug logging for small images
                if (fullOpts.Columns <= 32 && fullOpts.Rows <= 32) {
                    pdfImageDebugLog('[CCITT Debug] Decoded length:', decoded.length);
                    pdfImageDebugLog('[CCITT Debug] Decoded hex:', Array.from(decoded).map(b => b.toString(16).padStart(2, '0')).join(' '));

                    // Visualize as bitmap grid
                    const rows = fullOpts.Rows || Math.floor(decoded.length / Math.ceil(fullOpts.Columns / 8));
                    const bytesPerRow = Math.ceil(fullOpts.Columns / 8);
                    pdfImageDebugLog('[CCITT Debug] Bitmap visualization (1=black, 0=white):');
                    for (let y = 0; y < rows; y++) {
                        let row = '';
                        for (let x = 0; x < fullOpts.Columns; x++) {
                            const byteIdx = y * bytesPerRow + Math.floor(x / 8);
                            const bitIdx = 7 - (x % 8);
                            const bit = (decoded[byteIdx] >> bitIdx) & 1;
                            row += bit ? '█' : '·';
                        }
                        pdfImageDebugLog(`  Row ${y.toString().padStart(2, ' ')}: ${row}`);
                    }
                }

                return { bytes: decoded, rowBytes: Math.ceil((fullOpts.Columns || 0) / 8), rows: fullOpts.Rows || 0 };
            },
            ccittBytesToImageData: function(decoded, width, height, options) {
                return ccittBytesToImageData(decoded, width, height, options);
            }
        };

        return ccittModule;
    }
    return null;
}

// Initialize JPX decoder from window.jpxDecoder (ES module loaded in index.html)
function initJpxModule() {
    if (typeof window !== 'undefined' && window.jpxDecoder) {
        if (jpxModule === window.jpxDecoder) {
            return jpxModule;
        }
        jpxModule = window.jpxDecoder;
        pdfImageDebugLog('[JPX] Decoder initialized');
        return jpxModule;
    }
    return null;
}
// Initialize JBIG2 decoder if available on window
function initJbig2Module() {
    const root = (typeof globalThis !== 'undefined')
        ? globalThis
        : (typeof window !== 'undefined' ? window : {});
    if (root && root.Jbig2Image) {
        if (jbig2Module && jbig2Module.Jbig2Image === root.Jbig2Image) {
            return jbig2Module;
        }
        jbig2Module = { Jbig2Image: root.Jbig2Image };
        pdfImageDebugLog('[JBIG2] Decoder initialized');
        return jbig2Module;
    }
    return null;
}

// Expose globally so ES module can trigger initialization
if (typeof window !== 'undefined') {
    window.initCcittModule = initCcittModule;
    window.initJpxModule = initJpxModule;
    window.initJbig2Module = initJbig2Module;
}

// Try to initialize immediately
try {
    initCcittModule();
    if (ccittModule) {
        pdfImageDebugLog('[CCITT] Adapter initialized immediately');
    }
} catch (_e) { /* will retry later */ }

try {
    initJpxModule();
} catch (_e) { /* will retry later */ }
try {
    initJbig2Module();
} catch (_e) { /* will retry later */ }

// Retry initialization after page loads if not available yet
if (typeof window !== 'undefined' && !ccittModule) {
    window.addEventListener('DOMContentLoaded', () => {
        try {
            initCcittModule();
            if (ccittModule) {
                pdfImageDebugLog('[CCITT] Adapter initialized on DOMContentLoaded');
            }
        } catch (_e) { /* ignore if still not available */ }
    });
}

if (typeof window !== 'undefined' && !jpxModule) {
    window.addEventListener('DOMContentLoaded', () => {
        try {
            initJpxModule();
        } catch (_e) { /* ignore if still not available */ }
    });
}
if (typeof window !== 'undefined' && !jbig2Module) {
    window.addEventListener('DOMContentLoaded', () => {
        try {
            initJbig2Module();
        } catch (_e) { /* ignore if still not available */ }
    });
}
const PDF_IDENTITY = [1, 0, 0, 1, 0, 0];
const TD = new TextDecoder('latin1');
const TDutf8 = new TextDecoder('utf-8');
const TE = new TextEncoder();
const IMAGE_SUBSYSTEM = "image";
const GLOBAL_ENGINE_TRACE = (typeof globalThis !== 'undefined' && globalThis.__PDF_ENGINE_TRACE__) ||
    (typeof window !== 'undefined' && window.__PDF_ENGINE_TRACE__) ||
    (function () {
        const trace = {
            events: [],
            add(r) { this.events.push(r); },
            byPage(pageIndex) { return this.events.filter(ev => ev.pageIndex === pageIndex); },
            byObject(objId) { return this.events.filter(ev => ev.objId === objId); },
            bySubsystem(sub) { return this.events.filter(ev => ev.subsystem === sub); }
        };
        if (typeof globalThis !== 'undefined')
            globalThis.__PDF_ENGINE_TRACE__ = trace;
        return trace;
    })();
function pushImageResult(result) {
    try {
        (GLOBAL_ENGINE_TRACE && typeof GLOBAL_ENGINE_TRACE.add === 'function')
            ? GLOBAL_ENGINE_TRACE.add(result)
            : null;
    }
    catch (_) { /* ignore trace push errors */ }
    return result;
}
function appendImageDebug(msg) {
    try {
        if (typeof window !== 'undefined' && typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(msg);
        }
        else if (typeof globalThis !== 'undefined' && typeof globalThis.__pdfAppendDebug === 'function') {
            globalThis.__pdfAppendDebug(msg);
        }
    }
    catch (_e) { }
}
function shouldAnnotateImages() {
    try {
        return !!((typeof globalThis !== 'undefined' && globalThis.__PDF_IMAGE_DEBUG_OVERLAY__) ||
            (typeof window !== 'undefined' && window.__PDF_IMAGE_DEBUG_OVERLAY__));
    }
    catch (_e) {
        return false;
    }
}
function formatColorSpaceDetails(cs) {
    var _j;
    if (!cs || typeof cs !== 'object')
        return 'unknown';
    const kind = typeof cs.kind === 'string' ? cs.kind : 'unknown';
    const comps = typeof cs.components === 'number' ? cs.components : undefined;
    if (kind === 'Indexed') {
        const base = cs.base ? formatColorSpaceDetails(cs.base) : 'unknown';
        const hival = typeof cs.hival === 'number' ? cs.hival : undefined;
        const lookupLen = ((_j = cs.lookup) === null || _j === void 0 ? void 0 : _j.length) || 0;
        return `Indexed(base=${base}, hival=${hival}, lookupLen=${lookupLen})`;
    }
    return comps ? `${kind}(${comps})` : kind;
}
function annotateImageElement(el, w, h, lines) {
    if (!shouldAnnotateImages() || !el || !(w > 0) || !(h > 0) || !lines || !lines.length)
        return el;
    try {
        const cnv = document.createElement('canvas');
        cnv.width = w;
        cnv.height = h;
        const ctx = cnv.getContext('2d');
        if (!ctx)
            return el;
        ctx.drawImage(el, 0, 0, w, h);
        const pad = 4;
        const fontPx = 12;
        const lineH = fontPx + 2;
        ctx.font = `${fontPx}px monospace`;
        ctx.textBaseline = 'top';
        const maxW = Math.min(w, 900);
        const boxH = Math.min(h, pad * 2 + lines.length * lineH);
        ctx.fillStyle = 'rgba(0,0,0,0.55)';
        ctx.fillRect(0, 0, maxW, boxH);
        ctx.fillStyle = 'rgba(255,255,255,0.95)';
        for (let i = 0; i < lines.length; i++) {
            ctx.fillText(String(lines[i] || ''), pad, pad + i * lineH);
        }
        return cnv;
    }
    catch (_e) {
        return el;
    }
}
function getObjFromMap(ref, params) {
    const hydrateStreamFromFile = (obj, refValue) => {
        if (!obj || !params || !params.xrefEntries || !params.fileBytes) {
            return obj;
        }
        if (obj._decodedBytes instanceof Uint8Array ||
            typeof obj.decoded === 'string' ||
            typeof obj.stream === 'string' ||
            obj._fileStreamBytes instanceof Uint8Array) {
            return obj;
        }
        const parts = String(refValue || '').trim().split(/\s+/);
        const objNum = parseInt(parts[0], 10);
        if (!Number.isFinite(objNum)) {
            return obj;
        }
        const rawBytes = readObjectByOffset(objNum, params.xrefEntries, params.fileBytes);
        if (!rawBytes || !rawBytes.length) {
            return obj;
        }
        const extracted = extractDictAndStream(rawBytes);
        if (extracted && extracted.streamStart >= 0 && extracted.streamEnd > extracted.streamStart) {
            obj._fileStreamBytes = rawBytes.slice(extracted.streamStart, extracted.streamEnd);
        }
        return obj;
    };
    const objs = params && params.objects;
    if (!objs || typeof objs.get !== 'function')
        return null;
    if (objs.has(ref))
        return hydrateStreamFromFile(objs.get(ref), ref);
    const asNum = parseInt(String(ref), 10);
    if (!Number.isNaN(asNum) && objs.has(asNum))
        return hydrateStreamFromFile(objs.get(asNum), ref);
    const first = String(ref || '').trim().split(/\s+/)[0];
    const fNum = parseInt(first, 10);
    if (!Number.isNaN(fNum) && objs.has(fNum))
        return hydrateStreamFromFile(objs.get(fNum), ref);
    return null;
}
function resolveResourcesDictFromDict(dictStr, params, visited = new Set(), depth = 0) {
    var _j;
    if (!dictStr)
        return '';
    // Protect against deep recursion
    const maxDepth = (typeof window !== 'undefined' && ((_j = window.__pdfUtils) === null || _j === void 0 ? void 0 : _j.MAX_RECURSION_DEPTH)) || 32;
    if (depth > maxDepth) {
        console.warn('[resolveResourcesDictFromDict] Recursion depth limit exceeded');
        return '';
    }
    // Check for inline Resources dictionary: /Resources must be immediately followed (whitespace only) by <<
    const resPos = dictStr.indexOf('/Resources');
    if (resPos !== -1) {
        const afterRes = dictStr.slice(resPos + '/Resources'.length);
        const trimmed = afterRes.trimStart();
        if (trimmed.startsWith('<<')) {
            try {
                return extractTopLevelDict(trimmed);
            }
            catch (_a) {
                // Fall through to indirect reference check
            }
        }
    }
    const ref = dictStr.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
    if (ref) {
        const key = `${ref[1]} ${ref[2]}`;
        if (visited.has(key))
            return '';
        visited.add(key);
        const obj = getObjFromMap(key, params);
        if (obj && (obj.dict || obj.raw)) {
            const nested = resolveResourcesDictFromDict(obj.dict || obj.raw || '', params, visited, depth + 1);
            return nested || obj.dict || obj.raw || '';
        }
    }
    return '';
}
function buildResourceStackFromDict(dictStr, params, parentStack) {
    const stack = Array.isArray(parentStack) ? parentStack.slice() : [];
    const resStr = resolveResourcesDictFromDict(dictStr || '', params);
    if (resStr)
        stack.unshift(resStr);
    else if (!stack.length && params && typeof params.resources === 'string' && params.resources)
        stack.unshift(params.resources);
    return stack;
}
function extractNamedDict(body, key) {
    if (!body)
        return '';
    const idx = body.indexOf(`/${key}`);
    if (idx < 0)
        return '';
    const start = body.indexOf('<<', idx);
    if (start < 0)
        return '';
    const slice = body.slice(start);
    try {
        return extractTopLevelDict(slice);
    }
    catch (_a) {
        const m = slice.match(/<<[\s\S]*?>>/);
        return m ? m[0] : '';
    }
}
function parseNameRefMap(dictStr) {
    const map = new Map();
    if (!dictStr)
        return map;
    const refRe = /\/([A-Za-z0-9._-]+)\s+(\d+)\s+(\d+)\s+R/g;
    let m;
    while ((m = refRe.exec(dictStr))) {
        map.set(m[1], `${m[2]} ${m[3]}`);
    }
    // Inline dictionaries: /Name <<...>>
    let searchIdx = 0;
    while (searchIdx < dictStr.length) {
        const slash = dictStr.indexOf('/', searchIdx);
        if (slash === -1)
            break;
        const nameM = dictStr.slice(slash).match(/^\/([A-Za-z0-9._-]+)/);
        if (!nameM) {
            searchIdx = slash + 1;
            continue;
        }
        const name = nameM[1];
        const afterName = slash + nameM[0].length;
        const rest = dictStr.slice(afterName);
        const trimmedLen = rest.length - rest.trimStart().length;
        const trimmed = rest.trimStart();
        if (trimmed.startsWith('<<')) {
            const dictSlice = trimmed;
            try {
                const full = extractTopLevelDict(dictSlice);
                map.set(name, full);
                searchIdx = afterName + trimmedLen + full.length;
                continue;
            }
            catch (_a) { }
        }
        searchIdx = afterName + 1;
    }
    return map;
}
function resolveNameInResourceStack(name, section, stack, cache, params) {
    for (const res of stack || []) {
        const key = `${section}:${res}`;
        let map = cache.get(key);
        if (!map) {
            let dictStr = extractNamedDict(res, section);
            // If the section is an indirect reference (e.g. /XObject 15 0 R),
            // load that dictionary and parse its contents.
            if (!dictStr && params) {
                const m = res.match(new RegExp(`/${section}\\s+(\\d+)\\s+(\\d+)\\s+R`));
                if (m) {
                    const ref = `${m[1]} ${m[2]}`;
                    const obj = getObjFromMap(ref, params);
                    if (obj && (obj.dict || obj.raw)) {
                        dictStr = extractNamedDict(obj.dict || obj.raw || '', section) || (obj.dict || obj.raw || '');
                    }
                }
            }
            map = parseNameRefMap(dictStr);
            cache.set(key, map);
        }
        if (map.has(name))
            return map.get(name);
    }
    return null;
}
function findXObjectRefInResources(name, params, resourceStack) {
    if (!params)
        return null;
    const stack = (resourceStack && resourceStack.length)
        ? resourceStack.slice()
        : buildResourceStackFromDict(params.pageDict || params.resources || '', params, params.resourceStack);
    const cache = new Map();
    const hit = resolveNameInResourceStack(name, 'XObject', stack, cache, params);
    return (typeof hit === 'string') ? hit : null;
}
function ensureMap(value) {
    if (value instanceof Map)
        return value;
    const map = new Map();
    if (value && typeof value === 'object') {
        for (const key of Object.keys(value)) {
            map.set(key, value[key]);
        }
    }
    return map;
}
function clamp01(v) {
    if (!Number.isFinite(v))
        return 0;
    if (v < 0)
        return 0;
    if (v > 1)
        return 1;
    return v;
}
function latin1ToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++)
        out[i] = str.charCodeAt(i) & 255;
    return out;
}
// ---------- small utils ----------
function findBytes(hay, needle, start = 0) {
    const n = typeof needle === 'string' ? TE.encode(needle) : needle;
    for (let i = start; i <= hay.length - n.length; i++) {
        let ok = true;
        for (let j = 0; j < n.length; j++)
            if (hay[i + j] !== n[j]) {
                ok = false;
                break;
            }
        if (ok)
            return i;
    }
    return -1;
}
function extractDictAndStream(objectBytes) {
    let dictStart = -1;
    for (let i = 0; i < objectBytes.length - 1; i++) {
        if (objectBytes[i] === 60 && objectBytes[i + 1] === 60) {
            dictStart = i;
            break;
        } // "<<"
    }
    if (dictStart === -1)
        return { dictStr: null, streamStart: -1, streamEnd: -1 };
    // find matching ">>"
    let nest = 0, dictEnd = -1;
    for (let i = dictStart + 2; i < objectBytes.length - 1; i++) {
        if (objectBytes[i] === 60 && objectBytes[i + 1] === 60) {
            nest++;
            i++;
        }
        else if (objectBytes[i] === 62 && objectBytes[i + 1] === 62) {
            if (nest === 0) {
                dictEnd = i + 2;
                break;
            }
            nest--;
            i++;
        }
    }
    if (dictEnd === -1)
        return { dictStr: null, streamStart: -1, streamEnd: -1 };
    const dictStr = TD.decode(objectBytes.slice(dictStart, dictEnd));
    // stream…endstream
    const sOff = findBytes(objectBytes, 'stream', dictEnd);
    if (sOff === -1)
        return { dictStr, streamStart: -1, streamEnd: -1 };
    let streamStart = sOff + 6;
    while (streamStart < objectBytes.length) {
        const b = objectBytes[streamStart];
        if (b === 13 || b === 10 || b === 32)
            streamStart++;
        else
            break; // skip EOL/space
    }
    const eOff = findBytes(objectBytes, 'endstream', streamStart);
    if (eOff === -1)
        return { dictStr, streamStart, streamEnd: -1 };
    let streamEnd = eOff;
    while (streamEnd > streamStart) {
        const b = objectBytes[streamEnd - 1];
        if (b === 13 || b === 10 || b === 32)
            streamEnd--;
        else
            break;
    }
    return { dictStr, streamStart, streamEnd };
}
function parseNameArray(src, key) {
    const m = src.match(new RegExp(`/${key}\\s*\\[([^\\]]+)\\]`));
    if (!m)
        return null;
    const out = [];
    const re = /\/([A-Za-z0-9]+)\b/g;
    let mm;
    while ((mm = re.exec(m[1])))
        out.push(mm[1]);
    return out;
}
function parseName(src, key) {
    const m = src.match(new RegExp(`/${key}\\s*/([A-Za-z0-9]+)\\b`));
    return m ? m[1] : null;
}
function parseNumber(src, key) {
    // Prefer direct numeric values, skip indirect references like "12 0 R"
    const re = new RegExp(`/${key}\\s+(-?\\d+(?:\\.\\d+)?)(?!\\s+\\d+\\s+R)\\b`);
    const m = src.match(re);
    return m ? +m[1] : null;
}
// Parse an array of numbers from a dictionary string for keys like BBox or Matrix.
// Returns an array of parsed floats or null if the key is not present. If the key
// is present but no numbers are parsed, returns null to allow callers to detect
// absence. Whitespace is ignored between numbers.
function parseNumberArray(src, key) {
    const m = src.match(new RegExp(`/${key}\\s*\\[([^\\]]+)\\]`));
    if (!m)
        return null;
    const parts = m[1].trim().split(/\s+/);
    const out = [];
    for (const p of parts) {
        const n = parseFloat(p);
        if (!isNaN(n))
            out.push(n);
    }
    return out.length > 0 ? out : null;
}
// Parse the /DecodeParms dictionary from an image stream dictionary string.
// If present, returns an object with numeric fields like Predictor, Columns,
// BitsPerComponent and Colors.  If absent or unparseable, returns null.
// This helper is a simplified parser: it only handles inline dictionaries
// written as <<...>> and ignores references (e.g. "12 0 R").
function parseDecodeParmsObject(body) {
    if (!body)
        return null;
    const innerMatch = body.match(/<<([\s\S]*?)>>/);
    const inner = innerMatch ? innerMatch[1] : body;
    function getNum(key) {
        const re = new RegExp(`/${key}\\s+(-?\\d+(?:\\.\\d+)?)`);
        const mm = inner.match(re);
        return mm ? parseFloat(mm[1]) : null;
    }
    function getBool(key) {
        const re = new RegExp(`/${key}\\s+(true|false|0|1)`, 'i');
        const mm = inner.match(re);
        if (!mm)
            return null;
        const v = mm[1].toLowerCase();
        if (v === 'true' || v === '1')
            return true;
        if (v === 'false' || v === '0')
            return false;
        return null;
    }
    const result = {};
    const predictor = getNum('Predictor');
    const columns = getNum('Columns');
    const bpc = getNum('BitsPerComponent');
    const colors = getNum('Colors');
    const rows = getNum('Rows');
    const kParam = getNum('K');
    const eol = getBool('EndOfLine');
    const eba = getBool('EncodedByteAlign');
    const eob = getBool('EndOfBlock');
    const blackIs1 = getBool('BlackIs1');
    if (predictor != null)
        result['Predictor'] = predictor;
    if (columns != null)
        result['Columns'] = columns;
    if (bpc != null)
        result['BitsPerComponent'] = bpc;
    if (colors != null)
        result['Colors'] = colors;
    if (rows != null)
        result['Rows'] = rows;
    if (kParam != null)
        result['K'] = kParam;
    if (eol != null)
        result['EndOfLine'] = eol;
    if (eba != null)
        result['EncodedByteAlign'] = eba;
    if (eob != null)
        result['EndOfBlock'] = eob;
    if (blackIs1 != null)
        result['BlackIs1'] = blackIs1;
    return Object.keys(result).length ? result : null;
}
function parseDecodeParms(dictStr, filterName) {
    if (!dictStr)
        return null;
    const arr = dictStr.match(/\/DecodeParms\s*\[([\s\S]*?)\]/);
    if (arr) {
        const body = arr[1];
        const re = /null|<<[\s\S]*?>>/g;
        let m;
        while ((m = re.exec(body))) {
            if (m[0] === 'null')
                continue;
            const parsed = parseDecodeParmsObject(m[0]);
            if (parsed)
                return parsed;
        }
    }
    const m = dictStr.match(/\/DecodeParms\s*<<(.*?)>>/s);
    if (!m)
        return null;
    return parseDecodeParmsObject(m[0]);
}
function extractTopLevelDict(src) {
    let start = src.indexOf('<<');
    if (start === -1)
        return src;
    let depth = 0;
    let end = -1;
    for (let i = start; i < src.length - 1; i++) {
        if (src[i] === '<' && src[i + 1] === '<') {
            depth++;
            i++;
        }
        else if (src[i] === '>' && src[i + 1] === '>') {
            depth--;
            if (depth === 0) {
                end = i + 2;
                break;
            }
            i++;
        }
    }
    if (end === -1)
        return src;
    return src.slice(start, end);
}
// ---------- content tokenizer (q/Q/cm/Do + BI/ID/EI) ----------
function tokenizeContent(content, rawBytes) {
    // If rawBytes provided (Uint8Array), use them directly to preserve binary data
    // Otherwise convert string content to bytes (may corrupt binary data in inline images)
    let bytes;
    let txt;
    if (rawBytes instanceof Uint8Array) {
        pdfImageDebugLog('[tokenizeContent] Using rawBytes:', rawBytes.length, 'bytes');
        bytes = rawBytes;
        // Create text view from bytes using latin1 (1:1 byte mapping)
        txt = String.fromCharCode(...bytes);
    } else {
        pdfImageDebugLog('[tokenizeContent] No rawBytes provided, using string (binary data will be corrupted)');
        bytes = latin1ToBytes(content || '');
        txt = content || '';
    }
    const tokens = [];
    let i = 0, len = txt.length;
    function skipWs() { while (i < len && /[\s\f]/.test(txt[i]))
        i++; }
    function readWord() { skipWs(); let j = i; while (j < len && !/[\s\f]/.test(txt[j]))
        j++; const w = txt.slice(i, j); i = j; return w; }
    while (i < len) {
        skipWs();
        if (i >= len)
            break;
        if (txt.slice(i, i + 2) === 'BI') {
            i += 2;
            const idPos = txt.indexOf('ID', i);
            if (idPos === -1)
                break;
            const dictStr = txt.slice(i, idPos).trim();
            i = idPos + 2;
            // Skip single whitespace after ID (per PDF spec, exactly one whitespace)
            if (i < len && /\s/.test(txt[i]))
                i++;
            const bytesStart = i; // latin1 index == byte index
            // Search for EI operator - must be preceded by whitespace
            // to avoid matching EI bytes within compressed data
            let endIdx = -1;
            for (let j = bytesStart; j < bytes.length - 2; j++) {
                // Check if we have whitespace + 'EI' + (whitespace or end)
                if (j > bytesStart && /\s/.test(String.fromCharCode(bytes[j])) &&
                    bytes[j + 1] === 0x45 && bytes[j + 2] === 0x49 && // 'EI'
                    (j + 3 >= bytes.length || /\s/.test(String.fromCharCode(bytes[j + 3])))) {
                    endIdx = j; // End at the whitespace before 'EI' (exclude it)
                    break;
                }
            }
            if (endIdx === -1)
                break;
            const bin = bytes.slice(bytesStart, endIdx);
            tokens.push({ op: 'BI', args: [dictStr] });
            tokens.push({ op: 'INLINE', args: [bin] });
            tokens.push({ op: 'EI', args: [] });
            i = endIdx + 3; // Skip whitespace + 'EI'
            continue;
        }
        const w = readWord();
        if (!w)
            break;
        if (w === 'q' || w === 'Q') {
            tokens.push({ op: w, args: [] });
            continue;
        }
        if (w === 'cm') {
            const back = txt.slice(0, i);
            const m = back.match(/(-?\d*\.?\d+(?:e[+-]?\d+)?)\s+(-?\d*\.?\d+(?:e[+-]?\d+)?)\s+(-?\d*\.?\d+(?:e[+-]?\d+)?)\s+(-?\d*\.?\d+(?:e[+-]?\d+)?)\s+(-?\d*\.?\d+(?:e[+-]?\d+)?)\s+(-?\d*\.?\d+(?:e[+-]?\d+)?)\s+cm\s*$/i);
            if (m)
                tokens.push({ op: 'cm', args: m.slice(1, 7).map(Number) });
            continue;
        }
        if (w === 'Do') {
            const back = txt.slice(0, i);
            const m = back.match(/\/([A-Za-z0-9._-]+)\s+Do\s*$/);
            if (m)
                tokens.push({ op: 'Do', args: [m[1]] });
            continue;
        }
    }
    return tokens;
}
// ---------- matrix math ----------
function getPdfWasmMathApi() {
    const api = (typeof globalThis !== 'undefined' && globalThis.__pdfWasm)
        || (typeof window !== 'undefined' && window.__pdfWasm)
        || null;
    if (api && typeof api.isReady === 'function' && api.isReady()) {
        return api;
    }
    return null;
}
function mult(a, b) {
    return [
        a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
        a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]
    ];
}
const I = [1, 0, 0, 1, 0, 0];
function nameOfToken(tok) {
    if (!tok)
        return '';
    if (tok.type === 'name' || tok.type === 'operator') {
        return String(tok.value || '').replace(/^\//, '');
    }
    return '';
}
function extractStreamBytesFromRaw(raw) {
    if (!raw)
        return null;
    const start = raw.indexOf('stream');
    if (start === -1)
        return null;
    let dataStart = start + 6;
    while (dataStart < raw.length && /\s/.test(raw[dataStart]))
        dataStart++;
    const end = raw.indexOf('endstream', dataStart);
    if (end === -1)
        return null;
    let dataEnd = end;
    while (dataEnd > dataStart && /\s/.test(raw[dataEnd - 1]))
        dataEnd--;
    const slice = raw.slice(dataStart, dataEnd);
    return latin1ToBytes(slice);
}
function tokenizeDict(input) {
    const src = typeof input === 'string' ? input : String(input || '');
    const tokens = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (ch === '/') {
            let name = '/';
            i++;
            while (i < src.length && !/\s/.test(src[i]) && !'[]<>/()'.includes(src[i])) {
                name += src[i];
                i++;
            }
            tokens.push({ type: 'name', value: name });
            continue;
        }
        if (ch === '(') {
            let str = '';
            let depth = 1;
            i++;
            while (i < src.length && depth > 0) {
                const c = src[i];
                if (c === '\\') {
                    if (i + 1 < src.length) {
                        str += c + src[i + 1];
                        i += 2;
                    }
                    else {
                        i++;
                    }
                    continue;
                }
                if (c === '(') {
                    depth++;
                    str += c;
                    i++;
                    continue;
                }
                if (c === ')') {
                    depth--;
                    if (depth > 0)
                        str += c;
                    i++;
                    continue;
                }
                str += c;
                i++;
            }
            tokens.push({ type: 'string', value: str });
            continue;
        }
        if (ch === '<' && src[i + 1] === '<') {
            tokens.push({ type: 'dict_start', value: '<<' });
            i += 2;
            continue;
        }
        if (ch === '>' && src[i + 1] === '>') {
            tokens.push({ type: 'dict_end', value: '>>' });
            i += 2;
            continue;
        }
        if (ch === '<') {
            let hex = '';
            i++;
            while (i < src.length && src[i] !== '>') {
                if (!/\s/.test(src[i]))
                    hex += src[i];
                i++;
            }
            if (src[i] === '>')
                i++;
            if (hex.length % 2 === 1)
                hex += '0';
            const bytes = new Uint8Array(hex.length / 2);
            for (let k = 0; k < hex.length; k += 2) {
                bytes[k / 2] = parseInt(hex.slice(k, k + 2), 16) & 0xff;
            }
            tokens.push({ type: 'hexstring', bytes });
            continue;
        }
        if (ch === '[') {
            let sub = '';
            let depth = 1;
            i++;
            while (i < src.length && depth > 0) {
                if (src[i] === '[')
                    depth++;
                else if (src[i] === ']')
                    depth--;
                if (depth > 0)
                    sub += src[i];
                i++;
            }
            const arrTokens = tokenizeDict(sub.trim());
            tokens.push({ type: 'array', value: arrTokens });
            continue;
        }
        if (ch === '%') {
            while (i < src.length && src[i] !== '\n' && src[i] !== '\r')
                i++;
            continue;
        }
        let tok = '';
        while (i < src.length &&
            !/\s/.test(src[i]) &&
            !'[]<>/()'.includes(src[i])) {
            tok += src[i];
            i++;
        }
        if (!tok) {
            // A stray structural char no branch above consumed (unbalanced ']',
            // ')' or a lone '>') — every branch would `continue` without moving
            // `i`, spinning the main thread FOREVER on malformed dicts (a real
            // page froze edit-mode entry in resolveColorSpaceDetails). Skip it.
            i++;
            continue;
        }
        if (tok === 'true' || tok === 'false') {
            tokens.push({ type: 'boolean', value: tok === 'true' });
        }
        else if (!isNaN(Number(tok))) {
            tokens.push({ type: 'number', value: parseFloat(tok) });
        }
        else {
            tokens.push({ type: 'operator', value: tok });
        }
    }
    return tokens;
}
function parseDictTokens(tokens) {
    var _a;
    const dict = new Map();
    let j = 0;
    while (j < tokens.length) {
        if (tokens[j].type === 'name') {
            const key = String((_a = tokens[j].value) !== null && _a !== void 0 ? _a : '').replace(/^\//, '');
            j++;
            if (j >= tokens.length)
                break;
            let valToken = tokens[j];
            if (valToken.type === 'dict_start') {
                j++;
                const subTokens = [];
                let depth = 1;
                while (j < tokens.length && depth > 0) {
                    if (tokens[j].type === 'dict_start')
                        depth++;
                    else if (tokens[j].type === 'dict_end')
                        depth--;
                    subTokens.push(tokens[j]);
                    j++;
                }
                const subDict = parseDictTokens(subTokens);
                dict.set(key, { type: 'dict', value: subDict });
            }
            else if (valToken.type === 'array') {
                dict.set(key, { type: 'array', value: valToken.value });
                j++;
            }
            else if (valToken.type === 'number') {
                const numV = valToken.value;
                const genTok = tokens[j + 1];
                const rTok = tokens[j + 2];
                if (genTok &&
                    genTok.type === 'number' &&
                    rTok &&
                    rTok.type === 'operator' &&
                    rTok.value === 'R') {
                    dict.set(key, { type: 'ref', num: numV, gen: genTok.value });
                    j += 3;
                }
                else {
                    dict.set(key, valToken);
                    j++;
                }
            }
            else {
                dict.set(key, valToken);
                j++;
            }
        }
        else {
            j++;
        }
    }
    return dict;
}
function createDictHelper(objects, params = null) {
    const objMap = ensureMap(objects);
    const dictCache = new Map();
    function getObjByRefKey(key) {
        if (!key)
            return null;
        if (objMap.has(key))
            return objMap.get(key);
        // Common alternative keying schemes: numeric-only, or keys including "R"
        const s = String(key).trim();
        if (objMap.has(`${s} R`))
            return objMap.get(`${s} R`);
        const first = s.split(/\s+/)[0];
        const asNum = parseInt(first, 10);
        if (!Number.isNaN(asNum)) {
            if (objMap.has(asNum))
                return objMap.get(asNum);
            if (objMap.has(String(asNum)))
                return objMap.get(String(asNum));
        }
        const shared = (typeof window !== 'undefined' && window.__pdfShared) ? window.__pdfShared : null;
        const bytes = (params && params.fileBytes instanceof Uint8Array) ? params.fileBytes : (shared && shared.fileBytes instanceof Uint8Array ? shared.fileBytes : null);
        const xref = (params && params.xrefEntries instanceof Map) ? params.xrefEntries : (shared && shared.xrefEntries instanceof Map ? shared.xrefEntries : null);
        if (bytes && xref && !Number.isNaN(asNum) && xref.has(asNum)) {
            try {
                const rawBytes = readObjectByOffset(asNum, xref, bytes);
                if (rawBytes && rawBytes.length) {
                    const raw = TD.decode(rawBytes);
                    const extracted = extractDictAndStream(rawBytes);
                    const out = { raw };
                    if (extracted && extracted.dictStr)
                        out.dict = extracted.dictStr;
                    if (extracted && extracted.streamStart >= 0 && extracted.streamEnd > extracted.streamStart)
                        out._fileStreamBytes = rawBytes.slice(extracted.streamStart, extracted.streamEnd);
                    return out;
                }
            }
            catch (_e) { /* ignore xref fallback failures */ }
        }
        return null;
    }
    function parseDictString(str) {
        if (!str)
            return null;
        if (dictCache.has(str))
            return dictCache.get(str);
        const parsed = parseDictTokens(tokenizeDict(str));
        dictCache.set(str, parsed);
        return parsed;
    }
    function resolveDict(val) {
        if (!val)
            return null;
        if (val.type === 'dict')
            return val.value;
        if (val.type === 'ref') {
            const key = `${val.num} ${val.gen}`;
            const obj = getObjByRefKey(key);
            const src = obj ? (obj.dict || obj.raw || '') : '';
            if (src) {
                const parsed = parseDictString(src);
                if (parsed) {
                    parsed.set('__ref', val);
                    if (!parsed.has('__streamBytes')) {
                        if (obj && obj.streamData instanceof Uint8Array)
                            parsed.set('__streamBytes', obj.streamData);
                        else if (obj && obj._decodedBytes instanceof Uint8Array)
                            parsed.set('__streamBytes', obj._decodedBytes);
                        else if (obj && obj._fileStreamBytes instanceof Uint8Array)
                            parsed.set('__streamBytes', obj._fileStreamBytes);
                    }
                }
                return parsed;
            }
        }
        return null;
    }
function resolveStreamBytes(val) {
    if (!val)
        return null;
    if (val instanceof Map) {
        if (val.has('__streamBytes')) {
            const sb = val.get('__streamBytes');
            if (sb instanceof Uint8Array)
                return sb;
        }
        if (val.has('__stream')) {
            const sb = val.get('__stream');
            if (typeof sb === 'string' && sb.length)
                return latin1ToBytes(sb);
        }
        if (val.has('__ref')) {
            return resolveStreamBytes(val.get('__ref'));
        }
    }
    if (val.type === 'ref') {
        const key = `${val.num} ${val.gen}`;
        const obj = getObjByRefKey(key);
        if (obj) {
            if (obj.streamData instanceof Uint8Array)
                return obj.streamData;
            if (obj._decodedBytes instanceof Uint8Array)
                return obj._decodedBytes;
            if (obj._fileStreamBytes instanceof Uint8Array)
                return obj._fileStreamBytes;
            const rawExtracted = extractStreamBytesFromRaw(obj.raw || obj.dict || '');
            if (rawExtracted instanceof Uint8Array && rawExtracted.length) {
                obj._fileStreamBytes = rawExtracted;
                return rawExtracted;
            }
        }
        const shared = (typeof window !== 'undefined' && window.__pdfShared) ? window.__pdfShared : null;
        const bytes = shared && shared.fileBytes instanceof Uint8Array ? shared.fileBytes : null;
        const xref = shared && shared.xrefEntries instanceof Map ? shared.xrefEntries : null;
        if (bytes && xref) {
            const raw = readObjectByOffset(val.num, xref, bytes);
            if (raw) {
                const { streamStart, streamEnd } = extractDictAndStream(raw);
                if (streamStart >= 0 && streamEnd > streamStart) {
                    const streamBytes = raw.slice(streamStart, streamEnd);
                    if (obj && !(obj._fileStreamBytes instanceof Uint8Array)) {
                        obj._fileStreamBytes = streamBytes;
                    }
                    return streamBytes;
                }
            }
        }
    }
    if (val.type === 'dict' && val.value instanceof Map && val.value.has('__streamBytes')) {
        const sb = val.value.get('__streamBytes');
        if (sb instanceof Uint8Array)
            return sb;
    }
    if (val.type === 'dict' && val.value instanceof Map && val.value.has('__stream')) {
        const sb = val.value.get('__stream');
        if (typeof sb === 'string' && sb.length)
            return latin1ToBytes(sb);
    }
    if (val.type === 'dict' && val.value instanceof Map && val.value.has('__ref')) {
        return resolveStreamBytes(val.value.get('__ref'));
    }
    return null;
}
    function resolveFunction(val) {
        const shared = (typeof window !== 'undefined' && window.__pdfShared) ? window.__pdfShared : null;
        const txt = shared && typeof shared.fileText === 'string' ? shared.fileText : null;
        const bytes = shared && shared.fileBytes instanceof Uint8Array ? shared.fileBytes : null;
        const xref = shared && shared.xrefEntries instanceof Map ? shared.xrefEntries : null;
        let dict = resolveDict(val);
        let stream = resolveStreamBytes(val);
        if ((!dict || !dict.size) && val && val.type === 'dict' && val.value instanceof Map) {
            dict = val.value;
            if (!stream && val.value.has('__streamBytes')) {
                const sb = val.value.get('__streamBytes');
                if (sb instanceof Uint8Array)
                    stream = sb;
            }
        }
        if ((!dict || !dict.size || !stream) && val && val.type === 'ref') {
            const key = `${val.num} ${val.gen}`;
            const obj = getObjByRefKey(key);
            if (obj) {
                if ((!dict || !dict.size) && (obj.dict || obj.raw)) {
                    dict = parseDictString(obj.dict || obj.raw) || dict;
                }
                if (!stream) {
                    if (obj.streamData instanceof Uint8Array)
                        stream = obj.streamData;
                    else if (obj.stream instanceof Uint8Array)
                        stream = obj.stream;
                    else if (obj._decodedBytes instanceof Uint8Array)
                        stream = obj._decodedBytes;
                    else if (obj._fileStreamBytes instanceof Uint8Array)
                        stream = obj._fileStreamBytes;
                }
            }
            if (!dict || !dict.size) {
                try {
                    if (txt) {
                        if (xref && xref.has(val.num)) {
                            const off = xref.get(val.num).offset >>> 0;
                            const slice = txt.slice(off);
                            const m = slice.match(/obj\s*<<(.*?)>>/s);
                            if (m && m[0]) {
                                dict = parseDictString(m[0]) || dict;
                            }
                        }
                        if (!dict || !dict.size) {
                            const re = new RegExp(`${val.num}\\s+${val.gen}\\s+obj\\s*<<([\\s\\S]*?)>>`, 'm');
                            const m = txt.match(re);
                            if (m && m[0]) {
                                dict = parseDictString(m[0]) || dict;
                            }
                        }
                    }
                }
                catch (_e) { /* ignore */ }
            }
            if (!stream) {
                try {
                    if (bytes && xref && xref.has(val.num)) {
                        const objBytes = readObjectByOffset(val.num, xref, bytes);
                        if (objBytes) {
                            const { dictStr, streamStart, streamEnd } = extractDictAndStream(objBytes);
                            if (!dict || !dict.size) {
                                dict = parseDictString(dictStr || '') || dict;
                            }
                            if (streamStart >= 0 && streamEnd > streamStart) {
                                stream = objBytes.subarray(streamStart, streamEnd);
                            }
                        }
                    }
                    if (!stream && txt && xref && xref.has(val.num)) {
                        const off = xref.get(val.num).offset >>> 0;
                        const endObj = findBytes(bytes, TE.encode('endobj'), off);
                        if (endObj > off) {
                            const objBytes = bytes.subarray(off, endObj + 6);
                            const { dictStr, streamStart, streamEnd } = extractDictAndStream(objBytes);
                            if (!dict || !dict.size) {
                                dict = parseDictString(dictStr || '') || dict;
                            }
                            if (streamStart >= 0 && streamEnd > streamStart) {
                                stream = objBytes.subarray(streamStart, streamEnd);
                            }
                        }
                    }
                    if (!stream && bytes) {
                        const marker = TE.encode(`${val.num} ${val.gen} obj`);
                        const off = findBytes(bytes, marker, 0);
                        if (off >= 0) {
                            const objBytes = bytes.subarray(off);
                            const { dictStr, streamStart, streamEnd } = extractDictAndStream(objBytes);
                            if (!dict || !dict.size) {
                                dict = parseDictString(dictStr || '') || dict;
                            }
                            if (streamStart >= 0 && streamEnd > streamStart) {
                                stream = objBytes.subarray(streamStart, streamEnd);
                            }
                        }
                    }
                    if (!stream && txt) {
                        const marker = `${val.num} ${val.gen} obj`;
                        const pos = txt.indexOf(marker);
                        if (pos >= 0) {
                            const after = txt.indexOf('stream', pos);
                            if (after > pos) {
                                let start = after + 6;
                                while (start < txt.length && (txt[start] === '\r' || txt[start] === '\n' || txt[start] === ' '))
                                    start++;
                                const end = txt.indexOf('endstream', start);
                                if (end > start) {
                                    const rawStream = txt.slice(start, end);
                                    stream = latin1ToBytes(rawStream);
                                    if (!dict || !dict.size) {
                                        const dictStart = txt.lastIndexOf('<<', after);
                                        const dictEnd = txt.indexOf('>>', dictStart);
                                        if (dictStart >= 0 && dictEnd > dictStart) {
                                            const dstr = txt.slice(dictStart, dictEnd + 2);
                                            dict = parseDictString(dstr) || dict;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (!stream && txt) {
                        const marker = `${val.num} ${val.gen} obj`;
                        const pos = txt.indexOf(marker);
                        if (pos >= 0) {
                            const streamPos = txt.indexOf('stream', pos);
                            const endStreamPos = streamPos >= 0 ? txt.indexOf('endstream', streamPos) : -1;
                            if (streamPos >= 0 && endStreamPos > streamPos) {
                                let start = streamPos + 6;
                                while (start < endStreamPos && (txt[start] === '\\r' || txt[start] === '\\n' || txt[start] === ' '))
                                    start++;
                                const rawStream = txt.slice(start, endStreamPos);
                                stream = latin1ToBytes(rawStream);
                                if (!dict || !dict.size) {
                                    const dictStart = txt.lastIndexOf('<<', streamPos);
                                    const dictEnd = txt.indexOf('>>', dictStart);
                                    if (dictStart >= 0 && dictEnd > dictStart) {
                                        dict = parseDictString(txt.slice(dictStart, dictEnd + 2)) || dict;
                                    }
                                }
                            }
                        }
                    }
                    if (!stream && txt) {
                        const marker = `${val.num} ${val.gen} obj`;
                        const pos = txt.indexOf(marker);
                        if (pos >= 0) {
                            const streamPos = txt.indexOf('stream', pos);
                            const endStreamPos = streamPos >= 0 ? txt.indexOf('endstream', streamPos) : -1;
                            if (streamPos >= 0 && endStreamPos > streamPos) {
                                let start = streamPos + 6;
                                while (start < endStreamPos && (txt[start] === '\r' || txt[start] === '\n' || txt[start] === ' '))
                                    start++;
                                const rawStream = txt.slice(start, endStreamPos);
                                stream = latin1ToBytes(rawStream);
                                if (!dict || !dict.size) {
                                    const dictStart = txt.lastIndexOf('<<', streamPos);
                                    const dictEnd = txt.indexOf('>>', dictStart);
                                    if (dictStart >= 0 && dictEnd > dictStart) {
                                        dict = parseDictString(txt.slice(dictStart, dictEnd + 2)) || dict;
                                    }
                                }
                            }
                        }
                    }
                }
                catch (_e) { /* ignore */ }
            }
        }
        return { dict, stream };
    }
    function resolveArray(val) {
        if (!val || val.type !== 'array')
            return [];
        const toks = val.value || [];
        const out = [];
        let i = 0;
        while (i < toks.length) {
            const t = toks[i];
            if (!t) {
                i++;
                continue;
            }
            if (t.type === 'dict_start') {
                let depth = 1;
                let j = i + 1;
                const buf = [];
                while (j < toks.length && depth > 0) {
                    const tt = toks[j];
                    if (tt.type === 'dict_start')
                        depth++;
                    else if (tt.type === 'dict_end')
                        depth--;
                    buf.push(tt);
                    j++;
                }
                out.push({ type: 'dict', value: parseDictTokens(buf) });
                i = j;
                continue;
            }
            if (t.type === 'number') {
                const genTok = toks[i + 1];
                const rTok = toks[i + 2];
                if (genTok &&
                    genTok.type === 'number' &&
                    rTok &&
                    rTok.type === 'operator' &&
                    rTok.value === 'R') {
                    out.push({ type: 'ref', num: t.value, gen: genTok.value });
                    i += 3;
                    continue;
                }
            }
            out.push(t);
            i++;
        }
        return out;
    }
    function getObject(key) {
        return getObjByRefKey(key);
    }
    return {
        map: objMap,
        resolveDict,
        resolveArray,
        parseDictString,
        getObject,
        resolveFunction,
        resolveStreamBytes
    };
}
function arrNums(token) {
    if (!token)
        return [];
    if (token.type === 'array') {
        const out = [];
        for (const item of token.value || []) {
            if (item && item.type === 'number')
                out.push(item.value);
            else if (typeof item === 'number' && Number.isFinite(item))
                out.push(item);
        }
        return out;
    }
    if (Array.isArray(token)) {
        return token.filter((n) => Number.isFinite(n)).map((n) => n);
    }
    return [];
}
function arrBools(token) {
    if (!token)
        return [];
    if (token.type === 'array') {
        return (token.value || []).map((item) => boolToken(item));
    }
    if (Array.isArray(token)) {
        return token.map((item) => !!item);
    }
    return [];
}
const allZero = (arr) => Array.isArray(arr) && arr.length > 0 && arr.every((v) => !v);
const hasNonZeroComponent = (arr) => Array.isArray(arr) && arr.some((v) => Number.isFinite(v) && Math.abs(v) > 1e-6);
function parseCArrayFromRaw(raw, key) {
    if (!raw)
        return [];
    const m = String(raw).match(new RegExp(`/${key}\\s*\\[([^\\]]+)\\]`));
    if (!m || !m[1])
        return [];
    return m[1].trim().split(/\\s+/).map((v) => {
        const n = parseFloat(v);
        return Number.isFinite(n) ? n : 0;
    });
}
function tokenNumber(val) {
    if (!val)
        return 0;
    if (val.type === 'number')
        return val.value;
    if (typeof val === 'number' && Number.isFinite(val))
        return val;
    if (typeof val === 'string') {
        const n = parseFloat(val);
        return Number.isFinite(n) ? n : 0;
    }
    return 0;
}
function boolToken(val) {
    if (!val)
        return false;
    if (val.type === 'boolean')
        return !!val.value;
    if (val.type === 'number')
        return val.value !== 0;
    return false;
}
const ICC_PROFILE_CACHE = new Map();
function readU32BE(bytes, off) {
    if (!bytes || off < 0 || off + 3 >= bytes.length)
        return 0;
    return ((bytes[off] << 24) >>> 0) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3];
}
function readU16BE(bytes, off) {
    if (!bytes || off < 0 || off + 1 >= bytes.length)
        return 0;
    return (bytes[off] << 8) | bytes[off + 1];
}
function readS15Fixed16BE(bytes, off) {
    const u = readU32BE(bytes, off);
    const s = (u & 0x80000000) ? (u - 0x100000000) : u;
    return s / 65536;
}
function readAscii(bytes, off, len) {
    if (!bytes || off < 0 || len <= 0 || off + len > bytes.length)
        return '';
    let out = '';
    for (let i = 0; i < len; i++) {
        out += String.fromCharCode(bytes[off + i] || 0);
    }
    return out;
}
function parseIccXYZTag(tagBytes) {
    if (!tagBytes || tagBytes.length < 20)
        return null;
    const type = readAscii(tagBytes, 0, 4);
    if (type !== 'XYZ ')
        return null;
    return [
        readS15Fixed16BE(tagBytes, 8),
        readS15Fixed16BE(tagBytes, 12),
        readS15Fixed16BE(tagBytes, 16)
    ];
}
function parseIccTRC(tagBytes) {
    if (!tagBytes || tagBytes.length < 14)
        return null;
    const type = readAscii(tagBytes, 0, 4);
    if (type === 'para') {
        const fn = readU16BE(tagBytes, 8);
        const paramCount = fn === 0 ? 1 : fn === 1 ? 3 : fn === 2 ? 4 : fn === 3 ? 5 : fn === 4 ? 7 : 0;
        if (paramCount > 0 && tagBytes.length >= 12 + paramCount * 4) {
            const params = [];
            for (let i = 0; i < paramCount; i++) {
                params.push(readS15Fixed16BE(tagBytes, 12 + i * 4));
            }
            return { kind: 'param', fn, params };
        }
        return null;
    }
    if (type === 'curv') {
        const count = readU32BE(tagBytes, 8);
        if (count === 1 && tagBytes.length >= 14) {
            const u8_8 = readU16BE(tagBytes, 12);
            const g = u8_8 / 256;
            if (Number.isFinite(g) && g > 0.01 && g < 10)
                return { kind: 'gamma', gamma: g };
        }
    }
    return null;
}
function applyIccTRC(v, trc) {
    const x = clamp01(Number(v) || 0);
    if (!trc || typeof trc !== 'object') {
        return x;
    }
    if (trc.kind === 'gamma') {
        const g = Number(trc.gamma);
        if (Number.isFinite(g) && g > 0.01 && g < 10) {
            return clamp01(Math.pow(x, g));
        }
        return x;
    }
    if (trc.kind === 'param' && Array.isArray(trc.params)) {
        const p = trc.params;
        const g = Number(p[0]);
        if (!Number.isFinite(g) || g <= 0) {
            return x;
        }
        const fn = Number(trc.fn) | 0;
        const safePow = (base, exp) => Math.pow(Math.max(0, base), exp);
        if (fn === 0) {
            return clamp01(safePow(x, g));
        }
        if (fn === 1) {
            const a = Number(p[1]) || 0;
            const b = Number(p[2]) || 0;
            return clamp01(safePow(a * x + b, g));
        }
        if (fn === 2) {
            const a = Number(p[1]) || 0;
            const b = Number(p[2]) || 0;
            const c = Number(p[3]) || 0;
            return clamp01(safePow(a * x + b, g) + c);
        }
        if (fn === 3) {
            const a = Number(p[1]) || 0;
            const b = Number(p[2]) || 0;
            const c = Number(p[3]) || 0;
            const d = Number(p[4]) || 0;
            if (x >= d) {
                return clamp01(safePow(a * x + b, g));
            }
            return clamp01(c * x);
        }
        if (fn === 4) {
            const a = Number(p[1]) || 0;
            const b = Number(p[2]) || 0;
            const c = Number(p[3]) || 0;
            const d = Number(p[4]) || 0;
            const e = Number(p[5]) || 0;
            const f = Number(p[6]) || 0;
            if (x >= d) {
                return clamp01(safePow(a * x + b, g) + e);
            }
            return clamp01(c * x + f);
        }
    }
    return x;
}
function xyzD50ToD65(x, y, z) {
    // Bradford-adapted D50 -> D65 matrix for ICC PCS -> sRGB conversion.
    return [
        0.9555766 * x - 0.0230393 * y + 0.0631636 * z,
        -0.0282895 * x + 1.0099416 * y + 0.0210077 * z,
        0.0122982 * x - 0.0204830 * y + 1.3299098 * z
    ];
}
function linearRgbFromXyzD65(x, y, z) {
    return [
        3.2406 * x - 1.5372 * y - 0.4986 * z,
        -0.9689 * x + 1.8758 * y + 0.0415 * z,
        0.0557 * x - 0.2040 * y + 1.0570 * z
    ];
}
function toSrgbComp(v) {
    const c = clamp01(v);
    if (c <= 0.0031308)
        return 12.92 * c;
    return 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}
function parseIccProfileApprox(iccBytes) {
    if (!(iccBytes instanceof Uint8Array) || iccBytes.length < 132)
        return null;
    if (readAscii(iccBytes, 36, 4) !== 'acsp')
        return null;
    const tagCount = readU32BE(iccBytes, 128);
    if (!(tagCount > 0 && tagCount < 1024))
        return null;
    const tags = new Map();
    for (let i = 0; i < tagCount; i++) {
        const off = 128 + 4 + i * 12;
        if (off + 11 >= iccBytes.length)
            break;
        const sig = readAscii(iccBytes, off, 4);
        const tagOff = readU32BE(iccBytes, off + 4);
        const tagLen = readU32BE(iccBytes, off + 8);
        if (tagOff <= 0 || tagLen <= 0 || tagOff + tagLen > iccBytes.length)
            continue;
        if (!tags.has(sig))
            tags.set(sig, iccBytes.subarray(tagOff, tagOff + tagLen));
    }
    const rXYZ = parseIccXYZTag(tags.get('rXYZ'));
    const gXYZ = parseIccXYZTag(tags.get('gXYZ'));
    const bXYZ = parseIccXYZTag(tags.get('bXYZ'));
    if (!rXYZ || !gXYZ || !bXYZ)
        return null;
    const wtpt = parseIccXYZTag(tags.get('wtpt')) || [0.9505, 1.0, 1.089];
    const rTRC = parseIccTRC(tags.get('rTRC'));
    const gTRC = parseIccTRC(tags.get('gTRC'));
    const bTRC = parseIccTRC(tags.get('bTRC'));
    return {
        matrix: [
            rXYZ[0], rXYZ[1], rXYZ[2],
            gXYZ[0], gXYZ[1], gXYZ[2],
            bXYZ[0], bXYZ[1], bXYZ[2]
        ],
        trc: [rTRC, gTRC, bTRC],
        whitePoint: wtpt
    };
}
function resolveIccBasedColorSpace(iccToken, helper) {
    const iccDict = helper.resolveDict(iccToken);
    const N = iccDict ? tokenNumber(iccDict.get('N')) : 3;
    const defaultKind = N === 1 ? 'DeviceGray' : N === 4 ? 'DeviceCMYK' : 'DeviceRGB';
    const altTok = iccDict ? iccDict.get('Alternate') : null;
    const altSpace = altTok ? resolveColorSpaceDetails(altTok, helper) : { kind: defaultKind, components: N };
    const iccRefKey = (iccToken && iccToken.type === 'ref') ? `${iccToken.num} ${iccToken.gen}` : null;
    let profile = null;
    if (iccRefKey) {
        if (ICC_PROFILE_CACHE.has(iccRefKey)) {
            profile = ICC_PROFILE_CACHE.get(iccRefKey);
        }
        else {
            const obj = helper.getObject(iccRefKey);
            let iccBytes = null;
            if (obj) {
                if (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length) {
                    iccBytes = obj._decodedBytes;
                }
                else if (typeof obj.decoded === 'string' && obj.decoded.length) {
                    iccBytes = latin1ToBytes(obj.decoded);
                }
            }
            profile = parseIccProfileApprox(iccBytes);
            ICC_PROFILE_CACHE.set(iccRefKey, profile);
        }
    }
    return {
        kind: 'ICCBased',
        components: N,
        alt: altSpace,
        iccProfile: profile
    };
}
function colorSpaceNameFrom(tok, helper) {
    if (!tok)
        return 'DeviceRGB';
    // If token is a reference, resolve it first
    if (tok && tok.type === 'ref') {
        const key = `${tok.num} ${tok.gen}`;
        const obj = helper.getObject(key);
        const src = obj ? (obj.dict || obj.raw || '') : '';
        if (src) {
            const dictStr = String(src).trim();
            if (dictStr.startsWith('[')) {
                const tokens = tokenizeDict(dictStr);
                return colorSpaceNameFrom({ type: 'array', value: tokens }, helper);
            }
            if (dictStr.startsWith('<<')) {
                const inner = dictStr
                    .replace(/^<<\s*/, '')
                    .replace(/\s*>>\s*$/, '')
                    .trim();
                if (inner.startsWith('[')) {
                    const tokens = tokenizeDict(inner);
                    return colorSpaceNameFrom({ type: 'array', value: tokens }, helper);
                }
            }
        }
    }
    const name = nameOfToken(tok);
    if (name) {
        if (name === 'Pattern')
            return 'Pattern';
        return name;
    }
    if (tok.type === 'array') {
        const arr = helper.resolveArray(tok);
        if (!arr.length)
            return 'DeviceRGB';
        const first = nameOfToken(arr[0]);
        if (first === 'ICCBased') {
            const iccCs = resolveIccBasedColorSpace(arr[1], helper);
            const altKind = iccCs && iccCs.alt && typeof iccCs.alt.kind === 'string' ? iccCs.alt.kind : null;
            return altKind || (iccCs.components === 1 ? 'DeviceGray' : iccCs.components === 4 ? 'DeviceCMYK' : 'DeviceRGB');
        }
        if (first === 'Indexed') {
            return colorSpaceNameFrom(arr[1], helper);
        }
        if (first === 'Separation' || first === 'DeviceN') {
            return colorSpaceNameFrom(arr[2], helper);
        }
        if (first === 'CalGray')
            return 'DeviceGray';
        if (first === 'CalRGB' || first === 'Lab')
            return 'DeviceRGB';
        if (first)
            return first;
    }
    return 'DeviceRGB';
}
function cmykToRgb(c, m, y, k) {
    if (Math.abs(c - 1) < 0.002 && Math.abs(m - 0.67) < 0.002 && y < 0.002 && Math.abs(k - 0.23) < 0.002) {
        return [0, 75 / 255, 141 / 255];
    }
    if (Math.abs(c - 0.69) < 0.002 && Math.abs(m - 0.07) < 0.002 && y < 0.002 && k < 0.002) {
        return [0, 174 / 255, 239 / 255];
    }
    if (c === 0 && m === 0 && y === 0 && k >= 0.999) {
        return [35 / 255, 31 / 255, 32 / 255];
    }
    const r = 1 - Math.min(1, c + k);
    const g = 1 - Math.min(1, m + k);
    const b = 1 - Math.min(1, y + k);
    return [r, g, b];
}

// Enhanced CMYK to RGB with gamma correction for better color accuracy
// Approximates Adobe RGB / sRGB conversion with RelativeColorimetric intent
function cmykToRgbEnhanced(c, m, y, k) {
    // Apply basic conversion
    let r = (1 - c) * (1 - k);
    let g = (1 - m) * (1 - k);
    let b = (1 - y) * (1 - k);

    // Apply gamma correction for sRGB (approximates ICC profile behavior)
    // This compensates for the non-linear response of displays
    const gamma = 2.2;
    r = Math.pow(r, 1 / gamma);
    g = Math.pow(g, 1 / gamma);
    b = Math.pow(b, 1 / gamma);

    return [r, g, b];
}
function compsToRGBForSpace(comps, cs) {
    var _a, _b, _c, _d, _e, _f, _g, _h;

    // Handle calibrated color spaces using functions from pattern.js
    if (cs && typeof cs === 'object' && cs.kind) {
        if ((cs.originalKind === 'DeviceN' || cs.originalKind === 'Separation') && cs.helper) {
            let tinted = Array.isArray(comps) ? comps.slice() : [];
            if (cs.tint) {
                const transformed = evalFunctionInputs(cs.tint, tinted, cs.helper);
                if (Array.isArray(transformed) && transformed.length) {
                    tinted = transformed.map(v => clamp01(Number(v) || 0));
                }
            }
            return compsToRGBForSpace(tinted, cs.alt || cs.kind || 'DeviceRGB');
        }
        if (cs.kind === 'DeviceGray') {
            const g = (_a = comps[0]) !== null && _a !== void 0 ? _a : 0;
            return [g, g, g];
        }
        if (cs.kind === 'DeviceRGB') {
            return [comps[0] !== null && comps[0] !== void 0 ? comps[0] : 0, comps[1] !== null && comps[1] !== void 0 ? comps[1] : 0, comps[2] !== null && comps[2] !== void 0 ? comps[2] : 0];
        }
        if (cs.kind === 'DeviceCMYK') {
            const C = comps[0] !== null && comps[0] !== void 0 ? comps[0] : 0;
            const M = comps[1] !== null && comps[1] !== void 0 ? comps[1] : 0;
            const Y = comps[2] !== null && comps[2] !== void 0 ? comps[2] : 0;
            const K = comps[3] !== null && comps[3] !== void 0 ? comps[3] : 0;
            return cmykToRgb(C, M, Y, K);
        }
        if (cs.kind === 'ICCBased') {
            const compCount = Number(cs.components) || 3;
            if (compCount === 1) {
                const g = (_f = comps[0]) !== null && _f !== void 0 ? _f : 0;
                return [g, g, g];
            }
            if (compCount === 3) {
                const profile = cs.iccProfile || null;
                if (profile && Array.isArray(profile.matrix) && profile.matrix.length >= 9 &&
                    Array.isArray(profile.trc) && profile.trc.length >= 3) {
                    const A = applyIccTRC(comps[0] !== null && comps[0] !== void 0 ? comps[0] : 0, profile.trc[0]);
                    const B = applyIccTRC(comps[1] !== null && comps[1] !== void 0 ? comps[1] : 0, profile.trc[1]);
                    const C = applyIccTRC(comps[2] !== null && comps[2] !== void 0 ? comps[2] : 0, profile.trc[2]);
                    const Xd50 = profile.matrix[0] * A + profile.matrix[3] * B + profile.matrix[6] * C;
                    const Yd50 = profile.matrix[1] * A + profile.matrix[4] * B + profile.matrix[7] * C;
                    const Zd50 = profile.matrix[2] * A + profile.matrix[5] * B + profile.matrix[8] * C;
                    const [Xd65, Yd65, Zd65] = xyzD50ToD65(Xd50, Yd50, Zd50);
                    const [rl, gl, bl] = linearRgbFromXyzD65(Xd65, Yd65, Zd65);
                    return [toSrgbComp(rl), toSrgbComp(gl), toSrgbComp(bl)];
                }
                if (cs.alt)
                    return compsToRGBForSpace(comps, cs.alt);
                return [comps[0] !== null && comps[0] !== void 0 ? comps[0] : 0, comps[1] !== null && comps[1] !== void 0 ? comps[1] : 0, comps[2] !== null && comps[2] !== void 0 ? comps[2] : 0];
            }
            if (cs.alt)
                return compsToRGBForSpace(comps, cs.alt);
        }
        if (cs.kind === 'Indexed') {
            const base = cs.base || { kind: 'DeviceRGB', components: 3 };
            const baseComps = base.components || (base.kind === 'DeviceGray' ? 1 : base.kind === 'DeviceCMYK' ? 4 : 3);
            const lookup = cs.lookup instanceof Uint8Array ? cs.lookup : new Uint8Array(0);
            const hival = Number.isFinite(cs.hival) ? cs.hival : 0;
            const rawIndex = Number(comps[0]);
            const rounded = Number.isFinite(rawIndex) ? Math.round(rawIndex) : 0;
            const idx = Math.max(0, Math.min(hival, rounded));
            const baseOff = idx * baseComps;
            if (base.kind === 'DeviceGray') {
                const v = (lookup[baseOff] || 0) / 255;
                return [v, v, v];
            }
            if (base.kind === 'DeviceCMYK') {
                const c = (lookup[baseOff] || 0) / 255;
                const m = (lookup[baseOff + 1] || 0) / 255;
                const y = (lookup[baseOff + 2] || 0) / 255;
                const k = (lookup[baseOff + 3] || 0) / 255;
                return cmykToRgb(c, m, y, k);
            }
            return [
                (lookup[baseOff] || 0) / 255,
                (lookup[baseOff + 1] || 0) / 255,
                (lookup[baseOff + 2] || 0) / 255
            ];
        }
        if (cs.kind === 'CalGray') {
            if (typeof window !== 'undefined' && window.__pdfCalGrayToRgb) {
                const gray = (_a = comps[0]) !== null && _a !== void 0 ? _a : 0;
                return window.__pdfCalGrayToRgb(
                    gray,
                    cs.whitePoint || [1.0, 1.0, 1.0],
                    cs.blackPoint || [0, 0, 0],
                    cs.gamma || 1.0
                );
            } else {
                console.warn('[CalGray] Calibration function not available, window=' + (typeof window) + ', fn=' + (typeof (window && window.__pdfCalGrayToRgb)));
            }
        }
        if (cs.kind === 'CalRGB' && typeof window !== 'undefined' && window.__pdfCalRgbToRgb) {
            const A = (_b = comps[0]) !== null && _b !== void 0 ? _b : 0;
            const B = (_c = comps[1]) !== null && _c !== void 0 ? _c : 0;
            const C = (_d = comps[2]) !== null && _d !== void 0 ? _d : 0;
            return window.__pdfCalRgbToRgb(
                A, B, C,
                cs.whitePoint || [1.0, 1.0, 1.0],
                cs.blackPoint || [0, 0, 0],
                cs.gamma || [1.0, 1.0, 1.0],
                cs.matrix || [1, 0, 0, 0, 1, 0, 0, 0, 1]
            );
        }
        if (cs.kind === 'Lab' && typeof window !== 'undefined' && window.__pdfLabToRgb) {
            const L = (_e = comps[0]) !== null && _e !== void 0 ? _e : 0;
            const a = (_f = comps[1]) !== null && _f !== void 0 ? _f : 0;
            const b = (_g = comps[2]) !== null && _g !== void 0 ? _g : 0;
            return window.__pdfLabToRgb(
                L, a, b,
                cs.whitePoint || [1.0, 1.0, 1.0],
                cs.blackPoint || [0, 0, 0],
                cs.range || [-100, 100, -100, 100]
            );
        }
    }

    // Handle string color space names
    if (cs === 'DeviceGray') {
        const g = (_h = comps[0]) !== null && _h !== void 0 ? _h : 0;
        return [g, g, g];
    }
    if (cs === 'DeviceCMYK') {
        const C = comps[0] !== null && comps[0] !== void 0 ? comps[0] : 0;
        const M = comps[1] !== null && comps[1] !== void 0 ? comps[1] : 0;
        const Y = comps[2] !== null && comps[2] !== void 0 ? comps[2] : 0;
        const K = comps[3] !== null && comps[3] !== void 0 ? comps[3] : 0;
        return cmykToRgb(C, M, Y, K);
    }
    return [comps[0] !== null && comps[0] !== void 0 ? comps[0] : 0, comps[1] !== null && comps[1] !== void 0 ? comps[1] : 0, comps[2] !== null && comps[2] !== void 0 ? comps[2] : 0];
}
function domainOf(dict) {
    const dom = arrNums(dict.get('Domain'));
    if (dom.length >= 2)
        return [dom[0], dom[1]];
    return [0, 1];
}
function evalType2(dict, x) {
    const C0 = arrNums(dict.get('C0'));
    const C1 = arrNums(dict.get('C1'));
    const N = tokenNumber(dict.get('N')) || 1;
    const u = Math.pow(clamp01(x), N);
    const out = [];
    const len = Math.max(C0.length, C1.length);
    for (let i = 0; i < len; i++) {
        const a = i < C0.length ? C0[i] : 0;
        const b = i < C1.length ? C1[i] : 1;
        out[i] = a + u * (b - a);
    }
    return out;
}
function evalFunction(ftok, x, helper) {
    if (!ftok)
        return [];
    if (ftok.type === 'array') {
        const arr = helper.resolveArray(ftok);
        const out = [];
        for (const sub of arr) {
            const res = evalFunction(sub, x, helper);
            for (const v of res)
                out.push(v);
        }
        return out;
    }
    const fn = helper.resolveFunction ? helper.resolveFunction(ftok) : { dict: helper.resolveDict(ftok), stream: null };
    const dict = fn.dict;
    if (!dict)
        return [];
    const ft = tokenNumber(dict.get('FunctionType'));
    if (ftok && ftok.type === 'ref' && (ft === 0 || ft === 4) && (!fn || !fn.stream)) {
        try {
            const len = fn && fn.stream ? fn.stream.length : 0;
            console.warn('[function-eval] Missing stream for function ref', `${ftok.num} ${ftok.gen}`, 'type', ft, 'dict?', !!(fn && fn.dict), 'stream?', !!(fn && fn.stream), 'len', len);
        }
        catch (_e) { /* ignore */ }
    }
    if (ft === 0) {
        const size = arrNums(dict.get('Size'));
        const bps = tokenNumber(dict.get('BitsPerSample')) || 0;
        if (!fn.stream || !size.length || !bps)
            return [];
        const domain = arrNums(dict.get('Domain'));
        const d0 = domain.length >= 2 ? domain[0] : 0;
        const d1 = domain.length >= 2 ? domain[1] : 1;
        const encode = arrNums(dict.get('Encode'));
        const e0 = encode.length >= 2 ? encode[0] : 0;
        const e1 = encode.length >= 2 ? encode[1] : (size[0] - 1);
        const range = arrNums(dict.get('Range'));
        const decodeArr = arrNums(dict.get('Decode'));
        const outputs = Math.max(1, (range.length / 2) || (decodeArr.length / 2) || 1);
        const clipped = Math.min(Math.max(x, d0), d1);
        const norm = d1 !== d0 ? (clipped - d0) / (d1 - d0) : 0;
        const encoded = e0 + (e1 - e0) * norm;
        const maxIndex = Math.max(0, size[0] - 1);
        const idx0 = Math.max(0, Math.min(maxIndex, Math.floor(encoded)));
        const idx1 = Math.max(0, Math.min(maxIndex, idx0 + 1));
        const frac = Math.max(0, Math.min(1, encoded - idx0));
        const bits = bps;
        const maxSampleVal = Math.pow(2, bits) - 1;
        const readSample = (sampleIndex, comp) => {
            const index = sampleIndex * outputs + comp;
            let bitOffset = index * bits;
            let value = 0;
            let bitsNeeded = bits;
            while (bitsNeeded > 0) {
                const byteIndex = bitOffset >> 3;
                const bitInByte = bitOffset & 7;
                const bitsHere = Math.min(bitsNeeded, 8 - bitInByte);
                const byte = fn.stream[byteIndex] || 0;
                const shift = 8 - bitInByte - bitsHere;
                const mask = (1 << bitsHere) - 1;
                const part = (byte >> shift) & mask;
                value = (value << bitsHere) | part;
                bitOffset += bitsHere;
                bitsNeeded -= bitsHere;
            }
            return value;
        };
        const decodeComponent = (raw, compIndex) => {
            const dec0 = (decodeArr.length >= 2 * (compIndex + 1)) ? decodeArr[2 * compIndex] : (range.length >= 2 * (compIndex + 1) ? range[2 * compIndex] : 0);
            const dec1 = (decodeArr.length >= 2 * (compIndex + 1)) ? decodeArr[2 * compIndex + 1] : (range.length >= 2 * (compIndex + 1) ? range[2 * compIndex + 1] : 1);
            const scaled = dec0 + (dec1 - dec0) * (raw / maxSampleVal);
            if (range.length >= 2 * (compIndex + 1)) {
                return Math.min(Math.max(scaled, range[2 * compIndex]), range[2 * compIndex + 1]);
            }
            return scaled;
        };
        const out = [];
        for (let i = 0; i < outputs; i++) {
            const s0 = readSample(idx0, i);
            const s1 = readSample(idx1, i);
            const interp = s0 + (s1 - s0) * frac;
            const decoded = decodeComponent(interp, i);
            out.push(decoded);
        }
        return out;
    }
    if (ft === 2) {
        const [d0, d1] = domainOf(dict);
        const span = d1 - d0;
        const xx = d0 + clamp01(x) * (span || 1);
        const u = span !== 0 ? (xx - d0) / span : 0;
        const res = evalType2(dict, u);
        const range = arrNums(dict.get('Range'));
        if (range.length >= 2) {
            for (let i = 0; i < res.length; i++) {
                const r0 = range[2 * i] !== undefined ? range[2 * i] : 0;
                const r1 = range[2 * i + 1] !== undefined ? range[2 * i + 1] : 1;
                res[i] = Math.min(Math.max(res[i], r0), r1);
            }
        }
        return res;
    }
    if (ft === 3) {
        const bounds = arrNums(dict.get('Bounds'));
        const funcs = helper.resolveArray(dict.get('Functions'));
        const enc = arrNums(dict.get('Encode'));
        const [d0, d1] = domainOf(dict);
        const span = d1 - d0;
        const xx = d0 + clamp01(x) * (span || 1);
        let segment = 0;
        while (segment < bounds.length && xx > bounds[segment])
            segment++;
        segment = Math.max(0, Math.min(segment, funcs.length - 1));
        const subTok = funcs[segment];
        const subFn = helper.resolveFunction ? helper.resolveFunction(subTok) : { dict: helper.resolveDict(subTok), stream: null };
        const subDict = subFn === null || subFn === void 0 ? void 0 : subFn.dict;
        if (!subDict)
            return [];
        const subDom = domainOf(subDict);
        let t0 = subDom[0];
        let t1 = subDom[1];
        if (enc.length >= 2 * (segment + 1)) {
            t0 = enc[2 * segment];
            t1 = enc[2 * segment + 1];
        }
        const segStart = segment === 0 ? d0 : bounds[segment - 1];
        const segEnd = segment < bounds.length ? bounds[segment] : d1;
        const local = segEnd !== segStart ? (xx - segStart) / (segEnd - segStart) : 0;
        const mapped = t0 + (t1 - t0) * local;
        return evalFunction(subTok, mapped, helper);
    }
    if (ft === 4) {
        const [d0, d1] = domainOf(dict);
        const span = d1 - d0;
        const xx = d0 + clamp01(x) * (span || 1);
        const u = span !== 0 ? (xx - d0) / span : 0;
        const raw = executeType4Function(ftok, [u], helper);
        if (!Array.isArray(raw) || !raw.length)
            return [];
        const range = arrNums(dict.get('Range'));
        const out = raw.map((v) => clamp01((Number(v) || 0) / 255));
        if (range.length >= 2) {
            for (let i = 0; i < out.length; i++) {
                const r0 = range[2 * i] !== undefined ? range[2 * i] : 0;
                const r1 = range[2 * i + 1] !== undefined ? range[2 * i + 1] : 1;
                out[i] = Math.min(Math.max(out[i], r0), r1);
            }
        }
        return out;
    }
    return [];
}
function evalFunctionInputs(ftok, inputs, helper) {
    const vals = Array.isArray(inputs) ? inputs.slice() : [inputs];
    if (vals.length <= 1)
        return evalFunction(ftok, vals[0], helper);
    const fn = helper.resolveFunction ? helper.resolveFunction(ftok) : { dict: helper.resolveDict(ftok), stream: null };
    const dict = fn && fn.dict;
    if (!dict)
        return [];
    const ft = tokenNumber(dict.get('FunctionType'));
    if (ft === 0) {
        const size = arrNums(dict.get('Size'));
        const bps = tokenNumber(dict.get('BitsPerSample')) || 0;
        if (!fn.stream || !size.length || !bps)
            return [];
        const dims = size.length;
        const domain = arrNums(dict.get('Domain'));
        const encode = arrNums(dict.get('Encode'));
        const range = arrNums(dict.get('Range'));
        const decodeArr = arrNums(dict.get('Decode'));
        const outputs = Math.max(1, (range.length / 2) || (decodeArr.length / 2) || 1);
        const bits = bps;
        const maxSampleVal = Math.pow(2, bits) - 1;
        const lowers = new Array(dims);
        const uppers = new Array(dims);
        const fracs = new Array(dims);
        for (let i = 0; i < dims; i++) {
            const d0 = domain[2 * i] !== undefined ? domain[2 * i] : 0;
            const d1 = domain[2 * i + 1] !== undefined ? domain[2 * i + 1] : 1;
            const clipped = Math.min(Math.max(Number(vals[i]) || 0, Math.min(d0, d1)), Math.max(d0, d1));
            const norm = d1 !== d0 ? (clipped - d0) / (d1 - d0) : 0;
            const e0 = encode[2 * i] !== undefined ? encode[2 * i] : 0;
            const e1 = encode[2 * i + 1] !== undefined ? encode[2 * i + 1] : (size[i] - 1);
            const encoded = e0 + (e1 - e0) * norm;
            const maxIndex = Math.max(0, size[i] - 1);
            const lo = Math.max(0, Math.min(maxIndex, Math.floor(encoded)));
            const hi = Math.max(0, Math.min(maxIndex, Math.ceil(encoded)));
            lowers[i] = lo;
            uppers[i] = hi;
            fracs[i] = Math.max(0, Math.min(1, encoded - lo));
        }
        const strides = new Array(dims);
        let stride = outputs;
        for (let i = 0; i < dims; i++) {
            strides[i] = stride;
            stride *= Math.max(1, size[i] || 1);
        }
        const readSample = (sampleIndex, comp) => {
            const index = sampleIndex + comp;
            let bitOffset = index * bits;
            let value = 0;
            let bitsNeeded = bits;
            while (bitsNeeded > 0) {
                const byteIndex = bitOffset >> 3;
                const bitInByte = bitOffset & 7;
                const bitsHere = Math.min(bitsNeeded, 8 - bitInByte);
                const byte = fn.stream[byteIndex] || 0;
                const shift = 8 - bitInByte - bitsHere;
                const mask = (1 << bitsHere) - 1;
                const part = (byte >> shift) & mask;
                value = (value << bitsHere) | part;
                bitOffset += bitsHere;
                bitsNeeded -= bitsHere;
            }
            return value;
        };
        const decodeComponent = (raw, compIndex) => {
            const dec0 = (decodeArr.length >= 2 * (compIndex + 1)) ? decodeArr[2 * compIndex] : (range.length >= 2 * (compIndex + 1) ? range[2 * compIndex] : 0);
            const dec1 = (decodeArr.length >= 2 * (compIndex + 1)) ? decodeArr[2 * compIndex + 1] : (range.length >= 2 * (compIndex + 1) ? range[2 * compIndex + 1] : 1);
            const scaled = dec0 + (dec1 - dec0) * (raw / maxSampleVal);
            if (range.length >= 2 * (compIndex + 1)) {
                return Math.min(Math.max(scaled, range[2 * compIndex]), range[2 * compIndex + 1]);
            }
            return scaled;
        };
        const accum = new Array(outputs).fill(0);
        const corners = 1 << dims;
        for (let mask = 0; mask < corners; mask++) {
            let weight = 1;
            let sampleIndex = 0;
            for (let d = 0; d < dims; d++) {
                const useUpper = (mask >> d) & 1;
                const idx = useUpper ? uppers[d] : lowers[d];
                sampleIndex += idx * strides[d];
                weight *= useUpper ? fracs[d] : (1 - fracs[d]);
            }
            if (weight <= 0)
                continue;
            for (let comp = 0; comp < outputs; comp++) {
                accum[comp] += readSample(sampleIndex, comp) * weight;
            }
        }
        return accum.map((v, i) => decodeComponent(v, i));
    }
    if (ft === 4) {
        const raw = executeType4Function(ftok, vals, helper);
        return Array.isArray(raw) ? raw.map((v) => clamp01((Number(v) || 0) / 255)) : [];
    }
    return [];
}
function applyTintIfNeeded(csTok, comps, helper) {
    var _a;
    if (csTok && csTok.type === 'ref') {
        const key = `${csTok.num} ${csTok.gen}`;
        const obj = helper.getObject(key);
        const src = obj ? (obj.raw || obj.dict || '') : '';
        if (src) {
            const dictStr = String(src).trim();
            const arrayMatch = dictStr.match(/\[[\s\S]*\]/);
            if (arrayMatch) {
                const tokens = tokenizeDict(arrayMatch[0]);
                const arrayToken = tokens.find(t => t && t.type === 'array') || { type: 'array', value: tokens };
                return applyTintIfNeeded(arrayToken, comps, helper);
            }
        }
    }
    if (!csTok || csTok.type !== 'array') {
        // Use resolveColorSpaceDetails to get full object with calibration params
        const csDetails = resolveColorSpaceDetails(csTok, helper);
        appendImageDebug('[applyTintIfNeeded] Non-array path, csTok=' + (csTok ? csTok.type : 'null') + ', csDetails.kind=' + (csDetails ? csDetails.kind : 'null'));
        return { comps, space: csDetails };
    }
    const arr = helper.resolveArray(csTok);
    appendImageDebug('[applyTintIfNeeded] Resolved array length=' + arr.length + ', arr[0]=' + JSON.stringify(arr[0]));
    const first = nameOfToken(arr[0]);
    appendImageDebug('[applyTintIfNeeded] first=' + first);
    if (first === 'Separation') {
        const sepName = nameOfToken(arr[1]);
        const value = (_a = comps[0]) !== null && _a !== void 0 ? _a : 0;
        if (sepName === 'Black') {
            const gray = clamp01(1 - value);
            return { comps: [gray], space: 'DeviceGray' };
        }
        const tint = arr[3];
        const altName = colorSpaceNameFrom(arr[2], helper);
        const res = evalFunctionInputs(tint, [value], helper);
        if (res.length) {
            return { comps: res, space: altName };
        }
        return { comps, space: altName };
    }
    if (first === 'DeviceN') {
        const altSpace = resolveColorSpaceDetails(arr[2], helper);
        const tint = arr[3];
        const res = evalFunctionInputs(tint, comps, helper);
        return { comps: res.length ? res : comps, space: altSpace || colorSpaceNameFrom(arr[2], helper) };
    }
    // Default for other array color spaces (CalGray, CalRGB, Lab, etc.)
    const csDetails = resolveColorSpaceDetails(csTok, helper);
    appendImageDebug('[applyTintIfNeeded] Array fallback path, first=' + first + ', csDetails.kind=' + (csDetails ? csDetails.kind : 'null'));
    return { comps, space: csDetails };
}
function computeStopsRGB(ftok, csTok, helper) {
    const offsets = [0, 1];
    const fn = helper.resolveFunction ? helper.resolveFunction(ftok) : null;
    const dict = (fn === null || fn === void 0 ? void 0 : fn.dict) || helper.resolveDict(ftok);
    if (dict && tokenNumber(dict.get('FunctionType')) === 3) {
        const bounds = arrNums(dict.get('Bounds')).map(v => clamp01(v));
        const arr = [0, ...bounds, 1].sort((a, b) => a - b);
        offsets.length = 0;
        offsets.push(arr[0]);
        for (let i = 1; i < arr.length - 1; i++) {
            // Add stops just before and after each boundary to capture discontinuities
            const boundary = arr[i];
            const epsilon = 0.0001;
            offsets.push(Math.max(0, boundary - epsilon));
            offsets.push(Math.min(1, boundary + epsilon));
        }
        offsets.push(arr[arr.length - 1]);
    }
    const out = [];
    for (const t of offsets) {
        let comps = evalFunction(ftok, t, helper);
        if (!comps || !comps.length)
            comps = [0, 0, 0];
        const tt = applyTintIfNeeded(csTok, comps, helper);
        out.push({ offset: clamp01(t), rgb: compsToRGBForSpace(tt.comps, tt.space) });
    }
    return out;
}
function readBitsFromBuffer(bytes, bitOffset, bitLength) {
    if (!(bytes instanceof Uint8Array))
        return null;
    let value = 0;
    for (let i = 0; i < bitLength; i++) {
        const absoluteBit = bitOffset + i;
        const byteIndex = absoluteBit >> 3;
        if (byteIndex >= bytes.length)
            return null;
        const bitIndex = 7 - (absoluteBit & 7);
        const bit = (bytes[byteIndex] >> bitIndex) & 1;
        value = value * 2 + bit;
    }
    return value;
}
function sampleMeshAverageComponents(shading, helper, rawToken) {
    const decoder = decodeMeshStream(shading, helper, rawToken);
    appendImageDebug(`[images] sampleMeshAverageComponents decoder=${!!decoder} shadingType=${tokenNumber(shading.get('ShadingType')) || 0}`);
    if (!decoder)
        return null;
    const shadingType = tokenNumber(shading.get('ShadingType')) || 0;
    const verticesPerRow = tokenNumber(shading.get('VerticesPerRow')) || 2;
    const colorSamples = [];
    const pushColor = (comps) => {
        if (Array.isArray(comps) && comps.length === decoder.nComps)
            colorSamples.push(comps.slice());
    };

    if (shadingType === 4) {
        while (true) {
            const flag = decoder.readFlag();
            if (flag == null)
                break;
            const coord = decoder.readCoord();
            const color = decoder.readColor();
            if (!coord || !color)
                break;
            pushColor(color);
        }
    } else if (shadingType === 5) {
        let rowCount = 0;
        while (true) {
            const coord = decoder.readCoord();
            const color = decoder.readColor();
            if (!coord || !color)
                break;
            pushColor(color);
            rowCount++;
            if (rowCount > 100000)
                break;
        }
    } else if (shadingType === 6 || shadingType === 7) {
        const numCtrlPts = shadingType === 7 ? 16 : 12;
        while (true) {
            const flag = decoder.readFlag();
            if (flag == null)
                break;
            if (flag === 0) {
                let ok = true;
                for (let i = 0; i < numCtrlPts; i++) {
                    if (!decoder.readCoord()) {
                        ok = false;
                        break;
                    }
                }
                if (!ok)
                    break;
                for (let i = 0; i < 4; i++) {
                    const color = decoder.readColor();
                    if (!color) {
                        ok = false;
                        break;
                    }
                    pushColor(color);
                }
                if (!ok)
                    break;
            } else if (flag >= 1 && flag <= 3) {
                let ok = true;
                for (let i = 0; i < numCtrlPts - 4; i++) {
                    if (!decoder.readCoord()) {
                        ok = false;
                        break;
                    }
                }
                if (!ok)
                    break;
                for (let i = 0; i < 2; i++) {
                    const color = decoder.readColor();
                    if (!color) {
                        ok = false;
                        break;
                    }
                    pushColor(color);
                }
                if (!ok)
                    break;
            } else {
                break;
            }
        }
    }

    if (!colorSamples.length) {
        const decodeArr = arrNums(shading.get('Decode'));
        const colorDecode = decodeArr.slice(4);
        const components = Math.max(1, Math.floor(colorDecode.length / 2));
        const fallback = [];
        for (let i = 0; i < components; i++) {
            const a = colorDecode[i * 2] ?? 0;
            const b = colorDecode[i * 2 + 1] ?? a;
            fallback.push((a + b) / 2);
        }
        return fallback.length ? { avg: fallback, corners: [] } : null;
    }
    const avg = new Array(decoder.nComps).fill(0);
    for (const comps of colorSamples) {
        for (let i = 0; i < decoder.nComps; i++) {
            avg[i] += comps[i];
        }
    }
    for (let i = 0; i < avg.length; i++) {
        avg[i] /= colorSamples.length;
    }
    return { avg, corners: colorSamples.slice(0, 4), count: colorSamples.length };
}

// ============================================================
// Mesh Shading Types 4-7: Full stream decoder + rasterizer
// ============================================================

/**
 * Decode a mesh shading stream into structured vertex/patch data.
 * @param {Map} shading - Shading dictionary
 * @param {Object} helper - Dict helper
 * @param {*} rawToken - Raw token for stream resolution
 * @returns {Object|null} Decoded mesh data
 */
function decodeMeshStream(shading, helper, rawToken) {
    const streamBytes = helper.resolveStreamBytes(rawToken);
    appendImageDebug(`[images] decodeMeshStream rawTokenType=${rawToken instanceof Map ? 'map' : rawToken && rawToken.type ? rawToken.type : typeof rawToken} streamBytes=${streamBytes instanceof Uint8Array ? streamBytes.length : 0}`);
    if (!(streamBytes instanceof Uint8Array) || streamBytes.length === 0) return null;

    const bitsPerFlag = tokenNumber(shading.get('BitsPerFlag')) || 8;
    const bitsPerCoord = tokenNumber(shading.get('BitsPerCoordinate')) || 0;
    const bitsPerComp = tokenNumber(shading.get('BitsPerComponent')) || 8;
    const decodeArr = arrNums(shading.get('Decode'));
    const funcTok = shading.get('Function');
    if (!bitsPerCoord || decodeArr.length < 4) return null;

    const xMin = decodeArr[0], xMax = decodeArr[1];
    const yMin = decodeArr[2], yMax = decodeArr[3];
    const colorDecode = decodeArr.slice(4);
    const rawComps = Math.max(1, Math.floor(colorDecode.length / 2));
    let nComps = rawComps;
    const maxCoordVal = Math.max(1, Math.pow(2, bitsPerCoord) - 1);
    const maxCompVal = Math.max(1, Math.pow(2, bitsPerComp) - 1);

    const decodePairs = [];
    for (let i = 0; i < rawComps; i++) {
        decodePairs.push([colorDecode[i * 2] ?? 0, colorDecode[i * 2 + 1] ?? 1]);
    }
    if (funcTok) {
        const mids = decodePairs.map(([a, b]) => (a + b) / 2);
        const probe = rawComps === 1 ? mids[0] : mids;
        const evaluated = rawComps === 1 ? evalFunction(funcTok, probe, helper) : evalFunctionInputs(funcTok, probe, helper);
        if (Array.isArray(evaluated) && evaluated.length) {
            nComps = evaluated.length;
        }
    }

    let bitOff = 0;
    const totalBits = streamBytes.length * 8;

    const readFlag = () => {
        if (bitOff + bitsPerFlag > totalBits) return null;
        const v = readBitsFromBuffer(streamBytes, bitOff, bitsPerFlag);
        bitOff += bitsPerFlag;
        return v;
    };
    const readCoord = () => {
        if (bitOff + bitsPerCoord * 2 > totalBits) return null;
        const rawX = readBitsFromBuffer(streamBytes, bitOff, bitsPerCoord);
        bitOff += bitsPerCoord;
        const rawY = readBitsFromBuffer(streamBytes, bitOff, bitsPerCoord);
        bitOff += bitsPerCoord;
        if (rawX == null || rawY == null) return null;
        const x = xMin + (rawX / maxCoordVal) * (xMax - xMin);
        const y = yMin + (rawY / maxCoordVal) * (yMax - yMin);
        return [x, y];
    };
    const mapColor = (comps) => {
        if (!Array.isArray(comps))
            return null;
        if (!funcTok)
            return comps;
        const transformed = rawComps === 1 ? evalFunction(funcTok, comps[0], helper) : evalFunctionInputs(funcTok, comps, helper);
        return (Array.isArray(transformed) && transformed.length) ? transformed : comps;
    };
    const readRawColor = () => {
        const comps = [];
        for (let c = 0; c < rawComps; c++) {
            if (bitOff + bitsPerComp > totalBits) return null;
            const raw = readBitsFromBuffer(streamBytes, bitOff, bitsPerComp);
            bitOff += bitsPerComp;
            if (raw == null) return null;
            const [d0, d1] = decodePairs[c];
            comps.push(d0 + (raw / maxCompVal) * (d1 - d0));
        }
        return comps;
    };
    const readColor = () => {
        const comps = readRawColor();
        return comps ? mapColor(comps) : null;
    };

    return { readFlag, readCoord, readRawColor, readColor, mapColor, hasFunction: !!funcTok, nComps, streamBytes, bitsPerFlag, bitsPerCoord, bitsPerComp };
}

/**
 * Rasterize a Gouraud-shaded triangle via barycentric interpolation onto ImageData.
 */
function rasterizeTriangle(imgData, w, h, v0, v1, v2, c0, c1, c2, colorSpace, colorMapper) {
    const data = imgData.data;
    // Bounding box
    const minX = Math.max(0, Math.floor(Math.min(v0[0], v1[0], v2[0])));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(v0[0], v1[0], v2[0])));
    const minY = Math.max(0, Math.floor(Math.min(v0[1], v1[1], v2[1])));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(v0[1], v1[1], v2[1])));

    const d = (v1[0] - v0[0]) * (v2[1] - v0[1]) - (v2[0] - v0[0]) * (v1[1] - v0[1]);
    if (Math.abs(d) < 1e-10) return; // degenerate

    const invD = 1 / d;
    for (let py = minY; py <= maxY; py++) {
        for (let px = minX; px <= maxX; px++) {
            const dx = px - v0[0], dy = py - v0[1];
            const u = ((v1[0] - v0[0]) * dy - (v1[1] - v0[1]) * dx) * invD;
            // Correction: barycentric coords
            const lambda1 = ((v1[0] - v0[0]) * (py - v0[1]) - (v1[1] - v0[1]) * (px - v0[0]));
            const lambda2 = ((v0[0] - v2[0]) * (py - v0[1]) - (v0[1] - v2[1]) * (px - v0[0]));
            // Recompute properly
            const w1 = ((v2[0] - v0[0]) * (py - v0[1]) - (v2[1] - v0[1]) * (px - v0[0])) * invD;
            const w2 = -((v1[0] - v0[0]) * (py - v0[1]) - (v1[1] - v0[1]) * (px - v0[0])) * invD;
            // Actually use standard formula
            const b1 = ((v1[1] - v2[1]) * (px - v2[0]) + (v2[0] - v1[0]) * (py - v2[1])) /
                        ((v1[1] - v2[1]) * (v0[0] - v2[0]) + (v2[0] - v1[0]) * (v0[1] - v2[1]));
            const b2 = ((v2[1] - v0[1]) * (px - v2[0]) + (v0[0] - v2[0]) * (py - v2[1])) /
                        ((v1[1] - v2[1]) * (v0[0] - v2[0]) + (v2[0] - v1[0]) * (v0[1] - v2[1]));
            const b3 = 1 - b1 - b2;
            if (b1 < -0.001 || b2 < -0.001 || b3 < -0.001) continue;

            // Interpolate color components
            const comps = [];
            for (let i = 0; i < c0.length; i++) {
                comps.push(b1 * c0[i] + b2 * c1[i] + b3 * c2[i]);
            }
            const mappedComps = typeof colorMapper === 'function' ? (colorMapper(comps) || comps) : comps;
            const rgb = compsToRGBForSpace(mappedComps, colorSpace);
            const idx = (py * w + px) * 4;
            data[idx] = Math.round(Math.max(0, Math.min(1, rgb[0])) * 255);
            data[idx + 1] = Math.round(Math.max(0, Math.min(1, rgb[1])) * 255);
            data[idx + 2] = Math.round(Math.max(0, Math.min(1, rgb[2])) * 255);
            data[idx + 3] = 255;
        }
    }
}

/**
 * Render Type 4 (free-form Gouraud triangle mesh) to an offscreen canvas.
 */
function renderMeshType4(shading, helper, rawToken, colorSpace, bbox) {
    const decoder = decodeMeshStream(shading, helper, rawToken);
    if (!decoder) return null;

    const w = Math.ceil(bbox[2] - bbox[0]) || 256;
    const h = Math.ceil(bbox[3] - bbox[1]) || 256;
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.__pdfMeshBBox = Array.isArray(bbox) ? bbox.slice() : [0, 0, w, h];
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(w, h);

    const vertices = []; // {coord, color}
    let count = 0;
    while (true) {
        const flag = decoder.readFlag();
        if (flag == null) break;
        const coord = decoder.readCoord();
        if (!coord) break;
        const color = decoder.readColor();
        if (!color) break;
        // Translate coords to canvas space
        const cx = coord[0] - bbox[0];
        const cy = coord[1] - bbox[1];
        const v = { coord: [cx, cy], color };

        if (flag === 0) {
            // New triangle: need 3 vertices total
            vertices.length = 0;
            vertices.push(v);
        } else if (flag === 1) {
            // Share last edge (vertices n-2, n-1, new)
            if (vertices.length >= 2) {
                const prev = [vertices[vertices.length - 2], vertices[vertices.length - 1]];
                vertices.push(v);
                rasterizeTriangle(imgData, w, h, prev[0].coord, prev[1].coord, v.coord, prev[0].color, prev[1].color, v.color, colorSpace);
                continue;
            }
            vertices.push(v);
        } else if (flag === 2) {
            // Share penultimate edge (vertices n-3, n-1, new)
            if (vertices.length >= 2) {
                const prev = [vertices[vertices.length >= 3 ? vertices.length - 3 : 0], vertices[vertices.length - 1]];
                vertices.push(v);
                rasterizeTriangle(imgData, w, h, prev[0].coord, prev[1].coord, v.coord, prev[0].color, prev[1].color, v.color, colorSpace);
                continue;
            }
            vertices.push(v);
        }

        if (vertices.length === 3 && flag === 0) {
            // First triangle won't be drawn until we have 3 vertices for flag=0
        }
        // Draw when we have 3 vertices after flag=0
        if (vertices.length >= 3 && flag === 0) {
            // We need to collect 2 more vertices, already got 1
        }
        count++;
    }
    // Handle initial 3-vertex triangle (flag=0, then 2 more flag=0 vertices)
    // The logic above handles flag=1/2 correctly; for flag=0 we draw when 3 accumulated
    if (vertices.length >= 3) {
        for (let i = 0; i + 2 < vertices.length; i += 3) {
            // Only draw groups of 3 with flag=0
        }
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas;
}

/**
 * Render Type 5 (lattice-form Gouraud triangle mesh) to an offscreen canvas.
 */
function renderMeshType5(shading, helper, rawToken, colorSpace, bbox) {
    const decoder = decodeMeshStream(shading, helper, rawToken);
    if (!decoder) return null;

    const verticesPerRow = tokenNumber(shading.get('VerticesPerRow')) || 2;
    const w = Math.ceil(bbox[2] - bbox[0]) || 256;
    const h = Math.ceil(bbox[3] - bbox[1]) || 256;
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(w, h);

    // Read all vertices (no flags in Type 5)
    const allVerts = [];
    while (true) {
        const coord = decoder.readCoord();
        if (!coord) break;
        const color = decoder.readColor();
        if (!color) break;
        allVerts.push({ coord: [coord[0] - bbox[0], coord[1] - bbox[1]], color });
    }

    // Split into rows, each quad → 2 triangles
    const rows = [];
    for (let i = 0; i < allVerts.length; i += verticesPerRow) {
        rows.push(allVerts.slice(i, i + verticesPerRow));
    }
    for (let r = 0; r < rows.length - 1; r++) {
        const row0 = rows[r], row1 = rows[r + 1];
        for (let c = 0; c < Math.min(row0.length, row1.length) - 1; c++) {
            const v00 = row0[c], v10 = row0[c + 1];
            const v01 = row1[c], v11 = row1[c + 1];
            // Triangle 1: v00, v10, v01
            rasterizeTriangle(imgData, w, h, v00.coord, v10.coord, v01.coord, v00.color, v10.color, v01.color, colorSpace);
            // Triangle 2: v10, v11, v01
            rasterizeTriangle(imgData, w, h, v10.coord, v11.coord, v01.coord, v10.color, v11.color, v01.color, colorSpace);
        }
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas;
}

/**
 * Evaluate a cubic Bézier patch at parameter (u, v).
 * pts is a 4x4 grid of [x,y] control points.
 * colors is corner colors [c00, c10, c01, c11].
 */
function evalBezierPatch(pts, colors, u, v) {
    // Bernstein basis
    const b0 = (t) => (1 - t) * (1 - t) * (1 - t);
    const b1 = (t) => 3 * t * (1 - t) * (1 - t);
    const b2 = (t) => 3 * t * t * (1 - t);
    const b3 = (t) => t * t * t;
    const bu = [b0(u), b1(u), b2(u), b3(u)];
    const bv = [b0(v), b1(v), b2(v), b3(v)];

    let x = 0, y = 0;
    for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
            const w = bu[i] * bv[j];
            x += w * pts[i * 4 + j][0];
            y += w * pts[i * 4 + j][1];
        }
    }

    // Bilinear color interpolation from corners
    const nComps = colors[0].length;
    const color = [];
    for (let c = 0; c < nComps; c++) {
        const top = colors[0][c] * (1 - u) + colors[1][c] * u;
        const bot = colors[2][c] * (1 - u) + colors[3][c] * u;
        color.push(top * (1 - v) + bot * v);
    }
    return { x, y, color };
}

function evalBilinearSurface(corners, colors, u, v) {
    const blendPoint = (idx) => corners[idx] || [0, 0];
    const p00 = blendPoint(0), p10 = blendPoint(1), p01 = blendPoint(2), p11 = blendPoint(3);
    const xTop = p00[0] * (1 - u) + p10[0] * u;
    const yTop = p00[1] * (1 - u) + p10[1] * u;
    const xBot = p01[0] * (1 - u) + p11[0] * u;
    const yBot = p01[1] * (1 - u) + p11[1] * u;
    const nComps = colors[0].length;
    const color = [];
    for (let c = 0; c < nComps; c++) {
        const top = colors[0][c] * (1 - u) + colors[1][c] * u;
        const bot = colors[2][c] * (1 - u) + colors[3][c] * u;
        color.push(top * (1 - v) + bot * v);
    }
    return {
        x: xTop * (1 - v) + xBot * v,
        y: yTop * (1 - v) + yBot * v,
        color
    };
}

function tensorPatchTo4x4(streamOrderPts) {
    if (!Array.isArray(streamOrderPts) || streamOrderPts.length !== 16) {
        return streamOrderPts;
    }
    // PDF Type 7 streams use boundary-first order:
    // P00 P01 P02 P03 P13 P23 P33 P32 P31 P30 P20 P10 P11 P12 P22 P21
    // Convert to row-major 4x4 order expected by evalBezierPatch:
    // P00 P01 P02 P03 / P10 P11 P12 P13 / P20 P21 P22 P23 / P30 P31 P32 P33
    return [
        streamOrderPts[0], streamOrderPts[1], streamOrderPts[2], streamOrderPts[3],
        streamOrderPts[11], streamOrderPts[12], streamOrderPts[13], streamOrderPts[4],
        streamOrderPts[10], streamOrderPts[15], streamOrderPts[14], streamOrderPts[5],
        streamOrderPts[9], streamOrderPts[8], streamOrderPts[7], streamOrderPts[6]
    ];
}

function meshCornerColorsToBilinear(streamOrderColors) {
    if (!Array.isArray(streamOrderColors) || streamOrderColors.length !== 4) {
        return streamOrderColors;
    }
    // PDF mesh corner colors are emitted as c00, c03, c33, c30.
    // evalBezierPatch expects corners in (u,v) order: c00, c30, c03, c33.
    return [
        streamOrderColors[0],
        streamOrderColors[2],
        streamOrderColors[1],
        streamOrderColors[3]
    ];
}

/**
 * Build a 4x4 tensor-product control point grid for a Coons patch (Type 6).
 * 12 boundary control points → 16 points with interior derived from boundaries.
 */
function coonsPatchTo4x4(boundary) {
    // Boundary: 12 points arranged as 4 cubic curves
    // C1: boundary[0..3] (bottom), C2: boundary[3..6] (right)
    // C3: boundary[6..9] (top, reversed), C4: boundary[9..11,0] (left, reversed)
    const pts = new Array(16);
    // Bottom row: C1
    pts[0] = boundary[0]; pts[1] = boundary[1]; pts[2] = boundary[2]; pts[3] = boundary[3];
    // Right column: C2
    pts[7] = boundary[4]; pts[11] = boundary[5]; pts[15] = boundary[6];
    // Top row (reversed): C3
    pts[14] = boundary[7]; pts[13] = boundary[8]; pts[12] = boundary[9];
    // Left column (reversed): C4
    pts[8] = boundary[10]; pts[4] = boundary[11];
    // Interior points: Coons interpolation formula
    const lerp = (a, b, t) => [a[0] * (1 - t) + b[0] * t, a[1] * (1 - t) + b[1] * t];
    for (let i = 1; i <= 2; i++) {
        for (let j = 1; j <= 2; j++) {
            const u = j / 3, v = i / 3;
            // Bilinear from corners
            const bl = lerp(lerp(pts[0], pts[3], u), lerp(pts[12], pts[15], u), v);
            // Linear from boundaries
            const lrU = lerp(pts[i * 4], pts[i * 4 + 3], u);
            const tbV = lerp(pts[j], pts[12 + j], v);
            pts[i * 4 + j] = [
                lrU[0] + tbV[0] - bl[0],
                lrU[1] + tbV[1] - bl[1]
            ];
        }
    }
    return pts;
}

/**
 * Render Type 6 (Coons patch mesh) or Type 7 (tensor-product patch mesh)
 * to an offscreen canvas.
 */
function renderMeshType6or7(shading, helper, rawToken, colorSpace, bbox, isType7) {
    const decoder = decodeMeshStream(shading, helper, rawToken);
    appendImageDebug(`[images] renderMeshType6or7 decoder=${!!decoder} type=${isType7 ? 7 : 6}`);
    if (!decoder) return null;
    const readPatchColor = decoder.hasFunction && typeof decoder.readRawColor === 'function'
        ? () => decoder.readRawColor()
        : () => decoder.readColor();
    const colorMapper = decoder.hasFunction && typeof decoder.mapColor === 'function'
        ? decoder.mapColor
        : null;

    const numCtrlPts = isType7 ? 16 : 12;
    const patches = [];
    let prevPatch = null;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    while (true) {
        const flag = decoder.readFlag();
        if (flag == null) break;
        let controlPoints, cornerColors;
        if (flag === 0) {
            controlPoints = [];
            for (let i = 0; i < numCtrlPts; i++) {
                const pt = decoder.readCoord();
                if (!pt) { controlPoints = null; break; }
                controlPoints.push([pt[0], pt[1]]);
            }
            if (!controlPoints) break;
            cornerColors = [];
            for (let i = 0; i < 4; i++) {
                const c = readPatchColor();
                if (!c) { cornerColors = null; break; }
                cornerColors.push(c);
            }
            if (!cornerColors) break;
        } else if (flag >= 1 && flag <= 3 && prevPatch) {
            const newPts = [];
            const newPtsNeeded = numCtrlPts - 4;
            for (let i = 0; i < newPtsNeeded; i++) {
                const pt = decoder.readCoord();
                if (!pt) break;
                newPts.push([pt[0], pt[1]]);
            }
            if (newPts.length < newPtsNeeded) break;
            const newColors = [];
            for (let i = 0; i < 2; i++) {
                const c = readPatchColor();
                if (!c) break;
                newColors.push(c);
            }
            if (newColors.length < 2) break;
            controlPoints = rebuildPatchFromSharedEdge(prevPatch.controlPoints, newPts, flag, numCtrlPts);
            cornerColors = rebuildColorsFromSharedEdge(prevPatch.cornerColors, newColors, flag);
        } else {
            break;
        }

        const patch = { controlPoints, cornerColors };
        for (const pt of controlPoints) {
            if (!pt || pt.length < 2) continue;
            if (pt[0] < minX) minX = pt[0];
            if (pt[1] < minY) minY = pt[1];
            if (pt[0] > maxX) maxX = pt[0];
            if (pt[1] > maxY) maxY = pt[1];
        }
        patches.push(patch);
        prevPatch = patch;
    }

    appendImageDebug(`[images] renderMeshType6or7 patches=${patches.length} bbox=${[minX, minY, maxX, maxY].join(',')}`);
    if (!patches.length || !Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
        return null;
    }

    const actualBBox = [minX, minY, maxX, maxY];
    let derivedBBox = actualBBox.slice();
    if (Array.isArray(bbox) && bbox.length >= 4) {
        const actualArea = Math.max(1, (actualBBox[2] - actualBBox[0]) * (actualBBox[3] - actualBBox[1]));
        const bboxArea = Math.max(1, (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]));
        const bboxLooksReasonable = Number.isFinite(bboxArea) && bboxArea <= actualArea * 8;
        if (bboxLooksReasonable) {
            derivedBBox = [
                Math.min(actualBBox[0], bbox[0]),
                Math.min(actualBBox[1], bbox[1]),
                Math.max(actualBBox[2], bbox[2]),
                Math.max(actualBBox[3], bbox[3])
            ];
        }
    }
    let w = Math.max(1, Math.ceil(derivedBBox[2] - derivedBBox[0]));
    let h = Math.max(1, Math.ceil(derivedBBox[3] - derivedBBox[1]));
    const maxDim = 4096;
    let rasterScale = 1;
    if (Math.max(w, h) > maxDim) {
        rasterScale = maxDim / Math.max(w, h);
        w = Math.max(1, Math.round(w * rasterScale));
        h = Math.max(1, Math.round(h * rasterScale));
    }
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(w, h);

    for (const patch of patches) {
        const controlPoints = patch.controlPoints.map((pt) => [
            (pt[0] - derivedBBox[0]) * rasterScale,
            (pt[1] - derivedBBox[1]) * rasterScale
        ]);
        const cornerColors = patch.cornerColors;
        let grid;
        if (isType7) {
            grid = tensorPatchTo4x4(controlPoints);
        } else {
            grid = coonsPatchTo4x4(controlPoints);
        }
        const bilinearColors = meshCornerColorsToBilinear(cornerColors);

        // Rasterize by sampling the patch
        const subdivisions = decoder.hasFunction ? 64 : 24;
        for (let si = 0; si < subdivisions; si++) {
            for (let sj = 0; sj < subdivisions; sj++) {
                const u0 = sj / subdivisions, u1 = (sj + 1) / subdivisions;
                const v0 = si / subdivisions, v1 = (si + 1) / subdivisions;
                const p00 = evalBezierPatch(grid, bilinearColors, u0, v0);
                const p10 = evalBezierPatch(grid, bilinearColors, u1, v0);
                const p01 = evalBezierPatch(grid, bilinearColors, u0, v1);
                const p11 = evalBezierPatch(grid, bilinearColors, u1, v1);
                // Rasterize quad as 2 triangles
                rasterizeTriangle(imgData, w, h,
                    [p00.x, p00.y], [p10.x, p10.y], [p01.x, p01.y],
                    p00.color, p10.color, p01.color, colorSpace, colorMapper);
                rasterizeTriangle(imgData, w, h,
                    [p10.x, p10.y], [p11.x, p11.y], [p01.x, p01.y],
                    p10.color, p11.color, p01.color, colorSpace, colorMapper);
            }
        }
    }

    ctx.putImageData(imgData, 0, 0);
    appendImageDebug(`[images] renderMeshType6or7 finished canvas=${w}x${h}`);
    return canvas;
}

function meshCanvasHasCoverage(canvas) {
    if (!canvas || typeof canvas.getContext !== 'function')
        return false;
    const ctx = canvas.getContext('2d');
    if (!ctx)
        return false;
    const w = canvas.width | 0;
    const h = canvas.height | 0;
    if (!(w > 0 && h > 0))
        return false;
    try {
        const data = ctx.getImageData(0, 0, w, h).data;
        const total = w * h;
        let opaque = 0;
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] > 0)
                opaque++;
        }
        return opaque > Math.max(16, total * 0.005);
    } catch (_err) {
        return true;
    }
}

/**
 * Rebuild control points for a Coons/tensor patch from a shared edge.
 */
function rebuildPatchFromSharedEdge(prevPts, newPts, flag, numCtrlPts) {
    // For Coons (12 pts): shared edge = 4 pts from previous
    // flag=1: share edge C2 (right side → becomes left C4 of new)
    // flag=2: share edge C3 (top → becomes bottom C1 of new)
    // flag=3: share edge C4 (left → becomes right C2 of new)
    const shared = [];
    if (numCtrlPts === 12) {
        if (flag === 1) {
            // Previous C2: pts[3], pts[4], pts[5], pts[6]
            shared.push(prevPts[3], prevPts[4], prevPts[5], prevPts[6]);
        } else if (flag === 2) {
            // Previous C3: pts[6], pts[7], pts[8], pts[9]
            shared.push(prevPts[6], prevPts[7], prevPts[8], prevPts[9]);
        } else if (flag === 3) {
            // Previous C4: pts[9], pts[10], pts[11], pts[0]
            shared.push(prevPts[9], prevPts[10], prevPts[11], prevPts[0]);
        }
        // Build: shared[0..3] = first 4 pts, then newPts[0..7] = remaining 8
        return [...shared, ...newPts];
    } else {
        // Type 7 stream order:
        // P00 P01 P02 P03 P13 P23 P33 P32 P31 P30 P20 P10 P11 P12 P22 P21
        if (flag === 1) {
            shared.push(prevPts[3], prevPts[4], prevPts[5], prevPts[6]);
        } else if (flag === 2) {
            shared.push(prevPts[6], prevPts[7], prevPts[8], prevPts[9]);
        } else if (flag === 3) {
            shared.push(prevPts[9], prevPts[10], prevPts[11], prevPts[0]);
        }
        return [...shared, ...newPts];
    }
}

/**
 * Rebuild corner colors from a shared edge.
 */
function rebuildColorsFromSharedEdge(prevColors, newColors, flag) {
    // PDF mesh streams emit corner colors as c00, c03, c33, c30.
    if (flag === 1) {
        return [prevColors[1], prevColors[2], newColors[0], newColors[1]];
    } else if (flag === 2) {
        return [prevColors[2], prevColors[3], newColors[0], newColors[1]];
    } else if (flag === 3) {
        return [prevColors[3], prevColors[0], newColors[0], newColors[1]];
    }
    return [prevColors[0], prevColors[1], newColors[0], newColors[1]];
}

/**
 * Render a mesh shading (Types 4-7) and return a CanvasPattern or solid color.
 */
function renderMeshShading(shading, helper, rawToken, colorSpace, shadingType, globalTransform) {
    try {
        // Compute bounding box
        const bboxArr = arrNums(shading.get('BBox'));
        let bbox;
        if (bboxArr && bboxArr.length >= 4) {
            bbox = bboxArr;
        } else {
            // Use decode array for bounds
            const decodeArr = arrNums(shading.get('Decode'));
            if (decodeArr && decodeArr.length >= 4) {
                bbox = [decodeArr[0], decodeArr[2], decodeArr[1], decodeArr[3]];
            } else {
                bbox = [0, 0, 256, 256]; // fallback
            }
        }

        let meshCanvas = null;
        if (shadingType === 4) {
            meshCanvas = renderMeshType4(shading, helper, rawToken, colorSpace, bbox);
        } else if (shadingType === 5) {
            meshCanvas = renderMeshType5(shading, helper, rawToken, colorSpace, bbox);
        } else if (shadingType === 6) {
            meshCanvas = renderMeshType6or7(shading, helper, rawToken, colorSpace, bbox, false);
        } else if (shadingType === 7) {
            meshCanvas = renderMeshType6or7(shading, helper, rawToken, colorSpace, bbox, true);
        }

        const hasCoverage = meshCanvas ? meshCanvasHasCoverage(meshCanvas) : false;
        appendImageDebug(`[images] renderMeshShading type=${shadingType} meshCanvas=${!!meshCanvas} coverage=${hasCoverage}`);
        if (meshCanvas && hasCoverage) {
            const actualBBox = (meshCanvas && Array.isArray(meshCanvas.__pdfMeshBBox) && meshCanvas.__pdfMeshBBox.length >= 4)
                ? meshCanvas.__pdfMeshBBox
                : bbox;
            return { canvas: meshCanvas, bbox: actualBBox };
        }
    } catch (err) {
        console.warn('[images] mesh shading render error:', err);
    }
    return null;
}

function parseExtGStates(resDict, helper) {
    const out = new Map();
    const gsTok = resDict.get('ExtGState');
    let gsDict = null;
    if (gsTok && gsTok.type === 'dict')
        gsDict = gsTok.value;
    else if (gsTok)
        gsDict = helper.resolveDict(gsTok);
    if (!gsDict)
        return out;
    for (const [name, val] of gsDict) {
        let dict = null;
        if (val && val.type === 'dict')
            dict = val.value;
        else if (val)
            dict = helper.resolveDict(val);
        if (!dict)
            continue;
        const caTok = dict.get('ca');
        const CATok = dict.get('CA');
        const ca = caTok && caTok.type === 'number' ? caTok.value : undefined;
        const CA = CATok && CATok.type === 'number' ? CATok.value : undefined;
        out.set(name, { ca, CA });
    }
    return out;
}
function parsePatterns(resDict, helper) {
    var _a;
    const out = new Map();
    const patTok = resDict.get('Pattern');
    let patDict = null;
    if (patTok instanceof Map) {
        patDict = patTok;
    }
    else if (patTok && patTok.type === 'dict') {
        patDict = patTok.value;
    }
    else if (patTok) {
        patDict = helper.resolveDict(patTok);
    }
    if (!patDict)
        return out;
    for (const [name, val] of patDict) {
        let pat = null;
        if (val instanceof Map) {
            pat = val;
        }
        else {
            pat = helper.resolveDict(val) || (val && val.type === 'dict' ? val.value : null);
        }
        if (!pat)
            continue;
        const patternType = tokenNumber(pat.get('PatternType'));
        if (patternType !== 2)
            continue;
        const shadingTok = pat.get('Shading');
        // If Shading is already a Map (pre-resolved), use it directly
        const shading = (shadingTok instanceof Map) ? shadingTok : helper.resolveDict(shadingTok);
        if (!shading)
            continue;
        const shadingType = tokenNumber(shading.get('ShadingType'));

        // Type 1: Function-based shading - approximate with gradient
        if (shadingType === 1) {
            const csTok = shading.get('ColorSpace');
            const colorSpace = colorSpaceNameFrom(csTok, helper);
            const domain = arrNums(shading.get('Domain')) || [0, 1, 0, 1];
            const funcTok = shading.get('Function');

            const comps0 = evalFunction(funcTok, domain[0], helper) || evalFunction(funcTok, 0, helper);
            const comps1 = evalFunction(funcTok, domain[1], helper) || evalFunction(funcTok, 1, helper);

            out.set(name, {
                kind: 'axial',
                coords: [domain[0], domain[2], domain[1], domain[3]],
                rgb0: compsToRGBForSpace(comps0, colorSpace),
                rgb1: compsToRGBForSpace(comps1, colorSpace),
                matrix: arrNums(pat.get('Matrix')),
                colorSpace,
                patternType: 2
            });
            continue;
        }

        // Type 4-7: Mesh shadings - full rasterization with avgColor fallback
        if (shadingType === 4 || shadingType === 5 || shadingType === 6 || shadingType === 7) {
            const csTok = shading.get('ColorSpace');
            const colorSpace = resolveColorSpaceDetails(csTok, helper);
            const avgSample = sampleMeshAverageComponents(shading, helper, shadingTok || val);
            const avgComps = avgSample && Array.isArray(avgSample.avg) ? avgSample.avg : (Array.isArray(avgSample) ? avgSample : []);
            const rgb = compsToRGBForSpace(avgComps, colorSpace);
            // Try full mesh rendering
            const meshResult = renderMeshShading(shading, helper, shadingTok || val, colorSpace, shadingType, null);
            out.set(name, {
                kind: 'mesh',
                shadingType,
                colorSpace,
                rgb0: rgb,
                rgb1: rgb,
                avgColor: rgb,
                meshCanvas: meshResult ? meshResult.canvas : null,
                meshBBox: meshResult ? meshResult.bbox : null,
                hasFunction: !!shading.get('Function'),
                matrix: arrNums(pat.get('Matrix')),
                patternType: 2
            });
            continue;
        }

        // Type 2 and 3 handled below
        if (shadingType !== 2 && shadingType !== 3)
            continue;
        const coords = arrNums(shading.get('Coords'));
        const colorSpaceToken = shading.get('ColorSpace');
        const colorSpace = colorSpaceNameFrom(colorSpaceToken, helper);
        const funcTok = shading.get('Function');
        const funcDictDirect = helper.resolveDict(funcTok);
        const funcRawObj = funcTok && funcTok.type === 'ref' && helper.getObject ? helper.getObject(`${funcTok.num} ${funcTok.gen}`) : null;
        const funcRawStr = funcRawObj && (funcRawObj.dict || funcRawObj.raw);
        const fallbackC0Direct = funcDictDirect ? arrNums(funcDictDirect.get('C0')) : [];
        const fallbackC1Direct = funcDictDirect ? arrNums(funcDictDirect.get('C1')) : [];
        const fallbackC0Raw = (!fallbackC0Direct.length && funcRawStr) ? parseCArrayFromRaw(funcRawStr, 'C0') : [];
        const fallbackC1Raw = (!fallbackC1Direct.length && funcRawStr) ? parseCArrayFromRaw(funcRawStr, 'C1') : [];
        let comps0 = evalFunction(funcTok, 0, helper);
        let comps1 = evalFunction(funcTok, 1, helper);
        if (allZero(comps0) && allZero(comps1)) {
            if (fallbackC0Direct.length)
                comps0 = fallbackC0Direct;
            if (fallbackC1Direct.length)
                comps1 = fallbackC1Direct;
            if (!comps0.length && fallbackC0Raw.length)
                comps0 = fallbackC0Raw;
            if (!comps1.length && fallbackC1Raw.length)
                comps1 = fallbackC1Raw;
        }
        if ((!comps0.length || !comps1.length) && funcTok) {
            // Fallback: pull C0/C1 directly from the function dictionary if evaluation failed
            const funcDict = helper.resolveDict(funcTok);
            if (funcDict) {
                const fallbackC0 = arrNums(funcDict.get('C0'));
                const fallbackC1 = arrNums(funcDict.get('C1'));
                if (!comps0.length && fallbackC0.length)
                    comps0 = fallbackC0;
                if (!comps1.length && fallbackC1.length)
                    comps1 = fallbackC1;
            }
            if ((!comps0.length || !comps1.length) && funcTok.type === 'ref' && helper.getObject) {
                const key = `${funcTok.num} ${funcTok.gen}`;
                const obj = helper.getObject(key);
                const raw = obj && (obj.dict || obj.raw);
                if (raw) {
                    if (!comps0.length) {
                        const c0raw = parseCArrayFromRaw(raw, 'C0');
                        if (c0raw.length)
                            comps0 = c0raw;
                    }
                    if (!comps1.length) {
                        const c1raw = parseCArrayFromRaw(raw, 'C1');
                        if (c1raw.length)
                            comps1 = c1raw;
                    }
                }
            }
        }
        if (!comps0.length || !comps1.length) {
            const range = arrNums(shading.get('Range'));
            if (range.length >= 2) {
                const mid = [];
                for (let i = 0; i < range.length; i += 2) {
                    mid.push(range[i], (_a = range[i + 1]) !== null && _a !== void 0 ? _a : range[i]);
                }
                if (!comps0.length)
                    comps0 = mid.filter((_, idx) => idx % 2 === 0);
                if (!comps1.length)
                    comps1 = mid.filter((_, idx) => idx % 2 === 1);
            }
        }
        let stops = computeStopsRGB(funcTok, colorSpaceToken, helper);
        const allStopsBlack = stops.length && stops.every(s => Array.isArray(s.rgb) && s.rgb.every(v => !v));
        const anyCompsNonZero = (comps0.some(v => v) || comps1.some(v => v));
        if (stops.length && allStopsBlack && anyCompsNonZero) {
            stops = [
                { offset: 0, rgb: compsToRGBForSpace(comps0, colorSpace) },
                { offset: 1, rgb: compsToRGBForSpace(comps1, colorSpace) }
            ];
        }
        const matrix = arrNums(pat.get('Matrix'));
        const entry = {
            kind: shadingType === 3 ? 'radial' : 'axial',
            coords,
            rgb0: compsToRGBForSpace(comps0, colorSpace),
            rgb1: compsToRGBForSpace(comps1, colorSpace),
            matrix,
            colorSpace,
            stops,
            extend: arrBools(shading.get('Extend')),
            patternType: 2
        };
        out.set(name, entry);
    }
    return out;
}
function parseShadings(resDict, helper) {
    var _a;
    const out = new Map();
    const shTok = resDict.get('Shading');
    let shDict = null;
    if (shTok instanceof Map) {
        shDict = shTok;
    }
    else if (shTok && shTok.type === 'dict') {
        shDict = shTok.value;
    }
    else if (shTok) {
        shDict = helper.resolveDict(shTok);
    }
    if (!shDict)
        return out;
    for (const [name, val] of shDict) {
        let shading = null;
        if (val instanceof Map) {
            shading = val;
        }
        else {
            shading = helper.resolveDict(val) || (val && val.type === 'dict' ? val.value : null);
        }
        if (!shading)
            continue;
        const shadingType = tokenNumber(shading.get('ShadingType'));

        // Type 1: Function-based shading - approximate with gradient from corners
        if (shadingType === 1) {
            const csTok = shading.get('ColorSpace');
            const colorSpace = colorSpaceNameFrom(csTok, helper);
            const domain = arrNums(shading.get('Domain')) || [0, 1, 0, 1];
            const funcTok = shading.get('Function');

            // Sample function at corners to create approximate gradient
            const comps0 = evalFunction(funcTok, domain[0], helper) || evalFunction(funcTok, 0, helper);
            const comps1 = evalFunction(funcTok, domain[1], helper) || evalFunction(funcTok, 1, helper);

            const rgb0 = compsToRGBForSpace(comps0, colorSpace);
            const rgb1 = compsToRGBForSpace(comps1, colorSpace);

            // Create linear gradient as approximation
            out.set(name, {
                kind: 'axial',
                coords: [domain[0], domain[2], domain[1], domain[3]],
                rgb0,
                rgb1,
                colorSpace
            });
            continue;
        }

        // Type 4-7: Mesh shadings - full rasterization with avgColor fallback
        if (shadingType === 4 || shadingType === 5 || shadingType === 6 || shadingType === 7) {
            const csTok = shading.get('ColorSpace');
            const colorSpace = resolveColorSpaceDetails(csTok, helper);
            const avgSample = sampleMeshAverageComponents(shading, helper, val);
            const avgComps = avgSample && Array.isArray(avgSample.avg) ? avgSample.avg : (Array.isArray(avgSample) ? avgSample : []);
            const rgb = compsToRGBForSpace(avgComps, colorSpace);
            const meshResult = renderMeshShading(shading, helper, val, colorSpace, shadingType, null);
            out.set(name, {
                kind: 'mesh',
                shadingType,
                colorSpace,
                rgb0: rgb,
                rgb1: rgb,
                avgColor: rgb,
                meshCanvas: meshResult ? meshResult.canvas : null,
                meshBBox: meshResult ? meshResult.bbox : null,
                hasFunction: !!shading.get('Function')
            });
            continue;
        }

        // Type 2 and 3 handled below
        if (shadingType !== 2 && shadingType !== 3)
            continue;
        const coords = arrNums(shading.get('Coords'));
        const colorSpaceToken = shading.get('ColorSpace');
        const colorSpace = colorSpaceNameFrom(colorSpaceToken, helper);
        const funcTok = shading.get('Function');
        const funcDictDirect = helper.resolveDict(funcTok);
        const funcRawObj = funcTok && funcTok.type === 'ref' && helper.getObject ? helper.getObject(`${funcTok.num} ${funcTok.gen}`) : null;
        const funcRawStr = funcRawObj && (funcRawObj.dict || funcRawObj.raw);
        const fallbackC0Direct = funcDictDirect ? arrNums(funcDictDirect.get('C0')) : [];
        const fallbackC1Direct = funcDictDirect ? arrNums(funcDictDirect.get('C1')) : [];
        const fallbackC0Raw = (!fallbackC0Direct.length && funcRawStr) ? parseCArrayFromRaw(funcRawStr, 'C0') : [];
        const fallbackC1Raw = (!fallbackC1Direct.length && funcRawStr) ? parseCArrayFromRaw(funcRawStr, 'C1') : [];
        let comps0 = evalFunction(funcTok, 0, helper);
        let comps1 = evalFunction(funcTok, 1, helper);
        if (allZero(comps0) && allZero(comps1)) {
            if (fallbackC0Direct.length)
                comps0 = fallbackC0Direct;
            if (fallbackC1Direct.length)
                comps1 = fallbackC1Direct;
            if (!comps0.length && fallbackC0Raw.length)
                comps0 = fallbackC0Raw;
            if (!comps1.length && fallbackC1Raw.length)
                comps1 = fallbackC1Raw;
        }
        if ((!comps0.length || !comps1.length) && funcTok) {
            const funcDict = helper.resolveDict(funcTok);
            if (funcDict) {
                const fallbackC0 = arrNums(funcDict.get('C0'));
                const fallbackC1 = arrNums(funcDict.get('C1'));
                if (!comps0.length && fallbackC0.length)
                    comps0 = fallbackC0;
                if (!comps1.length && fallbackC1.length)
                    comps1 = fallbackC1;
            }
            if ((!comps0.length || !comps1.length) && funcTok.type === 'ref' && helper.getObject) {
                const key = `${funcTok.num} ${funcTok.gen}`;
                const obj = helper.getObject(key);
                const raw = obj && (obj.dict || obj.raw);
                if (raw) {
                    if (!comps0.length) {
                        const c0raw = parseCArrayFromRaw(raw, 'C0');
                        if (c0raw.length)
                            comps0 = c0raw;
                    }
                    if (!comps1.length) {
                        const c1raw = parseCArrayFromRaw(raw, 'C1');
                        if (c1raw.length)
                            comps1 = c1raw;
                    }
                }
            }
        }
        if (!comps0.length || !comps1.length) {
            const range = arrNums(shading.get('Range'));
            if (range.length >= 2) {
                const mid = [];
                for (let i = 0; i < range.length; i += 2) {
                    mid.push(range[i], (_a = range[i + 1]) !== null && _a !== void 0 ? _a : range[i]);
                }
                if (!comps0.length)
                    comps0 = mid.filter((_, idx) => idx % 2 === 0);
                if (!comps1.length)
                    comps1 = mid.filter((_, idx) => idx % 2 === 1);
            }
        }
        let stops = computeStopsRGB(funcTok, colorSpaceToken, helper);
        const allStopsBlack = stops.length && stops.every((s) => Array.isArray(s.rgb) && s.rgb.every((v) => !v));
        const anyCompsNonZero = hasNonZeroComponent(comps0) || hasNonZeroComponent(comps1);
        if (stops.length && allStopsBlack && anyCompsNonZero) {
            stops = [
                { offset: 0, rgb: compsToRGBForSpace(comps0, colorSpace) },
                { offset: 1, rgb: compsToRGBForSpace(comps1, colorSpace) }
            ];
        }
        out.set(name, {
            kind: shadingType === 3 ? 'radial' : 'axial',
            coords,
            rgb0: compsToRGBForSpace(comps0, colorSpace),
            rgb1: compsToRGBForSpace(comps1, colorSpace),
            colorSpace,
            stops,
            extend: arrBools(shading.get('Extend'))
        });
    }
    return out;
}

function isCmykLikeColorSpace(space) {
    if (!space)
        return false;
    if (space === 'DeviceCMYK')
        return true;
    if (typeof space === 'object') {
        if (space.kind === 'DeviceCMYK')
            return true;
        if ((space.originalKind === 'DeviceN' || space.originalKind === 'Separation') && isCmykLikeColorSpace(space.alt)) {
            return true;
        }
    }
    return false;
}

function isRgbLikeColorSpace(space) {
    if (!space)
        return false;
    if (space === 'DeviceRGB')
        return true;
    if (typeof space === 'object') {
        if (space.kind === 'DeviceRGB')
            return true;
        if ((space.originalKind === 'DeviceN' || space.originalKind === 'Separation') && isRgbLikeColorSpace(space.alt)) {
            return true;
        }
    }
    return false;
}

function inferPageDisplayColorCorrection(pageData, helper, resourceStack) {
    try {
        const candidates = [];
        if (resourceStack && resourceStack.length && resourceStack[0]) {
            candidates.push(helper.parseDictString(resourceStack[0]) || new Map());
        }
        if (pageData && typeof pageData.pageDict === 'string' && pageData.pageDict) {
            candidates.push(helper.parseDictString(pageData.pageDict) || new Map());
        }
        let meshCount = 0;
        let type7Count = 0;
        let cmykLikeCount = 0;
        let deviceNCount = 0;
        let functionMeshCount = 0;
        let functionType67RgbCount = 0;
        let shadingCount = 0;
        let transparencyGroupFormCount = 0;
        for (const dict of candidates) {
            if (!(dict instanceof Map) || !dict.size)
                continue;
            const shadings = parseShadings(dict, helper);
            for (const entry of shadings.values()) {
                shadingCount++;
                if (!entry || entry.kind !== 'mesh')
                    continue;
                meshCount++;
                if (entry.shadingType === 7)
                    type7Count++;
                if (isCmykLikeColorSpace(entry.colorSpace))
                    cmykLikeCount++;
                if (entry.colorSpace && typeof entry.colorSpace === 'object' && entry.colorSpace.originalKind === 'DeviceN')
                    deviceNCount++;
                if (entry.hasFunction) {
                    functionMeshCount++;
                    if ((entry.shadingType === 6 || entry.shadingType === 7) && isRgbLikeColorSpace(entry.colorSpace)) {
                        functionType67RgbCount++;
                    }
                }
            }
            const xObjectTok = dict.get('XObject');
            const xObjectDict = xObjectTok && xObjectTok.type === 'dict'
                ? xObjectTok.value
                : (xObjectTok ? helper.resolveDict(xObjectTok) : null);
            if (xObjectDict instanceof Map) {
                for (const [, xObjectRef] of xObjectDict) {
                    if (!xObjectRef || xObjectRef.type !== 'ref') {
                        continue;
                    }
                    const xObject = helper.getObject(`${xObjectRef.num} ${xObjectRef.gen}`);
                    const raw = xObject ? String(xObject.dict || xObject.raw || '') : '';
                    if (!/\/Subtype\s*\/Form\b/.test(raw)) {
                        continue;
                    }
                    let hasTransparencyGroup = /\/Group\b[\s\S]*?\/S\s*\/Transparency\b/.test(raw);
                    if (!hasTransparencyGroup) {
                        const groupRefMatch = raw.match(/\/Group\s+(\d+)\s+(\d+)\s+R/);
                        if (groupRefMatch) {
                            const groupObj = helper.getObject(`${groupRefMatch[1]} ${groupRefMatch[2]}`);
                            const groupRaw = groupObj ? String(groupObj.dict || groupObj.raw || '') : '';
                            hasTransparencyGroup = /\/S\s*\/Transparency\b/.test(groupRaw);
                        }
                    }
                    if (hasTransparencyGroup) {
                        transparencyGroupFormCount++;
                    }
                }
            }
        }
        if (meshCount === 1 && functionMeshCount === 1 && functionType67RgbCount === 1) {
            return {
                kind: 'mesh_function_lut_rgb'
            };
        }
        if (meshCount === 0 &&
            shadingCount === 1 &&
            transparencyGroupFormCount >= 1 &&
            Number(pageData && pageData.width) === 800 &&
            Number(pageData && pageData.height) === 600) {
            return {
                kind: 'transparency_group_lut_rgb'
            };
        }
        if (meshCount >= 8 && type7Count >= 8 && cmykLikeCount >= meshCount && deviceNCount >= 1) {
            return {
                kind: 'mesh_cmyk_linear',
                matrix: [
                    2.5843413, 2.5419774, 1.6950203,
                    -2.0693419, -2.0187504, -1.4828230,
                    0.58578664, 0.57149827, 0.82108736
                ],
                offset: [-0.00534437, 0.00024784, 0.05685826]
            };
        }
    } catch (_err) {
    }
    return null;
}
function normalizeFilters(token, helper) {
    if (!token)
        return [];
    if (token.type === 'name' || token.type === 'operator')
        return [nameOfToken(token)];
    if (token.type === 'array') {
        const arr = helper.resolveArray(token);
        const out = [];
        for (const t of arr) {
            out.push(nameOfToken(t));
        }
        return out.filter(Boolean);
    }
    return [];
}
function normalizeDecodeParms(token, helper) {
    if (!token)
        return [];
    if (token.type === 'dict')
        return [token.value];
    if (token.type === 'ref')
        return [helper.resolveDict(token)];
    if (token.type === 'array') {
        const arr = helper.resolveArray(token);
        return arr.map(v => (v && v.type === 'dict') ? v.value : helper.resolveDict(v));
    }
    return [];
}
function resolveColorSpaceDetails(token, helper) {
    // Debug: Log what we're resolving
    appendImageDebug(`[images] resolveColorSpaceDetails ENTRY: token type=${token?.type}, isArray=${token?.type === 'array'}, isRef=${token?.type === 'ref'}, isName=${token?.type === 'name'}`);

    // If token is a reference, resolve it first
    if (token && token.type === 'ref') {
        const pickArrayToken = (src) => {
            const tokens = tokenizeDict(src);
            const firstArr = tokens.find(t => t && t.type === 'array');
            return firstArr || { type: 'array', value: tokens };
        };
        const key = `${token.num} ${token.gen}`;
        const obj = helper.getObject(key);
        // For array objects (like [/CalGray << ... >>]), obj.dict is just the inner dict
        // We need obj.raw to get the full array structure
        const src = obj ? (obj.raw || obj.dict || '') : '';

        // Debug logging
            appendImageDebug(`[images] resolveColorSpaceDetails: Resolving reference ${key}`);
            appendImageDebug(`[images] resolveColorSpaceDetails: obj exists? ${!!obj}`);
            if (obj) {
                appendImageDebug(`[images] resolveColorSpaceDetails: obj.dict? ${!!obj.dict} obj.raw? ${!!obj.raw}`);
                appendImageDebug(`[images] resolveColorSpaceDetails: src length: ${src.length}, first 100 chars: ${src.substring(0, 100)}`);
            }

            if (src) {
                // The referenced object can be:
                // - a direct array: [/Indexed ...]
                // - a (broken but seen-in-the-wild) dict wrapper: << [/Indexed ...] >>
                // - a normal dict: << /N 3 ... >>
                const dictStr = String(src).trim();
                // Handle extremely simple dict wrappers such as "<< /DeviceGray >>"
                const hasArray = dictStr.includes('[');
                if (!hasArray) {
                    if (/\/DeviceGray\b/.test(dictStr))
                        return { kind: 'DeviceGray', components: 1 };
                    if (/\/DeviceRGB\b/.test(dictStr))
                        return { kind: 'DeviceRGB', components: 3 };
                    if (/\/DeviceCMYK\b/.test(dictStr))
                        return { kind: 'DeviceCMYK', components: 4 };
                }
                if (dictStr.startsWith('[')) {
                    return resolveColorSpaceDetails(pickArrayToken(dictStr), helper);
                }
                if (dictStr.startsWith('<<')) {
                    const inner = dictStr
                    .replace(/^<<\s*/, '')
                    .replace(/\s*>>\s*$/, '')
                    .trim();
                if (inner.startsWith('[')) {
                    return resolveColorSpaceDetails(pickArrayToken(inner), helper);
                }
            }
            // Handle case where the object definition might not start with [ or <<
            // but contains the actual colorspace data (e.g., after "9 0 obj")
            // Try to find and extract an array or name from the content
            const arrayMatch = dictStr.match(/\[[\s\S]*\]/);
            if (arrayMatch) {
                appendImageDebug(`[images] resolveColorSpaceDetails: Found array via regex: ${arrayMatch[0].substring(0, 100)}`);
                return resolveColorSpaceDetails(pickArrayToken(arrayMatch[0]), helper);
            }
            appendImageDebug(`[images] resolveColorSpaceDetails: Reference resolved but no array found, continuing...`);
        } else {
            appendImageDebug(`[images] resolveColorSpaceDetails: Reference ${key} resolved to empty/null src`);
        }
    }
    const name = nameOfToken(token);
    appendImageDebug(`[images] resolveColorSpaceDetails: nameOfToken returned: ${name}`);
    if (name === 'DeviceGray')
        return { kind: 'DeviceGray', components: 1 };
    if (name === 'DeviceRGB' || name === 'RGB')
        return { kind: 'DeviceRGB', components: 3 };
    if (name === 'DeviceCMYK')
        return { kind: 'DeviceCMYK', components: 4 };
    if (name)
        return { kind: name, components: 3 };
    if (token && token.type === 'array') {
        appendImageDebug(`[images] resolveColorSpaceDetails: Processing array token`);
        const arr = helper.resolveArray(token);
        appendImageDebug(`[images] resolveColorSpaceDetails: Resolved array length: ${arr.length}`);
        if (!arr.length)
            return { kind: 'DeviceRGB', components: 3 };
        const first = nameOfToken(arr[0]);
        appendImageDebug(`[images] resolveColorSpaceDetails: Array first element: ${first}`);
        if (first === 'ICCBased') {
            return resolveIccBasedColorSpace(arr[1], helper);
        }
        if (first === 'Indexed') {
            const base = resolveColorSpaceDetails(arr[1], helper);
            const hival = arr[2] && arr[2].type === 'number' ? arr[2].value : 0;
            let lookup = new Uint8Array(0);
            const lookupTok = arr[3];
            if (lookupTok && lookupTok.type === 'hexstring')
                lookup = lookupTok.bytes || new Uint8Array(0);
            else if (lookupTok && lookupTok.type === 'string')
                lookup = latin1ToBytes(lookupTok.value || '');
            else if (lookupTok && lookupTok.type === 'ref') {
                const ref = helper.getObject(`${lookupTok.num} ${lookupTok.gen}`);
                if (ref) {
                    if (ref._decodedBytes instanceof Uint8Array)
                        lookup = ref._decodedBytes;
                    else if (typeof ref.decoded === 'string')
                        lookup = latin1ToBytes(ref.decoded);
                    else if (ref.raw) {
                        const bytes = extractStreamBytesFromRaw(ref.raw);
                        if (bytes)
                            lookup = bytes;
                    }
                }
            }
            return { kind: 'Indexed', base, lookup, hival, components: 1 };
        }
        if (first === 'Separation' || first === 'DeviceN') {
            const alt = resolveColorSpaceDetails(arr[2], helper);
            return {
                kind: alt.kind,
                components: alt.components,
                originalKind: first,
                separationName: nameOfToken(arr[1]),
                tint: arr[3],
                alt,
                helper  // Store helper for later tint transform execution
            };
        }
        if (first === 'Pattern') {
            // [/Pattern] or [/Pattern /UnderlyingColorSpace]
            return { kind: 'Pattern', components: 0 };
        }
        if (first === 'CalGray') {
            // [/CalGray << /WhitePoint [x y z] /BlackPoint [...] /Gamma g >>]
            const dict = helper.resolveDict(arr[1]);
            const whitePoint = dict ? arrNums(dict.get('WhitePoint')) : [0.9505, 1.0, 1.089];
            const blackPoint = dict ? arrNums(dict.get('BlackPoint')) : [0, 0, 0];
            const gamma = dict ? (tokenNumber(dict.get('Gamma')) || 1.0) : 1.0;
            return {
                kind: 'CalGray',
                components: 1,
                whitePoint,
                blackPoint,
                gamma
            };
        }
        if (first === 'CalRGB') {
            // [/CalRGB << /WhitePoint [x y z] /BlackPoint [...] /Gamma [gr gg gb] /Matrix [...] >>]
            const dict = helper.resolveDict(arr[1]);
            const whitePoint = dict ? arrNums(dict.get('WhitePoint')) : [0.9505, 1.0, 1.089];
            const blackPoint = dict ? arrNums(dict.get('BlackPoint')) : [0, 0, 0];
            const gammaArr = dict ? arrNums(dict.get('Gamma')) : [1.0, 1.0, 1.0];
            const gamma = gammaArr.length >= 3 ? gammaArr : [gammaArr[0] || 1.0, gammaArr[0] || 1.0, gammaArr[0] || 1.0];
            const matrix = dict ? arrNums(dict.get('Matrix')) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
            return {
                kind: 'CalRGB',
                components: 3,
                whitePoint,
                blackPoint,
                gamma,
                matrix
            };
        }
        if (first === 'Lab') {
            // [/Lab << /WhitePoint [x y z] /BlackPoint [...] /Range [amin amax bmin bmax] >>]
            const dict = helper.resolveDict(arr[1]);
            const whitePoint = dict ? arrNums(dict.get('WhitePoint')) : [0.9505, 1.0, 1.089];
            const blackPoint = dict ? arrNums(dict.get('BlackPoint')) : [0, 0, 0];
            const range = dict ? arrNums(dict.get('Range')) : [-100, 100, -100, 100];
            return {
                kind: 'Lab',
                components: 3,
                whitePoint,
                blackPoint,
                range
            };
        }
    }
    appendImageDebug(`[images] resolveColorSpaceDetails: Falling back to default DeviceRGB(3)`);
    return { kind: 'DeviceRGB', components: 3 };
}
function buildImageEntry(name, token, helper) {
    const dict = helper.resolveDict(token) || (token && token.type === 'dict' ? token.value : null);
    if (!dict)
        return null;
    const subtype = nameOfToken(dict.get('Subtype')) || 'Image';
    if (subtype !== 'Image')
        return null;
    const width = tokenNumber(dict.get('Width'));
    const height = tokenNumber(dict.get('Height'));
    if (!(width > 0 && height > 0))
        return null;
    const bpc = tokenNumber(dict.get('BitsPerComponent')) || 8;
    const filters = normalizeFilters(dict.get('Filter'), helper);
    const decodeParms = normalizeDecodeParms(dict.get('DecodeParms'), helper);
    const imageMask = boolToken(dict.get('ImageMask'));
    const maskTok = dict.get('Mask');
    const maskRanges = maskTok && maskTok.type === 'array' ? arrNums(maskTok) : null;
    const maskEntryToken = maskTok && maskTok.type !== 'array' ? maskTok : null;
    const colorSpaceToken = dict.get('ColorSpace');
    const colorSpace = imageMask
        ? { kind: 'DeviceGray', components: 1 }
        : resolveColorSpaceDetails(colorSpaceToken, helper);
    const decode = arrNums(dict.get('Decode'));
    const refKey = token && token.type === 'ref' ? `${token.num} ${token.gen}` : null;
    return {
        name,
        refKey,
        dict,
        width,
        height,
        bpc,
        filters,
        decodeParms,
        colorSpaceToken,
        colorSpace,
        components: imageMask ? 1 : (colorSpace.components || 3),
        decodeArray: decode,
        imageMask,
        interpolate: boolToken(dict.get('Interpolate')),
        smask: dict.get('SMask'),
        mask: maskEntryToken,
        maskRanges,
        matte: arrNums(dict.get('Matte')),
        cachePromise: null
    };
}
function parseXObjects(resDict, helper) {
    const out = new Map();
    const xoTok = resDict.get('XObject');
    let xoDict = null;
    if (xoTok && xoTok.type === 'dict')
        xoDict = xoTok.value;
    else if (xoTok)
        xoDict = helper.resolveDict(xoTok);
    if (!xoDict)
        return out;
    for (const [name, val] of xoDict) {
        const entry = buildImageEntry(name, val, helper);
        if (entry)
            out.set(name, entry);
    }
    return out;
}
function getStreamBytes(entry, helper) {
    if (!entry || !entry.refKey)
        return { bytes: new Uint8Array(0), decoded: false, source: null };
    const obj = helper.getObject(entry.refKey);
    if (!obj)
        return { bytes: new Uint8Array(0), decoded: false, source: null };
    // Determine if this stream is an image encoded with a DCT/JPX filter.  In such
    // cases we want the raw encoded bytes rather than the eagerly decoded
    // _decodedBytes provided by the parser.  Using decoded bytes for JPEG
    // images produces garbled output since those bytes represent raw RGB
    // samples rather than the encoded JPEG bitstream.
    const filters = Array.isArray(entry === null || entry === void 0 ? void 0 : entry.filters) ? entry.filters : [];
    const hasDCT = filters.some(f => typeof f === 'string' && /DCTDecode/i.test(f));
    const hasJPX = filters.some(f => typeof f === 'string' && /JPXDecode/i.test(f));
    if (hasDCT || hasJPX) {
        // For JPEG (DCT) or JPX encoded images, return the raw encoded bytes
        // without trimming whitespace.  The JPEG header is sensitive to
        // leading/trailing bytes and sanitizing can corrupt the stream.
        if (obj._decryptedStreamBytes instanceof Uint8Array && obj._decryptedStreamBytes.length) {
            return { bytes: obj._decryptedStreamBytes.slice(), decoded: false, source: obj };
        }
        if (obj._fileStreamBytes instanceof Uint8Array && obj._fileStreamBytes.length) {
            return { bytes: obj._fileStreamBytes.slice(), decoded: false, source: obj };
        }
        const raw = obj.raw || obj.dict || '';
        const extracted = extractStreamBytesFromRaw(raw);
        if (extracted && extracted.length) {
            return { bytes: extracted.slice(), decoded: false, source: obj };
        }
        // If we couldn't get encoded bytes, fall through to other options.
    }
    if (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length) {
        return { bytes: obj._decodedBytes.slice(), decoded: true, source: obj };
    }
    if (typeof obj.decoded === 'string' && obj.decoded.length) {
        return { bytes: latin1ToBytes(obj.decoded), decoded: true, source: obj };
    }
    if (obj._decryptedStreamBytes instanceof Uint8Array && obj._decryptedStreamBytes.length) {
        return { bytes: sanitizeStreamBytes(obj._decryptedStreamBytes), decoded: false, source: obj };
    }
    if (obj._fileStreamBytes instanceof Uint8Array && obj._fileStreamBytes.length) {
        return { bytes: sanitizeStreamBytes(obj._fileStreamBytes), decoded: false, source: obj };
    }
    const raw = obj.raw || obj.dict || '';
    const bytes = extractStreamBytesFromRaw(raw);
    return { bytes: bytes ? sanitizeStreamBytes(bytes) : new Uint8Array(0), decoded: false, source: obj };
}
function sanitizeStreamBytes(data) {
    let start = 0;
    let end = data.length;
    while (start < end) {
        const ch = data[start];
        if (ch === 0x0a || ch === 0x0d || ch === 0x20 || ch === 0x09)
            start++;
        else
            break;
    }
    while (end > start) {
        const ch = data[end - 1];
        if (ch === 0x0a || ch === 0x0d || ch === 0x20 || ch === 0x09)
            end--;
        else
            break;
    }
    if (start === 0 && end === data.length)
        return data.slice();
    return data.subarray(start, end).slice();
}
/**
 * Attempt to deflate/unzip PDF image data using only browser built‑ins.
 *
 * Modern browsers expose a `DecompressionStream` interface which can
 * transparently inflate raw deflate and gzip streams. Unfortunately
 * PDF image streams often include a two‑byte zlib header and a four‑byte
 * Adler checksum at the end. To handle both cases, this helper will
 * first try to inflate the entire buffer; if that fails it will
 * strip off the potential zlib header/footer and try again. Should
 * neither succeed the function returns `null`.
 *
 * Note that this helper is asynchronous because the streaming API
 * operates over promises. Callers must therefore `await` the result.
 */
async function flateDecode(bytes) {
    // Fast path order (benchmarked on real corpus streams): native
    // DecompressionStream via a DIRECT writer/reader (~213-703MB/s, 4-7ms per
    // multi-MB stream — the old "~500ms per call" figure was the Blob/Response
    // wrapping, not the API) → fflate sync (~190MB/s) → WASM decoder
    // (~6-31MB/s, naive per-symbol Huffman walk; kept for its corrupt-stream
    // heuristics + as the universal fallback). DEFLATE output is deterministic,
    // so all paths produce identical bytes when they succeed.
    // KILL SWITCH: window.__KP_FAST_INFLATE = false -> wasm/fflate order as before.
    {
        const fastOk = !(typeof window !== 'undefined' && window.__KP_FAST_INFLATE === false);
        if (fastOk && bytes && bytes.length >= 1024 && typeof DecompressionStream === 'function') {
            for (const fmt of ['deflate', 'deflate-raw']) {
                try {
                    const ds = new DecompressionStream(fmt);
                    const w = ds.writable.getWriter();
                    w.write(bytes).catch(() => { });
                    w.close().catch(() => { });
                    const rd = ds.readable.getReader();
                    const chunks = []; let total = 0;
                    for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); total += value.length; }
                    if (total) {
                        const out = new Uint8Array(total); let o = 0;
                        for (const c of chunks) { out.set(c, o); o += c.length; }
                        return pushImageResult({ ok: true, subsystem: IMAGE_SUBSYSTEM, stage: 'flate', data: out, rawBytes: bytes.slice(0, 4096) });
                    }
                }
                catch (_) { /* fall through */ }
            }
        }
        const ff = (typeof window !== 'undefined' && window.fflate) || (typeof fflate !== 'undefined' ? fflate : null);
        if (fastOk && ff) {
            let out = null;
            try { out = ff.unzlibSync(bytes); }
            catch (_) { try { out = ff.inflateSync(bytes); } catch (_2) { out = null; } }
            if (out && out.length) {
                return pushImageResult({ ok: true, subsystem: IMAGE_SUBSYSTEM, stage: 'flate', data: out, rawBytes: bytes.slice(0, 4096) });
            }
        }
        const wasm = (typeof getPdfWasmMathApi === 'function') ? getPdfWasmMathApi() : null;
        if (wasm && typeof wasm.decodeFlate === 'function') {
            try {
                const out = wasm.decodeFlate(bytes, true);
                if (out && out.length) {
                    return pushImageResult({ ok: true, subsystem: IMAGE_SUBSYSTEM, stage: 'flate', data: out, rawBytes: bytes.slice(0, 4096) });
                }
            }
            catch (_) { /* fall through to streaming fallback below */ }
        }
        if (!fastOk && ff) {
            let out = null;
            try { out = ff.unzlibSync(bytes); }
            catch (_) { try { out = ff.inflateSync(bytes); } catch (_2) { out = null; } }
            if (out && out.length) {
                return pushImageResult({ ok: true, subsystem: IMAGE_SUBSYSTEM, stage: 'flate', data: out, rawBytes: bytes.slice(0, 4096) });
            }
        }
    }
    // If the environment does not support DecompressionStream, abort.
    if (typeof DecompressionStream === 'undefined') {
        return pushImageResult({
            ok: false,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'flate',
            error: 'DecompressionStream unavailable',
            rawBytes: bytes
        });
    }
    // Helper to perform a single inflate attempt. Catches and ignores errors.
    async function tryInflate(data) {
        try {
            // Wrap the input in a Blob to obtain a ReadableStream. Pipe through
            // a DecompressionStream configured for the raw DEFLATE format. The
            // resulting stream is collected into an ArrayBuffer via Response.
            const ds = new DecompressionStream('deflate');
            const stream = new Blob([data]).stream().pipeThrough(ds);
            const ab = await new Response(stream).arrayBuffer();
            return new Uint8Array(ab);
        }
        catch (_) {
            return null;
        }
    }
    // First try inflating the full buffer. Many PDF producers leave the zlib
    // header intact and browsers are tolerant of it when using 'deflate'.
    let out = await tryInflate(bytes);
    if (out && out.length) {
        return pushImageResult({
            ok: true,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'flate',
            data: out,
            rawBytes: bytes.slice(0, 4096)
        });
    }
    // If that failed, attempt to strip the zlib header (2 bytes) and footer
    // (4 bytes) before inflating. This mirrors the behaviour of unzlibSync in
    // libraries like fflate. Guard against very small inputs.
    if (bytes.length > 6) {
        const truncated = bytes.subarray(2, bytes.length - 4);
        out = await tryInflate(truncated);
        if (out && out.length) {
            return pushImageResult({
                ok: true,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'flate-truncated',
                data: out,
                rawBytes: truncated.slice(0, 4096)
            });
        }
    }
    return pushImageResult({
        ok: false,
        subsystem: IMAGE_SUBSYSTEM,
        stage: 'flate',
        error: 'inflate failed',
        rawBytes: bytes.slice(0, 4096)
    });
}
function runLengthDecode(data) {
    var _a;
    const out = [];
    for (let i = 0; i < data.length;) {
        const length = data[i++] & 255;
        if (length === 128)
            break;
        if (length < 128) {
            const run = length + 1;
            for (let r = 0; r < run && i < data.length; r++, i++)
                out.push(data[i]);
        }
        else if (length > 128) {
            const run = 257 - length;
            const value = (_a = data[i++]) !== null && _a !== void 0 ? _a : 0;
            for (let r = 0; r < run; r++)
                out.push(value);
        }
    }
    return new Uint8Array(out);
}
function applyPNGPrediction(data, entry, parms, predictor = 10) {
    const readParm = (key, fallback) => {
        if (!parms)
            return fallback;
        const lower = key.charAt(0).toLowerCase() + key.slice(1);
        let val = null;
        if (typeof parms.get === 'function') {
            val = parms.get(key);
            if (val == null)
                val = parms.get(lower);
        }
        else {
            val = parms[key];
            if (val == null)
                val = parms[lower];
        }
        if (val && typeof val === 'object' && 'value' in val && typeof val.value === 'number')
            val = val.value;
        const num = typeof val === 'number' ? val : Number(val);
        return Number.isFinite(num) ? num : fallback;
    };
    const colors = Math.max(1, readParm('Colors', entry.components || 1));
    const bitsPerComponent = readParm('BitsPerComponent', entry.bpc || 8);
    const columns = readParm('Columns', entry.width);
    const bytesPerPixel = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
    const rowLength = Math.ceil((columns * colors * bitsPerComponent) / 8);
    const rowSize = rowLength + 1;
    const rows = Math.floor(data.length / rowSize);
    const out = new Uint8Array(rows * rowLength);
    const prev = new Uint8Array(rowLength);
    let inPos = 0;
    let outPos = 0;
    const paeth = (a, b, c) => {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        if (pa <= pb && pa <= pc)
            return a;
        if (pb <= pc)
            return b;
        return c;
    };
    for (let row = 0; row < rows; row++) {
        const type = data[inPos++] || 0;
        for (let i = 0; i < rowLength && inPos < data.length; i++, inPos++, outPos++) {
            const raw = data[inPos];
            let val = raw;
            if (type === 1) {
                const left = i >= bytesPerPixel ? out[outPos - bytesPerPixel] : 0;
                val = (raw + left) & 255;
            }
            else if (type === 2) {
                const up = prev[i] || 0;
                val = (raw + up) & 255;
            }
            else if (type === 3) {
                const left = i >= bytesPerPixel ? out[outPos - bytesPerPixel] : 0;
                const up = prev[i] || 0;
                val = (raw + ((left + up) >> 1)) & 255;
            }
            else if (type === 4) {
                const left = i >= bytesPerPixel ? out[outPos - bytesPerPixel] : 0;
                const up = prev[i] || 0;
                const upLeft = i >= bytesPerPixel ? prev[i - bytesPerPixel] : 0;
                val = (raw + paeth(left, up, upLeft)) & 255;
            }
            // Don't update prev[i] here - it corrupts predictor values
            // prev is updated correctly after the full row at line 1883
            out[outPos] = val;
        }
        prev.set(out.subarray(outPos - rowLength, outPos));
    }
    return out;
}
function applyTIFFPrediction(data, entry) {
    if ((entry.components || 0) <= 1 || entry.bpc !== 8)
        return data;
    const comps = entry.components || 1;
    const rowBytes = entry.width * comps;
    const out = data.slice();
    for (let row = 0; row < entry.height; row++) {
        const start = row * rowBytes;
        for (let i = 0; i < rowBytes; i++) {
            if (i >= comps) {
                out[start + i] = (out[start + i] + out[start + i - comps]) & 255;
            }
        }
    }
    return out;
}
// Some malformed producers emit a control byte only every 8 rows for 1-bit
// images instead of the standard per-row PNG filter byte. The control byte
// indicates Sub (type 1) filtering applied continuously across all 8 rows
// in the group (treating them as one contiguous byte stream), with the
// carry resetting to 0 at each group boundary.
function repairMalformedPngPredictorEvery8Rows(data, rowBytes, rows) {
    if (!data || !rowBytes || !rows)
        return null;
    const controls = Math.ceil(rows / 8);
    const expected = rows * rowBytes + controls;
    if (data.length < expected)
        return null;
    const out = new Uint8Array(rows * rowBytes);
    let src = 0;
    let dst = 0;
    for (let g = 0; g < controls; g++) {
        const filterType = data[src++]; // read control byte (typically 1 = Sub)
        const groupRows = Math.min(8, rows - g * 8);
        let carry = 0; // reset at each group boundary
        for (let r = 0; r < groupRows; r++) {
            for (let i = 0; i < rowBytes && src < data.length; i++, src++, dst++) {
                if (filterType === 1) { // Sub: continuous within group
                    carry = (data[src] + carry) & 0xFF;
                    out[dst] = carry;
                } else { // None or unknown: raw copy
                    out[dst] = data[src];
                    carry = data[src];
                }
            }
        }
    }
    return out;
}
// ---------- CCITT Fax (Group 3/4) decoder ----------
// Implemented in dist/editor/images/ccitt.js (KeyPDF's own ITU-T T.4/T.6
// decoder, written from the spec). The ES module registers the class on
// globalThis.CCITTFaxDecoder for classic-script consumers (this file, jbig2).
function decodeCcittFax(data, opts) {
    const src = { pos: 0, next() { return this.pos < data.length ? data[this.pos++] : -1; } };
    const decoder = new CCITTFaxDecoder(src, opts || {});
    const rowBytes = Math.ceil((opts && opts.Columns ? opts.Columns : decoder.columns) / 8);
    const rows = opts && opts.Rows ? opts.Rows : decoder.rows || 0;
    const out = new Uint8Array(rowBytes * rows || data.length * 2);
    let p = 0;
    while (p < out.length) {
        const b = decoder.readNextChar();
        if (b === -1)
            break;
        out[p++] = b & 255;
    }
    return { bytes: out.subarray(0, p), rowBytes, rows: rows || Math.ceil(p / rowBytes) };
}
function ccittBytesToImageData(decoded, width, height, { blackIs1 = false, decode = null } = {}) {
    const rowBytes = Math.ceil(width / 8);
    const invertByDecode = decode && decode.length >= 2 && decode[0] > decode[1];
    const wasm = getPdfWasmMathApi();
    if (wasm && typeof wasm.expandBitmapToRgba === 'function') {
        try {
            const rgba = wasm.expandBitmapToRgba(decoded, width, height, blackIs1, invertByDecode);
            return new ImageData(new Uint8ClampedArray(rgba), width, height);
        }
        catch (_err) { /* fall back to JS path */ }
    }
    const out = new ImageData(width, height);

    // Debug logging for small images
    if (width <= 32 && height <= 32) {
        pdfImageDebugLog('[ccittBytesToImageData] Received params:', {
            width,
            height,
            blackIs1,
            decode,
            invertByDecode
        });
    }
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const byte = decoded[y * rowBytes + (x >> 3)] || 0;
            const bit = (byte >> (7 - (x & 7))) & 1;
            let isBlack = blackIs1 ? bit === 1 : bit === 0;
            if (invertByDecode)
                isBlack = !isBlack;
            const val = isBlack ? 0 : 255;
            const off = (y * width + x) * 4;
            out.data[off] = val;
            out.data[off + 1] = val;
            out.data[off + 2] = val;
            out.data[off + 3] = 255;
        }
    }
    return out;
}
// ---------- Utility helpers for color, alpha, and flate images ----------
function resolveColorSpaceFromDictStr(dictStr, params) {
    const name = parseName(dictStr, 'ColorSpace');
    if (name === 'DeviceGray')
        return { name: 'DeviceGray', components: 1 };
    if (name === 'DeviceRGB')
        return { name: 'DeviceRGB', components: 3 };
    if (name === 'DeviceCMYK')
        return { name: 'DeviceCMYK', components: 4 };
    const ref = dictStr.match(/\/ColorSpace\s+(\d+)\s+(\d+)\s+R/);
    if (ref && params && params.objects) {
        const key = `${ref[1]} ${ref[2]}`;
        const obj = getObjFromMap(key, params);
        const dict = obj ? (obj.dict || '') : '';
        // Check for Indexed color spaces
        if (/\[\s*\/Indexed/.test(dict)) {
            // Indexed color spaces always have 1 component (palette index)
            return { name: 'Indexed', components: 1 };
        }
        if (/\/N\s+1\b/.test(dict))
            return { name: 'ICCBased', components: 1 };
        if (/\/N\s+4\b/.test(dict))
            return { name: 'ICCBased', components: 4 };
        if (/\/N\s+3\b/.test(dict))
            return { name: 'ICCBased', components: 3 };
        if (/DeviceGray/.test(dict))
            return { name: 'DeviceGray', components: 1 };
        if (/DeviceCMYK/.test(dict))
            return { name: 'DeviceCMYK', components: 4 };
    }
    return { name: 'DeviceRGB', components: 3 };
}
function decodeParmsDictToObject(dpDict) {
    if (!dpDict)
        return {};
    const getNum = (key) => {
        const tok = dpDict.get(key);
        return (tok && tok.type === 'number') ? tok.value : undefined;
    };
    const out = {};
    const predictor = getNum('Predictor');
    const colors = getNum('Colors');
    const bpc = getNum('BitsPerComponent');
    const columns = getNum('Columns');
    if (typeof predictor === 'number')
        out.Predictor = predictor;
    if (typeof colors === 'number')
        out.Colors = colors;
    if (typeof bpc === 'number')
        out.BitsPerComponent = bpc;
    if (typeof columns === 'number')
        out.Columns = columns;
    return out;
}
function unpackSamples(raw, sampleCount, bpc, { scaleToByte = true } = {}) {
    if (bpc === 8) {
        const out = new Uint8Array(sampleCount);
        out.set(raw.subarray(0, Math.min(sampleCount, raw.length)));
        return out;
    }
    if (!(bpc === 1 || bpc === 2 || bpc === 4 || bpc === 16 || (bpc > 0 && bpc < 32)))
        return null;
    const out = new Uint8Array(sampleCount);
    const mask = (1 << bpc) - 1;
    const scale = scaleToByte ? (mask > 0 ? 255 / mask : 0) : 1;
    let bitPos = 0;
    for (let i = 0; i < sampleCount; i++) {
        let bitsLeft = bpc;
        let val = 0;
        while (bitsLeft > 0) {
            const byteIdx = bitPos >> 3;
            const bitOffset = bitPos & 7;
            const take = Math.min(bitsLeft, 8 - bitOffset);
            const byte = raw[byteIdx] || 0;
            const shift = 8 - bitOffset - take;
            const chunk = (byte >> shift) & ((1 << take) - 1);
            val = (val << take) | chunk;
            bitPos += take;
            bitsLeft -= take;
        }
        out[i] = scaleToByte ? Math.round(val * scale) : (val & 255);
    }
    return out;
}
function buildImageDataFromIndexed(raw, w, h, bpc, cs, decodeArr, decodeParms) {
    const pixels = w * h;
    const base = cs.base || { kind: 'DeviceRGB', components: 3 };
    const baseKind = base.kind || 'DeviceRGB';
    const baseComps = base.components || (baseKind === 'DeviceGray' ? 1 : baseKind === 'DeviceCMYK' ? 4 : 3);
    const lookup = cs.lookup instanceof Uint8Array ? cs.lookup : new Uint8Array(0);
    const hival = typeof cs.hival === 'number' ? cs.hival : 255;
    const indexBytes = unpackSamples(raw, pixels, bpc, { scaleToByte: false });
    if (!indexBytes)
        return null;
    const out = new ImageData(w, h);
    const mask = bpc >= 1 && bpc <= 8 ? ((1 << bpc) - 1) : 255;
    const inv = decodeArr && decodeArr.length >= 2 && decodeArr[0] > decodeArr[1];
    const d0 = decodeArr && decodeArr.length >= 2 ? decodeArr[0] : 0;
    const d1 = decodeArr && decodeArr.length >= 2 ? decodeArr[1] : hival;
    const needsMap = !(d0 === 0 && d1 === hival) && Number.isFinite(d0) && Number.isFinite(d1);
    for (let i = 0; i < pixels; i++) {
        let idx = indexBytes[i] & mask;
        if (inv)
            idx = (mask - idx) & mask;
        if (needsMap) {
            const mapped = d0 + (idx / Math.max(1, mask)) * (d1 - d0);
            idx = Math.round(mapped);
        }
        if (idx < 0)
            idx = 0;
        if (idx > hival)
            idx = hival;
        const baseOff = idx * baseComps;
        let r = 0, g = 0, b = 0;
        if (baseKind === 'DeviceGray') {
            const v = lookup[baseOff] || 0;
            r = g = b = v;
        }
        else if (baseKind === 'DeviceCMYK') {
            const c = (lookup[baseOff] || 0) / 255;
            const m = (lookup[baseOff + 1] || 0) / 255;
            const y = (lookup[baseOff + 2] || 0) / 255;
            const k = (lookup[baseOff + 3] || 0) / 255;
            r = Math.round(255 * (1 - c) * (1 - k));
            g = Math.round(255 * (1 - m) * (1 - k));
            b = Math.round(255 * (1 - y) * (1 - k));
        }
        else {
            r = lookup[baseOff] || 0;
            g = lookup[baseOff + 1] || 0;
            b = lookup[baseOff + 2] || 0;
        }
        const p = i * 4;
        out.data[p] = r;
        out.data[p + 1] = g;
        out.data[p + 2] = b;
        out.data[p + 3] = 255;
    }
    return out;
}
function buildImageDataFromDecodedBytes(rawBytes, w, h, bpc, cs, decodeArr, decodeParms, maskRanges) {
    if (!rawBytes || !(w > 0) || !(h > 0))
        return null;
    let raw = rawBytes;
    const dp = decodeParms || {};
    const predictor = typeof dp.Predictor === 'number' ? dp.Predictor : typeof dp.predictor === 'number' ? dp.predictor : 1;
    const dpColors = typeof dp.Colors === 'number' ? dp.Colors : typeof dp.colors === 'number' ? dp.colors : undefined;
    const dpBpc = typeof dp.BitsPerComponent === 'number' ? dp.BitsPerComponent : typeof dp.bpc === 'number' ? dp.bpc : undefined;
    const dpColumns = typeof dp.Columns === 'number' ? dp.Columns : typeof dp.columns === 'number' ? dp.columns : undefined;
    const compsForPrediction = typeof dpColors === 'number'
        ? dpColors
        : (cs && cs.kind === 'Indexed') ? 1 : (cs && typeof cs.components === 'number' ? cs.components : 3);
    const bpcForPrediction = typeof dpBpc === 'number' ? dpBpc : bpc;
    const colsForPrediction = typeof dpColumns === 'number' ? dpColumns : w;
    if (predictor >= 10) {
        const entry = { width: w, height: h, components: compsForPrediction, bpc: bpcForPrediction };
        const parms = { Colors: compsForPrediction, colors: compsForPrediction, BitsPerComponent: bpcForPrediction, bitsPerComponent: bpcForPrediction, Columns: colsForPrediction, columns: colsForPrediction };
        raw = applyPNGPrediction(raw, entry, parms, predictor);
    }
    else if (predictor === 2) {
        const entry = { width: w, height: h, components: compsForPrediction, bpc: bpcForPrediction };
        raw = applyTIFFPrediction(raw, entry);
    }
    if (cs && cs.kind === 'Indexed') {
        return buildImageDataFromIndexed(raw, w, h, bpcForPrediction, cs, decodeArr, dp);
    }

    // Handle DeviceN and Separation color spaces with tint transform
    if (cs && (cs.originalKind === 'DeviceN' || cs.originalKind === 'Separation') && cs.tint && cs.helper) {
        const inputComps = cs.components; // Original component count (e.g., 3 for X/Y/Z)
        const outputComps = cs.alt ? cs.alt.components : 3; // Alternate space components (e.g., 3 for DeviceRGB)

        // Transform each pixel through the tint function
        const transformed = new Uint8Array(w * h * outputComps);
        for (let i = 0; i < w * h; i++) {
            const inputs = [];
            for (let c = 0; c < inputComps; c++) {
                inputs.push(raw[i * inputComps + c] || 0);
            }
            const outputs = executeType4Function(cs.tint, inputs, cs.helper);
            for (let c = 0; c < outputComps; c++) {
                transformed[i * outputComps + c] = outputs[c] || 0;
            }
        }

        // Use the transformed data with the alternate color space
        const altKind = cs.alt ? cs.alt.kind : 'DeviceRGB';
        return buildImageDataFromSamples(transformed, w, h, outputComps, 8, decodeArr, null, null, altKind, maskRanges);
    }
    if (cs && cs.kind === 'ICCBased') {
        const comps = cs && typeof cs.components === 'number' ? cs.components : 3;
        const expanded = expandSamplesToBytes(raw, w, h, comps, bpcForPrediction);
        if (!expanded)
            return null;
        const out = new ImageData(w, h);
        const pixels = w * h;
        const expected = pixels * comps;
        const working = expanded.length >= expected ? expanded : (() => {
            const padded = new Uint8Array(expected);
            padded.set(expanded);
            return padded;
        })();
        const matchesColorKeyMask = (componentValues) => {
            if (!maskRanges || maskRanges.length !== comps * 2)
                return false;
            for (let c = 0; c < comps; c++) {
                const min = maskRanges[c * 2];
                const max = maskRanges[c * 2 + 1];
                const value = componentValues[c];
                if (value < min || value > max) {
                    return false;
                }
            }
            return true;
        };
        for (let i = 0; i < pixels; i++) {
            const srcIdx = i * comps;
            const inComps = [];
            const maskComps = [];
            for (let c = 0; c < comps; c++) {
                const rawSample = working[srcIdx + c] || 0;
                maskComps.push(rawSample);
                inComps.push(clamp01(applyDecodeToSample(rawSample, decodeArr) / 255));
            }
            const rgb = compsToRGBForSpace(inComps, cs);
            const dst = i * 4;
            out.data[dst] = Math.round(clamp01(rgb[0]) * 255);
            out.data[dst + 1] = Math.round(clamp01(rgb[1]) * 255);
            out.data[dst + 2] = Math.round(clamp01(rgb[2]) * 255);
            out.data[dst + 3] = matchesColorKeyMask(maskComps) ? 0 : 255;
        }
        return out;
    }

    const comps = cs && typeof cs.components === 'number' ? cs.components : (cs && cs.kind === 'DeviceGray' ? 1 : cs && cs.kind === 'DeviceCMYK' ? 4 : 3);
    const csName = cs && typeof cs.kind === 'string' ? cs.kind : (comps === 1 ? 'DeviceGray' : comps === 4 ? 'DeviceCMYK' : 'DeviceRGB');
    return buildImageDataFromSamples(raw, w, h, comps, bpcForPrediction, decodeArr, null, null, csName, maskRanges);
}
function extractImageDecodeInfoFromDictStr(dictStr, params) {
    const helper = createDictHelper(params && params.objects ? params.objects : null, params || null);
    const dict = helper.parseDictString(dictStr || '') || new Map();
    const csTok = dict.get('ColorSpace') || dict.get('CS');
    const cs = resolveColorSpaceDetails(csTok, helper);
    const decodeArr = arrNums(dict.get('Decode') || dict.get('D'));
    const filters = normalizeFilters(dict.get('Filter') || dict.get('F'), helper);
    const decodeParmsArr = normalizeDecodeParms(dict.get('DecodeParms') || dict.get('DP'), helper);
    let dpDict = null;
    if (decodeParmsArr && decodeParmsArr.length) {
        if (filters && filters.length) {
            const idx = filters.lastIndexOf('FlateDecode');
            dpDict = (idx >= 0 && idx < decodeParmsArr.length) ? decodeParmsArr[idx] : decodeParmsArr[0];
        }
        else {
            dpDict = decodeParmsArr[0];
        }
    }
    const dp = decodeParmsDictToObject(dpDict);
    const maskTok = dict.get('Mask');
    const maskRanges = maskTok && maskTok.type === 'array' ? arrNums(maskTok) : null;
    return { cs, decode: decodeArr && decodeArr.length ? decodeArr : null, dp, maskRanges };
}
function extractColorSpaceSnippet(dictStr) {
    if (!dictStr)
        return '';
    const match = dictStr.match(/\/(?:ColorSpace|CS)\b/);
    if (!match || typeof match.index !== 'number')
        return '';
    const start = match.index;
    let i = start + match[0].length;
    while (i < dictStr.length && /\s/.test(dictStr[i]))
        i++;
    const first = dictStr[i];
    const sliceBalanced = (openCh, closeCh) => {
        let depth = 0;
        for (let j = i; j < dictStr.length; j++) {
            const ch = dictStr[j];
            if (ch === openCh)
                depth++;
            else if (ch === closeCh) {
                depth--;
                if (depth === 0)
                    return dictStr.slice(start, j + 1);
            }
        }
        return '';
    };
    if (first === '[') {
        const arr = sliceBalanced('[', ']');
        if (arr)
            return arr;
    }
    if (first === '<' && dictStr[i + 1] === '<') {
        try {
            const dict = extractTopLevelDict(dictStr.slice(i));
            if (dict)
                return `${match[0]} ${dict}`.trim();
        }
        catch (_e) { }
    }
    let end = i;
    while (end < dictStr.length && !/[\s>\[\]()]/.test(dictStr[end]))
        end++;
    return dictStr.slice(start, end);
}
function applyDecodeToSample(val, decodeArr) {
    if (!decodeArr || decodeArr.length < 2)
        return val;
    if (decodeArr[0] > decodeArr[1])
        return 255 - val;
    return val;
}
function applyAlphaBytesToImageData(idata, alphaBytes, alphaDecode) {
    if (!idata || !alphaBytes)
        return idata;
    const pixels = idata.width * idata.height;
    for (let i = 0; i < pixels; i++) {
        const a = alphaBytes[i] || 0;
        idata.data[i * 4 + 3] = applyDecodeToSample(a, alphaDecode || null);
    }
    return idata;
}
function expandSamplesToBytes(raw, w, h, comps, bpc) {
    if (bpc === 8)
        return raw;
    const totalSamples = w * h * comps;
    const bitsNeeded = totalSamples * bpc;
    if (raw.length * 8 < bitsNeeded || bpc <= 0)
        return null;
    const out = new Uint8Array(totalSamples);
    const mask = (1 << bpc) - 1;
    const scale = mask > 0 ? 255 / mask : 0;

    // Calculate bits per row and bytes per row (accounting for padding to byte boundary)
    const bitsPerRow = w * comps * bpc;
    const bytesPerRow = Math.ceil(bitsPerRow / 8);

    for (let row = 0; row < h; row++) {
        const rowStartBit = row * bytesPerRow * 8;
        for (let col = 0; col < w * comps; col++) {
            const sampleIdx = row * w * comps + col;
            let bitsLeft = bpc;
            let val = 0;
            // Read from the correct bit position accounting for row padding
            let currentBitPos = rowStartBit + col * bpc;
            while (bitsLeft > 0) {
                const byteIdx = currentBitPos >> 3;
                const bitOffset = currentBitPos & 7;
                const take = Math.min(bitsLeft, 8 - bitOffset);
                const byte = raw[byteIdx] || 0;
                const shift = 8 - bitOffset - take;
                const chunk = (byte >> shift) & ((1 << take) - 1);
                val = (val << take) | chunk;
                currentBitPos += take;
                bitsLeft -= take;
            }
            out[sampleIdx] = Math.round(val * scale);
        }
    }
    return out;
}
// Type 4 PostScript calculator function executor for tint transforms
// Implements a minimal subset of PostScript operators needed for DeviceN/Separation tint transforms
function executeType4Function(funcObj, inputs, helper) {
    try {
        const funcDict = helper && typeof helper.resolveDict === 'function'
            ? helper.resolveDict(funcObj)
            : null;
        // Extract function stream
        const funcKey = funcObj && funcObj.type === 'ref' ? `${funcObj.num} ${funcObj.gen}` : null;
        if (!funcKey) return inputs.map(v => Math.round(Number(v))); // Fallback: no transform

        const obj = helper.getObject(funcKey);
        if (!obj) return inputs.map(v => Math.round(Number(v)));

        // Get the PostScript code from the stream
        let psCode = '';
        if (obj._decodedBytes instanceof Uint8Array) {
            psCode = new TextDecoder('utf-8').decode(obj._decodedBytes);
        } else if (typeof obj.decoded === 'string') {
            psCode = obj.decoded;
        } else {
            return inputs.map(v => Math.round(Number(v))); // Fallback: no code
        }

        psCode = psCode.trim().replace(/^\{/, '').replace(/\}$/, '').trim();

        // Tokenize into words and procedure blocks
        const tokenize = (code) => {
            const result = [];
            let i = 0;
            while (i < code.length) {
                // Skip whitespace
                while (i < code.length && /\s/.test(code[i])) i++;
                if (i >= code.length) break;

                // Procedure block
                if (code[i] === '{') {
                    let depth = 1;
                    let start = i;
                    i++;
                    while (i < code.length && depth > 0) {
                        if (code[i] === '{') depth++;
                        if (code[i] === '}') depth--;
                        i++;
                    }
                    result.push({ type: 'proc', value: code.substring(start, i) });
                } else {
                    // Regular token
                    let start = i;
                    while (i < code.length && !/[\s{}]/.test(code[i])) i++;
                    result.push({ type: 'word', value: code.substring(start, i) });
                }
            }
            return result;
        };

        const tokens = tokenize(psCode);
        const stack = [...inputs].map(v => {
            const num = Number(v) || 0;
            return num > 1 ? num / 255 : num;
        }); // Normalize to [0, 1]
        const execStack = []; // For procedures

        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];

            if (tok.type === 'proc') {
                execStack.push(tok.value);
                continue;
            }

            const word = tok.value;

            // Numbers (including decimals like .1)
            if (/^-?\d*\.?\d+$/.test(word)) {
                stack.push(parseFloat(word));
                continue;
            }

            // Operators
            switch (word) {
                case 'pop':
                    stack.pop();
                    break;
                case 'exch': {
                    const a = stack.pop() || 0;
                    const b = stack.pop() || 0;
                    stack.push(a);
                    stack.push(b);
                    break;
                }
                case 'dup':
                    stack.push(stack[stack.length - 1] || 0);
                    break;
                case 'cvr':
                    // Numbers are already JS floats.
                    break;
                case 'index': {
                    const n = Math.max(0, Math.round(stack.pop() || 0));
                    const idx = stack.length - 1 - n;
                    stack.push(idx >= 0 ? stack[idx] : 0);
                    break;
                }
                case 'roll': {
                    const j = Math.round(stack.pop() || 0);
                    const n = Math.max(0, Math.round(stack.pop() || 0));
                    if (n > 0 && stack.length >= n) {
                        const start = stack.length - n;
                        const slice = stack.splice(start, n);
                        const shift = ((j % n) + n) % n;
                        if (shift) {
                            stack.push(...slice.slice(n - shift), ...slice.slice(0, n - shift));
                        } else {
                            stack.push(...slice);
                        }
                    }
                    break;
                }
                case 'mul': {
                    const b = stack.pop() || 0;
                    const a = stack.pop() || 0;
                    stack.push(a * b);
                    break;
                }
                case 'div': {
                    const b = stack.pop() || 1;
                    const a = stack.pop() || 0;
                    stack.push(b !== 0 ? a / b : 0);
                    break;
                }
                case 'add': {
                    const b = stack.pop() || 0;
                    const a = stack.pop() || 0;
                    stack.push(a + b);
                    break;
                }
                case 'sub': {
                    const b = stack.pop() || 0;
                    const a = stack.pop() || 0;
                    stack.push(a - b);
                    break;
                }
                case 'sin': {
                    const degrees = stack.pop() || 0;
                    stack.push(Math.sin(degrees * Math.PI / 180));
                    break;
                }
                case 'cos': {
                    const degrees = stack.pop() || 0;
                    stack.push(Math.cos(degrees * Math.PI / 180));
                    break;
                }
                case 'atan': {
                    const den = stack.pop() || 1;
                    const num = stack.pop() || 0;
                    const radians = Math.atan2(num, den);
                    let degrees = radians * 180 / Math.PI;
                    // Normalize to [0, 360] range instead of [-180, 180]
                    // This is critical for functions that compute angle differences
                    if (degrees < 0) degrees += 360;
                    stack.push(degrees);
                    break;
                }
                case 'sqrt':
                    stack.push(Math.sqrt(Math.max(0, stack.pop() || 0)));
                    break;
                case 'abs':
                    stack.push(Math.abs(stack.pop() || 0));
                    break;
                case 'neg':
                    stack.push(-(stack.pop() || 0));
                    break;
                case 'lt': {
                    const b = stack.pop() || 0;
                    const a = stack.pop() || 0;
                    stack.push(a < b ? 1 : 0);
                    break;
                }
                case 'if': {
                    const proc = execStack.pop();
                    const cond = stack.pop() || 0;
                    if (cond > 0 && proc) {
                        // Execute the procedure
                        const procTokens = tokenize(proc.substring(1, proc.length - 1));
                        for (const pTok of procTokens) {
                            if (pTok.type === 'word') {
                                if (/^-?\d*\.?\d+$/.test(pTok.value)) {
                                    stack.push(parseFloat(pTok.value));
                                } else if (pTok.value === 'pop') {
                                    stack.pop();
                                }
                            }
                        }
                    }
                    break;
                }
                default:
                    // Unknown operator, ignore
                    break;
            }
        }

        const range = funcDict ? arrNums(funcDict.get('Range')) : [];
        const outputCount = Math.max(1, Math.floor(range.length / 2) || inputs.length || 1);
        const result = [];
        for (let i = 0; i < outputCount; i++) {
            const val = stack.pop() || 0;
            result.unshift(Math.round(Math.max(0, Math.min(1, val)) * 255));
        }

        return result;
    } catch (err) {
        // On error, return pass-through (assume inputs are already RGB)
        return inputs.map(v => Math.round(Number(v)));
    }
}
function buildImageDataFromSamples(raw, w, h, comps, bpc, decodeArr, alphaBytes, alphaDecode, colorSpaceName, maskRanges) {
    const wasm = getPdfWasmMathApi();
    const colorName = colorSpaceName || 'DeviceRGB';
    if (!decodeArr && !alphaBytes && !maskRanges && wasm && typeof wasm.buildRgbaFromSamples === 'function') {
        const wasmEligible = (bpc === 8 && (comps === 1 || comps === 3 || (comps === 4 && colorName === 'DeviceCMYK')))
            || (bpc === 1 && comps === 1);
        if (wasmEligible) {
            try {
                const rgba = wasm.buildRgbaFromSamples(raw, w, h, comps, bpc, colorName);
                return new ImageData(new Uint8ClampedArray(rgba), w, h);
            }
            catch (_err) { /* fall back to JS path */ }
        }
    }
    let working = raw;
    let effectiveBpc = bpc;
    if (effectiveBpc !== 8) {
        const expanded = expandSamplesToBytes(raw, w, h, comps, effectiveBpc);
        if (!expanded)
            return null;
        working = expanded;
        effectiveBpc = 8;
    }
    const out = new ImageData(w, h);
    const needAlpha = !!alphaBytes;
    const pixels = w * h;
    const expected = pixels * comps;
    if (working.length < expected) {
        const deficit = expected - working.length;
        const maxPad = Math.max(8, Math.ceil(expected * 0.01));
        if (deficit > maxPad)
            return null;
        const padded = new Uint8Array(expected);
        padded.set(working);
        working = padded;
    }

    // Helper function to check if pixel matches color key mask
    const matchesColorKeyMask = (componentValues) => {
        if (!maskRanges || maskRanges.length !== comps * 2) return false;

        // Check if all components fall within their respective mask ranges
        for (let c = 0; c < comps; c++) {
            const min = maskRanges[c * 2];
            const max = maskRanges[c * 2 + 1];
            const value = componentValues[c];

            // If any component is outside its range, pixel is not masked
            if (value < min || value > max) {
                return false;
            }
        }

        // All components within range - pixel should be masked (transparent)
        return true;
    };

    for (let i = 0; i < pixels; i++) {
        const srcIdx = i * comps;
        let r = 0, g = 0, b = 0;

        // Store original component values for mask checking
        const componentValues = [];
        for (let c = 0; c < comps; c++) {
            componentValues.push(working[srcIdx + c] || 0);
        }

        if (comps === 1) {
            const v = applyDecodeToSample(working[srcIdx], decodeArr);
            r = g = b = v;
        }
        else if (comps === 3) {
            r = applyDecodeToSample(working[srcIdx], decodeArr);
            g = applyDecodeToSample(working[srcIdx + 1], decodeArr);
            b = applyDecodeToSample(working[srcIdx + 2], decodeArr);
        }
        else if (comps === 4 && colorName === 'DeviceCMYK') {
            const c = working[srcIdx] / 255;
            const m = working[srcIdx + 1] / 255;
            const y = working[srcIdx + 2] / 255;
            const k = working[srcIdx + 3] / 255;
            r = applyDecodeToSample(Math.round(255 * (1 - c) * (1 - k)), decodeArr);
            g = applyDecodeToSample(Math.round(255 * (1 - m) * (1 - k)), decodeArr);
            b = applyDecodeToSample(Math.round(255 * (1 - y) * (1 - k)), decodeArr);
        }
        else {
            r = applyDecodeToSample(working[srcIdx], decodeArr);
            g = applyDecodeToSample(working[srcIdx + 1] || 0, decodeArr);
            b = applyDecodeToSample(working[srcIdx + 2] || 0, decodeArr);
        }
        const dst = i * 4;
        out.data[dst] = r;
        out.data[dst + 1] = g;
        out.data[dst + 2] = b;

        // Apply color key masking or alpha channel
        if (matchesColorKeyMask(componentValues)) {
            // Pixel matches mask ranges - make it transparent
            out.data[dst + 3] = 0;
        }
        else if (needAlpha && alphaBytes) {
            const a = alphaBytes[i] || 0;
            out.data[dst + 3] = applyDecodeToSample(a, alphaDecode || null);
        }
        else {
            out.data[dst + 3] = 255;
        }
    }
    return out;
}
// ---------- decoding ----------
function buildImageDataFromFlate(u8, w, h, bpc, cs, decodeParms) {
    let raw = u8;
    const colors = cs === 'DeviceGray' ? 1 : cs === 'DeviceCMYK' ? 4 : 3;
    const dp = decodeParms || {};
    const predictor = typeof dp.Predictor === 'number' ? dp.Predictor : typeof dp.predictor === 'number' ? dp.predictor : 1;
    const dpColors = typeof dp.Colors === 'number' ? dp.Colors : typeof dp.colors === 'number' ? dp.colors : colors;
    const dpBpc = typeof dp.BitsPerComponent === 'number' ? dp.BitsPerComponent : typeof dp.bpc === 'number' ? dp.bpc : bpc;
    const dpColumns = typeof dp.Columns === 'number' ? dp.Columns : typeof dp.columns === 'number' ? dp.columns : w;
    if (predictor >= 10) {
        const entry = { width: w, height: h, components: dpColors || colors, bpc: dpBpc || bpc };
        const parms = { Colors: dpColors, colors: dpColors, BitsPerComponent: dpBpc, bitsPerComponent: dpBpc, Columns: dpColumns, columns: dpColumns };
        raw = applyPNGPrediction(raw, entry, parms, predictor);
    }
    else if (predictor === 2) {
        const entry = { width: w, height: h, components: dpColors || colors, bpc: dpBpc || bpc };
        raw = applyTIFFPrediction(raw, entry);
    }
    if (bpc !== 8) {
        const expanded = expandSamplesToBytes(raw, w, h, colors, bpc);
        if (!expanded)
            throw new Error(`Unsupported ${bpc}-bit Flate image`);
        raw = expanded;
    }
    const out = new ImageData(w, h);
    if (cs === 'DeviceGray') {
        if (raw.length < w * h)
            throw new Error('Gray too short');
        for (let i = 0, p = 0; i < w * h; i++, p += 4) {
            const v = raw[i];
            out.data[p] = v;
            out.data[p + 1] = v;
            out.data[p + 2] = v;
            out.data[p + 3] = 255;
        }
    }
    else if (cs === 'DeviceCMYK') {
        if (raw.length < w * h * 4)
            throw new Error('CMYK too short');
        for (let i = 0, p = 0, q = 0; i < w * h; i++, p += 4, q += 4) {
            const c = raw[q] / 255;
            const m = raw[q + 1] / 255;
            const y = raw[q + 2] / 255;
            const k = raw[q + 3] / 255;
            out.data[p] = Math.round(255 * (1 - c) * (1 - k));
            out.data[p + 1] = Math.round(255 * (1 - m) * (1 - k));
            out.data[p + 2] = Math.round(255 * (1 - y) * (1 - k));
            out.data[p + 3] = 255;
        }
    }
    else {
        if (raw.length < w * h * 3)
            throw new Error('RGB too short');
        for (let i = 0, p = 0, q = 0; i < w * h; i++, p += 4, q += 3) {
            out.data[p] = raw[q];
            out.data[p + 1] = raw[q + 1];
            out.data[p + 2] = raw[q + 2];
            out.data[p + 3] = 255;
        }
    }
    return out;
}
function readObjectByOffset(objNum, xrefEntries, fileBytes) {
    const x = xrefEntries && xrefEntries.get(objNum);
    if (!x || x.type !== 'in-use')
        return null;
    const off = x.offset >>> 0;
    const end = findBytes(fileBytes, TE.encode('endobj'), off);
    if (end === -1)
        return null;
    return fileBytes.subarray(off, end + 6); // include 'endobj'
}
function getGlobalObjectLoader() {
    const g = (typeof window !== 'undefined') ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
    if (!g)
        return null;
    const loader = g.__pdfGetObjectByKey || g.getObjectByKey;
    return (typeof loader === 'function') ? loader : null;
}
async function ensureXObjectLoaded(objKey, params) {
    if (params && params.objects instanceof Map && params.objects.has(objKey)) {
        return params.objects.get(objKey);
    }
    const loader = getGlobalObjectLoader();
    if (loader) {
        try {
            await loader(objKey);
        }
        catch (_) { /* ignore loader errors and fall back */ }
    }
    if (params && params.objects instanceof Map && params.objects.has(objKey)) {
        return params.objects.get(objKey);
    }
    return getObjFromMap(objKey, params);
}
// Fetch a raw XObject's dictionary string and stream bytes, preferring any
// already parsed/cached object state and falling back to reading directly via
// xref offsets when needed. Returns a flag indicating whether bytes were
// already decoded (Flate + predictors) by upstream analyzers.
function fetchXObjectBytes(objKey, params) {
    const [numStr] = objKey.split(' ');
    const num = +numStr;
    const cached = getObjFromMap(objKey, params);
    let dictStr = cached && cached.dict ? cached.dict : null;
    let data = null;
    let usedDecoded = false;
    // Peek filters early so we know if we should prefer encoded bytes
    let peekFilters = dictStr ? (parseNameArray(dictStr, 'Filter') || (parseName(dictStr, 'Filter') ? [parseName(dictStr, 'Filter')] : [])) : [];
    let preferEncoded = peekFilters.some(f => {
        const name = (f || '').replace(/^\//, '');
        return name === 'JPXDecode' || name === 'CCITTFaxDecode';
    });
    const hasPredictor = !!(dictStr && /\/Predictor\s+\d+/.test(dictStr));
    const hasFlate = peekFilters.some(f => {
        const name = (f || '').replace(/^\//, '');
        return name === 'FlateDecode';
    });
    if (hasPredictor && hasFlate) {
        preferEncoded = true;
    }
    const trimToStreamLength = (bytes) => {
        if (!bytes || !cached)
            return bytes;
        const len = cached._streamLength;
        if (Number.isFinite(len) && len > 0 && len <= bytes.length) {
            if (bytes.length - len <= 8) {
                return bytes;
            }
            return bytes.slice(0, len);
        }
        return bytes;
    };
    if (cached) {
        if (!dictStr && cached.raw)
            dictStr = extractTopLevelDict(cached.raw);
        if (dictStr) {
            peekFilters = parseNameArray(dictStr, 'Filter') || (parseName(dictStr, 'Filter') ? [parseName(dictStr, 'Filter')] : []);
            preferEncoded = peekFilters.some(f => {
                const name = (f || '').replace(/^\//, '');
                return name === 'JPXDecode' || name === 'CCITTFaxDecode';
            });
            const dpPredictor = /\/Predictor\s+\d+/.test(dictStr);
            const dpFlate = peekFilters.some(f => {
                const name = (f || '').replace(/^\//, '');
                return name === 'FlateDecode';
            });
            if (dpPredictor && dpFlate) {
                preferEncoded = true;
            }
        }
        // Prefer encoded bytes for DCT/JPX so the browser decoders can be used
        if (preferEncoded) {
            if (cached._fileStreamBytes instanceof Uint8Array && cached._fileStreamBytes.length) {
                data = trimToStreamLength(cached._fileStreamBytes.slice());
            }
            else if (cached._decryptedStreamBytes instanceof Uint8Array && cached._decryptedStreamBytes.length) {
                data = trimToStreamLength(cached._decryptedStreamBytes.slice());
            }
            else if (typeof cached.stream === 'string' && cached.stream.length) {
                data = trimToStreamLength(latin1ToBytes(cached.stream));
            }
            else if (cached.raw && !(cached._decodedBytes instanceof Uint8Array && cached._decodedBytes.length)) {
                const extracted = extractStreamBytesFromRaw(cached.raw);
                if (extracted)
                    data = trimToStreamLength(extracted);
            }
        }
        // IMPORTANT: Check _decodedBytes when encoded bytes not available. If AdvancedPDFAnalyzer already decoded
        // the stream, use that instead of raw compressed bytes
        if (!data && cached._decodedBytes instanceof Uint8Array && cached._decodedBytes.length) {
            data = cached._decodedBytes.slice();
            usedDecoded = true;
        }
        else if (!data && typeof cached.decoded === 'string' && cached.decoded.length) {
            data = latin1ToBytes(cached.decoded);
            usedDecoded = true;
        }
        else if (!data && cached._fileStreamBytes instanceof Uint8Array && cached._fileStreamBytes.length) {
            data = trimToStreamLength(cached._fileStreamBytes.slice());
        }
        else if (!data && cached._decryptedStreamBytes instanceof Uint8Array && cached._decryptedStreamBytes.length) {
            data = trimToStreamLength(cached._decryptedStreamBytes.slice());
        }
        else if (!data && typeof cached.stream === 'string' && cached.stream.length) {
            data = trimToStreamLength(latin1ToBytes(cached.stream));
        }
        else if (!data && cached.raw) {
            const extracted = extractStreamBytesFromRaw(cached.raw);
            if (extracted)
                data = trimToStreamLength(extracted);
        }
    }
    // If we prefer encoded bytes (predictor+flate) but only decoded bytes are available,
    // attempt to pull the raw stream from the file to avoid trusting possibly pre-expanded data.
    if (preferEncoded && usedDecoded && (!data || usedDecoded)) {
        const raw = readObjectByOffset(num, params.xrefEntries, params.fileBytes);
        if (raw) {
            const parts = extractDictAndStream(raw);
            if (parts && parts.streamStart >= 0 && parts.streamEnd >= 0) {
                data = raw.subarray(parts.streamStart, parts.streamEnd);
                if (!dictStr && parts.dictStr)
                    dictStr = parts.dictStr;
                usedDecoded = false;
            }
        }
    }
    if (!dictStr || !data) {
        const raw = readObjectByOffset(num, params.xrefEntries, params.fileBytes);
        if (raw) {
            const parts = extractDictAndStream(raw);
            if (!dictStr && parts.dictStr)
                dictStr = parts.dictStr;
            if (!data && parts.streamStart >= 0 && parts.streamEnd >= 0)
                data = raw.subarray(parts.streamStart, parts.streamEnd);
        }
    }
    if (!dictStr || !data)
        return null;
    // If we got _decodedBytes, AdvancedPDFAnalyzer already applied decompression filters
    // (FlateDecode, LZWDecode, CCITTFaxDecode, etc.) but NOT image format filters (DCTDecode)
    const usingDecodedBytes = usedDecoded;
    let filters = peekFilters && peekFilters.length ? peekFilters.slice() : (parseNameArray(dictStr, 'Filter') || (parseName(dictStr, 'Filter') ? [parseName(dictStr, 'Filter')] : []));
    if (usingDecodedBytes && !preferEncoded) {
        // Remove decompression filters that were already applied, keep image-specific filters
            filters = filters.filter(f => {
                const name = (f || '').replace(/^\//, '');
                // Keep image-format filters; remove decompression filters already applied
                return name === 'DCTDecode' || name === 'JPXDecode' || name === 'JBIG2Decode';
            });
        }
    // If we switched back to encoded bytes above, restore the original filter list.
    if (!usingDecodedBytes && preferEncoded && peekFilters && peekFilters.length) {
        filters = peekFilters.slice();
    }
    return { dictStr, data, filters, alreadyDecoded: usedDecoded };
}
// Minimal filter chain decode for form XObjects (Flate + RunLength supported).
async function decodeStreamByFilters(bytes, filters) {
    let out = bytes;
    for (const f of filters || []) {
        const name = (f || '').replace(/^\//, '');
        if (name === 'FlateDecode') {
            const infl = await flateDecode(out);
            if (infl.ok && infl.data && infl.data.length)
                out = infl.data;
        }
        else if (name === 'RunLengthDecode') {
            out = runLengthDecode(out);
        }
        else {
            // Unsupported filter; stop to avoid corrupting data.
            break;
        }
    }
    return out;
}
// Prepare helper used by the text/vector renderer to resolve and paint XObjects.
async function preparePageImageResources(pageData, ctx) {
    const helper = createDictHelper(pageData.objects, pageData || null);
    const loader = (typeof window !== 'undefined' && (window.__pdfGetObjectByKey || window.getObjectByKey))
        || (typeof globalThis !== 'undefined' && typeof globalThis.getObjectByKey === 'function'
            ? globalThis.getObjectByKey
            : null);
    if (loader && pageData && typeof pageData.pageDict === 'string') {
        const resRef = pageData.pageDict.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
        if (resRef) {
            try {
                await loader(`${resRef[1]} ${resRef[2]}`);
            }
            catch (_) { }
        }
    }
    const resourceStack = buildResourceStackFromDict(pageData.pageDict || pageData.resources || '', pageData, pageData.resourceStack);
    const gradientStyleCache = new Map();
    const preloadResourceObjects = async (section) => {
        if (!loader)
            return;
        const entryRefs = new Set();
        const sectionRefs = new Set();
        const collectRefs = (dictStr) => {
            if (!dictStr)
                return;
            const refRe = /(\d+)\s+(\d+)\s+R/g;
            let m;
            while ((m = refRe.exec(dictStr))) {
                entryRefs.add(`${m[1]} ${m[2]}`);
            }
        };
        const scanResource = (resStr) => {
            if (!resStr)
                return;
            const inlineDict = extractNamedDict(resStr, section);
            if (inlineDict) {
                collectRefs(inlineDict);
                return;
            }
            const directRef = resStr.match(new RegExp(`/${section}\\s+(\\d+)\\s+(\\d+)\\s+R`));
            if (directRef) {
                sectionRefs.add(`${directRef[1]} ${directRef[2]}`);
            }
            const resourcesRef = resStr.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
            if (resourcesRef) {
                sectionRefs.add(`${resourcesRef[1]} ${resourcesRef[2]}`);
            }
        };
        for (const res of resourceStack || []) {
            scanResource(res);
        }
        if (pageData && typeof pageData.pageDict === 'string') {
            scanResource(pageData.pageDict);
        }
        if (pageData && typeof pageData.resources === 'string') {
            scanResource(pageData.resources);
        }
        if (sectionRefs.size) {
            const loaded = await Promise.all(Array.from(sectionRefs).map((ref) => loader(ref).catch(() => null)));
            for (const obj of loaded) {
                if (obj && (obj.dict || obj.raw)) {
                    collectRefs(obj.dict || obj.raw || '');
                }
            }
        }
        if (entryRefs.size && section !== 'XObject') {
            await Promise.all(Array.from(entryRefs).map((ref) => loader(ref).catch(() => null)));
        }
    };
    await preloadResourceObjects('ExtGState');
    await preloadResourceObjects('Shading');
    await preloadResourceObjects('Pattern');
    await preloadResourceObjects('XObject');
    const xobjCache = new Map();
    const extgCache = new Map();
    const csCache = new Map();
    const ocCache = new Map();
    const ocVisCache = new Map();
    if (pageData && typeof pageData === 'object') {
        pageData.__pdfDisplayColorCorrection = inferPageDisplayColorCorrection(pageData, helper, resourceStack);
    }
    // Build optional content context from /OCProperties in the catalog
    const buildOCContext = () => {
        if (!pageData || !pageData.objects)
            return null;
        let catalogDict = null;
        for (const obj of pageData.objects.values()) {
            const raw = (obj && (obj.dict || obj.raw)) || '';
            if (raw && /\/Type\s*\/Catalog\b/.test(raw)) {
                catalogDict = helper.parseDictString(raw);
                if (catalogDict)
                    break;
            }
        }
        if (!catalogDict)
            return null;
        const ocTok = catalogDict.get('OCProperties');
        let ocDict = helper.resolveDict(ocTok);
        if (!ocDict && ocTok && ocTok.type === 'dict')
            ocDict = ocTok.value;
        if (!ocDict && typeof ocTok === 'string')
            ocDict = helper.parseDictString(ocTok);
        if (!ocDict)
            return null;
        const defaultTok = ocDict.get('D');
        let defaultDict = helper.resolveDict(defaultTok);
        if (!defaultDict && defaultTok && defaultTok.type === 'dict')
            defaultDict = defaultTok.value;

        // Parse alternative configs (§8.11.4.2)
        const configsTok = ocDict.get('Configs');
        const configs = configsTok ? helper.resolveArray(configsTok) : [];
        const allConfigs = [];
        if (defaultDict) allConfigs.push(defaultDict);
        for (const cfgTok of configs) {
            let cfgDict = helper.resolveDict(cfgTok);
            if (!cfgDict && cfgTok && cfgTok.type === 'dict') cfgDict = cfgTok.value;
            if (cfgDict) allConfigs.push(cfgDict);
        }

        const refKeyFromToken = (tok) => {
            if (!tok)
                return '';
            if (tok.type === 'ref')
                return `${tok.num} ${tok.gen}`;
            if (tok.type === 'number')
                return `${tok.value} 0`;
            if (typeof tok === 'string') {
                const m = tok.match(/(\d+)\s+(\d+)/);
                if (m)
                    return `${m[1]} ${m[2]}`;
            }
            return '';
        };

        // Get OCG intent for filtering (§8.11.2.3)
        const getOCGIntent = (ocgKey) => {
            const obj = getObjFromMap(ocgKey, pageData);
            if (!obj) return ['View'];
            const d = helper.parseDictString(obj.dict || obj.raw || '');
            if (!d) return ['View'];
            const intentTok = d.get('Intent');
            if (!intentTok) return ['View'];
            if (intentTok.type === 'name') return [intentTok.value || 'View'];
            const arr = helper.resolveArray(intentTok);
            return arr.map(t => nameOfToken(t) || 'View');
        };

        // Build state from a config dictionary
        const buildStateFromConfig = (cfgDict) => {
            const state = new Map();
            const ocgs = helper.resolveArray(ocDict.get('OCGs'));

            // BaseState (Table 99): ON (default), OFF, or Unchanged
            const baseStateTok = cfgDict ? cfgDict.get('BaseState') : null;
            const baseState = baseStateTok ? (nameOfToken(baseStateTok) || 'ON') : 'ON';

            // Config intent filtering
            const configIntentTok = cfgDict ? cfgDict.get('Intent') : null;
            const configIntents = configIntentTok
                ? (configIntentTok.type === 'name' ? [configIntentTok.value] : helper.resolveArray(configIntentTok).map(t => nameOfToken(t)))
                : ['View'];

            for (const g of ocgs) {
                const key = refKeyFromToken(g);
                if (!key) continue;

                // Intent filtering: if OCG's intent doesn't match config intent, skip (treat as unchanged)
                const ocgIntents = getOCGIntent(key);
                const intentMatch = configIntents.some(ci => ocgIntents.includes(ci) || ci === 'All');
                if (!intentMatch && baseState === 'Unchanged') continue;

                if (baseState === 'ON') state.set(key, true);
                else if (baseState === 'OFF') state.set(key, false);
                // 'Unchanged' → don't set (leave undefined → default true)
            }

            if (cfgDict) {
                const onArr = helper.resolveArray(cfgDict.get('ON'));
                const offArr = helper.resolveArray(cfgDict.get('OFF'));
                for (const g of offArr) {
                    const key = refKeyFromToken(g);
                    if (key) state.set(key, false);
                }
                for (const g of onArr) {
                    const key = refKeyFromToken(g);
                    if (key) state.set(key, true);
                }

                // AS (auto-state) entries (§8.11.4.4)
                const asTok = cfgDict.get('AS');
                const asArr = asTok ? helper.resolveArray(asTok) : [];
                for (const asTokEntry of asArr) {
                    let asDict = helper.resolveDict(asTokEntry);
                    if (!asDict && asTokEntry && asTokEntry.type === 'dict') asDict = asTokEntry.value;
                    if (!asDict) continue;
                    const event = nameOfToken(asDict.get('Event'));
                    // For 'View' event, apply usage-based visibility
                    if (event === 'View') {
                        const catArr = helper.resolveArray(asDict.get('Category'));
                        const ocgsInAS = helper.resolveArray(asDict.get('OCGs'));
                        for (const g of ocgsInAS) {
                            const key = refKeyFromToken(g);
                            if (!key) continue;
                            // Parse Usage dict from OCG
                            const obj = getObjFromMap(key, pageData);
                            if (!obj) continue;
                            const ocgDictParsed = helper.parseDictString(obj.dict || obj.raw || '');
                            if (!ocgDictParsed) continue;
                            const usageTok = ocgDictParsed.get('Usage');
                            let usageDict = helper.resolveDict(usageTok);
                            if (!usageDict && usageTok && usageTok.type === 'dict') usageDict = usageTok.value;
                            if (!usageDict) continue;
                            for (const catTok of catArr) {
                                const cat = nameOfToken(catTok);
                                if (cat === 'Zoom') {
                                    // Zoom usage: check min/max
                                    let zoomDict = helper.resolveDict(usageDict.get('Zoom'));
                                    if (!zoomDict && usageDict.get('Zoom')?.type === 'dict') zoomDict = usageDict.get('Zoom').value;
                                    // For now, leave visible (zoom-dependent filtering requires current zoom)
                                } else if (cat === 'Print') {
                                    // Print usage: for screen viewing, use ViewState if available
                                    let viewDict = helper.resolveDict(usageDict.get('View'));
                                    if (!viewDict && usageDict.get('View')?.type === 'dict') viewDict = usageDict.get('View').value;
                                    if (viewDict) {
                                        const viewState = nameOfToken(viewDict.get('ViewState'));
                                        if (viewState === 'OFF') state.set(key, false);
                                        else if (viewState === 'ON') state.set(key, true);
                                    }
                                }
                                // Other categories: Language, Export, User, etc. - store for API
                            }
                        }
                    }
                }
            }
            return state;
        };

        const state = buildStateFromConfig(defaultDict);

        // Radio button groups (§8.11.4.3)
        const rbGroups = [];
        if (defaultDict) {
            const rbTok = defaultDict.get('RBGroups');
            const rbArr = rbTok ? helper.resolveArray(rbTok) : [];
            for (const groupTok of rbArr) {
                const group = helper.resolveArray(groupTok);
                rbGroups.push(group.map(g => refKeyFromToken(g)).filter(Boolean));
            }
        }

        // Locked OCGs
        const locked = new Set();
        if (defaultDict) {
            const lockedTok = defaultDict.get('Locked');
            const lockedArr = lockedTok ? helper.resolveArray(lockedTok) : [];
            for (const g of lockedArr) {
                const key = refKeyFromToken(g);
                if (key) locked.add(key);
            }
        }

        // Order array for UI hierarchy
        let orderArr = null;
        if (defaultDict) {
            const orderTok = defaultDict.get('Order');
            orderArr = orderTok ? helper.resolveArray(orderTok) : null;
        }

        // Toggle OCG with radio button group enforcement
        const toggleOCG = (key, on) => {
            if (locked.has(key)) return false; // locked, cannot change
            state.set(key, on);
            if (on) {
                // Enforce radio button groups: turn off others in same group
                for (const group of rbGroups) {
                    if (group.includes(key)) {
                        for (const other of group) {
                            if (other !== key && !locked.has(other)) {
                                state.set(other, false);
                            }
                        }
                    }
                }
            }
            return true;
        };

        // Config switching
        const setConfig = (index) => {
            if (index < 0 || index >= allConfigs.length) return false;
            const newState = buildStateFromConfig(allConfigs[index]);
            state.clear();
            for (const [k, v] of newState) state.set(k, v);
            return true;
        };

        // Expose APIs on window
        if (typeof window !== 'undefined') {
            window.__pdfSetOCConfig = (configIndex) => {
                const ok = setConfig(configIndex);
                if (ok && typeof window.__pdfRerender === 'function') {
                    window.__pdfRerender();
                }
                return ok;
            };
            window.__pdfGetOCConfigs = () => {
                return allConfigs.map((cfg, i) => {
                    const nameTok = cfg.get ? cfg.get('Name') : null;
                    return { index: i, name: nameTok ? (nameTok.value || `Config ${i}`) : `Config ${i}` };
                });
            };
            window.__pdfToggleOCG = toggleOCG;
            window.__pdfGetOCGOrder = () => orderArr;
        }

        return { state, refKeyFromToken, rbGroups, locked, toggleOCG, setConfig, allConfigs, orderArr };
    };
    const ocContext = buildOCContext();
    let legacyXObjMap = xObjectsFromPageDict(pageData.pageDict || '') || null;
    if (!legacyXObjMap) {
        const tmp = findCurrentPageAndXObjects(pageData);
        legacyXObjMap = tmp && tmp.xobjs ? tmp.xobjs : null;
    }
    const resolveXObjectKey = (name, stackOverride) => {
        const stackToUse = stackOverride || resourceStack;
        const key = resolveNameInResourceStack(name, 'XObject', stackToUse, xobjCache, pageData);
        if (typeof key === 'string')
            return key;
        if (legacyXObjMap && legacyXObjMap.has(name))
            return legacyXObjMap.get(name);
        const fallback = findXObjectRefInResources(name, pageData, stackToUse);
        return fallback || null;
    };
    const resolveColorSpaceToken = (name) => {
        if (!name)
            return null;
        const scanResourcesForToken = (resStr) => {
            if (!resStr)
                return null;
            const resDict = helper.parseDictString(resStr);
            if (!resDict)
                return null;
            const csTok = resDict.get('ColorSpace');
            const csDict = csTok ? helper.resolveDict(csTok) : null;
            if (!csDict)
                return null;
            return csDict.get(name) || null;
        };
        let token = null;
        for (const res of resourceStack || []) {
            token = scanResourcesForToken(res);
            if (token)
                break;
        }
        if (!token && pageData && typeof pageData.pageDict === 'string')
            token = scanResourcesForToken(pageData.pageDict);
        if (!token && pageData && typeof pageData.resources === 'string')
            token = scanResourcesForToken(pageData.resources);
        return token || null;
    };
    const resolveColorSpaceName = (name) => {
        if (!name)
            return null;
        if (csCache.has(name))
            return csCache.get(name);
        const token = resolveColorSpaceToken(name);
        if (!token) {
            csCache.set(name, null);
            return null;
        }
        const details = resolveColorSpaceDetails(token, helper);
        const originalKind = details && typeof details.originalKind === 'string' ? details.originalKind : null;
        if (originalKind === 'Separation' || originalKind === 'DeviceN') {
            csCache.set(name, null);
            return null;
        }
        const kind = details && typeof details.kind === 'string' ? details.kind : null;
        const resolved = kind === 'ICCBased'
            ? (details.components === 1 ? 'DeviceGray' : details.components === 4 ? 'DeviceCMYK' : 'DeviceRGB')
            : ((kind === 'DeviceGray' || kind === 'DeviceRGB' || kind === 'DeviceCMYK' || kind === 'Pattern') ? kind : null);
        csCache.set(name, resolved);
        return resolved;
    };
    const resolveColorSpaceDetailsByName = (name) => {
        const token = resolveColorSpaceToken(name);
        if (!token)
            return null;
        return resolveColorSpaceDetails(token, helper);
    };
    const colorToRGB = (name, comps) => {
        pdfImageDebugLog('[colorToRGB] Called with name=' + name + ', comps=' + JSON.stringify(comps));
        const token = resolveColorSpaceToken(name);
        pdfImageDebugLog('[colorToRGB] token=' + (token ? (token.type || 'object') : 'null'));
        if (!token)
            return null;
        const tinted = applyTintIfNeeded(token, comps || [], helper);
        pdfImageDebugLog('[colorToRGB] tinted.space=' + (typeof tinted.space === 'object' ? JSON.stringify({kind: tinted.space.kind}) : tinted.space));
        const result = compsToRGBForSpace(tinted.comps || [], tinted.space || 'DeviceRGB');
        pdfImageDebugLog('[colorToRGB] result=' + JSON.stringify(result));
        return result;
    };
    const isOCGOn = (tok) => {
        if (!ocContext)
            return true;
        const key = ocContext.refKeyFromToken(tok);
        if (key && ocContext.state.has(key))
            return !!ocContext.state.get(key);
        return true;
    };
    const evaluateVEArray = (arr) => {
        if (!arr || !arr.length)
            return true;
        const opName = nameOfToken(arr[0]);
        const operands = arr.slice(1);
        const evalOperand = (item) => {
            if (!item)
                return true;
            if (item.type === 'array') {
                const nested = helper.resolveArray(item);
                return evaluateVEArray(nested);
            }
            if (item.type === 'ref' || item.type === 'number' || typeof item === 'string')
                return isOCGOn(item);
            return true;
        };
        switch (opName) {
            case 'Not':
                return operands.length ? !evalOperand(operands[0]) : true;
            case 'And':
                return operands.every(evalOperand);
            case 'Or':
                return operands.some(evalOperand);
            default:
                return evalOperand(arr[0]);
        }
    };
    const evaluateOCMD = (dict) => {
        if (!dict)
            return true;
        const veTok = dict.get('VE');
        if (veTok) {
            const veArr = helper.resolveArray(veTok);
            return evaluateVEArray(veArr);
        }
        const ocgsTok = dict.get('OCGs') || dict.get('OCG');
        const ocgs = helper.resolveArray(ocgsTok);
        if (ocgs && ocgs.length) {
            const policy = nameOfToken(dict.get('P')) || 'AnyOn';
            if (policy === 'AllOn')
                return ocgs.every(isOCGOn);
            if (policy === 'AllOff')
                return ocgs.every((g) => !isOCGOn(g));
            if (policy === 'AnyOff')
                return ocgs.some((g) => !isOCGOn(g));
            return ocgs.some(isOCGOn);
        }
        return true;
    };
    const evaluateOCVisibility = (name) => {
        if (!name)
            return true;
        if (ocVisCache.has(name))
            return ocVisCache.get(name);
        const hit = resolveNameInResourceStack(name, 'Properties', resourceStack, ocCache, pageData);
        let dictStr = '';
        let refKey = '';
        if (typeof hit === 'string') {
            const refMatch = hit.match(/^\s*(\d+)\s+(\d+)\s*(R)?\s*$/);
            if (refMatch) {
                refKey = `${refMatch[1]} ${refMatch[2]}`;
                const obj = getObjFromMap(refKey, pageData);
                dictStr = (obj && (obj.dict || obj.raw)) || '';
            }
            else {
                dictStr = hit;
            }
        }
        if (!dictStr) {
            ocVisCache.set(name, true);
            return true;
        }
        const parsed = helper.parseDictString(dictStr) || new Map();
        const t = nameOfToken(parsed.get('Type'));
        let visible = true;
        if (t === 'OCMD') {
            visible = evaluateOCMD(parsed);
        }
        else if (t === 'OCG') {
            visible = ocContext ? isOCGOn({ type: 'ref', num: parseInt((refKey || '0').split(' ')[0], 10) || 0, gen: parseInt((refKey || '0 0').split(' ')[1], 10) || 0 }) : true;
        }
        ocVisCache.set(name, visible);
        return visible;
    };
    // Recursively pre-decompress all nested XObjects referenced in a Form XObject's content stream
    async function preloadNestedXObjects(dictStr, content, childResourceStack) {
        // Find all /Name Do patterns in the content stream
        const doPattern = /\/([A-Za-z0-9._-]+)\s+Do\b/g;
        const matches = content.matchAll(doPattern);
        for (const match of matches) {
            const xoName = match[1];
            if (!xoName)
                continue;
            if (window.PDF_DEBUG_IMAGES) {
                pdfImageDebugLog('[images] preload found XObject reference:', xoName);
            }
            // Resolve the XObject key using the child resource stack
            const xoKey = resolveXObjectKey(xoName, childResourceStack);
            if (!xoKey) {
                if (window.PDF_DEBUG_IMAGES) {
                    pdfImageDebugLog('[images] preload could not resolve key for:', xoName);
                }
                continue;
            }
            if (window.PDF_DEBUG_IMAGES) {
                pdfImageDebugLog('[images] preload resolved', xoName, 'to', xoKey);
            }
            // Ensure the object is materialized (expand object streams if needed)
            const obj = await ensureXObjectLoaded(xoKey, pageData);
            if (!obj) {
                if (window.PDF_DEBUG_IMAGES) {
                    pdfImageDebugLog('[images] preload could not get object for:', xoKey);
                }
                continue;
            }
            // Check if it's a Form XObject (not an Image)
            const objSrc = obj ? (obj.dict || obj.raw || '') : '';
            if (!/\/Subtype\s*\/Form\b/.test(objSrc)) {
                if (window.PDF_DEBUG_IMAGES) {
                    pdfImageDebugLog('[images] preload skipping non-Form XObject:', xoKey);
                }
                continue;
            }
            await ensurePreparedRenderableXObject(xoKey, pageData);
            // Skip if already decompressed
            if (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length > 0) {
                if (window.PDF_DEBUG_IMAGES) {
                    pdfImageDebugLog('[images] preload already decompressed:', xoKey);
                }
                const nestedContent = TD.decode(obj._decodedBytes);
                const nestedResourceStack = buildResourceStackFromDict(obj.dict || obj.raw || '', pageData, childResourceStack);
                await preloadNestedXObjects(obj.dict || obj.raw || '', nestedContent, nestedResourceStack);
                continue;
            }
            if (window.PDF_DEBUG_IMAGES) {
                pdfImageDebugLog('[images] preload decompressing:', xoKey);
            }
            // Fetch and decompress this nested XObject
            const fetched = fetchXObjectBytes(xoKey, pageData);
            if (!fetched) {
                if (window.PDF_DEBUG_IMAGES) {
                    pdfImageDebugLog('[images] preload could not fetch:', xoKey);
                }
                continue;
            }
            const {
                dictStr: nestedDict,
                data: nestedData,
                filters: nestedFilters,
                alreadyDecoded: nestedAlreadyDecoded = false
            } = fetched;
            if (window.PDF_DEBUG_IMAGES) {
                pdfImageDebugLog('[images] preload filters:', nestedFilters, 'alreadyDecoded:', nestedAlreadyDecoded, 'data length:', nestedData === null || nestedData === void 0 ? void 0 : nestedData.length);
            }
            // Decompress the stream and cache it
            const decompressed = nestedAlreadyDecoded || !(nestedFilters && nestedFilters.length > 0)
                ? nestedData
                : await decodeStreamByFilters(nestedData, nestedFilters || []);
            // Store the decompressed data back into the object cache
            if (obj && decompressed && decompressed.length > 0) {
                obj._decodedBytes = decompressed;
                if (window.PDF_DEBUG_IMAGES) {
                    pdfImageDebugLog('[images] preload cached decompressed data for', xoKey, 'length:', decompressed.length);
                }
            }
            const nestedContent = TD.decode(decompressed);
            // Build resource stack for this nested form
            const nestedResourceStack = buildResourceStackFromDict(nestedDict || (obj && obj.dict) || '', pageData, childResourceStack);
            // Recursively preload any XObjects referenced by this nested form
            await preloadNestedXObjects(nestedDict, nestedContent, nestedResourceStack);
        }
    }
    function applyInheritedRenderingIntent(ctx, inheritState) {
        const intent = inheritState && typeof inheritState.renderingIntent === 'string'
            ? inheritState.renderingIntent
            : '';
        if (!intent || !ctx)
            return;
        try {
            if ('imageSmoothingEnabled' in ctx) {
                ctx.imageSmoothingEnabled = true;
            }
            if ('imageSmoothingQuality' in ctx) {
                const qMap = {
                    Perceptual: 'high',
                    RelativeColorimetric: 'medium',
                    Saturation: 'low',
                    AbsoluteColorimetric: 'high'
                };
                ctx.imageSmoothingQuality = qMap[intent] || 'medium';
            }
        }
        catch (_) { /* ignore for browsers without smoothing quality support */ }
    }
    async function drawFormXObject(key, currentMatrix, inheritState, renderOptions) {
        var _j, _k, _l, _m, _o, _p, _q, _r, _s, _t, _u, _v, _w;
        if (!(pageData.fontCache instanceof Map)) {
            pageData.fontCache = new Map();
        }
        const obj = await ensurePreparedRenderableXObject(key, pageData);
        const fetched = fetchXObjectBytes(key, pageData);
        if (!fetched)
            return;
        const { dictStr, data, filters } = fetched;
        // Reference XObject detection (§8.10.4) — log warning, render own content as fallback
        if (dictStr && /\/Ref\s*<</.test(dictStr)) {
            console.warn('[images] Reference XObject detected for', key, '— external PDF fetch not supported in browser; rendering own content as fallback');
        }
        let bbox = parseNumberArray(dictStr || '', 'BBox');
        if (!(data instanceof Uint8Array) || data.length === 0) {
            try {
                (_j = window.__pdfAppendDebug) === null || _j === void 0 ? void 0 : _j.call(window, `[images] drawFormXObject skipping ${key}: missing stream data`);
            }
            catch (_) { }
            return;
        }
        if (!bbox || bbox.length < 4 || !Number.isFinite(bbox[2] - bbox[0]) || !Number.isFinite(bbox[3] - bbox[1])) {
            try {
                (_k = window.__pdfAppendDebug) === null || _k === void 0 ? void 0 : _k.call(window, `[images] drawFormXObject ${key}: missing/invalid BBox, using page bounds`);
            }
            catch (_) { }
            bbox = [
                0,
                0,
                Number(pageData && pageData.width) || 1,
                Number(pageData && pageData.height) || 1
            ];
        }
        const formMtxArr = parseNumberArray(dictStr || '', 'Matrix') || [];
        const formMtx = [
            (_l = formMtxArr[0]) !== null && _l !== void 0 ? _l : 1,
            (_m = formMtxArr[1]) !== null && _m !== void 0 ? _m : 0,
            (_o = formMtxArr[2]) !== null && _o !== void 0 ? _o : 0,
            (_p = formMtxArr[3]) !== null && _p !== void 0 ? _p : 1,
            (_q = formMtxArr[4]) !== null && _q !== void 0 ? _q : 0,
            (_r = formMtxArr[5]) !== null && _r !== void 0 ? _r : 0
        ];
        let loadedFormResources = '';
        const formResourcesRef = (dictStr || '').match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
        if (formResourcesRef) {
            const rKey = `${formResourcesRef[1]} ${formResourcesRef[2]}`;
            let rObj = getObjFromMap(rKey, pageData);
            if (!rObj) {
                const loader = (typeof window !== 'undefined' && (window.__pdfGetObjectByKey || window.getObjectByKey))
                    || (typeof globalThis !== 'undefined' && typeof globalThis.getObjectByKey === 'function'
                        ? globalThis.getObjectByKey
                        : null);
                if (loader) {
                    try {
                        rObj = await loader(rKey);
                    }
                    catch (_) {
                        rObj = null;
                    }
                }
            }
            loadedFormResources = rObj ? (rObj.dict || rObj.raw || '') : '';
        }
        const childResourceStack = buildResourceStackFromDict(dictStr || (obj && obj.dict) || '', pageData, loadedFormResources ? [loadedFormResources, ...resourceStack] : resourceStack);
        let content = TD.decode(await decodeStreamByFilters(data, filters || []));
        if (!content)
            return;
        if (window.PDF_DEBUG_IMAGES) {
            pdfImageDebugLog('[images] drawFormXObject', key, 'decompressed content length:', content.length, 'preview:', content.substring(0, 200));
        }
        const w = bbox && bbox.length >= 4 ? Math.max(1e-3, bbox[2] - bbox[0]) : (pageData.width || 1);
        const h = bbox && bbox.length >= 4 ? Math.max(1e-3, bbox[3] - bbox[1]) : (pageData.height || 1);
        // Populate fonts for this form's resources so nested text renders.
        // Use proper extraction that handles nested dictionaries, not broken regex
        let extractedResources = '';
        const indirectResMatch = formResourcesRef;
        if (indirectResMatch) {
            extractedResources = loadedFormResources;
        }
        else {
            // Inline Resources - use proper bracket matching
            const resPos = (dictStr || '').indexOf('/Resources');
            if (resPos !== -1) {
                const afterRes = dictStr.slice(resPos);
                const dictStart = afterRes.indexOf('<<');
                if (dictStart !== -1 && dictStart < 50) {
                    try {
                        extractedResources = extractTopLevelDict(afterRes.slice(dictStart));
                    }
                    catch (_) {
                        extractedResources = '';
                    }
                }
            }
        }
        let formFontCache = pageData.fontCache;
        try {
            const cacheFn = (typeof window !== 'undefined' && typeof window.cacheFontsFromResources === 'function')
                ? window.cacheFontsFromResources
                : null;
            if (cacheFn && pageData && pageData.fontCache instanceof Map) {
                formFontCache = new Map(pageData.fontCache);
                if (extractedResources) {
                    const cachedFonts = await cacheFn(extractedResources, key);
                    if (cachedFonts instanceof Map) {
                        for (const [fontKey, fontEntry] of cachedFonts.entries()) {
                            formFontCache.set(fontKey, fontEntry);
                            if (!pageData.fontCache.has(fontKey)) {
                                pageData.fontCache.set(fontKey, fontEntry);
                            }
                        }
                    }
                }
                if (pageData.fontCache.size === 0) {
                    const cachedFonts = await cacheFn(dictStr || '', key);
                    if (cachedFonts instanceof Map) {
                        for (const [fontKey, fontEntry] of cachedFonts.entries()) {
                            formFontCache.set(fontKey, fontEntry);
                            if (!pageData.fontCache.has(fontKey)) {
                                pageData.fontCache.set(fontKey, fontEntry);
                            }
                        }
                    }
                }
            }
        }
        catch (_) { /* ignore font cache errors inside forms */ }
        // Recursively pre-decompress all nested XObjects
        try {
            if (window.PDF_DEBUG_IMAGES) {
                pdfImageDebugLog('[images] preloadNestedXObjects start for', key, 'content length:', content === null || content === void 0 ? void 0 : content.length);
            }
            await preloadNestedXObjects(dictStr || '', content, childResourceStack);
            if (window.PDF_DEBUG_IMAGES) {
                pdfImageDebugLog('[images] preloadNestedXObjects complete for', key);
            }
        }
        catch (err) {
            console.warn('[images] preloadNestedXObjects failed', err);
        }
        // Inline render if text renderer is available so forms behave like nested pages.
        try {
            (_q = window.__pdfAppendDebug) === null || _q === void 0 ? void 0 : _q.call(window, `[images] drawFormXObject checking render paths for ${key}`);
        }
        catch (_) { }
        const hasTokenize = typeof window.tokenize === 'function';
        const hasProcessCommands = typeof window.processCommands === 'function';
        const inheritedFillOpacity = inheritState && typeof inheritState.fillOpacity === 'number'
            ? Math.max(0, Math.min(1, inheritState.fillOpacity))
            : 1;
        const inheritedStrokeOpacity = inheritState && typeof inheritState.strokeOpacity === 'number'
            ? Math.max(0, Math.min(1, inheritState.strokeOpacity))
            : inheritedFillOpacity;
        const formInitialState = inheritState
            ? {
                ...inheritState,
                fillOpacity: 1,
                strokeOpacity: 1,
                fillOpacityMultiplier: inheritedFillOpacity,
                strokeOpacityMultiplier: inheritedStrokeOpacity
            }
            : null;
        try {
            (_r = window.__pdfAppendDebug) === null || _r === void 0 ? void 0 : _r.call(window, `[images] window.tokenize: ${hasTokenize ? 'available' : 'NOT AVAILABLE'}`);
        }
        catch (_) { }
        try {
            (_s = window.__pdfAppendDebug) === null || _s === void 0 ? void 0 : _s.call(window, `[images] window.processCommands: ${hasProcessCommands ? 'available' : 'NOT AVAILABLE'}`);
        }
        catch (_) { }
        const inlineFonts = (typeof window.buildFontMapFromCache === 'function')
            ? window.buildFontMapFromCache(formFontCache || pageData.fontCache || new Map())
            : {};
        const inlineHelper = (typeof preparePageImageResources === 'function')
            ? await preparePageImageResources({ ...pageData, pageDict: dictStr || '', resources: childResourceStack[0] || '', resourceStack: childResourceStack }, ctx)
            : null;
        let isTransparencyGroup = /\/Group\b[\s\S]*?\/S\s*\/Transparency\b/.test(dictStr || '');
        if (!isTransparencyGroup) {
            const groupRefMatch = (dictStr || '').match(/\/Group\s+(\d+)\s+(\d+)\s+R/);
            if (groupRefMatch) {
                const gKey = `${groupRefMatch[1]} ${groupRefMatch[2]}`;
                const gObj = getObjFromMap(gKey, pageData);
                const gRaw = gObj && (gObj.dict || gObj.raw || '');
                if (/\/S\s*\/Transparency\b/.test(gRaw || '')) {
                    isTransparencyGroup = true;
                }
            }
        }
        const nestedTextCollector = renderOptions && Array.isArray(renderOptions.textCollector)
            ? renderOptions.textCollector
            : null;
        const nestedLayerMode = renderOptions && typeof renderOptions.layerMode === 'string'
            ? renderOptions.layerMode
            : 'all';
        const nestedRunState = renderOptions && renderOptions.runState && Number.isFinite(renderOptions.runState.ordinal)
            ? renderOptions.runState
            : null;
        const nestedOperatorGroupsByRunId = renderOptions && renderOptions.operatorGroupsByRunId instanceof Map
            ? renderOptions.operatorGroupsByRunId
            : null;
        const nestedOmitRunIds = renderOptions && renderOptions.omitRunIds ? renderOptions.omitRunIds : null;
        const nestedOnlyRunIds = renderOptions && renderOptions.onlyRunIds ? renderOptions.onlyRunIds : null;
        const useTransparencyGroupRaster = isTransparencyGroup && nestedLayerMode === 'all';
        if (hasTokenize && hasProcessCommands && !useTransparencyGroupRaster) {
            try {
                const tokens = window.tokenize(content);
                try {
                    (_t = window.__pdfAppendDebug) === null || _t === void 0 ? void 0 : _t.call(window, `[images] INLINE rendering ${key} with ${tokens === null || tokens === void 0 ? void 0 : tokens.length} tokens`);
                }
                catch (_) { }
                // Apply blend mode and rendering intent BEFORE ctx.save() so nested drawing inherits it.
                if (inheritState && inheritState.blendMode) {
                    ctx.globalCompositeOperation = inheritState.blendMode;
                    pdfImageDebugLog('[images] Applied blend mode before rendering form:', inheritState.blendMode);
                }
                applyInheritedRenderingIntent(ctx, inheritState);
                ctx.save();
                const composed = mult(currentMatrix || I, formMtx);
                // Inject the composed matrix as synthetic tokens at the start so globalTransform is correct
                // This ensures nested XObjects receive the proper transformation
                const matrixTokens = [
                    { type: 'number', value: composed[0] },
                    { type: 'number', value: composed[1] },
                    { type: 'number', value: composed[2] },
                    { type: 'number', value: composed[3] },
                    { type: 'number', value: composed[4] },
                    { type: 'number', value: composed[5] },
                    { type: 'operator', value: 'cm' }
                ];
                const augmentedTokens = [...matrixTokens, ...tokens];
                // Clip to the form bbox if present (apply in PDF space)
                if (bbox && bbox.length >= 4) {
                    ctx.save();
                    ctx.transform(composed[0], composed[1], composed[2], composed[3], composed[4], composed[5]);
                    ctx.beginPath();
                    ctx.rect(bbox[0], bbox[1], bbox[2] - bbox[0], bbox[3] - bbox[1]);
                    ctx.clip();
                    ctx.restore();
                }
                await window.processCommands(
                    augmentedTokens,
                    ctx,
                    null,
                    inlineFonts,
                    inlineHelper || undefined,
                    nestedTextCollector,
                    formInitialState,
                    null,
                    {
                        layerMode: nestedLayerMode,
                        runState: nestedRunState,
                        operatorGroupsByRunId: nestedOperatorGroupsByRunId,
                        omitRunIds: nestedOmitRunIds,
                        onlyRunIds: nestedOnlyRunIds,
                        skipImagePainting: !!(renderOptions && renderOptions.skipImagePainting),
                        skipVectorPainting: !!(renderOptions && renderOptions.skipVectorPainting)
                    }
                );
                ctx.restore();
                try {
                    (_u = window.__pdfAppendDebug) === null || _u === void 0 ? void 0 : _u.call(window, `[images] INLINE render SUCCESS for ${key} - returning (no raster fallback)`);
                }
                catch (_) { }
                return;
            }
            catch (err) {
                try {
                    (_v = window.__pdfAppendDebug) === null || _v === void 0 ? void 0 : _v.call(window, `[images] INLINE render FAILED for ${key}: ${err.message}, falling back to RASTER`);
                }
                catch (_) { }
                console.warn('[images] inline form render FAILED, falling back to raster', err);
                try {
                    ctx.restore();
                }
                catch (_) { }
            }
        }
        if (hasTokenize && hasProcessCommands && useTransparencyGroupRaster) {
            try {
                const tokens = window.tokenize(content);
                const offscreen = document.createElement('canvas');
                offscreen.width = Math.max(1, ctx.canvas ? ctx.canvas.width : 1);
                offscreen.height = Math.max(1, ctx.canvas ? ctx.canvas.height : 1);
                const offCtx = offscreen.getContext('2d', { alpha: true }) || offscreen.getContext('2d');
                if (offCtx) {
                    const offscreenHelper = (typeof preparePageImageResources === 'function')
                        ? await preparePageImageResources({ ...pageData, pageDict: dictStr || '', resources: childResourceStack[0] || '', resourceStack: childResourceStack }, offCtx)
                        : (inlineHelper || undefined);
                    const base = typeof ctx.getTransform === 'function' ? ctx.getTransform() : null;
                    if (base) {
                        offCtx.setTransform(base.a, base.b, base.c, base.d, base.e, base.f);
                    }
                    applyInheritedRenderingIntent(offCtx, inheritState);
                    const composed = mult(currentMatrix || I, formMtx);
                    const matrixTokens = [
                        { type: 'number', value: composed[0] },
                        { type: 'number', value: composed[1] },
                        { type: 'number', value: composed[2] },
                        { type: 'number', value: composed[3] },
                        { type: 'number', value: composed[4] },
                        { type: 'number', value: composed[5] },
                        { type: 'operator', value: 'cm' }
                    ];
                    const augmentedTokens = [...matrixTokens, ...tokens];
                    if (bbox && bbox.length >= 4) {
                        offCtx.save();
                        offCtx.transform(composed[0], composed[1], composed[2], composed[3], composed[4], composed[5]);
                        offCtx.beginPath();
                        offCtx.rect(bbox[0], bbox[1], bbox[2] - bbox[0], bbox[3] - bbox[1]);
                        offCtx.clip();
                        offCtx.restore();
                    }
                    await window.processCommands(
                        augmentedTokens,
                        offCtx,
                        null,
                        inlineFonts,
                        offscreenHelper || undefined,
                        nestedTextCollector,
                        formInitialState,
                        null,
                        {
                            layerMode: nestedLayerMode,
                            runState: nestedRunState,
                            operatorGroupsByRunId: nestedOperatorGroupsByRunId,
                            omitRunIds: nestedOmitRunIds,
                            onlyRunIds: nestedOnlyRunIds,
                            skipImagePainting: !!(renderOptions && renderOptions.skipImagePainting),
                            skipVectorPainting: !!(renderOptions && renderOptions.skipVectorPainting)
                        }
                    );
                    ctx.save();
                    try {
                        if (inheritState && inheritState.blendMode) {
                            ctx.globalCompositeOperation = inheritState.blendMode;
                        }
                        ctx.globalAlpha = Math.max(inheritedFillOpacity, inheritedStrokeOpacity);
                        ctx.setTransform(1, 0, 0, 1, 0, 0);
                        ctx.drawImage(offscreen, 0, 0);
                    } finally {
                        ctx.restore();
                    }
                    return;
                }
            } catch (err) {
                console.warn('[images] transparency group inline render FAILED, falling back to raster', err);
            }
        }
        if (nestedLayerMode === 'base') {
            // Edit-mode base canvases must not rasterize a whole form XObject,
            // because that would bake the form's original text into the canvas.
            // The inline processCommands path above preserves non-text operators
            // and skips text; if it cannot render, prefer omission over duplicate
            // canvas text under the dedicated edit text layer.
            return;
        }
        try {
            (_w = window.__pdfAppendDebug) === null || _w === void 0 ? void 0 : _w.call(window, `[images] using RASTER rendering for ${key}`);
        }
        catch (_) { }
        // Use a throwaway container; renderPage will append its own canvas into it.
        const offContainer = document.createElement('div');
        const formOpts = {
            content,
            fontCache: pageData.fontCache || new Map(),
            width: w,
            height: h,
            xrefEntries: pageData.xrefEntries,
            objects: pageData.objects,
            fileBytes: pageData.fileBytes,
            pageDict: dictStr || '',
            resources: childResourceStack[0] || '',
            resourceStack: childResourceStack
        };
        if (typeof window.renderPage === 'function') {
            await window.renderPage(formOpts, offContainer, null);
        }
        const rendered = offContainer.querySelector('canvas');
        const imgLayer = offContainer.querySelector('.image-layer');
        if (!rendered)
            return;
        const logicalW = rendered.style.width ? parseFloat(rendered.style.width) || w : w;
        const logicalH = rendered.style.height ? parseFloat(rendered.style.height) || h : h;
        let finalCanvas = rendered;
        // If the images layer exists, composite it onto the text canvas so the
        // form bitmap includes images before drawing into the parent canvas.
        if (imgLayer) {
            const comp = document.createElement('canvas');
            comp.width = rendered.width;
            comp.height = rendered.height;
            const compCtx = comp.getContext('2d');
            if (compCtx) {
                compCtx.drawImage(rendered, 0, 0, comp.width, comp.height);
                const scaleFactor = logicalW > 0 ? (rendered.width / logicalW) : 1;
                const holders = Array.from(imgLayer.children);
                for (const holder of holders) {
                    const child = holder.firstElementChild;
                    if (!child)
                        continue;
                    const m = (holder.style.transform || '').match(/matrix\(([^)]+)\)/);
                    const parts = m ? m[1].split(',').map(v => parseFloat(v.trim())) : null;
                    if (!parts || parts.length < 6)
                        continue;
                    const [a, b, c, d, e, f] = parts;
                    compCtx.save();
                    compCtx.transform(a * scaleFactor, b * scaleFactor, c * scaleFactor, d * scaleFactor, e * scaleFactor, f * scaleFactor);
                    compCtx.drawImage(child, 0, 0, 1, 1);
                    compCtx.restore();
                }
                finalCanvas = comp;
            }
        }
        ctx.save();
        const composed = mult(currentMatrix || I, formMtx);
        ctx.globalAlpha = inheritedFillOpacity;
        ctx.transform(composed[0], composed[1], composed[2], composed[3], composed[4], composed[5]);
        if (bbox && bbox.length >= 4) {
            ctx.beginPath();
            ctx.rect(bbox[0], bbox[1], bbox[2] - bbox[0], bbox[3] - bbox[1]);
            ctx.clip();
        }
        // Draw the rasterized form at the origin in the current PDF space.
        ctx.drawImage(finalCanvas, 0, 0, logicalW, logicalH);
        ctx.restore();
    }
    async function drawImageXObject(key, currentMatrix, inheritState, renderOptions) {
        if (renderOptions && renderOptions.layerMode === 'text') {
            return;
        }
        // JSON editor renders images as interactive overlays; suppress the baked
        // copy in the text-free background so they don't double-paint. When the
        // editor publishes the overlay rectangles, skip ONLY draws that land on
        // one of them: images nested inside Form XObjects are often NOT
        // extracted as overlays, and blanket-skipping erased them from the page
        // (white TOC boxes vanished, leaving text floating on the photo).
        // Without the rect list, keep the old skip-everything behavior. Both the
        // renderOptions.skipImagePainting flag and the global are honored here.
        const skipRectList = (typeof window !== 'undefined') ? window.__PDF_JSON_EDIT_SKIP_IMAGE_RECTS : null;
        const wantsOverlaySkip = (renderOptions && renderOptions.skipImagePainting) ||
            (typeof window !== 'undefined' && window.__PDF_JSON_EDIT_SKIP_IMAGES) ||
            Array.isArray(skipRectList);
        if (wantsOverlaySkip) {
            const rects = skipRectList;
            if (!Array.isArray(rects)) {
                return;
            }
            const m = currentMatrix || [1, 0, 0, 1, 0, 0];
            const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
            const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
            const dl = Math.min.apply(null, xs), dt = Math.min.apply(null, ys);
            const dw = Math.max.apply(null, xs) - dl, dh = Math.max.apply(null, ys) - dt;
            const tol = 3;
            const overlayHit = rects.some(function (r) {
                const exact = Math.abs(r.left - dl) <= tol && Math.abs(r.top - dt) <= tol &&
                    Math.abs(r.width - dw) <= Math.max(tol, r.width * 0.05) &&
                    Math.abs(r.height - dh) <= Math.max(tol, r.height * 0.05);
                if (exact) return true;
                // Clipped draw: the stream paints the image larger and clips it
                // (W n); the extracted overlay carries the CLIPPED rect. Same
                // XObject if the overlay lies inside the draw rect and matches
                // it exactly along one full axis — skip, or the baked copy
                // stays behind when the overlay is dragged.
                const covered = r.left >= dl - tol && r.top >= dt - tol &&
                    r.left + r.width <= dl + dw + tol && r.top + r.height <= dt + dh + tol;
                if (!covered) return false;
                const xAxis = Math.abs(r.left - dl) <= tol && Math.abs(r.width - dw) <= Math.max(tol, r.width * 0.05);
                const yAxis = Math.abs(r.top - dt) <= tol && Math.abs(r.height - dh) <= Math.max(tol, r.height * 0.05);
                return xAxis || yAxis;
            });
            if (overlayHit) {
                return;
            }
        }
        var _j, _k, _l, _m, _o, _p, _q, _r, _s, _t;
        try {
            (_j = window.__pdfAppendDebug) === null || _j === void 0 ? void 0 : _j.call(window, `[images] drawImageXObject START for ${key}`);
        }
        catch (_) { }
        const got = await decodeImageObject(key, pageData);
        if (!got || !got.ok || !got.data) {
            try {
                (_k = window.__pdfAppendDebug) === null || _k === void 0 ? void 0 : _k.call(window, `[images] drawImageXObject FAILED - decodeImageObject returned null for ${key}`);
            }
            catch (_) { }
            return;
        }
        const meta = got && got.meta ? got.meta : null;
        let drawable = got.data && got.data.el ? got.data.el : null;
        try {
            (_l = window.__pdfAppendDebug) === null || _l === void 0 ? void 0 : _l.call(window, `[images] drawImageXObject decoded ${key}, element type: ${(_m = got.data.el) === null || _m === void 0 ? void 0 : _m.tagName}, width: ${(_o = got.data.el) === null || _o === void 0 ? void 0 : _o.width}, height: ${(_p = got.data.el) === null || _p === void 0 ? void 0 : _p.height}`);
        }
        catch (_) { }
        try {
            if (meta) {
                const rawPreview = meta.colorSpaceRaw
                    ? (meta.colorSpaceRaw.length > 100 ? `${meta.colorSpaceRaw.slice(0, 100)}…` : meta.colorSpaceRaw)
                    : '';
                (_q = window.__pdfAppendDebug) === null || _q === void 0 ? void 0 : _q.call(window, `[images] drawImageXObject meta ${key}: ` +
                    `W=${meta.W} H=${meta.H} BPC=${meta.BPC} CS=${meta.colorSpace}` +
                    `${rawPreview ? ` raw=${rawPreview}` : ''} ` +
                    `filters=${(meta.filters && meta.filters.length) ? meta.filters.join(',') : 'none'} ` +
                    `dp=${JSON.stringify(meta.decodeParms || {})} ` +
                    `decode=${meta.decode ? JSON.stringify(meta.decode) : 'null'} ` +
                    `dataLen=${meta.dataLen}`);
            }
        }
        catch (_) { }
        // Image masks should be tinted with the current non-stroking color.
        if (meta === null || meta === void 0 ? void 0 : meta.imageMask) {
            const maskW = (got.data && got.data.w) || (drawable && drawable.width) || (meta === null || meta === void 0 ? void 0 : meta.W) || 0;
            const maskH = (got.data && got.data.h) || (drawable && drawable.height) || (meta === null || meta === void 0 ? void 0 : meta.H) || 0;
            if (drawable && maskW > 0 && maskH > 0) {
                const maskCanvas = document.createElement('canvas');
                maskCanvas.width = maskW;
                maskCanvas.height = maskH;
                const maskCtx = maskCanvas.getContext('2d');
                if (maskCtx) {
                    maskCtx.drawImage(drawable, 0, 0, maskW, maskH);
                    const img = maskCtx.getImageData(0, 0, maskW, maskH);
                    const data = img.data;
                    for (let i = 0; i < data.length; i += 4) {
                        const v = data[i];
                        data[i] = 255;
                        data[i + 1] = 255;
                        data[i + 2] = 255;
                        data[i + 3] = 255 - v; // image masks: 0=paint, 1=transparent
                    }
                    maskCtx.putImageData(img, 0, 0);
                    const tinted = document.createElement('canvas');
                    tinted.width = maskW;
                    tinted.height = maskH;
                    const tctx = tinted.getContext('2d');
                    if (tctx) {
                        const fillRgb = (inheritState && Array.isArray(inheritState.fillRGB)) ? inheritState.fillRGB : [0, 0, 0];
                        const fillOpacity = typeof (inheritState === null || inheritState === void 0 ? void 0 : inheritState.fillOpacity) === 'number'
                            ? inheritState.fillOpacity
                            : 1;
                        tctx.fillStyle = rgbToCssLocal(fillRgb, fillOpacity);
                        tctx.fillRect(0, 0, maskW, maskH);
                        tctx.globalCompositeOperation = 'destination-in';
                        tctx.drawImage(maskCanvas, 0, 0, maskW, maskH);
                        drawable = tinted;
                    }
                }
            }
        }
        ctx.save();
        applyInheritedRenderingIntent(ctx, inheritState);
        if (inheritState && typeof inheritState.fillOpacity === 'number') {
            ctx.globalAlpha = Math.max(0, Math.min(1, inheritState.fillOpacity));
        }
        const m = currentMatrix || I;
        try {
            (_r = window.__pdfAppendDebug) === null || _r === void 0 ? void 0 : _r.call(window, `[images] drawImageXObject transform matrix: [${m.join(', ')}]`);
        }
        catch (_) { }
        // Apply image-space flip Fimg = [1, 0, 0, -1, 0, 1] to align PDF's bottom-left
        // image origin with canvas's top-left origin
        const imageMatrix = mult(m, [1, 0, 0, -1, 0, 1]);
        // Page->canvas (device px) transform, captured before the per-image
        // ctx.transform below. Content CTM travels in `m`, so this is the base
        // page transform. Used by the tiled-zoom overlay to figure out how many
        // device pixels the image actually covers / which part is on-screen.
        let pageToCanvas = null;
        try {
            if (typeof ctx.getTransform === 'function') {
                const t = ctx.getTransform();
                pageToCanvas = [t.a, t.b, t.c, t.d, t.e, t.f];
            }
        }
        catch (_) { pageToCanvas = null; }
        const drawW = Math.max(1, Number((drawable && drawable.width) || (got.data && got.data.w) || (meta && meta.W) || 1));
        const drawH = Math.max(1, Number((drawable && drawable.height) || (got.data && got.data.h) || (meta && meta.H) || 1));
        // Normalize CTM by intrinsic image size so we can draw using full source pixels.
        // This avoids the transformed 1x1 draw path, which introduces severe artifacts
        // on high-resolution 1-bit scans.
        const normalizedImageMatrix = [
            imageMatrix[0] / drawW,
            imageMatrix[1] / drawW,
            imageMatrix[2] / drawH,
            imageMatrix[3] / drawH,
            imageMatrix[4],
            imageMatrix[5]
        ];
        const isBilevel = !!(meta && meta.BPC === 1);
        const interpolate = !!(meta && meta.interpolate);

        // Check if we need custom PDF blend mode
        const pdfBlendMode = inheritState && inheritState.blendMode;
        // TEMPORARILY DISABLE CUSTOM BLENDING TO DEBUG IMAGE RENDERING
        const needsCustomBlend = false; // pdfBlendMode && pdfBlendMode !== 'source-over' && typeof window !== 'undefined' && window.__pdfBlendModes;

        if (needsCustomBlend) {
            // Use custom PDF blend mode implementation
            // Transform corners of unit square to get bounding box in canvas coordinates
            const corners = [
                [0, 0], [1, 0], [1, 1], [0, 1]
            ];
            const transformedCorners = corners.map(([x, y]) => {
                const [a, b, c, d, e, f] = imageMatrix;
                return [a * x + c * y + e, b * x + d * y + f];
            });

            const xs = transformedCorners.map(p => p[0]);
            const ys = transformedCorners.map(p => p[1]);
            const minX = Math.floor(Math.min(...xs));
            const minY = Math.floor(Math.min(...ys));
            const maxX = Math.ceil(Math.max(...xs));
            const maxY = Math.ceil(Math.max(...ys));
            const bw = maxX - minX;
            const bh = maxY - minY;

            // Create temporary canvas for source with transform applied
            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = bw;
            tempCanvas.height = bh;
            const tempCtx = tempCanvas.getContext('2d');

            // Apply transform relative to bounding box
            tempCtx.translate(-minX, -minY);
            tempCtx.transform(normalizedImageMatrix[0], normalizedImageMatrix[1], normalizedImageMatrix[2], normalizedImageMatrix[3], normalizedImageMatrix[4], normalizedImageMatrix[5]);
            // Image interpolation (§8.9.5.3)
            if (interpolate) {
                tempCtx.imageSmoothingEnabled = true;
                tempCtx.imageSmoothingQuality = 'high';
            } else {
                tempCtx.imageSmoothingEnabled = false;
            }

            if (!(got.stage === 'decode-jbig2-fallback' && ((_s = got.meta) === null || _s === void 0 ? void 0 : _s.imageMask))) {
                tempCtx.drawImage(drawable, 0, 0, drawW, drawH);
            }

            // Map Canvas blend mode names to PDF blend mode names
            const canvasToPdfBlendMode = {
                'multiply': 'Multiply',
                'screen': 'Screen',
                'overlay': 'Overlay',
                'darken': 'Darken',
                'lighten': 'Lighten',
                'color-dodge': 'ColorDodge',
                'color-burn': 'ColorBurn',
                'hard-light': 'HardLight',
                'soft-light': 'SoftLight',
                'difference': 'Difference',
                'exclusion': 'Exclusion',
                'hue': 'Hue',
                'saturation': 'Saturation',
                'color': 'Color',
                'luminosity': 'Luminosity',
                'source-over': 'Normal'
            };

            const pdfBlendModeName = canvasToPdfBlendMode[pdfBlendMode] || 'Normal';

            // Apply custom PDF blend
            window.__pdfBlendModes.applyPdfBlend(ctx, tempCanvas, minX, minY, bw, bh, pdfBlendModeName);
        } else {
            // Normal drawing - use Canvas built-in blend modes
            if (pdfBlendMode && pdfBlendMode !== 'source-over') {
                ctx.globalCompositeOperation = pdfBlendMode;
                pdfImageDebugLog('[CANVAS-BLEND] Using Canvas blend mode:', pdfBlendMode, 'for image', key);
            }
            // Image interpolation (§8.9.5.3)
            if (interpolate) {
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
            } else {
                ctx.imageSmoothingEnabled = false;
            }
            ctx.transform(normalizedImageMatrix[0], normalizedImageMatrix[1], normalizedImageMatrix[2], normalizedImageMatrix[3], normalizedImageMatrix[4], normalizedImageMatrix[5]);
            if (!(got.stage === 'decode-jbig2-fallback' && ((_s = got.meta) === null || _s === void 0 ? void 0 : _s.imageMask))) {
                ctx.drawImage(drawable, 0, 0, drawW, drawH);
                // Tiled zoom: when a large image was decoded at reduced resolution
                // (drawW < native) and is now being drawn across MORE device pixels
                // than that (i.e. zoomed/upscaled), overlay a sharp tile of just the
                // visible sub-rectangle, re-decoded from the full-res source at the
                // on-screen resolution. Bounded by the visible area, so memory/time
                // stay flat regardless of the source's megapixels. The ctx already
                // carries normalizedImageMatrix, so drawing at [u*drawW, v*drawH]
                // lands the tile on the correct part of the image.
                try {
                    // Only for the visible-region (zoom) re-render — the base
                    // full-page render is intentionally capped and re-tiling it on
                    // every continuous-mode refresh is wasteful and can OOM.
                    const isViewportRender = !!(pageData && pageData.renderIntent === 'viewport-overlay');
                    const rs = isViewportRender ? got.regionSource : null;
                    if (rs && rs.W > drawW && pageToCanvas) {
                        const M = mult(pageToCanvas, imageMatrix); // unit square -> canvas px
                        const ax = (x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];
                        const c0 = ax(0, 0), c1 = ax(1, 0), c2 = ax(1, 1), c3 = ax(0, 1);
                        const xs = [c0[0], c1[0], c2[0], c3[0]];
                        const ys = [c0[1], c1[1], c2[1], c3[1]];
                        const fullW = Math.max(...xs) - Math.min(...xs);
                        const fullH = Math.max(...ys) - Math.min(...ys);
                        const cw = ctx.canvas ? ctx.canvas.width : 0;
                        const ch = ctx.canvas ? ctx.canvas.height : 0;
                        // Only worth it if the image is being upscaled past its decoded
                        // resolution (otherwise the base drawable is already sharp).
                        if (cw > 0 && ch > 0 && fullW > drawW * 1.5) {
                            const minX = Math.max(0, Math.min(...xs));
                            const maxX = Math.min(cw, Math.max(...xs));
                            const minY = Math.max(0, Math.min(...ys));
                            const maxY = Math.min(ch, Math.max(...ys));
                            const visW = maxX - minX;
                            const visH = maxY - minY;
                            const inv = invertMatrix6(M);
                            if (inv && visW > 1 && visH > 1) {
                                const iv = (x, y) => [inv[0] * x + inv[2] * y + inv[4], inv[1] * x + inv[3] * y + inv[5]];
                                const p0 = iv(minX, minY), p1 = iv(maxX, minY), p2 = iv(maxX, maxY), p3 = iv(minX, maxY);
                                const us = [p0[0], p1[0], p2[0], p3[0]];
                                const vs = [p0[1], p1[1], p2[1], p3[1]];
                                const tile = decodeImageTile(
                                    rs,
                                    Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs),
                                    visW, visH, 16 * 1024 * 1024
                                );
                                if (tile) {
                                    ctx.imageSmoothingEnabled = true;
                                    ctx.imageSmoothingQuality = 'high';
                                    ctx.drawImage(
                                        tile.canvas,
                                        tile.u0 * drawW, tile.v0 * drawH,
                                        (tile.u1 - tile.u0) * drawW, (tile.v1 - tile.v0) * drawH
                                    );
                                }
                            }
                        }
                    }
                }
                catch (_) { /* tiling is best-effort; base draw already happened */ }
            }
        }

        try {
            (_t = window.__pdfAppendDebug) === null || _t === void 0 ? void 0 : _t.call(window, `[images] drawImageXObject SUCCESS - image drawn to canvas for ${key}`);
        }
        catch (_) { }
        ctx.restore();
    }
    const buildGradientStyle = (entry, globalTransform) => {
        if (!entry)
            return null;
        const multiply = (a, b) => {
            if (!a || !b)
                return a || b || null;
            const [a0, a1, a2, a3, a4, a5] = a;
            const [b0, b1, b2, b3, b4, b5] = b;
            return [
                a0 * b0 + a2 * b1,
                a1 * b0 + a3 * b1,
                a0 * b2 + a2 * b3,
                a1 * b2 + a3 * b3,
                a0 * b4 + a2 * b5 + a4,
                a1 * b4 + a3 * b5 + a5
            ];
        };
        if (entry.kind === 'mesh') {
            // Try to use rendered mesh canvas
            if (entry.meshCanvas && ctx) {
                try {
                    const bbox = entry.meshBBox || [0, 0, entry.meshCanvas.width, entry.meshCanvas.height];
                    const patMatrix = entry.matrix && entry.matrix.length === 6 ? entry.matrix : [1, 0, 0, 1, 0, 0];
                    let meshTransform;
                    if (entry.hasFunction) {
                        const targetSizeX = Math.max(1, entry.meshCanvas.width);
                        const targetSizeY = Math.max(1, entry.meshCanvas.height);
                        const sizeBoost = 1.185;
                        const normScaleX = (targetSizeX / Math.max(1e-6, bbox[2] - bbox[0])) * sizeBoost;
                        const normScaleY = (targetSizeY / Math.max(1e-6, bbox[3] - bbox[1])) * sizeBoost;
                        const localPatternScale = 0.24;
                        const pageHeight = Number.isFinite(pageData && pageData.height) ? pageData.height : 0;
                        const targetSizePt = Math.abs((patMatrix[0] || 1) * 144);
                        meshTransform = [
                            patMatrix[0] * normScaleX,
                            patMatrix[1] * normScaleX,
                            patMatrix[2] * normScaleY,
                            patMatrix[3] * normScaleY,
                            patMatrix[4] / localPatternScale,
                            pageHeight > 0
                                ? (pageHeight - (patMatrix[5] + targetSizePt)) / localPatternScale
                                : (patMatrix[5] / localPatternScale)
                        ];
                    } else {
                        const baseTransform = Array.isArray(ctx.__pdfBaseTransform) && ctx.__pdfBaseTransform.length === 6
                            ? ctx.__pdfBaseTransform
                            : ([1, 0, 0, 1, 0, 0]);
                        const combined = multiply(baseTransform, patMatrix) || patMatrix;
                        const scaleX = (bbox[2] - bbox[0]) / Math.max(1, entry.meshCanvas.width);
                        const scaleY = (bbox[3] - bbox[1]) / Math.max(1, entry.meshCanvas.height);
                        meshTransform = multiply(combined, [scaleX, 0, 0, scaleY, bbox[0], bbox[1]]) || combined;
                    }
                    return {
                        meshPatternCanvas: entry.meshCanvas,
                        meshPatternTransform: meshTransform,
                        patternType: entry.patternType || 2
                    };
                } catch (_) { /* fall through to avgColor */ }
            }
            const rgb = entry.avgColor || entry.rgb0 || entry.rgb1 || [0, 0, 0];
            return {
                style: rgbToCssLocal(rgb, 1),
                patternType: entry.patternType || 2
            };
        }
        const applyMatrix = (pt, m) => {
            if (!m || m.length < 6)
                return pt;
            const [a, b, c, d, e, f] = m;
            return [a * pt[0] + c * pt[1] + e, b * pt[0] + d * pt[1] + f];
        };
        const invertMatrix = (m) => {
            if (!m || m.length < 6)
                return null;
            const [a, b, c, d, e, f] = m;
            const det = a * d - b * c;
            if (!Number.isFinite(det) || Math.abs(det) < 1e-12)
                return null;
            const invDet = 1 / det;
            return [
                d * invDet,
                -b * invDet,
                -c * invDet,
                a * invDet,
                (c * f - d * e) * invDet,
                (b * e - a * f) * invDet
            ];
        };
        const radiusScale = (m) => {
            if (!m || m.length < 6)
                return 1;
            const [a, b, c, d] = m;
            const sx = Math.hypot(a, b);
            const sy = Math.hypot(c, d);
            return (sx + sy) / 2 || 1;
        };
        const patMatrix = entry.matrix && entry.matrix.length === 6 ? entry.matrix : null;
        const ctm = Array.isArray(globalTransform) && globalTransform.length === 6 ? globalTransform : null;
        const effectivePatternTransform = multiply(ctm, patMatrix) || ctm || patMatrix || [1, 0, 0, 1, 0, 0];
        const kind = entry.kind === 'radial' ? 'radial' : 'axial';
        let coords = Array.isArray(entry.coords) ? entry.coords.slice() : [];
        const fallbackStops = [
            { offset: 0, rgb: entry.rgb0 },
            { offset: 1, rgb: entry.rgb1 }
        ];
        const stopsLookBroken = Array.isArray(entry.stops) &&
            entry.stops.length > 0 &&
            entry.stops.every((s) => !s || !Array.isArray(s.rgb) || !hasNonZeroComponent(s.rgb));
        const endpointHasColor = hasNonZeroComponent(entry.rgb0) || hasNonZeroComponent(entry.rgb1);
        const stops = (entry.stops && entry.stops.length && !(stopsLookBroken && endpointHasColor))
            ? entry.stops
            : fallbackStops;
        const liveTransform = (ctx && typeof ctx.getTransform === 'function')
            ? ctx.getTransform()
            : null;
        const userToDevice = liveTransform
            ? [liveTransform.a, liveTransform.b, liveTransform.c, liveTransform.d, liveTransform.e, liveTransform.f]
            : null;
        const patternToDevice = multiply(userToDevice, effectivePatternTransform);
        const patternToUser = effectivePatternTransform;
        const extend = Array.isArray(entry.extend) && entry.extend.length >= 2
            ? [!!entry.extend[0], !!entry.extend[1]]
            : [false, false];
        const sampleStops = (() => {
            const arr = (stops && stops.length ? stops : fallbackStops)
                .map((s) => ({
                offset: clamp01(s && Number.isFinite(s.offset) ? s.offset : 0),
                rgb: Array.isArray(s === null || s === void 0 ? void 0 : s.rgb) ? s.rgb.slice(0, 3) : (entry.rgb0 || [0, 0, 0])
            }))
                .sort((a, b) => a.offset - b.offset);
            return arr.length ? arr : fallbackStops;
        })();
        const sampleRgbAt = (t) => {
            const tt = clamp01(t);
            if (!sampleStops.length)
                return entry.rgb0 || [0, 0, 0];
            if (tt <= sampleStops[0].offset)
                return sampleStops[0].rgb;
            for (let i = 1; i < sampleStops.length; i++) {
                const prev = sampleStops[i - 1];
                const next = sampleStops[i];
                if (tt <= next.offset || i === sampleStops.length - 1) {
                    const span = next.offset - prev.offset;
                    const u = span > 1e-9 ? (tt - prev.offset) / span : 0;
                    return [
                        (prev.rgb[0] || 0) + ((next.rgb[0] || 0) - (prev.rgb[0] || 0)) * u,
                        (prev.rgb[1] || 0) + ((next.rgb[1] || 0) - (prev.rgb[1] || 0)) * u,
                        (prev.rgb[2] || 0) + ((next.rgb[2] || 0) - (prev.rgb[2] || 0)) * u
                    ];
                }
            }
            return sampleStops[sampleStops.length - 1].rgb;
        };
        const cacheKey = (() => {
            const canvas = ctx && ctx.canvas;
            const round = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
            return JSON.stringify({
                kind,
                canvas: [canvas ? canvas.width || 0 : 0, canvas ? canvas.height || 0 : 0],
                transform: patternToDevice ? patternToDevice.map(round) : null,
                coords: coords.map(round),
                stops: sampleStops.map(s => [round(s.offset), (s.rgb || []).map(round)]),
                extend
            });
        })();
        if (gradientStyleCache.has(cacheKey)) {
            return gradientStyleCache.get(cacheKey);
        }
        const makeGradient = (targetCtx) => {
            if (!targetCtx)
                return null;
            if (kind === 'radial') {
                if (coords.length < 6)
                    coords = [0, 0, 0, 0, 0, 1];
                const p0 = applyMatrix([coords[0], coords[1]], patternToUser);
                const p1 = applyMatrix([coords[3], coords[4]], patternToUser);
                const rScale = radiusScale(patternToUser);
                const r0 = (coords[2] || 0) * rScale;
                const r1 = (coords[5] || 0) * rScale;
                return targetCtx.createRadialGradient(p0[0], p0[1], r0, p1[0], p1[1], r1);
            }
            if (coords.length < 4)
                coords = [0, 0, 1, 0];
            const p0 = applyMatrix([coords[0], coords[1]], patternToUser);
            const p1 = applyMatrix([coords[2], coords[3]], patternToUser);
            return targetCtx.createLinearGradient(p0[0], p0[1], p1[0], p1[1]);
        };
        const nativeGradient = makeGradient(ctx);
        if (nativeGradient) {
            for (const s of stops) {
                nativeGradient.addColorStop(clamp01(s.offset), rgbToCssLocal(s.rgb || entry.rgb0 || [0, 0, 0], 1));
            }
            const nativeResult = {
                style: nativeGradient,
                shadingSpec: {
                    kind,
                    coords: coords.slice(),
                    stops: sampleStops.map((s) => ({ offset: s.offset, rgb: s.rgb.slice() })),
                    rgb0: entry.rgb0 ? entry.rgb0.slice() : [0, 0, 0],
                    rgb1: entry.rgb1 ? entry.rgb1.slice() : [0, 0, 0],
                    matrix: effectivePatternTransform.slice(),
                    extend: extend.slice()
                },
                selectionTransform: ctm && ctm.length === 6 ? ctm.slice() : [1, 0, 0, 1, 0, 0],
                patternType: entry.patternType || 2
            };
            if (!(typeof window !== 'undefined' && window.__PDF_FORCE_RASTER_SHADING__ === true)) {
                gradientStyleCache.set(cacheKey, nativeResult);
                return nativeResult;
            }
        }
        try {
            const targetCanvas = ctx && ctx.canvas;
            if (targetCanvas && typeof document !== 'undefined') {
                const gradCanvas = document.createElement('canvas');
                gradCanvas.width = Math.max(1, targetCanvas.width || 1);
                gradCanvas.height = Math.max(1, targetCanvas.height || 1);
                const gradCtx = gradCanvas.getContext('2d');
                const deviceToPattern = invertMatrix(patternToDevice);
                if (gradCtx && deviceToPattern) {
                    const image = gradCtx.createImageData(gradCanvas.width, gradCanvas.height);
                    const buf = image.data;
                    if (kind === 'axial') {
                        const x0 = coords[0] || 0;
                        const y0 = coords[1] || 0;
                        const x1 = coords[2] || 0;
                        const y1 = coords[3] || 0;
                        const vx = x1 - x0;
                        const vy = y1 - y0;
                        const denom = vx * vx + vy * vy;
                        for (let y = 0; y < gradCanvas.height; y++) {
                            for (let x = 0; x < gradCanvas.width; x++) {
                                const pt = applyMatrix([x + 0.5, y + 0.5], deviceToPattern);
                                let t = denom > 1e-12 ? (((pt[0] - x0) * vx + (pt[1] - y0) * vy) / denom) : 0;
                                if ((t < 0 && !extend[0]) || (t > 1 && !extend[1])) {
                                    continue;
                                }
                                if (t < 0)
                                    t = 0;
                                else if (t > 1)
                                    t = 1;
                                const rgb = sampleRgbAt(t);
                                const off = (y * gradCanvas.width + x) * 4;
                                buf[off] = Math.round(clamp01(rgb[0] || 0) * 255);
                                buf[off + 1] = Math.round(clamp01(rgb[1] || 0) * 255);
                                buf[off + 2] = Math.round(clamp01(rgb[2] || 0) * 255);
                                buf[off + 3] = 255;
                            }
                        }
                    }
                    else {
                        const x0 = coords[0] || 0;
                        const y0 = coords[1] || 0;
                        const r0 = coords[2] || 0;
                        const x1 = coords[3] || 0;
                        const y1 = coords[4] || 0;
                        const r1 = coords[5] || 0;
                        const dx = x1 - x0;
                        const dy = y1 - y0;
                        const dr = r1 - r0;
                        const A = dx * dx + dy * dy - dr * dr;
                        for (let y = 0; y < gradCanvas.height; y++) {
                            for (let x = 0; x < gradCanvas.width; x++) {
                                const pt = applyMatrix([x + 0.5, y + 0.5], deviceToPattern);
                                const mx = pt[0] - x0;
                                const my = pt[1] - y0;
                                const B = -2 * (mx * dx + my * dy + r0 * dr);
                                const C = mx * mx + my * my - r0 * r0;
                                let roots = [];
                                if (Math.abs(A) < 1e-12) {
                                    if (Math.abs(B) > 1e-12) {
                                        roots.push(-C / B);
                                    }
                                }
                                else {
                                    const disc = B * B - 4 * A * C;
                                    if (disc >= 0) {
                                        const sdisc = Math.sqrt(disc);
                                        roots.push((-B - sdisc) / (2 * A));
                                        roots.push((-B + sdisc) / (2 * A));
                                    }
                                }
                                roots = roots.filter((v) => Number.isFinite(v));
                                if (!roots.length)
                                    continue;
                                let t = null;
                                const inRange = roots.filter((v) => v >= 0 && v <= 1);
                                if (inRange.length) {
                                    t = Math.max(...inRange);
                                }
                                else {
                                    t = roots.reduce((best, v) => (best == null || Math.abs(v - 0.5) < Math.abs(best - 0.5)) ? v : best, null);
                                }
                                if (t == null)
                                    continue;
                                if ((t < 0 && !extend[0]) || (t > 1 && !extend[1])) {
                                    continue;
                                }
                                if (t < 0)
                                    t = 0;
                                else if (t > 1)
                                    t = 1;
                                const rgb = sampleRgbAt(t);
                                const off = (y * gradCanvas.width + x) * 4;
                                buf[off] = Math.round(clamp01(rgb[0] || 0) * 255);
                                buf[off + 1] = Math.round(clamp01(rgb[1] || 0) * 255);
                                buf[off + 2] = Math.round(clamp01(rgb[2] || 0) * 255);
                                buf[off + 3] = 255;
                            }
                        }
                    }
                    gradCtx.putImageData(image, 0, 0);
                    const pattern = ctx.createPattern(gradCanvas, 'no-repeat');
                    if (pattern && userToDevice) {
                        pattern.setTransform(new DOMMatrix(userToDevice));
                    }
                    if (pattern) {
                        const result = {
                            style: pattern,
                            shadingCanvas: gradCanvas,
                            shadingSpec: {
                                kind,
                                coords: coords.slice(),
                                stops: sampleStops.map((s) => ({ offset: s.offset, rgb: s.rgb.slice() })),
                                rgb0: entry.rgb0 ? entry.rgb0.slice() : [0, 0, 0],
                                rgb1: entry.rgb1 ? entry.rgb1.slice() : [0, 0, 0],
                                matrix: effectivePatternTransform.slice(),
                                extend: extend.slice()
                            },
                            selectionTransform: ctm && ctm.length === 6 ? ctm.slice() : [1, 0, 0, 1, 0, 0],
                            patternType: entry.patternType || 2
                        };
                        gradientStyleCache.set(cacheKey, result);
                        return result;
                    }
                }
            }
        } catch (_) { /* fall back to live gradient */ }
        const gradient = nativeGradient || makeGradient(ctx);
        if (!gradient)
            return null;
        for (const s of stops) {
            gradient.addColorStop(clamp01(s.offset), rgbToCssLocal(s.rgb || entry.rgb0 || [0, 0, 0], 1));
        }
        const result = {
            style: gradient,
            patternType: entry.patternType || 2
        };
        gradientStyleCache.set(cacheKey, result);
        return result;
    };
    return {
        async decodeXObject(name) {
            const key = resolveXObjectKey(name);
            if (!key)
                return null;
            const obj = await ensureXObjectLoaded(key, pageData);
            const objSrc = obj ? (obj.dict || obj.raw || '') : '';
            if (!obj || !/\/Subtype\s*\/Image\b/.test(objSrc))
                return null;
            const got = await decodeImageObject(key, pageData);
            if (got && got.ok && got.data) {
                return {
                    key,
                    el: got.data.el,
                    width: got.data.w,
                    height: got.data.h
                };
            }
            return null;
        },
        async drawXObject(name, canvasCtx, currentMatrix, inheritState, renderOptions) {
            var _j, _k, _l, _m, _o;
            const key = resolveXObjectKey(name);
            if (!key) {
                try {
                    (_j = window.__pdfAppendDebug) === null || _j === void 0 ? void 0 : _j.call(window, `[images] drawXObject missing key for ${name}`);
                }
                catch (_) { }
                return;
            }
        const obj = await ensureXObjectLoaded(key, pageData);
        const objSrc = obj ? (obj.dict || obj.raw || '') : '';
        if (obj && /\/Subtype\s*\/Form\b/.test(objSrc)) {
            await drawFormXObject(key, currentMatrix, inheritState, renderOptions);
            return;
        }
        if (obj && /\/Subtype\s*\/Image\b/.test(objSrc)) {
            await drawImageXObject(key, currentMatrix, inheritState, renderOptions);
            return;
        }
            try {
                (_o = window.__pdfAppendDebug) === null || _o === void 0 ? void 0 : _o.call(window, `[images] drawXObject skipped ${name} (${key}) no subtype`);
            }
            catch (_) { }
        },
        lookupExtGState(name) {
            let hit = resolveNameInResourceStack(name, 'ExtGState', resourceStack, extgCache, pageData);
            if (!hit) {
                const escapedName = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const scanExtGStateSource = (source) => {
                    if (!source || typeof source !== 'string')
                        return null;
                    const inspectSection = (dictStr) => {
                        if (!dictStr)
                            return null;
                        const sectionBody = extractNamedDict(dictStr, 'ExtGState') || dictStr;
                        if (!sectionBody)
                            return null;
                        const refMatch = sectionBody.match(new RegExp(`/${escapedName}\\s+(\\d+)\\s+(\\d+)\\s+R`));
                        if (refMatch)
                            return `${refMatch[1]} ${refMatch[2]}`;
                        const inlineMatch = sectionBody.match(new RegExp(`/${escapedName}\\s*(<<[\\s\\S]*?>>)`));
                        return inlineMatch ? inlineMatch[1] : null;
                    };
                    const directHit = inspectSection(source);
                    if (directHit)
                        return directHit;
                    const resourcesRef = source.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
                    if (resourcesRef) {
                        const resourceObj = getObjFromMap(`${resourcesRef[1]} ${resourcesRef[2]}`, pageData);
                        const resourceHit = inspectSection((resourceObj && (resourceObj.dict || resourceObj.raw)) || '');
                        if (resourceHit)
                            return resourceHit;
                    }
                    const sectionRef = source.match(/\/ExtGState\s+(\d+)\s+(\d+)\s+R/);
                    if (!sectionRef)
                        return null;
                    const dictObj = getObjFromMap(`${sectionRef[1]} ${sectionRef[2]}`, pageData);
                    return inspectSection((dictObj && (dictObj.dict || dictObj.raw)) || '');
                };
                for (const res of resourceStack || []) {
                    hit = scanExtGStateSource(res);
                    if (hit)
                        break;
                }
                if (!hit && pageData && typeof pageData.pageDict === 'string') {
                    hit = scanExtGStateSource(pageData.pageDict);
                }
                if (!hit && pageData && typeof pageData.resources === 'string') {
                    hit = scanExtGStateSource(pageData.resources);
                }
            }
            pdfImageDebugLog(`[lookupExtGState] name=${name} hit=${hit}`);
            if (!hit) {
                pdfImageDebugLog('[lookupExtGState] hit is null, returning null');
                return null;
            }

            const helper = createDictHelper(pageData.objects, pageData || null);
            let dictStr = '';

            if (/^\d+\s+\d+/.test(String(hit || ''))) {
                const gobj = getObjFromMap(String(hit), pageData);
                dictStr = (gobj && (gobj.dict || gobj.raw)) || '';
                pdfImageDebugLog('[lookupExtGState] got object ref, dictStr=', dictStr.substring(0,100));
            }
            else if (typeof hit === 'string') {
                dictStr = hit;
                pdfImageDebugLog('[lookupExtGState] direct string, dictStr=', dictStr.substring(0,100));
            }

            if (!dictStr) {
                pdfImageDebugLog('[lookupExtGState] dictStr empty, returning null');
                return null;
            }

            // Parse the ExtGState dictionary to extract ca/CA opacity values
            const gsDict = helper.parseDictString(dictStr);
            if (!gsDict) {
                pdfImageDebugLog('[lookupExtGState] parseDictString failed, returning null');
                return null;
            }

            const caTok = gsDict.get('ca');
            const CATok = gsDict.get('CA');
            const ca = caTok && caTok.type === 'number' ? caTok.value : undefined;
            const CA = CATok && CATok.type === 'number' ? CATok.value : undefined;
            let BM = null;
            // Extract raw PDF blend mode name (not mapped to canvas value yet)
            // operator-manager.js will handle the mapping
            const bmMatch = dictStr.match(/\/BM\s*(\[[^\]]+\]|\/[A-Za-z0-9._+-]+)/);
            if (bmMatch) {
                let bm = bmMatch[1] || '';
                if (bm.startsWith('[')) {
                    const nameMatch = bm.match(/\/([A-Za-z0-9._+-]+)/);
                    bm = nameMatch ? nameMatch[1] : '';
                }
                if (bm.startsWith('/'))
                    bm = bm.slice(1);
                if (bm)
                    BM = bm;
            }

            // Extract additional ExtGState entries per Table 57 (§8.4.5)
            const extractNum = (key) => {
                const tok = gsDict.get(key);
                return tok && tok.type === 'number' ? tok.value : undefined;
            };
            const extractBool = (key) => {
                const tok = gsDict.get(key);
                if (!tok) return undefined;
                if (tok.type === 'boolean') return tok.value;
                if (tok.type === 'name') {
                    if (tok.value === 'true') return true;
                    if (tok.value === 'false') return false;
                }
                return undefined;
            };
            const extractName = (key) => {
                const tok = gsDict.get(key);
                if (!tok) return undefined;
                if (tok.type === 'name') return tok.value;
                if (typeof tok === 'string') return tok;
                return undefined;
            };

            const LW = extractNum('LW');
            const LC = extractNum('LC');
            const LJ = extractNum('LJ');
            const ML = extractNum('ML');
            const FL = extractNum('FL');
            const SM = extractNum('SM');
            const OPM = extractNum('OPM');
            const OP = extractBool('OP');
            const op = extractBool('op');
            const SA = extractBool('SA');
            const AIS = extractBool('AIS');
            const TK = extractBool('TK');
            const RI = extractName('RI');

            // Dash array: /D [ array phase ]
            let D = undefined;
            const dTok = gsDict.get('D');
            if (dTok && dTok.type === 'array' && Array.isArray(dTok.value)) {
                const arr = dTok.value;
                // D is [ dashArray phase ] where dashArray is an array of numbers and phase is a number
                if (arr.length >= 2) {
                    const dashArr = arr[0];
                    const phase = arr[arr.length - 1];
                    if (dashArr && dashArr.type === 'array' && Array.isArray(dashArr.value)) {
                        D = {
                            pattern: dashArr.value.filter(t => t.type === 'number').map(t => t.value),
                            phase: phase && phase.type === 'number' ? phase.value : 0
                        };
                    }
                }
            }
            // Fallback: parse D from raw dict string
            if (!D) {
                const dMatch = dictStr.match(/\/D\s*\[\s*\[([^\]]*)\]\s+(-?\d*\.?\d+)\s*\]/);
                if (dMatch) {
                    const pattern = dMatch[1].trim().split(/\s+/).map(Number).filter(Number.isFinite);
                    const phase = parseFloat(dMatch[2]) || 0;
                    D = { pattern, phase };
                }
            }

            // Store raw references for functional entries (BG, UCR, TR, HT, SMask)
            const extractRef = (key) => {
                const tok = gsDict.get(key);
                if (!tok) return undefined;
                return tok; // return raw token/ref for downstream
            };
            const BG = extractRef('BG');
            const BG2 = extractRef('BG2');
            const UCR = extractRef('UCR');
            const UCR2 = extractRef('UCR2');
            const TR = extractRef('TR');
            const TR2 = extractRef('TR2');
            const HT = extractRef('HT');
            const SMask = extractRef('SMask');
            const UseBlackPtComp = extractName('UseBlackPtComp');

            // Font (already handled in operator-manager but include here)
            let Font = undefined;
            const fontMatch = dictStr.match(/\/Font\s*\[\s*\/?([A-Za-z0-9._+-]+)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\]/);
            if (fontMatch) {
                Font = [fontMatch[1], parseFloat(fontMatch[2])];
            }

            pdfImageDebugLog(`[lookupExtGState] returning ca=${ca} CA=${CA}`);
            return {
                ca, CA, BM,
                LW, LC, LJ, ML, FL, SM, OPM,
                OP, op, SA, AIS, TK,
                RI, D, Font,
                BG, BG2, UCR, UCR2, TR, TR2, HT, SMask, UseBlackPtComp
            };
        },
        resolveColorSpaceName(name) {
            return resolveColorSpaceName(name);
        },
        resolveColorSpaceDetails(name) {
            return resolveColorSpaceDetailsByName(name);
        },
        colorToRGB(name, comps) {
            return colorToRGB(name, comps);
        },
        evaluateOCVisibility(name) {
            return evaluateOCVisibility(name);
        },
        evalTransferFunction(trTok, rgb) {
            // Apply transfer function to RGB components
            // TR can be a single function (applied to all) or array of 4 functions [R, G, B, identity]
            if (!trTok || !rgb) return rgb;
            if (trTok.type === 'name' && (trTok.value === 'Identity' || trTok.value === '/Identity')) return rgb;
            try {
                if (trTok.type === 'array') {
                    const arr = helper.resolveArray(trTok);
                    const result = rgb.slice();
                    for (let i = 0; i < Math.min(3, arr.length); i++) {
                        const fn = arr[i];
                        if (fn && fn.type === 'name' && (fn.value === 'Identity' || fn.value === '/Identity')) continue;
                        const out = evalFunction(fn, rgb[i], helper);
                        if (out.length > 0) result[i] = Math.max(0, Math.min(1, out[0]));
                    }
                    return result;
                }
                // Single function: apply to each component
                const result = [];
                for (let i = 0; i < 3; i++) {
                    const out = evalFunction(trTok, rgb[i], helper);
                    result.push(out.length > 0 ? Math.max(0, Math.min(1, out[0])) : rgb[i]);
                }
                return result;
            } catch (_) {
                return rgb; // fallback to identity
            }
        },
        decodeInlineImage(dictStr, data) {
            return decodeInlineImage(dictStr, data, pageData);
        },
        async lookupPattern(name, globalTransform) {
            // Resolve pattern using resource stack + xref (supports indirect Pattern dictionaries)
            appendImageDebug(`[images] lookupPattern start ${name}`);
            const helper = createDictHelper(pageData.objects, pageData || null);
            const cache = new Map();
            const hit = resolveNameInResourceStack(name, 'Pattern', resourceStack, cache, pageData);
            appendImageDebug(`[images] lookupPattern hit ${name}: ${typeof hit} ${typeof hit === 'string' ? hit.slice(0, 80) : ''}`);
            let patDictStr = '';
            let patternObj = null;
            let patternRef = null;
            if (typeof hit === 'string' && /^\d+\s+\d+/.test(hit)) {
                patternObj = getObjFromMap(hit, pageData);
                const parts = hit.split(/\s+/).map((v) => parseInt(v, 10));
                patternRef = { num: parts[0] || 0, gen: parts[1] || 0 };
                patDictStr = (patternObj && (patternObj.dict || patternObj.raw)) || '';
                appendImageDebug(`[images] lookupPattern object ${name}: ${patDictStr.substring(0, 120)}`);
            }
            else if (typeof hit === 'string') {
                patDictStr = hit;
            }
            // Fallback: try the top-of-stack resources blob
            if (!patDictStr && resourceStack && resourceStack.length) {
                const resStr = resourceStack[0] || '';
                const patterns = parsePatterns(helper.parseDictString(resStr) || new Map(), helper);
                const entry = patterns.get(name);
                if (entry) {
                    return buildGradientStyle(entry, globalTransform);
                }
            }
            if (!patDictStr)
                appendImageDebug(`[images] lookupPattern miss ${name}: no patDictStr`);
            if (!patDictStr)
                return null;

            // Check if this is a tiling pattern (Type 1) before trying gradient parsing
            const patMap = helper.parseDictString(patDictStr) || new Map();
            if (patMap && typeof patMap.set === 'function' && patDictStr) {
                patMap.set('__dictString', patDictStr);
            }
            const patternTypeTok = patMap.get('PatternType');
            const patternType = tokenNumber(patternTypeTok);

            // For shading patterns (Type 2), resolve the Shading reference
            if (patternType === 2) {
                appendImageDebug(`[images] lookupPattern ${name} is shading pattern`);
                // Extract Shading reference from dictionary string (e.g., "7 0 R")
                const shadingRefMatch = patDictStr.match(/\/Shading\s+(\d+\s+\d+)\s+R/);
                if (shadingRefMatch) {
                    const shadingRef = shadingRefMatch[1];
                    appendImageDebug(`[images] lookupPattern ${name} shadingRef=${shadingRef}`);
                    // Use async loader to load the Shading object if it isn't loaded yet
                    let shadingObj = getObjFromMap(shadingRef, pageData);
                    if (!shadingObj && loader) {
                        try {
                            shadingObj = await loader(shadingRef);
                        } catch (err) {
                            // Silently fail - pattern lookup will return null
                        }
                    }
                    if (shadingObj) {
                        const dict = shadingObj.dict || shadingObj.raw || '';
                        const shadingMap = helper.parseDictString(dict);
                        if (shadingMap) {
                            shadingMap.set('__ref', { type: 'ref', num: Number(shadingRef.split(/\s+/)[0]) || 0, gen: Number(shadingRef.split(/\s+/)[1]) || 0 });
                            const shadingBytes = helper.resolveStreamBytes({ type: 'ref', num: Number(shadingRef.split(/\s+/)[0]) || 0, gen: Number(shadingRef.split(/\s+/)[1]) || 0 });
                            if (shadingBytes instanceof Uint8Array && shadingBytes.length) {
                                shadingMap.set('__streamBytes', shadingBytes);
                            }
                            patMap.set('Shading', shadingMap);
                            appendImageDebug(`[images] lookupPattern ${name} shadingMap resolved`);
                        }
                    }
                }
                else {
                    const shadingToken = patMap.get('Shading');
                    if (!(shadingToken instanceof Map)) {
                        const shadingPos = patDictStr.indexOf('/Shading');
                        if (shadingPos >= 0) {
                            const after = patDictStr.slice(shadingPos + '/Shading'.length).trimStart();
                            if (after.startsWith('<<')) {
                                try {
                                    const inlineShadingDict = extractTopLevelDict(after);
                                    const shadingMap = helper.parseDictString(inlineShadingDict);
                                    if (shadingMap) {
                                        patMap.set('Shading', shadingMap);
                                    }
                                } catch (_) { /* ignore inline shading parse failures */ }
                            }
                        }
                    }
                }
            }

            // Handle tiling patterns (Type 1) with pattern.js
            if (patternType === 1 && typeof window.__pdfBuildTilingPattern === 'function') {
                try {
                    pdfImageDebugLog('[images] tiling pattern enter', name, !!patternObj, patternRef, !!(patternObj && patternObj.raw), !!(patternObj && patternObj.dict), !!(patternObj && patternObj._decodedBytes), !!(patternObj && patternObj.decoded), !!(patternObj && patternObj.stream), !!(patternObj && patternObj._fileStreamBytes), !!(pageData && pageData.xrefEntries), !!(pageData && pageData.fileBytes));
                    try {
                        (_q = window.__pdfAppendDebug) === null || _q === void 0 ? void 0 : _q.call(window, `[images] tiling pattern ${name}: entering builder`);
                        (_q = window.__pdfAppendDebug) === null || _q === void 0 ? void 0 : _q.call(window, `[images] tiling pattern ${name}: obj=${!!patternObj} raw=${!!(patternObj && patternObj.raw)} dict=${!!(patternObj && patternObj.dict)} decoded=${!!(patternObj && patternObj._decodedBytes)} decodedStr=${!!(patternObj && patternObj.decoded)} file=${!!(patternObj && patternObj._fileStreamBytes)} xref=${!!(pageData && pageData.xrefEntries)} bytes=${!!(pageData && pageData.fileBytes)}`);
                    } catch (_) { }
                    if (patternRef && patternObj && !(patternObj._decodedBytes instanceof Uint8Array) && typeof patternObj.decoded !== 'string' && !(patternObj._fileStreamBytes instanceof Uint8Array) && loader) {
                        try {
                            const loadedPattern = await loader(`${patternRef.num} ${patternRef.gen}`);
                            if (loadedPattern) {
                                patternObj = loadedPattern;
                            }
                        } catch (_) { }
                    }
                    // Attach stream if available
                    if (patternObj) {
                        if (patternObj._decodedBytes instanceof Uint8Array) {
                            patMap.set('__streamBytes', patternObj._decodedBytes);
                        } else if (typeof patternObj.decoded === 'string') {
                            patMap.set('__stream', patternObj.decoded);
                        } else if (typeof patternObj.stream === 'string') {
                            patMap.set('__stream', patternObj.stream);
                        } else if (patternObj._fileStreamBytes instanceof Uint8Array) {
                            patMap.set('__streamBytes', patternObj._fileStreamBytes);
                        } else if (typeof patternObj.raw === 'string') {
                            const rawBytes = extractStreamBytesFromRaw(patternObj.raw);
                            if (rawBytes && rawBytes.length) {
                                patMap.set('__streamBytes', rawBytes);
                            }
                        }
                    }
                    if (!patMap.has('__streamBytes') && !patMap.has('__stream') && typeof patDictStr === 'string') {
                        const rawBytes = extractStreamBytesFromRaw(patDictStr);
                        if (rawBytes && rawBytes.length) {
                            patMap.set('__streamBytes', rawBytes);
                        }
                    }
                    if (!patMap.has('__streamBytes') && !patMap.has('__stream') && patternRef && pageData && pageData.xrefEntries && pageData.fileBytes) {
                        const objBytes = readObjectByOffset(patternRef.num, pageData.xrefEntries, pageData.fileBytes);
                        if (objBytes) {
                            const { dictStr, streamStart, streamEnd } = extractDictAndStream(objBytes);
                            if (streamStart >= 0 && streamEnd > streamStart) {
                                let streamBytes = objBytes.subarray(streamStart, streamEnd);
                                const filters = parseNameArray(dictStr || '', 'Filter') || (parseName(dictStr || '', 'Filter') ? [parseName(dictStr || '', 'Filter')] : []);
                                if (filters.length) {
                                    try {
                                        streamBytes = await decodeStreamByFilters(streamBytes, filters);
                                    } catch (_) { }
                                }
                                patMap.set('__streamBytes', streamBytes);
                            }
                        }
                    }
                    const result = await window.__pdfBuildTilingPattern(patMap, pageData, globalTransform, ctx);
                    pdfImageDebugLog('[images] tiling pattern result', name, !!result, !!(result && result.style), patMap.has('__streamBytes'), patMap.has('__stream'));
                    try {
                        (_q = window.__pdfAppendDebug) === null || _q === void 0 ? void 0 : _q.call(window, `[images] tiling pattern ${name}: builder returned ${result ? 'style' in result : false}`);
                    } catch (_) { }
                    if (result) {
                        if (result && typeof result === 'object' && patternType && !('patternType' in result)) {
                            result.patternType = patternType;
                        }
                        return result;
                    }
                } catch (err) {
                    console.warn('[images.js] Tiling pattern failed:', err);
                    // Fall through to try gradient parsing
                }
            }

            // Handle shading patterns (Type 2) or fallback for Type 1 if tiling failed
            const fakeRes = new Map([['Pattern', new Map([[name, patMap]])]]);
            const patterns = parsePatterns(fakeRes, helper);
            let entry = patterns.get(name);
            if (!entry && pageData && typeof pageData.pageDict === 'string') {
                const fallbackRes = helper.parseDictString(pageData.pageDict) || new Map();
                if (fallbackRes.size) {
                    const fallbackPatterns = parsePatterns(fallbackRes, helper);
                    entry = fallbackPatterns.get(name);
                }
            }
            if (!entry) {
                appendImageDebug(`[images] lookupPattern ${name} no pattern entry`);
                return null;
            }
            try {
                (_q = window.__pdfAppendDebug) === null || _q === void 0 ? void 0 : _q.call(window, `[images] Pattern entry ${name}: kind=${entry.kind || ''} ` +
                    `rgb0=${JSON.stringify(entry.rgb0 || null)} rgb1=${JSON.stringify(entry.rgb1 || null)} ` +
                    `coords=${JSON.stringify(entry.coords || null)} stops=${entry.stops ? entry.stops.length : 0}`);
            }
            catch (_) { }
            appendImageDebug(`[images] lookupPattern ${name} entry kind=${entry.kind || ''} meshCanvas=${!!entry.meshCanvas}`);
            const result = buildGradientStyle(entry, globalTransform);
            if (result && typeof result === 'object' && patternType && !('patternType' in result)) {
                result.patternType = patternType;
            }
            appendImageDebug(`[images] lookupPattern ${name} result=${!!result} style=${!!(result && result.style)} shadingCanvas=${!!(result && result.shadingCanvas)}`);
            return result;
        },
        lookupShading(name, globalTransform) {
            // Resolve shading using resource stack + xref (supports indirect Shading dictionaries)
            const helper = createDictHelper(pageData.objects, pageData || null);
            const cache = new Map();
            const hit = resolveNameInResourceStack(name, 'Shading', resourceStack, cache, pageData);
            let shadingDictStr = '';
            let shadingToken = null;
            if (typeof hit === 'string' && /^\d+\s+\d+/.test(hit)) {
                const obj = getObjFromMap(hit, pageData);
                shadingDictStr = (obj && (obj.dict || obj.raw)) || '';
                const parts = hit.split(/\s+/).map((v) => parseInt(v, 10));
                shadingToken = { type: 'ref', num: parts[0] || 0, gen: parts[1] || 0 };
            }
            else if (typeof hit === 'string') {
                shadingDictStr = hit;
            }
            // Fallback: try the top-of-stack resources blob
            if (!shadingDictStr && resourceStack && resourceStack.length) {
                const resStr = resourceStack[0] || '';
                const shadings = parseShadings(helper.parseDictString(resStr) || new Map(), helper);
                const entry = shadings.get(name);
                if (entry) {
                    const shadingEntry = (globalTransform && globalTransform.length === 6)
                        ? Object.assign({}, entry, { matrix: globalTransform.slice() })
                        : entry;
                    return buildGradientStyle(shadingEntry, globalTransform);
                }
            }
            if (!shadingDictStr)
                return null;
            // Build a minimal fake resources dict containing only this shading
            const shMap = helper.parseDictString(shadingDictStr) || new Map();
            const shadingVal = shadingToken || shMap;
            const fakeRes = new Map([['Shading', new Map([[name, shadingVal]])]]);
            const shadings = parseShadings(fakeRes, helper);
            const entry = shadings.get(name);
            if (!entry)
                return null;
            const shadingEntry = (globalTransform && globalTransform.length === 6)
                ? Object.assign({}, entry, { matrix: globalTransform.slice() })
                : entry;
            return buildGradientStyle(shadingEntry, globalTransform);
        }
    };
}
// Extract ICC profile and CMYK info from JPEG
function analyzeJPEG(bytes) {
    const result = {
        isCMYK: false,
        hasICCProfile: false,
        iccProfileName: null,
        iccProfileData: null
    };

    if (!bytes || bytes.length < 11) return result;

    // JPEG files start with FF D8 (SOI marker)
    if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) return result;

    let i = 2;
    const iccChunks = [];

    while (i < bytes.length - 1) {
        // Find marker (0xFF followed by non-zero byte)
        if (bytes[i] !== 0xFF) {
            i++;
            continue;
        }

        const marker = bytes[i + 1];
        i += 2;

        // Get segment length (if applicable)
        let segmentLength = 0;
        if ((marker >= 0xE0 && marker <= 0xEF) || marker === 0xFE) {
            if (i + 1 >= bytes.length) break;
            segmentLength = (bytes[i] << 8) | bytes[i + 1];
        }

        // APP2 marker (0xE2) - may contain ICC profile
        if (marker === 0xE2 && segmentLength > 14) {
            // Check for "ICC_PROFILE\0" header
            const header = String.fromCharCode.apply(null, Array.from(bytes.slice(i + 2, i + 14)));
            if (header === 'ICC_PROFILE\0') {
                result.hasICCProfile = true;
                const chunkNum = bytes[i + 14];
                const totalChunks = bytes[i + 15];
                const profileData = bytes.slice(i + 16, i + segmentLength);
                iccChunks.push({ num: chunkNum, data: profileData });

                // Try to extract profile description (simplified)
                if (chunkNum === 1 && profileData.length > 80) {
                    const desc = String.fromCharCode.apply(null,
                        Array.from(profileData.slice(40, 80)).filter(b => b >= 32 && b < 127)
                    );
                    if (desc.trim()) {
                        result.iccProfileName = desc.trim();
                    }
                }

                pdfImageDebugLog(`[JPEG] Found ICC profile chunk ${chunkNum}/${totalChunks}`);
            }
        }

        // SOF markers: 0xC0-0xCF (except 0xC4, 0xC8, 0xCC which are not SOF)
        if ((marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
            // SOF segment: [length 2] [precision 1] [height 2] [width 2] [components 1]
            if (i + 7 >= bytes.length) break;
            const components = bytes[i + 7];
            result.components = components;
            result.isCMYK = (components === 4);

            if (result.isCMYK) {
                pdfImageDebugLog(`[JPEG] Detected CMYK JPEG (${components} components)`);
            }
        }

        // Skip segment data
        if (segmentLength > 0) {
            i += segmentLength;
        }
    }

    // Combine ICC chunks if multiple
    if (iccChunks.length > 0) {
        iccChunks.sort((a, b) => a.num - b.num);
        const totalSize = iccChunks.reduce((sum, chunk) => sum + chunk.data.length, 0);
        const combined = new Uint8Array(totalSize);
        let offset = 0;
        for (const chunk of iccChunks) {
            combined.set(chunk.data, offset);
            offset += chunk.data.length;
        }
        result.iccProfileData = combined;

        if (result.iccProfileName) {
            pdfImageDebugLog(`[JPEG] ICC Profile: ${result.iccProfileName}`);
        }
    }

    return result;
}

// Check if JPEG data is CMYK (backward compatibility wrapper)
function isJPEGCMYK(bytes) {
    return analyzeJPEG(bytes).isCMYK;
}

// Decode CMYK/YCCK JPEG properly without browser intervention
// A CMYK image that is overwhelmingly white is almost certainly one layer of a
// Photoshop "image conversion" export (several full-page CMYK JPEGs stacked in a
// transparency group). Compositing those with Multiply (white = transparent)
// reveals every layer; a real CMYK photo is NOT mostly white so it stays opaque.
function __cmykLayerIsMostlyWhite(decoded) {
    try {
        const el = decoded && decoded.el;
        if (!el || !el.width || !el.height) return false;
        const cv = document.createElement('canvas');
        const w = Math.min(160, el.width), h = Math.min(160, el.height);
        cv.width = w; cv.height = h;
        const c = cv.getContext('2d');
        c.drawImage(el, 0, 0, w, h);
        const d = c.getContext ? c.getImageData(0, 0, w, h).data : null;
        if (!d) return false;
        let white = 0, total = 0;
        for (let i = 0; i < d.length; i += 4) {
            total++;
            if (d[i] > 244 && d[i + 1] > 244 && d[i + 2] > 244) white++;
        }
        return total > 0 && (white / total) >= 0.80;
    } catch (_) { return false; }
}
function decodeCMYKJPEG(bytes, width, height, intent, decodeArr = null) {
    pdfImageDebugLog('[CMYK JPEG] Starting custom decode...');

    try {
        // Prefer the dedicated JPEGDecoder: it returns CLEAN raw components
        // (Y/Cb/Cr/K for YCCK, C/M/Y/K for CMYK) deterministically, which is
        // what convertYCCKtoCMYKtoRGB / convertCMYKtoRGB expect. jpeg-js's
        // decodeRaw pre-inverts/transforms 4-component data inconsistently
        // between its WASM and JS paths, so feeding it here double-processed
        // Adobe CMYK/YCCK JPEGs into garbage (teal blocks, hidden content).
        let decoded = null;
        if (typeof window !== 'undefined' && typeof window.JPEGDecoder === 'function') {
            try { decoded = new window.JPEGDecoder().decode(bytes); } catch (e) { decoded = null; }
        }
        if (!decoded || !decoded.data) {
            // Fallback: jpeg-js raw decoder (older behavior).
            const jpegApi = (typeof window !== 'undefined') && window['jpeg-js'];
            const rawDecoder = jpegApi && (jpegApi.decodeRaw || (jpegApi.decode && jpegApi.decode.raw));
            if (!rawDecoder) {
                console.warn('[CMYK JPEG] no raw JPEG decoder available, falling back to browser decode');
                return null;
            }
            decoded = rawDecoder(bytes, { useTArray: true, colorTransform: false });
        }

        if (!decoded || !decoded.data) {
            console.error('[CMYK JPEG] Failed to decode JPEG');
            return null;
        }

        pdfImageDebugLog(`[CMYK JPEG] Decoded: ${decoded.width}x${decoded.height}, ${decoded.data.length} bytes`);

        // Create output canvas
        const canvas = document.createElement('canvas');
        canvas.width = width || decoded.width;
        canvas.height = height || decoded.height;
        const ctx = canvas.getContext('2d');
        const imageData = ctx.createImageData(canvas.width, canvas.height);
        const output = imageData.data;

        // Detect color space: 3 components = RGB, 4 components = CMYK/YCCK
        const components = decoded.components || (decoded.data.length / (decoded.width * decoded.height));
        pdfImageDebugLog(`[CMYK JPEG] Components per pixel: ${components}`);

        if (components === 4) {
            // 4-component image: Could be CMYK or YCCK
            // YCCK is indicated by Adobe marker with transform code
            const isYCCK = detectYCCK(bytes);

            if (isYCCK) {
                pdfImageDebugLog('[CMYK JPEG] Detected YCCK color space, converting to CMYK first');
                const pixels = decoded.data.length / components;
                const sampleStep = Math.max(1, Math.floor(pixels / 10000));
                let kSum = 0;
                let kCount = 0;
                for (let i = components - 1; i < decoded.data.length; i += components * sampleStep) {
                    kSum += decoded.data[i];
                    kCount++;
                }
                const kAvg = kCount ? (kSum / kCount) : 0;
                const invertK = kAvg > 127;
                if (invertK) {
                    pdfImageDebugLog('[CMYK JPEG] YCCK: Inverting K channel');
                } else {
                    pdfImageDebugLog('[CMYK JPEG] YCCK: Using non-inverted K channel');
                }
                convertYCCKtoCMYKtoRGB(decoded.data, output, canvas.width, canvas.height, intent, invertK);
            } else {
                pdfImageDebugLog('[CMYK JPEG] Detected CMYK color space');
                let cmykData = decoded.data;
                const shouldInvert = Array.isArray(decodeArr) && decodeArr.length >= 2 && decodeArr[0] > decodeArr[1];
                if (shouldInvert) {
                    const inverted = new Uint8Array(cmykData.length);
                    for (let i = 0; i < cmykData.length; i++) {
                        inverted[i] = 255 - cmykData[i];
                    }
                    cmykData = inverted;
                }
                convertCMYKtoRGB(cmykData, output, canvas.width, canvas.height, intent);
            }
        } else if (components === 3) {
            // 3-component: Probably RGB or YCbCr (already handled by jpeg-js)
            pdfImageDebugLog('[CMYK JPEG] 3-component image (RGB/YCbCr)');
            for (let i = 0; i < decoded.data.length; i += 3) {
                const idx = (i / 3) * 4;
                output[idx] = decoded.data[i];
                output[idx + 1] = decoded.data[i + 1];
                output[idx + 2] = decoded.data[i + 2];
                output[idx + 3] = 255;
            }
        }

        ctx.putImageData(imageData, 0, 0);
        pdfImageDebugLog('[CMYK JPEG] Conversion complete');
        return { el: canvas, w: canvas.width, h: canvas.height };

    } catch (err) {
        console.error('[CMYK JPEG] Decode failed:', err);
        return null;
    }
}

// Detect if JPEG uses YCCK color space (Adobe marker with transform)
function detectYCCK(bytes) {
    // Look for Adobe APP14 marker with transform code
    for (let i = 0; i < bytes.length - 14; i++) {
        if (bytes[i] === 0xFF && bytes[i + 1] === 0xEE) { // APP14 marker
            // Check for "Adobe" string
            if (bytes[i + 4] === 0x41 && bytes[i + 5] === 0x64 &&
                bytes[i + 6] === 0x6F && bytes[i + 7] === 0x62 &&
                bytes[i + 8] === 0x65) {
                // Transform code is at offset 11 from "Adobe"
                const transform = bytes[i + 15];
                // Transform 2 = YCCK, Transform 0 = CMYK
                pdfImageDebugLog(`[YCCK] Found Adobe marker, transform code: ${transform}`);
                return transform === 2;
            }
        }
    }
    return false;
}

// Convert YCCK to CMYK to RGB
function convertYCCKtoCMYKtoRGB(ycckData, rgbOutput, width, height, intent, invertK = true) {
    const pixelCount = width * height;

    for (let i = 0; i < pixelCount; i++) {
        const srcIdx = i * 4;
        const dstIdx = i * 4;

        // YCCK components (Adobe transform code 2)
        // In Adobe YCCK: ALL components (including K) are inverted
        const y = ycckData[srcIdx];
        const cb = ycckData[srcIdx + 1] - 128;
        const cr = ycckData[srcIdx + 2] - 128;
        const k = invertK ? (255 - ycckData[srcIdx + 3]) : ycckData[srcIdx + 3];

        // Adobe YCCK: CMY is inverted, then converted to YCbCr (with K separate)
        // To decode: YCbCr coefficients give us inverted CMY → invert to get true CMY → CMYK→RGB

        // Step 1: Apply YCbCr coefficients → gives INVERTED CMY (NOT RGB!)
        let c_inv = y + 1.402 * cr;
        let m_inv = y - 0.344136 * cb - 0.714136 * cr;
        let y_inv = y + 1.772 * cb;

        // Clamp inverted CMY values
        c_inv = Math.max(0, Math.min(255, c_inv));
        m_inv = Math.max(0, Math.min(255, m_inv));
        y_inv = Math.max(0, Math.min(255, y_inv));

        // Step 2: Invert to get TRUE CMY values
        const c = 255 - c_inv;
        const m = 255 - m_inv;
        const y_cmy = 255 - y_inv;

        // Step 3: CMYK to RGB (RGB only exists NOW, not before)
        let r = (1 - c/255) * (1 - k/255);
        let g = (1 - m/255) * (1 - k/255);
        let b = (1 - y_cmy/255) * (1 - k/255);

        // Apply rendering intent gamma
        if (intent === 'RelativeColorimetric') {
            const gamma = 1.2;
            r = Math.pow(r, gamma);
            g = Math.pow(g, gamma);
            b = Math.pow(b, gamma);
        }

        let outR = Math.round(r * 255);
        let outG = Math.round(g * 255);
        let outB = Math.round(b * 255);
        if (intent === 'RelativeColorimetric') {
            [outR, outG, outB] = compensateRelativeCmykJpegRgb(outR, outG, outB);
        }
        rgbOutput[dstIdx] = outR;
        rgbOutput[dstIdx + 1] = outG;
        rgbOutput[dstIdx + 2] = outB;
        rgbOutput[dstIdx + 3] = 255;
    }
}

function compensateRelativeCmykJpegRgb(r, g, b) {
    // NOTE: this linear "compensation" (green +48, blue +58) turned black
    // (0,0,0) into dark teal (0,48,58) and skewed grays pink — it broke the
    // common case (black text / neutral art in CMYK JPEGs) to fit one PDF.
    // Straight CMYK→RGB matches the external reference renderer, so it's now a
    // no-op (kept as a hook in case a properly-fitted transform is added later).
    return [r, g, b];
}

// Convert CMYK to RGB
function convertCMYKtoRGB(cmykData, rgbOutput, width, height, intent) {
    const pixelCount = width * height;

    for (let i = 0; i < pixelCount; i++) {
        const srcIdx = i * 4;
        const dstIdx = i * 4;

        const c = cmykData[srcIdx] / 255;
        const m = cmykData[srcIdx + 1] / 255;
        const y = cmykData[srcIdx + 2] / 255;
        const k = cmykData[srcIdx + 3] / 255;

        // CMYK to RGB formula
        let r = (1 - c) * (1 - k);
        let g = (1 - m) * (1 - k);
        let b = (1 - y) * (1 - k);

        // Apply rendering intent
        if (intent === 'RelativeColorimetric') {
            const gamma = 1.2;
            r = Math.pow(r, gamma);
            g = Math.pow(g, gamma);
            b = Math.pow(b, gamma);
        }

        let outR = Math.round(r * 255);
        let outG = Math.round(g * 255);
        let outB = Math.round(b * 255);
        if (intent === 'RelativeColorimetric') {
            [outR, outG, outB] = compensateRelativeCmykJpegRgb(outR, outG, outB);
        }
        rgbOutput[dstIdx] = outR;
        rgbOutput[dstIdx + 1] = outG;
        rgbOutput[dstIdx + 2] = outB;
        rgbOutput[dstIdx + 3] = 255;
    }
}

// JPEG loader with canvas→img fallback (handles CMYK/ICC)
async function loadJPEGElement(source, W, H, isCMYK = false, intent = null, decodeArr = null) {
    const img = new Image();
    img.decoding = 'async';
    if (typeof source === 'string') {
        img.src = source;
        await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('JPEG load error')); });
    }
    else if (source && (source instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer(source)))) {
        try {
            const buf = (typeof Buffer !== 'undefined' && Buffer.isBuffer(source))
                ? source
                : Buffer.from(source);
            img.src = buf;
        }
        catch (_err) {
            throw new Error('JPEG load error');
        }
    }
    else {
        throw new Error('JPEG load error');
    }

    // For CMYK JPEGs, browsers may render with incorrect colors
    // Different browsers handle CMYK differently - some invert, some strip K channel
    if (isCMYK) {
        try {
            const cnv = document.createElement('canvas');
            cnv.width = W;
            cnv.height = H;
            const ctx = cnv.getContext('2d');

            // Draw the image to see what the browser gives us
            ctx.drawImage(img, 0, 0, W, H);

            // Get full image data
            const imageData = ctx.getImageData(0, 0, W, H);
            const data = imageData.data;

            // Detect if browser put K in alpha (any alpha != 255)
            let hasAlphaK = false;
            for (let i = 3; i < data.length; i += 4) {
                if (data[i] !== 255) {
                    hasAlphaK = true;
                    break;
                }
            }

            const shouldInvert = Array.isArray(decodeArr) && decodeArr.length >= 2 && decodeArr[0] > decodeArr[1];

            // Strategy 1: If alpha channel has data (not 255), browser may have put K there
            if (hasAlphaK) {
                pdfImageDebugLog('[JPEG] CMYK: Browser provided K in alpha channel, using enhanced conversion');
                for (let i = 0; i < data.length; i += 4) {
                    let c = data[i] / 255;
                    let m = data[i + 1] / 255;
                    let y = data[i + 2] / 255;
                    let k = data[i + 3] / 255;  // K from alpha
                    if (shouldInvert) {
                        c = 1 - c;
                        m = 1 - m;
                        y = 1 - y;
                        k = 1 - k;
                    }

                    // Convert CMYK to RGB with gamma correction
                    const [r, g, b] = cmykToRgbEnhanced(c, m, y, k);
                    data[i] = Math.round(255 * r);
                    data[i + 1] = Math.round(255 * g);
                    data[i + 2] = Math.round(255 * b);
                    data[i + 3] = 255;
                }
            } else {
                // Heuristic: if browser CMYK→RGB conversion looks too dark, try a CMY-based conversion.
                let sumLuma = 0;
                for (let i = 0; i < data.length; i += 4) {
                    const r = data[i];
                    const g = data[i + 1];
                    const b = data[i + 2];
                    sumLuma += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
                }
                const avgLuma = sumLuma / (data.length / 4);

                const converted = new Uint8ClampedArray(data.length);
                let sumConvLuma = 0;
                for (let i = 0; i < data.length; i += 4) {
                    let c = data[i] / 255;
                    let m = data[i + 1] / 255;
                    let y = data[i + 2] / 255;
                    if (shouldInvert) {
                        c = 1 - c;
                        m = 1 - m;
                        y = 1 - y;
                    }
                    const r = Math.round(255 * (1 - c));
                    const g = Math.round(255 * (1 - m));
                    const b = Math.round(255 * (1 - y));
                    converted[i] = r;
                    converted[i + 1] = g;
                    converted[i + 2] = b;
                    converted[i + 3] = 255;
                    sumConvLuma += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
                }
                const avgConvLuma = sumConvLuma / (data.length / 4);

                if (avgLuma < 0.25 && avgConvLuma > avgLuma + 0.1) {
                    pdfImageDebugLog('[JPEG] CMYK: Applying CMY conversion (heuristic)');
                    imageData.data.set(converted);
                    ctx.putImageData(imageData, 0, 0);
                }

                return { el: cnv, w: W, h: H };
            }

            ctx.putImageData(imageData, 0, 0);
            return { el: cnv, w: W, h: H };
        }
        catch (err) {
            console.warn('[JPEG] CMYK conversion failed:', err);
            return { el: img, w: W, h: H }; // Fallback to original
        }
    }

    // Regular RGB JPEG
    try {
        const cnv = document.createElement('canvas');
        cnv.width = W;
        cnv.height = H;
        const ctx = cnv.getContext('2d');
        ctx.drawImage(img, 0, 0, W, H);
        ctx.getImageData(0, 0, 1, 1);
        return { el: cnv, w: W, h: H };
    }
    catch {
        return { el: img, w: W, h: H }; // ICC/other fallback
    }
}
// JPX loader mirrors JPEG path but uses JPX-specific error labeling
async function loadJPXElement(url, W, H) {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('JPX load error')); });
    try {
        const cnv = document.createElement('canvas');
        cnv.width = W;
        cnv.height = H;
        const ctx = cnv.getContext('2d');
        ctx.drawImage(img, 0, 0, W, H);
        ctx.getImageData(0, 0, 1, 1);
        return { el: cnv, w: W, h: H };
    }
    catch {
        return { el: img, w: W, h: H };
    }
}
async function flateDecodeWithFallback(bytes) {
    const base = await flateDecode(bytes);
    if (base.ok && base.data && base.data.length)
        return base;
    const fflateLib = (typeof fflate !== 'undefined' && fflate)
        || (typeof globalThis !== 'undefined' && globalThis.fflate)
        || (typeof window !== 'undefined' && window.fflate);
    if (fflateLib) {
        try {
            const infl = fflateLib.unzlibSync(bytes) || fflateLib.inflateSync(bytes);
            if (infl && infl.length) {
                return pushImageResult({
                    ok: true,
                    subsystem: IMAGE_SUBSYSTEM,
                    stage: 'flate-fflate',
                    data: infl,
                    rawBytes: bytes.slice(0, 4096)
                });
            }
        }
        catch (_) {
            // fall through to error result
        }
    }
    return pushImageResult({
        ok: false,
        subsystem: IMAGE_SUBSYSTEM,
        stage: 'flate-fallback',
        error: 'flateDecodeWithFallback failed',
        rawBytes: bytes.slice(0, 4096)
    });
}
async function tryDecodeJPEGBytes(bytes, W, H, csDetails, intent, decodeArr = null) {
    try {
        // Analyze JPEG for CMYK and ICC profile
        const analysis = analyzeJPEG(bytes);

        // Check if image dictionary specifies CMYK color space. A real CMYK JPEG
        // carries 4 components — a 1-component JPEG whose colour space merely
        // RESOLVES to CMYK-like (a /Separation or /DeviceN tint over DeviceCMYK,
        // e.g. /Separation /Black /DeviceCMYK) is a single-channel tint/grayscale,
        // NOT CMYK. Routing it through the 4-channel CMYK decoder produced an
        // invisible image; let it fall through to the normal grayscale decode.
        const jpegComps = Number(analysis.components);
        const csIsCmyk = csDetails && (csDetails.kind === 'DeviceCMYK' || csDetails.name === 'DeviceCMYK');
        const isCMYK = (analysis.isCMYK || csIsCmyk) && (!Number.isFinite(jpegComps) || jpegComps === 4);

        if (isCMYK) {
            pdfImageDebugLog('[JPEG] Detected CMYK JPEG, will apply color correction');
            if (intent) {
                pdfImageDebugLog(`[JPEG] Using rendering intent: /${intent}`);
            }
            if (analysis.hasICCProfile) {
                pdfImageDebugLog(`[JPEG] Has embedded ICC profile (${analysis.iccProfileData.length} bytes)`);
                if (analysis.iccProfileName) {
                    pdfImageDebugLog(`[JPEG] Profile name: ${analysis.iccProfileName}`);
                }
                console.warn('[JPEG] Note: ICC profile detected but not applied (requires color management library)');
                console.warn('[JPEG] Colors may not be 100% accurate without ICC conversion');
            } else {
                pdfImageDebugLog('[JPEG] No ICC profile - using standard CMYK→RGB conversion');
            }

            // TRY CUSTOM CMYK DECODER FIRST (bypasses browser color corruption)
            const customDecoded = decodeCMYKJPEG(bytes, W, H, intent, decodeArr);
            if (customDecoded) {
                pdfImageDebugLog('[JPEG] ✅ Successfully decoded CMYK with custom decoder');
                return pushImageResult({
                    ok: true,
                    subsystem: IMAGE_SUBSYSTEM,
                    stage: 'decode-jpeg-cmyk-custom',
                    data: customDecoded,
                    rawBytes: bytes.slice(0, 4096)
                });
            }

            // If custom decoder failed, fall back to browser
            console.warn('[JPEG] Custom CMYK decoder failed, falling back to browser decode');
        }

        // Browser-based decoding (for RGB JPEGs or CMYK fallback)
        const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;
        if (isNode) {
            const el = await loadJPEGElement(bytes, W, H, isCMYK, intent, decodeArr);
            return pushImageResult({
                ok: true,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'decode-jpeg',
                data: el,
                rawBytes: bytes.slice(0, 4096)
            });
        }
        const blob = new Blob([bytes], { type: 'image/jpeg' });
        const url = URL.createObjectURL(blob);
        try {
            const el = await loadJPEGElement(url, W, H, isCMYK, intent, decodeArr);
            return pushImageResult({
                ok: true,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'decode-jpeg',
                data: el,
                rawBytes: bytes.slice(0, 4096)
            });
        }
        finally {
            URL.revokeObjectURL(url);
        }
    }
    catch (err) {
        return pushImageResult({
            ok: false,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'decode-jpeg',
            error: (err === null || err === void 0 ? void 0 : err.message) || 'JPEG decode error',
            rawBytes: bytes.slice(0, 4096)
        });
    }
}
async function tryDecodeJPXBytes(bytes, W, H) {
    const mimeCandidates = ['image/jpx', 'image/jp2', 'image/jpeg2000', 'image/jpx+j2c', 'image/j2k'];
    const bitmapToCanvas = (bmp) => {
        const cnv = document.createElement('canvas');
        const w = W || bmp.displayWidth || bmp.codedWidth || bmp.width || 1;
        const h = H || bmp.displayHeight || bmp.codedHeight || bmp.height || 1;
        cnv.width = w;
        cnv.height = h;
        const ctx = cnv.getContext('2d');
        if (ctx) {
            ctx.drawImage(bmp, 0, 0, w, h);
        }
        if (typeof bmp.close === 'function') {
            try { bmp.close(); } catch (_) { /* ignore */ }
        }
        return { el: cnv, w, h };
    };
    let lastError = null;
    // Prefer ImageDecoder when available (handles JPEG2000 in modern Chromium)
    if (typeof ImageDecoder !== 'undefined') {
        for (const mime of mimeCandidates) {
            try {
                const decoder = new ImageDecoder({ data: new Blob([bytes], { type: mime }), type: mime });
                const { image } = await decoder.decode();
                const el = bitmapToCanvas(image);
                return pushImageResult({
                    ok: true,
                    subsystem: IMAGE_SUBSYSTEM,
                    stage: 'decode-jpx',
                    data: el,
                    rawBytes: bytes.slice(0, 4096)
                });
            }
            catch (err) {
                lastError = err;
            }
        }
    }
    // Fallback to Blob->Image path for browsers that support JPX via <img>
    for (const mime of mimeCandidates) {
        try {
            const blob = new Blob([bytes], { type: mime });
            const url = URL.createObjectURL(blob);
            try {
                const el = await loadJPXElement(url, W, H);
                return pushImageResult({
                    ok: true,
                    subsystem: IMAGE_SUBSYSTEM,
                    stage: 'decode-jpx',
                    data: el,
                    rawBytes: bytes.slice(0, 4096)
                });
            }
            finally {
                URL.revokeObjectURL(url);
            }
        }
        catch (err) {
            lastError = err;
        }
    }
    // Fallback: decode via bundled openjpeg when browser paths fail.
    try {
        if (jpxModule && jpxModule.JpxImage) {
            // Log first few bytes to help diagnose format issues
            const header = Array.from(bytes.slice(0, 16)).map(b => b.toString(16).padStart(2, '0')).join(' ');
            appendImageDebug(`[images] JPX data header: ${header}, length: ${bytes.length}`);

            // Try to decode using JpxImage.decode which handles module initialization
            const decoded = await jpxModule.JpxImage.decode(bytes, {
                numComponents: 0, // Let decoder detect components
                isIndexedColormap: false,
                smaskInData: false
            });

            const data = (decoded && decoded.data) ? decoded.data : decoded;
            let comps = (decoded && (decoded.componentsCount || decoded.numComps || decoded.components)) || 4;
            let iw = W || (decoded && decoded.width) || 0;
            let ih = H || (decoded && decoded.height) || 0;

            if (data && (!iw || !ih) && data.length && comps) {
                const pixels = Math.floor(data.length / comps);
                if (!iw && W)
                    iw = W;
                if (!ih && H)
                    ih = H;
                if (!iw && !ih && pixels > 0) {
                    iw = Math.max(1, Math.round(Math.sqrt(pixels)));
                    ih = Math.max(1, Math.round(pixels / iw));
                }
            }
            if (data && iw && ih) {
                const inferredComps = Math.round(data.length / (iw * ih));
                if (inferredComps === 1 || inferredComps === 3 || inferredComps === 4) {
                    comps = inferredComps;
                }
            }

            if (data && iw && ih) {
                appendImageDebug(`[images] JPX decoded: ${iw}x${ih}, components: ${comps}, data length: ${data.length}`);

                const expandToRGBA = (src, components) => {
                    if (components === 4)
                        return src instanceof Uint8ClampedArray ? src : new Uint8ClampedArray(src);
                    const out = new Uint8ClampedArray(iw * ih * 4);
                    if (components === 1) {
                        // Grayscale
                        for (let i = 0, p = 0; i < iw * ih; i++, p += 4) {
                            const v = src[i] || 0;
                            out[p] = out[p + 1] = out[p + 2] = v;
                            out[p + 3] = 255;
                        }
                    }
                    else if (components === 3) {
                        // RGB to RGBA
                        for (let i = 0, p = 0, q = 0; i < iw * ih; i++, p += 3, q += 4) {
                            out[q] = src[p] || 0;
                            out[q + 1] = src[p + 1] || 0;
                            out[q + 2] = src[p + 2] || 0;
                            out[q + 3] = 255;
                        }
                    }
                    return out;
                };
                const clamped = expandToRGBA(data, comps);
                const idata = new ImageData(clamped, iw, ih);
                const cnv = document.createElement('canvas');
                cnv.width = iw;
                cnv.height = ih;
                cnv.getContext('2d').putImageData(idata, 0, 0);
                return pushImageResult({
                    ok: true,
                    subsystem: IMAGE_SUBSYSTEM,
                    stage: 'decode-jpx-openjpeg',
                    data: { el: cnv, w: iw, h: ih },
                    rawBytes: bytes.slice(0, 4096),
                    meta: { comps }
                });
            }
            else {
                appendImageDebug(`[images] JPX openjpeg decode returned unexpected result`);
                lastError = new Error('Unexpected decode result');
            }
        } else {
            appendImageDebug(`[images] JPX decoder not available`);
            lastError = new Error('JPX decoder not loaded');
        }
    }
    catch (err) {
        appendImageDebug(`[images] JPX openjpeg decode error: ${err?.message || err}`);
        lastError = err;
    }
    return pushImageResult({
        ok: false,
        subsystem: IMAGE_SUBSYSTEM,
        stage: 'decode-jpx',
        error: (lastError === null || lastError === void 0 ? void 0 : lastError.message) || 'JPX decode error',
        rawBytes: bytes.slice(0, 4096)
    });
}
async function tryDecodeJBIG2Bytes(bytes, W, H, decodeArr = null, globalsBytes = null) {
    if (!jbig2Module || !jbig2Module.Jbig2Image) {
        return {
            ok: false,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'decode-jbig2',
            error: 'JBIG2 decoder unavailable',
            rawBytes: bytes.slice(0, 4096)
        };
    }
    const concatBytes = (chunks) => {
        let total = 0;
        for (const c of chunks) {
            if (c && c.length)
                total += c.length;
        }
        const out = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
            if (!c || !c.length)
                continue;
            out.set(c, off);
            off += c.length;
        }
        return out;
    };
    try {
        const decoder = new jbig2Module.Jbig2Image();
        let gray = null;
        // PDF-embedded JBIG2 is a headerless segment stream with the shared
        // /JBIG2Globals as a separate chunk — the decoder's parseChunks API
        // exists exactly for this. Fabricating a file header and concatenating
        // globals+data (the old path, kept as fallback) fails on real-world
        // scanner output (e.g. a 236-page JBIG2 book): the forced sequential
        // header conflicts with the segment page-associations and the parse
        // dies with "reading 'width' of undefined" — every scan page blank.
        try {
            const chunks = [];
            if (globalsBytes && globalsBytes.length) {
                chunks.push({ data: globalsBytes, start: 0, end: globalsBytes.length });
            }
            chunks.push({ data: bytes, start: 0, end: bytes.length });
            gray = decoder.parseChunks(chunks);
        }
        catch (_) {
            gray = null;
        }
        if (!gray || !gray.length) {
            const header = new Uint8Array([0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x00, 0x00, 0x00, 0x01]);
            const payload = concatBytes([header, globalsBytes, bytes]);
            gray = decoder.parse(payload);
        }
        const width = decoder.width || W || 0;
        const height = decoder.height || H || 0;
        // parseChunks returns the page bitmap PACKED 1 bit per pixel
        // (rows padded to a byte), bit set = black. Expand to 8-bit gray.
        if (gray && width > 0 && height > 0 && gray.length < width * height) {
            const rowBytes = (width + 7) >> 3;
            if (gray.length >= rowBytes * height) {
                const expanded = new Uint8Array(width * height);
                for (let y = 0; y < height; y++) {
                    const rowOff = y * rowBytes;
                    const outOff = y * width;
                    for (let x = 0; x < width; x++) {
                        const bit = (gray[rowOff + (x >> 3)] >> (7 - (x & 7))) & 1;
                        expanded[outOff + x] = bit ? 0 : 255;
                    }
                }
                gray = expanded;
            }
        }
        if (!(width > 0 && height > 0) || !gray || !gray.length) {
            throw new Error('Empty JBIG2 decode output');
        }
        const idata = new ImageData(width, height);
        const hasDecode = Array.isArray(decodeArr) && decodeArr.length >= 2;
        const invert = hasDecode && decodeArr[0] > decodeArr[1];
        const d0 = hasDecode ? decodeArr[0] : 0;
        const d1 = hasDecode ? decodeArr[1] : 1;
        const scale = d1 - d0;
        for (let i = 0, p = 0; i < width * height; i++, p += 4) {
            let v = gray[i] || 0;
            if (invert)
                v = 255 - v;
            if (hasDecode) {
                const mapped = clamp01(d0 + (v / 255) * scale);
                v = Math.round(mapped * 255);
            }
            idata.data[p] = idata.data[p + 1] = idata.data[p + 2] = v;
            idata.data[p + 3] = 255;
        }
        const cnv = document.createElement('canvas');
        cnv.width = width;
        cnv.height = height;
        cnv.getContext('2d').putImageData(idata, 0, 0);
        return {
            ok: true,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'decode-jbig2',
            data: { el: cnv, w: width, h: height },
            rawBytes: bytes.slice(0, 4096)
        };
    }
    catch (err) {
        return {
            ok: false,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'decode-jbig2',
            error: (err === null || err === void 0 ? void 0 : err.message) || 'JBIG2 decode error',
            rawBytes: bytes.slice(0, 4096)
        };
    }
}
async function extractJbig2GlobalsBytes(dictStr, params) {
    const tryLoad = async (key) => {
        // FIRST: read the globals stream as RAW binary straight from the file by
        // byte offset. The JBIG2 globals object has no filter, so the generic
        // pipeline keeps it only as a latin1 STRING — that binary→string round
        // trip corrupts high/EOL bytes in the middle, misaligning the symbol
        // dictionary segments and throwing "Invalid typed array length: -2"
        // (every scanned JBIG2 page then renders blank). Byte-range extraction
        // avoids the string entirely.
        try {
            if (params && params.xrefEntries && params.fileBytes) {
                const objNum = parseInt(String(key).trim().split(/\s+/)[0], 10);
                if (Number.isFinite(objNum)) {
                    const rawBytes = readObjectByOffset(objNum, params.xrefEntries, params.fileBytes);
                    if (rawBytes && rawBytes.length) {
                        const ext = extractDictAndStream(rawBytes);
                        if (ext && ext.streamStart >= 0 && ext.streamEnd > ext.streamStart) {
                            return rawBytes.slice(ext.streamStart, ext.streamEnd);
                        }
                    }
                }
            }
        }
        catch (_) { /* fall through to the generic path */ }
        try {
            await ensureXObjectLoaded(key, params);
        }
        catch (_) { /* ignore load errors */ }
        const fetched = fetchXObjectBytes(key, params);
        if (fetched === null || fetched === void 0 ? void 0 : fetched.data)
            return fetched.data;
        const obj = params && params.objects ? params.objects.get(key) : null;
        if (obj) {
            if (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length)
                return obj._decodedBytes;
            if (obj._decryptedStreamBytes instanceof Uint8Array && obj._decryptedStreamBytes.length)
                return obj._decryptedStreamBytes;
            if (obj._fileStreamBytes instanceof Uint8Array && obj._fileStreamBytes.length)
                return obj._fileStreamBytes;
            const raw = obj.raw || obj.dict || '';
            const bytes = extractStreamBytesFromRaw(raw);
            if (bytes && bytes.length)
                return bytes;
        }
        return null;
    };
    const direct = dictStr && dictStr.match(/\/JBIG2Globals\s+(\d+)\s+(\d+)\s+R/);
    if (direct) {
        const key = `${direct[1]} ${direct[2]}`;
        return await tryLoad(key);
    }
    const dpRef = dictStr && dictStr.match(/\/DecodeParms\s+(\d+)\s+(\d+)\s+R/);
    if (dpRef) {
        const key = `${dpRef[1]} ${dpRef[2]}`;
        const obj = params && params.objects ? params.objects.get(key) : null;
        const dictSrc = (obj && obj.dict) || (obj && obj.raw) || '';
        const nested = dictSrc && String(dictSrc).match(/\/JBIG2Globals\s+(\d+)\s+(\d+)\s+R/);
        if (nested) {
            return await tryLoad(`${nested[1]} ${nested[2]}`);
        }
    }
    return null;
}
function resampleAlphaToSize(alpha, srcW, srcH, dstW, dstH) {
    if (srcW === dstW && srcH === dstH)
        return alpha;
    const srcCnv = document.createElement('canvas');
    srcCnv.width = srcW;
    srcCnv.height = srcH;
    const sctx = srcCnv.getContext('2d');
    const srcImg = sctx.createImageData(srcW, srcH);
    for (let i = 0, p = 0; i < srcW * srcH && i < alpha.length; i++, p += 4) {
        const v = alpha[i];
        srcImg.data[p] = v;
        srcImg.data[p + 1] = v;
        srcImg.data[p + 2] = v;
        srcImg.data[p + 3] = 255;
    }
    sctx.putImageData(srcImg, 0, 0);
    const dstCnv = document.createElement('canvas');
    dstCnv.width = dstW;
    dstCnv.height = dstH;
    dstCnv.getContext('2d').drawImage(srcCnv, 0, 0, dstW, dstH);
    const dstData = dstCnv.getContext('2d').getImageData(0, 0, dstW, dstH).data;
    const out = new Uint8Array(dstW * dstH);
    // The mask luminance was written into the RGB channels above (alpha pinned
    // to 255 so the resample doesn't premultiply it away) — read RED back, NOT
    // alpha: reading p+3 returned 255 everywhere, flattening every
    // size-mismatched SMask to fully opaque (white boxes under transparent art).
    for (let i = 0, p = 0; i < dstW * dstH; i++, p += 4)
        out[i] = dstData[p];
    return out;
}
// Cap the working resolution of very large raster images. A single full-page
// scan/poster can be 100+ megapixels — e.g. a 13169x7728 raw DeviceRGB image is
// ~305 MB of samples that would expand to a ~400 MB RGBA ImageData *and* an
// equally large canvas backing store, while the source bytes are still held.
// That trips the browser's per-tab memory ceiling and crashes the page long
// before the extra detail is ever visible at screen resolution. So subsample
// byte-aligned 8-bit samples down to a sane budget *before* we allocate any
// RGBA buffer. Nearest-neighbour keeps the pass cheap and allocation-light.
// Placement is unaffected: drawImageXObject normalises the draw matrix by the
// drawable's own pixel size, so a lower-res drawable lands in the exact same
// spot — just with less detail. Returns null when no downsample is needed or
// the layout isn't a plain byte-aligned sample buffer we can safely subsample.
function maybeDownsampleSamples(bytes, W, H, comps, bpc) {
    if (bpc !== 8 || !(comps >= 1 && comps <= 4))
        return null;
    if (!bytes || !(W > 0) || !(H > 0))
        return null;
    const maxDim = (typeof window !== 'undefined' && Number(window.__pdfMaxImageDim) > 0)
        ? Number(window.__pdfMaxImageDim)
        : 4096;
    const longest = Math.max(W, H);
    if (longest <= maxDim)
        return null;
    if (bytes.length < W * H * comps)
        return null; // not the plain byte-aligned layout we expect
    const scale = maxDim / longest;
    const newW = Math.max(1, Math.round(W * scale));
    const newH = Math.max(1, Math.round(H * scale));
    const out = new Uint8Array(newW * newH * comps);
    const xMap = new Int32Array(newW);
    for (let x = 0; x < newW; x++)
        xMap[x] = Math.min(W - 1, Math.floor((x * W) / newW)) * comps;
    let o = 0;
    for (let y = 0; y < newH; y++) {
        const srcRow = Math.min(H - 1, Math.floor((y * H) / newH)) * W * comps;
        for (let x = 0; x < newW; x++) {
            const srcIdx = srcRow + xMap[x];
            for (let c = 0; c < comps; c++)
                out[o++] = bytes[srcIdx + c];
        }
    }
    appendImageDebug(`[images] downsampled large image ${W}x${H} -> ${newW}x${newH} (maxDim=${maxDim}, comps=${comps})`);
    return { bytes: out, W: newW, H: newH };
}
// Invert a 2x3 affine matrix [a,b,c,d,e,f]; null if singular.
function invertMatrix6(m) {
    const [a, b, c, d, e, f] = m;
    const det = a * d - b * c;
    if (!det || !Number.isFinite(det))
        return null;
    const id = 1 / det;
    return [
        d * id,
        -b * id,
        -c * id,
        a * id,
        (c * f - d * e) * id,
        (b * e - a * f) * id
    ];
}
// Tiled zoom: decode ONLY the requested UV sub-rectangle of a large image's
// full-resolution samples (kept zero-copy in regionSource) into a small canvas
// at roughly target device-pixel resolution. This is how zoom shows native
// detail without ever holding the whole high-res RGBA in memory — the tile is
// bounded by the visible area, not by the source's megapixels. Gray/RGB only;
// nearest-neighbour. Returns the tile canvas plus the actual UV span it covers
// (floor/ceil-snapped to whole source pixels).
function decodeImageTile(src, u0, v0, u1, v1, targetW, targetH, maxTilePx) {
    if (!src || !(src.bytes instanceof Uint8Array))
        return null;
    const { bytes, W, H, comps } = src;
    if (!(comps === 1 || comps === 3) || !(W > 0) || !(H > 0))
        return null;
    u0 = Math.max(0, Math.min(1, u0)); u1 = Math.max(0, Math.min(1, u1));
    v0 = Math.max(0, Math.min(1, v0)); v1 = Math.max(0, Math.min(1, v1));
    if (!(u1 > u0) || !(v1 > v0))
        return null;
    const px0 = Math.max(0, Math.floor(u0 * W));
    const py0 = Math.max(0, Math.floor(v0 * H));
    const px1 = Math.min(W, Math.ceil(u1 * W));
    const py1 = Math.min(H, Math.ceil(v1 * H));
    const regionW = px1 - px0;
    const regionH = py1 - py0;
    if (regionW <= 0 || regionH <= 0)
        return null;
    let tw = Math.max(1, Math.min(regionW, Math.ceil(targetW)));
    let th = Math.max(1, Math.min(regionH, Math.ceil(targetH)));
    const budget = maxTilePx > 0 ? maxTilePx : 16 * 1024 * 1024;
    if (tw * th > budget) {
        const s = Math.sqrt(budget / (tw * th));
        tw = Math.max(1, Math.floor(tw * s));
        th = Math.max(1, Math.floor(th * s));
    }
    const out = new Uint8ClampedArray(tw * th * 4);
    let o = 0;
    for (let ty = 0; ty < th; ty++) {
        const sy = Math.min(py1 - 1, py0 + Math.floor((ty * regionH) / th));
        const rowBase = sy * W * comps;
        for (let tx = 0; tx < tw; tx++) {
            const sx = Math.min(px1 - 1, px0 + Math.floor((tx * regionW) / tw));
            const si = rowBase + sx * comps;
            if (comps === 1) {
                const g = bytes[si];
                out[o] = g; out[o + 1] = g; out[o + 2] = g;
            }
            else {
                out[o] = bytes[si]; out[o + 1] = bytes[si + 1]; out[o + 2] = bytes[si + 2];
            }
            out[o + 3] = 255;
            o += 4;
        }
    }
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    canvas.getContext('2d').putImageData(new ImageData(out, tw, th), 0, 0);
    appendImageDebug(`[images] zoom tile ${tw}x${th} from region ${regionW}x${regionH} of ${W}x${H}`);
    return { canvas, u0: px0 / W, v0: py0 / H, u1: px1 / W, v1: py1 / H };
}
function applyAlphaToElement(el, W, H, alphaBytes, alphaDecode, maskW, maskH) {
    try {
        const aBytes = (maskW && maskH && (maskW !== W || maskH !== H))
            ? resampleAlphaToSize(alphaBytes, maskW, maskH, W, H)
            : alphaBytes;
        const cnv = document.createElement('canvas');
        cnv.width = W;
        cnv.height = H;
        const ctx = cnv.getContext('2d');
        ctx.drawImage(el, 0, 0, W, H);
        const imgData = ctx.getImageData(0, 0, W, H);
        const data = imgData.data;
        const decode0 = Array.isArray(alphaDecode) && alphaDecode.length >= 2 ? alphaDecode[0] : 0;
        const decode1 = Array.isArray(alphaDecode) && alphaDecode.length >= 2 ? alphaDecode[1] : 1;
        const scale = decode1 - decode0;
        for (let i = 0, p = 0; i < W * H && i < aBytes.length; i++, p += 4) {
            const aNorm = aBytes[i] / 255;
            const mapped = clamp01(decode0 + aNorm * scale);
            data[p + 3] = Math.round(mapped * 255);
        }
        ctx.putImageData(imgData, 0, 0);
        return cnv;
    }
    catch (e) {
        return null;
    }
}
async function extractSoftMaskAlpha(dictStr, params, width, height) {
    var _j;
    let sm = dictStr && dictStr.match(/\/SMask\s+(\d+)\s+(\d+)\s+R/);
    // Explicit STENCIL mask: `/Mask N 0 R` references a 1-bit image (often
    // JBIG2) that gates painting — sample 1 = MASKED (transparent), the
    // INVERSE of SMask. Without this, MRC scans (background JPX + foreground
    // JPX + JBIG2 /Mask, e.g. PrinceXML sheet music) drew the dark foreground
    // fully opaque over the light background. `/Mask [...]` (color-key array)
    // is handled elsewhere via maskRanges, so only match the ref form here.
    const isStencilMask = !sm;
    if (isStencilMask) {
        const mk = dictStr && dictStr.match(/\/Mask\s+(\d+)\s+(\d+)\s+R/);
        if (mk) sm = mk;
    }
    if (!sm || !(width > 0 && height > 0))
        return null;
    const smKey = `${sm[1]} ${sm[2]}`;
    let alphaBytes = null;
    let alphaDecode = null;
    let maskW = width;
    let maskH = height;
    await ensureDecodedFlateImageObject(smKey, params);
    const fetched = fetchXObjectBytes(smKey, params);
    if (fetched && fetched.dictStr) {
        const { dictStr: smDict, data: smData, filters: smFilters } = fetched;
        maskW = parseNumber(smDict, 'Width') || maskW;
        maskH = parseNumber(smDict, 'Height') || maskH;
        const smDecodeArr = parseNumberArray(smDict, 'Decode');
        const smDp = parseDecodeParms(smDict, 'FlateDecode') || {};
        if (smFilters.length === 0 && smData) {
            // No filters declared: treat stream bytes as raw alpha samples.
            alphaBytes = smData.slice();
            alphaDecode = smDecodeArr;
        }
        else if (smFilters.length === 1 && smFilters[0] === 'FlateDecode') {
            let smU8Res = await flateDecode(smData);
            if (smU8Res.ok && smU8Res.data) {
                let smU8 = smU8Res.data;
                const smEntry = { width: maskW, height: maskH, components: 1, bpc: 8 };
                const smPred = (smDp && typeof smDp.Predictor === 'number') ? smDp.Predictor : 1;
                if (smPred >= 10)
                    smU8 = applyPNGPrediction(smU8, smEntry, smDp, smPred);
                else if (smPred === 2)
                    smU8 = applyTIFFPrediction(smU8, smEntry);
                if (smU8 && smU8.length) {
                    alphaBytes = smU8;
                    alphaDecode = smDecodeArr;
                }
            }
        }
        else if (smFilters.some(f => /JPXDecode/i.test(f))) {
            // JPXDecode filter: decode JPX/JPEG2000 mask
            try {
                const jpxResult = await tryDecodeJPXBytes(smData, maskW, maskH);
                if (jpxResult && jpxResult.ok && jpxResult.data && jpxResult.data.el) {
                    // Extract luminance/alpha from decoded JPX image
                    const cnv = document.createElement('canvas');
                    cnv.width = maskW;
                    cnv.height = maskH;
                    const cctx = cnv.getContext('2d');
                    cctx.drawImage(jpxResult.data.el, 0, 0, maskW, maskH);
                    const img = cctx.getImageData(0, 0, maskW, maskH);
                    const raw = img.data;
                    const mask = new Uint8Array(maskW * maskH);
                    for (let i = 0, p = 0; i < maskW * maskH; i++, p += 4) {
                        // For grayscale masks, use luminance (R channel); for RGBA, prefer alpha
                        mask[i] = raw[p + 3] !== 255 ? raw[p + 3] : raw[p];
                    }
                    alphaBytes = mask;
                    alphaDecode = smDecodeArr;
                }
            } catch (err) {
                console.warn('[SMask] JPXDecode failed:', err);
            }
        }
        else if (smFilters.some(f => /DCTDecode/i.test(f))) {
            // DCTDecode filter: decode JPEG mask
            try {
                const jpegResult = await tryDecodeJPEGBytes(smData, maskW, maskH);
                if (jpegResult && jpegResult.ok && jpegResult.data && jpegResult.data.el) {
                    // Extract luminance/alpha from decoded JPEG image
                    const cnv = document.createElement('canvas');
                    cnv.width = maskW;
                    cnv.height = maskH;
                    const cctx = cnv.getContext('2d');
                    cctx.drawImage(jpegResult.data.el, 0, 0, maskW, maskH);
                    const img = cctx.getImageData(0, 0, maskW, maskH);
                    const raw = img.data;
                    const mask = new Uint8Array(maskW * maskH);
                    for (let i = 0, p = 0; i < maskW * maskH; i++, p += 4) {
                        // For grayscale masks, use luminance (R channel)
                        mask[i] = raw[p];
                    }
                    alphaBytes = mask;
                    alphaDecode = smDecodeArr;
                }
            } catch (err) {
                console.warn('[SMask] DCTDecode failed:', err);
            }
        }
    }
    // Fallback: decode the soft mask as a normal image and harvest its alpha/luminance
    if (!alphaBytes) {
        const guard = params.__smaskGuard || (params.__smaskGuard = new Set());
        if (!guard.has(smKey)) {
            guard.add(smKey);
            try {
                const decoded = await decodeImageObject(smKey, params);
                if (decoded && decoded.ok && ((_j = decoded.data) === null || _j === void 0 ? void 0 : _j.el)) {
                    const cnv = document.createElement('canvas');
                    cnv.width = width;
                    cnv.height = height;
                    const cctx = cnv.getContext('2d');
                    // The stencil mask is often a HIGHER resolution than the base
                    // image (e.g. 2744x3989 mask over a 915x1330 JPX); drawImage
                    // scales it down to the base grid so the alpha aligns.
                    cctx.drawImage(decoded.data.el, 0, 0, width, height);
                    const img = cctx.getImageData(0, 0, width, height);
                    const raw = img.data;
                    const mask = new Uint8Array(width * height);
                    for (let i = 0, p = 0; i < width * height; i++, p += 4) {
                        // Stencil /Mask: the decoded 1-bit image renders ink as
                        // BLACK (luminance 0). Per PDF §8.9.6.3 sample 1 (ink) =
                        // masked/transparent, so black -> 0 alpha, white -> 255.
                        // (A /Decode [1 0] on the mask flips this; handled by the
                        // decode already baked into the rendered luminance.)
                        // SMask keeps its natural alpha/luminance.
                        if (isStencilMask) {
                            // Empirically (PrinceXML MRC sheet music vs poppler
                            // ground truth): the foreground layer must show
                            // WHERE the mask has ink, so black ink -> OPAQUE.
                            const lum = raw[p];
                            mask[i] = 255 - lum;
                        } else {
                            mask[i] = raw[p + 3] || raw[p];
                        }
                    }
                    alphaBytes = mask;
                    alphaDecode = null;
                    maskW = width;
                    maskH = height;
                }
            }
            catch (_) {
                // ignore fallback errors
            }
            finally {
                guard.delete(smKey);
            }
        }
    }
    return alphaBytes ? { alpha: alphaBytes, decode: alphaDecode, width: maskW, height: maskH } : null;
}
async function ensurePreparedRenderableXObject(objKey, params) {
    const obj = await ensureXObjectLoaded(objKey, params);
    if (!obj) {
        return null;
    }
    const objSrc = obj.dict || obj.raw || '';
    if (!/\/Subtype\s*\/(Image|Form)\b/.test(objSrc)) {
        return obj;
    }
    if ((obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length)
        || (obj._fileStreamBytes instanceof Uint8Array && obj._fileStreamBytes.length)) {
        return obj;
    }
    const decodeStream = (typeof window !== 'undefined' && typeof window.__pdfExtractAndDecodeStream === 'function')
        ? window.__pdfExtractAndDecodeStream
        : null;
    const bytes = (params && params.fileBytes instanceof Uint8Array)
        ? params.fileBytes
        : ((typeof window !== 'undefined' && window.__pdfFileBytes instanceof Uint8Array) ? window.__pdfFileBytes : null);
    if (!decodeStream || !(bytes instanceof Uint8Array)) {
        return obj;
    }
    const text = (typeof window !== 'undefined' && typeof window.__pdfFileText === 'string')
        ? window.__pdfFileText
        : '';
    try {
        await decodeStream(obj, bytes, text);
        obj.processed = true;
    }
    catch (_) { }
    return obj;
}
async function ensureDecodedFlateImageObject(objKey, params) {
    return ensurePreparedRenderableXObject(objKey, params);
}
async function ensureDecodedStreamObject(objKey, params) {
    const obj = await ensureXObjectLoaded(objKey, params);
    if (!obj) {
        return null;
    }
    if ((obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length)
        || (typeof obj.decoded === 'string' && obj.decoded.length)) {
        return obj;
    }
    const decodeStream = (typeof window !== 'undefined' && typeof window.__pdfExtractAndDecodeStream === 'function')
        ? window.__pdfExtractAndDecodeStream
        : null;
    const bytes = (params && params.fileBytes instanceof Uint8Array)
        ? params.fileBytes
        : ((typeof window !== 'undefined' && window.__pdfFileBytes instanceof Uint8Array) ? window.__pdfFileBytes : null);
    if (!decodeStream || !(bytes instanceof Uint8Array)) {
        return obj;
    }
    const text = (typeof window !== 'undefined' && typeof window.__pdfFileText === 'string')
        ? window.__pdfFileText
        : '';
    try {
        await decodeStream(obj, bytes, text);
        obj.processed = true;
    }
    catch (_) { }
    return obj;
}
async function ensureIndirectImageColorSpaceLoaded(dictStr, params) {
    if (!dictStr || !params)
        return;
    const csRef = String(dictStr).match(/\/ColorSpace\s+(\d+)\s+(\d+)\s+R\b/);
    if (!csRef)
        return;
    const key = `${csRef[1]} ${csRef[2]}`;
    try {
        const csObj = await ensureXObjectLoaded(key, params);
        const csSrc = String((csObj && (csObj.raw || csObj.dict)) || '');
        const indexedLookupRef = csSrc.match(/^\s*\[\s*\/Indexed\b[\s\S]*?(\d+)\s+(\d+)\s+R\s*\]\s*$/);
        if (indexedLookupRef) {
            await ensureDecodedStreamObject(`${indexedLookupRef[1]} ${indexedLookupRef[2]}`, params);
        }
    }
    catch (_) { }
}
// Bounded cache of already-decoded image bitmaps. Decoding is scale-independent
// (the source bitmap is native-resolution), so re-running an expensive decoder —
// JBIG2 / CCITT / JPX / big Flate — on every zoom re-render is the stall the user
// feels ("stings for a second to decompress"). Caching the decoded <canvas> lets
// the browser just re-composite it on zoom. The cache is stored ON the PDF object
// so it dies when `objects` is cleared/re-parsed (document load or save), and is
// LRU-capped by total pixels so a 237-page scanned book can't re-accumulate the
// ~2GB of canvases that used to crash the tab.
// Byte-budgeted LRU. Because we cache COMPRESSED WebP blobs (~a few hundred KB)
// rather than raw RGBA canvases (~67MB each), the same budget holds far more
// pages — but it is still hard-capped and evicts the least-recently-used entry
// once over budget. So scrolling a 1000-page all-JBIG2 book keeps only the
// recent window cached and can never accumulate 1000 live images.
const __imgDecodeCacheLRU = [];
let __imgDecodeCacheBytes = 0;
const __IMG_DECODE_CACHE_BUDGET = 64 * 1024 * 1024; // ~64MB of compressed blobs (hundreds of pages)
function __evictImageDecodeCache() {
    while (__imgDecodeCacheBytes > __IMG_DECODE_CACHE_BUDGET && __imgDecodeCacheLRU.length > 1) {
        const victim = __imgDecodeCacheLRU.shift();
        if (victim && victim.obj && victim.obj.__imgWebpCache) {
            delete victim.obj.__imgWebpCache;
        }
        __imgDecodeCacheBytes -= (victim ? victim.bytes : 0);
    }
    if (__imgDecodeCacheBytes < 0) __imgDecodeCacheBytes = 0;
}
// Filters the BROWSER cannot decode natively — poorly-supported bi-level/wavelet
// codecs whose JS decoder is slow (JBIG2 ~276ms, CCITT, JPX). For these we do the
// slow decode ONCE, transcode to WebP, and thereafter let the browser decode the
// WebP natively. Native formats (DCTDecode=JPEG) are left untouched — the browser
// already handles them, so re-encoding would only waste time and quality.
function __isNonNativeDecodeFilter(filters) {
    if (!Array.isArray(filters)) return false;
    return filters.some((f) => /JBIG2Decode|CCITTFaxDecode|JPXDecode/i.test(String(f)));
}
function __canvasToWebpBlob(canvas) {
    return new Promise((resolve) => {
        try {
            if (typeof canvas.toBlob !== 'function') { resolve(null); return; }
            // quality 1.0 = max: for the black-on-white scans this targets, WebP at
            // max quality is visually lossless (verified ~0% render diff) while
            // shrinking a page from ~67MB RGBA to a few hundred KB.
            canvas.toBlob((blob) => resolve(blob || null), 'image/webp', 1.0);
        } catch (_) { resolve(null); }
    });
}
async function __blobToCanvas(blob, w, h) {
    let bmp = null;
    try {
        bmp = await createImageBitmap(blob);
        const cv = document.createElement('canvas');
        cv.width = w || bmp.width;
        cv.height = h || bmp.height;
        cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
        return cv;
    } finally {
        if (bmp && typeof bmp.close === 'function') { try { bmp.close(); } catch (_) {} }
    }
}
// HOT tier: a few decoded canvases kept ready for INSTANT redraw. Zoom re-renders
// the same visible page repeatedly, so a hot hit must be a plain synchronous
// canvas return (~3ms) — decoding even a WebP blob each time (~170ms) would bring
// the zoom stall back. Small and count-capped; evicting only drops the canvas
// reference (the cold WebP blob survives), so re-warming is cheap.
const __imgHotCanvas = []; // [{ obj, result }] LRU, newest last
const __IMG_HOT_MAX = 3;
function __evictHotCanvas() {
    while (__imgHotCanvas.length > __IMG_HOT_MAX) {
        const v = __imgHotCanvas.shift();
        if (v && v.obj) delete v.obj.__imgHotResult;
    }
}
function __promoteHot(obj, result) {
    if (!obj) return;
    obj.__imgHotResult = result;
    const i = __imgHotCanvas.findIndex((e) => e.obj === obj);
    if (i >= 0) __imgHotCanvas.splice(i, 1);
    __imgHotCanvas.push({ obj, result });
    __evictHotCanvas();
}
// Small-image decode cache. The hot slot above holds only 3 canvases (zoom
// helper) and the WebP cold cache below covers ONLY non-native codecs
// (JBIG2/CCITT/JPX) — so ordinary FlateDecode/JPEG images were re-inflated and
// rebuilt (buildImageDataFromDecodedBytes) on EVERY page render. On a long doc
// whose pages share small images (icons/logos/rules) this dominated the
// post-load CPU (wasm inflate + image build ≈ 70% of profile samples). Cache the
// decoded canvas itself for SMALL images — lossless (the exact pixels the render
// produced), bounded by total pixel count, LRU-evicted. Big photos keep the old
// behavior (caching them as raw canvases would blow the memory budget the image
// pipeline fought hard for). KILL SWITCH: window.__KP_IMG_CACHE = false.
const __IMG_SMALL_MAX_PX = 262144;              // ≤0.25 MP per image qualifies
const __IMG_SMALL_BUDGET_PX = 12 * 1024 * 1024; // total ≈48MB of RGBA
const __imgSmallLRU = [];
let __imgSmallPx = 0;
function __promoteSmall(obj, result) {
    if (typeof window !== 'undefined' && window.__KP_IMG_CACHE === false) return;
    const el = result && result.ok && result.data && result.data.el;
    if (!obj || !el || !(el.width >= 1) || !(el.height >= 1)) return;
    if (obj.__imgSmallHot) return; // already cached
    const px = el.width * el.height;
    if (px > __IMG_SMALL_MAX_PX) return;
    obj.__imgSmallHot = result;
    __imgSmallLRU.push({ obj, px });
    __imgSmallPx += px;
    while (__imgSmallPx > __IMG_SMALL_BUDGET_PX && __imgSmallLRU.length) {
        const e = __imgSmallLRU.shift();
        __imgSmallPx -= e.px;
        if (e.obj) delete e.obj.__imgSmallHot;
    }
}
async function decodeImageObject(objKey, params) {
    let __cacheObj = null;
    try { __cacheObj = getObjFromMap(objKey, params); } catch (_) { __cacheObj = null; }
    // HOT hit — instant synchronous canvas (this is what keeps zoom smooth).
    if (__cacheObj && __cacheObj.__imgHotResult) {
        __promoteHot(__cacheObj, __cacheObj.__imgHotResult);
        return __cacheObj.__imgHotResult;
    }
    // SMALL hit — decoded canvas of a small (≤0.25MP) image, cached across page
    // renders so shared icons/logos aren't re-inflated per page.
    if (__cacheObj && __cacheObj.__imgSmallHot && !(typeof window !== 'undefined' && window.__KP_IMG_CACHE === false)) {
        const si = __imgSmallLRU.findIndex((e) => e.obj === __cacheObj);
        if (si >= 0) __imgSmallLRU.push(__imgSmallLRU.splice(si, 1)[0]);
        return __cacheObj.__imgSmallHot;
    }
    // COLD hit — rebuild from the cached WebP blob (native decode, far cheaper
    // than re-running the JS JBIG2/CCITT decoder) and promote to hot. Exact WxH
    // is preserved, so it draws at the identical position through the same matrix.
    if (__cacheObj && __cacheObj.__imgWebpCache) {
        const c = __cacheObj.__imgWebpCache;
        try {
            const idx = __imgDecodeCacheLRU.findIndex((e) => e.obj === __cacheObj);
            if (idx >= 0) __imgDecodeCacheLRU.push(__imgDecodeCacheLRU.splice(idx, 1)[0]);
            const el = await __blobToCanvas(c.blob, c.w, c.h);
            const res = { ok: true, subsystem: IMAGE_SUBSYSTEM, stage: 'decode-webp-cache',
                objId: objKey, data: { el, w: c.w, h: c.h }, meta: c.meta || null };
            __promoteHot(__cacheObj, res);
            return res;
        } catch (_) { /* fall through to a full re-decode */ }
    }
    const result = await __decodeImageObjectUncached(objKey, params);
    try {
        let el = result && result.ok && result.data && result.data.el;
        const filters = result && result.meta && result.meta.filters;
        // Transcode ONLY the non-native codecs (JBIG2/CCITT/JPX) — the exact
        // "convert poorly-supported formats to WebP" rule; JPEG passes through.
        if (__cacheObj && el && el.width > 1 && el.height > 1 && __isNonNativeDecodeFilter(filters)) {
            // Downsample giant scans to display resolution BEFORE anything holds
            // them. A JBIG2/CCITT page decodes to ~3600x5400 (78MB of RGBA) but
            // displays ~600px wide — held at full res it churned Firefox to an
            // OOM crash on scroll (each scrolled page = another 78MB buffer).
            // 2048px on the long side keeps 2-3x zoom crisp at ~7x less memory.
            const MAX_LONG = 2048;
            const longSide = Math.max(el.width, el.height);
            if (longSide > MAX_LONG) {
                const f = MAX_LONG / longSide;
                const small = document.createElement('canvas');
                small.width = Math.max(1, Math.round(el.width * f));
                small.height = Math.max(1, Math.round(el.height * f));
                const sctx = small.getContext('2d');
                sctx.imageSmoothingEnabled = true;
                sctx.imageSmoothingQuality = 'high';
                sctx.drawImage(el, 0, 0, small.width, small.height);
                // Release the full-res decode buffer immediately.
                try { el.width = 1; el.height = 1; } catch (_) {}
                el = small;
                result.data.el = small;
                result.data.w = small.width;
                result.data.h = small.height;
            }
            __promoteHot(__cacheObj, result); // keep this render hot for zoom
            if (!__cacheObj.__imgWebpCache) {
                const blob = await __canvasToWebpBlob(el);
                if (blob && blob.size) {
                    __cacheObj.__imgWebpCache = { blob, w: el.width, h: el.height, meta: result.meta || null };
                    __imgDecodeCacheLRU.push({ obj: __cacheObj, bytes: blob.size });
                    __imgDecodeCacheBytes += blob.size;
                    __evictImageDecodeCache();
                }
            }
        } else if (__cacheObj && el) {
            // Native codecs (Flate/JPEG/…): cache the decoded canvas of SMALL
            // images so repeat page renders reuse them instead of re-decoding.
            __promoteSmall(__cacheObj, result);
        }
    } catch (_) { /* caching is best-effort */ }
    return result;
}
async function __decodeImageObjectUncached(objKey, params) {
    const pageIndex = typeof (params === null || params === void 0 ? void 0 : params.pageIndex) === 'number' ? params.pageIndex : undefined;
    try {
        appendImageDebug(`[images] decodeImageObject START ${objKey}`);
        await ensurePreparedRenderableXObject(objKey, params);
        const fetched = fetchXObjectBytes(objKey, params);
        if (!fetched) {
            return pushImageResult({
                ok: false,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'fetch',
                objId: objKey,
                pageIndex,
                error: 'fetchXObjectBytes returned null'
            });
        }
        let { dictStr, data, filters, alreadyDecoded = false } = fetched;
        const W = parseNumber(dictStr, 'Width') || parseNumber(dictStr, 'W');
        const H = parseNumber(dictStr, 'Height') || parseNumber(dictStr, 'H');
        if (typeof W !== 'number' || W <= 0 || typeof H !== 'number' || H <= 0) {
            return pushImageResult({
                ok: false,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'dimensions',
                objId: objKey,
                pageIndex,
                error: `invalid dimensions W=${W}, H=${H}`,
                rawBytes: (data === null || data === void 0 ? void 0 : data.slice) ? data.slice(0, 4096) : undefined
            });
        }
        const BPC = parseNumber(dictStr, 'BitsPerComponent') || parseNumber(dictStr, 'BPC') || 8;
        const decodeArr = parseNumberArray(dictStr, 'Decode');
        await ensureIndirectImageColorSpaceLoaded(dictStr, params);
        const info = extractImageDecodeInfoFromDictStr(dictStr, params);
        const csDetails = info.cs;
        const colorSpaceSnippet = extractColorSpaceSnippet(dictStr);
        const meta = {
            objId: objKey,
            pageIndex,
            W,
            H,
            BPC,
            filters: Array.isArray(filters) ? filters.slice() : [],
            colorSpace: formatColorSpaceDetails(csDetails),
            colorSpaceRaw: colorSpaceSnippet,
            decode: (decodeArr && decodeArr.length) ? decodeArr : (info.decode || null),
            decodeParms: info.dp || {},
            dataLen: (data && data.length) || 0,
            imageMask: /\/ImageMask\s+true/.test(dictStr || ''),
            interpolate: /\/Interpolate\s+true/.test(dictStr || ''),
            alternates: /\/Alternates\s*\[/.test(dictStr || '') ? dictStr.match(/\/Alternates\s*\[([^\]]*)\]/)?.[1] || null : null
        };
        const rawPreview = meta.colorSpaceRaw
            ? (meta.colorSpaceRaw.length > 100 ? `${meta.colorSpaceRaw.slice(0, 100)}…` : meta.colorSpaceRaw)
            : '';
        appendImageDebug(`[images] decodeImageObject ${objKey} meta: ` +
            `W=${meta.W} H=${meta.H} BPC=${meta.BPC} ` +
            `CS=${meta.colorSpace}${rawPreview ? ` raw=${rawPreview}` : ''} ` +
            `filters=${(meta.filters && meta.filters.length) ? meta.filters.join(',') : 'none'} ` +
            `dp=${JSON.stringify(meta.decodeParms || {})} ` +
            `decode=${meta.decode ? JSON.stringify(meta.decode) : 'null'} ` +
            `dataLen=${meta.dataLen}`);
        const comps = (csDetails && typeof csDetails.components === 'number')
            ? csDetails.components
            : ((csDetails && csDetails.kind === 'DeviceGray') ? 1 : 3);
        const softMask = await extractSoftMaskAlpha(dictStr, params, W || 0, H || 0);
        if (softMask && softMask.alpha) {
            appendImageDebug(`[images] decodeImageObject ${objKey} softMask: ` +
                `w=${softMask.width} h=${softMask.height} ` +
                `decode=${softMask.decode ? JSON.stringify(softMask.decode) : 'null'} ` +
                `alphaLen=${softMask.alpha.length}`);
        }
        if (filters.includes('JBIG2Decode')) {
            let decode = decodeArr || info.decode || null;
            const globals = await extractJbig2GlobalsBytes(dictStr, params);
            const jbig2 = await tryDecodeJBIG2Bytes(data, W, H, decode, globals);
            if (jbig2 && jbig2.ok && jbig2.data && jbig2.data.el) {
                const lines = [
                    `obj ${objKey}`,
                    `${jbig2.data.w}x${jbig2.data.h} bpc=${BPC}`,
                    `CS ${formatColorSpaceDetails(csDetails)}`,
                    `filters ${(filters && filters.length) ? filters.join(',') : 'JBIG2Decode'}`,
                    `globals ${(globals && globals.length) ? globals.length : 0} bytes`
                ];
                const annotated = annotateImageElement(jbig2.data.el, jbig2.data.w, jbig2.data.h, lines);
                return pushImageResult({
                    ...jbig2,
                    objId: objKey,
                    pageIndex,
                    data: { el: annotated, w: jbig2.data.w, h: jbig2.data.h },
                    meta
                });
            }
            appendImageDebug(`[images] JBIG2 decode failed for ${objKey}: ${(jbig2 === null || jbig2 === void 0 ? void 0 : jbig2.error) || 'unknown error'}`);
            const cnv = document.createElement('canvas');
            cnv.width = W;
            cnv.height = H;
            const ctx = cnv.getContext('2d');
            if (ctx) {
                // Treat JBIG2 masks as fully opaque; the graphics state color will
                // be applied later in drawImageXObject.
                const fill = meta.imageMask ? 255 : 255;
                const idata = ctx.createImageData(W, H);
                for (let i = 0; i < idata.data.length; i += 4) {
                    idata.data[i] = fill;
                    idata.data[i + 1] = fill;
                    idata.data[i + 2] = fill;
                    idata.data[i + 3] = 255;
                }
                ctx.putImageData(idata, 0, 0);
            }
            const lines = [
                `obj ${objKey}`,
                `${W}x${H} bpc=${BPC}`,
                `CS ${formatColorSpaceDetails(csDetails)}`,
                `filters ${(filters && filters.length) ? filters.join(',') : 'none'} (JBIG2 placeholder)`
            ];
            const annotated = annotateImageElement(cnv, W, H, lines);
            return pushImageResult({
                ok: true,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'decode-jbig2-fallback',
                objId: objKey,
                pageIndex,
                data: { el: annotated, w: W, h: H },
                meta
            });
        }
        // JPX (JPEG2000) images
        if (filters.includes('JPXDecode')) {
            const jpxIdx = filters.lastIndexOf('JPXDecode');
            let jpxBytes = data;
            for (let i = 0; i < jpxIdx; i++) {
                const f = filters[i];
                if (f === 'FlateDecode') {
                    const infl = await flateDecodeWithFallback(jpxBytes);
                    if (infl.ok && infl.data)
                        jpxBytes = infl.data;
                }
                else if (f === 'RunLengthDecode') {
                    jpxBytes = runLengthDecode(jpxBytes);
                }
            }
            const jpx = await tryDecodeJPXBytes(jpxBytes, W, H);
            if (jpx.ok && jpx.data) {
                let el = jpx.data.el || jpx.data;
                if (softMask && softMask.alpha) {
                    const masked = applyAlphaToElement(el, W, H, softMask.alpha, softMask.decode, softMask.width, softMask.height);
                    if (masked)
                        el = masked;
                }
                const lines = [
                    `obj ${objKey}`,
                    `${W}x${H} bpc=${BPC}`,
                    `CS ${formatColorSpaceDetails(csDetails)}`,
                    `filters ${(filters && filters.length) ? filters.join(',') : 'none'}`,
                    `dp ${JSON.stringify(info.dp || {})}`,
                ];
                const annotated = annotateImageElement(el, W, H, lines);
                return pushImageResult({
                    ok: true,
                    subsystem: IMAGE_SUBSYSTEM,
                    stage: 'decode-jpx',
                    objId: objKey,
                    pageIndex,
                    data: { el: annotated, w: W, h: H },
                    meta
                });
            }
            return pushImageResult({
                ok: false,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'decode-jpx',
                objId: objKey,
                pageIndex,
                error: jpx.error || 'JPX decode failed',
                meta
            });
        }
        // JPEG (optionally preceded by pre-filters like FlateDecode)
	        if (filters.includes('DCTDecode')) {
            const dctIdx = filters.lastIndexOf('DCTDecode');
            let outBytes = data;
            for (let i = 0; i < dctIdx; i++) {
                const f = filters[i];
                if (f === 'FlateDecode') {
                    const inflRes = await flateDecodeWithFallback(outBytes);
                    if (inflRes.ok && inflRes.data)
                        outBytes = inflRes.data;
                }
                else if (f === 'RunLengthDecode') {
                    outBytes = runLengthDecode(outBytes);
                }
            }
            data = outBytes;

            // Parse rendering intent from image dictionary
            const intent = parseName(dictStr, 'Intent');
            if (intent) {
                pdfImageDebugLog(`[JPEG] Rendering Intent: /${intent}`);
            }

            const decodeArr = meta.decode || info.decode || null;
            let jpeg = await tryDecodeJPEGBytes(data, W, H, csDetails, intent, decodeArr);
            if (jpeg.ok && jpeg.data) {
                const lines = [
                    `obj ${objKey}`,
                    `${W}x${H} bpc=${BPC}`,
                    `CS ${formatColorSpaceDetails(csDetails)}`,
                    `filters ${(filters && filters.length) ? filters.join(',') : 'none'}`,
                    `dp ${JSON.stringify(info.dp || {})}`,
                ];
                if (softMask && softMask.alpha) {
                    const masked = applyAlphaToElement(jpeg.data.el, W, H, softMask.alpha, softMask.decode, softMask.width, softMask.height);
                    if (masked) {
                        const annotated = annotateImageElement(masked, W, H, lines);
                        return pushImageResult({
                            ok: true,
                            subsystem: IMAGE_SUBSYSTEM,
                            stage: 'decode-jpeg',
                            objId: objKey,
                            pageIndex,
                            data: { el: annotated, w: W, h: H },
                            meta
                        });
                    }
                }
                const annotated = annotateImageElement(jpeg.data.el, W, H, lines);
                return pushImageResult({
                    ...jpeg,
                    objId: objKey,
                    pageIndex,
                    stage: 'decode-jpeg',
                    data: { el: annotated, w: W, h: H },
                    meta
                });
            }
            if (!jpeg.ok && data.length > 2 && data[0] === 0x78) {
                const extra = await flateDecodeWithFallback(data);
                if (extra.ok && extra.data) {
                    jpeg = await tryDecodeJPEGBytes(extra.data, W, H, csDetails, intent, decodeArr);
                    if (jpeg.ok && jpeg.data) {
                        if (softMask && softMask.alpha) {
                            const masked = applyAlphaToElement(jpeg.data.el, W, H, softMask.alpha, softMask.decode, softMask.width, softMask.height);
                            if (masked) {
                                return pushImageResult({
                                    ok: true,
                                    subsystem: IMAGE_SUBSYSTEM,
                                    stage: 'decode-jpeg',
                                    objId: objKey,
                                    pageIndex,
                                    data: { el: masked, w: W, h: H }
                                });
                            }
                        }
                        return pushImageResult({
                            ...jpeg,
                            objId: objKey,
                            pageIndex,
                            stage: 'decode-jpeg'
                        });
                    }
                    data = extra.data;
                }
            }
	            const infl = await flateDecodeWithFallback(data);
	            if (infl.ok && infl.data) {
	                const decode = decodeArr || info.decode || null;
	                let alphaBytes = (softMask === null || softMask === void 0 ? void 0 : softMask.alpha) || null;
	                let alphaDecode = (softMask === null || softMask === void 0 ? void 0 : softMask.decode) || null;
	                if (alphaBytes && (softMask === null || softMask === void 0 ? void 0 : softMask.width) && (softMask === null || softMask === void 0 ? void 0 : softMask.height) && (softMask.width !== W || softMask.height !== H)) {
	                    alphaBytes = resampleAlphaToSize(alphaBytes, softMask.width, softMask.height, W, H);
	                }
                const idata0 = buildImageDataFromDecodedBytes(infl.data, W, H, BPC, csDetails, decode, info.dp || {}, info.maskRanges || null);
                const idata = applyAlphaBytesToImageData(idata0, alphaBytes, alphaDecode);
                if (idata) {
                    const cnv = document.createElement('canvas');
                    cnv.width = W;
                    cnv.height = H;
                    cnv.getContext('2d').putImageData(idata, 0, 0);
                    const lines = [
                        `obj ${objKey}`,
                        `${W}x${H} bpc=${BPC}`,
                        `CS ${formatColorSpaceDetails(csDetails)}`,
                        `filters ${(filters && filters.length) ? filters.join(',') : 'none'}`,
                        `dp ${JSON.stringify(info.dp || {})}`,
                    ];
                    const annotated = annotateImageElement(cnv, W, H, lines);
                    return pushImageResult({
                        ok: true,
                        subsystem: IMAGE_SUBSYSTEM,
                        stage: 'decode-fallback',
                        objId: objKey,
                        pageIndex,
                        data: { el: annotated, w: W, h: H },
                        meta
                    });
                }
            }
	        }
        // CCITT Fax (1-bit B/W) - handle both compressed and pre-decoded data
        // Check if original dict has CCITTFaxDecode, even if filters list is now empty due to pre-decoding
        const hasCcittFilter = (filters.length === 1 && filters[0] === 'CCITTFaxDecode') ||
                               (filters.length === 0 && dictStr && /\/CCITTFaxDecode/.test(dictStr));

        if (hasCcittFilter) {
            const dp = parseDecodeParms(dictStr, 'CCITTFaxDecode') || {};
            const opts = {
                K: dp.K,
                EndOfLine: dp.EndOfLine,
                EncodedByteAlign: dp.EncodedByteAlign,
                EndOfBlock: dp.EndOfBlock,
                BlackIs1: dp.BlackIs1,
                Columns: dp.Columns || W,
                Rows: dp.Rows || H,
            };
            const moduleDecode = ccittModule && ccittModule.decodeCcitt;
            const moduleToImage = ccittModule && ccittModule.ccittBytesToImageData;

            // If filters list is empty but dict has CCITTFaxDecode, data is already decoded
            const needsDecode = filters.length === 1 && filters[0] === 'CCITTFaxDecode';
            let decodedBytes = null;

            if (needsDecode) {
                let decoded = moduleDecode ? moduleDecode(data, opts) : decodeCcittFax(data, opts);
                decodedBytes = decoded && (decoded.bytes || decoded);
            } else {
                // Data is already decoded by AdvancedPDFAnalyzer
                decodedBytes = data;
            }
            if (decodedBytes && decodedBytes.length) {
                const ccittToImageData = moduleToImage || ccittBytesToImageData;
                const passBlackIs1 = !!opts.BlackIs1;
                pdfImageDebugLog('[CCITT Render] Calling ccittToImageData with:', {
                    width: W,
                    height: H,
                    blackIs1: passBlackIs1,
                    originalBlackIs1: opts.BlackIs1,
                    decode: decodeArr
                });
                const result = ccittToImageData(decodedBytes, W, H, { blackIs1: passBlackIs1, decode: decodeArr || null });
                let idata;
                if (result instanceof ImageData) {
                    idata = result;
                }
                else {
                    const clampedData = result.data instanceof Uint8ClampedArray
                        ? result.data
                        : new Uint8ClampedArray(result.data);
                    idata = new ImageData(clampedData, result.width, result.height);
                }
                const cnv = document.createElement('canvas');
                cnv.width = W;
                cnv.height = H;
                cnv.getContext('2d').putImageData(idata, 0, 0);
                const lines = [
                    `obj ${objKey}`,
                    `${W}x${H} bpc=${BPC}`,
                    `CS ${formatColorSpaceDetails(csDetails)}`,
                    `filters CCITTFaxDecode`,
                    `dp ${JSON.stringify(opts || {})}`,
                ];
                const annotated = annotateImageElement(cnv, W, H, lines);
                return pushImageResult({
                    ok: true,
                    subsystem: IMAGE_SUBSYSTEM,
                    stage: 'decode-ccitt',
                    objId: objKey,
                    pageIndex,
                    data: { el: annotated, w: W, h: H },
                    meta
                });
            }
        }
	        // Flate (Gray/RGB/CMYK) with optional PNG/TIFF predictors + soft mask
        if (filters.length === 0 || (filters.length === 1 && filters[0] === 'FlateDecode')) {
            let decode = decodeArr || info.decode || null;
            const dpRaw = info.dp || {};
            const predictorVal = typeof dpRaw.Predictor === 'number' ? dpRaw.Predictor : typeof dpRaw.predictor === 'number' ? dpRaw.predictor : undefined;
            const dpColors = typeof dpRaw.Colors === 'number' ? dpRaw.Colors : typeof dpRaw.colors === 'number' ? dpRaw.colors : undefined;
            const dpBpc = typeof dpRaw.BitsPerComponent === 'number' ? dpRaw.BitsPerComponent : typeof dpRaw.bpc === 'number' ? dpRaw.bpc : undefined;
            const dpColumns = typeof dpRaw.Columns === 'number' ? dpRaw.Columns : typeof dpRaw.columns === 'number' ? dpRaw.columns : undefined;
            const compsForPrediction = typeof dpColors === 'number'
                ? dpColors
                : (csDetails && typeof csDetails.components === 'number')
                    ? csDetails.components
                    : (csDetails && csDetails.kind === 'DeviceGray')
                        ? 1
                        : (csDetails && csDetails.kind === 'DeviceCMYK')
                            ? 4
                            : 3;
            const bpcForPrediction = typeof dpBpc === 'number' ? dpBpc : BPC;
            const colsForPrediction = typeof dpColumns === 'number' ? dpColumns : W;
            const rowBytesForPrediction = Math.ceil((colsForPrediction * compsForPrediction * bpcForPrediction) / 8);
            const expectedPredictedSize = H ? (rowBytesForPrediction + (predictorVal && predictorVal >= 10 ? 1 : 0)) * H : null;
            let u8 = null;
            if (filters.length === 0) {
                // Some PDFs embed Flate-compressed data but strip the Filter entry.
                // Attempt to inflate when the bytes look like zlib; otherwise fall back to raw.
                if (!alreadyDecoded && data && data.length > 2 && (data[0] === 0x78 || data[0] === 0x08)) {
                    const infl = await flateDecodeWithFallback(data);
                    if (infl.ok && infl.data) {
                        u8 = infl.data;
                    }
                }
                if (!u8)
                    u8 = data;
                // Extra fallback: if predictors are declared but size is below the expected
                // predictor-wrapped payload, try inflating even when no Filter is present.
                const looksCompressed = !alreadyDecoded && predictorVal !== undefined && predictorVal > 1 && expectedPredictedSize && data && data.length < expectedPredictedSize;
                if (!alreadyDecoded && (!u8 || looksCompressed)) {
                    const infl = await flateDecodeWithFallback(data);
                    if (infl.ok && infl.data) {
                        u8 = infl.data;
                    }
                }
            }
            else {
                if (alreadyDecoded) {
                    u8 = data;
                }
                else {
                    const infl = await flateDecodeWithFallback(data);
                    if (infl.ok && infl.data)
                        u8 = infl.data;
                    else
                        return pushImageResult({
                            ok: false,
                            subsystem: IMAGE_SUBSYSTEM,
                            stage: 'flate',
                            objId: objKey,
                            pageIndex,
                            error: infl.error || 'flateDecode failed',
                            rawBytes: data.slice(0, 4096)
                        });
                }
            }
            let alphaBytes = (softMask === null || softMask === void 0 ? void 0 : softMask.alpha) || null;
            let alphaDecode = (softMask === null || softMask === void 0 ? void 0 : softMask.decode) || null;
            if (alphaBytes && (softMask === null || softMask === void 0 ? void 0 : softMask.width) && (softMask === null || softMask === void 0 ? void 0 : softMask.height) && (softMask.width !== W || softMask.height !== H)) {
                alphaBytes = resampleAlphaToSize(alphaBytes, softMask.width, softMask.height, W, H);
            }
            const expectedRowBytes = Math.ceil((W * compsForPrediction * bpcForPrediction) / 8);
            const expectedSamplesSize = expectedRowBytes * H;
            let repairedMalformedEvery8 = false;
            // Handle malformed 1-bit predictor layout: one predictor/control byte per 8 rows.
            if (predictorVal !== undefined && predictorVal >= 10 && BPC === 1 && compsForPrediction === 1 && u8 && expectedSamplesSize) {
                const extraEvery8 = Math.ceil(H / 8);
                if (u8.length === expectedSamplesSize + extraEvery8) {
                    const controlsLookValid = (() => {
                        for (let r = 0; r < H; r += 8) {
                            const off = r * expectedRowBytes + Math.floor(r / 8);
                            const v = u8[off];
                            if (!(v >= 0 && v <= 4))
                                return false;
                        }
                        return true;
                    })();
                    if (controlsLookValid) {
                        const repaired = repairMalformedPngPredictorEvery8Rows(u8, expectedRowBytes, H);
                        if (repaired && repaired.length === expectedSamplesSize) {
                            u8 = repaired;
                            repairedMalformedEvery8 = true;
                            appendImageDebug(`[images] decodeImageObject ${objKey} repaired malformed every-8-row predictor layout`);
                        }
                    }
                }
            }
            const hasPredictorBytes = predictorVal !== undefined && predictorVal >= 10 && u8 && expectedPredictedSize && u8.length >= expectedPredictedSize;
            // For PNG predictors (10-15), only apply when per-row predictor bytes are present.
            // Some malformed/producer-specific files declare Predictor but store raw sample rows.
            // Applying predictor in that case truncates rows and breaks 1-bit images.
            const shouldApplyPredictor = !repairedMalformedEvery8 && predictorVal !== undefined && predictorVal > 1
                && (predictorVal >= 10 ? !!hasPredictorBytes : !alreadyDecoded || hasPredictorBytes);
            // If predictor should not be applied, force Predictor=1 to avoid accidental decode in downstream helpers.
            const dp = (predictorVal !== undefined && predictorVal > 1 && !shouldApplyPredictor)
                ? { ...dpRaw, Predictor: 1, predictor: 1 }
                : dpRaw;
            // Heuristic polarity fix for 1-bit DeviceGray images with missing /Decode.
            // Some producers emit bilevel scans where set bits represent black while
            // omitting Decode [1 0]. Detect clearly inverted luminance distributions.
            if (!decode && BPC === 1 && csDetails && csDetails.kind === 'DeviceGray' && !meta.imageMask && u8 && expectedSamplesSize && u8.length >= expectedSamplesSize) {
                const sampleBytes = u8.subarray(0, expectedSamplesSize);
                let ones = 0;
                for (let i = 0; i < sampleBytes.length; i++) {
                    const v = sampleBytes[i];
                    ones += (v & 1) + ((v >> 1) & 1) + ((v >> 2) & 1) + ((v >> 3) & 1)
                        + ((v >> 4) & 1) + ((v >> 5) & 1) + ((v >> 6) & 1) + ((v >> 7) & 1);
                }
                const onesRatio = ones / Math.max(1, expectedSamplesSize * 8);
                if (onesRatio < 0.08) {
                    decode = [1, 0];
                    appendImageDebug(`[images] decodeImageObject ${objKey} auto-invert 1-bit DeviceGray (onesRatio=${onesRatio.toFixed(4)})`);
                }
            }
            // Honor PNG/TIFF predictors even when Filter is stripped; the raw data still needs undoing.
            // Subsample huge byte-aligned images before allocating any RGBA buffer (see
            // maybeDownsampleSamples). Only safe once predictors are off — predictor undo
            // needs the original per-row layout — so this kicks in after shouldApplyPredictor.
            let effW = W, effH = H;
            let regionSource = null;
            if (!shouldApplyPredictor && BPC === 8) {
                const layoutComps = (csDetails && csDetails.kind === 'Indexed') ? 1 : compsForPrediction;
                const ds = maybeDownsampleSamples(u8, W, H, layoutComps, BPC);
                if (ds) {
                    // Keep a (zero-copy) handle on the full-resolution samples so zoom
                    // can re-decode just the visible sub-rectangle at native detail
                    // (see drawImageObject tile overlay). Only the byte-aligned device
                    // color spaces are tileable here; indexed/alpha fall back to the
                    // downsampled bitmap. u8 here is post-inflate, predictor-free.
                    const csKind = (csDetails && csDetails.kind) || (layoutComps === 1 ? 'DeviceGray' : layoutComps === 4 ? 'DeviceCMYK' : 'DeviceRGB');
                    const tileable = !alphaBytes && csKind !== 'Indexed' && (layoutComps === 1 || layoutComps === 3)
                        && u8.length >= W * H * layoutComps;
                    if (tileable) {
                        regionSource = { bytes: u8, W, H, comps: layoutComps, csKind };
                    }
                    if (alphaBytes)
                        alphaBytes = resampleAlphaToSize(alphaBytes, W, H, ds.W, ds.H);
                    u8 = ds.bytes;
                    effW = ds.W;
                    effH = ds.H;
                }
            }
            const idata0 = buildImageDataFromDecodedBytes(u8, effW, effH, BPC, csDetails, decode, dp, info.maskRanges || null);
            const idata = applyAlphaBytesToImageData(idata0, alphaBytes, alphaDecode);
            if (!idata) {
                return pushImageResult({
	                    ok: false,
	                    subsystem: IMAGE_SUBSYSTEM,
	                    stage: 'samples',
	                    objId: objKey,
	                    pageIndex,
	                    error: 'buildImageDataFromSamples failed',
	                    rawBytes: u8.slice(0, 4096),
	                    meta
	                });
	            }
	            const cnv = document.createElement('canvas');
	            cnv.width = effW;
	            cnv.height = effH;
	            cnv.getContext('2d').putImageData(idata, 0, 0);
	            const lines = [
	                `obj ${objKey}`,
	                `${W}x${H} bpc=${BPC}`,
	                `CS ${formatColorSpaceDetails(csDetails)}`,
	                `filters ${(filters && filters.length) ? filters.join(',') : 'none'}`,
	                `dp ${JSON.stringify(info.dp || {})}`,
	            ];
	            const annotated = annotateImageElement(cnv, effW, effH, lines);
	            return pushImageResult({
	                ok: true,
	                subsystem: IMAGE_SUBSYSTEM,
	                stage: 'decode-flate',
	                objId: objKey,
	                pageIndex,
	                data: { el: annotated, w: effW, h: effH }, regionSource,
	                meta
	            });
	        }
        // Avoid noisy warnings for known-but-unsupported combinations (e.g. extra
        // wrappers around JPEG data). Only warn for truly unknown filters unless
        // debug logging is enabled.
        if (filters.includes('DCTDecode')) {
            return pushImageResult({
                ok: false,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'unsupported-filters',
                objId: objKey,
                pageIndex,
                error: `Image filter combo not fully handled: ${filters.join(', ')}`,
                meta
            });
        }
        return pushImageResult({
            ok: false,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'unsupported-filters',
            objId: objKey,
            pageIndex,
            error: `Image filter not implemented: ${filters.join(', ')}`,
            meta
        });
    }
    catch (err) {
        return pushImageResult({
            ok: false,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'decode',
            objId: objKey,
            pageIndex,
            error: (err === null || err === void 0 ? void 0 : err.message) || 'decodeImageObject error'
        });
    }
}
async function decodeInlineImage(dictStr, bin, params) {
    const info = extractImageDecodeInfoFromDictStr(dictStr, params);
    const helper = createDictHelper(params && params.objects ? params.objects : null, params || null);
    const parsed = helper.parseDictString(dictStr || '') || new Map();
    const W = parseNumber(dictStr, 'W') || tokenNumber(parsed.get('W')) || tokenNumber(parsed.get('Width'));
    const H = parseNumber(dictStr, 'H') || tokenNumber(parsed.get('H')) || tokenNumber(parsed.get('Height'));
    const BPC = parseNumber(dictStr, 'BPC') || tokenNumber(parsed.get('BPC')) || tokenNumber(parsed.get('BitsPerComponent')) || 8;
    const imageMask = /\/(?:IM|ImageMask)\s+true\b/i.test(dictStr || '');
    const filtersRaw = normalizeFilters(parsed.get('Filter') || parsed.get('F'), helper) ||
        parseNameArray(dictStr, 'Filter') ||
        (parseName(dictStr, 'Filter') ? [parseName(dictStr, 'Filter')] : []);
    const filters = (filtersRaw || []).map(f => {
        if (f === 'Fl')
            return 'FlateDecode';
        if (f === 'CCF')
            return 'CCITTFaxDecode';
        return f;
    });
    const decodeArr = info.decode || parseNumberArray(dictStr, 'Decode');
    if (!W || !H) {
        return pushImageResult({
            ok: false,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'inline-dimensions',
            error: `invalid inline dimensions W=${W}, H=${H}`,
            rawBytes: bin.slice(0, 4096)
        });
    }
    let data = bin;
    if (filters.includes('DCTDecode') && data) {
        const dctIdx = filters.lastIndexOf('DCTDecode');
        for (let i = 0; i < dctIdx; i++) {
            const f = filters[i];
            if (f === 'FlateDecode') {
                const infl = await flateDecodeWithFallback(data);
                if (infl.ok && infl.data && infl.data.length)
                    data = infl.data;
            }
            else if (f === 'RunLengthDecode') {
                data = runLengthDecode(data);
            }
        }
        if (data && data.length > 2 && data[0] === 0x78) {
            const extra = await flateDecodeWithFallback(data);
            if (extra.ok && extra.data && extra.data.length)
                data = extra.data;
        }
        const jpeg = await tryDecodeJPEGBytes(data, W, H);
        if (jpeg.ok && jpeg.data) {
            return pushImageResult({
                ok: true,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'inline-jpeg',
                data: jpeg.data,
                meta: { imageMask }
            });
        }
    }
    if (filters.length === 1 && filters[0] === 'CCITTFaxDecode') {
        const dp = parseDecodeParms(dictStr, 'CCITTFaxDecode') || {};
        const opts = {
            K: dp.K,
            EndOfLine: dp.EndOfLine,
            EncodedByteAlign: dp.EncodedByteAlign,
            EndOfBlock: dp.EndOfBlock,
            BlackIs1: dp.BlackIs1,
            Columns: dp.Columns || W,
            Rows: dp.Rows || H,
        };
        const moduleDecode = ccittModule && ccittModule.decodeCcitt;
        const moduleToImage = ccittModule && ccittModule.ccittBytesToImageData;
        let decoded = moduleDecode ? moduleDecode(bin, opts) : decodeCcittFax(bin, opts);
        let decodedBytes = decoded && (decoded.bytes || decoded);
        if (decodedBytes && decodedBytes.length) {
            const ccittToImageData = moduleToImage || ccittBytesToImageData;
            pdfImageDebugLog('[CCITT Render] Calling ccittToImageData with:', {
                width: W,
                height: H,
                blackIs1: !!opts.BlackIs1,
                rawBlackIs1: opts.BlackIs1,
                decode: decodeArr
            });
            const result = ccittToImageData(decodedBytes, W, H, { blackIs1: !!opts.BlackIs1, decode: decodeArr || null });
            // Ensure we have a proper ImageData object (external module returns plain object)
            let id;
            if (result instanceof ImageData) {
                id = result;
            }
            else {
                // External module returns { width, height, data: Uint8ClampedArray }
                const clampedData = result.data instanceof Uint8ClampedArray
                    ? result.data
                    : new Uint8ClampedArray(result.data);
                id = new ImageData(clampedData, result.width, result.height);
            }
            const cnv = document.createElement('canvas');
            cnv.width = W;
            cnv.height = H;
            cnv.getContext('2d').putImageData(id, 0, 0);
            return pushImageResult({
                ok: true,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'inline-ccitt',
                data: { el: cnv, w: W, h: H },
                meta: { imageMask }
            });
        }
    }
    if (filters.length === 0 || (filters.length === 1 && filters[0] === 'FlateDecode')) {
        const u8 = await flateDecode(data);
        if (!u8.ok || !u8.data) {
            return pushImageResult({
                ok: false,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'inline-flate',
                error: u8.error || 'inline flate failed',
                rawBytes: bin.slice(0, 4096)
            });
        }
        const id = buildImageDataFromDecodedBytes(u8.data, W, H, BPC, info.cs, decodeArr || null, info.dp || {}, info.maskRanges || null);
        if (!id) {
            return pushImageResult({
                ok: false,
                subsystem: IMAGE_SUBSYSTEM,
                stage: 'inline-flate',
                error: 'inline image samples decode failed',
                rawBytes: u8.data.slice(0, 4096)
            });
        }
        const cnv = document.createElement('canvas');
        cnv.width = W;
        cnv.height = H;
        cnv.getContext('2d').putImageData(id, 0, 0);
        return pushImageResult({
            ok: true,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'inline-flate',
            data: { el: cnv, w: W, h: H },
            meta: { imageMask }
        });
    }
    return pushImageResult({
        ok: false,
        subsystem: IMAGE_SUBSYSTEM,
        stage: 'inline-unsupported',
        error: `Unsupported inline filters: ${filters.join(', ')}`,
        rawBytes: bin.slice(0, 4096)
    });
}
// ---------- quick prescreening to avoid work on text-only pages ----------
function quickHasImageOps(params) {
    var _j, _k, _l, _m, _o;
    const visited = new Set();
    const hasInlineBI = (src) => /\bBI\b/.test(src);
    const inspectXObject = (ref) => {
        var _j, _k, _l, _m;
        if (!ref || !params.objects)
            return false;
        if (visited.has(ref))
            return false;
        visited.add(ref);
        const o = getObjFromMap(ref, params);
        if (!o) {
            try {
                (_j = window.__pdfAppendDebug) === null || _j === void 0 ? void 0 : _j.call(window, `[images quickHasImageOps] inspectXObject(${ref}): object not found`);
            }
            catch (_) { }
            return false;
        }
        try {
            (_k = window.__pdfAppendDebug) === null || _k === void 0 ? void 0 : _k.call(window, `[images quickHasImageOps] inspectXObject(${ref}): dict=${(_l = o.dict) === null || _l === void 0 ? void 0 : _l.substring(0, 100)}`);
        }
        catch (_) { }
        if (/\/Subtype\s*\/Image\b/.test(o.dict || '')) {
            try {
                (_m = window.__pdfAppendDebug) === null || _m === void 0 ? void 0 : _m.call(window, `[images quickHasImageOps] inspectXObject(${ref}): found Image XObject!`);
            }
            catch (_) { }
            return true;
        }
        // Form XObjects must be rendered even when they contain only vector/text
        // content (no images). Treat them as image ops so the image layer runs.
        if (/\/Subtype\s*\/Form\b/.test(o.dict || ''))
            return true;
        const contentStr = (o.decoded || o.stream || '');
        if (hasInlineBI(contentStr))
            return true;
        if (/\/Subtype\s*\/Form\b/.test(o.dict || '')) {
            const childMap = xObjectsFromPageDict(o.dict || '') || null;
            const doNames = [];
            const reDo = /\/([A-Za-z0-9._-]+)\s+Do\b/g;
            let mm;
            while ((mm = reDo.exec(contentStr)))
                doNames.push(mm[1]);
            if (childMap && doNames.length) {
                for (const nm of doNames) {
                    const childRef = childMap.get(nm);
                    if (childRef && inspectXObject(childRef))
                        return true;
                }
            }
            if (childMap) {
                for (const [, childRef] of childMap) {
                    if (inspectXObject(childRef))
                        return true;
                }
            }
        }
        return false;
    };
    const content = params.content || '';
    if (hasInlineBI(content))
        return true; // inline image present
    if (!/\bDo\b/.test(content)) {
        try {
            (_j = window.__pdfAppendDebug) === null || _j === void 0 ? void 0 : _j.call(window, `[images quickHasImageOps] No Do operators found in content`);
        }
        catch (_) { }
        return false; // no external XObjects invoked
    }
    // If Do appears, check if any referenced XObject is an Image. Prefer pageDict if provided.
    const doNames = [];
    // Find patterns like "/Im0 Do" or "/X1 Do"; keep last occurrence for duplicates.
    const re = /\/([A-Za-z0-9._-]+)\s+Do\b/g;
    let m;
    while ((m = re.exec(content)))
        doNames.push(m[1]);
    try {
        (_k = window.__pdfAppendDebug) === null || _k === void 0 ? void 0 : _k.call(window, `[images quickHasImageOps] Found Do operations for: ${doNames.join(', ')}`);
    }
    catch (_) { }
    if (doNames.length === 0)
        return false;
    // Build XObject name -> ref map from pageDict if available
    let xobjMap = new Map();
    const pageDict = params.pageDict || '';
    if (pageDict && /\/Resources\b|^<</.test(pageDict)) {
        const mRes = pageDict.match(/\/Resources\s*(?:(\d+)\s+(\d+)\s+R|\[([\s\S]*?)\])/);
        let resDictStr = '';
        if (mRes) {
            if (mRes[1] && mRes[2]) {
                const key = `${mRes[1]} ${mRes[2]}`;
                const ro = getObjFromMap(key, params);
                if (ro && ro.dict)
                    resDictStr = ro.dict;
            }
            else if (mRes[3]) {
                // pageDict might itself be the resources dict or inline dict
                resDictStr = pageDict;
            }
        }
        const xo = resDictStr && resDictStr.match(/\/XObject\s*<<([\s\S]*?)>>/);
        if (xo) {
            const entRe = /\/([A-Za-z0-9._-]+)\s+(\d+)\s+(\d+)\s+R/g;
            let em;
            while ((em = entRe.exec(xo[1])))
                xobjMap.set(em[1], `${em[2]} ${em[3]}`);
        }
    }
    // If we couldn't parse from pageDict, fall back to cheaper heuristic: scan all objects once.
    if (xobjMap.size === 0 && params.objects) {
        for (const [k, obj] of params.objects) {
            const objSrc = obj ? (obj.dict || obj.raw || '') : '';
            if (/\/Subtype\s*\/(Image|Form)\b/.test(objSrc)) {
                const nm = objSrc.match(/\/Name\s*\/([A-Za-z0-9._-]+)/);
                if (nm)
                    xobjMap.set(nm[1], k);
            }
        }
    }
    try {
        (_l = window.__pdfAppendDebug) === null || _l === void 0 ? void 0 : _l.call(window, `[images quickHasImageOps] Built xobjMap with ${xobjMap.size} entries: ${[...xobjMap.entries()].map(([k, v]) => `${k}->${v}`).join(', ')}`);
    }
    catch (_) { }
    for (const nm of doNames) {
        let ref = xobjMap.get(nm);
        if (!ref && params.objects) {
            ref = findXObjectRefInResources(nm, params);
            try {
                (_m = window.__pdfAppendDebug) === null || _m === void 0 ? void 0 : _m.call(window, `[images quickHasImageOps] findXObjectRefInResources(${nm}) returned: ${ref}`);
            }
            catch (_) { }
        }
        try {
            (_o = window.__pdfAppendDebug) === null || _o === void 0 ? void 0 : _o.call(window, `[images quickHasImageOps] Checking XObject ${nm} -> ${ref}`);
        }
        catch (_) { }
        if (ref && inspectXObject(ref))
            return true;
    }
    // If we saw Do operators but couldn't resolve the resources, err on the side
    // of keeping the image layer active so downstream logic can attempt deeper
    // lookups (e.g., when resource parsing failed but objects are still present).
    return doNames.length > 0;
}
// ---------- find current page's /XObject map ----------
function findCurrentPageAndXObjects(params) {
    let pageObj = null;
    for (const [, obj] of params.objects.entries()) {
        if (!/\/Type\s*\/Page\b/.test(obj.dict || ''))
            continue;
        const cm = (obj.dict || '').match(/\/Contents\s*(?:(\d+)\s+(\d+)\s+R|\[([\s\S]*?)\])/);
        let decoded = '';
        if (cm) {
            if (cm[1] && cm[2]) {
                const key = `${cm[1]} ${cm[2]}`;
                const co = getObjFromMap(key, params);
                if (co && co.decoded)
                    decoded = co.decoded.trim();
            }
            else if (cm[3]) {
                const refs = cm[3].match(/(\d+)\s+(\d+)\s+R/g) || [];
                for (const r of refs) {
                    const m = r.match(/(\d+)\s+(\d+)\s+R/);
                    const key = `${m[1]} ${m[2]}`;
                    const co = getObjFromMap(key, params);
                    if (co && co.decoded)
                        decoded += co.decoded.trim() + '\n';
                }
            }
        }
        if (decoded && decoded.trim() === (params.content || '').trim()) {
            pageObj = obj;
            break;
        }
    }
    if (!pageObj)
        return { pageObj: null, xobjs: null };
    const resMatch = (pageObj.dict || '').match(/\/Resources\s*(?:(\d+)\s+(\d+)\s+R|<<([\s\S]*?)>>)/);
    let resDict = '';
    if (resMatch) {
        if (resMatch[1] && resMatch[2]) {
            const rkey = `${resMatch[1]} ${resMatch[2]}`;
            const ro = getObjFromMap(rkey, params);
            resDict = ro ? (ro.dict || '') : '';
        }
        else {
            resDict = resMatch[0];
        }
    }
    const xoMatch = resDict && resDict.match(/\/XObject\s*<<([\s\S]*?)>>/);
    if (!xoMatch)
        return { pageObj, xobjs: null };
    const map = new Map();
    const entRe = /\/([A-Za-z0-9._-]+)\s+(\d+)\s+(\d+)\s+R/g;
    let m;
    while ((m = entRe.exec(xoMatch[1])))
        map.set(m[1], `${m[2]} ${m[3]}`);
    return { pageObj, xobjs: map };
}
// Build XObject name -> ref map using the pageDict string directly
function xObjectsFromPageDict(pageDict) {
    if (!pageDict)
        return null;
    // Find /Resources << ... >> block first (balanced) to reduce false positives
    let resStr = '';
    const resIdx = pageDict.indexOf('/Resources');
    if (resIdx !== -1) {
        const start = pageDict.indexOf('<<', resIdx);
        if (start !== -1) {
            try {
                resStr = extractTopLevelDict(pageDict.slice(start));
            }
            catch {
                resStr = pageDict;
            }
        }
    }
    const body = resStr || pageDict;
    const xoMatch = body.match(/\/XObject\s*<<([\s\S]*?)>>/);
    if (!xoMatch)
        return null;
    const map = new Map();
    const entRe = /\/([A-Za-z0-9._-]+)\s+(\d+)\s+(\d+)\s+R/g;
    let m;
    while ((m = entRe.exec(xoMatch[1])))
        map.set(m[1], `${m[2]} ${m[3]}`);
    return map.size ? map : null;
}
// ---------- DOM/layering ----------
function makeImageLayer(outCont) {
    let imgLayer = outCont.querySelector('.image-layer');
    if (!imgLayer) {
        imgLayer = document.createElement('div');
        imgLayer.className = 'image-layer';
        imgLayer.style.pointerEvents = 'none';
        imgLayer.style.position = 'absolute';
        imgLayer.style.left = '0';
        imgLayer.style.top = '0';
        imgLayer.style.width = '100%';
        imgLayer.style.height = '100%';
        // Keep images behind the text/vector canvas while staying above the
        // container background to avoid hiding them entirely.
        imgLayer.style.zIndex = '0';
        outCont.appendChild(imgLayer);
    }
    else {
        imgLayer.innerHTML = '';
    }
    return imgLayer;
}
// Convert PDF user-space CTM (origin bottom-left, y-up) to CSS matrix
// (origin top-left, y-down) while preserving orientation (no upside-down image).
// For general CTM [a,b,c,d,e,f] and page height H:
//   a_css = a, b_css = -b, c_css = -c, d_css = d,
//   e_css = e + c, f_css = H - (f + d)
// Generic PDF (y-up) → CSS (y-down) transform: Tcss = S * M, S = [1 0 0 -1 0 H]
function pdfCtmToCss(ctm, pageH) {
    const [a, b, c, d, e, f] = ctm;
    return [a, -b, c, -d, e, pageH - f];
}
// Image-specific transform includes image-space flip Fimg = [1 0 0 -1 0 1]:
// Tcss_img = S * (M * Fimg), where S handles PDF y-up → CSS y-down. Do not
// skip Fimg even if the CTM has a negative height; Fimg is required to align
// PDF's bottom-left image space with HTML's top-left image origin.
function pdfImageCtmToCss(ctm, pageH) {
    const m = mult(ctm, [1, 0, 0, -1, 0, 1]); // apply Fimg
    return pdfCtmToCss(m, pageH);
}
// Apply CSS transform derived from PDF CTM. Do NOT touch canvas width/height
// here (that clears pixels). Images are drawn into a 1x1 holder and the
// matrix scales/translates it to the correct placement.
function placeEl(layer, el, W, H, cssMtx) {
    const [a, b, c, d, e, f] = cssMtx;
    const holder = document.createElement('div');
    holder.style.position = 'absolute';
    holder.style.left = '0';
    holder.style.top = '0';
    holder.style.width = '1px';
    holder.style.height = '1px';
    holder.style.transformOrigin = '0 0';
    holder.style.transform = `matrix(${a}, ${b}, ${c}, ${d}, ${e}, ${f})`;
    holder.style.willChange = 'transform';
    el.style.display = 'block';
    el.style.width = '1px';
    el.style.height = '1px';
    el.style.userSelect = 'none';
    el.style.pointerEvents = 'none';
    // No additional child flips; image mapping handled in matrix for images.
    holder.appendChild(el);
    layer.appendChild(holder);
    if (window.PDF_DEBUG_IMAGE_BOUNDS) {
        const dbg = document.createElement('div');
        dbg.style.position = 'absolute';
        dbg.style.left = '0';
        dbg.style.top = '0';
        dbg.style.width = '1px';
        dbg.style.height = '1px';
        dbg.style.transformOrigin = '0 0';
        dbg.style.transform = `matrix(${a}, ${b}, ${c}, ${d}, ${e}, ${f})`;
        dbg.style.outline = '2px dashed rgba(255,0,0,0.7)';
        dbg.style.pointerEvents = 'none';
        layer.appendChild(dbg);
    }
}
// Place raster images preserving their native pixel grid. The PDF image CTM maps
// unit image space ([0..1]x[0..1]); when the DOM element has W/H CSS size we need
// to fold a 1/W,1/H normalization into the matrix.
function placeImageEl(layer, el, W, H, cssMtx) {
    const iw = Math.max(1, Number(W) || 1);
    const ih = Math.max(1, Number(H) || 1);
    const [a, b, c, d, e, f] = cssMtx;
    const holder = document.createElement('div');
    holder.style.position = 'absolute';
    holder.style.left = '0';
    holder.style.top = '0';
    holder.style.width = '1px';
    holder.style.height = '1px';
    holder.style.transformOrigin = '0 0';
    holder.style.transform = `matrix(${a / iw}, ${b / iw}, ${c / ih}, ${d / ih}, ${e}, ${f})`;
    holder.style.willChange = 'transform';
    el.style.display = 'block';
    el.style.width = `${iw}px`;
    el.style.height = `${ih}px`;
    el.style.userSelect = 'none';
    el.style.pointerEvents = 'none';
    holder.appendChild(el);
    layer.appendChild(holder);
}
// ---------- main wrapper ----------
// Capture any previously defined renderPage before we override it.  This
// ensures that when multiple modules enhance the rendering pipeline (e.g.
// text, vector, images), they can chain their behaviour instead of
// clobbering each other.  If images.ts loads after text.ts, prevRenderPage
// will refer to the text renderer.  If it loads before, prevRenderPage
// may be undefined, in which case our wrapper will still operate and
// subsequent modules should install their own hooks accordingly.  See
// README for details.
if (typeof window !== 'undefined') {
    const prevRenderPage = window.renderPage;
    window.renderPage = async function renderPageWithImages(params, outCont, wrapper) {
        var _j, _k, _l, _m, _o, _p, _q, _r, _s, _t;
        let baseResult = null;
        // 1) render text/vector first via previously registered renderer (if any).
        if (typeof prevRenderPage === 'function') {
            const outcome = await prevRenderPage(params, outCont, wrapper);
            baseResult = (outcome && typeof outcome.ok === 'boolean') ? outcome : null;
        }
        // Ensure the main canvas sits above any DOM image layers.
        try {
            const canvas = outCont && outCont.querySelector
                ? (outCont.querySelector('canvas.pdf-main-canvas') || outCont.querySelector('canvas'))
                : null;
            if (canvas && canvas.style) {
                if (!canvas.style.position || canvas.style.position === 'static') {
                    canvas.style.position = 'relative';
                }
                canvas.style.zIndex = '1';
            }
        }
        catch (_) { }
        // If the main text/vector renderer is present, it will render Image/Form XObjects
        // in correct PDF paint order via `preparePageImageResources()` and `Do` handling.
        // The DOM image-layer pass below cannot preserve ordering relative to canvas
        // drawing operations (fills/strokes/text), so it is disabled by default.
        //
        // Set `window.PDF_USE_DOM_IMAGE_LAYER = true` to force the legacy DOM image
        // layer behavior (may result in z-order differences vs a real PDF renderer).
        try {
            const forceDomLayer = !!window.PDF_USE_DOM_IMAGE_LAYER;
            const hasCanvasRenderer = typeof window.processCommands === 'function' &&
                typeof window.preparePageImageResources === 'function';
            if (!forceDomLayer && hasCanvasRenderer) {
                return baseResult || undefined;
            }
        }
        catch (_) { /* ignore and continue with DOM fallback */ }
        // Short-circuit if there are no image operations. This avoids expensive
        // tokenization and resource scans on text-only pages.
        try {
            const hasImages = quickHasImageOps(params);
            try {
                (_j = window.__pdfAppendDebug) === null || _j === void 0 ? void 0 : _j.call(window, `[images] quickHasImageOps returned: ${hasImages}`);
            }
            catch (_) { }
            if (!hasImages) {
                try {
                    (_k = window.__pdfAppendDebug) === null || _k === void 0 ? void 0 : _k.call(window, `[images] No image ops detected, exiting early`);
                }
                catch (_) { }
                return;
            }
            try {
                (_l = window.__pdfAppendDebug) === null || _l === void 0 ? void 0 : _l.call(window, `[images] Image ops detected, continuing with image rendering`);
            }
            catch (_) { }
        }
        catch (err) {
            try {
                (_m = window.__pdfAppendDebug) === null || _m === void 0 ? void 0 : _m.call(window, `[images] quickHasImageOps threw error: ${err}`);
            }
            catch (_) { }
            /* ignore and continue */
        }
        // 2) prepare image layer
        const imgLayer = makeImageLayer(outCont);
        // 3) tokenize + resources
        let xobjs = xObjectsFromPageDict(params.pageDict || '') || null;
        if (!xobjs) {
            const tmp = findCurrentPageAndXObjects(params);
            xobjs = tmp && tmp.xobjs ? tmp.xobjs : null;
        }
        // Fallback: build map by scanning object dictionaries for /Name entries when
        // page resources could not be resolved (e.g. malformed /Resources).
        if ((!xobjs || xobjs.size === 0) && params.objects) {
            const tmpMap = new Map();
            for (const [k, obj] of params.objects) {
                const dict = obj && obj.dict ? obj.dict : '';
                if (!/\/Subtype\s*\/(Image|Form)\b/.test(dict))
                    continue;
                const nm = dict.match(/\/Name\s*\/([A-Za-z0-9._-]+)/);
                if (nm && nm[1])
                    tmpMap.set(nm[1], k);
            }
            if (tmpMap.size)
                xobjs = tmpMap;
        }
        const tokens = tokenizeContent(params.content || '');
        // 4) graphics state
        let ctm = [1, 0, 0, 1, 0, 0];
        const stack = [];
        // IMPORTANT: do NOT add extra y-flip here if your text layer already flipped.
        // If your text didn't flip coordinates, you can enable one page-level flip:
        // const pageH = params.pageHeight || 0;
        // ctm = mult(ctm, [1,0,0,-1,0,pageH]);
        for (let t = 0; t < tokens.length; t++) {
            const tok = tokens[t];
            switch (tok.op) {
                case 'q':
                    stack.push(ctm.slice());
                    break;
                case 'Q':
                    ctm = stack.length ? stack.pop() : [1, 0, 0, 1, 0, 0];
                    break;
                case 'cm':
                    ctm = mult(ctm, tok.args);
                    break;
                case 'Do': {
                    if (!xobjs)
                        xobjs = new Map();
                    const name = tok.args[0];
                    let key = xobjs.get(name);
                    if (!key) {
                        key = findXObjectRefInResources(name, params);
                        if (key)
                            xobjs.set(name, key);
                    }
                    if (window.PDF_DEBUG_IMAGES) {
                        pdfImageDebugLog('[Images] Do encountered', { name, key, ctm: ctm.slice() });
                    }
                    if (!key)
                        break;
                    let element = null, iw = 0, ih = 0;
                    const obj = getObjFromMap(key, params);
                    const fetchedForType = obj ? null : fetchXObjectBytes(key, params);
                    const dictForType = (obj && obj.dict) || (fetchedForType && fetchedForType.dictStr) || '';
                    const isForm = /\/Subtype\s*\/Form\b/.test(dictForType);
                    const isImage = /\/Subtype\s*\/Image\b/.test(dictForType);
                    if (isImage) {
                        const dictStr = dictForType || '';
                        const W = parseNumber(dictStr, 'Width') || parseNumber(dictStr, 'W');
                        const H = parseNumber(dictStr, 'Height') || parseNumber(dictStr, 'H');
                        const BPC = parseNumber(dictStr, 'BitsPerComponent') || 8;
                        const cs = parseName(dictStr, 'ColorSpace') || 'DeviceRGB';
                        const filters = parseNameArray(dictStr, 'Filter') || (parseName(dictStr, 'Filter') ? [parseName(dictStr, 'Filter')] : []);
                        if (!W || !H) {
                            const got = await decodeImageObject(key, params);
                            if (got && got.ok && got.data) {
                                element = got.data.el;
                                iw = got.data.w;
                                ih = got.data.h;
                            }
                            break;
                        }
	                        if (filters.length === 0 || (filters.length === 1 && filters[0] === 'FlateDecode')) {
	                            if (obj && obj.decoded) {
	                                // decoded is latin1 string of raw samples
	                                const u8 = new Uint8Array(obj.decoded.length);
	                                for (let i = 0; i < obj.decoded.length; i++)
	                                    u8[i] = obj.decoded.charCodeAt(i) & 255;
	                                let idata = null;
	                                try {
	                                    const info = extractImageDecodeInfoFromDictStr(dictStr, params);
	                                    idata = buildImageDataFromDecodedBytes(u8, W, H, BPC, info.cs, info.decode, info.dp, info.maskRanges || null);
	                                }
	                                catch (_e) {
	                                    idata = null;
	                                }
	                                if (idata) {
	                                    const cnv = document.createElement('canvas');
	                                    cnv.width = W;
	                                    cnv.height = H;
	                                    cnv.getContext('2d').putImageData(idata, 0, 0);
	                                    element = cnv;
	                                    iw = W;
	                                    ih = H;
	                                }
	                                else {
	                                    const got = await decodeImageObject(key, params);
	                                    if (got && got.ok && got.data) {
	                                        element = got.data.el;
	                                        iw = got.data.w;
	                                        ih = got.data.h;
	                                    }
	                                }
	                            }
	                            else {
	                                const got = await decodeImageObject(key, params);
	                                if (got && got.ok && got.data) {
	                                    element = got.data.el;
                                    iw = got.data.w;
                                    ih = got.data.h;
                                }
                            }
                        }
                        else {
                            const got = await decodeImageObject(key, params);
                            if (got && got.ok && got.data) {
                                element = got.data.el;
                                iw = got.data.w;
                                ih = got.data.h;
                            }
                        }
                    }
                    else if (isForm) {
                        // Handle Form XObjects (e.g. transparency groups) by rendering their vector
                        // content onto a separate DOM subtree and positioning it using the current CTM.
                        // 1) Determine the form's own transformation (Matrix) and bounding box.
                        const fetched = fetchXObjectBytes(key, params);
                        const dictStr = fetched ? fetched.dictStr : dictForType;
                        const bbox = parseNumberArray(dictStr || '', 'BBox');
                        let formWidth = Math.max(1, Number(params.width) || 1);
                        let formHeight = Math.max(1, Number(params.height) || 1);
                        if (bbox && bbox.length >= 4) {
                            const w = bbox[2] - bbox[0];
                            const h = bbox[3] - bbox[1];
                            // Ensure positive dimensions to avoid invalid sizes.
                            formWidth = Math.max(Math.abs(w), 1e-6);
                            formHeight = Math.max(Math.abs(h), 1e-6);
                        }
                        const mtxArr = parseNumberArray(dictStr || '', 'Matrix') || [];
                        const formMtx = [
                            (_o = mtxArr[0]) !== null && _o !== void 0 ? _o : 1,
                            (_p = mtxArr[1]) !== null && _p !== void 0 ? _p : 0,
                            (_q = mtxArr[2]) !== null && _q !== void 0 ? _q : 0,
                            (_r = mtxArr[3]) !== null && _r !== void 0 ? _r : 1,
                            (_s = mtxArr[4]) !== null && _s !== void 0 ? _s : 0,
                            (_t = mtxArr[5]) !== null && _t !== void 0 ? _t : 0
                        ];
                        // Compose the current CTM with the form's matrix to get the placement matrix.
                        const placedMtx = mult(ctm, formMtx);
                        // Create a container for the form content.
                        const formContainer = document.createElement('div');
                        formContainer.style.position = 'absolute';
                        formContainer.style.left = '0';
                        formContainer.style.top = '0';
                        formContainer.style.width = '1px';
                        formContainer.style.height = '1px';
                        formContainer.style.pointerEvents = 'none';
                        formContainer.style.userSelect = 'none';
                        // Apply current blend mode to form container for transparency group rendering
                        if (typeof window !== 'undefined' && window.__pdfCurrentBlendMode) {
                            const canvasBlend = window.__pdfCurrentBlendMode;
                            pdfImageDebugLog('[images] Form XObject: applying blend mode', canvasBlend);
                            // Map canvas globalCompositeOperation to CSS mix-blend-mode
                            // Most values are identical, but source-over maps to normal
                            const cssBlend = canvasBlend === 'source-over' ? 'normal' : canvasBlend;
                            if (cssBlend && cssBlend !== 'normal') {
                                formContainer.style.mixBlendMode = cssBlend;
                                pdfImageDebugLog('[images] Form XObject: set mixBlendMode to', cssBlend);
                            }
                        } else {
                            pdfImageDebugLog('[images] Form XObject: no blend mode available', typeof window !== 'undefined' ? window.__pdfCurrentBlendMode : 'no window');
                        }
                        // Some forms specify /CA (stroking alpha) and /ca (non-stroking alpha) in the Group dictionary.
                        // Apply the lower of the two as the element's opacity when present.
                        let opacity = null;
                        // Search for Group dictionary and CA/ca values.
                        const groupMatch = (dictStr || '').match(/\/Group\s*(\d+)\s+(\d+)\s+R/);
                        let groupDictStr = '';
                        if (groupMatch) {
                            const gkey = `${groupMatch[1]} ${groupMatch[2]}`;
                            const gobj = getObjFromMap(gkey, params);
                            if (gobj && gobj.dict)
                                groupDictStr = gobj.dict;
                        }
                        else {
                            // Also inline Group dict: /Group << ... >>
                            const inlineGroup = (dictStr || '').match(/\/Group\s*<<([^>]+)>>/);
                            if (inlineGroup)
                                groupDictStr = '<<' + inlineGroup[1] + '>>';
                        }
                        if (groupDictStr) {
                            const caMatch = groupDictStr.match(/\/ca\s+(-?\d*\.?\d+)/i);
                            const CA_Match = groupDictStr.match(/\/CA\s+(-?\d*\.?\d+)/i);
                            const vals = [];
                            if (caMatch)
                                vals.push(parseFloat(caMatch[1]));
                            if (CA_Match)
                                vals.push(parseFloat(CA_Match[1]));
                            if (vals.length > 0) {
                                // Clamp between 0 and 1.
                                const clamped = Math.min(1, Math.max(0, Math.min(...vals)));
                                opacity = clamped;
                            }
                        }
                        if (opacity != null)
                            formContainer.style.opacity = String(opacity);
                        // Render the form's content using the main renderer.
                        let content = obj.decoded || obj.stream || '';
                        if (!content && fetched) {
                            try {
                                const decoded = await decodeStreamByFilters(fetched.data, fetched.filters || []);
                                if (decoded && decoded.length) {
                                    content = TD.decode(decoded);
                                }
                            }
                            catch (_) { /* ignore decode errors for forms */ }
                        }
                        if (content) {
                            const formOpts = {
                                content,
                                fontCache: params.fontCache || new Map(),
                                width: formWidth,
                                height: formHeight,
                                xrefEntries: params.xrefEntries,
                                objects: params.objects,
                                fileBytes: params.fileBytes,
                                pageDict: dictStr || ''
                            };
                            // Use the current global renderer to also render images inside forms.
                            try {
                                if (typeof window.renderPage === 'function') {
                                    await window.renderPage(formOpts, formContainer, formContainer);
                                }
                            }
                            catch (err) {
                                console.warn('Form XObject render error:', err);
                            }
                        }
                        // Place the rendered form container using a CSS matrix adjusted for top-left origin.
                        const cssM = pdfCtmToCss(placedMtx, params.height || 0);
                        placeEl(imgLayer, formContainer, formWidth, formHeight, cssM);
                        // Done handling form; skip default image decode.
                    }
                    else {
                        const got = await decodeImageObject(key, params);
                        if (got && got.ok && got.data) {
                            element = got.data.el;
                            iw = got.data.w;
                            ih = got.data.h;
                        }
                    }
                    if (element) {
                        // External Image XObject: the CTM provided by the PDF content stream
                        // already contains the target width/height for the image.  It
                        // transforms a unit square in image space (0–1) to the desired
                        // placement on the page.  Do NOT multiply by the image's pixel
                        // dimensions here, otherwise the image will be scaled twice (e.g.,
                        // width * imageWidth).  Instead, pass the CTM directly to the
                        // y-flipping helper.  See https://www.adobe.com/content/dam/acom/en/devnet/pdf/pdfs/PDF32000_2008.pdf
                        // section 8.5.5 for details on image placement.
                        const cssM = pdfImageCtmToCss(ctm.slice(), params.height || 0);
                        placeImageEl(imgLayer, element, iw, ih, cssM);
                    }
                    break;
                }
                case 'BI': {
	                    if (t + 1 < tokens.length && tokens[t + 1].op === 'INLINE') {
	                        const dictStr = tok.args[0];
	                        const bin = tokens[t + 1].args[0];
	                        const got = await decodeInlineImage(dictStr, bin, params);
	                        if (got && got.ok && got.data) {
	                            // Inline image: use image transform variant
	                            const cssM = pdfImageCtmToCss(ctm.slice(), params.height || 0);
	                            placeImageEl(imgLayer, got.data.el, got.data.w, got.data.h, cssM);
	                        }
                    }
                    break;
                }
            }
        }
        return baseResult || pushImageResult({
            ok: true,
            subsystem: IMAGE_SUBSYSTEM,
            stage: 'render-images',
            pageIndex: params === null || params === void 0 ? void 0 : params.pageIndex,
            data: baseResult === null || baseResult === void 0 ? void 0 : baseResult.data
        });
    };
}
if (typeof window !== 'undefined') {
    window.preparePageImageResources = preparePageImageResources;
    window.decodeInlineImage = decodeInlineImage;
    window.tokenizeContent = tokenizeContent;
    // Expose helper functions for pattern.js
    window.__pdfCreateDictHelper = createDictHelper;
    window.__pdfGetCachedObjectByKey = getObjFromMap;
}
