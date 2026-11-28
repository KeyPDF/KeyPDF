"use strict";
(function () {
function setupFontPreview(deps = {}) {
    const scope = (typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
    const mainTables = (scope && scope.__PDF_MAIN_TABLES) || {};
    const latin1ToUint8 = deps.latin1ToUint8 || (scope && scope.latin1ToUint8);
    const parseCharString = deps.parseCharString || (scope && scope.parseCFFCharString);
    const parseCFFFont = deps.parseCFFFont || (scope && scope.parseCFFFont);
    const TYPE1_CHAR_NAME_MAP = deps.TYPE1_CHAR_NAME_MAP || mainTables.TYPE1_CHAR_NAME_MAP || {};
    const encodeLatin1 = latin1ToUint8 || function (str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++)
            out[i] = str.charCodeAt(i) & 255;
        return out;
    };
    const overlay = document.createElement('div');
    overlay.id = 'pdfFontPreviewOverlay';
    overlay.style.position = 'fixed';
    overlay.style.inset = '0';
    overlay.style.background = 'rgba(8, 15, 30, 0.85)';
    overlay.style.display = 'none';
    overlay.style.alignItems = 'center';
    overlay.style.justifyContent = 'center';
    overlay.style.zIndex = '99999';
    document.body.appendChild(overlay);
    const panel = document.createElement('div');
    panel.style.background = '#0f172a';
    panel.style.color = '#e2e8f0';
    panel.style.padding = '20px';
    panel.style.borderRadius = '16px';
    panel.style.boxShadow = '0 30px 90px rgba(15, 23, 42, 0.65)';
    panel.style.width = 'min(92vw, 980px)';
    panel.style.maxHeight = '92vh';
    panel.style.display = 'flex';
    panel.style.flexDirection = 'column';
    panel.style.gap = '12px';
    panel.style.overflow = 'hidden';
    overlay.appendChild(panel);
    const headerRow = document.createElement('div');
    headerRow.style.display = 'flex';
    headerRow.style.alignItems = 'center';
    headerRow.style.justifyContent = 'space-between';
    panel.appendChild(headerRow);
    const titleEl = document.createElement('h2');
    titleEl.textContent = 'Font Preview';
    titleEl.style.margin = '0';
    titleEl.style.fontSize = '1.1rem';
    headerRow.appendChild(titleEl);
    const downloadBtn = document.createElement('button');
    downloadBtn.textContent = 'Download Font';
    downloadBtn.style.background = '#1d4ed8';
    downloadBtn.style.color = '#e0f2fe';
    downloadBtn.style.border = '1px solid #1e3a8a';
    downloadBtn.style.borderRadius = '8px';
    downloadBtn.style.padding = '6px 12px';
    downloadBtn.style.marginRight = '8px';
    downloadBtn.style.cursor = 'pointer';
    downloadBtn.disabled = true;
    headerRow.appendChild(downloadBtn);
    const closeBtn = document.createElement('button');
    closeBtn.textContent = 'Close';
    closeBtn.style.background = '#1f2937';
    closeBtn.style.color = '#cbd5f5';
    closeBtn.style.border = '1px solid #334155';
    closeBtn.style.borderRadius = '8px';
    closeBtn.style.padding = '6px 12px';
    closeBtn.style.cursor = 'pointer';
    closeBtn.addEventListener('click', () => hide());
    headerRow.appendChild(closeBtn);
    const metaEl = document.createElement('div');
    metaEl.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    metaEl.style.fontSize = '0.85rem';
    metaEl.style.background = '#111c30';
    metaEl.style.border = '1px solid #1f2a44';
    metaEl.style.borderRadius = '10px';
    metaEl.style.padding = '10px 12px';
    metaEl.textContent = 'Select a font with embedded TrueType data to preview.';
    panel.appendChild(metaEl);
    const controls = document.createElement('div');
    controls.style.display = 'grid';
    controls.style.gridTemplateColumns = 'repeat(auto-fit, minmax(160px, 1fr))';
    controls.style.gap = '12px';
    controls.style.alignItems = 'center';
    panel.appendChild(controls);
    function makeRange(labelText, min, max, step, value) {
        const wrap = document.createElement('label');
        wrap.style.display = 'flex';
        wrap.style.flexDirection = 'column';
        wrap.style.gap = '4px';
        wrap.style.fontSize = '0.85rem';
        const textSpan = document.createElement('span');
        const valueSpan = document.createElement('strong');
        valueSpan.style.fontWeight = '600';
        valueSpan.style.marginLeft = '6px';
        textSpan.append(labelText, valueSpan);
        const input = document.createElement('input');
        input.type = 'range';
        input.min = String(min);
        input.max = String(max);
        if (step != null)
            input.step = String(step);
        input.value = String(value);
        wrap.append(textSpan, input);
        return { wrap, input, valueSpan };
    }
    const sizeCtrl = makeRange('Font size (px)', 8, 220, 1, 96);
    const trackCtrl = makeRange('Tracking (px)', -20, 80, 1, 0);
    const lineCtrl = makeRange('Line height (×)', 0.7, 2.4, 0.05, 1.2);
    controls.append(sizeCtrl.wrap, trackCtrl.wrap, lineCtrl.wrap);
    const textArea = document.createElement('textarea');
    textArea.style.background = '#0b1220';
    textArea.style.color = '#e2e8f0';
    textArea.style.border = '1px solid #1f2a44';
    textArea.style.borderRadius = '10px';
    textArea.style.padding = '10px 12px';
    textArea.style.minHeight = '120px';
    textArea.style.font = '14px/1.5 ui-monospace, Menlo, Consolas, monospace';
    textArea.value = 'The quick brown fox jumps over the lazy dog 0123456789.\nPDF font preview without CSS FontFace.';
    panel.appendChild(textArea);
    const canvasWrap = document.createElement('div');
    canvasWrap.style.flex = '1 1 auto';
    canvasWrap.style.minHeight = '260px';
    canvasWrap.style.background = '#0b1120';
    canvasWrap.style.border = '1px solid #1f2a44';
    canvasWrap.style.borderRadius = '12px';
    canvasWrap.style.padding = '12px';
    canvasWrap.style.overflow = 'auto';
    panel.appendChild(canvasWrap);
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 900;
    canvas.style.width = '100%';
    canvas.style.height = 'auto';
    canvasWrap.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    const statusEl = document.createElement('div');
    statusEl.style.fontSize = '0.8rem';
    statusEl.style.marginTop = '8px';
    statusEl.style.color = '#94a3b8';
    statusEl.textContent = 'Preview idle.';
    panel.appendChild(statusEl);
    overlay.addEventListener('click', e => {
        if (e.target === overlay)
            hide();
    });
    let currentTTF = null;
    let currentType1 = null;
    let currentCFF = null;
    let currentName = '';
    let fontReady = false;
    let previewMode = 'none';
    let currentFontBytes = null;
    let currentFontFormat = 'bin';
    function hide() {
        overlay.style.display = 'none';
    }
    function ensureBuffer(u8) {
        if (!(u8 instanceof Uint8Array))
            return null;
        if (u8.byteLength === 0)
            return null;
        if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
            return u8.buffer.slice(0);
        }
        return u8.slice().buffer;
    }
    function toUint8(source) {
        if (source instanceof Uint8Array)
            return source;
        if (typeof source === 'string' && source.length)
            return encodeLatin1(source);
        return null;
    }
    function extractCFFBytesFromOpenTypeFont(font) {
        if (!font || !font.tables)
            return null;
        const entry = font.tables['CFF '] || font.tables['CFF'];
        if (!entry)
            return null;
        const offset = Math.trunc(entry.offset);
        const length = Math.trunc(entry.length);
        if (!(length > 0) || offset < 0)
            return null;
        if (offset + length > font.buf.byteLength)
            return null;
        try {
            const view = new Uint8Array(font.buf, offset, length);
            return view.slice();
        }
        catch (_a) {
            try {
                const raw = new Uint8Array(font.buf);
                return raw.subarray(offset, offset + length).slice();
            }
            catch (_b) {
                return null;
            }
        }
    }
    function updateDownloadState() {
        downloadBtn.disabled = !(currentFontBytes instanceof Uint8Array && currentFontBytes.byteLength);
    }
    downloadBtn.addEventListener('click', () => {
        if (!(currentFontBytes instanceof Uint8Array) || !currentFontBytes.byteLength) {
            alert('Font data is not loaded yet.');
            return;
        }
        const blob = new Blob([currentFontBytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const safeName = (currentName || 'font').replace(/[^A-Za-z0-9_.-]+/g, '_') || 'font';
        const ext = currentFontFormat || (previewMode === 'type1' ? 'pfa' : 'ttf');
        const a = document.createElement('a');
        a.href = url;
        a.download = `${safeName}.${ext || 'bin'}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    function render() {
        var _a, _b, _c, _d, _e, _f, _g;
        if (!ctx)
            return;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#0b1120';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = '#1e2f4d';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(40, 40);
        ctx.lineTo(canvas.width - 40, 40);
        ctx.stroke();
        let glyphsDrawn = 0;
        if (!fontReady) {
            ctx.fillStyle = '#94a3b8';
            ctx.font = '20px system-ui';
            const msg = previewMode === 'type1'
                ? 'Type 1 outlines not available for this font.'
                : 'No TrueType outlines available for this font.';
            ctx.fillText(msg, 60, 110);
            statusEl.textContent = `Preview unavailable (${previewMode}).`;
            return;
        }
        const sizePx = Number(sizeCtrl.input.value) || 96;
        const track = Number(trackCtrl.input.value) || 0;
        const lineH = Number(lineCtrl.input.value) || 1.2;
        sizeCtrl.valueSpan.textContent = ` ${sizePx.toFixed(0)}`;
        trackCtrl.valueSpan.textContent = ` ${track.toFixed(0)}`;
        lineCtrl.valueSpan.textContent = ` ${lineH.toFixed(2)}`;
        const marginX = 80;
        let y = 160;
        ctx.fillStyle = '#f8fafc';
        if (previewMode === 'ttf' && currentTTF) {
            const scale = sizePx / currentTTF.unitsPerEm;
            const baselineShift = currentTTF.ascender * scale;
            const textLines = textArea.value.split(/\r?\n/);
            for (const line of textLines) {
                let x = marginX;
                for (let i = 0; i < line.length; i++) {
                    const cp = line.codePointAt(i);
                    if (cp == null)
                        continue;
                    const glyphId = currentTTF.cmap(cp) || 0;
                    const glyph = currentTTF.loadGlyph(glyphId);
                    ctx.beginPath();
                    pathFromContours(ctx, glyph.contours, scale, x, y + baselineShift);
                    ctx.fill();
                    glyphsDrawn++;
                    const advWidth = (glyph.advanceWidth || currentTTF.unitsPerEm * 0.6) * scale;
                    x += advWidth + track;
                    if (cp > 0xffff)
                        i++;
                }
                y += sizePx * lineH;
                if (y > canvas.height - 80)
                    break;
            }
            statusEl.textContent = glyphsDrawn
                ? `Preview mode: TrueType — glyphs drawn: ${glyphsDrawn}`
                : 'Preview mode: TrueType — no glyphs rendered (check cmap/encoding).';
            return;
        }
        if (previewMode === 'type1' && currentType1) {
            const font = currentType1;
            const unitsPerEm = font.unitsPerEm || 1000;
            const scale = sizePx / unitsPerEm;
            const bboxTop = (font.fontBBox && Number.isFinite(font.fontBBox[3])) ? font.fontBBox[3] : unitsPerEm * 0.8;
            const baselineShift = bboxTop * scale;
            const fallbackAdvance = unitsPerEm * 0.5;
            const textLines = textArea.value.split(/\r?\n/);
            for (const line of textLines) {
                let x = marginX;
                for (let i = 0; i < line.length; i++) {
                    const cp = line.codePointAt(i);
                    if (cp == null)
                        continue;
                    if (cp === 32) {
                        x += (unitsPerEm * 0.25) * scale + track;
                        continue;
                    }
                    let glyph = font.loadGlyphByCode(cp & 0xFF, null);
                    if ((!glyph || !((_a = glyph.path) === null || _a === void 0 ? void 0 : _a.length)) && line[i]) {
                        const inferred = guessType1GlyphName(line[i]);
                        if (inferred)
                            glyph = font.loadGlyphByName(inferred);
                    }
                    if ((_b = glyph === null || glyph === void 0 ? void 0 : glyph.path) === null || _b === void 0 ? void 0 : _b.length) {
                        drawType1PreviewPath(ctx, glyph.path, scale, x, y + baselineShift);
                        glyphsDrawn++;
                    }
                    const adv = ((_d = (_c = glyph === null || glyph === void 0 ? void 0 : glyph.metrics) === null || _c === void 0 ? void 0 : _c.advanceWidth) !== null && _d !== void 0 ? _d : fallbackAdvance) * scale;
                    x += adv + track;
                    if (cp > 0xffff)
                        i++;
                }
                y += sizePx * lineH;
                if (y > canvas.height - 80)
                    break;
            }
            statusEl.textContent = glyphsDrawn
                ? `Preview mode: Type 1 — glyphs drawn: ${glyphsDrawn}`
                : 'Preview mode: Type 1 — no glyphs rendered (maybe missing encoding).';
            return;
        }
        if (previewMode === 'cff' && currentCFF) {
            const font = currentCFF;
            const unitsPerEm = 1000; // CFF uses 1000 units per em
            const scale = sizePx / unitsPerEm;
            const baselineShift = 800 * scale; // Approximate ascender
            const fallbackAdvance = unitsPerEm * 0.5;
            const textLines = textArea.value.split(/\r?\n/);
            for (const line of textLines) {
                let x = marginX;
                for (let i = 0; i < line.length; i++) {
                    const cp = line.codePointAt(i);
                    if (cp == null)
                        continue;
                    if (cp === 32) {
                        x += (unitsPerEm * 0.25) * scale + track;
                        continue;
                    }
                    // Try to find glyph by name or use simple mapping
                    let glyphName = '';
                    if (cp >= 32 && cp <= 126) {
                        // ASCII printable
                        glyphName = 'G' + (cp - 32); // Simple mapping, may not be accurate
                    }
                    else {
                        // Try to find by name
                        const charName = guessType1GlyphName(String.fromCharCode(cp));
                        if (charName && font.glyphs[charName]) {
                            glyphName = charName;
                        }
                    }
                    if (glyphName && font.glyphs[glyphName]) {
                        const glyphText = font.glyphs[glyphName];
                        const parsed = parseCharString(glyphName, glyphText, font.localSubrs, font.globalSubrs, font.globalBias);
                        if ((_e = parsed.path) === null || _e === void 0 ? void 0 : _e.length) {
                            drawCFFPreviewPath(ctx, parsed.path, scale, x, y + baselineShift);
                            glyphsDrawn++;
                        }
                        const adv = (_g = (_f = parsed.metrics) === null || _f === void 0 ? void 0 : _f.advanceWidth) !== null && _g !== void 0 ? _g : fallbackAdvance;
                        x += adv * scale + track;
                    }
                    else {
                        x += fallbackAdvance * scale + track;
                    }
                    if (cp > 0xffff)
                        i++;
                }
                y += sizePx * lineH;
                if (y > canvas.height - 80)
                    break;
            }
            statusEl.textContent = glyphsDrawn
                ? `Preview mode: CFF — glyphs drawn: ${glyphsDrawn}`
                : 'Preview mode: CFF — no glyphs rendered (glyph mapping may be incorrect).';
            return;
        }
        statusEl.textContent = 'Preview ready but no renderer selected.';
    }
    sizeCtrl.input.addEventListener('input', render);
    trackCtrl.input.addEventListener('input', render);
    lineCtrl.input.addEventListener('input', render);
    textArea.addEventListener('input', render);
    function guessType1GlyphName(ch) {
        if (!ch)
            return '';
        if (TYPE1_CHAR_NAME_MAP[ch])
            return TYPE1_CHAR_NAME_MAP[ch];
        const cp = ch.codePointAt(0);
        if (cp == null)
            return '';
        if (cp >= 65 && cp <= 90)
            return ch;
        if (cp >= 97 && cp <= 122)
            return ch;
        return '';
    }
    function drawType1PreviewPath(ctx, path, scale, startX, baselineY) {
        if (!Array.isArray(path) || !path.length)
            return;
        ctx.beginPath();
        for (const seg of path) {
            if (!seg || !seg.cmd)
                continue;
            if (seg.cmd === 'M') {
                ctx.moveTo(startX + (seg.x || 0) * scale, baselineY - (seg.y || 0) * scale);
            }
            else if (seg.cmd === 'L') {
                ctx.lineTo(startX + (seg.x || 0) * scale, baselineY - (seg.y || 0) * scale);
            }
            else if (seg.cmd === 'C') {
                ctx.bezierCurveTo(startX + (seg.x1 || 0) * scale, baselineY - (seg.y1 || 0) * scale, startX + (seg.x2 || 0) * scale, baselineY - (seg.y2 || 0) * scale, startX + (seg.x3 || 0) * scale, baselineY - (seg.y3 || 0) * scale);
            }
            else if (seg.cmd === 'Z') {
                ctx.closePath();
            }
        }
        ctx.fill();
    }
    function drawCFFPreviewPath(ctx, path, scale, startX, baselineY) {
        if (!Array.isArray(path) || !path.length)
            return;
        ctx.beginPath();
        for (const seg of path) {
            if (!seg || !seg.cmd)
                continue;
            if (seg.cmd === 'M') {
                ctx.moveTo(startX + (seg.x || 0) * scale, baselineY - (seg.y || 0) * scale);
            }
            else if (seg.cmd === 'L') {
                ctx.lineTo(startX + (seg.x || 0) * scale, baselineY - (seg.y || 0) * scale);
            }
            else if (seg.cmd === 'C') {
                ctx.bezierCurveTo(startX + (seg.x1 || 0) * scale, baselineY - (seg.y1 || 0) * scale, startX + (seg.x2 || 0) * scale, baselineY - (seg.y2 || 0) * scale, startX + (seg.x3 || 0) * scale, baselineY - (seg.y3 || 0) * scale);
            }
            else if (seg.cmd === 'Z') {
                ctx.closePath();
            }
        }
        ctx.fill();
    }
    class PreviewTTF {
        constructor(buf) {
            this.buf = buf;
            this.dv = new DataView(buf);
            this.tables = {};
            this.unitsPerEm = 1000;
            this.indexToLocFormat = 0;
            this.numGlyphs = 0;
            this.ascender = 0;
            this.descender = 0;
            this.numberOfHMetrics = 0;
            this.hmtx = [];
            this.cmap = (cp) => 0;
            this.isCFF = false;
            this.valid = true;
        }
        table(tag) {
            const t = this.tables[tag];
            if (!t)
                throw new Error('Missing table: ' + tag);
            return new DataView(this.buf, t.offset, t.length);
        }
        parse() {
            const dv = this.dv;
            let off = 0;
            const scalerType = u32(dv, off);
            off += 4;
            const numTables = u16(dv, off);
            off += 2;
            off += 6;
            if (tagStr(scalerType) === 'OTTO')
                this.isCFF = true;
            for (let i = 0; i < numTables; i++) {
                const tag = u32(dv, off);
                off += 4;
                const checksum = u32(dv, off);
                off += 4;
                const toffset = u32(dv, off);
                off += 4;
                const length = u32(dv, off);
                off += 4;
                this.tables[tagStr(tag)] = { offset: toffset, length };
            }
            const has = (tag) => !!this.tables[tag];
            if (!this.isCFF && (!has('head') || !has('maxp') || !has('hhea') || !has('hmtx'))) {
                this.valid = false;
                return;
            }
            if (!has('head')) {
                this.valid = false;
                return;
            }
            this.parseHead();
            if (!has('maxp')) {
                this.valid = false;
                return;
            }
            this.parseMaxp();
            if (!has('hhea')) {
                this.valid = false;
                return;
            }
            this.parseHhea();
            if (!has('hmtx')) {
                this.valid = false;
                return;
            }
            this.parseHmtx();
            if (this.tables['loca'] && this.tables['glyf'])
                this.parseLoca();
            if (this.tables['cmap'])
                this.parseCmap();
        }
        parseHead() { const v = this.table('head'); this.unitsPerEm = u16(v, 18); this.indexToLocFormat = s16(v, 50); }
        parseMaxp() { const v = this.table('maxp'); this.numGlyphs = u16(v, 4); }
        parseHhea() { const v = this.table('hhea'); this.ascender = s16(v, 4); this.descender = s16(v, 6); this.numberOfHMetrics = u16(v, 34); }
        parseHmtx() {
            const v = this.table('hmtx');
            const n = this.numberOfHMetrics;
            this.hmtx = new Array(this.numGlyphs);
            let o = 0, lastAdv = 0;
            for (let i = 0; i < n; i++) {
                const adv = u16(v, o);
                o += 2;
                const lsb = s16(v, o);
                o += 2;
                this.hmtx[i] = { advanceWidth: adv, lsb };
                lastAdv = adv;
            }
            for (let i = n; i < this.numGlyphs; i++) {
                const lsb = s16(v, o);
                o += 2;
                this.hmtx[i] = { advanceWidth: lastAdv, lsb };
            }
        }
        parseLoca() {
            const v = this.table('loca');
            const count = this.numGlyphs + 1;
            this.loca = new Array(count);
            if (this.indexToLocFormat === 0) {
                for (let i = 0; i < count; i++)
                    this.loca[i] = u16(v, i * 2) * 2;
            }
            else {
                for (let i = 0; i < count; i++)
                    this.loca[i] = u32(v, i * 4);
            }
        }
        parseCmap() {
            const v = this.table('cmap');
            let off = 0;
            const numTables = u16(v, off + 2);
            off += 4;
            const subs = [];
            for (let i = 0; i < numTables; i++) {
                const platformID = u16(v, off), encodingID = u16(v, off + 2);
                const subOff = u32(v, off + 4);
                off += 8;
                const format = u16(v, subOff);
                subs.push({ platformID, encodingID, format, subOff });
            }
            const pick = (formats, prefs = [3, 1]) => {
                for (const pf of prefs)
                    for (const f of formats) {
                        const t = subs.find(s => s.platformID === pf && s.format === f);
                        if (t)
                            return t;
                    }
                return subs[0] || null;
            };
            const chosen = pick([12, 10, 4, 6, 0]);
            if (!chosen) {
                this.cmap = () => 0;
                return;
            }
            switch (chosen.format) {
                case 0:
                    this.cmap = this._cmap0(v, chosen.subOff);
                    break;
                case 4:
                    this.cmap = this._cmap4(v, chosen.subOff);
                    break;
                case 6:
                    this.cmap = this._cmap6(v, chosen.subOff);
                    break;
                case 10:
                    this.cmap = this._cmap10(v, chosen.subOff);
                    break;
                case 12:
                    this.cmap = this._cmap12(v, chosen.subOff);
                    break;
                default: this.cmap = (cp) => 0;
            }
        }
        _cmap0(v, off) {
            const arr = new Uint8Array(v.buffer, v.byteOffset + off + 6, 256);
            return (code) => (code < 256 ? arr[code] : 0);
        }
        _cmap6(v, off) {
            const firstCode = u16(v, off + 6), entryCount = u16(v, off + 8);
            const res = new Uint16Array(entryCount);
            let p = off + 10;
            for (let i = 0; i < entryCount; i++)
                res[i] = u16(v, p + i * 2);
            return (code) => { const idx = code - firstCode; return (idx >= 0 && idx < entryCount) ? res[idx] : 0; };
        }
        _cmap10(v, off) {
            const startChar = u32(v, off + 12), numChars = u32(v, off + 16);
            const res = new Uint16Array(numChars);
            let p = off + 20;
            for (let i = 0; i < numChars; i++)
                res[i] = u16(v, p + i * 2);
            return (code) => { const idx = code - startChar; return (idx >= 0 && idx < numChars) ? res[idx] : 0; };
        }
        _cmap12(v, off) {
            const nGroups = u32(v, off + 12), groupsOff = off + 16;
            const groups = new Uint32Array(nGroups * 3);
            for (let i = 0; i < nGroups; i++) {
                groups[i * 3] = u32(v, groupsOff + i * 12);
                groups[i * 3 + 1] = u32(v, groupsOff + i * 12 + 4);
                groups[i * 3 + 2] = u32(v, groupsOff + i * 12 + 8);
            }
            return (code) => {
                for (let i = 0; i < nGroups; i++) {
                    const s = groups[i * 3], e = groups[i * 3 + 1], g0 = groups[i * 3 + 2];
                    if (code >= s && code <= e)
                        return g0 + (code - s);
                }
                return 0;
            };
        }
        _cmap4(v, off) {
            const segCount = u16(v, off + 6) / 2;
            const endCountOff = off + 14, startCountOff = endCountOff + 2 + segCount * 2, idDeltaOff = startCountOff + segCount * 2, idRangeOffOff = idDeltaOff + segCount * 2;
            const endCount = i => u16(v, endCountOff + i * 2), startCount = i => u16(v, startCountOff + i * 2), idDelta = i => s16(v, idDeltaOff + i * 2), idRangeOffset = i => u16(v, idRangeOffOff + i * 2);
            return (code) => {
                let i = 0;
                for (; i < segCount; i++)
                    if (code <= endCount(i))
                        break;
                if (i === segCount || code < startCount(i))
                    return 0;
                const ro = idRangeOffset(i);
                if (ro === 0)
                    return (code + idDelta(i)) & 0xFFFF;
                const pos = idRangeOffOff + i * 2 + ro + 2 * (code - startCount(i));
                const gid = u16(v, pos);
                if (gid === 0)
                    return 0;
                return (gid + idDelta(i)) & 0xFFFF;
            };
        }
        glyphRange(gid) {
            if (!this.tables['glyf'] || !this.loca)
                return { offset: 0, length: 0 };
            if (gid < 0 || gid >= this.numGlyphs)
                return { offset: 0, length: 0 };
            const gOff = this.tables['glyf'].offset;
            const start = this.loca[gid], end = this.loca[gid + 1];
            return { offset: gOff + start, length: end - start };
        }
        loadGlyph(gid, depth = 0) {
            var _a, _b, _c, _d, _e, _f, _g, _h;
            const { offset, length } = this.glyphRange(gid);
            if (!length)
                return { contours: [], advanceWidth: (_b = (_a = this.hmtx[gid]) === null || _a === void 0 ? void 0 : _a.advanceWidth) !== null && _b !== void 0 ? _b : 0 };
            const dv = new DataView(this.buf, offset, length);
            let o = 0;
            const nContours = s16(dv, o);
            o += 2;
            o += 8;
            if (nContours < 0) {
                const ARG_WORDS = 0x0001, ARGS_XY = 0x0002, WE_HAVE_SCALE = 0x0008, MORE = 0x0020, WE_HAVE_XY_SCALE = 0x0040, WE_HAVE_2x2 = 0x0080;
                const comps = [];
                let flags;
                do {
                    flags = u16(dv, o);
                    o += 2;
                    const compGID = u16(dv, o);
                    o += 2;
                    let arg1, arg2;
                    if (flags & ARG_WORDS) {
                        arg1 = s16(dv, o);
                        arg2 = s16(dv, o + 2);
                        o += 4;
                    }
                    else {
                        arg1 = dv.getInt8(o);
                        arg2 = dv.getInt8(o + 1);
                        o += 2;
                    }
                    let a = 1, b = 0, c = 0, d = 1, e = 0, f = 0;
                    if (flags & ARGS_XY) {
                        e = arg1;
                        f = arg2;
                    }
                    if (flags & WE_HAVE_SCALE) {
                        a = d = s16(dv, o) / 16384;
                        o += 2;
                    }
                    else if (flags & WE_HAVE_XY_SCALE) {
                        a = s16(dv, o) / 16384;
                        d = s16(dv, o + 2) / 16384;
                        o += 4;
                    }
                    else if (flags & WE_HAVE_2x2) {
                        a = s16(dv, o) / 16384;
                        b = s16(dv, o + 2) / 16384;
                        c = s16(dv, o + 4) / 16384;
                        d = s16(dv, o + 6) / 16384;
                        o += 8;
                    }
                    comps.push({ gid: compGID, t: [a, b, c, d, e, f] });
                } while (flags & MORE);
                const out = [];
                if (depth > 10)
                    return { contours: out, advanceWidth: (_d = (_c = this.hmtx[gid]) === null || _c === void 0 ? void 0 : _c.advanceWidth) !== null && _d !== void 0 ? _d : 0 };
                for (const comp of comps) {
                    const g = this.loadGlyph(comp.gid, depth + 1);
                    const [a, b, c, d, e, f] = comp.t;
                    for (const pts of g.contours) {
                        out.push(pts.map(p => ({ x: a * p.x + c * p.y + e, y: b * p.x + d * p.y + f, on: p.on })));
                    }
                }
                return { contours: out, advanceWidth: (_f = (_e = this.hmtx[gid]) === null || _e === void 0 ? void 0 : _e.advanceWidth) !== null && _f !== void 0 ? _f : 0 };
            }
            const endPts = [];
            for (let i = 0; i < nContours; i++) {
                endPts.push(u16(dv, o));
                o += 2;
            }
            const instrLen = u16(dv, o);
            o += 2 + instrLen;
            const nPoints = nContours > 0 ? endPts[nContours - 1] + 1 : 0;
            const flags = new Uint8Array(nPoints);
            for (let i = 0; i < nPoints;) {
                const f = dv.getUint8(o);
                o++;
                flags[i++] = f;
                if (f & 0x08) {
                    const rep = dv.getUint8(o);
                    o++;
                    for (let k = 0; k < rep; k++)
                        flags[i++] = f;
                }
            }
            const X = new Int16Array(nPoints), Y = new Int16Array(nPoints);
            let x = 0, y = 0;
            for (let i = 0; i < nPoints; i++) {
                const f = flags[i];
                if (f & 0x02) {
                    const dx = dv.getUint8(o);
                    o++;
                    x += (f & 0x10) ? dx : -dx;
                }
                else {
                    if (!(f & 0x10)) {
                        const dx = s16(dv, o);
                        o += 2;
                        x += dx;
                    }
                }
                X[i] = x;
            }
            for (let i = 0; i < nPoints; i++) {
                const f = flags[i];
                if (f & 0x04) {
                    const dy = dv.getUint8(o);
                    o++;
                    y += (f & 0x20) ? dy : -dy;
                }
                else {
                    if (!(f & 0x20)) {
                        const dy = s16(dv, o);
                        o += 2;
                        y += dy;
                    }
                }
                Y[i] = y;
            }
            const contours = [];
            let start = 0;
            for (let c = 0; c < nContours; c++) {
                const end = endPts[c];
                const pts = [];
                for (let i = start; i <= end; i++)
                    pts.push({ x: X[i], y: Y[i], on: !!(flags[i] & 1) });
                contours.push(pts);
                start = end + 1;
            }
            return { contours, advanceWidth: (_h = (_g = this.hmtx[gid]) === null || _g === void 0 ? void 0 : _g.advanceWidth) !== null && _h !== void 0 ? _h : 0 };
        }
    }
    return {
        async open(fontKey, fontData) {
            overlay.style.display = 'flex';
            titleEl.textContent = `Font Preview — ${fontKey}`;
            currentName = fontData.name || fontKey;
            currentTTF = null;
            currentType1 = null;
            previewMode = 'none';
            fontReady = false;
            currentFontBytes = null;
            currentFontFormat = 'bin';
            updateDownloadState();
            const ttfBytes = toUint8(fontData.ttfBytes || fontData.ttf);
            const type1Bytes = toUint8(fontData.type1Bytes || fontData.type1);
            let cffBytes = toUint8(fontData.cffBytes || fontData.cff);
            let hasCFFBytes = cffBytes instanceof Uint8Array && cffBytes.byteLength > 0;
            const tryCFFPreview = () => {
                if (!(cffBytes instanceof Uint8Array) || cffBytes.byteLength === 0) {
                    metaEl.textContent = 'This font does not embed CFF data.';
                    render();
                    currentFontBytes = null;
                    updateDownloadState();
                    return false;
                }
                try {
                    const parsed = parseCFFFont(cffBytes);
                    currentCFF = parsed;
                    currentTTF = null;
                    currentType1 = null;
                    fontReady = true;
                    previewMode = 'cff';
                    currentFontBytes = cffBytes.slice();
                    currentFontFormat = 'cff';
                    updateDownloadState();
                    metaEl.innerHTML = [
                        `<strong style="color:#cbd5f5">${currentName}</strong>`,
                        'CFF (Type 1C)',
                        `Glyphs=${Object.keys(parsed.glyphs).length}`,
                        `Local Subrs=${Object.keys(parsed.localSubrs).length}`,
                        `Global Subrs=${Object.keys(parsed.globalSubrs).length}`,
                        `Data=${cffBytes.byteLength} bytes`
                    ].join(' | ');
                }
                catch (err) {
                    console.error('CFF preview parse error:', err);
                    currentCFF = null;
                    fontReady = false;
                    previewMode = 'cff';
                    metaEl.textContent = `Failed to parse CFF font: ${err && err.message ? err.message : err}`;
                    currentFontBytes = null;
                    updateDownloadState();
                }
                render();
                return true;
            };
            const tryType1Preview = () => {
                if (!(type1Bytes instanceof Uint8Array) || type1Bytes.byteLength === 0) {
                    metaEl.textContent = 'This font does not embed Type 1 data.';
                    render();
                    currentFontBytes = null;
                    updateDownloadState();
                    return true;
                }
                const Type1Ctor = window === null || window === void 0 ? void 0 : window.Type1Font;
                if (typeof Type1Ctor !== 'function') {
                    metaEl.textContent = 'Type 1 preview helper is not available in this build.';
                    render();
                    currentFontBytes = null;
                    updateDownloadState();
                    return true;
                }
                try {
                    const bytes = type1Bytes.byteOffset === 0 && type1Bytes.byteLength === type1Bytes.buffer.byteLength
                        ? type1Bytes.slice()
                        : new Uint8Array(type1Bytes);
                    const font = new Type1Ctor(bytes);
                    font.parse();
                    currentType1 = font;
                    currentTTF = null;
                    fontReady = true;
                    previewMode = 'type1';
                    currentFontBytes = bytes.slice();
                    currentFontFormat = 'pfa';
                    updateDownloadState();
                    metaEl.innerHTML = [
                        `<strong style="color:#cbd5f5">${currentName}</strong>`,
                        'Type 1',
                        `UPM=${font.unitsPerEm}`,
                        `Glyphs=${font.numGlyphs}`,
                        `BBox=${(font.fontBBox || []).join(', ')}`,
                        `Data=${bytes.byteLength} bytes`
                    ].join(' | ');
                }
                catch (err) {
                    console.error('Type 1 preview parse error:', err);
                    currentType1 = null;
                    fontReady = false;
                    previewMode = 'type1';
                    metaEl.textContent = `Failed to parse Type 1 font: ${err && err.message ? err.message : err}`;
                    currentFontBytes = null;
                    updateDownloadState();
                }
                render();
                return true;
            };
            let ttfInvalid = false;
            let ttfErrorMessage = '';
            if (ttfBytes instanceof Uint8Array && ttfBytes.byteLength) {
                let buf = ensureBuffer(ttfBytes);
                if (!buf)
                    buf = ttfBytes.slice().buffer;
                try {
                    const font = new PreviewTTF(buf);
                    font.parse();
                    if (font.valid) {
                        currentTTF = font;
                        currentType1 = null;
                        previewMode = 'ttf';
                        fontReady = !font.isCFF;
                        currentFontBytes = ttfBytes.slice();
                        currentFontFormat = 'ttf';
                        updateDownloadState();
                        if (!fontReady) {
                            if (!hasCFFBytes) {
                                const derived = extractCFFBytesFromOpenTypeFont(font);
                                if (derived instanceof Uint8Array && derived.byteLength) {
                                    cffBytes = derived;
                                    hasCFFBytes = true;
                                }
                            }
                            if (hasCFFBytes) {
                                metaEl.innerHTML = `<span style="color:#fbbf24">${currentName}</span> — Embedded font uses CFF outlines; rendering via CFF parser.`;
                                tryCFFPreview();
                                return;
                            }
                            if (type1Bytes instanceof Uint8Array && type1Bytes.byteLength) {
                                metaEl.innerHTML = `<span style="color:#fbbf24">${currentName}</span> — Embedded font is CFF/OTF, falling back to Type 1 preview if available.`;
                                tryType1Preview();
                                return;
                            }
                            metaEl.innerHTML = `<span style="color:#fbbf24">${currentName}</span> — Embedded font is CFF/OTF (CharStrings not supported in preview).`;
                        }
                        else {
                            metaEl.innerHTML = [
                                `<strong style="color:#cbd5f5">${currentName}</strong>`,
                                `UPM=${font.unitsPerEm}`,
                                `Glyphs=${font.numGlyphs}`,
                                `Asc=${font.ascender}`,
                                `Desc=${font.descender}`,
                                `Advance metrics=${font.numberOfHMetrics}`,
                                `Data=${ttfBytes.byteLength} bytes`
                            ].join(' | ');
                        }
                        render();
                        return;
                    }
                    ttfInvalid = true;
                    ttfErrorMessage = 'Missing required TTF tables';
                    currentTTF = null;
                    fontReady = false;
                    currentFontBytes = null;
                    updateDownloadState();
                }
                catch (err) {
                    console.error('Font preview parse error:', err);
                    ttfInvalid = true;
                    ttfErrorMessage = (err && err.message) ? err.message : String(err);
                    currentTTF = null;
                    fontReady = false;
                    currentFontBytes = null;
                    updateDownloadState();
                }
            }
            if (hasCFFBytes) {
                tryCFFPreview();
                return;
            }
            if (type1Bytes instanceof Uint8Array && type1Bytes.byteLength) {
                tryType1Preview();
                return;
            }
            if (ttfInvalid) {
                metaEl.textContent = `Failed to parse TrueType font: ${ttfErrorMessage}`;
                render();
                return;
            }
            metaEl.textContent = 'No embedded font program (FontFile, FontFile2, or FontFile3) was found for this font.';
            currentFontBytes = null;
            updateDownloadState();
            render();
        }
    };
    function u16(dv, o) { return dv.getUint16(o, false); }
    function s16(dv, o) { return dv.getInt16(o, false); }
    function u32(dv, o) { return dv.getUint32(o, false); }
    function tagStr(u) { return String.fromCharCode((u >> 24) & 255, (u >> 16) & 255, (u >> 8) & 255, u & 255); }
    function pathFromContours(ctx, contours, scale, dx, dy) {
        for (const pts of contours) {
            if (!pts || !pts.length)
                continue;
            const n = pts.length;
            const get = i => pts[(i + n) % n];
            let s = pts.findIndex(p => p.on);
            let start;
            if (s === -1) {
                const p0 = pts[0], p1 = pts[n - 1];
                start = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
                s = 0;
            }
            else {
                start = pts[s];
            }
            ctx.moveTo(dx + start.x * scale, dy - start.y * scale);
            let i = s + 1;
            while (i < s + 1 + n) {
                const curr = get(i);
                if (curr.on) {
                    ctx.lineTo(dx + curr.x * scale, dy - curr.y * scale);
                    i++;
                }
                else {
                    const next = get(i + 1);
                    if (next.on) {
                        ctx.quadraticCurveTo(dx + curr.x * scale, dy - curr.y * scale, dx + next.x * scale, dy - next.y * scale);
                        i += 2;
                    }
                    else {
                        const mid = { x: (curr.x + next.x) / 2, y: (curr.y + next.y) / 2 };
                        ctx.quadraticCurveTo(dx + curr.x * scale, dy - curr.y * scale, dx + mid.x * scale, dy - mid.y * scale);
                        i += 1;
                    }
                }
            }
            ctx.closePath();
        }
    }
}
    if (typeof window !== "undefined") {
        window.__pdfDebugFont = window.__pdfDebugFont || {};
        window.__pdfDebugFont.setupFontPreview = setupFontPreview;
    }
})();
