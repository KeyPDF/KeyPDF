(function(root) {
    'use strict';

    const utf8Encoder = new TextEncoder();
    const utf8Decoder = new TextDecoder();
    const state = {
        instance: null,
        memory: null,
        initPromise: null,
        initError: null
    };

    function getConfig() {
        return root.__pdfWasmConfig || {};
    }

    function getWasmUrl() {
        const cfg = getConfig();
        return cfg.wasmUrl || './dist/editor/wasm/pdf_wasm.wasm';
    }

    async function instantiateWasm() {
        const response = await fetch(getWasmUrl());
        if (!response.ok) {
            throw new Error(`Failed to load PDF WASM (${response.status})`);
        }
        let result;
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                result = await WebAssembly.instantiateStreaming(response.clone(), {});
            }
            catch (_err) {
                const bytes = await response.arrayBuffer();
                result = await WebAssembly.instantiate(bytes, {});
            }
        }
        else {
            const bytes = await response.arrayBuffer();
            result = await WebAssembly.instantiate(bytes, {});
        }
        state.instance = result.instance || result;
        state.memory = state.instance.exports.memory;
        return api;
    }

    function ready() {
        if (state.instance) {
            return Promise.resolve(api);
        }
        if (!state.initPromise) {
            state.initPromise = instantiateWasm().catch((err) => {
                state.initError = err;
                throw err;
            });
        }
        return state.initPromise;
    }

    function isReady() {
        return !!state.instance;
    }

    function getExports() {
        if (!state.instance) {
            throw new Error('PDF WASM is not ready');
        }
        return state.instance.exports;
    }

    function copyOutputBuffer(ptr, len) {
        if (!ptr || !len) {
            return new Uint8Array(0);
        }
        const view = new Uint8Array(state.memory.buffer, ptr, len);
        return new Uint8Array(view);
    }

    function getLastError() {
        if (!state.instance) {
            return state.initError ? String(state.initError.message || state.initError) : 'PDF WASM is not ready';
        }
        const wasm = getExports();
        const ptr = Number(wasm.wasm_last_error_ptr());
        const len = Number(wasm.wasm_last_error_len());
        if (!ptr || !len) {
            return state.initError ? String(state.initError.message || state.initError) : 'PDF WASM call failed';
        }
        return utf8Decoder.decode(copyOutputBuffer(ptr, len));
    }

    function allocInput(bytes) {
        const wasm = getExports();
        const ptr = Number(wasm.wasm_alloc(bytes.length));
        if (!ptr && bytes.length) {
            throw new Error('PDF WASM allocation failed');
        }
        if (bytes.length) {
            new Uint8Array(state.memory.buffer, ptr, bytes.length).set(bytes);
        }
        return { ptr, len: bytes.length };
    }

    function freeInput(ptr, len) {
        if (!ptr || !len) {
            return;
        }
        getExports().wasm_free(ptr, len);
    }

    function invokeBytes(exportName, bytes, extraArgs = []) {
        const wasm = getExports();
        const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        const { ptr, len } = allocInput(input);
        try {
            const ok = Number(wasm[exportName](ptr, len, ...extraArgs));
            if (!ok) {
                throw new Error(getLastError());
            }
            const outPtr = Number(wasm.wasm_output_ptr());
            const outLen = Number(wasm.wasm_output_len());
            return copyOutputBuffer(outPtr, outLen);
        }
        finally {
            freeInput(ptr, len);
        }
    }

    function invokeTwoInputs(exportName, text, bytes) {
        const wasm = getExports();
        const textBytes = utf8Encoder.encode(String(text || ''));
        const dataBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        const left = allocInput(textBytes);
        const right = allocInput(dataBytes);
        try {
            const ok = Number(wasm[exportName](left.ptr, left.len, right.ptr, right.len));
            if (!ok) {
                throw new Error(getLastError());
            }
            const outPtr = Number(wasm.wasm_output_ptr());
            const outLen = Number(wasm.wasm_output_len());
            return copyOutputBuffer(outPtr, outLen);
        }
        finally {
            freeInput(left.ptr, left.len);
            freeInput(right.ptr, right.len);
        }
    }

    function invokeTwoTexts(exportName, leftText, rightText) {
        const wasm = getExports();
        const leftBytes = utf8Encoder.encode(String(leftText || ''));
        const rightBytes = utf8Encoder.encode(String(rightText || ''));
        const left = allocInput(leftBytes);
        const right = allocInput(rightBytes);
        try {
            const ok = Number(wasm[exportName](left.ptr, left.len, right.ptr, right.len));
            if (!ok) {
                throw new Error(getLastError());
            }
            const outPtr = Number(wasm.wasm_output_ptr());
            const outLen = Number(wasm.wasm_output_len());
            return copyOutputBuffer(outPtr, outLen);
        }
        finally {
            freeInput(left.ptr, left.len);
            freeInput(right.ptr, right.len);
        }
    }

    function invokeTwoByteInputs(exportName, leftBytes, rightBytes, extraArgs = []) {
        const wasm = getExports();
        const left = allocInput(leftBytes instanceof Uint8Array ? leftBytes : new Uint8Array(leftBytes || 0));
        const right = allocInput(rightBytes instanceof Uint8Array ? rightBytes : new Uint8Array(rightBytes || 0));
        try {
            const ok = Number(wasm[exportName](left.ptr, left.len, right.ptr, right.len, ...extraArgs));
            if (!ok) {
                throw new Error(getLastError());
            }
            const outPtr = Number(wasm.wasm_output_ptr());
            const outLen = Number(wasm.wasm_output_len());
            return copyOutputBuffer(outPtr, outLen);
        }
        finally {
            freeInput(left.ptr, left.len);
            freeInput(right.ptr, right.len);
        }
    }

    function parseXrefRows(bytes) {
        const text = utf8Decoder.decode(bytes);
        if (!text) {
            return [];
        }
        const rows = [];
        const lines = text.split('\n');
        for (const line of lines) {
            if (!line) {
                continue;
            }
            const parts = line.split('|');
            if (parts.length !== 4) {
                continue;
            }
            rows.push({
                objNum: Number(parts[0]),
                kind: parts[1],
                field1: Number(parts[2]),
                field2: Number(parts[3])
            });
        }
        return rows;
    }

    function parseObjStreamRows(bytes) {
        const text = utf8Decoder.decode(bytes);
        if (!text) {
            return [];
        }
        const rows = [];
        const lines = text.split('\n');
        for (const line of lines) {
            if (!line) {
                continue;
            }
            const parts = line.split('|');
            if (parts.length !== 2) {
                continue;
            }
            rows.push({
                objNum: Number(parts[0]),
                offset: Number(parts[1])
            });
        }
        return rows;
    }

    function parseTokenPayload(bytes) {
        const text = utf8Decoder.decode(bytes);
        if (!text) {
            return [];
        }
        const revive = (value) => {
            if (Array.isArray(value)) {
                return value.map(revive);
            }
            if (!value || typeof value !== 'object') {
                return value;
            }
            if (value.type === 'hexstring' && Array.isArray(value.bytes)) {
                value.bytes = new Uint8Array(value.bytes);
            }
            if (value.op === 'INLINE' && Array.isArray(value.args)) {
                value.args = value.args.map((arg, idx) => idx === 0 && Array.isArray(arg) ? new Uint8Array(arg) : arg);
            } else if (Array.isArray(value.args)) {
                value.args = value.args.map(revive);
            }
            if (value.type === 'array' && Array.isArray(value.value)) {
                value.value = value.value.map(revive);
            }
            for (const key of Object.keys(value)) {
                if (key === 'bytes' || key === 'args' || key === 'value') {
                    continue;
                }
                value[key] = revive(value[key]);
            }
            if (value.type === 'dictionary' && value.value && typeof value.value === 'object' && !Array.isArray(value.value)) {
                for (const dictKey of Object.keys(value.value)) {
                    value.value[dictKey] = revive(value.value[dictKey]);
                }
            }
            return value;
        };
        return revive(JSON.parse(text));
    }

    function readU32LE(bytes, offset) {
        return (bytes[offset])
            | (bytes[offset + 1] << 8)
            | (bytes[offset + 2] << 16)
            | (bytes[offset + 3] << 24);
    }

    function readF64Array(bytes, expectedCount) {
        const minLen = (expectedCount | 0) * 8;
        if (bytes.length < minLen) {
            throw new Error('PDF WASM returned an invalid float payload');
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const out = new Array(expectedCount);
        for (let i = 0; i < expectedCount; i++) {
            out[i] = view.getFloat64(i * 8, true);
        }
        return out;
    }

    function readFloatOutput(expectedCount) {
        const wasm = getExports();
        const outPtr = Number(wasm.wasm_output_ptr());
        const outLen = Number(wasm.wasm_output_len());
        return readF64Array(copyOutputBuffer(outPtr, outLen), expectedCount);
    }

    function numberOrZero(value) {
        const num = Number(value);
        return Number.isFinite(num) ? num : 0;
    }

    function invokeFloat64Input(exportName, values, extraArgs = [], expectedCount = null) {
        const input = values instanceof Float64Array ? values : new Float64Array(Array.isArray(values) ? values : []);
        const bytes = new Uint8Array(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength));
        const result = invokeBytes(exportName, bytes, extraArgs);
        if (expectedCount == null) {
            return result;
        }
        return readF64Array(result, expectedCount);
    }

    function matrix6(values) {
        return [
            numberOrZero(values && values[0]),
            numberOrZero(values && values[1]),
            numberOrZero(values && values[2]),
            numberOrZero(values && values[3]),
            numberOrZero(values && values[4]),
            numberOrZero(values && values[5])
        ];
    }

    function components4(values) {
        return [
            numberOrZero(values && values[0]),
            numberOrZero(values && values[1]),
            numberOrZero(values && values[2]),
            numberOrZero(values && values[3])
        ];
    }

    function colorSpaceCode(space) {
        const name = String(space || 'DeviceRGB');
        if (name === 'DeviceGray') {
            return 1;
        }
        if (name === 'DeviceCMYK') {
            return 3;
        }
        return 2;
    }

    const api = {
        ready,
        isReady,
        getLastError,
        decodeFlate(bytes, allowHeuristics) {
            return invokeBytes('wasm_decode_flate', bytes, [allowHeuristics ? 1 : 0]);
        },
        decodeAsciiHex(bytes) {
            return invokeBytes('wasm_decode_ascii_hex', bytes);
        },
        decodeAscii85(bytes) {
            return invokeBytes('wasm_decode_ascii85', bytes);
        },
        decodeRunLength(bytes) {
            return invokeBytes('wasm_decode_run_length', bytes);
        },
        decodeLzw(bytes, earlyChange) {
            return invokeBytes('wasm_decode_lzw', bytes, [earlyChange ? 1 : 0]);
        },
        applyPngPredictor(bytes, columns, colors, bitsPerComponent) {
            return invokeBytes('wasm_apply_png_predictor', bytes, [
                Number(columns) || 1,
                Number(colors) || 1,
                Number(bitsPerComponent) || 8
            ]);
        },
        decodeCcitt(bytes, options = {}) {
            const opts = options || {};
            return invokeBytes('wasm_decode_ccitt', bytes, [
                Number.isFinite(Number(opts.K)) ? Number(opts.K) : 0,
                opts.EndOfLine ? 1 : 0,
                opts.EncodedByteAlign ? 1 : 0,
                Number(opts.Columns) || 1728,
                Number(opts.Rows) || 0,
                opts.EndOfBlock === false ? 0 : 1,
                opts.BlackIs1 ? 1 : 0
            ]);
        },
        decodeJpegRaw(bytes) {
            const result = invokeBytes('wasm_decode_jpeg_raw', bytes);
            const wasm = getExports();
            const adobeTransform = Number(wasm.wasm_jpeg_adobe_transform());
            return {
                width: Number(wasm.wasm_jpeg_width()),
                height: Number(wasm.wasm_jpeg_height()),
                components: Number(wasm.wasm_jpeg_components()),
                data: result,
                adobe: adobeTransform >= 0 ? { transformCode: adobeTransform } : null
            };
        },
        extractDictAndStreamBounds(bytes) {
            const result = invokeBytes('wasm_extract_dict_and_stream_bounds', bytes);
            if (result.length < 16) {
                throw new Error('PDF WASM returned an invalid stream-boundary payload');
            }
            const dictStart = readU32LE(result, 0);
            const dictEnd = readU32LE(result, 4);
            const streamStart = readU32LE(result, 8);
            const streamEnd = readU32LE(result, 12);
            const dictBytes = result.subarray(16);
            const invalid = 0xFFFFFFFF;
            return {
                dictStart: dictStart === invalid ? -1 : dictStart,
                dictEnd: dictEnd === invalid ? -1 : dictEnd,
                streamStart: streamStart === invalid ? -1 : streamStart,
                streamEnd: streamEnd === invalid ? -1 : streamEnd,
                dictStr: dictBytes.length ? new TextDecoder('latin1').decode(dictBytes) : null
            };
        },
        parseObjStreamHeader(bytes, first, count) {
            const result = invokeBytes('wasm_parse_obj_stream_header', bytes, [
                Number(first) || 0,
                Number(count) || 0
            ]);
            return parseObjStreamRows(result);
        },
        parseTraditionalXref(text) {
            const result = invokeBytes('wasm_parse_traditional_xref', utf8Encoder.encode(String(text || '')));
            return parseXrefRows(result);
        },
        parseXrefStream(dictText, decodedBytes) {
            const result = invokeTwoInputs('wasm_parse_xref_stream', dictText, decodedBytes);
            return parseXrefRows(result);
        },
        tryDecryptWithPassword(dictText, password) {
            const result = invokeTwoTexts('wasm_try_decrypt_with_password', dictText, password);
            if (!result.length) {
                return null;
            }
            if (result[0] === 0) {
                return null;
            }
            return result.subarray(1);
        },
        decryptStream(bytes, keyBytes, objNum, genNum) {
            return invokeTwoByteInputs('wasm_decrypt_stream', bytes, keyBytes, [
                Number(objNum) || 0,
                Number(genNum) || 0
            ]);
        },
        decryptString(bytes, keyBytes, objNum, genNum) {
            return invokeTwoByteInputs('wasm_decrypt_string', bytes, keyBytes, [
                Number(objNum) || 0,
                Number(genNum) || 0
            ]);
        },
        tokenizePdf(bytes, allowInlineImages) {
            const input = bytes instanceof Uint8Array ? bytes : utf8Encoder.encode(String(bytes || ''));
            const result = invokeBytes('wasm_tokenize_pdf', input, [allowInlineImages ? 1 : 0]);
            return parseTokenPayload(result);
        },
        buildSimpleWidthTable(widths, firstChar, missingWidth, defaultWidth) {
            const values = widths instanceof Float64Array ? widths : new Float64Array(Array.isArray(widths) ? widths : []);
            return invokeFloat64Input(
                'wasm_build_simple_width_table',
                values,
                [
                    Number(firstChar) || 0,
                    Number.isFinite(Number(missingWidth)) ? Number(missingWidth) : 0,
                    Number.isFinite(Number(defaultWidth)) ? Number(defaultWidth) : 0
                ],
                256
            );
        },
        expandBitmapToRgba(bytes, width, height, blackIs1, invert) {
            return invokeBytes('wasm_expand_bitmap_to_rgba', bytes, [
                Number(width) || 0,
                Number(height) || 0,
                blackIs1 ? 1 : 0,
                invert ? 1 : 0
            ]);
        },
        buildRgbaFromSamples(bytes, width, height, components, bitsPerComponent, space) {
            return invokeBytes('wasm_build_rgba_from_samples', bytes, [
                Number(width) || 0,
                Number(height) || 0,
                Number(components) || 0,
                Number(bitsPerComponent) || 8,
                colorSpaceCode(space)
            ]);
        },
        multiplyMatrix(left, right) {
            const wasm = getExports();
            const m1 = matrix6(left);
            const m2 = matrix6(right);
            const ok = Number(wasm.wasm_multiply_matrix(
                m1[0], m1[1], m1[2], m1[3], m1[4], m1[5],
                m2[0], m2[1], m2[2], m2[3], m2[4], m2[5]
            ));
            if (!ok) {
                throw new Error(getLastError());
            }
            return readFloatOutput(6);
        },
        transformPoint(x, y, matrix) {
            const wasm = getExports();
            const m = matrix6(matrix);
            const ok = Number(wasm.wasm_transform_point(
                numberOrZero(x),
                numberOrZero(y),
                m[0], m[1], m[2], m[3], m[4], m[5]
            ));
            if (!ok) {
                throw new Error(getLastError());
            }
            return readFloatOutput(2);
        },
        pdfCtmToCss(matrix, pageHeight) {
            const wasm = getExports();
            const m = matrix6(matrix);
            const ok = Number(wasm.wasm_pdf_ctm_to_css(
                m[0], m[1], m[2], m[3], m[4], m[5], numberOrZero(pageHeight)
            ));
            if (!ok) {
                throw new Error(getLastError());
            }
            return readFloatOutput(6);
        },
        pdfImageCtmToCss(matrix, pageHeight) {
            const wasm = getExports();
            const m = matrix6(matrix);
            const ok = Number(wasm.wasm_pdf_image_ctm_to_css(
                m[0], m[1], m[2], m[3], m[4], m[5], numberOrZero(pageHeight)
            ));
            if (!ok) {
                throw new Error(getLastError());
            }
            return readFloatOutput(6);
        },
        cmykToRgb(c, m, y, k) {
            const wasm = getExports();
            const ok = Number(wasm.wasm_cmyk_to_rgb(
                numberOrZero(c),
                numberOrZero(m),
                numberOrZero(y),
                numberOrZero(k)
            ));
            if (!ok) {
                throw new Error(getLastError());
            }
            return readFloatOutput(3);
        },
        componentsToRgb(components, space) {
            const wasm = getExports();
            const c = components4(components);
            const ok = Number(wasm.wasm_components_to_rgb(
                c[0], c[1], c[2], c[3], colorSpaceCode(space)
            ));
            if (!ok) {
                throw new Error(getLastError());
            }
            return readFloatOutput(3);
        }
    };

    root.__pdfWasm = api;
    ready().catch(() => {});
})(typeof globalThis !== 'undefined' ? globalThis : self);
