"use strict";
/* eslint-disable no-undef */
(function () {
    try {
        self.__PDF_QUIET_MODE = true;
        if (typeof self.window === 'undefined') {
            self.window = self;
        }
    }
    catch (_a) { }
    try {
        importScripts('../../../fflate.js');
    }
    catch (_b) { }
    try {
        // fast-flate upgrades fflate's one-shot inflate/deflate in place.
        // The page starts this worker with ?ff=0 when window.__KP_FASTFLATE === false.
        if (!/[?&]ff=0(&|$)/.test(self.location.search)) importScripts('../../../fast-flate.js');
    }
    catch (_ff) { }
    try {
        self.__pdfWasmConfig = self.__pdfWasmConfig || {
            wasmUrl: '../wasm/pdf_wasm.wasm'
        };
        importScripts('../wasm/pdf-wasm.js');
    }
    catch (_c) { }
    try {
        // KeyPDF's Brotli codec (/BrotliDecode streams); the static dictionary
        // is loaded synchronously the first time a Brotli stream is decoded.
        importScripts('./brotli-tables.js', './brotli-dec.js', './brotli.js');
        self.__kpBrotliDictUrl = new URL('./brotli-dict.bin', self.location.href).href;
    }
    catch (_d) { }
    let loadError = null;
    try {
        importScripts('./pdfanalyzer.js');
    }
    catch (err) {
        loadError = err;
    }
    const getAnalyzerCtor = () => {
        if (typeof self.AdvancedPDFAnalyzer === 'function')
            return self.AdvancedPDFAnalyzer;
        try {
            if (typeof AdvancedPDFAnalyzer === 'function')
                return AdvancedPDFAnalyzer;
        }
        catch (_a) { }
        return null;
    };
    const toUint8Array = (value) => {
        if (value instanceof Uint8Array)
            return value;
        if (value instanceof ArrayBuffer)
            return new Uint8Array(value);
        if (Array.isArray(value)) {
            const out = new Uint8Array(value.length);
            for (let i = 0; i < value.length; i++) {
                out[i] = Number(value[i]) & 255;
            }
            return out;
        }
        return null;
    };
    const ownTransferableBytes = (u8) => {
        if (!(u8 instanceof Uint8Array))
            return null;
        if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
            return u8;
        }
        const clone = new Uint8Array(u8.byteLength);
        clone.set(u8);
        return clone;
    };
    const buildPayload = (analyzer, pdfText, options = {}) => {
        const includeObjects = !!(options && options.includeObjects);
        const includeLogs = !!(options && options.includeLogs);
        const includeXrefEntries = !(options && options.includeXrefEntries === false);
        const payload = {
            analysis: null,
            rootNum: -1,
            objects: [],
            xrefEntries: [],
            logs: []
        };
        const transfer = [];
        try {
            payload.analysis = typeof analyzer.getAnalysisResults === 'function' ? analyzer.getAnalysisResults() : null;
        }
        catch (_a) {
            payload.analysis = null;
        }
        try {
            if (typeof analyzer.findRootObjectNum === 'function' && typeof pdfText === 'string') {
                const root = analyzer.findRootObjectNum(pdfText);
                payload.rootNum = Number.isFinite(root) ? root : -1;
            }
        }
        catch (_b) {
            payload.rootNum = -1;
        }
        if (includeObjects) {
            try {
                const objMap = typeof analyzer.getObjects === 'function' ? analyzer.getObjects() : null;
                if (objMap instanceof Map) {
                    for (const obj of objMap.values()) {
                        if (!obj || typeof obj.number !== 'number')
                            continue;
                        const row = {
                            number: obj.number,
                            generation: Number.isFinite(obj.generation) ? obj.generation : 0,
                            offset: Number.isFinite(obj.offset) ? obj.offset : -1,
                            length: Number.isFinite(obj.length) ? obj.length : 0,
                            inStream: !!obj.inStream,
                            rawContent: (typeof obj.rawContent === 'string') ? obj.rawContent : '',
                            streamData: null
                        };
                        if (obj.streamData instanceof Uint8Array) {
                            const bytes = ownTransferableBytes(obj.streamData);
                            if (bytes) {
                                row.streamData = bytes;
                                transfer.push(bytes.buffer);
                            }
                        }
                        payload.objects.push(row);
                    }
                }
            }
            catch (_c) { }
        }
        if (includeXrefEntries) {
            try {
                const xref = typeof analyzer.getConsolidatedXrefMap === 'function' ? analyzer.getConsolidatedXrefMap() : null;
                if (xref instanceof Map) {
                    for (const [objNum, entry] of xref.entries()) {
                        if (!Number.isFinite(objNum) || !entry)
                            continue;
                        payload.xrefEntries.push([
                            objNum,
                            {
                                objNum: Number.isFinite(entry.objNum) ? entry.objNum : objNum,
                                inUse: !!entry.inUse,
                                inStream: !!entry.inStream,
                                offset: Number.isFinite(entry.offset) ? entry.offset : 0,
                                generation: Number.isFinite(entry.generation) ? entry.generation : 0,
                                streamObjNum: Number.isFinite(entry.streamObjNum) ? entry.streamObjNum : 0,
                                streamIndex: Number.isFinite(entry.streamIndex) ? entry.streamIndex : 0
                            }
                        ]);
                    }
                }
            }
            catch (_d) { }
        }
        if (includeLogs && Array.isArray(analyzer.logs)) {
            const maxLogs = 400;
            payload.logs = analyzer.logs.length > maxLogs
                ? analyzer.logs.slice(analyzer.logs.length - maxLogs)
                : analyzer.logs.slice();
        }
        return { payload, transfer };
    };
    self.onmessage = async (event) => {
        const data = event && event.data ? event.data : {};
        if (data.type !== 'analyze' || !data.id) {
            return;
        }
        const id = data.id;
        if (loadError) {
            self.postMessage({
                id,
                ok: false,
                error: loadError && loadError.message ? loadError.message : 'Failed to load analyzer worker dependencies'
            });
            return;
        }
        const AnalyzerCtor = getAnalyzerCtor();
        if (typeof AnalyzerCtor !== 'function') {
            self.postMessage({ id, ok: false, error: 'AdvancedPDFAnalyzer is unavailable in worker context' });
            return;
        }
        const bytes = toUint8Array(data.bytes);
        if (!(bytes instanceof Uint8Array) || !bytes.length) {
            self.postMessage({ id, ok: false, error: 'Missing PDF bytes for analyzer worker' });
            return;
        }
        try {
            if (self.__pdfWasm && typeof self.__pdfWasm.ready === 'function') {
                try {
                    await self.__pdfWasm.ready();
                }
                catch (_a) { }
            }
            const analyzer = new AnalyzerCtor();
            if (typeof analyzer.resetAnalysisState === 'function') {
                analyzer.resetAnalysisState();
            }
            await analyzer.analyzePDF(bytes);
            const decoder = new TextDecoder('latin1');
            const pdfText = decoder.decode(bytes);
            const options = data && data.options ? data.options : {};
            const snap = buildPayload(analyzer, pdfText, options);
            self.postMessage({ id, ok: true, payload: snap.payload }, snap.transfer);
        }
        catch (err) {
            self.postMessage({
                id,
                ok: false,
                error: err && err.message ? err.message : String(err || 'Analyzer worker failed')
            });
        }
    };
})();
