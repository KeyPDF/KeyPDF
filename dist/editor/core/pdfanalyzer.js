"use strict";
// @ts-nocheck
// AdvancedPDFAnalyzer
// Fixed version with improved XRef stream parsing for linearized PDFs
// Full working version supporting:
// - PDF 1.4/1.5/1.6/1.7 classic XRef tables
// - PDF 1.5+ XRef streams (including FlateDecode)
// - Linearized PDFs that put startxref at 0
// - Embedded object streams (ObjStm) with FlateDecode
// - Robust fallback scanning
// Note: MAX_RECURSION_DEPTH accessed from window.__pdfUtils (loaded from utils.js)
// Optional CCITT decoder reuse - use var to allow redeclaration across files
var ccittModule = null;
try {
    if (typeof globalThis !== 'undefined' && globalThis.__pdfCcittModule) {
        ccittModule = globalThis.__pdfCcittModule;
    }
    else if (typeof window !== 'undefined' && window.__pdfCcittModule) {
        ccittModule = window.__pdfCcittModule;
    }
    else if (typeof require !== 'undefined') {
        ccittModule = require('./js modules/ccitt');
        if (typeof globalThis !== 'undefined') {
            globalThis.__pdfCcittModule = ccittModule;
        }
    }
}
catch (_e) { /* ignore */ }
const ANALYZER_SUBSYSTEM = "xref";
const ANALYZER_TRACE = (typeof globalThis !== 'undefined' && globalThis.__PDF_ENGINE_TRACE__) ||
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
function pushAnalyzerResult(result) {
    try {
        if (ANALYZER_TRACE && typeof ANALYZER_TRACE.add === 'function') {
            ANALYZER_TRACE.add(result);
        }
    }
    catch (_) { /* ignore trace push errors */ }
    return result;
}

// ========== Efficient Tree Parsing Infrastructure (from tree/root.js) ==========
// These classes provide binary-first parsing instead of string-based regex parsing
// for significantly better performance, especially on large PDFs

class ByteReader {
    constructor(bytes) {
        this.bytes = bytes;
        this.pos = 0;
    }
    clone(at = 0) {
        const r = new ByteReader(this.bytes);
        r.pos = at;
        return r;
    }
    seek(position) {
        this.pos = Math.max(0, Math.min(position, this.bytes.length));
    }
    tell() {
        return this.pos;
    }
    readByte() {
        if (this.pos >= this.bytes.length) return null;
        return this.bytes[this.pos++];
    }
    peekByte() {
        if (this.pos >= this.bytes.length) return null;
        return this.bytes[this.pos];
    }
    read(n) {
        const end = Math.min(this.pos + n, this.bytes.length);
        const slice = this.bytes.subarray(this.pos, end);
        this.pos = end;
        return slice;
    }
}

function isWhite(b) {
    return b === 0x20 || b === 0x0d || b === 0x0a || b === 0x09 || b === 0x0c || b === 0x00;
}

function isDelimiterByte(b) {
    return b === 0x28 || b === 0x29 || b === 0x3c || b === 0x3e ||
           b === 0x5b || b === 0x5d || b === 0x7b || b === 0x7d ||
           b === 0x2f || b === 0x25;
}

// Helper functions for reference handling
function makeRef(obj, gen) {
    return { type: 'ref', obj, gen };
}

function isRef(v) {
    return v && v.type === 'ref';
}

function refKey(ref) {
    return `${ref.obj}_${ref.gen}`;
}

function refFromKey(key) {
    const [obj, gen] = key.split('_').map(Number);
    return makeRef(obj, gen);
}

function isName(v, name) {
    return v && v.type === 'name' && (name ? v.value === name : true);
}
function parseLinearizationInteger(dictBody, key) {
    const match = String(dictBody || '').match(new RegExp(`/${key}\\s+(\\d+)`));
    return match ? parseInt(match[1], 10) : null;
}
function parseLinearizationNumber(dictBody, key) {
    const match = String(dictBody || '').match(new RegExp(`/${key}\\s+([0-9]+(?:\\.[0-9]+)?)`));
    return match ? parseFloat(match[1]) : null;
}
function parseLinearizationArray(dictBody, key) {
    const match = String(dictBody || '').match(new RegExp(`/${key}\\s*\\[([^\\]]+)\\]`));
    if (!match)
        return [];
    return match[1].trim().split(/\s+/).map((value) => parseInt(value, 10)).filter((value) => Number.isFinite(value));
}
function inspectLinearizationDictionary(pdfText, fileSize) {
    const result = {
        isLinearized: false,
        objectNumber: null,
        generation: null,
        linearizedVersion: null,
        fileLength: null,
        hintPairs: [],
        firstPageObject: null,
        endOfFirstPage: null,
        pageCount: null,
        mainXRefOffset: null,
        firstPageNumber: 0,
        issues: []
    };
    const head = String(pdfText || '').slice(0, 1024);
    const match = head.match(/(\d+)\s+(\d+)\s+obj\s*<<([\s\S]*?\/Linearized\s+[0-9.]+[\s\S]*?)>>/);
    if (!match)
        return result;
    const dictBody = match[3];
    result.isLinearized = true;
    result.objectNumber = parseInt(match[1], 10);
    result.generation = parseInt(match[2], 10);
    result.linearizedVersion = parseLinearizationNumber(dictBody, 'Linearized');
    result.fileLength = parseLinearizationInteger(dictBody, 'L');
    result.hintPairs = parseLinearizationArray(dictBody, 'H');
    result.firstPageObject = parseLinearizationInteger(dictBody, 'O');
    result.endOfFirstPage = parseLinearizationInteger(dictBody, 'E');
    result.pageCount = parseLinearizationInteger(dictBody, 'N');
    result.mainXRefOffset = parseLinearizationInteger(dictBody, 'T');
    result.firstPageNumber = parseLinearizationInteger(dictBody, 'P') || 0;
    if (result.fileLength !== fileSize) {
        result.issues.push(`/L mismatch: declared ${result.fileLength == null ? 'missing' : result.fileLength}, actual ${fileSize}`);
    }
    if (!(result.hintPairs.length === 2 || result.hintPairs.length === 4)) {
        result.issues.push(`/H must contain 2 or 4 integers`);
    }
    if (!Number.isFinite(result.firstPageObject) || result.firstPageObject <= 0) {
        result.issues.push(`/O missing or invalid`);
    }
    if (!Number.isFinite(result.endOfFirstPage) || result.endOfFirstPage <= 0) {
        result.issues.push(`/E missing or invalid`);
    }
    if (!Number.isFinite(result.pageCount) || result.pageCount <= 0) {
        result.issues.push(`/N missing or invalid`);
    }
    if (!Number.isFinite(result.mainXRefOffset) || result.mainXRefOffset < 0) {
        result.issues.push(`/T missing or invalid`);
    }
    return result;
}

// Efficient reference extraction from Kids arrays
function extractKidsRefs(kidsValue) {
    const refs = [];
    if (!kidsValue) return refs;

    // Handle array type from parsed objects
    if (kidsValue.type === 'array' && Array.isArray(kidsValue.value)) {
        for (const kid of kidsValue.value) {
            if (isRef(kid)) {
                refs.push(kid.obj);
            }
        }
    }
    // Handle string-based references (legacy format)
    else if (Array.isArray(kidsValue)) {
        for (const kidRef of kidsValue) {
            if (typeof kidRef === 'string') {
                const match = kidRef.match(/^(\d+)\s+\d+\s+R$/);
                if (match) {
                    refs.push(parseInt(match[1]));
                }
            }
        }
    }

    return refs;
}

// Cached regex for reference extraction (avoids recompiling)
const REF_REGEX = /^(\d+)\s+\d+\s+R$/;

// Extract object number from reference string efficiently
// Returns null if not a valid reference
function extractObjNum(refString) {
    if (typeof refString !== 'string') return null;
    const match = REF_REGEX.exec(refString);
    return match ? parseInt(match[1]) : null;
}

