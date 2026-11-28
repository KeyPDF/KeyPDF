"use strict";
"use strict";
// Minimal annotation appearance renderer (stamp widgets, etc.).
(function () {
    const TD = new TextDecoder('latin1');
    const IDENTITY = [1, 0, 0, 1, 0, 0];
    function annotDebugLog(...args) {
        if (typeof window !== 'undefined' && window.PDF_DEBUG_ANNOTATIONS === true) {
            console.log(...args);
        }
    }
    function appendAnnotationDebug(message) {
        if (typeof window !== 'undefined' && typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(message);
        }
    }
    function mult(a, b) {
        if (!a || !b)
            return a || b || IDENTITY.slice();
        return [
            a[0] * b[0] + a[2] * b[1],
            a[1] * b[0] + a[3] * b[1],
            a[0] * b[2] + a[2] * b[3],
            a[1] * b[2] + a[3] * b[3],
            a[0] * b[4] + a[2] * b[5] + a[4],
            a[1] * b[4] + a[3] * b[5] + a[5]
        ];
    }
    function parseNumberArray(text, key) {
        if (!text)
            return null;
        const re = new RegExp(`\\/${key}\\s*\\[([^\\]]+?)\\]`);
        const m = text.match(re);
        if (!m)
            return null;
        const nums = m[1].trim().split(/[\s,]+/).map((v) => parseFloat(v)).filter((v) => Number.isFinite(v));
        return nums.length ? nums : null;
    }
    function extractDictContent(text, key) {
        if (!text)
            return null;
        const keyPattern = new RegExp(`\\/${key}\\s*<<`);
        const match = keyPattern.exec(text);
        if (!match)
            return null;
        const startPos = match.index + match[0].length - 2;
        let depth = 0;
        let i = startPos;
        while (i < text.length) {
            const c = text[i];
            // Skip past (literal strings) so embedded ">>" or "<<" inside a
            // PDF string (e.g. JavaScript with bitshifts) don't break depth.
            if (c === '(') {
                let pdepth = 0;
                while (i < text.length) {
                    const cc = text[i];
                    if (cc === '\\') { i += 2; continue; }
                    if (cc === '(') { pdepth++; i++; continue; }
                    if (cc === ')') { pdepth--; i++; if (pdepth === 0) break; continue; }
                    i++;
                }
                continue;
            }
            // Skip past <hex strings> (single-angle); careful not to consume <<.
            if (c === '<' && text[i + 1] !== '<') {
                while (i < text.length && text[i] !== '>') i++;
                if (i < text.length) i++;
                continue;
            }
            if (text.substr(i, 2) === '<<') {
                depth++;
                i += 2;
            }
            else if (text.substr(i, 2) === '>>') {
                depth--;
                if (depth === 0) {
                    return text.substring(startPos + 2, i);
                }
                i += 2;
            }
            else {
                i++;
            }
        }
        return null;
    }
    function extractArrayContent(text, key) {
        if (!text)
            return null;
        const keyPattern = new RegExp(`\\/${key}\\s*\\[`);
        const match = keyPattern.exec(text);
        if (!match)
            return null;
        const startPos = match.index + match[0].length - 1;
        let depth = 0;
        let i = startPos;
        while (i < text.length) {
            const ch = text[i];
            if (ch === '[') {
                depth++;
            }
            else if (ch === ']') {
                depth--;
                if (depth === 0) {
                    return text.substring(startPos + 1, i);
                }
            }
            i++;
        }
        return null;
    }
    function skipPdfWhitespaceAndComments(text, index) {
        let i = Math.max(0, index | 0);
        while (i < text.length) {
            const ch = text[i];
            if (/\s/.test(ch)) {
                i++;
                continue;
            }
            if (ch === '%') {
                while (i < text.length && text[i] !== '\n' && text[i] !== '\r')
                    i++;
                continue;
            }
            break;
        }
        return i;
    }
    function readPdfLiteralToken(text, start) {
        let depth = 0;
        let i = start;
        while (i < text.length) {
            const ch = text[i];
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === '(') {
                depth++;
            }
            else if (ch === ')') {
                depth--;
                if (depth === 0) {
                    return { token: text.substring(start, i + 1), end: i + 1 };
                }
            }
            i++;
        }
        return { token: text.substring(start), end: text.length };
    }
    function readPdfCompositeToken(text, start, openSeq, closeSeq) {
        let depth = 0;
        let i = start;
        while (i < text.length) {
            if (text.substr(i, openSeq.length) === openSeq) {
                depth++;
                i += openSeq.length;
                continue;
            }
            if (text.substr(i, closeSeq.length) === closeSeq) {
                depth--;
                i += closeSeq.length;
                if (depth === 0) {
                    return { token: text.substring(start, i), end: i };
                }
                continue;
            }
            if (text[i] === '(') {
                const lit = readPdfLiteralToken(text, i);
                i = lit.end;
                continue;
            }
            i++;
        }
        return { token: text.substring(start), end: text.length };
    }
    function readPdfHexToken(text, start) {
        let i = start + 1;
        while (i < text.length) {
            if (text[i] === '>') {
                return { token: text.substring(start, i + 1), end: i + 1 };
            }
            i++;
        }
        return { token: text.substring(start), end: text.length };
    }
    function readPdfToken(text, start) {
        const i = skipPdfWhitespaceAndComments(text, start);
        if (i >= text.length)
            return null;
        if (text.substr(i, 2) === '<<')
            return readPdfCompositeToken(text, i, '<<', '>>');
        const ch = text[i];
        if (ch === '[')
            return readPdfCompositeToken(text, i, '[', ']');
        if (ch === '(')
            return readPdfLiteralToken(text, i);
        if (ch === '<')
            return readPdfHexToken(text, i);
        const refMatch = text.slice(i).match(/^(\d+\s+\d+\s+R)\b/);
        if (refMatch)
            return { token: refMatch[1], end: i + refMatch[1].length };
        let end = i;
        while (end < text.length) {
            const next = text[end];
            if (/\s/.test(next) || next === '%' || next === '[' || next === ']' || next === '(' || next === ')' || next === '<' || next === '>' || next === '{' || next === '}' || next === '/') {
                break;
            }
            end++;
        }
        if (ch === '/') {
            end = i + 1;
            while (end < text.length) {
                const next = text[end];
                if (/\s/.test(next) || next === '%' || next === '[' || next === ']' || next === '(' || next === ')' || next === '<' || next === '>' || next === '{' || next === '}' || next === '/') {
                    break;
                }
                end++;
            }
        }
        return { token: text.substring(i, end), end };
    }
    function extractValueTokenAfterKey(text, key) {
        if (!text)
            return null;
        const keyRe = new RegExp(`\\/${key}(?![A-Za-z0-9#])`, 'g');
        let match;
        while ((match = keyRe.exec(text))) {
            const token = readPdfToken(text, match.index + match[0].length);
            if (token && token.token) {
                return token.token.trim();
            }
        }
        return null;
    }
    function extractTopLevelValueToken(text, key) {
        if (!text)
            return null;
        let body = String(text || '').trim();
        if (body.startsWith('<<') && body.endsWith('>>')) {
            body = body.slice(2, -2);
        }
        let index = 0;
        while (index < body.length) {
            const tokenInfo = readPdfToken(body, index);
            if (!tokenInfo || !tokenInfo.token)
                break;
            index = tokenInfo.end;
            const token = tokenInfo.token.trim();
            if (!token.startsWith('/'))
                continue;
            if (decodePdfNameToken(token) !== key)
                continue;
            const valueInfo = readPdfToken(body, index);
            return valueInfo && valueInfo.token ? valueInfo.token.trim() : null;
        }
        return null;
    }
    function parseArrayTokens(arrayText) {
        let content = String(arrayText || '').trim();
        if (content.startsWith('[') && content.endsWith(']')) {
            content = content.slice(1, -1);
        }
        const tokens = [];
        let index = 0;
        while (index < content.length) {
            const tokenInfo = readPdfToken(content, index);
            if (!tokenInfo || !tokenInfo.token)
                break;
            tokens.push(tokenInfo.token.trim());
            index = tokenInfo.end;
        }
        return tokens;
    }
    function normalizeRef(ref) {
        if (!ref)
            return null;
        if (typeof ref === 'string') {
            const m = ref.match(/(\d+)\s+(\d+)/);
            return m ? `${m[1]} ${m[2]}` : null;
        }
        if (typeof ref === 'number') {
            return `${ref} 0`;
        }
        if (typeof ref === 'object' && Number.isFinite(ref.num)) {
            return `${ref.num} ${Number.isFinite(ref.gen) ? ref.gen : 0}`;
        }
        return null;
    }
    function getObjFromMap(ref, params) {
        const objs = params && params.objects;
        if (!objs || typeof objs.get !== 'function')
            return null;
        if (objs.has(ref))
            return objs.get(ref);
        const asNum = parseInt(String(ref), 10);
        if (!Number.isNaN(asNum) && objs.has(asNum))
            return objs.get(asNum);
        const first = String(ref || '').trim().split(/\s+/)[0];
        const fNum = parseInt(first, 10);
        if (!Number.isNaN(fNum) && objs.has(fNum))
            return objs.get(fNum);
        return null;
    }
    async function loadObject(ref, params) {
        const key = normalizeRef(ref);
        if (!key)
            return null;
        const inMap = getObjFromMap(key, params);
        if (inMap)
            return inMap;
        const loader = (typeof window !== 'undefined' && (window.__pdfGetObjectByKey || window.getObjectByKey))
            || (typeof globalThis !== 'undefined' && typeof globalThis.getObjectByKey === 'function' ? globalThis.getObjectByKey : null);
        if (!loader)
            return null;
        return await loader(key);
    }
    function findFirstRef(text) {
        if (!text)
            return null;
        const m = text.match(/(\d+)\s+(\d+)\s+R/);
        return m ? `${m[1]} ${m[2]}` : null;
    }
    function extractTopLevelArrayContent(text) {
        const raw = String(text || '').trim();
        if (!raw.startsWith('['))
            return null;
        let depth = 0;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch === '[') {
                depth++;
            }
            else if (ch === ']') {
                depth--;
                if (depth === 0) {
                    return raw.substring(1, i);
                }
            }
        }
        return null;
    }
    function parseAnnotArrayEntries(annotsText) {
        const entries = [];
        const text = String(annotsText || '');
        let i = 0;
        while (i < text.length) {
            while (i < text.length && /\s/.test(text[i]))
                i++;
            if (i >= text.length)
                break;
            if (text[i] === '%') {
                while (i < text.length && text[i] !== '\n' && text[i] !== '\r')
                    i++;
                continue;
            }
            if (text.substr(i, 2) === '<<') {
                let depth = 0;
                const start = i;
                while (i < text.length) {
                    if (text.substr(i, 2) === '<<') {
                        depth++;
                        i += 2;
                        continue;
                    }
                    if (text.substr(i, 2) === '>>') {
                        depth--;
                        i += 2;
                        if (depth === 0) {
                            entries.push({ ref: '', dict: text.substring(start, i) });
                            break;
                        }
                        continue;
                    }
                    i++;
                }
                continue;
            }
            const refMatch = text.slice(i).match(/^(\d+)\s+(\d+)\s+R\b/);
            if (refMatch) {
                entries.push({ ref: `${refMatch[1]} ${refMatch[2]}`, dict: '' });
                i += refMatch[0].length;
                continue;
            }
            i++;
        }
        return entries;
    }
    function extractAnnotEntries(pageDict, params) {
        annotDebugLog('[ANNOT-DEBUG] extractAnnotEntries called, pageDict:', pageDict);
        if (!pageDict)
            return [];
        let annotsText = extractArrayContent(pageDict, 'Annots');
        annotDebugLog('[ANNOT-DEBUG] extractArrayContent returned:', annotsText);
        if (!annotsText) {
            const ref = pageDict.match(/\/Annots\s+(\d+)\s+(\d+)\s+R/);
            annotDebugLog('[ANNOT-DEBUG] /Annots reference match:', ref);
            if (ref) {
                const key = `${ref[1]} ${ref[2]}`;
                annotDebugLog('[ANNOT-DEBUG] Looking up object with key:', key);
                const obj = getObjFromMap(key, params);
                annotDebugLog('[ANNOT-DEBUG] getObjFromMap returned:', obj ? 'object' : 'null');
                const dict = obj && (obj.dict || obj.raw || obj.decoded || obj.stream || '');
                annotDebugLog('[ANNOT-DEBUG] dict extracted, length:', dict ? dict.length : 0);
                annotsText = extractArrayContent(dict || '', 'Annots') || extractTopLevelArrayContent(dict || '') || dict;
                annotDebugLog('[ANNOT-DEBUG] After indirect lookup, annotsText:', annotsText);
            }
        }
        annotDebugLog('[ANNOT-DEBUG] Final annotsText:', annotsText);
        if (!annotsText)
            return [];
        const parsed = parseAnnotArrayEntries(annotsText);
        if (parsed.length > 1)
            return parsed;
        // Fallback: direct reference scan for array objects that are stored as raw text.
        const refs = [];
        const re = /(\d+)\s+(\d+)\s+R\b/g;
        let m;
        while ((m = re.exec(annotsText))) {
            refs.push({ ref: `${m[1]} ${m[2]}`, dict: '' });
        }
        if (refs.length)
            return refs;
        return parsed;
    }
    async function ensureDecodedStream(obj) {
        if (!obj)
            return '';
        if (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length > 0 && !obj.decoded) {
            obj.decoded = TD.decode(obj._decodedBytes);
        }
        if ((!obj.decoded || obj.decoded.length === 0) && typeof window !== 'undefined' && typeof window.__pdfExtractAndDecodeStream === 'function') {
            const bytes = window.__pdfFileBytes;
            if (bytes) {
                if (!window.__pdfFileText) {
                    window.__pdfFileText = TD.decode(bytes);
                }
                await window.__pdfExtractAndDecodeStream(obj, bytes, window.__pdfFileText);
            }
        }
        if (obj.decoded && obj.decoded.length)
            return obj.decoded;
        if (typeof obj.stream === 'string' && obj.stream.length)
            return obj.stream;
        return '';
    }
    function parseRect(dictStr) {
        const rect = parseNumberArray(dictStr, 'Rect');
        if (!rect || rect.length < 4)
            return null;
        const x0 = rect[0];
        const y0 = rect[1];
        const x1 = rect[2];
        const y1 = rect[3];
        return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
    }
    function isHiddenAnnotation(dictStr) {
        const m = dictStr && dictStr.match(/\/F\s+(\d+)/);
        if (!m)
            return false;
        const flags = parseInt(m[1], 10);
        if (!Number.isFinite(flags))
            return false;
        const INVISIBLE = 1;
        const HIDDEN = 2;
        return (flags & INVISIBLE) !== 0 || (flags & HIDDEN) !== 0;
    }
    function drawWidgetBorderFallback(ctx, dictStr, rect) {
        if (!ctx || !dictStr || !Array.isArray(rect) || rect.length < 4)
            return;
        if (!/\/Subtype\s*\/Widget\b/.test(dictStr))
            return;
        if (!/\/FT\s*\/Btn\b/.test(dictStr))
            return;
        const state = extractWidgetAppearanceState(dictStr);
        if (state && state !== 'Off')
            return;
        const w = Math.max(0, rect[2] - rect[0]);
        const h = Math.max(0, rect[3] - rect[1]);
        if (w <= 0 || h <= 0)
            return;
        ctx.save();
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = 0.75;
        // Keep the stroke inside the annotation rectangle.
        ctx.strokeRect(rect[0] + 0.375, rect[1] + 0.375, Math.max(0, w - 0.75), Math.max(0, h - 0.75));
        ctx.restore();
    }
    function parseAnnotationColor(dictStr, fallback) {
        const values = parseNumberArray(dictStr, 'C') || fallback || [0, 0, 0];
        const r = Math.max(0, Math.min(255, Math.round((values[0] || 0) * 255)));
        const g = Math.max(0, Math.min(255, Math.round((values[1] || 0) * 255)));
        const b = Math.max(0, Math.min(255, Math.round((values[2] || 0) * 255)));
        return `rgb(${r}, ${g}, ${b})`;
    }
    function parseAnnotationStrokeWidth(dictStr, fallback) {
        const bs = dictStr && dictStr.match(/\/BS\s*<<[\s\S]*?\/W\s+(-?\d+(?:\.\d+)?)/);
        if (bs) {
            const w = parseFloat(bs[1]);
            if (Number.isFinite(w) && w > 0)
                return w;
        }
        const border = parseNumberArray(dictStr, 'Border');
        if (border && border.length >= 3 && Number.isFinite(border[2]) && border[2] > 0)
            return border[2];
        return fallback || 1;
    }
    function parseAnnotationOpacity(dictStr, fallback) {
        const m = dictStr && dictStr.match(/\/(?:CA|ca)\s+(-?\d+(?:\.\d+)?)/);
        if (m) {
            const value = parseFloat(m[1]);
            if (Number.isFinite(value))
                return Math.max(0, Math.min(1, value));
        }
        return fallback;
    }
    function parseNestedNumberArrays(dictStr, key) {
        const content = extractArrayContent(dictStr, key);
        if (!content)
            return [];
        const nested = content.match(/\[[^\]]+\]/g) || [];
        const parseNums = (text) => String(text || '').replace(/[\[\]]/g, ' ').trim().split(/[\s,]+/)
            .map((v) => parseFloat(v))
            .filter((v) => Number.isFinite(v));
        if (nested.length) {
            const groups = nested.map(parseNums).filter((nums) => nums.length >= 2);
            if (groups.length > 1 && groups.every((nums) => nums.length === 2)) {
                return [groups.flat()];
            }
            return groups;
        }
        const nums = parseNums(content);
        return nums.length >= 2 ? [nums] : [];
    }
    function renderSimpleVectorAnnotation(ctx, annotDict, rect) {
        if (!ctx || !annotDict || !Array.isArray(rect) || rect.length < 4)
            return false;
        const subtypeMatch = annotDict.match(/\/Subtype\s*\/(\w+)/);
        const subtype = subtypeMatch ? subtypeMatch[1] : '';
        if (!/^(Ink|Square|Circle|Line|Highlight)$/.test(subtype))
            return false;
        const strokeColor = parseAnnotationColor(annotDict, subtype === 'Highlight' ? [1, 1, 0] : [0, 0, 0]);
        const strokeWidth = parseAnnotationStrokeWidth(annotDict, subtype === 'Highlight' ? 0 : 2);
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = strokeColor;
        ctx.fillStyle = strokeColor;
        ctx.lineWidth = strokeWidth;
        if (subtype === 'Ink') {
            const paths = parseNestedNumberArrays(annotDict, 'InkList');
            let drawnPaths = 0;
            let drawnPoints = 0;
            for (const nums of paths) {
                if (nums.length < 4)
                    continue;
                ctx.beginPath();
                ctx.moveTo(nums[0], nums[1]);
                for (let i = 2; i + 1 < nums.length; i += 2) {
                    ctx.lineTo(nums[i], nums[i + 1]);
                }
                ctx.stroke();
                drawnPaths++;
                drawnPoints += Math.floor(nums.length / 2);
            }
            ctx.restore();
            appendAnnotationDebug(`[Annotations] Ink fallback paths=${drawnPaths}, points=${drawnPoints}`);
            return drawnPaths > 0;
        }
        if (subtype === 'Square') {
            ctx.strokeRect(rect[0], rect[1], Math.max(0, rect[2] - rect[0]), Math.max(0, rect[3] - rect[1]));
            ctx.restore();
            return true;
        }
        if (subtype === 'Circle') {
            const cx = (rect[0] + rect[2]) / 2;
            const cy = (rect[1] + rect[3]) / 2;
            const rx = Math.max(0, (rect[2] - rect[0]) / 2);
            const ry = Math.max(0, (rect[3] - rect[1]) / 2);
            ctx.beginPath();
            ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
            return true;
        }
        if (subtype === 'Line') {
            const line = parseNumberArray(annotDict, 'L');
            if (line && line.length >= 4) {
                ctx.beginPath();
                ctx.moveTo(line[0], line[1]);
                ctx.lineTo(line[2], line[3]);
                ctx.stroke();
                ctx.restore();
                return true;
            }
        }
        if (subtype === 'Highlight') {
            const quads = parseNumberArray(annotDict, 'QuadPoints');
            ctx.globalAlpha = parseAnnotationOpacity(annotDict, 0.5);
            const drawQuad = (nums) => {
                const xs = [nums[0], nums[2], nums[4], nums[6]];
                const ys = [nums[1], nums[3], nums[5], nums[7]];
                const x0 = Math.min(...xs);
                const x1 = Math.max(...xs);
                const y0 = Math.min(...ys);
                const y1 = Math.max(...ys);
                ctx.fillRect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
            };
            if (quads && quads.length >= 8) {
                for (let i = 0; i + 7 < quads.length; i += 8) {
                    drawQuad(quads.slice(i, i + 8));
                }
            } else {
                ctx.fillRect(rect[0], rect[1], Math.max(0, rect[2] - rect[0]), Math.max(0, rect[3] - rect[1]));
            }
            ctx.restore();
            return true;
        }
        ctx.restore();
        return false;
    }
    async function resolveResourcesDict(dictStr, params) {
        if (!dictStr)
            return '';
        const indirect = dictStr.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
        if (indirect) {
            const key = `${indirect[1]} ${indirect[2]}`;
            const obj = await loadObject(key, params);
            return obj ? (obj.dict || obj.raw || '') : '';
        }
        const inline = extractDictContent(dictStr, 'Resources');
        return inline || '';
    }
    async function renderAppearance(ctx, annotDict, rect, params) {
        const apDict = extractDictContent(annotDict, 'AP');
        if (!apDict) {
            if (typeof window.__pdfAppendDebug === 'function') {
                window.__pdfAppendDebug(`[Annotations] No /AP dictionary found in annotation`);
            }
            return false;
        }
        if (typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(`[Annotations] Found /AP dictionary, extracting appearance stream`);
        }
        let normalRef = null;
        const direct = apDict.match(/\/N\s+(\d+)\s+(\d+)\s+R/);
        if (direct)
            normalRef = `${direct[1]} ${direct[2]}`;
        if (!normalRef) {
            const nested = extractDictContent(apDict, 'N');
            if (nested) {
                const appearanceState = extractWidgetAppearanceState(annotDict);
                if (appearanceState) {
                    const escapedState = String(appearanceState).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const stateMatch = nested.match(new RegExp(`\\/${escapedState}\\s+(\\d+)\\s+(\\d+)\\s+R`));
                    if (stateMatch) {
                        normalRef = `${stateMatch[1]} ${stateMatch[2]}`;
                    }
                }
                if (!normalRef) {
                    const offMatch = nested.match(/\/Off\s+(\d+)\s+(\d+)\s+R/);
                    if (offMatch) {
                        normalRef = `${offMatch[1]} ${offMatch[2]}`;
                    }
                }
                if (!normalRef) {
                    normalRef = findFirstRef(nested);
                }
            }
            if (!normalRef) {
                normalRef = findFirstRef(apDict);
            }
        }
        if (!normalRef)
            return false;
        const apObj = await loadObject(normalRef, params);
        if (!apObj) {
            if (typeof window.__pdfAppendDebug === 'function') {
                window.__pdfAppendDebug(`[Annotations] Failed to load appearance object ${normalRef}`);
            }
            return false;
        }
        const content = await ensureDecodedStream(apObj);
        annotDebugLog('[ANNOT-DEBUG] Appearance content loaded, length:', content ? content.length : 0);
        if (!content) {
            annotDebugLog('[ANNOT-DEBUG] Appearance stream is EMPTY - returning early');
            if (typeof window.__pdfAppendDebug === 'function') {
                window.__pdfAppendDebug(`[Annotations] Appearance stream is empty`);
            }
            return false;
        }
        annotDebugLog('[ANNOT-DEBUG] Appearance content first 200 chars:', content.substring(0, 200));
        if (typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(`[Annotations] Appearance stream length: ${content.length} bytes`);
        }
        const apDictStr = apObj.dict || apObj.raw || '';
        const bbox = parseNumberArray(apDictStr, 'BBox') || [0, 0, rect[2] - rect[0], rect[3] - rect[1]];
        const rectW = Math.max(1e-3, rect[2] - rect[0]);
        const rectH = Math.max(1e-3, rect[3] - rect[1]);
        const formMatrix = parseNumberArray(apDictStr, 'Matrix');
        const formMtx = (formMatrix && formMatrix.length >= 6)
            ? [formMatrix[0], formMatrix[1], formMatrix[2], formMatrix[3], formMatrix[4], formMatrix[5]]
            : IDENTITY;
        // Map appearance space into annotation rect:
        //   T = Translate(rect) * Scale(rect/bbox) * Translate(-bbox.min) * formMatrix
        const sx = rectW / Math.max(1e-3, (bbox[2] - bbox[0]));
        const sy = rectH / Math.max(1e-3, (bbox[3] - bbox[1]));
        const translateRect = [1, 0, 0, 1, rect[0], rect[1]];
        const scaleMtx = [sx, 0, 0, sy, 0, 0];
        const translateBBox = [1, 0, 0, 1, -bbox[0], -bbox[1]];
        const composed = mult(mult(mult(translateRect, scaleMtx), translateBBox), formMtx);
        const fontCache = (typeof window !== 'undefined' && window.fontCache instanceof Map) ? window.fontCache : new Map();
        const resources = await resolveResourcesDict(apDictStr, params);
        if (resources && typeof window !== 'undefined' && typeof window.cacheFontsFromResources === 'function') {
            try {
                await window.cacheFontsFromResources(resources, normalRef);
            }
            catch (_e) { }
        }
        const resourceStack = resources ? [resources] : [];
        const helper = (typeof window !== 'undefined' && typeof window.preparePageImageResources === 'function')
            ? await window.preparePageImageResources({
                content,
                fontCache,
                width: rectW,
                height: rectH,
                objects: params.objects,
                fileBytes: window.__pdfFileBytes,
                pageDict: apDictStr || '',
                resources: resourceStack[0] || '',
                resourceStack
            }, ctx)
            : null;
        if (typeof window === 'undefined' || typeof window.tokenize !== 'function' || typeof window.processCommands !== 'function')
            return false;
        const tokens = window.tokenize(content);
        // NOTE: Don't inject the transform as a 'cm' operator - apply it to the canvas context instead
        // This avoids double transformation issues
        const fonts = (typeof window.buildFontMapFromCache === 'function')
            ? window.buildFontMapFromCache(fontCache)
            : {};
        annotDebugLog('[ANNOT-DEBUG] fonts object keys:', JSON.stringify(Object.keys(fonts)));
        annotDebugLog('[ANNOT-DEBUG] fontCache size:', fontCache ? fontCache.size : 0);
        annotDebugLog('[ANNOT-DEBUG] resources first 300:', resources ? resources.substring(0, 300) : 'none');
        annotDebugLog('[ANNOT-DEBUG] canvas.width:', ctx.canvas ? ctx.canvas.width : 'N/A', 'canvas.height:', ctx.canvas ? ctx.canvas.height : 'N/A');
        annotDebugLog('[ANNOT-DEBUG] Clipping to rect:', rect[0], rect[1], rectW, rectH);
        const ctm = ctx.getTransform ? ctx.getTransform() : null;
        annotDebugLog('[ANNOT-DEBUG] Current canvas transform:', ctm ? `[${ctm.a}, ${ctm.b}, ${ctm.c}, ${ctm.d}, ${ctm.e}, ${ctm.f}]` : 'N/A');
        ctx.save();
        // Clip to annotation rectangle in page space before applying the appearance transform
        ctx.beginPath();
        ctx.rect(rect[0], rect[1], rectW, rectH);
        ctx.clip();
        // Apply the composed transformation to map from appearance space to page space
        annotDebugLog('[ANNOT-DEBUG] Transform matrix:', composed);
        annotDebugLog('[ANNOT-DEBUG] Rect:', rect, 'BBox:', bbox);
        ctx.transform(composed[0], composed[1], composed[2], composed[3], composed[4], composed[5]);
        annotDebugLog('[ANNOT-DEBUG] Calling processCommands with', tokens.length, 'tokens');
        // WORKAROUND: Force opacity to 1 to fix FreeText with CA=0 bug
        ctx.globalAlpha = 1;
        await window.processCommands(tokens, ctx, null, fonts, helper || undefined);
        annotDebugLog('[ANNOT-DEBUG] processCommands completed');
        ctx.restore();
        return true;
    }

    // FreeText annotation renderer with fallback to text rendering
    async function renderFreeTextAnnotation(ctx, annotDict, rect, params) {
        annotDebugLog('[ANNOT-DEBUG] renderFreeTextAnnotation CALLED');
        if (typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(`[FreeText] renderFreeTextAnnotation called`);
        }

        // TEMP: Skip appearance stream rendering due to CA=0 bug, use fallback instead
        // annotDebugLog('[ANNOT-DEBUG] Calling renderAppearance');
        // await renderAppearance(ctx, annotDict, rect, params);
        // annotDebugLog('[ANNOT-DEBUG] renderAppearance completed');

        // Fallback text rendering code (using this instead of broken appearance stream)
        const contentsToken = extractValueTokenAfterKey(annotDict, 'Contents');
        const contents = decodePdfTextToken(contentsToken);

        if (typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(`[FreeText] Contents token: ${contentsToken}, decoded: ${contents}`);
        }

        if (!contents) {
            if (typeof window.__pdfAppendDebug === 'function') {
                window.__pdfAppendDebug(`[FreeText] No contents to render`);
            }
            return false;
        }

        // Parse default appearance (DA) for font and size
        const daToken = extractValueTokenAfterKey(annotDict, 'DA');
        const da = decodePdfTextToken(daToken) || '/Helv 12 Tf 0 0 0 rg';

        // Extract font size from DA string (e.g., "/Helv 12 Tf")
        const fontSizeMatch = da.match(/(\d+(?:\.\d+)?)\s+Tf/);
        const fontSize = fontSizeMatch ? parseFloat(fontSizeMatch[1]) : 12;

        // Extract font family from DA string
        const fontFamilyMatch = da.match(/\/(\w+)\s+[\d.]+\s+Tf/);
        let fontFamily = fontFamilyMatch ? fontFamilyMatch[1] : 'Helvetica';

        // Map PDF font names to web fonts
        const fontMap = {
            'Helv': 'Helvetica, Arial, sans-serif',
            'Arial': 'Arial, sans-serif',
            'Cour': 'Courier, monospace',
            'Courier': 'Courier, monospace',
            'Times': 'Times New Roman, serif',
            'Symbol': 'Symbol',
            'ZapfDingbats': 'ZapfDingbats'
        };
        fontFamily = fontMap[fontFamily] || fontFamily || 'Arial';

        // Extract color from DA string (e.g., "0 0 0 rg" for black)
        const colorMatch = da.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/);
        let color = '#000000';
        if (colorMatch) {
            const r = Math.round(parseFloat(colorMatch[1]) * 255);
            const g = Math.round(parseFloat(colorMatch[2]) * 255);
            const b = Math.round(parseFloat(colorMatch[3]) * 255);
            color = `rgb(${r}, ${g}, ${b})`;
        }

        // Render the text
        ctx.save();
        ctx.font = `${fontSize}px ${fontFamily}`;
        ctx.fillStyle = color;
        ctx.textBaseline = 'top';

        // FreeText uses top-left origin, but PDF uses bottom-left
        // rect = [left, bottom, right, top]
        const x = rect[0];
        const y = rect[3]; // Use top of rect
        const width = rect[2] - rect[0];
        const height = rect[3] - rect[1];

        // Transform to render text right-side up
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(1, -1); // Flip vertically

        // Simple text wrapping
        const lines = contents.split('\n');
        let yOffset = 0;
        for (const line of lines) {
            if (yOffset > height) break;
            ctx.fillText(line, 0, yOffset, width);
            yOffset += fontSize * 1.2; // Line height
        }

        ctx.restore();
        ctx.restore();

        if (typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(`[FreeText] Rendered text: "${contents.substring(0, 50)}..." at [${rect}]`);
        }

        return true;
    }

    window.renderAnnotations = async function renderAnnotations(params, outContainer, onNavigate) {
        annotDebugLog('[ANNOT-DEBUG] renderAnnotations ENTERED');
        annotDebugLog('[ANNOT-DEBUG] __pdfAppendDebug exists?', typeof window.__pdfAppendDebug);
        annotDebugLog('[ANNOT-DEBUG] params.objects exists?', !!(params && params.objects));
        annotDebugLog('[ANNOT-DEBUG] params.objects type:', params && params.objects ? typeof params.objects : 'N/A');
        annotDebugLog('[ANNOT-DEBUG] params.objects size:', params && params.objects && params.objects.size ? params.objects.size : 0);
        const pageDict = params && typeof params.pageDict === 'string' ? params.pageDict : '';
        if (outContainer) {
            outContainer.__pdfLoadedAnnotationRenderState = { params, onNavigate };
        }
        annotDebugLog('[ANNOT-DEBUG] pageDict length:', pageDict.length);
        const annots = extractAnnotEntries(pageDict, params);
        annotDebugLog('[ANNOT-DEBUG] extractAnnotEntries returned:', annots.length, 'annotations');
        appendAnnotationDebug(`[Annotations] page=${(params && params.pageIndex != null) ? params.pageIndex + 1 : '?'} pageDict=${pageDict.length} chars extracted=${annots.length}`);
        if (!annots.length)
            return;
        const mainCanvas = outContainer && outContainer.querySelector
            ? (outContainer.querySelector('canvas.pdf-main-canvas') || outContainer.querySelector('canvas[data-render-role="main"]') || outContainer.querySelector('canvas'))
            : null;
        if (!mainCanvas)
            return;
        if (typeof getComputedStyle === 'function' && getComputedStyle(outContainer).position === 'static') {
            outContainer.style.position = 'relative';
        }
        const configureLayerCanvas = (canvas, className, zIndex, blendMode) => {
            canvas.className = className;
            canvas.style.position = 'absolute';
            canvas.style.pointerEvents = 'none';
            canvas.style.zIndex = String(zIndex);
            canvas.style.mixBlendMode = blendMode || '';
            canvas.width = targetBitmapWidth;
            canvas.height = targetBitmapHeight;
            canvas.style.width = mainCanvas.style.width || `${mainCanvas.width}px`;
            canvas.style.height = mainCanvas.style.height || `${mainCanvas.height}px`;
            canvas.style.left = `${cssLeft}px`;
            canvas.style.top = `${cssTop}px`;
            return canvas.getContext('2d');
        };
        const findDirectCanvas = (className) => {
            try {
                return outContainer.querySelector(`:scope > canvas.${className}`);
            }
            catch (_) {
                return Array.from(outContainer.children || []).find((el) => el && el.classList && el.classList.contains(className)) || null;
            }
        };
        let canvas = null;
        try {
            canvas = outContainer.querySelector(':scope > canvas.loaded-annotation-layer');
        }
        catch (_) {
            canvas = Array.from(outContainer.children || []).find((el) => el && el.classList && el.classList.contains('loaded-annotation-layer')) || null;
        }
        if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.className = 'loaded-annotation-layer';
            canvas.style.position = 'absolute';
            canvas.style.pointerEvents = 'none';
            canvas.style.zIndex = '12';
            outContainer.appendChild(canvas);
        }
        let highlightCanvas = findDirectCanvas('loaded-highlight-layer');
        if (!highlightCanvas) {
            highlightCanvas = document.createElement('canvas');
            outContainer.insertBefore(highlightCanvas, canvas);
        }
        const containerRect = outContainer.getBoundingClientRect();
        const pageRect = mainCanvas.getBoundingClientRect();
        const relScaleX = outContainer.offsetWidth ? (containerRect.width / outContainer.offsetWidth) : 1;
        const relScaleY = outContainer.offsetHeight ? (containerRect.height / outContainer.offsetHeight) : 1;
        let targetBitmapWidth = Math.max(1, Math.round(pageRect.width || mainCanvas.width || 1));
        let targetBitmapHeight = Math.max(1, Math.round(pageRect.height || mainCanvas.height || 1));
        // pageRect is the main canvas's CSS display size, which the viewer scales
        // by a CSS transform when zooming — so it grows WITHOUT BOUND as the user
        // zooms in. Sizing the annotation/highlight BACKING STORE to it allocated
        // ever-larger canvases per page (e.g. 67 MB each at 3x zoom) and crashed
        // the renderer on a long document. The main canvas bitmap is already
        // DPR/zoom-capped (see getViewerRenderScaleCap / MAX_CANVAS_PIXELS), and an
        // overlay never needs finer resolution than the page it annotates — clamp
        // to it. CSS still scales both layers together, so they stay aligned.
        if (mainCanvas.width > 0 && targetBitmapWidth > mainCanvas.width) targetBitmapWidth = mainCanvas.width;
        if (mainCanvas.height > 0 && targetBitmapHeight > mainCanvas.height) targetBitmapHeight = mainCanvas.height;
        const cssLeft = Number.isFinite(mainCanvas.offsetLeft)
            ? mainCanvas.offsetLeft
            : ((pageRect.left - containerRect.left) / (relScaleX || 1));
        const cssTop = Number.isFinite(mainCanvas.offsetTop)
            ? mainCanvas.offsetTop
            : ((pageRect.top - containerRect.top) / (relScaleY || 1));
        const ctx = configureLayerCanvas(canvas, 'loaded-annotation-layer', 12, '');
        const highlightCtx = configureLayerCanvas(highlightCanvas, 'loaded-highlight-layer', 11, 'multiply');
        if (!ctx || !highlightCtx)
            return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        highlightCtx.clearRect(0, 0, highlightCanvas.width, highlightCanvas.height);
        const scale = (params && params.width) ? (canvas.width / params.width) : 1;
        const applyPageTransform = (targetCtx, targetCanvas) => {
            targetCtx.save();
            if (typeof targetCtx.setTransform === 'function') {
                targetCtx.setTransform(1, 0, 0, 1, 0, 0);
            }
            targetCtx.translate(0, targetCanvas.height);
            targetCtx.scale(scale, -scale);
        };
        applyPageTransform(ctx, canvas);
        applyPageTransform(highlightCtx, highlightCanvas);
        const pageBox = Array.isArray(params === null || params === void 0 ? void 0 : params.pageBox) ? params.pageBox : null;
        const offsetX = pageBox ? pageBox[0] || 0 : 0;
        const offsetY = pageBox ? pageBox[1] || 0 : 0;
        if (offsetX !== 0 || offsetY !== 0) {
            ctx.translate(-offsetX, -offsetY);
            highlightCtx.translate(-offsetX, -offsetY);
        }

        // Remove old link overlays
        const oldLinks = outContainer.querySelectorAll('.pdf-link-overlay');
        oldLinks.forEach(link => link.remove());

        annotDebugLog('[ANNOT-DEBUG] Starting annotation loop, count:', annots.length);
        for (const entry of annots) {
            annotDebugLog('[ANNOT-DEBUG] Processing annotation entry:', entry);
            const ref = entry && entry.ref ? entry.ref : '';
            annotDebugLog('[ANNOT-DEBUG] Loading annotation object with ref:', ref);
            const annotObj = ref ? await loadObject(ref, params) : null;
            annotDebugLog('[ANNOT-DEBUG] Loaded annotation object:', annotObj ? 'yes' : 'no');
            if (ref && !annotObj) {
                if (typeof window.__pdfAppendDebug === 'function') {
                    window.__pdfAppendDebug(`[Annotations] Failed to load annotation object ${ref}`);
                }
                continue;
            }
            const dictStr = (annotObj && (annotObj.dict || annotObj.raw || '')) || (entry && entry.dict) || '';
            annotDebugLog('[ANNOT-DEBUG] dictStr length:', dictStr.length, 'first 200 chars:', dictStr.substring(0, 200));
            const subtypeMatch = dictStr.match(/\/Subtype\s*\/(\w+)/);
            const subtype = subtypeMatch ? subtypeMatch[1] : '';
            annotDebugLog('[ANNOT-DEBUG] /Subtype match:', subtypeMatch ? subtypeMatch[1] : 'not found');
            if (/\/Subtype\s*\/Popup\b/.test(dictStr))
                continue;
            if (isHiddenAnnotation(dictStr))
                continue;
            const rect = parseRect(dictStr);
            annotDebugLog('[ANNOT-DEBUG] Parsed rect:', rect);
            if (!rect) {
                if (typeof window.__pdfAppendDebug === 'function') {
                    window.__pdfAppendDebug(`[Annotations] No /Rect found for annotation ${ref || 'inline'}`);
                }
                continue;
            }
            if (typeof window.__pdfAppendDebug === 'function') {
                window.__pdfAppendDebug(`[Annotations] Rendering annotation ${ref || 'inline'} at rect [${rect.join(', ')}]`);
            }

            const actionState = getPdfActionState();
            const hiddenByState = ref ? !!actionState.hiddenTargets.get(actionStateKeyForRef(ref)) : false;
            if (hiddenByState)
                continue;

            // Handle Link annotations
            const isLink = /\/Subtype\s*\/Link\b/.test(dictStr);
            if (isLink) {
                const action = await extractAnnotationAction(dictStr, params);
                if (action && (action.destKey || action.uri || action.actionType === 'Hide' || action.actionType === 'SubmitForm' || action.actionType === 'ResetForm')) {
                    action.annotationRef = ref || '';
                    createLinkOverlay(rect, action, params, outContainer, onNavigate);
                }
            }
            const multimediaSubtypeMatch = dictStr.match(/\/Subtype\s*\/(Screen|Movie|Sound|RichMedia|3D)\b/);
            if (multimediaSubtypeMatch) {
                const action = await extractAnnotationAction(dictStr, params);
                action.annotationRef = ref || '';
                createMultimediaOverlay(rect, action, params, outContainer, onNavigate, multimediaSubtypeMatch[1]);
            }

            // Handle FreeText annotations with fallback text rendering
            const isFreeText = /\/Subtype\s*\/FreeText\b/.test(dictStr);
            annotDebugLog('[ANNOT-DEBUG] FreeText check: isFreeText=', isFreeText);
            if (typeof window.__pdfAppendDebug === 'function') {
                window.__pdfAppendDebug(`[Annotations] Checking annotation: isFreeText=${isFreeText}, dictStr=${dictStr.substring(0, 200)}`);
            }
            if (isFreeText) {
                annotDebugLog('[ANNOT-DEBUG] ENTERING FreeText rendering block');
                if (typeof window.__pdfAppendDebug === 'function') {
                    window.__pdfAppendDebug(`[FreeText] DETECTED! Calling renderFreeTextAnnotation`);
                }
                await renderFreeTextAnnotation(ctx, dictStr, rect, params);
            } else {
                const targetCtx = subtype === 'Highlight' ? highlightCtx : ctx;
                if (subtype === 'Highlight') {
                    const renderedAppearance = await renderAppearance(targetCtx, dictStr, rect, params);
                    if (!renderedAppearance) {
                        renderSimpleVectorAnnotation(targetCtx, dictStr, rect);
                    }
                } else {
                    const renderedVector = renderSimpleVectorAnnotation(targetCtx, dictStr, rect);
                    if (!renderedVector) {
                        await renderAppearance(targetCtx, dictStr, rect, params);
                    }
                }
                drawWidgetBorderFallback(targetCtx, dictStr, rect);
            }
        }
        highlightCtx.restore();
        ctx.restore();
    };

    window.__pdfRefreshLoadedAnnotationLayer = async function __pdfRefreshLoadedAnnotationLayer(container) {
        if (!container || !container.__pdfLoadedAnnotationRenderState || typeof window.renderAnnotations !== 'function')
            return null;
        const state = container.__pdfLoadedAnnotationRenderState;
        return window.renderAnnotations(state.params, container, state.onNavigate);
    };
    window.__pdfRefreshLoadedAnnotationLayers = async function __pdfRefreshLoadedAnnotationLayers(root) {
        const scope = root && root.querySelectorAll ? root : document;
        const nodes = Array.from(scope.querySelectorAll ? scope.querySelectorAll('[data-page-key], .pdf-page') : []);
        if (root && root.__pdfLoadedAnnotationRenderState && !nodes.includes(root)) {
            nodes.unshift(root);
        }
        const seen = new Set();
        const calls = [];
        for (const node of nodes) {
            if (!node || seen.has(node) || !node.__pdfLoadedAnnotationRenderState)
                continue;
            seen.add(node);
            calls.push(window.__pdfRefreshLoadedAnnotationLayer(node));
        }
        return Promise.all(calls);
    };

    function parseDestTokenFromText(text, key) {
        const token = extractValueTokenAfterKey(text, key);
        if (!token)
            return null;
        if (isIndirectRefToken(token) || token.startsWith('/') || token.startsWith('(') || token.startsWith('<'))
            return token;
        return null;
    }
    function isIndirectRefToken(token) {
        return /^\d+\s+\d+\s+R$/.test(String(token || '').trim());
    }

    function parsePageRefFromDestArrayText(destContent) {
        if (!destContent)
            return null;
        const pageRefMatch = destContent.match(/(\d+)\s+(\d+)\s+R/);
        return pageRefMatch ? `${pageRefMatch[1]} ${pageRefMatch[2]}` : null;
    }

    function decodePdfLiteralString(str) {
        if (!str || str[0] !== '(' || str[str.length - 1] !== ')')
            return String(str || '');
        const body = str.slice(1, -1);
        let out = '';
        for (let i = 0; i < body.length; i++) {
            const ch = body[i];
            if (ch !== '\\') {
                out += ch;
                continue;
            }
            if (i + 1 >= body.length)
                break;
            const n = body[++i];
            if (n === 'n')
                out += '\n';
            else if (n === 'r')
                out += '\r';
            else if (n === 't')
                out += '\t';
            else if (n === 'b')
                out += '\b';
            else if (n === 'f')
                out += '\f';
            else if (/[0-7]/.test(n)) {
                let oct = n;
                for (let k = 0; k < 2 && i + 1 < body.length && /[0-7]/.test(body[i + 1]); k++) {
                    oct += body[++i];
                }
                out += String.fromCharCode(parseInt(oct, 8));
            }
            else {
                out += n;
            }
        }
        return out;
    }
    function decodePdfHexString(str) {
        const token = String(str || '').trim();
        if (!token.startsWith('<') || !token.endsWith('>') || token.startsWith('<<'))
            return token;
        let hex = token.slice(1, -1).replace(/\s+/g, '');
        if (hex.length % 2 === 1)
            hex += '0';
        const bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < hex.length; i += 2) {
            bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16) || 0;
        }
        if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
            let out = '';
            for (let i = 2; i + 1 < bytes.length; i += 2) {
                out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
            }
            return out;
        }
        if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
            let out = '';
            for (let i = 2; i + 1 < bytes.length; i += 2) {
                out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
            }
            return out;
        }
        return TD.decode(bytes);
    }

    function decodePdfNameToken(tok) {
        let s = String(tok || '').trim();
        if (s.startsWith('/'))
            s = s.slice(1);
        return s.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }
    function decodePdfTextToken(tok) {
        const token = String(tok || '').trim();
        if (!token)
            return '';
        if (token.startsWith('('))
            return decodePdfLiteralString(token);
        if (token.startsWith('<') && !token.startsWith('<<'))
            return decodePdfHexString(token);
        if (token.startsWith('/'))
            return decodePdfNameToken(token);
        if (token === 'true' || token === 'false')
            return token;
        return token;
    }
    function parsePdfIntegerToken(token, fallback = 0) {
        const n = parseInt(String(token || '').trim(), 10);
        return Number.isFinite(n) ? n : fallback;
    }
    function parsePdfBooleanToken(token, fallback = false) {
        if (token === 'true')
            return true;
        if (token === 'false')
            return false;
        return fallback;
    }

    function decodeUriComponentSafe(value) {
        const normalized = String(value || '').replace(/\+/g, ' ');
        try {
            return decodeURIComponent(normalized);
        }
        catch (_e) {
            return normalized;
        }
    }

    function parseFragmentParams(fragment) {
        const out = new Map();
        const parts = String(fragment || '').split(/[&;]/);
        for (const part of parts) {
            if (!part)
                continue;
            const eqIdx = part.indexOf('=');
            if (eqIdx < 0) {
                const k = decodeUriComponentSafe(part).trim().toLowerCase();
                if (k)
                    out.set(k, '');
                continue;
            }
            const key = decodeUriComponentSafe(part.slice(0, eqIdx)).trim().toLowerCase();
            const value = decodeUriComponentSafe(part.slice(eqIdx + 1)).trim();
            if (key)
                out.set(key, value);
        }
        return out;
    }

    function pageKeyFromPageNumber(pageNumber, params) {
        const n = parseInt(String(pageNumber || ''), 10);
        if (!Number.isFinite(n) || n < 1)
            return null;
        const pages = Array.isArray(params === null || params === void 0 ? void 0 : params.pages) ? params.pages : [];
        const target = pages[n - 1];
        if (!target)
            return null;
        if (Number.isFinite(target.num))
            return `${target.num} ${Number.isFinite(target.gen) ? target.gen : 0}`;
        return normalizeRef(target);
    }

    function findPageIndexByKey(pageKey, params) {
        const targetKey = normalizeRef(pageKey);
        if (!targetKey)
            return -1;
        const pages = Array.isArray(params === null || params === void 0 ? void 0 : params.pages) ? params.pages : [];
        return pages.findIndex((page) => normalizeRef(page) === targetKey);
    }

    function pageKeyFromIndex(index, params) {
        const pages = Array.isArray(params === null || params === void 0 ? void 0 : params.pages) ? params.pages : [];
        if (!Number.isFinite(index) || index < 0 || index >= pages.length)
            return null;
        return normalizeRef(pages[index]);
    }
    function getPdfActionState() {
        if (typeof window === 'undefined')
            return { hiddenTargets: new Map() };
        if (!window.__pdfActionState || typeof window.__pdfActionState !== 'object') {
            window.__pdfActionState = { hiddenTargets: new Map() };
        }
        if (!(window.__pdfActionState.hiddenTargets instanceof Map)) {
            window.__pdfActionState.hiddenTargets = new Map();
        }
        return window.__pdfActionState;
    }
    function actionStateKeyForRef(ref) {
        const key = normalizeRef(ref);
        return key ? `ref:${key}` : '';
    }
    function actionStateKeyForName(name) {
        const value = String(name || '').trim();
        return value ? `name:${value}` : '';
    }
    function getHiddenStateForIdentifiers(identifiers) {
        const state = getPdfActionState();
        for (const identifier of identifiers) {
            if (!identifier)
                continue;
            if (state.hiddenTargets.has(identifier)) {
                return !!state.hiddenTargets.get(identifier);
            }
        }
        return false;
    }
    function readFieldIdentifiers(field) {
        if (!field)
            return [];
        return [
            actionStateKeyForRef(field.sourceRef),
            actionStateKeyForRef(field.fieldRef),
            actionStateKeyForName(field.qualifiedName),
            actionStateKeyForName(field.fieldName),
            actionStateKeyForName(field.mappingName),
            actionStateKeyForName(field.altName)
        ].filter(Boolean);
    }
    function isFieldHiddenByState(field) {
        return getHiddenStateForIdentifiers(readFieldIdentifiers(field));
    }
    async function resolvePdfTokenToString(token, params, depth = 0) {
        if (!token || depth > 4)
            return '';
        if (isIndirectRefToken(token)) {
            const obj = await loadObject(token, params);
            if (!obj)
                return '';
            const raw = String(obj.dict || obj.raw || '').trim();
            if (!raw)
                return '';
            const nested = extractValueTokenAfterKey(raw, 'N') || extractValueTokenAfterKey(raw, 'URI') || extractValueTokenAfterKey(raw, 'F');
            if (nested && nested !== token) {
                return await resolvePdfTokenToString(nested, params, depth + 1);
            }
            const literal = raw.match(/\((?:\\.|[^\\)])*\)/);
            if (literal)
                return decodePdfLiteralString(literal[0]);
            const hex = raw.match(/<([0-9A-Fa-f\s]+)>/);
            if (hex)
                return decodePdfHexString(hex[0]);
            if (raw.startsWith('/'))
                return decodePdfNameToken(raw.split(/\s+/)[0]);
            return raw;
        }
        return decodePdfTextToken(token);
    }
    async function extractActionDictionaryString(dictStr, params) {
        let actionDict = extractDictContent(dictStr, 'A');
        if (!actionDict) {
            const actionRef = parseDestTokenFromText(dictStr, 'A');
            if (actionRef && isIndirectRefToken(actionRef)) {
                const actionObj = await loadObject(actionRef, params);
                actionDict = actionObj ? (actionObj.dict || actionObj.raw || '') : '';
            }
        }
        if (!actionDict && /\/S\s*\/[A-Za-z]/.test(String(dictStr || ''))) {
            actionDict = String(dictStr || '');
        }
        return actionDict || '';
    }
    async function extractAdditionalActionDictionaryString(dictStr, params) {
        const aaDict = extractDictContent(dictStr, 'AA');
        if (!aaDict)
            return '';
        const preferredKeys = ['U', 'D', 'C', 'E', 'X'];
        for (const key of preferredKeys) {
            const nested = extractDictContent(aaDict, key);
            if (nested)
                return nested;
            const refToken = extractValueTokenAfterKey(aaDict, key);
            if (refToken && isIndirectRefToken(refToken)) {
                const actionObj = await loadObject(refToken, params);
                const raw = actionObj ? String(actionObj.dict || actionObj.raw || '') : '';
                if (raw)
                    return raw;
            }
        }
        return '';
    }
    function resolveActionFlags(actionDict) {
        return parsePdfIntegerToken(extractValueTokenAfterKey(actionDict, 'Flags'), 0);
    }
    async function resolveActionTargetTokens(actionDict, key, params) {
        const token = extractValueTokenAfterKey(actionDict, key);
        if (!token)
            return [];
        if (token.startsWith('[')) {
            return parseArrayTokens(token);
        }
        if (isIndirectRefToken(token)) {
            const obj = await loadObject(token, params);
            const raw = obj ? String(obj.dict || obj.raw || '').trim() : '';
            if (raw.startsWith('['))
                return parseArrayTokens(raw);
        }
        return [token];
    }
    async function resolveActionFileSpecUrl(actionDict, params) {
        const fileToken = extractValueTokenAfterKey(actionDict, 'F');
        if (!fileToken)
            return '';
        if (fileToken.startsWith('(') || fileToken.startsWith('<'))
            return decodePdfTextToken(fileToken);
        if (isIndirectRefToken(fileToken)) {
            const obj = await loadObject(fileToken, params);
            const raw = obj ? String(obj.dict || obj.raw || '').trim() : '';
            if (!raw)
                return '';
            const nestedUF = extractValueTokenAfterKey(raw, 'UF');
            if (nestedUF)
                return await resolvePdfTokenToString(nestedUF, params);
            const nestedF = extractValueTokenAfterKey(raw, 'F');
            if (nestedF)
                return await resolvePdfTokenToString(nestedF, params);
            return '';
        }
        if (fileToken.startsWith('<<')) {
            const nestedUF = extractValueTokenAfterKey(fileToken, 'UF');
            if (nestedUF)
                return await resolvePdfTokenToString(nestedUF, params);
            const nestedF = extractValueTokenAfterKey(fileToken, 'F');
            if (nestedF)
                return await resolvePdfTokenToString(nestedF, params);
        }
        return decodePdfTextToken(fileToken);
    }
    async function resolveActionHideTargets(actionDict, params) {
        const targetToken = extractValueTokenAfterKey(actionDict, 'T');
        if (!targetToken)
            return [];
        if (targetToken.startsWith('[')) {
            return parseArrayTokens(targetToken);
        }
        return [targetToken];
    }
    async function resolveFieldHierarchy(widgetEntry, widgetDict, params) {
        const chain = [];
        let currentDict = String(widgetDict || '');
        let currentRef = widgetEntry && widgetEntry.ref ? widgetEntry.ref : '';
        const visited = new Set();
        while (currentDict) {
            chain.push({ ref: currentRef || '', dict: currentDict });
            const parentRef = extractValueTokenAfterKey(currentDict, 'Parent');
            if (!parentRef || !isIndirectRefToken(parentRef) || visited.has(parentRef))
                break;
            visited.add(parentRef);
            const parentObj = await loadObject(parentRef, params);
            if (!parentObj)
                break;
            currentDict = String(parentObj.dict || parentObj.raw || '');
            currentRef = parentRef;
        }
        return chain;
    }
    function findInheritedFieldToken(chain, key) {
        for (const node of chain) {
            const token = extractTopLevelValueToken(node.dict, key);
            if (token)
                return token;
        }
        return null;
    }
    function buildQualifiedFieldName(chain) {
        const parts = [];
        for (let i = chain.length - 1; i >= 0; i--) {
            const token = extractTopLevelValueToken(chain[i].dict, 'T');
            const part = decodePdfTextToken(token);
            if (part)
                parts.push(part);
        }
        return parts.join('.');
    }
    function findOwningFieldRef(chain) {
        for (const node of chain) {
            if (extractTopLevelValueToken(node.dict, 'FT') || extractTopLevelValueToken(node.dict, 'T') || extractTopLevelValueToken(node.dict, 'Kids')) {
                return node.ref || '';
            }
        }
        return (chain[0] && chain[0].ref) || '';
    }
    function extractButtonCaption(dictStr) {
        const mkDict = extractDictContent(dictStr, 'MK');
        if (!mkDict)
            return '';
        const caToken = extractTopLevelValueToken(mkDict, 'CA');
        return decodePdfTextToken(caToken);
    }
    function extractChoiceOptions(optionToken) {
        if (!optionToken)
            return [];
        const entries = parseArrayTokens(optionToken);
        const options = [];
        let index = 0;
        for (const entry of entries) {
            if (entry.startsWith('[')) {
                const pair = parseArrayTokens(entry);
                const exportValue = decodePdfTextToken(pair[0] || '');
                const display = decodePdfTextToken(pair[1] || pair[0] || '');
                options.push({
                    display: display || exportValue || `Option ${index + 1}`,
                    value: exportValue || display || `opt${index + 1}`
                });
            }
            else {
                const value = decodePdfTextToken(entry);
                options.push({
                    display: value || `Option ${index + 1}`,
                    value: value || `opt${index + 1}`
                });
            }
            index++;
        }
        return options;
    }
    function extractWidgetAppearanceState(dictStr) {
        const asToken = extractValueTokenAfterKey(dictStr, 'AS');
        return decodePdfTextToken(asToken);
    }
    function normalizeFieldValueToken(token) {
        const value = decodePdfTextToken(token);
        return value === 'Off' ? '' : value;
    }

    async function resolveUriTokenToString(uriToken, params, depth = 0) {
        return await resolvePdfTokenToString(uriToken, params, depth);
    }

    async function resolveActionTokenToString(token, params, depth = 0) {
        return await resolvePdfTokenToString(token, params, depth);
    }

    async function resolveNamedActionDestination(actionDict, params) {
        if (!actionDict)
            return null;
        const nameToken = parseDestTokenFromText(actionDict, 'N');
        const actionName = await resolveActionTokenToString(nameToken, params);
        if (!actionName)
            return null;
        switch (String(actionName).trim()) {
            case 'FirstPage':
                return pageKeyFromIndex(0, params);
            case 'LastPage': {
                const pages = Array.isArray(params === null || params === void 0 ? void 0 : params.pages) ? params.pages : [];
                return pageKeyFromIndex(pages.length - 1, params);
            }
            case 'NextPage': {
                const currentIndex = findPageIndexByKey(params === null || params === void 0 ? void 0 : params.currentPageKey, params);
                return currentIndex >= 0 ? pageKeyFromIndex(currentIndex + 1, params) : null;
            }
            case 'PrevPage': {
                const currentIndex = findPageIndexByKey(params === null || params === void 0 ? void 0 : params.currentPageKey, params);
                return currentIndex >= 0 ? pageKeyFromIndex(currentIndex - 1, params) : null;
            }
            default:
                return null;
        }
    }

    async function resolveUriFragmentDestination(uri, params) {
        if (!uri)
            return null;
        const text = String(uri);
        const hashIdx = text.indexOf('#');
        if (hashIdx < 0)
            return null;
        const fragment = text.slice(hashIdx + 1).trim();
        if (!fragment)
            return null;
        const paramsMap = parseFragmentParams(fragment);
        const page = paramsMap.get('page');
        if (page) {
            const pageKey = pageKeyFromPageNumber(page, params);
            if (pageKey)
                return pageKey;
        }
        const namedDest = paramsMap.get('nameddest') || paramsMap.get('dest');
        if (namedDest) {
            const pageKey = await resolveNamedDestination(`(${namedDest})`, params);
            if (pageKey)
                return pageKey;
        }
        if (/^\d+$/.test(fragment)) {
            const pageKey = pageKeyFromPageNumber(fragment, params);
            if (pageKey)
                return pageKey;
        }
        return null;
    }

    function escapeRegExp(str) {
        return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    async function resolveDestObjectTarget(destRef, params) {
        const destObj = await loadObject(destRef, params);
        if (!destObj)
            return null;
        const raw = destObj.dict || destObj.raw || '';
        // Destination object can be an array object or dict with /D.
        const arrayMatch = raw.match(/\[([^\]]+)\]/);
        if (arrayMatch) {
            const pageKey = parsePageRefFromDestArrayText(arrayMatch[1]);
            if (pageKey)
                return pageKey;
        }
        const dMatch = raw.match(/\/D\s*\[([^\]]+)\]/);
        if (dMatch) {
            const pageKey = parsePageRefFromDestArrayText(dMatch[1]);
            if (pageKey)
                return pageKey;
        }
        return null;
    }

    async function findCatalogObject(params) {
        const objs = params && params.objects;
        if (!objs || typeof objs.values !== 'function')
            return null;
        for (const obj of objs.values()) {
            const raw = obj && (obj.dict || obj.raw || '');
            if (raw && /\/Type\s*\/Catalog\b/.test(raw))
                return obj;
        }
        return null;
    }

    async function findNamedDestinationInNameTree(nodeObj, destName, params, visited = new Set()) {
        if (!nodeObj)
            return null;
        const keyHint = `${nodeObj.num || ''} ${nodeObj.gen || ''}`.trim();
        if (keyHint && visited.has(keyHint))
            return null;
        if (keyHint)
            visited.add(keyHint);
        const dict = nodeObj.dict || nodeObj.raw || '';
        if (!dict)
            return null;

        const namesBlock = extractArrayContent(dict, 'Names');
        if (namesBlock) {
            // Try /Name key form
            const nameRe = new RegExp(`/${escapeRegExp(destName)}\\s+(\\[[^\\]]+\\]|\\d+\\s+\\d+\\s+R)`, 'g');
            let m;
            while ((m = nameRe.exec(namesBlock))) {
                const target = m[1];
                if (target.startsWith('[')) {
                    const pageKey = parsePageRefFromDestArrayText(target);
                    if (pageKey)
                        return pageKey;
                }
                else {
                    const pageKey = await resolveDestObjectTarget(target, params);
                    if (pageKey)
                        return pageKey;
                }
            }
            // Try (Name) key form
            const litNameRe = new RegExp(`\\(${escapeRegExp(destName)}\\)\\s+(\\[[^\\]]+\\]|\\d+\\s+\\d+\\s+R)`, 'g');
            while ((m = litNameRe.exec(namesBlock))) {
                const target = m[1];
                if (target.startsWith('[')) {
                    const pageKey = parsePageRefFromDestArrayText(target);
                    if (pageKey)
                        return pageKey;
                }
                else {
                    const pageKey = await resolveDestObjectTarget(target, params);
                    if (pageKey)
                        return pageKey;
                }
            }
        }

        const kidsBlock = extractArrayContent(dict, 'Kids');
        if (kidsBlock) {
            const refRe = /(\d+)\s+(\d+)\s+R/g;
            let km;
            while ((km = refRe.exec(kidsBlock))) {
                const child = await loadObject(`${km[1]} ${km[2]}`, params);
                const found = await findNamedDestinationInNameTree(child, destName, params, visited);
                if (found)
                    return found;
            }
        }

        return null;
    }

    async function resolveNamedDestination(destToken, params) {
        if (!destToken)
            return null;
        const name = destToken.startsWith('(') ? decodePdfLiteralString(destToken) : decodePdfNameToken(destToken);
        if (!name)
            return null;

        const catalogObj = await findCatalogObject(params);
        if (!catalogObj)
            return null;
        const catalogDict = catalogObj.dict || catalogObj.raw || '';

        // First try catalog /Dests dictionary (legacy direct dictionary of named destinations)
        const destsDict = extractDictContent(catalogDict, 'Dests');
        if (destsDict) {
            const byName = destsDict.match(new RegExp(`/${escapeRegExp(name)}\\s+(\\[[^\\]]+\\]|\\d+\\s+\\d+\\s+R)`));
            if (byName) {
                const target = byName[1];
                if (target.startsWith('[')) {
                    const pageKey = parsePageRefFromDestArrayText(target);
                    if (pageKey)
                        return pageKey;
                }
                else {
                    const pageKey = await resolveDestObjectTarget(target, params);
                    if (pageKey)
                        return pageKey;
                }
            }
        }

        // Then try /Names -> /Dests name tree.
        let namesObj = null;
        const namesRef = catalogDict.match(/\/Names\s+(\d+)\s+(\d+)\s+R/);
        if (namesRef)
            namesObj = await loadObject(`${namesRef[1]} ${namesRef[2]}`, params);
        const namesDict = namesObj ? (namesObj.dict || namesObj.raw || '') : extractDictContent(catalogDict, 'Names');
        if (!namesDict)
            return null;

        let destTreeRoot = null;
        const destRef = namesDict.match(/\/Dests\s+(\d+)\s+(\d+)\s+R/);
        if (destRef)
            destTreeRoot = await loadObject(`${destRef[1]} ${destRef[2]}`, params);
        else {
            const inlineDests = extractDictContent(namesDict, 'Dests');
            if (inlineDests)
                destTreeRoot = { dict: `<<${inlineDests}>>` };
        }

        if (!destTreeRoot)
            return null;
        return await findNamedDestinationInNameTree(destTreeRoot, name, params);
    }

    async function extractLinkDestination(dictStr, params) {
        // Try /Dest first (direct destination)
        const destMatch = dictStr.match(/\/Dest\s*\[([^\]]+)\]/);
        if (destMatch) {
            const destContent = destMatch[1];
            // Extract page reference like "15 0 R"
            const pageKey = parsePageRefFromDestArrayText(destContent);
            if (pageKey)
                return pageKey;
        }

        // Named destination forms: /Dest /Name or /Dest (Name)
        const namedDest = parseDestTokenFromText(dictStr, 'Dest');
        if (namedDest) {
            if (isIndirectRefToken(namedDest)) {
                const pageKey = await resolveDestObjectTarget(namedDest, params);
                if (pageKey)
                    return pageKey;
            }
            else {
                const pageKey = await resolveNamedDestination(namedDest, params);
                if (pageKey)
                    return pageKey;
            }
        }

        // Try /A (action) -> /D (destination)
        let actionDict = extractDictContent(dictStr, 'A');
        if (!actionDict) {
            const actionRef = dictStr.match(/\/A\s+(\d+)\s+(\d+)\s+R/);
            if (actionRef) {
                const actionObj = await loadObject(`${actionRef[1]} ${actionRef[2]}`, params);
                actionDict = actionObj ? (actionObj.dict || actionObj.raw || '') : null;
            }
        }
        if (actionDict) {
            const actionTypeToken = parseDestTokenFromText(actionDict, 'S');
            const actionTypeName = actionTypeToken ? decodePdfNameToken(actionTypeToken) : '';
            if (actionTypeName === 'Named') {
                const namedActionDest = await resolveNamedActionDestination(actionDict, params);
                if (namedActionDest)
                    return namedActionDest;
            }
            // /A << /S /GoTo /D /Name >>
            const namedActionDest = parseDestTokenFromText(actionDict, 'D');
            if (namedActionDest && !namedActionDest.startsWith('[')) {
                if (isIndirectRefToken(namedActionDest)) {
                    const pageKey = await resolveDestObjectTarget(namedActionDest, params);
                    if (pageKey)
                        return pageKey;
                }
                else {
                    const pageKey = await resolveNamedDestination(namedActionDest, params);
                    if (pageKey)
                        return pageKey;
                }
            }
            const destMatch2 = actionDict.match(/\/D\s*\[([^\]]+)\]/);
            if (destMatch2) {
                const destContent = destMatch2[1];
                const pageKey = parsePageRefFromDestArrayText(destContent);
                if (pageKey)
                    return pageKey;
            }
            const uriToken = parseDestTokenFromText(actionDict, 'URI');
            if (uriToken) {
                const uri = await resolveUriTokenToString(uriToken, params);
                const pageKey = await resolveUriFragmentDestination(uri, params);
                if (pageKey)
                    return pageKey;
            }
        }

        return null;
    }
    async function buildActionObject(dictStr, params) {
        const destKey = await extractLinkDestination(dictStr, params);
        let uri = '';
        let actionType = '';
        let actionName = '';
        let actionDict = await extractActionDictionaryString(dictStr, params);
        const action = {
            destKey: destKey || '',
            uri: '',
            actionType: '',
            actionName: '',
            hideTargets: [],
            hideFlag: true,
            submitUrl: '',
            submitFields: [],
            submitFlags: 0,
            resetFields: [],
            resetFlags: 0
        };
        if (actionDict) {
            const sTok = parseDestTokenFromText(actionDict, 'S');
            if (sTok)
                actionType = decodePdfNameToken(sTok);
            if (actionType === 'Named') {
                const nTok = parseDestTokenFromText(actionDict, 'N');
                if (nTok)
                    actionName = await resolveActionTokenToString(nTok, params);
            }
            const uriTok = parseDestTokenFromText(actionDict, 'URI');
            if (uriTok)
                uri = await resolveUriTokenToString(uriTok, params);
            if (actionType === 'Hide') {
                action.hideTargets = await resolveActionHideTargets(actionDict, params);
                action.hideFlag = parsePdfBooleanToken(extractValueTokenAfterKey(actionDict, 'H'), true);
            }
            else if (actionType === 'SubmitForm') {
                action.submitUrl = await resolveActionFileSpecUrl(actionDict, params);
                action.submitFields = await resolveActionTargetTokens(actionDict, 'Fields', params);
                action.submitFlags = resolveActionFlags(actionDict);
            }
            else if (actionType === 'ResetForm') {
                action.resetFields = await resolveActionTargetTokens(actionDict, 'Fields', params);
                action.resetFlags = resolveActionFlags(actionDict);
            }
            else if (actionType === 'JavaScript') {
                action.script = await extractJavaScriptSource(actionDict, params);
            }
        }
        action.uri = uri || '';
        action.actionType = actionType || (action.destKey ? 'GoTo' : '');
        action.actionName = actionName || '';
        return action;
    }

    // Extract a /JS payload — may be (literal string), <hex>, or an indirect
    // reference to a stream object containing JavaScript source.
    async function extractJavaScriptSource(actionDict, params) {
        const jsTok = extractValueTokenAfterKey(actionDict, 'JS');
        if (!jsTok) return '';
        if (jsTok.startsWith('(') || jsTok.startsWith('<')) {
            return decodePdfTextToken(jsTok);
        }
        if (isIndirectRefToken(jsTok)) {
            const obj = await loadObject(jsTok, params);
            if (!obj) return '';
            if (typeof obj.decoded === 'string' && obj.decoded.length) return obj.decoded;
            if (obj._decodedBytes instanceof Uint8Array) {
                try { return new TextDecoder('utf-8').decode(obj._decodedBytes); } catch (_) {
                    return new TextDecoder('latin1').decode(obj._decodedBytes);
                }
            }
            if (typeof obj.stream === 'string' && obj.stream.length) return obj.stream;
            // Last-ditch: look for a literal string in obj.raw
            const raw = String(obj.raw || obj.dict || '');
            const litMatch = raw.match(/\(([\s\S]*)\)\s*endobj/);
            if (litMatch) return decodePdfLiteralString('(' + litMatch[1] + ')');
        }
        return '';
    }

    // Extract all /AA event scripts for a widget field. Returns a map keyed by
    // the trigger letter: K (keystroke), F (format), V (validate), C (calculate),
    // U (mouse-up), D (mouse-down), E (enter), X (exit), Fo (focus), Bl (blur).
    async function extractFieldActions(dictStr, params) {
        const out = {};
        const aaDict = extractDictContent(dictStr, 'AA');
        if (aaDict) {
            const keys = ['K', 'F', 'V', 'C', 'U', 'D', 'E', 'X', 'Fo', 'Bl', 'PO', 'PC', 'PV', 'PI'];
            for (const k of keys) {
                let nested = extractDictContent(aaDict, k);
                if (!nested) {
                    const ref = extractValueTokenAfterKey(aaDict, k);
                    if (ref && isIndirectRefToken(ref)) {
                        const obj = await loadObject(ref, params);
                        nested = obj ? String(obj.dict || obj.raw || '') : '';
                    }
                }
                if (!nested) continue;
                const s = decodePdfNameToken(parseDestTokenFromText(nested, 'S') || '');
                if (s === 'JavaScript') {
                    const script = await extractJavaScriptSource(nested, params);
                    if (script) out[k] = { actionType: 'JavaScript', script };
                }
            }
        }
        // Also store /A action (annotation-level action) if it is JavaScript.
        const aDict = await extractActionDictionaryString(dictStr, params);
        if (aDict) {
            const s = decodePdfNameToken(parseDestTokenFromText(aDict, 'S') || '');
            if (s === 'JavaScript') {
                const script = await extractJavaScriptSource(aDict, params);
                if (script) out.A = { actionType: 'JavaScript', script };
            }
        }
        return out;
    }

    async function extractAnnotationAction(dictStr, params) {
        return await buildActionObject(dictStr, params);
    }
    function fieldMatchesActionToken(field, token) {
        if (!field || !token)
            return false;
        if (isIndirectRefToken(token)) {
            const normalized = normalizeRef(token);
            return normalized === normalizeRef(field.fieldRef) || normalized === normalizeRef(field.sourceRef);
        }
        const decoded = decodePdfTextToken(token);
        return decoded && [
            field.qualifiedName,
            field.fieldName,
            field.mappingName,
            field.altName
        ].filter(Boolean).includes(decoded);
    }
    function selectFieldsForAction(formFieldManager, tokens, excludeFlag) {
        const allFields = formFieldManager && typeof formFieldManager.getAllFields === 'function'
            ? formFieldManager.getAllFields().filter(field => field.type !== 'button')
            : [];
        if (!tokens || !tokens.length)
            return allFields.slice();
        const matched = allFields.filter(field => tokens.some(token => fieldMatchesActionToken(field, token)));
        if (!excludeFlag)
            return matched;
        const matchedIds = new Set(matched.map(field => field.id));
        return allFields.filter(field => !matchedIds.has(field.id));
    }
    function collectFormSubmissionPairs(formFieldManager, action) {
        const includeExclude = !!(action.submitFlags & 1);
        const includeNoValue = !!(action.submitFlags & 2);
        const selectedFields = selectFieldsForAction(formFieldManager, action.submitFields, includeExclude);
        const pairs = [];
        const seenNames = new Set();
        const radioGroups = new Map();
        for (const field of selectedFields) {
            if (!field || field.noExport)
                continue;
            if (field.type === 'radio') {
                const key = field.qualifiedName || field.fieldName || field.group || field.id;
                if (!radioGroups.has(key))
                    radioGroups.set(key, []);
                radioGroups.get(key).push(field);
                continue;
            }
            const name = field.mappingName || field.qualifiedName || field.fieldName;
            if (!name)
                continue;
            const value = field.type === 'checkbox'
                ? (field.value ? (field.exportValue || 'Yes') : '')
                : (field.value == null ? '' : String(field.value));
            if (!value && !includeNoValue)
                continue;
            pairs.push([name, value]);
            seenNames.add(name);
        }
        for (const [groupName, fields] of radioGroups.entries()) {
            if (seenNames.has(groupName))
                continue;
            const selected = fields.find(field => field.value);
            if (selected) {
                pairs.push([
                    selected.mappingName || selected.qualifiedName || selected.fieldName || groupName,
                    selected.exportValue || 'Yes'
                ]);
                continue;
            }
            if (includeNoValue) {
                const fallback = fields[0];
                pairs.push([
                    (fallback && (fallback.mappingName || fallback.qualifiedName || fallback.fieldName)) || groupName,
                    ''
                ]);
            }
        }
        return pairs;
    }
    async function submitPdfActionForm(action, params) {
        const targetUrl = String(action && action.submitUrl || '').trim();
        if (!targetUrl)
            return;
        const formFieldManager = typeof window !== 'undefined' ? window.__pdfFormFieldManager : null;
        const pairs = collectFormSubmissionPairs(formFieldManager, action);
        const useGet = !!(action.submitFlags & 8);
        if (typeof document === 'undefined')
            return;
        const form = document.createElement('form');
        form.method = useGet ? 'GET' : 'POST';
        form.action = targetUrl;
        form.target = '_blank';
        form.style.display = 'none';
        for (const [name, value] of pairs) {
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = name;
            input.value = value;
            form.appendChild(input);
        }
        document.body.appendChild(form);
        form.submit();
        form.remove();
    }
    function resetPdfActionFields(action) {
        const formFieldManager = typeof window !== 'undefined' ? window.__pdfFormFieldManager : null;
        if (!formFieldManager)
            return;
        const includeExclude = !!(action.resetFlags & 1);
        const selectedFields = selectFieldsForAction(formFieldManager, action.resetFields, includeExclude);
        for (const field of selectedFields) {
            if (!field || field.type === 'button')
                continue;
            const defaultValue = field.defaultValue;
            if (field.type === 'checkbox') {
                field.value = defaultValue ? String(defaultValue) === String(field.exportValue || 'Yes') : false;
            }
            else if (field.type === 'radio') {
                field.value = defaultValue ? String(defaultValue) === String(field.exportValue || 'Yes') : false;
            }
            else if (field.type === 'dropdown') {
                field.value = defaultValue == null ? '' : String(defaultValue);
            }
            else {
                field.value = defaultValue == null ? '' : String(defaultValue);
            }
            field.modified = new Date();
        }
        if (typeof formFieldManager.renderFormFields === 'function')
            formFieldManager.renderFormFields();
    }
    async function applyHidePdfAction(action) {
        const state = getPdfActionState();
        for (const token of action.hideTargets || []) {
            if (!token)
                continue;
            const key = isIndirectRefToken(token) ? actionStateKeyForRef(token) : actionStateKeyForName(decodePdfTextToken(token));
            if (key)
                state.hiddenTargets.set(key, !!action.hideFlag);
        }
        const formFieldManager = typeof window !== 'undefined' ? window.__pdfFormFieldManager : null;
        if (formFieldManager && typeof formFieldManager.getAllFields === 'function') {
            for (const field of formFieldManager.getAllFields()) {
                field.hidden = isFieldHiddenByState(field);
            }
            if (typeof formFieldManager.renderFormFields === 'function')
                formFieldManager.renderFormFields();
        }
        if (typeof document !== 'undefined') {
            const allTargets = document.querySelectorAll('.pdf-link-overlay, .pdf-form-field-wrapper');
            allTargets.forEach((el) => {
                const identifiers = [
                    actionStateKeyForRef(el.dataset.annotationRef),
                    actionStateKeyForRef(el.dataset.fieldRef),
                    actionStateKeyForName(el.dataset.qualifiedName),
                    actionStateKeyForName(el.dataset.fieldName),
                    actionStateKeyForName(el.dataset.mappingName)
                ];
                const hidden = getHiddenStateForIdentifiers(identifiers);
                el.style.display = hidden ? 'none' : '';
            });
        }
    }
    async function executePdfAction(action, params, context = {}) {
        if (!action)
            return;
        if (action.actionType === 'Hide') {
            await applyHidePdfAction(action);
            return;
        }
        if (action.actionType === 'SubmitForm') {
            await submitPdfActionForm(action, params);
            return;
        }
        if (action.actionType === 'ResetForm') {
            resetPdfActionFields(action);
            return;
        }
        if (action.destKey && typeof context.onNavigate === 'function') {
            console.log(`[Link] Navigating to page object: ${action.destKey}`);
            await context.onNavigate(action.destKey);
            return;
        }
        if (action.uri) {
            const fragDest = await resolveUriFragmentDestination(action.uri, params);
            if (fragDest && typeof context.onNavigate === 'function') {
                await context.onNavigate(fragDest);
                return;
            }
            if (typeof window !== 'undefined' && typeof window.open === 'function') {
                window.open(action.uri, '_blank', 'noopener');
            }
        }
        if (action.actionType === 'JavaScript' && action.script) {
            const sb = (typeof window !== 'undefined') ? window.__pdfJsSandbox : null;
            if (sb && typeof sb.runScript === 'function') {
                const sourceField = context && context.sourceField;
                const targetProxy = sourceField && typeof sb.getFieldProxy === 'function'
                    ? sb.getFieldProxy(sourceField) : null;
                sb.runScript(action.script, { source: 'annotation', targetProxy });
            }
            return;
        }
    }
    function rectsIntersectLocal(a, b) {
        if (!a || !b)
            return false;
        return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
    }
    function buildTextAnchoredLinkRects(linkRect, outContainer) {
        if (!linkRect || !outContainer)
            return null;
        const model = outContainer.__pdfTextSelectionModel || null;
        const chars = model && Array.isArray(model.chars) ? model.chars : null;
        if (!chars || chars.length === 0)
            return null;
        const hits = [];
        for (const ch of chars) {
            const r = ch && ch.rect;
            if (!r || !Number.isFinite(r.left) || !Number.isFinite(r.top) || !Number.isFinite(r.right) || !Number.isFinite(r.bottom))
                continue;
            if (!rectsIntersectLocal(linkRect, r))
                continue;
            hits.push(ch);
        }
        if (!hits.length)
            return null;
        hits.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
        const grouped = [];
        let current = [];
        const flush = () => {
            if (!current.length)
                return;
            grouped.push(current);
            current = [];
        };
        let prev = null;
        for (const ch of hits) {
            const sameRun = prev && Number(prev.runId) === Number(ch.runId);
            const contiguousOrder = prev && Number(ch.order) === Number(prev.order) + 1;
            if (!prev || (sameRun && contiguousOrder)) {
                current.push(ch);
            }
            else {
                flush();
                current.push(ch);
            }
            prev = ch;
        }
        flush();
        if (!grouped.length)
            return null;
        const rects = [];
        for (const group of grouped) {
            const points = group
                .map((c) => c && c.rect)
                .filter((r) => r && Number.isFinite(r.left) && Number.isFinite(r.top) && Number.isFinite(r.right) && Number.isFinite(r.bottom));
            if (!points.length)
                continue;
            const left = Math.min(...points.map((r) => r.left));
            const top = Math.min(...points.map((r) => r.top));
            const right = Math.max(...points.map((r) => r.right));
            const bottom = Math.max(...points.map((r) => r.bottom));
            if (!(right > left && bottom > top))
                continue;
            rects.push({ left, top, right, bottom, width: right - left, height: bottom - top });
        }
        return rects.length ? rects : null;
    }
    function applyActionOverlayData(linkDiv, action, titleText) {
        linkDiv.title = titleText || ((action && action.destKey) ? 'Go to destination' : 'Open action');
        if (action && action.destKey)
            linkDiv.dataset.destKey = action.destKey;
        if (action && action.actionType)
            linkDiv.dataset.actionType = action.actionType;
        if (action && action.actionName)
            linkDiv.dataset.actionName = action.actionName;
        if (action && action.annotationRef)
            linkDiv.dataset.annotationRef = action.annotationRef;
        if (action && action.fieldRef)
            linkDiv.dataset.fieldRef = action.fieldRef;
        if (action && action.fieldName)
            linkDiv.dataset.fieldName = action.fieldName;
        if (action && action.qualifiedName)
            linkDiv.dataset.qualifiedName = action.qualifiedName;
        if (action && action.mappingName)
            linkDiv.dataset.mappingName = action.mappingName;
    }
    function installActionOverlayBehavior(linkDiv, action, params, outContainer, onNavigate) {
        linkDiv.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            await executePdfAction(action, params, { onNavigate, outContainer });
        });
    }

    function createActionOverlay(rect, action, params, outContainer, onNavigate, titleText) {
        const canvas = outContainer.querySelector('canvas');
        if (!canvas) return;
        const hasAction = !!(action && (action.destKey || action.uri || action.actionType === 'Hide' || action.actionType === 'SubmitForm' || action.actionType === 'ResetForm'));
        if (!hasAction)
            return;

        const pageWidth = params.width || 0;
        const pageHeight = params.height || 0;
        const pageBox = Array.isArray(params === null || params === void 0 ? void 0 : params.pageBox) ? params.pageBox : [0, 0, pageWidth, pageHeight];
        const offsetX = pageBox[0] || 0;
        const offsetY = pageBox[1] || 0;

        // Get the actual scale from canvas
        const scaleX = canvas.width / pageWidth;
        const scaleY = canvas.height / pageHeight;

        // Apply pageBox offset to rect coordinates
        const x0 = rect[0] - offsetX;
        const y0 = rect[1] - offsetY;
        const x1 = rect[2] - offsetX;
        const y1 = rect[3] - offsetY;

        // Convert PDF coordinates (origin bottom-left) to screen coordinates (origin top-left)
        // In PDF: Y increases upward, in screen: Y increases downward
        const left = x0 * scaleX;
        const top = (pageHeight - y1) * scaleY;
        const width = (x1 - x0) * scaleX;
        const height = (y1 - y0) * scaleY;
        const baseRect = {
            left,
            top,
            right: left + width,
            bottom: top + height,
            width,
            height
        };
        const textAnchoredRects = buildTextAnchoredLinkRects(baseRect, outContainer);
        const overlayRects = textAnchoredRects && textAnchoredRects.length
            ? textAnchoredRects
            : [baseRect];
        const showBounds = typeof window !== 'undefined' && !!window.__PDF_SHOW_LINK_BOUNDS;
        for (const linkRect of overlayRects) {
            if (!linkRect || !(linkRect.width > 0) || !(linkRect.height > 0))
                continue;
            const linkDiv = document.createElement('div');
            linkDiv.className = 'pdf-link-overlay';
            linkDiv.style.position = 'absolute';
            linkDiv.style.left = `${linkRect.left}px`;
            linkDiv.style.top = `${linkRect.top}px`;
            linkDiv.style.width = `${linkRect.width}px`;
            linkDiv.style.height = `${linkRect.height}px`;
            linkDiv.style.cursor = 'pointer';
            linkDiv.style.zIndex = '10';
            linkDiv.style.backgroundColor = 'transparent';
            linkDiv.style.border = 'none';
            if (showBounds) {
                linkDiv.style.backgroundColor = 'rgba(0, 100, 255, 0.1)';
                linkDiv.style.border = '1px dashed rgba(0, 100, 255, 0.5)';
            }
            applyActionOverlayData(linkDiv, action, titleText);
            installActionOverlayBehavior(linkDiv, action, params, outContainer, onNavigate);
            outContainer.appendChild(linkDiv);
        }
    }

    function createLinkOverlay(rect, action, params, outContainer, onNavigate) {
        createActionOverlay(rect, action || { destKey: '', uri: '', actionType: 'GoTo' }, params, outContainer, onNavigate, 'Go to page');
    }

    function createMultimediaOverlay(rect, action, params, outContainer, onNavigate, subtype) {
        const namedSuffix = action && action.actionName ? ` (${action.actionName})` : '';
        const label = subtype ? `Open ${subtype} action${namedSuffix}` : `Open multimedia action${namedSuffix}`;
        createActionOverlay(rect, action, params, outContainer, onNavigate, label);
    }

    function initAnnotationTooling() {
        let annotationManager = null;
        let formFieldManager = null;
        let drawingTool = null;
        let formCreationTool = null;
        let activeTool = null;
        let dragCreate = null;
        let selAnnot = null;   // currently selected annotation (for move/resize/rotate/restyle)
        let selDrag = null;    // active selection drag state
        let toolInteractionBound = false;
        let isEditModeEnabled = false;

        function isEditModeActive() {
            return true;
        }

        function requireEditMode() {
            const hasPdf = !!window.__pdfFileBytes || Number(document.getElementById('pageSel')?.max || 0) > 0;
            if (hasPdf) return true;
            alert('Open a PDF before using annotation tools.');
            return false;
        }

        function tryCreateHighlightFromSelection() {
            if (!requireEditMode()) return false;
            leaveTextEditModeForAnnotation();
            initializeAnnotationSystem();
            try { refreshToolPageContext((window.__pdfCustomSelection && window.__pdfCustomSelection.container) || null); } catch (_) {}
            const selectionContainer = window.__pdfCustomSelection && window.__pdfCustomSelection.container;
            const highlightId = annotationManager.createHighlightFromSelection();
            if (!highlightId) return false;
            markAnnotationDirty();
            if (selectionContainer && typeof window.__pdfClearSelectionForContainer === 'function') {
                window.__pdfClearSelectionForContainer(selectionContainer);
            }
            return true;
        }
        if (typeof window !== 'undefined') {
            // text.js routes drag-to-highlight (tool mode) through this hook so
            // tool highlights become REAL saved annotations, not view overlays.
            window.__pdfCreateAnnotationHighlightFromSelection = tryCreateHighlightFromSelection;
            // Bridge for the JSON text editor: on entering edit mode it CONSUMES
            // the page's highlight annotations (anchoring them to the text runs
            // they cover so they follow edits/deletes), then RE-EMITS them from
            // the runs' final positions on exit. Absolute-positioned highlight
            // rects otherwise misalign the moment the text reflows.
            window.__pdfHighlightBridge = {
                getForPage(pageIndex) {
                    if (!annotationManager) return [];
                    return annotationManager.getAnnotations(pageIndex)
                        .filter((a) => a.type === 'highlight')
                        .map((a) => JSON.parse(JSON.stringify(a)));
                },
                removeForPage(pageIndex) {
                    if (!annotationManager) return;
                    const list = annotationManager.getAnnotations(pageIndex).filter((a) => a.type === 'highlight');
                    list.forEach((a) => annotationManager.removeAnnotation(a.id));
                },
                setForPage(pageIndex, annots) {
                    initializeAnnotationSystem();
                    if (!annotationManager) return;
                    this.removeForPage(pageIndex);
                    (annots || []).forEach((a) => {
                        annotationManager.addAnnotation(Object.assign({}, a, { page: pageIndex, type: 'highlight' }));
                    });
                    markAnnotationDirty();
                }
            };
        }

        // Unified Highlight button: with a selection -> highlight it right away;
        // without one -> arm/disarm the drag-to-highlight tool. (This used to
        // alert 'Select text first' and fight the shell's tool toggle.)
        function unifiedHighlightToggle() {
            const sel = window.__pdfCustomSelection;
            const hasSelection = !!(sel && sel.container && Array.isArray(sel.rectsLocal) && sel.rectsLocal.length);
            if (hasSelection && tryCreateHighlightFromSelection()) {
                if (typeof window.__pdfSetHighlightToolActive === 'function') window.__pdfSetHighlightToolActive(false);
                return false;
            }
            if (typeof window.__pdfSetHighlightToolActive === 'function') {
                const willArm = window.__pdfHighlightToolActive !== true;
                // Arming Highlight must deselect any annotation tool (Draw/Shape/
                // etc.) — they live in a separate `activeTool` flag. Clearing it
                // also resets __pdfAnnotationDrawActive, which otherwise keeps
                // text.js swallowing the highlight selection drag (dead highlight).
                if (willArm && activeTool) applyActiveTool(null);
                const r = window.__pdfSetHighlightToolActive(willArm);
                syncAnnotationToolButtons();
                return r;
            }
            return false;
        }

        function createVectorHighlightFromSelection() {
            return unifiedHighlightToggle();
        }

        function initializeAnnotationSystem() {
            if (!annotationManager) {
                annotationManager = new AnnotationManager();
                console.log('AnnotationManager initialized');
            }
            if (!formFieldManager) {
                formFieldManager = new FormFieldManager();
                console.log('FormFieldManager initialized');
            }
            if (!drawingTool && annotationManager) {
                drawingTool = new DrawingTool(annotationManager);
                console.log('DrawingTool initialized');
            }
            if (!formCreationTool && formFieldManager) {
                formCreationTool = new FormFieldCreationTool(formFieldManager);
                console.log('FormFieldCreationTool initialized');
            }
            bindToolInteractionHandlers();
            refreshToolPageContext();

            if (typeof window !== 'undefined') {
                window.__pdfGetAnnotationSaveData = () => ({
                    annotations: annotationManager && typeof annotationManager.getAllAnnotations === 'function'
                        ? annotationManager.getAllAnnotations()
                        : [],
                    formFields: formFieldManager && typeof formFieldManager.getAllFields === 'function'
                        ? formFieldManager.getAllFields()
                        : []
                });
                window.__pdfToggleHighlightTool = unifiedHighlightToggle;
                // Add an annotation directly (PDF-coordinate rect already set).
                // Used by redaction to drop a filled black box. Returns the id.
                window.__pdfAddAnnotationDirect = (annot) => {
                    if (!annotationManager) initializeAnnotationSystem();
                    if (!annot.id) annot.id = 'annot-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
                    annotationManager.addAnnotation(annot);
                    return annot.id;
                };
                window.__pdfRemoveAnnotationDirect = (id) => {
                    if (annotationManager && typeof annotationManager.removeAnnotation === 'function') annotationManager.removeAnnotation(id);
                };
                // Clear any selected form field (another tool is taking over).
                window.__pdfDeselectFormField = () => {
                    if (formFieldManager && typeof formFieldManager.deselectField === 'function') formFieldManager.deselectField();
                };
                // Add a form field directly (rect in PDF points). Returns the id.
                window.__pdfAddFormFieldDirect = (field) => {
                    if (!formFieldManager) initializeAnnotationSystem();
                    if (!field.id) field.id = 'field-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
                    if (typeof formFieldManager.addField === 'function') formFieldManager.addField(field);
                    return field.id;
                };
            }
        }
        if (typeof window !== 'undefined') {
            // Ensure the direct-add hook exists even before the annotate pane is
            // first opened (redaction may run first).
            window.__pdfEnsureAnnotationSystem = initializeAnnotationSystem;
        }

        // On-canvas inline editor for comment / textbox tools — replaces the
        // native prompt() popups with an editable element at the click point.
        function spawnInlineAnnotationEditor(opts) {
            const prev = document.getElementById('kpAnnotInlineEditor');
            if (prev) prev.remove();
            if (!document.getElementById('kpAnnotInlineEditorStyles')) {
                const st = document.createElement('style');
                st.id = 'kpAnnotInlineEditorStyles';
                st.textContent =
                    '#kpAnnotInlineEditor{position:fixed;z-index:10060;min-width:160px;max-width:340px;' +
                    'font:13px/1.45 system-ui,sans-serif;color:#1f2937;outline:none;white-space:pre-wrap;' +
                    'word-break:break-word;border-radius:8px;padding:10px 12px;box-shadow:0 6px 24px rgba(0,0,0,.28);}' +
                    '#kpAnnotInlineEditor.sticky{background:#fef08a;border:1px solid #eab308;border-radius:2px 12px 12px 12px;}' +
                    '#kpAnnotInlineEditor.freetext{background:rgba(255,255,255,.96);border:1.5px dashed #3b82f6;}' +
                    '#kpAnnotInlineEditor:empty:before{content:attr(data-placeholder);color:#9ca3af;}' +
                    '';
                document.head.appendChild(st);
            }
            const ed = document.createElement('div');
            ed.id = 'kpAnnotInlineEditor';
            ed.className = opts.kind || 'sticky';
            ed.contentEditable = 'true';
            ed.spellcheck = false;
            ed.dataset.placeholder = opts.placeholder || 'Type here…';
            ed.style.left = Math.round(opts.clientX) + 'px';
            ed.style.top = Math.round(opts.clientY) + 'px';
            if (opts.width) ed.style.minWidth = Math.round(opts.width) + 'px';
            if (opts.height) ed.style.minHeight = Math.round(opts.height) + 'px';
            ed.dataset.placeholder = (opts.placeholder || 'Type here…') + '  (Enter saves, Esc cancels)';
            let settled = false;
            const finish = (commit) => {
                if (settled) return;
                settled = true;
                const text = String(ed.textContent || '').trim();
                ed.remove();
                if (commit && text) opts.onCommit(text);
            };
            ed.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); finish(true); }
                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
            });
            ed.addEventListener('blur', () => { setTimeout(() => finish(true), 0); });
            ed.addEventListener('mousedown', (e) => e.stopPropagation());
            ed.addEventListener('mouseup', (e) => e.stopPropagation());
            document.body.appendChild(ed);
            ed.focus();
            return ed;
        }

        // The .pdf-page whose box crosses the vertical centre of the viewport —
        // the page the user is actually looking at in continuous scroll.
        function pageNearViewportCenter() {
            const wrap = document.getElementById('viewportWrapper') || document.getElementById('outputContainer');
            const pages = document.querySelectorAll('.pdf-page');
            if (!pages.length) return null;
            const midY = wrap
                ? (wrap.getBoundingClientRect().top + wrap.getBoundingClientRect().height / 2)
                : (window.innerHeight / 2);
            let best = null, bestDist = Infinity;
            pages.forEach((p) => {
                const r = p.getBoundingClientRect();
                if (r.height <= 0) return;
                const dist = (midY < r.top) ? (r.top - midY) : (midY > r.bottom) ? (midY - r.bottom) : 0;
                if (dist < bestDist) { bestDist = dist; best = p; }
            });
            return best;
        }

        function getToolPageContext(containerOverride = null) {
            // The annotation coordinate system is PAGE-relative (a .pdf-page and
            // its canvas). Falling back to the full-width #outputContainer sizes
            // the annotation canvas to the whole scroll area while coords stay
            // page-relative — the shape then draws off the page and mis-scales on
            // zoom. Always resolve to a real .pdf-page: the one under the pointer,
            // else the one whose box crosses the viewport centre, else the first.
            const container = containerOverride
                || document.querySelector('.pdf-page:hover')
                || pageNearViewportCenter()
                || document.querySelector('.pdf-page')
                || document.getElementById('outputContainer');
            if (!container)
                return null;
            const pageData = window.__currentPageData || {};
            const pageIndex = Number.isFinite(Number(container.dataset && container.dataset.pageIndex))
                ? Number(container.dataset.pageIndex)
                : (Number.isInteger(window.__currentPageIndex) ? window.__currentPageIndex : 0);
            const pageHeight = Number(container.dataset && container.dataset.pageHeight) || Number(pageData.height) || Number(String(container.style.height || '').replace('px', '')) || 792;
            return { container, pageIndex, pageHeight, scale: 1 };
        }

        function refreshToolPageContext(containerOverride = null) {
            const ctx = getToolPageContext(containerOverride);
            if (!ctx)
                return null;
            if (annotationManager) {
                annotationManager.initializeForPage(ctx.pageIndex, ctx.pageHeight, ctx.scale, ctx.container);
            }
            if (drawingTool && annotationManager) {
                drawingTool.initPreviewCanvas(ctx.container);
            }
            if (formFieldManager) {
                formFieldManager.initializeForPage(ctx.pageIndex, ctx.pageHeight, ctx.scale, ctx.container);
            }
            return ctx;
        }

        // Text-edit mode (the JSON page editor) overlays contenteditable textboxes
        // on top of the page; those swallow the pointer events annotation tools
        // need, so annotating while editing behaves erratically. Entering an
        // annotation tool therefore switches OUT of text-edit mode first — this
        // commits any pending text edits into the working bytes and re-renders a
        // clean page for the annotation layer. It's a mode switch, not a toggle:
        // the user re-enters text editing explicitly when they want it back.
        function leaveTextEditModeForAnnotation() {
            try {
                if (window.__PDF_EDIT_MODE_ENABLED === true &&
                    typeof window.__pdfSetEditModeActive === 'function') {
                    console.log('[Annotations] leaving text-edit mode to annotate');
                    // The JSON-editor exit path keeps the edit DOM (.json-edit-page)
                    // in place — that page has no pdf-main-canvas and no annotation
                    // layer, and its opaque overlay hides anything drawn behind it,
                    // so annotation only worked on OTHER (normally rendered) pages,
                    // never the page just being edited. __pdfSetEditModeActive(false)
                    // COMMITS the edits into window.__pdfFileBytes; re-open those
                    // committed bytes as a fresh document so the edited page becomes
                    // a normal render (real canvas + annotation layer) AND keeps the
                    // edits. (A plain __pdfRerenderForEditModeChange re-rendered from
                    // the stale object cache instead and silently reverted the edits.)
                    return Promise.resolve(window.__pdfSetEditModeActive(false))
                        .then(function () {
                            var bytes = window.__pdfFileBytes;
                            if (bytes && bytes.length && typeof window.__pdfLoadBytes === 'function') {
                                return window.__pdfLoadBytes(bytes, window.__currentPdfFileName__ || 'edited.pdf');
                            }
                            if (typeof window.__pdfRerenderForEditModeChange === 'function') {
                                return window.__pdfRerenderForEditModeChange();
                            }
                        })
                        .then(function () { try { refreshToolPageContext(); } catch (_) {} })
                        .catch(function (err) { console.warn('[Annotations] refresh after leaving edit mode failed:', err); });
                }
            } catch (err) {
                console.warn('[Annotations] could not leave text-edit mode:', err);
            }
            return null;
        }

        function applyActiveTool(nextTool) {
            activeTool = activeTool === nextTool ? null : nextTool;
            // A drawing/shape/comment tool needs the raw mousedown on the page.
            // The text-selection handler (text.js) is a capture-phase pointerdown
            // that preventDefault()s — which suppresses that mousedown. Flag when
            // such a tool is active so selection stands down, and drive the pen/
            // crosshair cursor. (Highlight has its own __pdfHighlightToolActive.)
            const drawActive = /^(draw|rect|ellipse|triangle|line|textbox|comment)$/.test(activeTool || '') || /^form:/.test(activeTool || '');
            if (typeof window !== 'undefined') window.__pdfAnnotationDrawActive = drawActive;
            // Selecting any annotation tool must disarm Highlight (separate flag)
            // so the two are mutually exclusive.
            if (activeTool && typeof window !== 'undefined' && window.__pdfHighlightToolActive === true
                && typeof window.__pdfSetHighlightToolActive === 'function') {
                window.__pdfSetHighlightToolActive(false);
            }
            document.documentElement.classList.toggle('kp-annotation-draw', drawActive);
            if (activeTool) document.documentElement.setAttribute('data-annot-tool', activeTool);
            else document.documentElement.removeAttribute('data-annot-tool');
            if (formFieldManager) {
                if (activeTool && activeTool.startsWith('form:')) {
                    formFieldManager.setTool(activeTool.slice(5));
                }
                else {
                    formFieldManager.setTool(null);
                }
            }
            syncAnnotationToolButtons();
            console.log('[Annotations] Active tool:', activeTool || 'none');
        }

        function setActiveTool(nextTool) {
            if (!requireEditMode()) {
                return;
            }
            // Activating (not clearing) a tool while text-edit mode is on must leave
            // edit mode FIRST — and because leaving re-opens the committed bytes as a
            // fresh document (resetting the annotation system + page), the tool has
            // to be (re)applied AFTER that settles or the drag lands on a torn-down
            // context and creates nothing. Defer activation onto the leave promise.
            if (nextTool && activeTool !== nextTool) {
                var leaving = leaveTextEditModeForAnnotation();
                if (leaving && typeof leaving.then === 'function') {
                    leaving.then(function () {
                        initializeAnnotationSystem();
                        applyActiveTool(nextTool);
                        try { refreshToolPageContext(); } catch (_) {}
                    });
                    return;
                }
            }
            applyActiveTool(nextTool);
        }

        function syncAnnotationToolButtons() {
            document.querySelectorAll('[data-pdf-action^="annotation-"], #drawBtn, #commentBtn, #stampBtn').forEach((button) => {
                const action = button.dataset ? button.dataset.pdfAction : '';
                let tool = '';
                if (action === 'annotation-draw') tool = 'draw';
                else if (action === 'annotation-comment') tool = 'comment';
                else if (action === 'annotation-textbox') tool = 'textbox';
                else if (action === 'annotation-rect') tool = 'rect';
                else if (action === 'annotation-ellipse') tool = 'ellipse';
                else if (action === 'annotation-triangle') tool = 'triangle';
                else if (action === 'annotation-line') tool = 'line';
                button.classList.toggle('active', !!tool && activeTool === tool);
                button.setAttribute('aria-pressed', (!!tool && activeTool === tool) ? 'true' : 'false');
            });
            // The consolidated "Shapes" button is active whenever ANY shape tool is.
            const shapesBtn = document.getElementById('shapesToolBtn');
            if (shapesBtn) {
                const on = /^(rect|ellipse|triangle|line)$/.test(activeTool || '');
                shapesBtn.classList.toggle('active', on);
                shapesBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
                const names = { rect: 'Rectangle', ellipse: 'Circle', triangle: 'Triangle', line: 'Line' };
                const lbl = shapesBtn.querySelector('span');
                if (lbl) lbl.textContent = on ? names[activeTool] : 'Shapes';
            }
            // Form tools: active when activeTool is form:<kind>.
            document.querySelectorAll('[data-pdf-action^="form-"]').forEach((button) => {
                const kind = (button.dataset.pdfAction || '').slice(5); // form-checkbox -> checkbox
                const on = activeTool === 'form:' + kind;
                button.classList.toggle('active', on);
                button.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
            // Highlight has its own toggle flag rather than activeTool.
            const hlBtn = document.querySelector('[data-pdf-action="highlight"]');
            if (hlBtn) {
                const on = typeof window !== 'undefined' && window.__pdfHighlightToolActive === true;
                hlBtn.classList.toggle('active', on);
                hlBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
            }
        }
        if (typeof window !== 'undefined') window.__pdfSyncAnnotationToolButtons = syncAnnotationToolButtons;

        function pageContainerFromEvent(ev) {
            const target = ev && ev.target;
            if (target instanceof Element) {
                return target.closest('.pdf-page') || target.closest('#outputContainer');
            }
            return document.getElementById('outputContainer');
        }

        // Shift-lock the drag: rect/ellipse/triangle become a perfect square/
        // circle (equal extent, sign preserved); line snaps to the nearest 45°.
        function constrainShapeEnd(tool, start, end, shift) {
            if (!shift || !start || !end) return end;
            const dx = end.x - start.x, dy = end.y - start.y;
            if (tool === 'line') {
                const len = Math.hypot(dx, dy);
                const step = Math.PI / 4;
                const ang = Math.round(Math.atan2(dy, dx) / step) * step;
                return { x: start.x + Math.cos(ang) * len, y: start.y + Math.sin(ang) * len };
            }
            const s = Math.max(Math.abs(dx), Math.abs(dy));
            return { x: start.x + (dx < 0 ? -s : s), y: start.y + (dy < 0 ? -s : s) };
        }

        function renderDragPreview(shape, start, end) {
            if (!drawingTool || !drawingTool.previewCtx || !drawingTool.previewCanvas || !annotationManager) return;
            const ctx = drawingTool.previewCtx;
            const canvas = drawingTool.previewCanvas;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.save();
            ctx.strokeStyle = annotationManager.rgbToCss(annotationManager.drawingColor);
            ctx.lineWidth = annotationManager.drawingWidth || 2;
            ctx.setLineDash(shape === 'textbox' ? [5, 4] : []);
            const left = Math.min(start.x, end.x);
            const top = Math.min(start.y, end.y);
            const width = Math.abs(end.x - start.x);
            const height = Math.abs(end.y - start.y);
            if (shape === 'ellipse') {
                ctx.beginPath();
                ctx.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
                ctx.stroke();
            } else if (shape === 'line') {
                ctx.beginPath();
                ctx.moveTo(start.x, start.y);
                ctx.lineTo(end.x, end.y);
                ctx.stroke();
            } else if (shape === 'triangle') {
                ctx.beginPath();
                ctx.moveTo(left + width / 2, top);
                ctx.lineTo(left + width, top + height);
                ctx.lineTo(left, top + height);
                ctx.closePath();
                ctx.stroke();
            } else {
                ctx.strokeRect(left, top, width, height);
            }
            ctx.restore();
        }

        function markAnnotationDirty() {
            const saveBtn = document.getElementById('savePdfBtn');
            if (saveBtn) {
                saveBtn.style.display = 'inline-flex';
                saveBtn.disabled = false;
            }
        }

        if (typeof window !== 'undefined') {
            window.__pdfToggleHighlightTool = unifiedHighlightToggle;
        }

        function bindToolInteractionHandlers() {
            if (toolInteractionBound)
                return;
            const getPos = (ev, container) => {
                const mainCanvas = container && container.querySelector
                    ? (container.querySelector('canvas.pdf-main-canvas') || container.querySelector('canvas[data-render-role="main"]'))
                    : null;
                const anchor = mainCanvas || container;
                const rect = anchor.getBoundingClientRect();
                const logicalWidth = Number(mainCanvas && parseFloat(mainCanvas.style && mainCanvas.style.width))
                    || Number(mainCanvas && mainCanvas.offsetWidth)
                    || Number(container.dataset && container.dataset.pageWidth)
                    || Number(parseFloat(container.style && container.style.width))
                    || Number(container.offsetWidth)
                    || rect.width
                    || 1;
                const logicalHeight = Number(mainCanvas && parseFloat(mainCanvas.style && mainCanvas.style.height))
                    || Number(mainCanvas && mainCanvas.offsetHeight)
                    || Number(container.dataset && container.dataset.pageHeight)
                    || Number(parseFloat(container.style && container.style.height))
                    || Number(container.offsetHeight)
                    || rect.height
                    || 1;
                const scaleX = rect.width ? logicalWidth / rect.width : 1;
                const scaleY = rect.height ? logicalHeight / rect.height : 1;
                const x = (ev.clientX - rect.left) * scaleX;
                const y = (ev.clientY - rect.top) * scaleY;
                return {
                    x: Math.max(0, Math.min(logicalWidth, x)),
                    y: Math.max(0, Math.min(logicalHeight, y))
                };
            };
            document.addEventListener('mousedown', (ev) => {
                if (!isEditModeActive())
                    return;
                if (!activeTool)
                    return;
                const eventContainer = pageContainerFromEvent(ev);
                const ctx = getToolPageContext(eventContainer);
                if (!ctx)
                    return;
                const target = ev.target;
                if (!(target instanceof Element))
                    return;
                if (!ctx.container.contains(target))
                    return;
                const pos = getPos(ev, ctx.container);
                if (activeTool === 'draw' && drawingTool) {
                    refreshToolPageContext(ctx.container);
                    drawingTool.startDrawing(pos.x, pos.y);
                    ev.preventDefault();
                    return;
                }
                if (activeTool === 'comment' && annotationManager) {
                    refreshToolPageContext(ctx.container);
                    spawnInlineAnnotationEditor({
                        kind: 'sticky',
                        placeholder: 'Comment…',
                        clientX: ev.clientX,
                        clientY: ev.clientY,
                        onCommit: (text) => {
                            refreshToolPageContext(ctx.container);
                            annotationManager.createTextComment(pos.x, pos.y, text);
                            markAnnotationDirty();
                        }
                    });
                    ev.preventDefault();
                    return;
                }
                if (/^(rect|ellipse|triangle|line|textbox)$/.test(activeTool || '') && annotationManager) {
                    refreshToolPageContext(ctx.container);
                    dragCreate = { tool: activeTool, container: ctx.container, start: pos, end: pos };
                    renderDragPreview(activeTool, pos, pos);
                    ev.preventDefault();
                    return;
                }
                if (activeTool.startsWith('form:') && formCreationTool) {
                    refreshToolPageContext(ctx.container);
                    formCreationTool.startCreating(pos.x, pos.y);
                    ev.preventDefault();
                }
            });
            document.addEventListener('mousemove', (ev) => {
                if (!isEditModeActive())
                    return;
                if (!activeTool)
                    return;
                const ctx = getToolPageContext(dragCreate && dragCreate.container);
                if (!ctx)
                    return;
                const pos = getPos(ev, (dragCreate && dragCreate.container) || ctx.container);
                if (activeTool === 'draw' && drawingTool && drawingTool.isDrawing) {
                    drawingTool.continueDrawing(pos.x, pos.y);
                    ev.preventDefault();
                    ev.stopPropagation();
                }
                else if (dragCreate) {
                    // Hold Shift to lock the aspect: square/circle for rect/
                    // ellipse/triangle, and 45°-snapped for line.
                    dragCreate.end = constrainShapeEnd(dragCreate.tool, dragCreate.start, pos, ev.shiftKey);
                    renderDragPreview(dragCreate.tool, dragCreate.start, dragCreate.end);
                    ev.preventDefault();
                    ev.stopPropagation();
                }
                else if (activeTool.startsWith('form:') && formCreationTool && formCreationTool.isCreating) {
                    formCreationTool.updatePreview(pos.x, pos.y);
                    ev.preventDefault();
                    ev.stopPropagation();
                }
            });
            document.addEventListener('mouseup', (ev) => {
                if (!isEditModeActive())
                    return;
                if (!activeTool)
                    return;
                if (activeTool === 'draw' && drawingTool && drawingTool.isDrawing) {
                    const id = drawingTool.finishDrawing();
                    if (id) {
                        console.log('[Annotations] Created ink annotation', id);
                        markAnnotationDirty();
                    }
                    ev.preventDefault();
                    ev.stopPropagation();
                }
                else if (dragCreate && annotationManager) {
                    const current = dragCreate;
                    dragCreate = null;
                    if (drawingTool) drawingTool.clearPreview();
                    let id = null;
                    if (current.tool === 'textbox') {
                        const contRect = current.container.getBoundingClientRect();
                        const logicalW = Number(current.container.dataset && current.container.dataset.pageWidth) || contRect.width || 1;
                        const logicalH = Number(current.container.dataset && current.container.dataset.pageHeight) || contRect.height || 1;
                        const sx = contRect.width / (logicalW || 1);
                        const sy = contRect.height / (logicalH || 1);
                        // A click (no real drag) still makes a usable box: expand a
                        // too-small selection to a sensible default so the user can
                        // just click, get a box, and type. Box grows down/right from
                        // the top-left corner.
                        let x0 = Math.min(current.start.x, current.end.x);
                        let y0 = Math.min(current.start.y, current.end.y);
                        let w = Math.abs(current.end.x - current.start.x);
                        let h = Math.abs(current.end.y - current.start.y);
                        if (w < 30) w = 220;
                        if (h < 18) h = 40;
                        const box = { x0, y0, x1: x0 + w, y1: y0 + h };
                        spawnInlineAnnotationEditor({
                            kind: 'freetext',
                            placeholder: 'Text…',
                            clientX: contRect.left + box.x0 * sx,
                            clientY: contRect.top + box.y0 * sy,
                            width: w * sx,
                            height: h * sy,
                            onCommit: (text) => {
                                refreshToolPageContext(current.container);
                                const fid = annotationManager.createFreeText(box.x0, box.y0, box.x1, box.y1, text);
                                if (fid) markAnnotationDirty();
                            }
                        });
                    } else {
                        id = annotationManager.createShape(current.tool, current.start.x, current.start.y, current.end.x, current.end.y);
                    }
                    if (id) markAnnotationDirty();
                    ev.preventDefault();
                    ev.stopPropagation();
                }
                else if (activeTool.startsWith('form:') && formCreationTool && formCreationTool.isCreating) {
                    const id = formCreationTool.finishCreating();
                    if (id)
                        console.log('[Forms] Created field', id);
                    ev.preventDefault();
                    ev.stopPropagation();
                }
            });

            // ── Annotation selection + transform (move / resize / rotate) ──
            // Active whenever the annotate pane is open and NO drawing/highlight
            // tool is chosen. Click an annotation to select it; drag the body to
            // move, corner handles to resize, the top knob to rotate; Delete
            // removes it; the Color/Thickness controls restyle it live.
            function selectionEnabled() {
                return isEditModeActive() && annotationManager &&
                    window.__pdfAnnotationDrawActive !== true && window.__pdfHighlightToolActive !== true;
            }
            function selContainer() {
                const c = annotationManager && annotationManager.annotationCanvas;
                return c ? c.parentElement : null;
            }
            function ensureSelStyles() {
                if (document.getElementById('kp-annot-sel-styles')) return;
                const st = document.createElement('style'); st.id = 'kp-annot-sel-styles';
                st.textContent =
                    '.kp-annot-sel{position:absolute;pointer-events:none;z-index:16;overflow:visible;}' +
                    '.kp-annot-sel .box{position:absolute;border:1.5px solid #2563eb;box-sizing:border-box;pointer-events:auto;cursor:move;transform-origin:center;}' +
                    '.kp-annot-sel .h{position:absolute;width:12px;height:12px;margin:-6px 0 0 -6px;background:#fff;border:1.5px solid #2563eb;border-radius:2px;pointer-events:auto;box-shadow:0 1px 3px rgba(0,0,0,.3);}' +
                    '.kp-annot-sel .h.nw{cursor:nwse-resize}.kp-annot-sel .h.ne{cursor:nesw-resize}.kp-annot-sel .h.sw{cursor:nesw-resize}.kp-annot-sel .h.se{cursor:nwse-resize}' +
                    '.kp-annot-sel .rotline{position:absolute;width:1px;background:#2563eb;pointer-events:none;left:50%;top:-24px;height:24px;}' +
                    '.kp-annot-sel .rot{position:absolute;width:14px;height:14px;margin:-7px 0 0 -7px;left:50%;top:-24px;background:#2563eb;border:2px solid #fff;border-radius:50%;pointer-events:auto;cursor:grab;box-shadow:0 1px 3px rgba(0,0,0,.4);}';
                document.head.appendChild(st);
            }
            function hideSelectionChrome() { const l = document.querySelector('.kp-annot-sel'); if (l) l.remove(); }
            function drawSelectionChrome() {
                ensureSelStyles();
                const container = selContainer();
                if (!selAnnot || !container || !annotationManager) { hideSelectionChrome(); return; }
                const b = annotationManager.annotationCanvasBounds(selAnnot);
                if (!b) { hideSelectionChrome(); return; }
                const al = annotationManager.annotationCanvas;
                let layer = container.querySelector(':scope > .kp-annot-sel');
                if (!layer) { layer = document.createElement('div'); layer.className = 'kp-annot-sel'; container.appendChild(layer); }
                layer.style.left = al.style.left || '0'; layer.style.top = al.style.top || '0';
                layer.style.width = al.style.width; layer.style.height = al.style.height;
                layer.innerHTML = '';
                const rot = Number(selAnnot.rotation) || 0;
                const box = document.createElement('div'); box.className = 'box'; box.dataset.sel = 'move';
                box.style.left = b.left + 'px'; box.style.top = b.top + 'px'; box.style.width = b.width + 'px'; box.style.height = b.height + 'px';
                if (rot) box.style.transform = 'rotate(' + rot + 'deg)';
                layer.appendChild(box);
                [['nw', 0, 0], ['ne', b.width, 0], ['sw', 0, b.height], ['se', b.width, b.height]].forEach((h) => {
                    const el = document.createElement('div'); el.className = 'h ' + h[0]; el.dataset.handle = h[0];
                    el.style.left = h[1] + 'px'; el.style.top = h[2] + 'px'; box.appendChild(el);
                });
                const rl = document.createElement('div'); rl.className = 'rotline'; box.appendChild(rl);
                const rk = document.createElement('div'); rk.className = 'rot'; rk.dataset.handle = 'rotate'; box.appendChild(rk);
            }
            function selectAnnotation(a) { selAnnot = a; drawSelectionChrome(); }
            function clearAnnotationSelection() { selAnnot = null; hideSelectionChrome(); }
            if (typeof window !== 'undefined') {
                window.__pdfSelectedAnnotationStyle = (color, width) => {
                    if (selAnnot && annotationManager) { annotationManager.applyStyleToAnnotation(selAnnot, color, width); drawSelectionChrome(); markAnnotationDirty(); return true; }
                    return false;
                };
                window.__pdfClearAnnotationSelection = clearAnnotationSelection;
            }
            function cloneGeom(a) { return { rect: a.rect && a.rect.slice(), points: a.points && a.points.map(p => p.slice()), inkList: a.inkList && a.inkList.map(p => p.map(q => q.slice())), quadPoints: a.quadPoints && a.quadPoints.slice(), rotation: a.rotation }; }
            function restoreGeom(a, g) { if (g.rect) a.rect = g.rect.slice(); if (g.points) a.points = g.points.map(p => p.slice()); if (g.inkList) a.inkList = g.inkList.map(p => p.map(q => q.slice())); if (g.quadPoints) a.quadPoints = g.quadPoints.slice(); }

            document.addEventListener('pointerdown', (ev) => {
                if (!selectionEnabled()) return;
                const t = ev.target;
                const onHandle = t && t.dataset && t.dataset.handle;
                const onBody = t && t.dataset && t.dataset.sel === 'move';
                if (onHandle || onBody) {
                    // interacting with existing selection chrome
                    const container = selContainer();
                    const pos = getPos(ev, container);
                    const b = annotationManager.annotationCanvasBounds(selAnnot);
                    selDrag = { mode: onHandle === 'rotate' ? 'rotate' : (onHandle ? 'resize' : 'move'),
                        handle: onHandle, startPos: pos, snap: cloneGeom(selAnnot),
                        cx: b.left + b.width / 2, cy: b.top + b.height / 2, startRot: Number(selAnnot.rotation) || 0 };
                    ev.preventDefault(); ev.stopPropagation();
                    return;
                }
                // click on the page: hit-test an annotation
                const container = (t && t.closest && t.closest('.pdf-page')) || selContainer();
                if (!container) return;
                refreshToolPageContext(container);
                const pos = getPos(ev, container);
                const hit = annotationManager.annotationAtCanvasPoint(pos.x, pos.y);
                if (hit) {
                    selectAnnotation(hit);
                    selDrag = { mode: 'move', startPos: pos, snap: cloneGeom(hit) };
                    ev.preventDefault(); ev.stopPropagation();
                } else if (selAnnot) {
                    clearAnnotationSelection();
                }
            }, true);
            document.addEventListener('pointermove', (ev) => {
                if (!selDrag || !selAnnot || !annotationManager) return;
                const container = selContainer(); if (!container) return;
                const pos = getPos(ev, container);
                if (selDrag.mode === 'move') {
                    restoreGeom(selAnnot, selDrag.snap);
                    annotationManager.translateAnnotationCanvas(selAnnot, pos.x - selDrag.startPos.x, pos.y - selDrag.startPos.y);
                    annotationManager.renderAnnotations();
                } else if (selDrag.mode === 'resize') {
                    restoreGeom(selAnnot, selDrag.snap);
                    // For a rotated annotation, map the pointer back into its
                    // un-rotated frame so resize stays intuitive.
                    let px = pos.x, py = pos.y;
                    const rot = selDrag.startRot || 0;
                    if (rot) { const a = -rot * Math.PI / 180, dx = px - selDrag.cx, dy = py - selDrag.cy; px = selDrag.cx + dx * Math.cos(a) - dy * Math.sin(a); py = selDrag.cy + dx * Math.sin(a) + dy * Math.cos(a); }
                    annotationManager.resizeAnnotationCanvas(selAnnot, selDrag.handle, px, py);
                    annotationManager.renderAnnotations();
                } else if (selDrag.mode === 'rotate') {
                    const ang = Math.atan2(pos.y - selDrag.cy, pos.x - selDrag.cx) * 180 / Math.PI + 90;
                    selAnnot.rotation = Math.round(ang);
                    annotationManager.renderAnnotations();
                }
                drawSelectionChrome();
                ev.preventDefault(); ev.stopPropagation();
            }, true);
            document.addEventListener('pointerup', () => { if (selDrag) { markAnnotationDirty(); selDrag = null; } }, true);
            document.addEventListener('keydown', (ev) => {
                if (!selAnnot || !selectionEnabled()) return;
                if (ev.key === 'Delete' || ev.key === 'Backspace') {
                    const a = selAnnot; clearAnnotationSelection(); annotationManager.deleteAnnotation(a); markAnnotationDirty();
                    ev.preventDefault();
                } else if (ev.key === 'Escape') { clearAnnotationSelection(); }
            });

            toolInteractionBound = true;
        }

        const $toggleAnnotationsBtn = document.getElementById('toggleAnnotationsBtn');
        const $annotationTools = document.getElementById('annotationTools');
        const setToolbarVisible = (visible) => {
            if (!$annotationTools) return;
            $annotationTools.style.display = visible ? 'block' : 'none';
            if ($toggleAnnotationsBtn) {
                $toggleAnnotationsBtn.textContent = visible ? '✖️ Close Tools' : '📝 Annotations & Forms';
            }
        };

        if ($toggleAnnotationsBtn && $annotationTools) {
            $toggleAnnotationsBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                const isVisible = $annotationTools.style.display !== 'none';
                setToolbarVisible(!isVisible);
                console.log('Annotation toolbar toggled:', !isVisible ? 'visible' : 'hidden');
            };
        }

        const $highlightBtn = document.getElementById('highlightBtn');
        const $drawBtn = document.getElementById('drawBtn');
        const $commentBtn = document.getElementById('commentBtn');
        const $stampBtn = document.getElementById('stampBtn');

        if ($highlightBtn) {
            $highlightBtn.onclick = () => {
                createVectorHighlightFromSelection();
            };
        }

        if ($drawBtn) {
            $drawBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                setActiveTool('draw');
            };
        }

        if ($commentBtn) {
            $commentBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                setActiveTool('comment');
            };
        }

        if ($stampBtn) {
            $stampBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                refreshToolPageContext();
                const pageHeight = (window.__currentPageData && Number(window.__currentPageData.height)) || 792;
                const stamp = {
                    id: annotationManager.generateId(),
                    type: 'stamp',
                    page: Number.isInteger(window.__currentPageIndex) ? window.__currentPageIndex : 0,
                    rect: [36, pageHeight - 150, 220, pageHeight - 96],
                    color: [0.2, 0.7, 0.95],
                    contents: 'STAMP',
                    created: new Date(),
                    modified: new Date()
                };
                annotationManager.addAnnotation(stamp);
                console.log('Created stamp annotation:', stamp.id);
            };
        }

        const $formCheckboxBtn = document.getElementById('formCheckboxBtn');
        const $formTextBtn = document.getElementById('formTextBtn');
        const $formRadioBtn = document.getElementById('formRadioBtn');
        const $formDropdownBtn = document.getElementById('formDropdownBtn');

        if ($formCheckboxBtn) {
            $formCheckboxBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                setActiveTool('form:checkbox');
            };
        }

        if ($formTextBtn) {
            $formTextBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                setActiveTool('form:text');
            };
        }

        if ($formRadioBtn) {
            $formRadioBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                setActiveTool('form:radio');
            };
        }

        if ($formDropdownBtn) {
            $formDropdownBtn.onclick = () => {
                if (!requireEditMode()) {
                    return;
                }
                initializeAnnotationSystem();
                setActiveTool('form:dropdown');
            };
        }

        const colorButtons = [
            { id: 'colorYellow', color: [1, 1, 0] },
            { id: 'colorGreen', color: [0, 1, 0] },
            { id: 'colorPink', color: [1, 0.75, 0.8] },
            { id: 'colorBlue', color: [0, 0.5, 1] }
        ];

        for (const btn of colorButtons) {
            const $btn = document.getElementById(btn.id);
            if ($btn) {
                $btn.onclick = () => {
                    if (!isEditModeActive()) {
                        return;
                    }
                    if (annotationManager) {
                        annotationManager.setHighlightColor(btn.color);
                        console.log('Highlight color set to:', btn.color);
                        colorButtons.forEach(b => {
                            const $b = document.getElementById(b.id);
                            if ($b)
                                $b.style.border = '2px solid transparent';
                        });
                        $btn.style.border = '2px solid #333';
                    }
                };
            }
        }

        const sideToolActions = {
            'annotation-comment': 'comment',
            'annotation-draw': 'draw',
            'annotation-textbox': 'textbox',
            'annotation-rect': 'rect',
            'annotation-ellipse': 'ellipse',
            'annotation-line': 'line',
            'annotation-triangle': 'triangle',
            // Form fields (drag to place; the FormFieldCreationTool builds them).
            'form-checkbox': 'form:checkbox',
            'form-text': 'form:text',
            'form-radio': 'form:radio',
            'form-dropdown': 'form:dropdown'
        };
        document.querySelectorAll('[data-pdf-action]').forEach((control) => {
            const action = control.dataset && control.dataset.pdfAction;
            const tool = sideToolActions[action];
            if (!tool || control.dataset.annotationToolBound === '1') return;
            control.dataset.annotationToolBound = '1';
            control.addEventListener('click', (ev) => {
                ev.preventDefault();
                if (!requireEditMode()) return;
                initializeAnnotationSystem();
                setActiveTool(tool);
            });
        });

        if (typeof window !== 'undefined') {
            // Set the draw/shape/line/textbox color (CSS hex or [r,g,b] 0-1) and
            // stroke width for NEW annotations. Ensures the manager exists so a
            // colour picked before any tool is activated still takes effect.
            window.__pdfSetAnnotationStyle = (color, width) => {
                initializeAnnotationSystem();
                if (!annotationManager) return;
                if (color != null) {
                    let rgb = color;
                    if (typeof color === 'string') {
                        const h = color.replace('#', '');
                        const n = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
                        rgb = [parseInt(n.slice(0, 2), 16) / 255, parseInt(n.slice(2, 4), 16) / 255, parseInt(n.slice(4, 6), 16) / 255];
                    }
                    if (Array.isArray(rgb) && rgb.every(Number.isFinite)) annotationManager.drawingColor = rgb;
                }
                if (Number.isFinite(Number(width)) && Number(width) > 0) annotationManager.drawingWidth = Number(width);
            };
            // Re-render the annotation layer at the CURRENT zoom so committed
            // annotations stay crisp instead of pixelating when the page scales.
            // Called by the viewport's post-zoom refresh.
            window.__pdfRefreshAnnotationLayers = () => {
                try {
                    if (!annotationManager) return;
                    const anyAnnots = annotationManager.getAllAnnotations && annotationManager.getAllAnnotations().length;
                    if (!anyAnnots) return;
                    refreshToolPageContext();
                } catch (_) {}
            };
            window.__pdfSetAnnotationEditMode = (enabled) => {
                isEditModeEnabled = !!enabled;
                if (isEditModeEnabled) {
                    initializeAnnotationSystem();
                    setToolbarVisible(true);
                    if ($toggleAnnotationsBtn) {
                        $toggleAnnotationsBtn.style.display = 'none';
                    }
                    // Enable form field edit mode
                    if (formFieldManager && typeof formFieldManager.enableEditMode === 'function') {
                        formFieldManager.enableEditMode();
                    }
                } else {
                    activeTool = null;
                    syncAnnotationToolButtons();
                    setToolbarVisible(false);
                    if (formFieldManager) {
                        formFieldManager.setTool(null);
                        // Disable form field edit mode
                        if (typeof formFieldManager.disableEditMode === 'function') {
                            formFieldManager.disableEditMode();
                        }
                    }
                    if ($toggleAnnotationsBtn) {
                        $toggleAnnotationsBtn.style.display = '';
                    }
                }
            };
        }
    }

    if (typeof window !== 'undefined') {
        window.__pdfInitAnnotationTooling = initAnnotationTooling;
    }

    async function resolveFieldActionFromChain(chain, params) {
        for (const node of chain) {
            const directAction = await buildActionObject(node.dict, params);
            if (directAction && (directAction.destKey || directAction.uri || directAction.actionType)) {
                return directAction;
            }
            const additionalActionDict = await extractAdditionalActionDictionaryString(node.dict, params);
            if (additionalActionDict) {
                const aaAction = await buildActionObject(additionalActionDict, params);
                if (aaAction && (aaAction.destKey || aaAction.uri || aaAction.actionType)) {
                    return aaAction;
                }
            }
        }
        return null;
    }
    async function buildImportedWidgetField(entry, dictStr, params, currentPageIndex, outContainer, onNavigate) {
        const rect = parseRect(dictStr);
        if (!rect)
            return null;
        const chain = await resolveFieldHierarchy(entry, dictStr, params);
        const fieldType = decodePdfTextToken(findInheritedFieldToken(chain, 'FT'));
        if (!fieldType)
            return null;
        const qualifiedName = buildQualifiedFieldName(chain);
        const fieldName = qualifiedName || decodePdfTextToken(extractTopLevelValueToken(dictStr, 'T')) || `ImportedField_${Date.now()}`;
        const altName = decodePdfTextToken(findInheritedFieldToken(chain, 'TU'));
        const mappingName = decodePdfTextToken(findInheritedFieldToken(chain, 'TM'));
        const flags = parsePdfIntegerToken(findInheritedFieldToken(chain, 'Ff'), 0);
        const currentValue = normalizeFieldValueToken(findInheritedFieldToken(chain, 'V'));
        const defaultValue = normalizeFieldValueToken(findInheritedFieldToken(chain, 'DV'));
        const fieldRef = findOwningFieldRef(chain) || (entry && entry.ref) || '';
        const borderWidthMatch = String(dictStr || '').match(/\/BS\s*<<[\s\S]*?\/W\s+([-+]?\d*\.?\d+)/);
        const borderWidth = borderWidthMatch ? parseFloat(borderWidthMatch[1]) : null;
        // Parse default appearance (/DA) for font name, size, color
        const daRaw = decodePdfTextToken(findInheritedFieldToken(chain, 'DA')) || '';
        let daFontName = null, daFontSize = null, daColor = null;
        if (daRaw) {
            const m = daRaw.match(/\/(\w+)\s+([\d.]+)\s+Tf/);
            if (m) { daFontName = m[1]; daFontSize = parseFloat(m[2]); }
            const cm = daRaw.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/);
            if (cm) {
                const r = Math.round(parseFloat(cm[1]) * 255);
                const g = Math.round(parseFloat(cm[2]) * 255);
                const b = Math.round(parseFloat(cm[3]) * 255);
                daColor = `rgb(${r},${g},${b})`;
            } else {
                const gm = daRaw.match(/([\d.]+)\s+g\b/);
                if (gm) { const v = Math.round(parseFloat(gm[1]) * 255); daColor = `rgb(${v},${v},${v})`; }
            }
        }
        const baseField = {
            id: `imported_${(entry && entry.ref ? entry.ref : fieldName).replace(/\s+/g, '_').replace(/[^\w.-]/g, '_')}`,
            imported: true,
            page: currentPageIndex,
            rect,
            fieldName,
            qualifiedName,
            altName,
            mappingName,
            fieldRef,
            sourceRef: (entry && entry.ref) || '',
            readOnly: !!(flags & 1),
            required: !!(flags & 2),
            noExport: !!(flags & 4),
            hidden: false,
            defaultValue,
            daRaw,
            daFontName,
            daFontSize,
            daColor,
            borderWidth,
            created: new Date(),
            modified: new Date()
        };
        let field = null;
        if (fieldType === 'Tx') {
            field = Object.assign({}, baseField, {
                type: 'text',
                value: currentValue,
                multiline: !!(flags & 4096),
                maxLength: parsePdfIntegerToken(findInheritedFieldToken(chain, 'MaxLen'), null),
                // PDF text "comb" flag (bit 24): display one character per cell.
                comb: !!(flags & 16777216)
            });
        }
        else if (fieldType === 'Btn') {
            const isRadio = !!(flags & 32768);
            const isPushButton = !!(flags & 65536);
            const appearanceState = extractWidgetAppearanceState(dictStr);
            if (isPushButton) {
                const action = await resolveFieldActionFromChain(chain, params);
                field = Object.assign({}, baseField, {
                    type: 'button',
                    label: extractButtonCaption(dictStr) || altName || fieldName,
                    value: '',
                    action
                });
                field.onActivate = async () => {
                    if (action) {
                        action.annotationRef = baseField.sourceRef;
                        action.fieldRef = baseField.fieldRef;
                        action.fieldName = baseField.fieldName;
                        action.qualifiedName = baseField.qualifiedName;
                        action.mappingName = baseField.mappingName;
                        await executePdfAction(action, params, { onNavigate, outContainer, sourceField: field });
                    }
                };
            }
            else if (isRadio) {
                const exportValue = appearanceState && appearanceState !== 'Off'
                    ? appearanceState
                    : (currentValue || defaultValue || 'Yes');
                field = Object.assign({}, baseField, {
                    type: 'radio',
                    group: qualifiedName || fieldName,
                    exportValue,
                    value: currentValue ? currentValue === exportValue : appearanceState === exportValue
                });
            }
            else {
                const exportValue = (appearanceState && appearanceState !== 'Off')
                    ? appearanceState
                    : (currentValue || defaultValue || 'Yes');
                field = Object.assign({}, baseField, {
                    type: 'checkbox',
                    exportValue,
                    value: currentValue ? currentValue === exportValue : appearanceState === exportValue
                });
            }
        }
        else if (fieldType === 'Ch') {
            const options = extractChoiceOptions(findInheritedFieldToken(chain, 'Opt'));
            field = Object.assign({}, baseField, {
                type: 'dropdown',
                options: options.length ? options : [
                    { display: 'Option 1', value: 'Option 1' },
                    { display: 'Option 2', value: 'Option 2' }
                ],
                value: currentValue || ''
            });
        }
        if (field) {
            field.hidden = isFieldHiddenByState(field);
            // Attach /AA + /A JavaScript actions so form-manager can dispatch
            // them on focus / blur / keystroke / mouseup / etc.
            try {
                const acts = await extractFieldActions(dictStr, params);
                if (acts && Object.keys(acts).length) field.__actions = acts;
            } catch (e) {
                if (typeof window !== 'undefined' && window.PDF_DEBUG_ANNOTATIONS) {
                    console.warn('[Forms] extractFieldActions failed:', e);
                }
            }
        }
        return field;
    }

    /**
     * Render imported form fields (Widget annotations) from PDF
     * Converts Widget annotations into interactive FormFieldManager elements
     */
    async function renderForms(params, outContainer, onNavigate) {
        const pageDict = params && typeof params.pageDict === 'string' ? params.pageDict : '';
        const annots = extractAnnotEntries(pageDict, params);

        if (typeof window.__pdfAppendDebug === 'function') {
            window.__pdfAppendDebug(`[Forms] Checking ${annots.length} annotations for Widget subtypes`);
        }

        if (!annots.length)
            return;

        let formFieldManager = window.__pdfFormFieldManager;
        if (!formFieldManager) {
            if (typeof FormFieldManager === 'undefined') {
                console.warn('[Forms] FormFieldManager not available');
                return;
            }
            formFieldManager = new FormFieldManager();
            window.__pdfFormFieldManager = formFieldManager;
        }

        const currentPageIndex = Number.isInteger(params === null || params === void 0 ? void 0 : params.pageIndex)
            ? params.pageIndex
            : (Number.isInteger(window.__currentPageIndex) ? window.__currentPageIndex : 0);
        const pageHeight = params.height || 792;
        const pageBox = Array.isArray(params === null || params === void 0 ? void 0 : params.pageBox) ? params.pageBox : null;
        const offsetY = pageBox ? (pageBox[1] || 0) : 0;
        formFieldManager.initializeForPage(currentPageIndex, pageHeight, 1, outContainer, offsetY);

        const importedFields = [];
        for (const entry of annots) {
            const ref = entry && entry.ref ? entry.ref : '';
            const annotObj = ref ? await loadObject(ref, params) : null;
            const dictStr = (annotObj && (annotObj.dict || annotObj.raw || '')) || (entry && entry.dict) || '';
            if (!/\/Subtype\s*\/Widget\b/.test(dictStr))
                continue;
            const field = await buildImportedWidgetField(entry, dictStr, params, currentPageIndex, outContainer, onNavigate);
            if (!field)
                continue;
            importedFields.push(field);
            if (typeof window.__pdfAppendDebug === 'function') {
                window.__pdfAppendDebug(`[Forms] Added ${field.type} field: ${field.qualifiedName || field.fieldName}`);
            }
        }

        if (typeof formFieldManager.setImportedFields === 'function') {
            formFieldManager.setImportedFields(currentPageIndex, importedFields);
        }
        else {
            formFieldManager.clearAll();
            importedFields.forEach(field => formFieldManager.addField(field));
        }

        console.log('[Forms] Loaded', formFieldManager.getAllFields().length, 'form fields');

        // Run document-level JavaScript once per document. We key off the
        // catalog dict identity so a re-render of the same document does not
        // re-run scripts (which could re-install setInterval timers, etc.).
        try {
            const catalogDict = params && params.catalogDict;
            if (catalogDict && typeof window !== 'undefined') {
                if (window.__pdfJsDocBootKey !== catalogDict) {
                    window.__pdfJsDocBootKey = catalogDict;
                    if (window.__pdfJsSandbox && typeof window.__pdfJsSandbox.reset === 'function') {
                        window.__pdfJsSandbox.reset();
                    }
                    if (typeof window.__pdfRunDocJavaScripts === 'function') {
                        await window.__pdfRunDocJavaScripts(params);
                    }
                }
            }
        } catch (e) {
            console.warn('[pdf-js] doc-level script bootstrap failed:', e);
        }
    }

    if (typeof window !== 'undefined') {
        window.renderForms = renderForms;
    }

    // ----- Document-level JavaScript bootstrap -----------------------------
    // Extract /OpenAction (if it is a JavaScript action) and the catalog's
    // /Names /JavaScript name tree (document-level scripts) and feed them to
    // the sandbox.
    async function collectDocJavaScripts(params) {
        const scripts = [];
        if (!params) return scripts;
        const catalogDict = String(params.catalogDict || params.catalog || '');
        if (!catalogDict) return scripts;
        // OpenAction
        try {
            let openTok = extractValueTokenAfterKey(catalogDict, 'OpenAction');
            if (openTok) {
                let openDict = '';
                if (openTok.startsWith('<<')) openDict = openTok;
                else if (isIndirectRefToken(openTok)) {
                    const obj = await loadObject(openTok, params);
                    openDict = obj ? String(obj.dict || obj.raw || '') : '';
                }
                if (openDict) {
                    const s = decodePdfNameToken(parseDestTokenFromText(openDict, 'S') || '');
                    if (s === 'JavaScript') {
                        const src = await extractJavaScriptSource(openDict, params);
                        if (src) scripts.push({ name: 'OpenAction', script: src });
                    }
                }
            }
        } catch (_) {}
        // Catalog /AA
        try {
            const aa = extractDictContent(catalogDict, 'AA');
            if (aa) {
                for (const k of ['WC', 'WS', 'DS', 'WP', 'DP']) {
                    let nested = extractDictContent(aa, k);
                    if (!nested) {
                        const r = extractValueTokenAfterKey(aa, k);
                        if (r && isIndirectRefToken(r)) {
                            const obj = await loadObject(r, params);
                            nested = obj ? String(obj.dict || obj.raw || '') : '';
                        }
                    }
                    if (!nested) continue;
                    const s = decodePdfNameToken(parseDestTokenFromText(nested, 'S') || '');
                    if (s === 'JavaScript') {
                        const src = await extractJavaScriptSource(nested, params);
                        if (src) scripts.push({ name: 'Doc.' + k, script: src });
                    }
                }
            }
        } catch (_) {}
        // /Names /JavaScript name tree
        try {
            const namesTok = extractValueTokenAfterKey(catalogDict, 'Names');
            let namesDict = '';
            if (namesTok) {
                if (namesTok.startsWith('<<')) namesDict = namesTok;
                else if (isIndirectRefToken(namesTok)) {
                    const obj = await loadObject(namesTok, params);
                    namesDict = obj ? String(obj.dict || obj.raw || '') : '';
                }
            }
            if (namesDict) {
                const jsTok = extractValueTokenAfterKey(namesDict, 'JavaScript');
                let jsTree = '';
                if (jsTok) {
                    if (jsTok.startsWith('<<')) jsTree = jsTok;
                    else if (isIndirectRefToken(jsTok)) {
                        const obj = await loadObject(jsTok, params);
                        jsTree = obj ? String(obj.dict || obj.raw || '') : '';
                    }
                }
                if (jsTree) {
                    const entries = await walkJavaScriptNameTree(jsTree, params);
                    for (const e of entries) scripts.push(e);
                }
            }
        } catch (_) {}
        return scripts;
    }

    async function walkJavaScriptNameTree(treeDict, params) {
        const out = [];
        const namesArr = extractValueTokenAfterKey(treeDict, 'Names');
        if (namesArr && namesArr.startsWith('[')) {
            const inner = extractTopLevelArrayContent(namesArr) || '';
            // Pairs: (name) ref-or-dict, (name) ref-or-dict, ...
            const tokenRe = /\(([\s\S]*?)\)\s*((?:\d+\s+\d+\s+R)|<<[\s\S]*?>>)/g;
            let m;
            while ((m = tokenRe.exec(inner))) {
                const name = m[1];
                const ref = m[2];
                let dict = ref;
                if (/^\d+\s+\d+\s+R$/.test(ref.trim())) {
                    const obj = await loadObject(ref.trim(), params);
                    dict = obj ? String(obj.dict || obj.raw || '') : '';
                }
                if (!dict) continue;
                const s = decodePdfNameToken(parseDestTokenFromText(dict, 'S') || '');
                if (s === 'JavaScript') {
                    const src = await extractJavaScriptSource(dict, params);
                    if (src) out.push({ name: 'Names:' + name, script: src });
                }
            }
        }
        const kidsTok = extractValueTokenAfterKey(treeDict, 'Kids');
        if (kidsTok && kidsTok.startsWith('[')) {
            const inner = extractTopLevelArrayContent(kidsTok) || '';
            const refRe = /(\d+)\s+(\d+)\s+R/g;
            let rm;
            while ((rm = refRe.exec(inner))) {
                const kidKey = rm[1] + ' ' + rm[2];
                const kidObj = await loadObject(kidKey, params);
                const kidDict = kidObj ? String(kidObj.dict || kidObj.raw || '') : '';
                if (!kidDict) continue;
                const childScripts = await walkJavaScriptNameTree(kidDict, params);
                for (const e of childScripts) out.push(e);
            }
        }
        return out;
    }

    async function runDocLevelJavaScripts(params) {
        const sb = (typeof window !== 'undefined') ? window.__pdfJsSandbox : null;
        if (!sb || typeof sb.runScript !== 'function') return;
        const scripts = await collectDocJavaScripts(params);
        // Also run the current page's PageOpen (/AA/O) script. This is where
        // Doom-in-PDF stores its bootstrap (defines key_down/key_up/...).
        const pageScripts = await collectPageJavaScripts(params);
        for (const s of pageScripts) scripts.push(s);
        if (scripts.length) console.log('[pdf-js] running', scripts.length, 'script(s):', scripts.map(s => s.name).join(', '));
        for (const s of scripts) {
            try { sb.runScript(s.script, { source: s.name }); }
            catch (e) { console.warn('[pdf-js] script failed:', s.name, e); }
        }
    }

    async function collectPageJavaScripts(params) {
        const out = [];
        const pageDict = params && params.pageDict ? String(params.pageDict) : '';
        if (!pageDict) return out;
        // Direct /AA on page dict
        const aaDict = extractDictContent(pageDict, 'AA');
        const orderedKeys = ['O', 'C']; // PageOpen, PageClose
        const queues = [{ dict: aaDict, label: 'page' }];
        // Also handle /AA being an indirect ref
        if (!aaDict) {
            const aaTok = extractValueTokenAfterKey(pageDict, 'AA');
            if (aaTok && isIndirectRefToken(aaTok)) {
                const obj = await loadObject(aaTok, params);
                const raw = obj ? String(obj.dict || obj.raw || '') : '';
                if (raw) queues[0] = { dict: raw, label: 'page' };
            }
        }
        for (const q of queues) {
            if (!q.dict) continue;
            for (const k of orderedKeys) {
                let nested = extractDictContent(q.dict, k);
                if (!nested) {
                    const ref = extractValueTokenAfterKey(q.dict, k);
                    if (ref && isIndirectRefToken(ref)) {
                        const obj = await loadObject(ref, params);
                        nested = obj ? String(obj.dict || obj.raw || '') : '';
                    }
                }
                if (!nested) continue;
                const script = await extractJavaScriptSource(nested, params);
                if (script) out.push({ name: 'Page.' + k, script });
            }
        }
        return out;
    }

    if (typeof window !== 'undefined') {
        window.__pdfRunDocJavaScripts = runDocLevelJavaScripts;
        window.__pdfCollectDocJavaScripts = collectDocJavaScripts;
    }
})();
