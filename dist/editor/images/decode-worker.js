"use strict";
// Flate decode worker to keep heavy decompression off the main thread.
// Classic worker so it works in browsers that don't support module workers.
/* eslint-disable no-undef */
try {
    importScripts('../../../fflate.js');
}
catch (_e) {
    // If fflate is unavailable, bail out gracefully.
}
try {
    self.__pdfWasmConfig = self.__pdfWasmConfig || {
        wasmUrl: '../wasm/pdf_wasm.wasm'
    };
    importScripts('../wasm/pdf-wasm.js');
}
catch (_e) {
    // If WASM is unavailable, keep the JS fallback path.
}
const getWasmApi = () => {
    const api = (typeof self !== 'undefined' && self.__pdfWasm) || (typeof globalThis !== 'undefined' && globalThis.__pdfWasm);
    if (api && typeof api.isReady === 'function' && api.isReady()) {
        return api;
    }
    return null;
};
const tryDecode = (input) => {
    if (!input || !input.length || typeof fflate === 'undefined')
        return null;
    try {
        return fflate.unzlibSync(input);
    }
    catch (_e) {
        try {
            return fflate.inflateSync(input);
        }
        catch (_err) {
            return null;
        }
    }
};
function decodeFlate(bytes, allowHeuristics) {
    let decoded = tryDecode(bytes);
    if (!decoded && allowHeuristics) {
        for (let trim = 1; trim <= 64 && !decoded && bytes.length - trim > 8; trim++) {
            decoded = tryDecode(bytes.subarray(0, bytes.length - trim));
        }
    }
    if (!decoded) {
        for (let skip = 1; skip <= 2 && !decoded && bytes.length - skip > 8; skip++) {
            decoded = tryDecode(bytes.subarray(skip));
        }
    }
    return decoded || null;
}
self.onmessage = async (ev) => {
    const data = ev.data || {};
    const { id, type, bytes, allowHeuristics } = data;
    if (!id || type !== 'flate' || !(bytes instanceof Uint8Array)) {
        return;
    }
    try {
        const wasm = (typeof self !== 'undefined' && self.__pdfWasm) || (typeof globalThis !== 'undefined' && globalThis.__pdfWasm);
        if (wasm && typeof wasm.ready === 'function') {
            try {
                await wasm.ready();
            }
            catch (_e) { }
        }
        const readyWasm = getWasmApi();
        if (readyWasm && typeof readyWasm.decodeFlate === 'function') {
            const decoded = readyWasm.decodeFlate(bytes, !!allowHeuristics);
            self.postMessage({ id, ok: true, bytes: decoded }, [decoded.buffer]);
            return;
        }
        const decoded = decodeFlate(bytes, !!allowHeuristics);
        if (decoded) {
            self.postMessage({ id, ok: true, bytes: decoded }, [decoded.buffer]);
        }
        else {
            self.postMessage({ id, ok: false, error: 'decode failed' });
        }
    }
    catch (err) {
        self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
    }
};