// Extract all object numbers from array of references
function extractObjNums(refsArray) {
    if (!Array.isArray(refsArray)) return [];
    const nums = [];
    for (const ref of refsArray) {
        const num = extractObjNum(ref);
        if (num !== null) nums.push(num);
    }
    return nums;
}
function brotliAsStoredZlib(bytes) {
    const b = (typeof window !== 'undefined' && window.__kpBrotli) || (typeof globalThis !== 'undefined' && globalThis.__kpBrotli);
    if (!b) throw new Error('BrotliDecode stream: decoder not loaded');
    return b.decompressAsZlib(bytes); // a worker loads the dictionary on first use
}
function getPdfWasmApi() {
    const api = (typeof globalThis !== 'undefined' && globalThis.__pdfWasm)
        || (typeof window !== 'undefined' && window.__pdfWasm)
        || null;
    if (api && typeof api.isReady === 'function' && api.isReady()) {
        return api;
    }
    return null;
}
class AdvancedPDFAnalyzer {
    constructor() {
        this.logs = [];
        this.xrefTables = [];
        this.objects = new Map();
        this.pageToObjectMap = new Map();
        // Use Windows‑1252 encoding rather than ISO‑8859‑1 for
        // general PDF structure. Many PDFs embed extended characters
        // (e.g. smart quotes, registered symbols) that map correctly
        // under Windows‑1252 but not under strict latin1. Fallback to
        // latin1 decoding if the preferred encoding is unavailable.
        try {
            this.textDecoder = new TextDecoder('windows-1252');
        }
        catch (_) {
            this.textDecoder = new TextDecoder('latin1');
        }
        this.currentPDFData = null;
        this.analysisResults = null;
        this.currentFileName = "";
        this.consolidatedEntries = new Map();
    }
    getLogs() { return this.logs; }
    getAnalysisResults() { return this.analysisResults; }
    getCurrentFileName() { return this.currentFileName; }
    getObjects() { return this.objects; }
    getPageToObjectMap() { return this.pageToObjectMap; }
    getObjectByNumber(objNum) { return this.objects.get(objNum); }
    getObjectsForPage(pageNumber) {
        const pageNumInt = parseInt(pageNumber);
        if (this.pageToObjectMap.has(pageNumInt)) {
            const objectNumbersForPage = this.pageToObjectMap.get(pageNumInt) || [];
            return objectNumbersForPage.map(objNum => this.objects.get(objNum)).filter(obj => obj);
        }
        return [];
    }
    getAllObjectsAsArray() { return Array.from(this.objects.values()); }
    getConsolidatedXrefMap() {
        const consolidated = new Map();
        for (const table of this.xrefTables) {
            if (!table || !Array.isArray(table.entries))
                continue;
            for (const entry of table.entries) {
                // Do not overwrite newer entries when merging older sections via /Prev
                if (entry && typeof entry.objNum === 'number' && !consolidated.has(entry.objNum)) {
                    consolidated.set(entry.objNum, entry);
                }
            }
        }
        return consolidated;
    }
    log(message, type = 'info') {
        const timestamp = new Date().toLocaleTimeString();
        this.logs.push(`[${timestamp}] ${message}`);
        const quietMode = typeof window !== 'undefined' && !!window.__PDF_QUIET_MODE;
        if (quietMode)
            return;
        if (typeof console !== 'undefined') { // Ensure console exists (for non-browser environments)
            if (type === 'error')
                console.error(message);
            else if (type === 'warn')
                console.warn(message);
            else
                console.log(message);
        }
    }
    async processFile(file) {
        if (!file || file.type !== 'application/pdf') {
            return pushAnalyzerResult({
                ok: false,
                subsystem: ANALYZER_SUBSYSTEM,
                stage: 'process-file',
                error: 'Please select a valid PDF file.'
            });
        }
        this.resetAnalysisState();
        this.currentFileName = file.name;
        try {
            const arrayBuffer = await file.arrayBuffer();
            this.currentPDFData = new Uint8Array(arrayBuffer);
            this.log(`Starting analysis of ${this.currentFileName} (${arrayBuffer.byteLength} bytes)`);
            const result = await this.analyzePDF(this.currentPDFData);
            this.analysisResults = result && result.ok ? result.data : null;
            return result;
        }
        catch (error) {
            this.log(`ERROR: ${error.message}\n${error.stack}`, 'error');
            return pushAnalyzerResult({
                ok: false,
                subsystem: ANALYZER_SUBSYSTEM,
                stage: 'process-file',
                error: error && error.message ? error.message : 'Error analyzing PDF'
            });
        }
    }
    resetAnalysisState() {
        this.logs = [];
        this.xrefTables = [];
        this.objects.clear();
        this.pageToObjectMap.clear();
        this.analysisResults = null;
        this.currentPDFData = null;
        this.currentFileName = "";
        this.consolidatedEntries = new Map();
    }
    async analyzePDF(data) {
        try {
            const pdfText = this.textDecoder.decode(data); // Use latin1 for general PDF structure
            if (!pdfText.startsWith('%PDF-')) {
                return pushAnalyzerResult({
                    ok: false,
                    subsystem: ANALYZER_SUBSYSTEM,
                    stage: 'parse-header',
                    error: 'Invalid PDF file: Does not start with %PDF-',
                    rawBytes: data ? data.slice(0, 4096) : undefined
                });
            }
            const analysis = {
                pageCount: 0,
                objectTypeCounts: {},
                totalObjects: 0,
                version: '',
                fileSize: data.length,
                linearization: null,
                isEncrypted: false,
                hasSignatures: false,
                xrefTableDetails: [],
                pageStructure: []
            };
            const versionMatch = pdfText.match(/%PDF-(\d+\.\d+)/);
            if (versionMatch)
                analysis.version = versionMatch[1];
            this.log(`PDF Version: ${analysis.version || 'Unknown'}`);
            analysis.linearization = inspectLinearizationDictionary(pdfText, data.length);
            if (analysis.linearization.isLinearized) {
                const lin = analysis.linearization;
                this.log(`Linearization: yes (obj ${lin.objectNumber} ${lin.generation}, /L=${lin.fileLength}, /N=${lin.pageCount}, /T=${lin.mainXRefOffset})`);
                if (lin.issues.length) {
                    lin.issues.forEach(issue => this.log(`Linearization warning: ${issue}`, 'warn'));
                }
            }
            else {
                this.log('Linearization: no');
            }
            const xrefResult = this.parseAllXRefSources(pdfText, data);
            if (!xrefResult.ok)
                return xrefResult;
            analysis.xrefTableDetails = this.xrefTables.map(table => ({
                position: table.position,
                type: table.type,
                entryCount: table.entries.length
            }));
            this.parseObjectsFromXRef(pdfText, data);
            if (this.objects.size === 0 && pdfText.includes('obj')) {
                this.log('XRef parsing yielded no objects, attempting direct object scan (less reliable).');
                this.scanForAllObjects(pdfText, data); // Pass data for stream extraction
            }
            analysis.isEncrypted = this.checkForEncryptionDictionary(pdfText); // Pass pdfText
            this.log(`Encryption: ${analysis.isEncrypted ? 'Yes (Encrypt dictionary found)' : 'No'}`);
            analysis.hasSignatures = this.checkForDigitalSignatures();
            this.log(`Digital Signatures: ${analysis.hasSignatures ? 'Yes (Signature fields found)' : 'No'}`);
            const pageInfo = this.extractPageInformation(pdfText, data);
            analysis.pageCount = pageInfo.count;
            analysis.pageStructure = pageInfo.pages; // Array of page object numbers
            this.log(`Total Pages (from /Count): ${analysis.pageCount}`);
            this.log(`Pages identified in tree: ${pageInfo.pages.length}`);
            this.countObjectTypes(analysis);
            analysis.totalObjects = this.objects.size;
            this.log(`Total Objects Parsed: ${analysis.totalObjects}`);
            this.analysisResults = analysis;
            return pushAnalyzerResult({
                ok: true,
                subsystem: ANALYZER_SUBSYSTEM,
                stage: 'analyze',
                data: analysis
            });
        }
        catch (err) {
            return pushAnalyzerResult({
                ok: false,
                subsystem: ANALYZER_SUBSYSTEM,
                stage: 'analyze',
                error: err && err.message ? err.message : 'analyzePDF failed'
            });
        }
    }
    // --- Improved XRef Parsing (Classic, XRef Stream, Linearized) ---
    parseAllXRefSources(pdfText, data) {
        try {
            this.log('Starting XRef parsing...');
            const linearization = inspectLinearizationDictionary(pdfText, data.length);
            const startxrefMatches = Array.from(pdfText.matchAll(/startxref\s+(\d+)/g));
            let foundValidXRef = false;
            const processedPrevOffsets = new Set(); // To avoid reprocessing /Prev chains multiple times
            // Collect all unique XRef offsets from startxref and /Prev links
            const offsetsToParse = new Set();
            if (startxrefMatches.length > 0) {
                // Prioritize the last startxref for non-linearized, or first for linearized
                if (pdfText.includes("/Linearized")) {
                    offsetsToParse.add(parseInt(startxrefMatches[0][1])); // Linearized often has primary XRef at start (offset 0)
                    startxrefMatches.forEach(match => offsetsToParse.add(parseInt(match[1])));
                }
                else {
                    startxrefMatches.forEach(match => offsetsToParse.add(parseInt(match[1])));
                }
            }
            if (linearization.isLinearized && Number.isFinite(linearization.mainXRefOffset) && linearization.mainXRefOffset >= 0) {
                offsetsToParse.add(linearization.mainXRefOffset);
            }
            let initialOffsets = Array.from(offsetsToParse);
            if (!pdfText.includes("/Linearized") && initialOffsets.length > 1) {
                // For non-linearized, typically the last startxref is the main one.
                // We will explore its /Prev chain.
                initialOffsets = [initialOffsets[initialOffsets.length - 1]];
            }
            for (const initialOffset of initialOffsets) {
                let currentOffsetToParse = initialOffset;
                const currentChainParsedOffsets = new Set(); // For loop prevention in THIS chain
                while (currentOffsetToParse !== -1 && !currentChainParsedOffsets.has(currentOffsetToParse) && !processedPrevOffsets.has(currentOffsetToParse)) {
                    currentChainParsedOffsets.add(currentOffsetToParse);
                    processedPrevOffsets.add(currentOffsetToParse); // Mark as processed globally for /Prev
                    this.log(`Processing XRef section at offset: ${currentOffsetToParse}`);
                    let prevOffsetFromThisSection = -1;
                    let parsedSuccessfully = false;
                    if (currentOffsetToParse === 0 && pdfText.includes("/Linearized")) {
                        this.log('startxref points to 0 (linearized PDF), checking for XRef stream near beginning');
                        // Linearization dictionary itself isn't the main XRef, but its /H might point to it.
                        // The main XRef stream for linearized PDF is often found by scanning or a specific offset in /H.
                        // For now, rely on findAndParseXRefStreamsInRange for linearized primary XRef.
                        if (this.findAndParseXRefStreamsInRange(pdfText, data, 0, Math.min(pdfText.length, 20000))) {
                            parsedSuccessfully = true;
                        }
                    }
                    else {
                        const segment = pdfText.substring(currentOffsetToParse, currentOffsetToParse + 100).trim();
                        if (segment.startsWith('xref')) {
                            this.log(`Found classic XRef table at offset ${currentOffsetToParse}`);
                            const parseResult = this.parseXRefTable(pdfText, currentOffsetToParse);
                            if (parseResult) {
                                prevOffsetFromThisSection = parseResult.prevOffset;
                                parsedSuccessfully = true;
                                // Hybrid-reference: also parse the /XRefStm cross-reference
                                // stream so its compressed (Type-2) entries are merged. The
                                // classic table above was pushed first → precedence (§7.5.8.4).
                                if (parseResult.xrefStmOffset && parseResult.xrefStmOffset > 0 &&
                                    !processedPrevOffsets.has(parseResult.xrefStmOffset)) {
                                    processedPrevOffsets.add(parseResult.xrefStmOffset);
                                    this.log(`Merging hybrid /XRefStm at offset ${parseResult.xrefStmOffset}`);
                                    this.tryParseXRefStreamAt(pdfText, data, parseResult.xrefStmOffset);
                                }
                            }
                        }
                        else if (segment.match(/^(\d+)\s+(\d+)\s+obj/)) {
                            this.log(`Found potential XRef stream object at offset ${currentOffsetToParse}`);
                            const parseResult = this.tryParseXRefStreamAt(pdfText, data, currentOffsetToParse);
                            if (parseResult) {
                                prevOffsetFromThisSection = parseResult.prevOffset;
                                parsedSuccessfully = true;
                            }
                        }
                        else {
                            this.log(`No recognizable XRef table or stream at offset ${currentOffsetToParse}. Segment: ${segment.substring(0, 30)}`, 'warn');
                        }
                    }
                    if (parsedSuccessfully)
                        foundValidXRef = true;
                    currentOffsetToParse = prevOffsetFromThisSection !== -1 ? prevOffsetFromThisSection : -1;
                }
                if (foundValidXRef && !pdfText.includes("/Linearized"))
                    break; // For non-linearized, one valid chain is enough.
            }
            // Fallback scans if no valid XRef found through startxref and /Prev chains
            if (!foundValidXRef) {
                this.log('No valid XRef found via startxref and /Prev chains, performing comprehensive search for XRef streams.');
                if (this.findAndParseXRefStreamsInRange(pdfText, data, 0, pdfText.length)) {
                    foundValidXRef = true;
                }
            }
            if (!foundValidXRef) {
                this.log('No XRef streams found. Searching for classic XRef tables globally.');
                const classicXrefMatches = Array.from(pdfText.matchAll(/\bxref\b/g));
                for (const match of classicXrefMatches) {
                    if (!processedPrevOffsets.has(match.index)) { // Avoid re-parsing if already hit by /Prev
                        this.log(`Found classic XRef table at offset ${match.index} during global scan.`);
                        this.parseXRefTable(pdfText, match.index); // prevOffset from here isn't chained in this fallback
                        foundValidXRef = true;
                    }
                }
            }
            if (!foundValidXRef) {
                this.log('Performing deep fallback search for document structure (e.g., Catalog).');
                const catalogMatch = pdfText.match(/(\d+)\s+\d+\s+obj[\s\S]*?\/Type\s*\/Catalog/s);
                if (catalogMatch) {
                    this.log(`Fallback: Found Catalog object candidate at ${catalogMatch.index}`);
                }
                else {
                    this.log('No XRef tables, streams, or direct Catalog found.', 'warn');
                }
            }
            this.log(`Finished XRef parsing. Found ${this.xrefTables.length} XRef sources.`);
            return pushAnalyzerResult({
                ok: true,
                subsystem: ANALYZER_SUBSYSTEM,
                stage: 'parse-xref'
            });
        }
        catch (err) {
            return pushAnalyzerResult({
                ok: false,
                subsystem: ANALYZER_SUBSYSTEM,
                stage: 'parse-xref',
                error: err && err.message ? err.message : 'parseAllXRefSources failed'
            });
        }
    }
    findAndParseXRefStreamsInRange(pdfText, data, startPos, endPos) {
        const searchText = pdfText.substring(startPos, endPos);
        const xrefObjRegex = /(\d+)\s+(\d+)\s+obj\s*<<([\s\S]*?)>>\s*stream/gs;
        let match;
        let foundAnyValidStream = false;
        while ((match = xrefObjRegex.exec(searchText)) !== null) {
            const objGlobalOffset = startPos + match.index;
            const dictStr = match[3];
            if ((dictStr.includes('/Type') && dictStr.includes('/XRef')) ||
                (dictStr.includes('/W') && (dictStr.includes('/Index') || dictStr.includes('/Size')))) {
                this.log(`Found potential XRef stream object at offset ${objGlobalOffset} (obj ${match[1]})`);
                const parseResult = this.parseXRefStream(pdfText, data, objGlobalOffset);
                if (parseResult && parseResult.parsed) { // Check if parsing was successful
                    foundAnyValidStream = true;
                    // If this stream has a /Prev, it should be handled by the main parseAllXRefSources logic
                }
            }
        }
        return foundAnyValidStream;
    }
    tryParseXRefStreamAt(pdfText, data, offset) {
        const objStartRegex = /(\d+)\s+(\d+)\s+obj/g;
        let bestMatch = null;
        let searchStart = Math.max(0, offset - 30);
        let tempMatch;
        const searchArea = pdfText.substring(searchStart, Math.min(pdfText.length, offset + 100)); // Increased search area slightly
        objStartRegex.lastIndex = 0; // Reset regex state for new search string
        while ((tempMatch = objStartRegex.exec(searchArea)) !== null) {
            if (searchStart + tempMatch.index <= offset) { // Ensure the found obj header is at or before the target offset
                bestMatch = { index: searchStart + tempMatch.index, header: tempMatch[0] };
            }
            else if (bestMatch && (searchStart + tempMatch.index > offset)) {
                // We found a match before, and this one is past the offset, so stick with the previous one.
                break;
            }
            else if (!bestMatch && (searchStart + tempMatch.index > offset)) {
                // No match found before offset, and this one is past. Try to use it if it's close.
                if (searchStart + tempMatch.index < offset + 30) { // Allow some leeway
                    bestMatch = { index: searchStart + tempMatch.index, header: tempMatch[0] };
                }
                break;
            }
        }
        if (!bestMatch) {
            this.log(`No object header found near XRef stream offset ${offset}.`, 'warn');
            return null; // Return null or an object indicating failure + no /Prev
        }
        const actualObjOffset = bestMatch.index;
        this.log(`Attempting to parse XRef stream at actual object offset ${actualObjOffset}.`);
        return this.parseXRefStream(pdfText, data, actualObjOffset);
    }
    parseDictionary(dictString, depth = 0) {
        var _a;
        // Protect against unbounded recursion
        const maxDepth = (typeof window !== 'undefined' && ((_a = window.__pdfUtils) === null || _a === void 0 ? void 0 : _a.MAX_RECURSION_DEPTH)) || 32;
        if (depth > maxDepth) {
            this.log(`Dictionary parsing depth limit (${maxDepth}) exceeded`, 'warn');
            return {};
        }
        // Normalize incoming string; allow optional surrounding << >>
        dictString = (dictString || '').trim();
        if (dictString.startsWith('<<') && dictString.endsWith('>>')) {
            dictString = dictString.slice(2, -2).trim();
        }
        const dict = {};
        let pos = 0;
        let len = dictString.length;
        const skipWhitespaceAndComments = () => {
            while (pos < len) {
                const c = dictString[pos];
                if (c === '%') { // Comment
                    while (pos < len && dictString[pos] !== '\n' && dictString[pos] !== '\r')
                        pos++;
                }
                else if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
                    pos++;
                }
                else {
                    break;
                }
            }
        };
        const parseKey = () => {
            skipWhitespaceAndComments();
            if (pos >= len || dictString[pos] !== '/')
                return null;
            let key = "/";
            pos++;
            while (pos < len && !/[ \t\n\r\(\)<>\[\]\{\}\/\%]/.test(dictString[pos])) {
                if (dictString[pos] === '#') {
                    pos++;
                    if (pos + 1 < len) {
                        const hexCode = dictString.substring(pos, pos + 2);
                        try {
                            key += String.fromCharCode(parseInt(hexCode, 16));
                        }
                        catch (e) { /* ignore malformed */ }
                        pos += 2;
                    }
                }
                else {
                    key += dictString[pos++];
                }
            }
            return key;
        };
        const parseValue = () => {
            skipWhitespaceAndComments();
            if (pos >= len)
                return undefined;
            const c = dictString[pos];
            const c2 = pos + 1 < len ? dictString[pos + 1] : '';
            if (c === '<' && c2 === '<') {
                pos += 2;
                const nestedDictStart = pos;
                let nestDepth = 1;
                while (pos < len) {
                    if (dictString[pos] === '<' && pos + 1 < len && dictString[pos + 1] === '<') {
                        nestDepth++;
                        pos += 2;
                    }
                    else if (dictString[pos] === '>' && pos + 1 < len && dictString[pos + 1] === '>') {
                        nestDepth--;
                        pos += 2;
                        if (nestDepth === 0)
                            break;
                    }
                    else {
                        pos++;
                    }
                }
                const nestedDictString = dictString.substring(nestedDictStart, pos - 2);
                return this.parseDictionary(nestedDictString, depth + 1);
            }
            else if (c === '[') {
                pos++;
                const arr = [];
                while (pos < len) {
                    skipWhitespaceAndComments();
                    if (dictString[pos] === ']') {
                        pos++;
                        break;
                    }
                    const element = parseValue();
                    if (element !== undefined) {
                        arr.push(element);
                    }
                    else {
                        if (pos < len && dictString[pos] !== ']') {
                            this.log(`Malformed array or unexpected token at pos ${pos}: '${dictString.substring(pos, pos + 10)}'`, 'warn');
                        }
                        break;
                    }
                }
                return arr;
            }
            else if (c === '(') {
                pos++;
                let str = '';
                let escape = false;
                let parenDepth = 1;
                while (pos < len) {
                    const char = dictString[pos++];
                    if (escape) {
                        if (char === 'n')
                            str += '\n';
                        else if (char === 'r')
                            str += '\r';
                        else if (char === 't')
                            str += '\t';
                        else if (char === 'b')
                            str += '\b';
                        else if (char === 'f')
                            str += '\f';
                        else if (char === '(')
                            str += '(';
                        else if (char === ')')
                            str += ')';
                        else if (char === '\\')
                            str += '\\';
                        else if (char.match(/[0-7]/)) {
                            let octal = char;
                            if (pos < len && dictString[pos].match(/[0-7]/)) {
                                octal += dictString[pos++];
                                if (pos < len && dictString[pos].match(/[0-7]/)) {
                                    octal += dictString[pos++];
                                }
                            }
                            try {
                                str += String.fromCharCode(parseInt(octal, 8));
                            }
                            catch (e) { /* ignore */ }
                        }
                        else {
                            str += char;
                        }
                        escape = false;
                    }
                    else {
                        if (char === '\\')
                            escape = true;
                        else if (char === '(') {
                            parenDepth++;
                            str += '(';
                        }
                        else if (char === ')') {
                            parenDepth--;
                            if (parenDepth === 0)
                                break;
                            str += ')';
                        }
                        else
                            str += char;
                    }
                }
                return str;
            }
            else if (c === '<') {
                pos++;
                let hexStr = '';
                while (pos < len && dictString[pos] !== '>') {
                    hexStr += dictString[pos++];
                }
                if (pos < len && dictString[pos] === '>')
                    pos++;
                hexStr = hexStr.replace(/\s/g, '');
                if (hexStr.length % 2 !== 0)
                    hexStr += '0';
                try {
                    let decodedBytes = [];
                    for (let i = 0; i < hexStr.length; i += 2) {
                        decodedBytes.push(parseInt(hexStr.substring(i, i + 2), 16));
                    }
                    return this.textDecoder.decode(new Uint8Array(decodedBytes));
                }
                catch (e) {
                    this.log(`Error decoding hex string "${hexStr.substring(0, 50)}...": ${e.message}`, 'warn');
                    return `<Malformed Hex: ${hexStr.substring(0, 50)}...>`;
                }
            }
            else if (c === '/') {
                let name = "/";
                pos++;
                while (pos < len && !/[ \t\n\r\(\)<>\[\]\{\}\/\%]/.test(dictString[pos])) {
                    if (dictString[pos] === '#') {
                        pos++;
                        if (pos + 1 < len) {
                            const hexCode = dictString.substring(pos, pos + 2);
                            try {
                                name += String.fromCharCode(parseInt(hexCode, 16));
                            }
                            catch (e) { /* ignore */ }
                            pos += 2;
                        }
                    }
                    else {
                        name += dictString[pos++];
                    }
                }
                return name;
            }
            else {
                let token = '';
                const tokenStartOriginal = pos;
                while (pos < len && !/[ \t\n\r\(\)<>\[\]\{\}\/\%]/.test(dictString[pos])) {
                    token += dictString[pos++];
                }
                if (token === 'true')
                    return true;
                if (token === 'false')
                    return false;
                if (token === 'null')
                    return null;
                const remainingStringForRef = dictString.substring(tokenStartOriginal);
                const refMatch = remainingStringForRef.match(/^(\d+)\s+(\d+)\s+R(?![a-zA-Z0-9_#])/);
                if (refMatch && token === refMatch[1]) {
                    pos = tokenStartOriginal + refMatch[0].length;
                    return `${refMatch[1]} ${refMatch[2]} R`;
                }
                if (token.match(/^-?((\d*\.\d+)|\d+(\.?)|\.\d+)$/)) { // More inclusive float/int regex
                    const num = Number(token);
                    if (!isNaN(num))
                        return num;
                }
                if (token.length > 0) {
                    this.log(`Unrecognized token as value: '${token}' at pos ${tokenStartOriginal} in: ${dictString.substring(tokenStartOriginal, tokenStartOriginal + 30)}`, 'warn');
                    return token;
                }
                return undefined;
            }
        };
        while (pos < len) {
            skipWhitespaceAndComments();
            if (pos >= len)
                break;
            if (dictString.substring(pos, pos + 2) === '>>') {
                break;
            }
            const key = parseKey();
            if (key === null || key === undefined) {
                const remainder = dictString.substring(pos).trim();
                if (remainder.length > 0 && remainder !== ">>") {
                    this.log(`Expected key but found: '${dictString.substring(pos, pos + 20)}...' at pos ${pos}.`, 'warn');
                }
                break;
            }
            const value = parseValue();
            if (value === undefined && key && pos < len && dictString.substring(pos).trim() !== ">>") {
                this.log(`Value for key '${key}' is undefined. Problem parsing value after key. Next: '${dictString.substring(pos, pos + 20)}'`, 'warn');
            }
            dict[key] = value;
        }
        return dict;
    }
    applyFiltersToStream(streamBytes, filterEntry, decodeParmsEntry, contextLabel = 'stream', streamDict = null) {
        if (!filterEntry || !streamBytes)
            return streamBytes;
        const filters = Array.isArray(filterEntry) ? filterEntry : [filterEntry];
        if (filters.length === 0)
            return streamBytes;
        const inputBytes = streamBytes instanceof Uint8Array ? streamBytes : new Uint8Array(streamBytes);
        let current = inputBytes;
        for (let i = 0; i < filters.length; i++) {
            const filterName = filters[i];
            if (!filterName)
                continue;
            let decodeParms = null;
            if (Array.isArray(decodeParmsEntry)) {
                decodeParms = decodeParmsEntry[i] !== undefined ? decodeParmsEntry[i] : null;
            }
            else if (decodeParmsEntry && typeof decodeParmsEntry === 'object' && i === 0) {
                decodeParms = decodeParmsEntry;
            }
            current = this.applySingleFilter(current, filterName, decodeParms, contextLabel, streamDict);
        }
        return current;
    }
    applySingleFilter(data, filterName, decodeParms, contextLabel, streamDict = null) {
        if (!filterName || typeof filterName !== 'string')
            return data;
        let bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const name = filterName.trim();
        let norm = name.startsWith('/') ? name.slice(1) : name;
        if (norm === 'BrotliDecode') {
            // decoded natively, then handed to the Flate path as a STORED zlib
            // stream (no compression work) so its predictor handling applies
            bytes = brotliAsStoredZlib(bytes);
            norm = 'FlateDecode';
        }
        try {
            if (norm === 'FlateDecode' || norm === 'Fl') {
                const wasm = getPdfWasmApi();
                if (wasm && typeof wasm.decodeFlate === 'function') {
                    // fast-flate first when loaded (the WASM inflater is ~6-31MB/s);
                    // WASM stays the fallback for anything fast-flate rejects.
                    let result = null;
                    if (typeof fflate !== 'undefined' && fflate.__fastflate && bytes.length) {
                        try { result = fflate.unzlibSync(bytes); }
                        catch (_) { try { result = fflate.inflateSync(bytes); } catch (_2) { result = null; } }
                        if (result && !result.length) result = null;
                    }
                    if (!result) result = wasm.decodeFlate(bytes, false);
                    if (decodeParms && (decodeParms['/Predictor'] !== undefined || decodeParms.Predictor !== undefined)) {
                        const predictor = Number(decodeParms['/Predictor'] !== undefined ? decodeParms['/Predictor'] : decodeParms.Predictor);
                        if (predictor >= 10 && predictor <= 15) {
                            const readDecodeParmNum = (key, fallback) => {
                                const slashKey = `/${key}`;
                                const raw = decodeParms[slashKey] !== undefined ? decodeParms[slashKey] : decodeParms[key];
                                const num = Number(raw);
                                return Number.isFinite(num) ? num : fallback;
                            };
                            const readDictNum = (key, fallback) => {
                                if (!streamDict || typeof streamDict !== 'object')
                                    return fallback;
                                const slashKey = `/${key}`;
                                const raw = streamDict[slashKey] !== undefined ? streamDict[slashKey] : streamDict[key];
                                const num = Number(raw);
                                return Number.isFinite(num) ? num : fallback;
                            };
                            const inferColorsFromColorSpace = () => {
                                if (!streamDict || typeof streamDict !== 'object')
                                    return 1;
                                const cs = streamDict['/ColorSpace'] !== undefined ? streamDict['/ColorSpace'] : streamDict.ColorSpace;
                                const csStr = (typeof cs === 'string') ? cs : '';
                                if (/DeviceCMYK/.test(csStr))
                                    return 4;
                                if (/DeviceRGB/.test(csStr))
                                    return 3;
                                if (/DeviceGray/.test(csStr))
                                    return 1;
                                return 1;
                            };
                            const columns = Math.max(1, readDecodeParmNum('Columns', 1));
                            const colors = Math.max(1, readDecodeParmNum('Colors', inferColorsFromColorSpace()));
                            const bitsPerComponent = Math.max(1, readDecodeParmNum('BitsPerComponent', readDictNum('BitsPerComponent', readDictNum('BPC', 8))));
                            if (typeof wasm.applyPngPredictor === 'function') {
                                result = wasm.applyPngPredictor(result, columns, colors, bitsPerComponent);
                            }
                            else {
                                result = this.applyPNGPredictor(result, columns, colors, bitsPerComponent);
                            }
                        }
                    }
                    return result;
                }
                if (typeof fflate === 'undefined')
                    throw new Error('fflate library not found for FlateDecode.');
                let result = fflate.decompressSync(bytes);
                // Apply PNG predictor if specified in DecodeParms
                if (decodeParms && (decodeParms['/Predictor'] !== undefined || decodeParms.Predictor !== undefined)) {
                    const predictor = Number(decodeParms['/Predictor'] !== undefined ? decodeParms['/Predictor'] : decodeParms.Predictor);
                    if (predictor >= 10 && predictor <= 15) {
                        // PNG predictors
                        const readDecodeParmNum = (key, fallback) => {
                            const slashKey = `/${key}`;
                            const raw = decodeParms[slashKey] !== undefined ? decodeParms[slashKey] : decodeParms[key];
                            const num = Number(raw);
                            return Number.isFinite(num) ? num : fallback;
                        };
                        const readDictNum = (key, fallback) => {
                            if (!streamDict || typeof streamDict !== 'object')
                                return fallback;
                            const slashKey = `/${key}`;
                            const raw = streamDict[slashKey] !== undefined ? streamDict[slashKey] : streamDict[key];
                            const num = Number(raw);
                            return Number.isFinite(num) ? num : fallback;
                        };
                        const inferColorsFromColorSpace = () => {
                            if (!streamDict || typeof streamDict !== 'object')
                                return 1;
                            const cs = streamDict['/ColorSpace'] !== undefined ? streamDict['/ColorSpace'] : streamDict.ColorSpace;
                            const csStr = (typeof cs === 'string') ? cs : '';
                            if (/DeviceCMYK/.test(csStr))
                                return 4;
                            if (/DeviceRGB/.test(csStr))
                                return 3;
                            if (/DeviceGray/.test(csStr))
                                return 1;
                            return 1;
                        };
                        const columns = Math.max(1, readDecodeParmNum('Columns', 1));
                        const colors = Math.max(1, readDecodeParmNum('Colors', inferColorsFromColorSpace()));
                        const bitsPerComponent = Math.max(1, readDecodeParmNum('BitsPerComponent', readDictNum('BitsPerComponent', readDictNum('BPC', 8))));
                        this.log(`Applying PNG predictor ${predictor} with Columns=${columns}, Colors=${colors}, BitsPerComponent=${bitsPerComponent} (before: ${result.length} bytes)`);
                        result = this.applyPNGPredictor(result, columns, colors, bitsPerComponent);
                        this.log(`After PNG predictor: ${result.length} bytes`);
                    }
                }
                return result;
            }
            else if (norm === 'DCTDecode' || norm === 'DCT') {
                // JPEG streams can be passed through; we don't need to decode for structure analysis.
                return bytes;
            }
            else if (norm === 'ASCIIHexDecode' || norm === 'AHx') {
                const wasm = getPdfWasmApi();
                if (wasm && typeof wasm.decodeAsciiHex === 'function') {
                    return wasm.decodeAsciiHex(bytes);
                }
                return this.asciiHexDecode(bytes);
            }
            else if (norm === 'ASCII85Decode' || norm === 'A85') {
                const wasm = getPdfWasmApi();
                if (wasm && typeof wasm.decodeAscii85 === 'function') {
                    return wasm.decodeAscii85(bytes);
                }
                return this.ascii85Decode(bytes);
            }
            else if (norm === 'RunLengthDecode' || norm === 'RLD') {
                const wasm = getPdfWasmApi();
                if (wasm && typeof wasm.decodeRunLength === 'function') {
                    return wasm.decodeRunLength(bytes);
                }
                return this.runLengthDecode(bytes);
            }
            else if (norm === 'LZWDecode' || norm === 'LZW') {
                let earlyChange = 1;
                if (decodeParms && typeof decodeParms === 'object' && decodeParms['/EarlyChange'] !== undefined) {
                    const parsed = Number(decodeParms['/EarlyChange']);
                    if (!isNaN(parsed))
                        earlyChange = parsed;
                }
                const wasm = getPdfWasmApi();
                if (wasm && typeof wasm.decodeLzw === 'function') {
                    return wasm.decodeLzw(bytes, earlyChange);
                }
                return this.lzwDecode(bytes, earlyChange);
            }
            else if (norm === 'CCITTFaxDecode' || norm === 'CCF') {
                if (ccittModule && typeof ccittModule.decodeCcitt === 'function') {
                    const num = (k) => {
                        var _a;
                        const v = (decodeParms && ((_a = decodeParms[`/${k}`]) !== null && _a !== void 0 ? _a : decodeParms[k]));
                        if (typeof v === 'number')
                            return v;
                        const n = Number(v);
                        return Number.isFinite(n) ? n : undefined;
                    };
                    const bool = (k) => {
                        var _a;
                        const v = (decodeParms && ((_a = decodeParms[`/${k}`]) !== null && _a !== void 0 ? _a : decodeParms[k]));
                        if (typeof v === 'boolean')
                            return v;
                        if (v === 'true' || v === 'false')
                            return v === 'true';
                        if (v === 1 || v === 0)
                            return !!v;
                        return undefined;
                    };
                    const opts = {
                        K: num('K'),
                        EndOfLine: bool('EndOfLine'),
                        EncodedByteAlign: bool('EncodedByteAlign'),
                        EndOfBlock: bool('EndOfBlock'),
                        BlackIs1: bool('BlackIs1'),
                        Columns: num('Columns'),
                        Rows: num('Rows'),
                    };
                    if (opts.EndOfBlock === undefined)
                        opts.EndOfBlock = false; // be lenient; many streams omit EOFB
                    if (!opts.Columns && dict && typeof dict['/Width'] === 'number')
                        opts.Columns = dict['/Width'];
                    if (!opts.Rows && dict && typeof dict['/Height'] === 'number')
                        opts.Rows = dict['/Height'];
                    try {
                        const decoded = ccittModule.decodeCcitt(bytes, opts);
                        if (decoded && decoded.bytes)
                            return decoded.bytes;
                        return decoded || bytes;
                    }
                    catch (e) {
                        this.log(`CCITTFaxDecode failed for ${contextLabel}: ${e && e.message ? e.message : e}`, 'warn');
                        return bytes;
                    }
                }
                // If no decoder available, return raw bytes.
                return bytes;
            }
            else if (norm === 'JPXDecode' || norm === 'JPX') {
                // Keep encoded JPX bytes; decoding handled by renderer
                return bytes;
            }
            else if (norm === 'JBIG2Decode') {
                // Keep encoded JBIG2 bytes; the image pipeline performs actual decoding.
                // Avoid dropping the data so JBIG2 images can render via jbig2.js.
                return bytes;
            }
            else {
                this.log(`Unsupported filter ${name} for ${contextLabel}.`, 'warn');
                return bytes;
            }
        }
        catch (e) {
            const errMsg = e && e.message ? e.message : 'Unknown filter error';
            throw new Error(`Filter ${name} failed for ${contextLabel}: ${errMsg}`);
        }
    }
    applyPNGPredictor(data, columns, colors = 1, bitsPerComponent = 8) {
        // PNG predictor decoding
        // Each row has: [predictor_byte] [row_bytes...]
        // row_bytes depends on Columns, Colors, and BitsPerComponent.
        const rowBytes = Math.ceil((columns * colors * bitsPerComponent) / 8);
        const bytesPerPixel = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
        const rowSize = rowBytes + 1; // +1 for predictor byte
        const numRows = Math.floor(data.length / rowSize);
        const output = new Uint8Array(numRows * rowBytes);
        let outIdx = 0;
        const prevRow = new Uint8Array(rowBytes); // Previous row for UP predictor
        const curRow = new Uint8Array(rowBytes);
        for (let row = 0; row < numRows; row++) {
            const rowStart = row * rowSize;
            const predictor = data[rowStart];
            for (let col = 0; col < rowBytes; col++) {
                const dataIdx = rowStart + 1 + col;
                let byte = data[dataIdx];
                // Apply prediction reversal based on predictor type
                switch (predictor) {
                    case 0: // None
                        break;
                    case 1: // Sub (byte = byte + left)
                        if (col >= bytesPerPixel) {
                            byte = (byte + output[outIdx - bytesPerPixel]) & 0xFF;
                        }
                        break;
                    case 2: // Up (byte = byte + above)
                        byte = (byte + prevRow[col]) & 0xFF;
                        break;
                    case 3: // Average
                        {
                            const left = col >= bytesPerPixel ? output[outIdx - bytesPerPixel] : 0;
                            const above = prevRow[col];
                            byte = (byte + Math.floor((left + above) / 2)) & 0xFF;
                        }
                        break;
                    case 4: // Paeth
                        {
                            const left = col >= bytesPerPixel ? output[outIdx - bytesPerPixel] : 0;
                            const above = prevRow[col];
                            const upperLeft = (col >= bytesPerPixel && row > 0) ? prevRow[col - bytesPerPixel] : 0;
                            byte = (byte + this.paethPredictor(left, above, upperLeft)) & 0xFF;
                        }
                        break;
                }
                output[outIdx] = byte;
                curRow[col] = byte;
                outIdx++;
            }
            prevRow.set(curRow);
        }
        return output;
    }
    paethPredictor(a, b, c) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        if (pa <= pb && pa <= pc)
            return a;
        if (pb <= pc)
            return b;
        return c;
    }
    asciiHexDecode(data) {
        let hexSource = '';
        if (this.textDecoder)
            hexSource = this.textDecoder.decode(data);
        else {
            for (let i = 0; i < data.length; i++)
                hexSource += String.fromCharCode(data[i]);
        }
        let hex = hexSource.replace(/[\s>]/g, '');
        if (hex.length === 0)
            return new Uint8Array();
        if (hex.length % 2 !== 0)
            hex += '0';
        const result = new Uint8Array(hex.length / 2);
        for (let i = 0, j = 0; i < hex.length; i += 2, j++) {
            const byte = parseInt(hex.substring(i, i + 2), 16);
            result[j] = isNaN(byte) ? 0 : byte;
        }
        return result;
    }
    ascii85Decode(data) {
        let sourceString = '';
        if (this.textDecoder)
            sourceString = this.textDecoder.decode(data);
        else {
            for (let i = 0; i < data.length; i++)
                sourceString += String.fromCharCode(data[i]);
        }
        let content = sourceString.trim();
        if (content.startsWith('<~'))
            content = content.substring(2);
        const endMarker = content.indexOf('~>');
        if (endMarker !== -1)
            content = content.substring(0, endMarker);
        content = content.replace(/[\s\r\n\t\f]+/g, '');
        const output = [];
        let count = 0;
        let value = 0;
        for (let i = 0; i < content.length; i++) {
            const ch = content[i];
            if (ch === 'z') {
                if (count !== 0)
                    throw new Error('Invalid ASCII85 short form (z) inside partial group.');
                output.push(0, 0, 0, 0);
                continue;
            }
            const code = ch.charCodeAt(0);
            if (code < 33 || code > 117)
                continue;
            value = value * 85 + (code - 33);
            count++;
            if (count === 5) {
                output.push((value >>> 24) & 0xFF, (value >>> 16) & 0xFF, (value >>> 8) & 0xFF, value & 0xFF);
                value = 0;
                count = 0;
            }
        }
        if (count > 0) {
            for (let i = count; i < 5; i++)
                value = value * 85 + 84;
            for (let i = 0; i < count - 1; i++) {
                const shift = 24 - i * 8;
                output.push((value >>> shift) & 0xFF);
            }
        }
        return new Uint8Array(output);
    }
    runLengthDecode(data) {
        var _a;
        if (!data)
            return new Uint8Array();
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
    lzwDecode(data, earlyChange = 1) {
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
    resolveStreamLength(lengthEntry, pdfText, data) {
        const resolved = this.resolveIndirectNumber(lengthEntry, pdfText, data);
        if (typeof resolved === 'number' && !isNaN(resolved) && resolved >= 0)
            return resolved;
        return null;
    }
    resolveIndirectNumber(lengthEntry, pdfText, data) {
        if (lengthEntry === null || lengthEntry === undefined)
            return null;
        if (typeof lengthEntry === 'number' && !isNaN(lengthEntry))
            return lengthEntry;
        if (typeof lengthEntry === 'string') {
            const numeric = Number(lengthEntry);
            if (!isNaN(numeric))
                return numeric;
            const refMatch = lengthEntry.match(/^(\d+)\s+(\d+)\s+R$/);
            if (refMatch) {
                const refNum = parseInt(refMatch[1], 10);
                const refGen = parseInt(refMatch[2], 10);
                const refObj = this.resolveReferencedObject(refNum, refGen, pdfText, data);
                const numericValue = this.extractNumericValueFromObject(refObj);
                if (numericValue !== null)
                    return numericValue;
            }
        }
        return null;
    }
    resolveReferencedObject(objNum, objGen, pdfText, data) {
        if (objNum === undefined || objNum === null)
            return null;
        if (this.objects.has(objNum))
            return this.objects.get(objNum);
        const entry = this.consolidatedEntries ? this.consolidatedEntries.get(objNum) : null;
        if (entry && entry.inUse && !entry.inStream && entry.offset !== undefined) {
            try {
                const parsed = this.parseIndividualObject(pdfText, data, entry.objNum, entry.generation, entry.offset);
                if (parsed) {
                    this.objects.set(parsed.number, parsed);
                    return parsed;
                }
            }
            catch (e) {
                this.log(`Failed to resolve referenced object ${objNum} ${objGen}: ${e.message}`, 'warn');
            }
        }
        return null;
    }
    extractNumericValueFromObject(obj) {
        if (!obj)
            return null;
        if (typeof obj.simpleValue === 'number' && !isNaN(obj.simpleValue))
            return obj.simpleValue;
        if (obj.contentDict && typeof obj.contentDict['/Length'] === 'number')
            return obj.contentDict['/Length'];
        if (obj.contentDict && typeof obj.contentDict['/Length'] === 'string') {
            const parsed = Number(obj.contentDict['/Length']);
            if (!isNaN(parsed))
                return parsed;
        }
        if (typeof obj.rawContent === 'string') {
            const trimmed = obj.rawContent.trim();
            if (/^-?\d+(\.\d+)?$/.test(trimmed))
                return Number(trimmed);
        }
        return null;
    }
    parsePrimitiveNumericValue(content) {
        if (typeof content !== 'string')
            return null;
        const trimmed = content.trim();
        if (!trimmed)
            return null;
        if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
            const parsed = Number(trimmed);
            return isNaN(parsed) ? null : parsed;
        }
        return null;
    }
    parseXRefTable(pdfText, startPos) {
        // ... (previous implementation, ensure it returns { parsed: true, prevOffset: number } or null)
        // For brevity, assuming it's mostly correct but needs to return prevOffset
        if (this.xrefTables.some(table => table.position === startPos && table.type === 'table')) {
            this.log(`XRef table at offset ${startPos} already parsed. Skipping.`);
            return { parsed: true, prevOffset: -1 }; // Indicate already processed, no new /Prev to follow from here
        }
        const xrefSectionEnd = pdfText.indexOf('trailer', startPos);
        const xrefSection = pdfText.substring(startPos, xrefSectionEnd !== -1 ? xrefSectionEnd : pdfText.length);
        const lines = xrefSection.split(/[\r\n]+/).map(line => line.trim()).filter(line => line);
        if (lines.length === 0 || lines[0] !== 'xref') {
            this.log(`Invalid XRef table format at ${startPos}. Missing 'xref' keyword or empty. Content: ${lines.slice(0, 2).join(' ')}`, 'error');
            return null;
        }
        let currentTable = { position: startPos, type: 'table', entries: [] };
        // ... (rest of parsing logic for entries) ...
        for (let i = 1; i < lines.length; i++) {
            const line = lines[i];
            if (line === 'trailer')
                break;
            const sectionMatch = line.match(/^(\d+)\s+(\d+)$/);
            if (sectionMatch) {
                const firstObjNum = parseInt(sectionMatch[1]);
                const numEntries = parseInt(sectionMatch[2]);
                for (let j = 0; j < numEntries; j++) {
                    const entryLineIndex = i + 1 + j;
                    if (entryLineIndex >= lines.length) {
                        this.log(`XRef table truncated at obj ${firstObjNum + j}`, 'warn');
                        break;
                    }
                    const entryLine = lines[entryLineIndex];
                    const entryMatch = entryLine.match(/^(\d{10})\s+(\d{5})\s+([nf])$/);
                    if (entryMatch) {
                        currentTable.entries.push({
                            objNum: firstObjNum + j,
                            offset: parseInt(entryMatch[1]),
                            generation: parseInt(entryMatch[2]),
                            inUse: entryMatch[3] === 'n'
                        });
                    }
                    else {
                        this.log(`Malformed XRef entry: "${entryLine}" in table at ${startPos}`, 'warn');
                    }
                }
                i += numEntries;
            }
            else if (line.length > 0 && !line.startsWith("trailer")) {
                this.log(`Skipping unrecognized line in XRef table: "${line}"`, "warn");
            }
        }
        let prevOffset = -1;
        let xrefStmOffset = -1;
        if (xrefSectionEnd !== -1) {
            const trailerDictStringMatch = pdfText.substring(xrefSectionEnd).match(/trailer\s*<<(.*?)>>/s);
            if (trailerDictStringMatch && trailerDictStringMatch[1]) {
                const trailerDict = this.parseDictionary(trailerDictStringMatch[1]);
                if (trailerDict['/Prev'] && !isNaN(Number(trailerDict['/Prev']))) {
                    prevOffset = Number(trailerDict['/Prev']);
                    this.log(`Classic XRef table at ${startPos} has /Prev offset: ${prevOffset}`);
                }
                // Hybrid-reference (§7.5.8.4): /XRefStm points at a compressed xref
                // stream carrying the Type-2 entries the classic table can't express.
                if (trailerDict['/XRefStm'] && !isNaN(Number(trailerDict['/XRefStm']))) {
                    xrefStmOffset = Number(trailerDict['/XRefStm']);
                    this.log(`Classic XRef table at ${startPos} has hybrid /XRefStm offset: ${xrefStmOffset}`);
                }
            }
        }
        if (currentTable.entries.length > 0) {
            this.xrefTables.push(currentTable);
            return { parsed: true, prevOffset: prevOffset, xrefStmOffset: xrefStmOffset };
        }
        this.log(`No valid entries found in XRef table at offset ${startPos}.`, 'warn');
        return { parsed: false, prevOffset: prevOffset, xrefStmOffset: xrefStmOffset }; // Still return prevOffset if trailer was parsable
    }
    parseXRefStream(pdfText, data, streamObjOffset) {
        this.log(`Attempting to parse XRef stream at object offset ${streamObjOffset}.`);
        let prevOffset = -1; // For /Prev key
        const objDefRegex = new RegExp(`^(\\d+\\s+\\d+\\s+obj)`);
        const objHeaderMatch = pdfText.substring(streamObjOffset).match(objDefRegex);
        if (!objHeaderMatch) {
            this.log(`Could not find object header at offset ${streamObjOffset} for XRef stream.`, 'error');
            return { parsed: false, prevOffset: -1 };
        }
        const objStartContent = streamObjOffset + objHeaderMatch[0].length;
        // More robustly find endobj, accounting for nested structures or comments before it
        let endObjPos = -1;
        let searchEndObjPos = objStartContent;
        while (searchEndObjPos < pdfText.length) {
            const nextEndObj = pdfText.indexOf('endobj', searchEndObjPos);
            if (nextEndObj === -1)
                break; // No more endobj found
            // Simple check: is there an 'obj' between current search and nextEndObj?
            // This is a heuristic to avoid matching 'endobj' of a nested object.
            const nextObj = pdfText.indexOf('obj', searchEndObjPos);
            if (nextObj === -1 || nextObj > nextEndObj) {
                endObjPos = nextEndObj;
                break;
            }
            searchEndObjPos = nextEndObj + 'endobj'.length; // Continue search after this endobj
        }
        if (endObjPos === -1) {
            this.log(`Could not find 'endobj' for XRef stream object starting at ${streamObjOffset}.`, 'error');
            return { parsed: false, prevOffset: -1 };
        }
        const objContentAndStream = pdfText.substring(objStartContent, endObjPos);
        // Regex to find dictionary end '>>' possibly followed by comments/whitespace then 'stream'
        const dictEndStreamRegex = />>\s*(?:%.*?\n\s*)*stream/s;
        const dictEndMatch = objContentAndStream.match(dictEndStreamRegex);
        if (!dictEndMatch) {
            this.log(`Could not find dictionary end '>>' followed by 'stream' for XRef stream at ${streamObjOffset}. Content snippet: ${objContentAndStream.substring(0, 100)}`, 'error');
            return { parsed: false, prevOffset: -1 };
        }
        const dictString = objContentAndStream.substring(objContentAndStream.indexOf('<<') + 2, dictEndMatch.index);
        const dict = this.parseDictionary(dictString);
        this.log(`Parsed XRef stream dictionary:\n${JSON.stringify(dict, null, 2)}`);
        if (dict['/Prev'] && !isNaN(Number(dict['/Prev']))) {
            prevOffset = Number(dict['/Prev']);
            this.log(`XRef stream at ${streamObjOffset} has /Prev offset: ${prevOffset}`);
        }
        const W = dict['/W'];
        const Size = dict['/Size'];
        const Index = dict['/Index'];
        const Length = this.resolveStreamLength(dict['/Length'], pdfText, data); // Ensure Length is a number
        if (!W || !Array.isArray(W) || W.length !== 3 || Length === null) {
            this.log('XRef stream object missing required /W array or valid /Length.', 'warn');
            return { parsed: false, prevOffset: prevOffset };
        }
        if (!Size && !Index) {
            this.log('XRef stream object missing /Size or /Index for entry count.', 'warn');
            return { parsed: false, prevOffset: prevOffset };
        }
        const streamKeywordActualStart = objStartContent + dictEndMatch.index + (dictEndMatch[0].lastIndexOf('stream'));
        let streamDataStart = streamKeywordActualStart + "stream".length;
        // Log bytes around stream keyword for debugging
        const contextBytes = Array.from(data.slice(Math.max(0, streamDataStart - 10), streamDataStart + 10))
            .map(b => b.toString(16).padStart(2, '0')).join(' ');
        this.log(`Stream start context (10 before, 10 after 'stream' keyword): ...${contextBytes}... (pos ${streamDataStart})`);
        this.log(`Bytes after 'stream': [${data[streamDataStart]?.toString(16) || '??'}] [${data[streamDataStart + 1]?.toString(16) || '??'}]`);
        if (data[streamDataStart] === 0x0D && data[streamDataStart + 1] === 0x0A) {
            streamDataStart += 2;
            this.log(`Skipped CRLF, new streamDataStart = ${streamDataStart}`);
        }
        else if (data[streamDataStart] === 0x0A || data[streamDataStart] === 0x0D) {
            streamDataStart += 1;
            this.log(`Skipped CR or LF, new streamDataStart = ${streamDataStart}`);
        }
        if (streamDataStart + Length > data.length) {
            this.log(`XRef stream /Length ${Length} exceeds file boundary from offset ${streamDataStart}. File size: ${data.length}`, 'error');
            return { parsed: false, prevOffset: prevOffset };
        }
        const streamBytes = data.slice(streamDataStart, streamDataStart + Length);
        let decompressedBytes = streamBytes;
        try {
            decompressedBytes = this.applyFiltersToStream(streamBytes, dict['/Filter'], dict['/DecodeParms'], `XRef stream at ${streamObjOffset}`, dict);
        }
        catch (e) {
            this.log(`Failed to decode XRef stream at ${streamObjOffset}: ${e.message}`, 'error');
            return { parsed: false, prevOffset: prevOffset };
        }
        const currentTable = { position: streamObjOffset, type: 'stream', entries: [] };
        const entryFieldSizes = W.map(Number);
        const totalEntryByteLength = entryFieldSizes.reduce((a, b) => a + b, 0);
        this.log(`XRef stream parsing: /W = [${entryFieldSizes.join(', ')}], entry size = ${totalEntryByteLength} bytes`);
        this.log(`XRef stream: /Size = ${Size}, /Index = ${Index ? JSON.stringify(Index) : 'undefined'}`);
        this.log(`Decompressed stream length: ${decompressedBytes.length} bytes`);
        // Log first 60 bytes of decompressed data for debugging (to see ~10 entries with /W=[1,4,1])
        const sampleBytes = Array.from(decompressedBytes.slice(0, Math.min(60, decompressedBytes.length)))
            .map(b => b.toString(16).padStart(2, '0')).join(' ');
        this.log(`First ${Math.min(60, decompressedBytes.length)} bytes: ${sampleBytes}`);
        if (totalEntryByteLength === 0) {
            this.log('Invalid /W array in XRef stream - total entry size is 0.', 'error');
            return { parsed: false, prevOffset: prevOffset };
        }
        const indexRanges = [];
        // ... (indexRanges calculation as before) ...
        if (Index && Array.isArray(Index)) {
            for (let i = 0; i < Index.length; i += 2) {
                if (Index[i] !== undefined && Index[i + 1] !== undefined) {
                    indexRanges.push([Number(Index[i]), Number(Index[i + 1])]);
                }
                else {
                    this.log(`Malformed /Index array in XRef stream: ${JSON.stringify(Index)}`, 'warn');
                    break;
                }
            }
        }
        else if (Size !== undefined) {
            indexRanges.push([0, Number(Size)]);
        }
        else {
            this.log('Cannot determine XRef stream entry ranges (missing /Index and /Size).', 'error');
            return { parsed: false, prevOffset: prevOffset };
        }
        let byteOffset = 0;
        let parsedCount = 0;
        for (const [objNumStart, count] of indexRanges) {
            for (let i = 0; i < count; i++) {
                if (byteOffset + totalEntryByteLength > decompressedBytes.length) {
                    this.log(`XRef stream data truncated. Expected ${totalEntryByteLength} bytes, got ${decompressedBytes.length - byteOffset} for object index ${i} in range starting ${objNumStart}`, 'warn');
                    break;
                }
                const entryBytes = decompressedBytes.slice(byteOffset, byteOffset + totalEntryByteLength);
                let currentBytePos = 0;
                const type = entryFieldSizes[0] > 0 ? this.readIntFromBytes(entryBytes.slice(currentBytePos, currentBytePos + entryFieldSizes[0])) : 1;
                currentBytePos += entryFieldSizes[0];
                const field2 = entryFieldSizes[1] > 0 ? this.readIntFromBytes(entryBytes.slice(currentBytePos, currentBytePos + entryFieldSizes[1])) : 0;
                currentBytePos += entryFieldSizes[1];
                const field3 = entryFieldSizes[2] > 0 ? this.readIntFromBytes(entryBytes.slice(currentBytePos, currentBytePos + entryFieldSizes[2])) : 0;
                byteOffset += totalEntryByteLength;
                const objNum = objNumStart + i;
                // Log first 10 entries for debugging
                if (parsedCount < 10) {
                    const bytesHex = Array.from(entryBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
                    this.log(`  Entry ${objNum}: bytes=[${bytesHex}] type=${type} field2=${field2} field3=${field3}`);
                }
                parsedCount++;
                switch (type) {
                    case 0:
                        currentTable.entries.push({ objNum, offset: field2, generation: field3, inUse: false });
                        break;
                    case 1:
                        currentTable.entries.push({ objNum, offset: field2, generation: field3, inUse: true });
                        break;
                    case 2:
                        if (field2 === 0 && objNum !== 0) { // streamObjNum (field2) cannot be 0 unless it's obj 0 itself (which is not typical for type 2)
                            this.log(`Invalid XRef stream entry: type 2 (compressed) references ObjStm 0 for object ${objNum}. Skipping entry.`, 'error');
                        }
                        else {
                            currentTable.entries.push({ objNum, inStream: true, streamObjNum: field2, streamIndex: field3, inUse: true });
                        }
                        break;
                    default:
                        this.log(`Unknown XRef stream entry type ${type} for object ${objNum}. Raw entry bytes: ${Array.from(entryBytes).map(b => b.toString(16).padStart(2, '0')).join(' ')}. Skipping entry.`, 'error');
                }
            }
        }
        if (currentTable.entries.length > 0) {
            // Check for duplicate table before adding
            if (!this.xrefTables.find(t => t.position === currentTable.position && t.type === currentTable.type)) {
                this.xrefTables.push(currentTable);
            }
            else {
                this.log(`Skipping duplicate XRef stream parse at offset ${currentTable.position}.`);
            }
            this.log(`Successfully parsed XRef stream with ${currentTable.entries.length} valid entries.`);
            return { parsed: true, prevOffset: prevOffset };
        }
        this.log('No valid entries found in XRef stream or stream empty.', 'warn');
        return { parsed: false, prevOffset: prevOffset };
    }
    readIntFromBytes(bytes) {
        let val = 0;
        // Use multiplication instead of bitwise shift to avoid 32-bit signed integer overflow
        for (let i = 0; i < bytes.length; i++) {
            val = val * 256 + bytes[i];
        }
        return val;
    }
    parseObjectsFromXRef(pdfText, data) {
        const quietMode = typeof window !== 'undefined' && !!window.__PDF_QUIET_MODE;
        if (!quietMode)
            console.time('[Perf] parseObjectsFromXRef');
        this.log('Parsing objects based on XRef information...');
        const objStreamNeeded = new Map();
        // Create a consolidated list of unique entries, newer entries take precedence
        const consolidatedEntries = new Map();
        for (const table of this.xrefTables) {
            for (const entry of table.entries) {
                // Do not overwrite newer entries when merging older sections via /Prev
                if (!consolidatedEntries.has(entry.objNum)) {
                    consolidatedEntries.set(entry.objNum, entry);
                }
            }
        }
        this.consolidatedEntries = consolidatedEntries;
        // First pass: parse non-stream objects from the consolidated list
        if (!quietMode)
            console.time('[Perf] parse non-stream objects');
        for (const entry of consolidatedEntries.values()) {
            if (entry.inUse && !entry.inStream && entry.offset > 0 && !this.objects.has(entry.objNum)) {
                try {
                    const obj = this.parseIndividualObject(pdfText, data, entry.objNum, entry.generation, entry.offset);
                    if (obj) {
                        this.objects.set(entry.objNum, obj);
                    }
                }
                catch (e) {
                    this.log(`Error parsing object ${entry.objNum} g${entry.generation} at ${entry.offset}: ${e.message}`, 'error');
                }
            }
            else if (entry.inUse && entry.inStream && !this.objects.has(entry.objNum)) {
                if (!objStreamNeeded.has(entry.objNum)) {
                    objStreamNeeded.set(entry.objNum, { streamObjNum: entry.streamObjNum, streamIndex: entry.streamIndex, generation: entry.generation });
                }
            }
        }
        if (!quietMode)
            console.timeEnd('[Perf] parse non-stream objects');
        if (objStreamNeeded.size > 0) {
            this.log(`Need to parse ${objStreamNeeded.size} objects from Object Streams.`);
            const byObjStm = {};
            for (const [objNum, info] of objStreamNeeded.entries()) {
                if (!byObjStm[info.streamObjNum])
                    byObjStm[info.streamObjNum] = [];
                byObjStm[info.streamObjNum].push({ objNum, streamIndex: info.streamIndex });
            }
            for (const streamObjNumStr of Object.keys(byObjStm)) {
                const streamObjNum = parseInt(streamObjNumStr, 10);
                if (streamObjNum === 0) {
                    this.log(`Skipping attempt to parse ObjStm 0 for objects: ${JSON.stringify(byObjStm[streamObjNumStr])}`, 'warn');
                    continue;
                }
                if (!this.objects.has(streamObjNum)) {
                    const streamObjEntry = consolidatedEntries.get(streamObjNum);
                    if (streamObjEntry && streamObjEntry.inUse && !streamObjEntry.inStream) {
                        const obj = this.parseIndividualObject(pdfText, data, streamObjEntry.objNum, streamObjEntry.generation, streamObjEntry.offset);
                        if (obj)
                            this.objects.set(streamObjNum, obj);
                        else
                            this.log(`Failed to parse ObjStm container object ${streamObjNum} itself.`, 'error');
                    }
                    else {
                        this.log(`Could not find valid XRef entry for ObjStm container object ${streamObjNum}. Entry: ${JSON.stringify(streamObjEntry)}`, 'error');
                        continue;
                    }
                }
                // Ensure the ObjStm object is actually a stream before trying to parse it as such
                const objStmContainer = this.objects.get(streamObjNum);
                if (objStmContainer && objStmContainer.hasStreamData) {
                    this.parseObjectStream(pdfText, data, streamObjNum, byObjStm[streamObjNum]);
                }
                else if (objStmContainer) {
                    this.log(`ObjStm container ${streamObjNum} is not a stream object or stream data missing. Type: ${objStmContainer.type}`, 'error');
                }
            }
        }
        this.log(`Parsed ${this.objects.size} unique objects in total.`);
        if (!quietMode)
            console.timeEnd('[Perf] parseObjectsFromXRef');
    }
    parseIndividualObject(pdfText, data, objNum, generation, offset) {
        if (offset >= data.length) { // Check if offset is out of bounds
            this.log(`Object ${objNum} g${generation}: offset ${offset} is out of bounds (file length ${data.length}). Skipping.`, 'error');
            return null;
        }
        let actualOffset = -1;

        // Ultra-fast pre-check: peek at offset location to detect embedded data (e.g., pi digits)
        // If offset lands in dense digits/data with no nearby whitespace or keywords, skip immediately
        const peekSize = 50;
        const peekStart = Math.max(0, offset - 10);
        const peekText = pdfText.substring(peekStart, Math.min(pdfText.length, peekStart + peekSize));
        // Check if we're in the middle of dense content (mostly digits, no whitespace/keywords)
        const digitDensity = (peekText.match(/\d/g) || []).length / Math.min(peekSize, peekText.length);
        if (digitDensity > 0.9) {
            // More than 90% digits - likely embedded data, not PDF structure
            this.log(`Obj header ${objNum} skipped - offset ${offset} lands in dense data (${(digitDensity * 100).toFixed(0)}% digits)`, 'warn');
            return null;
        }

        // Allow slack for xref offsets that land slightly before/after the object header
        // Reduced from 512 to 64 for massive speedup on damaged PDFs
        const searchRadius = 64;
        const searchStart = Math.max(0, offset - searchRadius);
        const searchEnd = Math.min(pdfText.length, offset + searchRadius + Math.max(20, `${objNum} ${generation} obj`.length + 5));
        const searchText = pdfText.substring(searchStart, searchEnd);

        // Fast keyword check: skip if no "obj" in search window
        if (!searchText.includes(' obj')) {
            this.log(`Obj header ${objNum} g${generation} not found - no 'obj' keyword in range ${searchStart}-${searchEnd}`, 'warn');
            return null;
        }

        const objHeaderRegexStrict = new RegExp(`${objNum}\\s+${generation}\\s+obj`);
        const objHeaderRegexAnyGen = new RegExp(`${objNum}\\s+\\d+\\s+obj`);

        // Find ALL matches within the search radius and pick the one closest to the XRef offset
        // This handles cases where the PDF has duplicate object definitions
        const strictMatches = [];
        const anyGenMatches = [];
        const globalObjHeaderRegexStrict = new RegExp(`${objNum}\\s+${generation}\\s+obj`, 'g');
        const globalObjHeaderRegexAnyGen = new RegExp(`${objNum}\\s+\\d+\\s+obj`, 'g');
        let match;
        while ((match = globalObjHeaderRegexStrict.exec(searchText)) !== null) {
            const matchOffset = searchStart + match.index;
            strictMatches.push({ index: match.index, offset: matchOffset });
        }
        while ((match = globalObjHeaderRegexAnyGen.exec(searchText)) !== null) {
            const matchOffset = searchStart + match.index;
            anyGenMatches.push({ index: match.index, offset: matchOffset });
        }
        // Prefer strict matches, then fallback to any-gen matches
        const candidateMatches = strictMatches.length > 0 ? strictMatches : anyGenMatches;
        if (candidateMatches.length === 0) {
            this.log(`Obj header ${objNum} g${generation} (or any gen) not found near offset ${offset}. Searched in range ${searchStart}-${searchEnd}. Text snippet: '${searchText.substring(0, 100)}'`, 'warn');
            return null;
        }
        // Pick the match closest to the XRef offset
        let bestMatch = candidateMatches[0];
        let bestDistance = Math.abs(bestMatch.offset - offset);
        for (const candidate of candidateMatches) {
            const distance = Math.abs(candidate.offset - offset);
            if (distance < bestDistance) {
                bestDistance = distance;
                bestMatch = candidate;
            }
        }
        actualOffset = bestMatch.offset;
        if (candidateMatches === anyGenMatches && candidateMatches.length > 0) {
            this.log(`Used fallback generation for object ${objNum} near offset ${offset}. Selected offset: ${actualOffset} (distance: ${bestDistance})`, 'warn');
        }
        const objHeaderActualMatch = pdfText.substring(actualOffset).match(/^(\d+)\s+(\d+)\s+obj/);
        if (!objHeaderActualMatch) {
            this.log(`Consistency check failed: obj header not matched at calculated actualOffset ${actualOffset}`, 'error');
            return null;
        }
        const parsedObjNum = parseInt(objHeaderActualMatch[1]);
        const parsedGen = parseInt(objHeaderActualMatch[2]);
        const contentStartAfterHeader = actualOffset + objHeaderActualMatch[0].length;
        let endObjPosInText = -1;
        let currentSearchPosForEndObj = contentStartAfterHeader;
        // Find 'endobj' carefully, skipping over potential nested 'endobj' in strings or comments
        while (currentSearchPosForEndObj < pdfText.length) {
            endObjPosInText = pdfText.indexOf('endobj', currentSearchPosForEndObj);
            if (endObjPosInText === -1)
                break; // No more 'endobj'
            // Heuristic: Check if an 'obj' keyword for a new object appears before this 'endobj'
            // This is a simplified check for not crossing into a new object definition.
            const textBeforeThisEndObj = pdfText.substring(contentStartAfterHeader, endObjPosInText);
            const nextObjKeywordMatch = textBeforeThisEndObj.match(/\d+\s+\d+\s+obj/);
            if (!nextObjKeywordMatch) { // No new object started before this endobj
                break;
            }
            // If a new 'obj' was found, this 'endobj' might belong to it or a previous one.
            // This simple check isn't perfect for deeply nested structures or malformed PDFs.
            // For now, we assume the first 'endobj' after contentStartAfterHeader not preceded by a new 'obj' is the correct one.
            currentSearchPosForEndObj = endObjPosInText + 'endobj'.length; // Continue search after this one
        }
        if (endObjPosInText === -1) {
            this.log(`Missing 'endobj' for ${parsedObjNum} ${parsedGen} starting at ${actualOffset}.`, 'warn');
            return null;
        }
        const contentBeforeEndObj = pdfText.substring(contentStartAfterHeader, endObjPosInText);
        let dictContent = "";
        let simpleValue = null;
        let streamData = null;
        let hasStreamData = false;
        // Regex to find 'stream' potentially preceded by whitespace/comments and followed by newline
        const streamKeywordRegex = /(\s*(?:%.*?\n\s*)*)stream(?:\r\n|\n|\r)/;
        const streamKeywordMatchResult = contentBeforeEndObj.match(streamKeywordRegex);
        let streamKeywordActualPos = -1;
        if (streamKeywordMatchResult) {
            const streamKeywordStartInContent = streamKeywordMatchResult.index + streamKeywordMatchResult[1].length;
            streamKeywordActualPos = contentStartAfterHeader + streamKeywordStartInContent;
            dictContent = contentBeforeEndObj.substring(0, streamKeywordStartInContent).trim();
        }
        else {
            dictContent = contentBeforeEndObj.trim();
        }
        let dict = {};
        // Strip leading comments (lines starting with %) before checking object type
        let trimmedDictContent = dictContent.trim();
        while (trimmedDictContent.startsWith('%')) {
            const newlineIdx = trimmedDictContent.indexOf('\n');
            if (newlineIdx === -1) {
                trimmedDictContent = '';
                break;
            }
            trimmedDictContent = trimmedDictContent.substring(newlineIdx + 1).trim();
        }
        const looksLikeDict = trimmedDictContent.startsWith("<<");
        if (looksLikeDict && trimmedDictContent.endsWith(">>")) {
            dict = this.parseDictionary(trimmedDictContent.substring(2, trimmedDictContent.length - 2));
        }
        else if (looksLikeDict) {
            const tempDictString = trimmedDictContent.substring(2);
            dict = this.parseDictionary(tempDictString);
            if (!trimmedDictContent.endsWith(">>"))
                this.log(`Object ${parsedObjNum} dictionary missing trailing '>>'. Parsed as: ${JSON.stringify(dict)}`, "warn");
        }
        else if (trimmedDictContent.length > 0) {
            const primitiveNumber = this.parsePrimitiveNumericValue(trimmedDictContent);
            if (primitiveNumber !== null) {
                simpleValue = primitiveNumber;
            }
            else if (trimmedDictContent.startsWith('/')) {
                // Standalone name object (e.g., colorspace refs)
                simpleValue = trimmedDictContent;
            }
            else if (trimmedDictContent.startsWith('[')) {
                // Valid array object - parse it and store as simpleValue
                try {
                    simpleValue = this.parseDictionary(`<</__array__ ${trimmedDictContent}>>`)['/__ array__'];
                }
                catch (e) {
                    this.log(`Failed to parse array object ${parsedObjNum}: ${e.message}`, 'warn');
                }
            }
            else {
                this.log(`Object ${parsedObjNum} content does not look like a dictionary: ${trimmedDictContent.substring(0, 50)}`, 'warn');
                try {
                    dict = this.parseDictionary(trimmedDictContent);
                }
                catch (e) { /* ignore */ }
            }
        }
        if (simpleValue === null && trimmedDictContent.length > 0 && (!dict || Object.keys(dict).length === 0)) {
            const fallbackNumber = this.parsePrimitiveNumericValue(trimmedDictContent);
            if (fallbackNumber !== null)
                simpleValue = fallbackNumber;
        }
        const resolvedStreamLength = this.resolveStreamLength(dict['/Length'], pdfText, data);
        if (streamKeywordActualPos !== -1 && resolvedStreamLength !== null) {
            const streamLength = resolvedStreamLength;
            if (!isNaN(streamLength) && streamLength >= 0) {
                hasStreamData = true;
                let actualStreamDataStart = streamKeywordActualPos + "stream".length;
                if (data[actualStreamDataStart] === 0x0D && data[actualStreamDataStart + 1] === 0x0A)
                    actualStreamDataStart += 2;
                else if (data[actualStreamDataStart] === 0x0A || data[actualStreamDataStart] === 0x0D)
                    actualStreamDataStart += 1;
                if (actualStreamDataStart + streamLength > data.length) {
                    this.log(`Stream /Length ${streamLength} for obj ${parsedObjNum} from offset ${actualStreamDataStart} exceeds file boundary ${data.length}. Truncating.`, 'warn');
                    streamData = data.slice(actualStreamDataStart, data.length);
                }
                else {
                    streamData = data.slice(actualStreamDataStart, actualStreamDataStart + streamLength);
                }
                const filter = dict['/Filter'];
                if (filter && streamData && streamData.length > 0) {
                    try {
                        streamData = this.applyFiltersToStream(streamData, filter, dict['/DecodeParms'], `object ${parsedObjNum}`, dict);
                    }
                    catch (e) {
                        this.log(`Failed to decode stream for object ${parsedObjNum}: ${e.message}`, 'error');
                    }
                }
            }
            else {
                this.log(`Invalid /Length ${dict['/Length']} for stream in object ${parsedObjNum}.`, 'error');
            }
        }
        else if (streamKeywordActualPos !== -1 && resolvedStreamLength === null) {
            this.log(`Object ${parsedObjNum} has stream data but /Length is missing or could not be resolved.`, 'warn');
        }
        return {
            number: parsedObjNum,
            generation: parsedGen,
            contentDict: dict,
            type: dict['/Type'] || this.extractObjectType(dictContent, !!hasStreamData),
            hasStreamData: hasStreamData,
            streamData: streamData,
            offset: actualOffset,
            length: (endObjPosInText + "endobj".length) - actualOffset,
            rawContent: dictContent,
            simpleValue: simpleValue
        };
    }
    parseObjectStream(pdfText, data, streamObjNum, neededObjs = []) {
        const objStm = this.objects.get(streamObjNum);
        if (!objStm) {
            this.log(`ObjStm object ${streamObjNum} not found for embedded objects. It might not have been parsed.`, 'warn');
            return;
        }
        // Check if objStm.streamData is valid (Uint8Array)
        if (!objStm.hasStreamData || !(objStm.streamData instanceof Uint8Array) || objStm.streamData.length === 0) {
            this.log(`ObjStm object ${streamObjNum} has no valid stream data or it was not extracted. Type: ${objStm.streamData ? objStm.streamData.constructor.name : 'null'}`, 'warn');
            return;
        }
        const dict = objStm.contentDict;
        let streamBytes = objStm.streamData;
        const N = Number(dict['/N']);
        const First = Number(dict['/First']);
        if (isNaN(N) || isNaN(First) || N <= 0 || First < 0 || First > streamBytes.length) {
            this.log(`ObjStm ${streamObjNum} missing valid /N or /First, or /First is out of bounds. N: ${N}, First: ${First}, StreamLength: ${streamBytes.length}`, 'error');
            return;
        }
        const headerBytes = streamBytes.slice(0, First);
        const headerText = this.textDecoder.decode(headerBytes);
        const objectNumbers = [];
        const objectOffsetsInStream = [];
        const wasm = getPdfWasmApi();
        let headerTokens = null;
        if (wasm && typeof wasm.parseObjStreamHeader === 'function') {
            try {
                const entries = wasm.parseObjStreamHeader(streamBytes, First, N);
                if (entries.length > 0) {
                    headerTokens = entries.flatMap(entry => [entry.objNum, entry.offset]);
                }
            }
            catch (_a) { }
        }
        if (!headerTokens) {
            headerTokens = headerText.trim().split(/\s+/).map(s => parseInt(s, 10));
        }
        if (headerTokens.some(isNaN) || headerTokens.length !== N * 2) {
            this.log(`ObjStm ${streamObjNum} header inconsistent or contains non-numeric tokens. Expected ${N * 2} numeric tokens, got ${headerTokens.length}. Header: "${headerText.substring(0, 100)}"`, 'error');
            return;
        }
        for (let i = 0; i < N * 2; i += 2) {
            objectNumbers.push(headerTokens[i]);
            objectOffsetsInStream.push(headerTokens[i + 1]);
        }
        for (let i = 0; i < N; i++) {
            const objNum = objectNumbers[i];
            if ((neededObjs.length === 0 || neededObjs.some(entry => entry.objNum === objNum)) && !this.objects.has(objNum)) {
                const startOffsetInStreamData = objectOffsetsInStream[i];
                const endOffsetInStreamData = (i + 1 < N) ? objectOffsetsInStream[i + 1] : streamBytes.length - First; // Relative to start of object data part
                if (startOffsetInStreamData < 0 || startOffsetInStreamData >= (streamBytes.length - First) || endOffsetInStreamData > (streamBytes.length - First) || startOffsetInStreamData > endOffsetInStreamData) {
                    this.log(`Invalid object offset [${startOffsetInStreamData}-${endOffsetInStreamData}] for obj ${objNum} in ObjStm ${streamObjNum}. Stream data part length: ${streamBytes.length - First}`, 'error');
                    continue;
                }
                const objDataBytes = streamBytes.slice(First + startOffsetInStreamData, First + endOffsetInStreamData);
                const objContentString = this.textDecoder.decode(objDataBytes).trim();
                let embeddedObjDict = {};
                let embeddedObjType = 'Unknown';
                let embeddedSimpleValue = null;
                if (objContentString.startsWith("<<") && objContentString.endsWith(">>")) {
                    embeddedObjDict = this.parseDictionary(objContentString.substring(2, objContentString.length - 2));
                    embeddedObjType = embeddedObjDict['/Type'] || this.extractObjectType(objContentString, false);
                }
                else if (objContentString.startsWith("<<")) {
                    embeddedObjDict = this.parseDictionary(objContentString.substring(2));
                    embeddedObjType = embeddedObjDict['/Type'] || this.extractObjectType(objContentString, false);
                    if (!objContentString.endsWith(">>"))
                        this.log(`Embedded obj ${objNum} in ObjStm ${streamObjNum} might miss trailing '>>'.`, 'warn');
                }
                else if (objContentString.length > 0) {
                    this.log(`Embedded obj ${objNum} in ObjStm ${streamObjNum} is not a dictionary: ${objContentString.substring(0, 50)}. Storing raw.`, 'warn');
                    embeddedObjDict = { _rawContent: objContentString }; // Store as raw if not a dictionary
                    embeddedObjType = this.extractObjectType(objContentString, false); // Attempt type extraction
                }
                const embeddedTrimmed = objContentString.trim();
                if ((!embeddedObjDict || Object.keys(embeddedObjDict).length === 0 || embeddedObjDict._rawContent) && embeddedTrimmed.length > 0) {
                    const numMatch = embeddedTrimmed.match(/^-?\d+(\.\d+)?$/);
                    if (numMatch)
                        embeddedSimpleValue = Number(embeddedTrimmed);
                }
                this.objects.set(objNum, {
                    number: objNum,
                    generation: 0,
                    contentDict: embeddedObjDict,
                    type: embeddedObjType,
                    hasStreamData: false,
                    streamData: null,
                    inStream: true,
                    streamObjNum: streamObjNum,
                    streamIndex: i,
                    offset: objStm.offset,
                    length: objDataBytes.length,
                    rawContent: objContentString,
                    simpleValue: embeddedSimpleValue
                });
            }
        }
    }
    scanForAllObjects(pdfText, data) {
        this.log('Scanning for all objects using regex (fallback)...');
        const objRegex = /(\d+)\s+(\d+)\s+obj([\s\S]*?)endobj/g;
        let match;
        let count = 0;
        while ((match = objRegex.exec(pdfText)) !== null) {
            const objNum = parseInt(match[1]);
            if (this.objects.has(objNum))
                continue;
            const generation = parseInt(match[2]);
            const fullObjectContent = match[3];
            let dictContent = "";
            let streamDataBytes = null;
            let hasStreamData = false;
            let dict = {};
            let simpleValue = null;
            const streamKeywordRegex = /(\s*(?:%.*?\n\s*)*)stream(?:\r\n|\n|\r)/; // Match 'stream' possibly preceded by whitespace/comments
            const streamMatch = fullObjectContent.match(streamKeywordRegex);
            if (streamMatch) {
                const streamKeywordStartIndexInFullContent = streamMatch.index + streamMatch[1].length;
                dictContent = fullObjectContent.substring(0, streamKeywordStartIndexInFullContent).trim();
                if (dictContent.startsWith("<<") && dictContent.endsWith(">>")) {
                    dict = this.parseDictionary(dictContent.substring(2, dictContent.length - 2));
                }
                else if (dictContent.startsWith("<<")) { // Missing trailing >>
                    dict = this.parseDictionary(dictContent.substring(2));
                }
                const streamLength = this.resolveStreamLength(dict['/Length'], pdfText, data);
                if (streamLength !== null) {
                    if (!isNaN(streamLength) && streamLength >= 0) {
                        hasStreamData = true;
                        let streamDataStartOffsetInFullContent = streamKeywordStartIndexInFullContent + "stream".length;
                        // Skip CR/LF after stream keyword
                        const charAfterStream = fullObjectContent.substring(streamDataStartOffsetInFullContent);
                        if (charAfterStream.startsWith("\r\n"))
                            streamDataStartOffsetInFullContent += 2;
                        else if (charAfterStream.startsWith("\n") || charAfterStream.startsWith("\r"))
                            streamDataStartOffsetInFullContent += 1;
                        // Extract stream string content then encode to bytes
                        const streamContentString = fullObjectContent.substring(streamDataStartOffsetInFullContent, streamDataStartOffsetInFullContent + streamLength);
                        // This is an approximation as fullObjectContent is from pdfText (decoded string)
                        // For fallback, this is the best we can do without byte offsets from XRef
                        streamDataBytes = new TextEncoder().encode(streamContentString);
                        if (dict['/Filter']) {
                            try {
                                streamDataBytes = this.applyFiltersToStream(streamDataBytes, dict['/Filter'], dict['/DecodeParms'], `fallback object ${objNum}`, dict);
                            }
                            catch (e) {
                                this.log(`Fallback scan decoding failed for obj ${objNum}: ${e.message}`, 'warn');
                            }
                        }
                    }
                    else {
                        this.log(`Fallback scan: Invalid /Length ${dict['/Length']} for stream in obj ${objNum}`, 'warn');
                    }
                }
                else {
                    this.log(`Fallback scan: Obj ${objNum} has 'stream' but /Length missing or could not be resolved.`, 'warn');
                }
            }
            else {
                dictContent = fullObjectContent.trim();
                if (dictContent.startsWith("<<") && dictContent.endsWith(">>")) {
                    dict = this.parseDictionary(dictContent.substring(2, dictContent.length - 2));
                }
                else if (dictContent.startsWith("<<")) {
                    dict = this.parseDictionary(dictContent.substring(2));
                }
            }
            const trimmedDictContent = dictContent.trim();
            if ((!dict || Object.keys(dict).length === 0) && trimmedDictContent.length > 0) {
                const numMatch = trimmedDictContent.match(/^-?\d+(\.\d+)?$/);
                if (numMatch)
                    simpleValue = Number(trimmedDictContent);
            }
            this.objects.set(objNum, {
                number: objNum, generation: generation, contentDict: dict,
                type: dict['/Type'] || this.extractObjectType(dictContent, hasStreamData),
                hasStreamData: hasStreamData,
                streamData: streamDataBytes,
                offset: match.index, length: match[0].length,
                rawContent: dictContent,
                simpleValue: simpleValue
            });
            count++;
        }
        this.log(`Scanned and found ${count} potential objects via regex fallback.`);
    }
    extractObjectType(contentString, hasStream) {
        if (typeof contentString !== 'string')
            return 'Unknown';
        const typeMatch = contentString.match(/\/Type\s*\/([A-Za-z0-9_#]+)/);
        if (typeMatch) {
            let mainType = typeMatch[1];
            if (['XObject', 'Annot', 'Font'].includes(mainType)) {
                const subtypeMatch = contentString.match(/\/Subtype\s*\/([A-Za-z0-9_#]+)/);
                if (subtypeMatch)
                    return `${mainType}/${subtypeMatch[1]}`;
            }
            return mainType;
        }
        if (contentString.includes('/Kids') && contentString.includes('/Count'))
            return 'Pages';
        if (contentString.includes('/Parent') && contentString.includes('/MediaBox'))
            return 'Page';
        if (hasStream && contentString.includes('/Filter') && contentString.includes('/Length'))
            return 'StreamObject';
        if (contentString.includes('/Root') && !contentString.includes('/Type'))
            return 'Catalog';
        if (contentString.includes('/Size') && contentString.includes('/W') && contentString.includes('/Index'))
            return 'XRef';
        if (contentString.includes('/Encrypt'))
            return 'Encrypt';
        if (contentString.startsWith("<<"))
            return 'Dictionary';
        return 'Unknown';
    }
    checkForEncryptionDictionary(pdfText) {
        for (const obj of this.objects.values()) {
            if (obj.type === 'Encrypt' || (obj.contentDict && obj.contentDict['/Encrypt'])) {
                if (obj.contentDict && obj.contentDict['/Filter'] === '/Standard' && obj.contentDict['/V'] !== undefined)
                    return true;
                return true;
            }
        }
        const mainTrailerDict = this.findMainTrailerDict(pdfText);
        if (mainTrailerDict && mainTrailerDict['/Encrypt']) {
            return true;
        }
        return false;
    }
    findMainTrailerDict(pdfText) {
        const lastStartXRefMatch = Array.from(pdfText.matchAll(/startxref\s+(\d+)/g)).pop();
        if (lastStartXRefMatch) {
            const xrefOffset = parseInt(lastStartXRefMatch[1]);
            if (xrefOffset < 0 || xrefOffset >= pdfText.length) {
                this.log(`Invalid startxref offset ${xrefOffset} from trailer search.`, 'error');
                return null;
            }
            const trailerContent = pdfText.substring(xrefOffset);
            const trailerKeywordMatch = trailerContent.match(/trailer\s*<<(.*?)>>/s);
            if (trailerKeywordMatch && trailerKeywordMatch[1]) {
                try {
                    return this.parseDictionary(trailerKeywordMatch[1]);
                }
                catch (e) {
                    this.log(`Error parsing fallback trailer: ${e.message}`, 'warn');
                }
            }
            else {
                const objMatch = trailerContent.match(/^\d+\s+\d+\s+obj\s*<<(.*?)>>\s*(?:%.*?\n\s*)*stream/s);
                if (objMatch && objMatch[1]) {
                    try {
                        const dict = this.parseDictionary(objMatch[1]);
                        if (dict['/Type'] === '/XRef')
                            return dict;
                    }
                    catch (e) {
                        this.log(`Error parsing XRef stream as trailer: ${e.message}`, 'warn');
                    }
                }
            }
        }
        return null;
    }
    checkForDigitalSignatures() {
        for (const obj of this.objects.values()) {
            const dict = obj.contentDict;
            if (!dict)
                continue;
            if (dict['/Type'] === 'AcroForm' && dict['/SigFlags'] !== undefined) {
                const sigFlags = Number(dict['/SigFlags']);
                if (sigFlags === 1 || sigFlags === 3)
                    return true;
            }
            if (dict['/Type'] === 'Annot' && dict['/Subtype'] === '/Widget' && dict['/FT'] === '/Sig') {
                return true;
            }
            if (dict['/Type'] === 'Sig')
                return true;
        }
        return false;
    }
    extractPageInformation(pdfText, pdfData) {
        this.log('Analyzing page structure...');
        this.pageToObjectMap.clear();
        const collectedPages = [];
        const rootObjNum = this.findRootObjectNum(pdfText);
        if (rootObjNum === -1) {
            this.log('No Catalog (/Root) object reference found. Page extraction may fail.', 'error');
            return { count: 0, pages: [] };
        }
        const catalogObj = this.objects.get(rootObjNum);
        if (!catalogObj || !catalogObj.contentDict) {
            this.log(`Catalog object ${rootObjNum} not found or has no dictionary.`, 'error');
            return { count: 0, pages: [] };
        }
        // §7.12 — surface the catalog /Extensions dictionary (developer-prefix
        // sub-dicts with /BaseVersion + /ExtensionLevel) so version extensions
        // are parsed/reported rather than ignored. Preserved opaquely on save.
        try {
            const extRaw = catalogObj.contentDict['/Extensions'];
            const extSource = (typeof extRaw === 'string' && extRaw.indexOf('<<') === -1 && catalogObj.raw)
                ? (catalogObj.raw.match(/\/Extensions\s*<<([\s\S]*?)>>\s*(?:\/|>>)/) || [])[0] || String(extRaw)
                : (typeof extRaw === 'string' ? extRaw : '');
            const extBody = extSource || (catalogObj.raw || '').match(/\/Extensions\s*<<([\s\S]*?>>\s*)>>/)?.[1] || '';
            if (extRaw || /\/Extensions\s*<</.test(catalogObj.raw || '')) {
                this.documentExtensions = this.documentExtensions || {};
                const body = extBody || (catalogObj.raw || '');
                const re = /\/([A-Za-z]{4}\w*)\s*<<([\s\S]*?)>>/g;
                let em;
                while ((em = re.exec(body))) {
                    const prefix = em[1];
                    if (prefix === 'Extensions') continue;
                    const sub = em[2];
                    const bv = (sub.match(/\/BaseVersion\s*\/?([\d.]+)/) || [])[1];
                    const lvl = (sub.match(/\/ExtensionLevel\s+(\d+)/) || [])[1];
                    if (bv || lvl) {
                        this.documentExtensions[prefix] = {
                            baseVersion: bv || null,
                            extensionLevel: lvl ? parseInt(lvl, 10) : null
                        };
                        this.log(`[Extensions] ${prefix}: BaseVersion=${bv || '?'} ExtensionLevel=${lvl || '?'}`);
                    }
                }
            }
        } catch (e) {
            this.log(`[Extensions] parse skipped: ${e && e.message ? e.message : e}`, 'warn');
        }
        let pagesRef = catalogObj.contentDict['/Pages'];
        if (!pagesRef || typeof pagesRef !== 'string') {
            const raw = catalogObj.raw || '';
            const m = raw.match(/\/Pages\s+(\d+)\s+(\d+)\s+R/);
            if (m) {
                pagesRef = `${m[1]} ${m[2]} R`;
                catalogObj.contentDict['/Pages'] = pagesRef;
                this.log('Recovered /Pages reference in Catalog via raw scan.', 'warn');
            }
            else {
                // Some Catalogs wrap the real dictionary inside a compressed stream.
                // Try to decode that stream and look for /Pages inside it.
                try {
                    let streamBytes = catalogObj.streamData;
                    if (streamBytes instanceof Uint8Array && streamBytes.length > 0) {
                        const filterEntry = catalogObj.contentDict['/Filter'];
                        const dpEntry = catalogObj.contentDict['/DecodeParms'];
                        // If a filter is declared, attempt to decode now (in case the
                        // initial pass failed or was deferred).
                        if (filterEntry) {
                            try {
                                streamBytes = this.applyFiltersToStream(streamBytes, filterEntry, dpEntry, `Catalog ${rootObjNum}`, catalogObj.contentDict || null);
                            }
                            catch (e) {
                                this.log(`Failed to decode Catalog stream ${rootObjNum}: ${e.message}`, 'warn');
                            }
                        }
                        const streamText = this.textDecoder ? this.textDecoder.decode(streamBytes) : '';
                        if (streamText) {
                            const m2 = streamText.match(/\/Pages\s+(\d+)\s+(\d+)\s+R/);
                            if (m2) {
                                pagesRef = `${m2[1]} ${m2[2]} R`;
                                catalogObj.contentDict['/Pages'] = pagesRef;
                                this.log('Recovered /Pages reference from decoded Catalog stream.', 'warn');
                            }
                        }
                    }
                }
                catch (e) {
                    this.log(`Failed scanning Catalog stream for /Pages: ${e && e.message ? e.message : e}`, 'warn');
                }
                if (!pagesRef || typeof pagesRef !== 'string') {
                    this.log('No valid /Pages reference in Catalog object.', 'error');
                    return { count: 0, pages: [] };
                }
            }
        }
        const pagesRootObjNumMatch = pagesRef.match(/^(\d+)\s+\d+\s+R$/);
        if (!pagesRootObjNumMatch) {
            this.log(`Invalid /Pages reference format: ${pagesRef}`, 'error');
            return { count: 0, pages: [] };
        }
        const pagesRootObjNum = parseInt(pagesRootObjNumMatch[1]);
        this.traversePageTree(pagesRootObjNum, collectedPages, new Set());
        // De‑duplicate any repeated page references to avoid inflated counts from malformed trees.
        const uniquePages = [];
        const seenPages = new Set();
        for (const pageObjNum of collectedPages) {
            if (seenPages.has(pageObjNum)) {
                this.log(`[PageTree] Duplicate page reference detected for object ${pageObjNum}; ignoring subsequent occurrence.`, 'warn');
                continue;
            }
            seenPages.add(pageObjNum);
            uniquePages.push(pageObjNum);
        }
        let declaredPageCount = 0;
        const pagesRootObjForCount = this.objects.get(pagesRootObjNum); // Re-fetch, could be different if tree is complex
        if (pagesRootObjForCount && pagesRootObjForCount.contentDict && pagesRootObjForCount.contentDict['/Count'] !== undefined) {
            declaredPageCount = Number(pagesRootObjForCount.contentDict['/Count']);
        }
        else if (uniquePages.length > 0) {
            // Attempt to find the /Count in the first actual /Pages node if the root reference wasn't it
            let firstPagesNode = pagesRootObjForCount;
            if (!firstPagesNode || firstPagesNode.contentDict['/Type'] !== '/Pages') {
                const foundPagesNodeNum = this.findFirstPagesNodeInPath(pagesRootObjNum);
                if (foundPagesNodeNum !== -1)
                    firstPagesNode = this.objects.get(foundPagesNodeNum);
            }
            if (firstPagesNode && firstPagesNode.contentDict && firstPagesNode.contentDict['/Type'] === '/Pages' && firstPagesNode.contentDict['/Count'] !== undefined) {
                declaredPageCount = Number(firstPagesNode.contentDict['/Count']);
            }
        }
        if (declaredPageCount === 0 && uniquePages.length > 0) {
            this.log(`Declared page count is 0/missing, but ${uniquePages.length} pages found by traversal. Using traversed count.`, 'warn');
            declaredPageCount = uniquePages.length;
        }
        else if (declaredPageCount !== uniquePages.length && uniquePages.length > 0) {
            this.log(`Declared page count (${declaredPageCount}) differs from unique traversed (${uniquePages.length}). Favoring traversed count to avoid duplicates.`, 'warn');
            declaredPageCount = uniquePages.length;
        }
        else if (declaredPageCount > 0 && uniquePages.length === 0) {
            this.log(`Declared page count is ${declaredPageCount}, but no pages found by traversal. Page tree might be malformed or objects missing.`, 'warn');
            // Keep declaredPageCount, but uniquePages will be empty.
        }
        this.log(`[PageTree] Final collected pages: [${uniquePages.join(', ')}]`);
        uniquePages.forEach((pageObjNum, index) => {
            const pageNumber = index + 1;
            const relatedObjects = new Set();
            this.collectPageRelatedObjects(pageObjNum, relatedObjects, new Set());
            this.pageToObjectMap.set(pageNumber, Array.from(relatedObjects));
        });
        return {
            count: declaredPageCount,
            pages: uniquePages
        };
    }
    findFirstPagesNodeInPath(startNodeNum) {
        let currentNodeNum = startNodeNum;
        const visited = new Set();
        for (let i = 0; i < 20; i++) { // Limit depth to avoid infinite loops in malformed PDFs
            if (currentNodeNum === -1 || visited.has(currentNodeNum))
                break;
            visited.add(currentNodeNum);
            const node = this.objects.get(currentNodeNum);
            if (!node || !node.contentDict)
                return -1;
            if (node.contentDict['/Type'] === '/Pages')
                return currentNodeNum;
            const kids = node.contentDict['/Kids'];
            if (Array.isArray(kids) && kids.length > 0 && typeof kids[0] === 'string') {
                const kidMatch = kids[0].match(/^(\d+)\s+\d+\s+R$/);
                if (kidMatch)
                    currentNodeNum = parseInt(kidMatch[1]);
                else
                    break;
            }
            else {
                break;
            }
        }
        return -1;
    }
    findRootObjectNum(pdfText) {
        const mainTrailerDict = this.findMainTrailerDict(pdfText);
        if (mainTrailerDict && mainTrailerDict['/Root'] && typeof mainTrailerDict['/Root'] === 'string') {
            const rootRefMatch = mainTrailerDict['/Root'].match(/^(\d+)\s+\d+\s+R$/);
            if (rootRefMatch)
                return parseInt(rootRefMatch[1]);
        }
        if (pdfText.includes("/Linearized 1")) {
            // For linearized, the /Root is often in the first XRef stream or hint stream.
            // The first object (often obj 26 or similar from your logs) might be the linearization dict.
            // It can contain /Root.
            for (const table of this.xrefTables) {
                if (table.type === 'stream') { // Check XRef streams first for linearized
                    const streamObj = this.objects.get(table.position); // This assumes table.position is obj number
                    if (streamObj && streamObj.contentDict && streamObj.contentDict['/Root'] && typeof streamObj.contentDict['/Root'] === 'string') {
                        const rootRefMatch = streamObj.contentDict['/Root'].match(/^(\d+)\s+\d+\s+R$/);
                        if (rootRefMatch)
                            return parseInt(rootRefMatch[1]);
                    }
                }
            }
            // Fallback for linearized if not in XRef stream dict directly
            const linearRootMatch = pdfText.match(/\/Root\s+(\d+)\s+\d+\s+R/);
            if (linearRootMatch)
                return parseInt(linearRootMatch[1]);
        }
        for (const [objNum, obj] of this.objects) {
            if (obj.contentDict && obj.contentDict['/Type'] === '/Catalog') {
                this.log(`Found /Catalog object ${objNum} via direct scan of parsed objects.`, 'info');
                return objNum;
            }
        }
        this.log('Could not determine /Root object number.', 'warn');
        return -1;
    }
    // Improved tree traversal using efficient reference extraction (from tree/root.js)
    // This version avoids repeated regex matching and uses direct reference handling
    traversePageTree(currentObjNum, collectedPagesArray, visitedSet) {
        if (visitedSet.has(currentObjNum) || collectedPagesArray.length > 2000) { // Depth/breadth limit
            if (!visitedSet.has(currentObjNum))
                this.log(`Page tree traversal limit reached at object ${currentObjNum}.`, 'warn');
            else
                this.log(`Cycle detected in page tree at object ${currentObjNum}.`, 'warn');
            visitedSet.add(currentObjNum); // Add it even if stopping to prevent re-entry from other branches
            return;
        }
        visitedSet.add(currentObjNum);
        const obj = this.objects.get(currentObjNum);
        if (!obj || !obj.contentDict) {
            this.log(`Object ${currentObjNum} in page tree not found or has no dictionary.`, 'warn');
            return;
        }
        const type = obj.contentDict['/Type'];
        if (type === '/Page' || type === 'Page') {
            this.log(`[PageTree] Adding page object ${currentObjNum} to collected pages`);
            collectedPagesArray.push(currentObjNum);
        }
        else if (type === '/Pages' || type === 'Pages') {
            const kids = obj.contentDict['/Kids'];
            // Use efficient extractKidsRefs instead of repeated regex matching
            const kidRefs = extractKidsRefs(kids);

            if (kidRefs.length > 0) {
                for (const kidNum of kidRefs) {
                    this.traversePageTree(kidNum, collectedPagesArray, visitedSet);
                }
            }
            else {
                this.log(`Pages object ${currentObjNum} has no valid /Kids array. Kids: ${JSON.stringify(kids)}`, 'warn');
            }
        }
        else {
            this.log(`Object ${currentObjNum} in page tree (expected /Page or /Pages) has type: ${type}. Content: ${JSON.stringify(obj.contentDict).substring(0, 100)}`, 'warn');
        }
    }
    // Optimized using cached regex and helper functions (from tree/root.js approach)
    collectPageRelatedObjects(pageObjNum, relatedObjectsSet, visitedInThisCollection) {
        if (visitedInThisCollection.has(pageObjNum) || relatedObjectsSet.has(pageObjNum))
            return;
        visitedInThisCollection.add(pageObjNum);
        const pageObj = this.objects.get(pageObjNum);
        if (!pageObj || !pageObj.contentDict)
            return;
        relatedObjectsSet.add(pageObjNum);
        const processRefs = (refs) => {
            if (!refs)
                return;
            const refArray = Array.isArray(refs) ? refs : [refs];
            for (const ref of refArray) {
                if (typeof ref === 'string') {
                    const num = extractObjNum(ref); // Use cached regex
                    if (num !== null && this.objects.has(num) && !relatedObjectsSet.has(num)) {
                        // Add the referred object itself
                        relatedObjectsSet.add(num);
                        const referredObj = this.objects.get(num);
                        // Check if the referred object is an array (e.g., indirect Contents array)
                        if (referredObj && Array.isArray(referredObj.simpleValue)) {
                            // Process each element in the array
                            processRefs(referredObj.simpleValue);
                        }
                        // If it's a resource dictionary or complex XObject, recurse to get its dependencies
                        if (referredObj && referredObj.contentDict &&
                            (referredObj.contentDict['/Type'] === '/XObject' ||
                                referredObj.contentDict['/Font'] || // Resource dictionaries often have /Font, /XObject keys
                                Object.keys(referredObj.contentDict).some(k => k.startsWith("/F") || k.startsWith("/X") || k.startsWith("/Pattern")))) {
                            this.collectResourceObjects(num, relatedObjectsSet, visitedInThisCollection);
                        }
                    }
                }
                else if (typeof refs === 'object' && refs !== null) { // Inline dictionary (e.g. inline image)
                    // This case is harder, as inline dicts don't have obj numbers to add to the set.
                    // Their content is part of the pageObj.
                }
            }
        };
        processRefs(pageObj.contentDict['/Contents']);
        processRefs(pageObj.contentDict['/Annots']);
        const resources = pageObj.contentDict['/Resources'];
        if (typeof resources === 'string') {
            const num = extractObjNum(resources); // Use cached regex
            if (num !== null) {
                this.collectResourceObjects(num, relatedObjectsSet, visitedInThisCollection);
            }
        }
        else if (typeof resources === 'object' && resources !== null) {
            for (const resCategoryKey of Object.keys(resources)) { // e.g. /Font, /XObject
                const resCategory = resources[resCategoryKey];
                if (typeof resCategory === 'object' && resCategory !== null) {
                    for (const resName of Object.keys(resCategory)) {
                        const resItemRef = resCategory[resName]; // This should be an indirect ref "X Y R" or direct dict
                        if (typeof resItemRef === 'string') {
                            processRefs(resItemRef);
                        }
                        else if (typeof resItemRef === 'object' && resItemRef !== null) {
                            // Inline resource object definition - rare, usually indirect.
                            // If it had an object number, it would have been parsed.
                            // For now, we don't have a way to add it to relatedObjectsSet by number.
                        }
                    }
                }
            }
        }
    }
    // Optimized using cached regex (from tree/root.js approach)
    collectResourceObjects(resourceObjNum, relatedObjectsSet, visitedInThisCollection) {
        if (visitedInThisCollection.has(resourceObjNum) || relatedObjectsSet.has(resourceObjNum))
            return;
        visitedInThisCollection.add(resourceObjNum);
        const resourceObj = this.objects.get(resourceObjNum);
        if (!resourceObj || !resourceObj.contentDict)
            return;
        relatedObjectsSet.add(resourceObjNum);
        for (const key in resourceObj.contentDict) {
            const value = resourceObj.contentDict[key];
            if (typeof value === 'string') { // Direct reference like "X Y R"
                const num = extractObjNum(value); // Use cached regex
                if (num !== null && this.objects.has(num) && !relatedObjectsSet.has(num)) {
                    relatedObjectsSet.add(num);
                    // Optionally recurse for specific types if they can also be resource containers
                    // const subObj = this.objects.get(num);
                    // if (subObj && subObj.contentDict && subObj.contentDict['/Resources']) {
                    //    this.collectResourceObjects(num, relatedObjectsSet, visitedInThisCollection);
                    // }
                }
            }
            else if (typeof value === 'object' && value !== null) { // Nested dictionary, e.g., /Font: << /F1 X Y R >>
                for (const subKey in value) {
                    const subValue = value[subKey];
                    if (typeof subValue === 'string') {
                        const num = extractObjNum(subValue); // Use cached regex
                        if (num !== null && this.objects.has(num) && !relatedObjectsSet.has(num)) {
                            relatedObjectsSet.add(num);
                        }
                    }
                }
            }
        }
    }
    countObjectTypes(analysisOutput) {
        const counts = {};
        for (const obj of this.objects.values()) {
            const type = obj.type || 'Unknown';
            counts[type] = (counts[type] || 0) + 1;
        }
        analysisOutput.objectTypeCounts = counts;
    }
    getObjectContentForView(objNum) {
        const obj = this.objects.get(objNum);
        if (!obj)
            throw new Error(`Object ${objNum} not found.`);
        let contentToDisplay = `Object Dictionary:\n`;
        if (obj.contentDict && Object.keys(obj.contentDict).length > 0) {
            try {
                contentToDisplay += JSON.stringify(obj.contentDict, null, 2);
            }
            catch (e) {
                contentToDisplay += `Error serializing dictionary: ${e.message}\nRaw: ${obj.contentDict.toString()}`;
            }
        }
        else if (obj.contentDict) {
            contentToDisplay += "<<>>";
        }
        else {
            contentToDisplay += '(No dictionary content or not parsed as dictionary)';
        }
        contentToDisplay += '\n\n';
        if (obj.hasStreamData && obj.streamData) {
            contentToDisplay += `Stream Data: (${obj.streamData.length} bytes - Preview below if text)\n`;
            try {
                const textStream = this.textDecoder.decode(obj.streamData.slice(0, Math.min(500, obj.streamData.length)));
                let looksLikeText = true;
                for (let i = 0; i < Math.min(textStream.length, 100); i++) {
                    const charCode = textStream.charCodeAt(i);
                    if ((charCode < 32 && charCode !== 9 && charCode !== 10 && charCode !== 13) || charCode === 127 || charCode === 0xFFFD) { // 0xFFFD is replacement char
                        looksLikeText = false;
                        break;
                    }
                }
                if (looksLikeText) {
                    contentToDisplay += `\n--- Stream Preview (first 500 bytes as text) ---\n${textStream}\n...`;
                }
                else {
                    contentToDisplay += `\n--- Stream Preview (first 100 bytes as hex, likely binary) ---\n${Array.from(obj.streamData.slice(0, Math.min(100, obj.streamData.length))).map(b => b.toString(16).padStart(2, '0')).join(' ')}\n...`;
                }
            }
            catch (e) {
                contentToDisplay += `\n--- Stream Preview (first 100 bytes as hex) ---\n${Array.from(obj.streamData.slice(0, Math.min(100, obj.streamData.length))).map(b => b.toString(16).padStart(2, '0')).join(' ')}\n...`;
            }
        }
        else if (obj.hasStreamData && !obj.streamData) {
            contentToDisplay += 'Stream Data: (Marked as having stream, but data not extracted or empty)\n';
        }
        else if (obj.inStream) {
            contentToDisplay += `Object is part of an Object Stream (Container: ${obj.streamObjNum}, Index in stream: ${obj.streamIndex}).`;
        }
        return {
            title: `Object ${obj.number} (Gen ${obj.generation !== undefined ? obj.generation : 'N/A'}) - Type: ${obj.type || 'Unknown'}`,
            content: contentToDisplay,
            offset: obj.offset,
            length: obj.length,
            inStream: obj.inStream,
            streamObjNum: obj.streamObjNum,
            streamIndex: obj.streamIndex
        };
    }
    getStreamDataForDownload(objNum) {
        const obj = this.objects.get(objNum);
        if (!obj || !obj.hasStreamData || !obj.streamData || obj.streamData.length === 0) {
            throw new Error(`No stream data available or stream is empty for object ${objNum}.`);
        }
        return {
            blob: new Blob([obj.streamData], { type: 'application/octet-stream' }),
            filename: `pdf_object_${obj.number}_stream.dat`
        };
    }
}
if (typeof fflate === 'undefined' && typeof console !== 'undefined') {
    console.warn("fflate library is not defined. FlateDecode streams will not be decompressed.");
}
if (typeof globalThis !== 'undefined') {
    globalThis.AdvancedPDFAnalyzer = AdvancedPDFAnalyzer;
}
if (typeof window !== 'undefined') {
    window.AdvancedPDFAnalyzer = AdvancedPDFAnalyzer;
}
