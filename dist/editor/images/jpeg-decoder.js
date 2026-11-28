// Fast JPEG Decoder for CMYK/YCCK support
// Optimized baseline DCT-based JPEG decoding with integer IDCT

(function() {
    'use strict';

    // JPEG Markers
    const MARKERS = {
        SOI: 0xFFD8, SOF0: 0xFFC0, SOF2: 0xFFC2, DHT: 0xFFC4,
        DQT: 0xFFDB, DRI: 0xFFDD, SOS: 0xFFDA, RST0: 0xFFD0,
        RST7: 0xFFD7, APP0: 0xFFE0, APP14: 0xFFEE, COM: 0xFFFE, EOI: 0xFFD9
    };

    // Zigzag ordering for 8x8 DCT blocks
    const ZIGZAG = new Uint8Array([
        0,  1,  8, 16,  9,  2,  3, 10, 17, 24, 32, 25, 18, 11,  4,  5,
        12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13,  6,  7, 14, 21, 28,
        35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
        58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
    ]);

    // Constants for integer IDCT (matches jpeg-js / libjpeg scaling)
    const IDCT_C1 = 4017;
    const IDCT_C2 = 799;
    const IDCT_C3 = 3406;
    const IDCT_C4 = 2276;
    const IDCT_C5 = 1567;
    const IDCT_C6 = 3784;
    const IDCT_C7 = 5793;
    const IDCT_C8 = 2896;

    function getPdfWasmJpeg() {
        const root = typeof globalThis !== 'undefined'
            ? globalThis
            : (typeof window !== 'undefined' ? window : null);
        const wasm = root && root.__pdfWasm;
        if (!wasm || typeof wasm.isReady !== 'function' || !wasm.isReady() || typeof wasm.decodeJpegRaw !== 'function') {
            return null;
        }
        return wasm;
    }

    class JPEGDecoder {
        constructor() {
            this.width = 0;
            this.height = 0;
            this.components = [];
            this.quantTables = [];
            this.huffmanDC = [];
            this.huffmanAC = [];
            this.restartInterval = 0;
            this.adobe = null;
            this._idctTemp = new Int32Array(64);
        }

        decode(data) {
            const wasm = getPdfWasmJpeg();
            if (wasm) {
                const decoded = wasm.decodeJpegRaw(data);
                this.width = decoded.width || 0;
                this.height = decoded.height || 0;
                this.adobe = decoded.adobe || null;
                return decoded;
            }

            this.data = new Uint8Array(data);
            this.offset = 0;

            if (this.readUint16() !== MARKERS.SOI) {
                throw new Error('Not a valid JPEG file');
            }

            while (this.offset < this.data.length) {
                const marker = this.readMarker();
                if (marker === MARKERS.EOI) break;

                switch (marker) {
                    case MARKERS.SOF0: this.parseSOF(); break;
                    case MARKERS.DHT: this.parseDHT(); break;
                    case MARKERS.DQT: this.parseDQT(); break;
                    case MARKERS.DRI: this.parseDRI(); break;
                    case MARKERS.SOS:
                        this.parseSOS();
                        return this.buildOutput();
                    case MARKERS.APP14: this.parseAPP14(); break;
                    default:
                        if (marker >= 0xFFC0 && marker <= 0xFFCF && marker !== 0xFFC4 && marker !== 0xFFC8) {
                            throw new Error('Unsupported JPEG type');
                        }
                        this.skipSegment();
                }
            }
            throw new Error('No image data found');
        }

        decodeToRGB(data, options = {}) {
            const decoded = this.decode(data);
            if (!decoded || !decoded.data) {
                throw new Error('JPEG decode failed');
            }

            const { width, height, components } = decoded;
            const input = decoded.data;
            const out = new Uint8Array(width * height * 3);

            if (components === 3) {
                // Most 3-component JPEGs are YCbCr; allow override to treat as RGB.
                const treatAsRGB = !!options.forceRGB;
                if (treatAsRGB) {
                    for (let i = 0, p = 0; i < input.length; i += 3, p += 3) {
                        out[p] = input[i];
                        out[p + 1] = input[i + 1];
                        out[p + 2] = input[i + 2];
                    }
                    return { width, height, data: out, components: 3 };
                }
                for (let i = 0, p = 0; i < input.length; i += 3, p += 3) {
                    const y = input[i];
                    const cb = input[i + 1] - 128;
                    const cr = input[i + 2] - 128;
                    let r = y + 1.402 * cr;
                    let g = y - 0.344136 * cb - 0.714136 * cr;
                    let b = y + 1.772 * cb;
                    out[p] = this._clampByte(r);
                    out[p + 1] = this._clampByte(g);
                    out[p + 2] = this._clampByte(b);
                }
                return { width, height, data: out, components: 3 };
            }

            if (components === 4) {
                const transform = (decoded.adobe && typeof decoded.adobe.transformCode === 'number')
                    ? decoded.adobe.transformCode
                    : null;
                const assumeYCCK = (options.colorSpace === 'YCCK') || transform === 2;
                const assumeCMYK = (options.colorSpace === 'CMYK') || transform === 0 || transform === null;
                const shouldInvert = Array.isArray(options.decode) && options.decode.length >= 2 && options.decode[0] > options.decode[1];

                if (assumeYCCK) {
                    const invertK = (typeof options.invertK === 'boolean')
                        ? options.invertK
                        : this._shouldInvertK(input, components);
                    for (let i = 0, p = 0; i < input.length; i += 4, p += 3) {
                        const y = input[i];
                        const cb = input[i + 1] - 128;
                        const cr = input[i + 2] - 128;
                        const k = invertK ? (255 - input[i + 3]) : input[i + 3];

                        let cInv = y + 1.402 * cr;
                        let mInv = y - 0.344136 * cb - 0.714136 * cr;
                        let yInv = y + 1.772 * cb;

                        cInv = this._clampByte(cInv);
                        mInv = this._clampByte(mInv);
                        yInv = this._clampByte(yInv);

                        const c = 255 - cInv;
                        const m = 255 - mInv;
                        const yy = 255 - yInv;

                        const r = (1 - c / 255) * (1 - k / 255);
                        const g = (1 - m / 255) * (1 - k / 255);
                        const b = (1 - yy / 255) * (1 - k / 255);

                        out[p] = this._clampByte(r * 255);
                        out[p + 1] = this._clampByte(g * 255);
                        out[p + 2] = this._clampByte(b * 255);
                    }
                    return { width, height, data: out, components: 3 };
                }

                if (assumeCMYK) {
                    for (let i = 0, p = 0; i < input.length; i += 4, p += 3) {
                        let c = input[i] / 255;
                        let m = input[i + 1] / 255;
                        let y = input[i + 2] / 255;
                        let k = input[i + 3] / 255;
                        if (shouldInvert) {
                            c = 1 - c;
                            m = 1 - m;
                            y = 1 - y;
                            k = 1 - k;
                        }
                        const r = (1 - c) * (1 - k);
                        const g = (1 - m) * (1 - k);
                        const b = (1 - y) * (1 - k);
                        out[p] = this._clampByte(r * 255);
                        out[p + 1] = this._clampByte(g * 255);
                        out[p + 2] = this._clampByte(b * 255);
                    }
                    return { width, height, data: out, components: 3 };
                }
            }

            // Fallback: best-effort copy with clamping.
            const step = components || 3;
            for (let i = 0, p = 0; i < input.length; i += step, p += 3) {
                out[p] = input[i] || 0;
                out[p + 1] = input[i + 1] || 0;
                out[p + 2] = input[i + 2] || 0;
            }
            return { width, height, data: out, components: 3 };
        }

        readUint8() {
            return this.data[this.offset++];
        }

        readUint16() {
            const val = (this.data[this.offset] << 8) | this.data[this.offset + 1];
            this.offset += 2;
            return val;
        }

        readMarker() {
            let byte = this.readUint8();
            while (byte !== 0xFF) byte = this.readUint8();
            while (byte === 0xFF) byte = this.readUint8();
            return 0xFF00 | byte;
        }

        skipSegment() {
            const length = this.readUint16();
            this.offset += length - 2;
        }

        parseSOF() {
            const length = this.readUint16();
            const precision = this.readUint8();
            this.height = this.readUint16();
            this.width = this.readUint16();
            const numComponents = this.readUint8();

            this.components = [];
            let maxH = 0, maxV = 0;

            for (let i = 0; i < numComponents; i++) {
                const id = this.readUint8();
                const sampling = this.readUint8();
                const h = sampling >> 4;
                const v = sampling & 0x0F;
                const qtId = this.readUint8();

                this.components.push({
                    id, h, v, qtId,
                    blocks: [],
                    blocksPerLine: 0,
                    blocksPerColumn: 0
                });

                if (h > maxH) maxH = h;
                if (v > maxV) maxV = v;
            }

            // Calculate MCU dimensions
            this.mcuWidth = maxH * 8;
            this.mcuHeight = maxV * 8;
            this.mcusPerLine = Math.ceil(this.width / this.mcuWidth);
            this.mcusPerColumn = Math.ceil(this.height / this.mcuHeight);

            for (const comp of this.components) {
                // Allocate blocks based on MCU grid to avoid edge under-allocation.
                comp.blocksPerLine = this.mcusPerLine * comp.h;
                comp.blocksPerColumn = this.mcusPerColumn * comp.v;
                const totalBlocks = comp.blocksPerLine * comp.blocksPerColumn;
                comp.blocks = new Array(totalBlocks);
                for (let i = 0; i < totalBlocks; i++) {
                    comp.blocks[i] = new Int32Array(64);
                }
            }
        }

        parseDQT() {
            let length = this.readUint16() - 2;
            while (length > 0) {
                const info = this.readUint8();
                const tableId = info & 0x0F;
                const precision = info >> 4;

                const table = new Uint16Array(64);
                for (let i = 0; i < 64; i++) {
                    table[ZIGZAG[i]] = precision ? this.readUint16() : this.readUint8();
                }
                this.quantTables[tableId] = table;

                length -= 65 + (precision ? 64 : 0);
            }
        }

        parseDHT() {
            let length = this.readUint16() - 2;
            while (length > 0) {
                const info = this.readUint8();
                const tableId = info & 0x0F;
                const tableClass = info >> 4;

                const codeLengths = new Uint8Array(16);
                let totalSymbols = 0;
                for (let i = 0; i < 16; i++) {
                    codeLengths[i] = this.readUint8();
                    totalSymbols += codeLengths[i];
                }

                const symbols = new Uint8Array(totalSymbols);
                for (let i = 0; i < totalSymbols; i++) {
                    symbols[i] = this.readUint8();
                }

                const table = this.buildFastHuffmanTable(codeLengths, symbols);

                if (tableClass === 0) {
                    this.huffmanDC[tableId] = table;
                } else {
                    this.huffmanAC[tableId] = table;
                }

                length -= 17 + totalSymbols;
            }
        }

        // Fast Huffman table with lookup table for common codes
        buildFastHuffmanTable(codeLengths, symbols) {
            const maxCode = new Int32Array(16);
            const minCode = new Int32Array(16);
            const valPtr = new Int32Array(16);

            // Build lookup table for codes up to 8 bits
            const lookup = new Int16Array(256);
            lookup.fill(-1);

            let code = 0;
            let symbolIndex = 0;

            for (let i = 0; i < 16; i++) {
                if (codeLengths[i] === 0) {
                    maxCode[i] = -1;
                } else {
                    valPtr[i] = symbolIndex;
                    minCode[i] = code;

                    // Fill lookup table for codes <= 8 bits
                    if (i < 8) {
                        const shift = 8 - i - 1;
                        for (let j = 0; j < codeLengths[i]; j++) {
                            const val = symbols[symbolIndex + j];
                            const baseCode = (code + j) << shift;
                            const range = 1 << shift;
                            for (let k = 0; k < range; k++) {
                                lookup[baseCode + k] = (i << 8) | val;
                            }
                        }
                    }

                    symbolIndex += codeLengths[i];
                    code += codeLengths[i];
                    maxCode[i] = code - 1;
                }
                code <<= 1;
            }

            return { maxCode, minCode, valPtr, symbols, lookup };
        }

        parseDRI() {
            this.readUint16(); // length
            this.restartInterval = this.readUint16();
        }

        parseAPP14() {
            const length = this.readUint16();
            const startOffset = this.offset;

            const id = String.fromCharCode(...Array.from(this.data.slice(this.offset, this.offset + 5)));
            if (id === 'Adobe') {
                this.offset += 5;
                const version = this.readUint16();
                const flags0 = this.readUint16();
                const flags1 = this.readUint16();
                const transformCode = this.readUint8();
                this.adobe = { version, flags0, flags1, transformCode };
            }

            this.offset = startOffset + length - 2;
        }

        parseSOS() {
            const length = this.readUint16();
            const numComponents = this.readUint8();

            const componentData = [];
            for (let i = 0; i < numComponents; i++) {
                const id = this.readUint8();
                const tables = this.readUint8();
                const comp = this.components.find(c => c.id === id);
                if (comp) {
                    comp.dcTableId = tables >> 4;
                    comp.acTableId = tables & 0x0F;
                    componentData.push(comp);
                }
            }

            this.readUint8(); // Ss
            this.readUint8(); // Se
            this.readUint8(); // Ah/Al

            this.decodeScan(componentData);
        }

        decodeScan(components) {
            this.bitBuffer = 0;
            this.bitCount = 0;

            const dcPrev = new Int32Array(components.length);
            const totalMCUs = this.mcusPerLine * this.mcusPerColumn;

            for (let mcu = 0; mcu < totalMCUs; mcu++) {
                // Restart interval check
                if (this.restartInterval && mcu > 0 && mcu % this.restartInterval === 0) {
                    this.bitBuffer = 0;
                    this.bitCount = 0;
                    dcPrev.fill(0);

                    // Skip restart marker
                    const marker = this.readMarker();
                    if (marker < MARKERS.RST0 || marker > MARKERS.RST7) {
                        this.offset -= 2;
                    }
                }

                const mcuRow = Math.floor(mcu / this.mcusPerLine);
                const mcuCol = mcu % this.mcusPerLine;

                for (let i = 0; i < components.length; i++) {
                    const comp = components[i];
                    const dcTable = this.huffmanDC[comp.dcTableId];
                    const acTable = this.huffmanAC[comp.acTableId];
                    const qt = this.quantTables[comp.qtId];

                    for (let v = 0; v < comp.v; v++) {
                        for (let h = 0; h < comp.h; h++) {
                            const blockRow = mcuRow * comp.v + v;
                            const blockCol = mcuCol * comp.h + h;
                            const blockIndex = blockRow * comp.blocksPerLine + blockCol;

                            if (blockIndex < comp.blocks.length) {
                                this.decodeBlock(comp.blocks[blockIndex], dcTable, acTable, qt, dcPrev, i);
                            }
                        }
                    }
                }
            }
        }

        decodeBlock(block, dcTable, acTable, qt, dcPrev, compIndex) {
            block.fill(0);

            // Decode DC coefficient
            const dcCode = this.decodeHuffman(dcTable);
            const dcDiff = dcCode ? this.receiveBits(dcCode) : 0;
            dcPrev[compIndex] += dcDiff;
            block[0] = dcPrev[compIndex];

            // Decode AC coefficients
            let k = 1;
            while (k < 64) {
                const acCode = this.decodeHuffman(acTable);
                if (acCode === 0) break; // EOB

                const r = acCode >> 4;
                const s = acCode & 0x0F;

                if (s === 0) {
                    if (r !== 15) break; // EOB
                    k += 16;
                } else {
                    k += r;
                    if (k < 64) {
                        const zzIndex = ZIGZAG[k];
                        block[zzIndex] = this.receiveBits(s);
                        k++;
                    }
                }
            }

            this.fastIDCT(block, qt);
        }

        // Optimized Huffman decoding with lookup table
        decodeHuffman(table) {
            // Fast path: lookup table for codes <= 8 bits
            this.ensureBits(8);
            const peek = (this.bitBuffer >> (this.bitCount - 8)) & 0xFF;
            const lookupVal = table.lookup[peek];

            if (lookupVal >= 0) {
                const len = lookupVal >> 8;
                const val = lookupVal & 0xFF;
                this.bitCount -= len + 1;
                return val;
            }

            // Slow path: decode longer codes
            for (let i = 0; i < 16; i++) {
                this.ensureBits(i + 1);
                const code = (this.bitBuffer >> (this.bitCount - i - 1)) & ((1 << (i + 1)) - 1);

                if (code <= table.maxCode[i] && table.maxCode[i] >= 0) {
                    this.bitCount -= i + 1;
                    const index = table.valPtr[i] + code - table.minCode[i];
                    return table.symbols[index];
                }
            }

            throw new Error('Invalid Huffman code');
        }

        ensureBits(n) {
            while (this.bitCount < n) {
                let byte = this.readUint8();
                if (byte === 0xFF) {
                    const nextByte = this.readUint8();
                    if (nextByte !== 0x00) {
                        this.offset -= 2;
                        byte = 0;
                    }
                }
                this.bitBuffer = (this.bitBuffer << 8) | byte;
                this.bitCount += 8;
            }
        }

        receiveBits(n) {
            this.ensureBits(n);
            const val = (this.bitBuffer >> (this.bitCount - n)) & ((1 << n) - 1);
            this.bitCount -= n;

            if (val < (1 << (n - 1))) {
                return val - (1 << n) + 1;
            }
            return val;
        }

        // Integer IDCT (jpeg-js/libjpeg style) with dequantization
        fastIDCT(block, qt) {
            const tmp = this._idctTemp;

            // Dequantize into temp buffer
            for (let k = 0; k < 64; k++) {
                tmp[k] = block[k] * qt[k];
            }

            // 1D IDCT on rows
            for (let k = 0; k < 8; k++) {
                const p = 8 * k;
                if (tmp[p + 1] !== 0 || tmp[p + 2] !== 0 || tmp[p + 3] !== 0 ||
                    tmp[p + 4] !== 0 || tmp[p + 5] !== 0 || tmp[p + 6] !== 0 || tmp[p + 7] !== 0) {
                    let u = (IDCT_C7 * tmp[p] + 128) >> 8;
                    let m = (IDCT_C7 * tmp[p + 4] + 128) >> 8;
                    let d = tmp[p + 2];
                    let q = tmp[p + 6];
                    let v = (IDCT_C8 * (tmp[p + 1] - tmp[p + 7]) + 128) >> 8;
                    let g = (IDCT_C8 * (tmp[p + 1] + tmp[p + 7]) + 128) >> 8;
                    let w = tmp[p + 3] << 4;
                    let b = tmp[p + 5] << 4;

                    let y = (u - m + 1) >> 1;
                    u = (u + m + 1) >> 1;
                    m = y;

                    y = (d * IDCT_C6 + q * IDCT_C5 + 128) >> 8;
                    d = (d * IDCT_C5 - q * IDCT_C6 + 128) >> 8;
                    q = y;

                    y = (v - b + 1) >> 1;
                    v = (v + b + 1) >> 1;
                    b = y;

                    y = (g + w + 1) >> 1;
                    w = (g - w + 1) >> 1;
                    g = y;

                    y = (u - q + 1) >> 1;
                    u = (u + q + 1) >> 1;
                    q = y;

                    y = (m - d + 1) >> 1;
                    m = (m + d + 1) >> 1;
                    d = y;

                    y = (v * IDCT_C4 + g * IDCT_C3 + 2048) >> 12;
                    v = (v * IDCT_C3 - g * IDCT_C4 + 2048) >> 12;
                    g = y;

                    y = (w * IDCT_C2 + b * IDCT_C1 + 2048) >> 12;
                    w = (w * IDCT_C1 - b * IDCT_C2 + 2048) >> 12;
                    b = y;

                    tmp[p] = u + g;
                    tmp[p + 7] = u - g;
                    tmp[p + 1] = m + b;
                    tmp[p + 6] = m - b;
                    tmp[p + 2] = d + w;
                    tmp[p + 5] = d - w;
                    tmp[p + 3] = q + v;
                    tmp[p + 4] = q - v;
                } else {
                    const y = (IDCT_C7 * tmp[p] + 512) >> 10;
                    tmp[p] = y;
                    tmp[p + 1] = y;
                    tmp[p + 2] = y;
                    tmp[p + 3] = y;
                    tmp[p + 4] = y;
                    tmp[p + 5] = y;
                    tmp[p + 6] = y;
                    tmp[p + 7] = y;
                }
            }

            // 1D IDCT on columns
            for (let k = 0; k < 8; k++) {
                if (tmp[k + 8] !== 0 || tmp[k + 16] !== 0 || tmp[k + 24] !== 0 ||
                    tmp[k + 32] !== 0 || tmp[k + 40] !== 0 || tmp[k + 48] !== 0 || tmp[k + 56] !== 0) {
                    let u = (IDCT_C7 * tmp[k] + 2048) >> 12;
                    let m = (IDCT_C7 * tmp[k + 32] + 2048) >> 12;
                    let d = tmp[k + 16];
                    let q = tmp[k + 48];
                    let v = (IDCT_C8 * (tmp[k + 8] - tmp[k + 56]) + 2048) >> 12;
                    let g = (IDCT_C8 * (tmp[k + 8] + tmp[k + 56]) + 2048) >> 12;
                    let w = tmp[k + 24];
                    let b = tmp[k + 40];

                    let y = (u - m + 1) >> 1;
                    u = (u + m + 1) >> 1;
                    m = y;

                    y = (d * IDCT_C6 + q * IDCT_C5 + 2048) >> 12;
                    d = (d * IDCT_C5 - q * IDCT_C6 + 2048) >> 12;
                    q = y;

                    y = (v - b + 1) >> 1;
                    v = (v + b + 1) >> 1;
                    b = y;

                    y = (g + w + 1) >> 1;
                    w = (g - w + 1) >> 1;
                    g = y;

                    y = (u - q + 1) >> 1;
                    u = (u + q + 1) >> 1;
                    q = y;

                    y = (m - d + 1) >> 1;
                    m = (m + d + 1) >> 1;
                    d = y;

                    y = (v * IDCT_C4 + g * IDCT_C3 + 2048) >> 12;
                    v = (v * IDCT_C3 - g * IDCT_C4 + 2048) >> 12;
                    g = y;

                    y = (w * IDCT_C2 + b * IDCT_C1 + 2048) >> 12;
                    w = (w * IDCT_C1 - b * IDCT_C2 + 2048) >> 12;
                    b = y;

                    tmp[k] = u + g;
                    tmp[k + 56] = u - g;
                    tmp[k + 8] = m + b;
                    tmp[k + 48] = m - b;
                    tmp[k + 16] = d + w;
                    tmp[k + 40] = d - w;
                    tmp[k + 24] = q + v;
                    tmp[k + 32] = q - v;
                } else {
                    const y = (IDCT_C7 * tmp[k] + 8192) >> 14;
                    tmp[k] = y;
                    tmp[k + 8] = y;
                    tmp[k + 16] = y;
                    tmp[k + 24] = y;
                    tmp[k + 32] = y;
                    tmp[k + 40] = y;
                    tmp[k + 48] = y;
                    tmp[k + 56] = y;
                }
            }

            // Final scaling and clamp
            for (let k = 0; k < 64; k++) {
                const val = 128 + ((tmp[k] + 8) >> 4);
                block[k] = val < 0 ? 0 : val > 255 ? 255 : val;
            }
        }

        buildOutput() {
            const numComponents = this.components.length;
            const data = new Uint8Array(this.width * this.height * numComponents);

            // Check if all components have same sampling (1:1)
            const maxH = Math.max(...this.components.map(c => c.h));
            const maxV = Math.max(...this.components.map(c => c.v));
            const allSame = this.components.every(c => c.h === maxH && c.v === maxV);

            if (allSame && maxH === 1 && maxV === 1) {
                // Fast path: 1:1 sampling (no chroma subsampling)
                for (let y = 0; y < this.height; y++) {
                    const blockY = Math.floor(y / 8);
                    const by = y % 8;

                    for (let x = 0; x < this.width; x++) {
                        const offset = (y * this.width + x) * numComponents;
                        const blockX = Math.floor(x / 8);
                        const bx = x % 8;

                        for (let i = 0; i < numComponents; i++) {
                            const comp = this.components[i];
                            const blockIndex = blockY * comp.blocksPerLine + blockX;
                            if (blockIndex < comp.blocks.length) {
                                const blockOffset = by * 8 + bx;
                                data[offset + i] = comp.blocks[blockIndex][blockOffset];
                            } else {
                                data[offset + i] = 128; // Gray fallback
                            }
                        }
                    }
                }
            } else {
                // Resampling path for subsampled images
                const compInfo = this.components.map(comp => ({
                    comp,
                    sampleWidth: comp.blocksPerLine * 8,
                    sampleHeight: comp.blocksPerColumn * 8,
                    scaleX: (comp.blocksPerLine * 8) / this.width,
                    scaleY: (comp.blocksPerColumn * 8) / this.height
                }));

                const sampleAt = (info, sx, sy) => {
                    const compWidth = info.sampleWidth;
                    const compHeight = info.sampleHeight;
                    let x = sx;
                    let y = sy;
                    if (x < 0) x = 0;
                    if (y < 0) y = 0;
                    if (x > compWidth - 1) x = compWidth - 1;
                    if (y > compHeight - 1) y = compHeight - 1;

                    const ix = x | 0;
                    const iy = y | 0;
                    const blockX = ix >> 3;
                    const blockY = iy >> 3;
                    const bx = ix & 7;
                    const by = iy & 7;
                    const blockIndex = blockY * info.comp.blocksPerLine + blockX;
                    const block = info.comp.blocks[blockIndex];
                    if (!block) return 128;
                    return block[by * 8 + bx];
                };

                for (let y = 0; y < this.height; y++) {
                    for (let x = 0; x < this.width; x++) {
                        const offset = (y * this.width + x) * numComponents;

                        for (let i = 0; i < numComponents; i++) {
                            const info = compInfo[i];
                            const sx = (x + 0.5) * info.scaleX - 0.5;
                            const sy = (y + 0.5) * info.scaleY - 0.5;

                            const x0 = Math.floor(sx);
                            const y0 = Math.floor(sy);
                            const x1 = x0 + 1;
                            const y1 = y0 + 1;

                            const dx = sx - x0;
                            const dy = sy - y0;

                            const s00 = sampleAt(info, x0, y0);
                            const s10 = sampleAt(info, x1, y0);
                            const s01 = sampleAt(info, x0, y1);
                            const s11 = sampleAt(info, x1, y1);

                            const s0 = s00 + (s10 - s00) * dx;
                            const s1 = s01 + (s11 - s01) * dx;
                            const sample = s0 + (s1 - s0) * dy;
                            data[offset + i] = sample < 0 ? 0 : sample > 255 ? 255 : sample | 0;
                        }
                    }
                }
            }

            return {
                width: this.width,
                height: this.height,
                data,
                components: numComponents,
                adobe: this.adobe
            };
        }

        _clampByte(val) {
            return val < 0 ? 0 : val > 255 ? 255 : val | 0;
        }

        _shouldInvertK(data, components) {
            const pixels = data.length / components;
            const sampleStep = Math.max(1, Math.floor(pixels / 10000));
            let sum = 0;
            let count = 0;
            for (let i = components - 1; i < data.length; i += components * sampleStep) {
                sum += data[i];
                count++;
            }
            const avg = count ? (sum / count) : 0;
            return avg > 127;
        }
    }

    // Export to global scope
    if (typeof window !== 'undefined') {
        window.JPEGDecoder = JPEGDecoder;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = JPEGDecoder;
    }
})();
