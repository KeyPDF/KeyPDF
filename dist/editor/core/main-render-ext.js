"use strict";
// Rendering and viewport module
// Uses window.__pdfShared for shared state
// Ensure shared state exists before module logic (replaces removed main-shared.js)
(function ensureSharedState() {
    const scope = (typeof window !== "undefined") ? window : (typeof globalThis !== "undefined" ? globalThis : null);
    if (!scope)
        return;
    const shared = scope.__pdfShared || {};
    scope.__pdfShared = shared;
    if (!shared.objects)
        shared.objects = new Map();
    if (!shared.pages)
        shared.pages = [];
    if (!shared.fontCache)
        shared.fontCache = new Map();
    if (!shared.parsedFontByRef)
        shared.parsedFontByRef = new Map();
    if (!shared.displayListByPage)
        shared.displayListByPage = new Map();
    if (!shared.xrefEntries)
        shared.xrefEntries = new Map();
    if (!shared.attachments)
        shared.attachments = [];
    if (shared.rootKey == null)
        shared.rootKey = "";
    if (!shared.hasOwnProperty("fileBytes"))
        shared.fileBytes = null;
    if (!shared.hasOwnProperty("fileText"))
        shared.fileText = "";
    if (!shared.debugInfo)
        shared.debugInfo = [];
    if (!shared.viewHistory)
        shared.viewHistory = [];
    if (typeof shared.historyIndex !== "number")
        shared.historyIndex = -1;
    if (!shared.imageUrls)
        shared.imageUrls = [];
    if (!shared.perf)
        shared.perf = { log: [], spans: new Map(), sections: [] };
    if (!shared.hasOwnProperty("advancedAnalyzer"))
        shared.advancedAnalyzer = null;
    if (!shared.hasOwnProperty("standardFontPrefetchPromise"))
        shared.standardFontPrefetchPromise = null;
    if (!shared.reset) {
        shared.reset = function () {
            this.objects.clear();
            this.pages.length = 0;
            this.fontCache.clear();
            if (this.parsedFontByRef) this.parsedFontByRef.clear();
            if (this.displayListByPage) this.displayListByPage.clear();
            this.xrefEntries.clear();
            this.attachments.length = 0;
            this.rootKey = "";
            this.fileBytes = null;
            this.fileText = "";
            this.debugInfo.length = 0;
            this.viewHistory.length = 0;
            this.historyIndex = -1;
            this.imageUrls.forEach((url) => {
                try {
                    URL.revokeObjectURL(url);
                }
                catch (_a) { }
            });
            this.imageUrls.length = 0;
        };
    }
})();

(function() {
    const shared = window.__pdfShared;
    const objects = shared.objects;
    const pages = shared.pages;
    const fontCache = shared.fontCache;
    const debugInfo = shared.debugInfo;
    const xrefEntries = shared.xrefEntries;
    const attachments = shared.attachments;
    let rootKey = shared.rootKey || '';
    let fileBytes = shared.fileBytes;
    let fileText = shared.fileText;
    function extractNamedResourceValue(dictText, resourceName) {
        const text = String(dictText || '');
        const idx = text.search(new RegExp(`/${resourceName}\\b`));
        if (idx < 0)
            return '';
        let pos = idx + resourceName.length + 1;
        while (pos < text.length && /\s/.test(text[pos]))
            pos++;
        if (text.startsWith('<<', pos))
            return extractTopLevelDictSlice(text.slice(pos));
        const ref = text.slice(pos).match(/^(\d+)\s+(\d+)\s+R\b/);
        return ref ? ref[0] : '';
    }
    async function preloadPatternsAndShadings(pageDict) {
        if (!pageDict)
            return;
        const refs = new Set();
        const enqueueRefs = (src, keys) => {
            if (!src)
                return;
            for (const key of keys) {
                const re = new RegExp(`/${key}\\s+(\\d+)\\s+(\\d+)\\s+R`, 'g');
                let m;
                while ((m = re.exec(src))) {
                    refs.add(`${m[1]} ${m[2]} R`);
                }
                // Also handle inline resource dictionaries (e.g., /Pattern << /P1 5 0 R >>)
                const inlineRe = new RegExp(`/${key}\\s*<<([\\s\\S]*?)>>`, 'g');
                let inlineMatch;
                while ((inlineMatch = inlineRe.exec(src))) {
                    const body = inlineMatch[1] || '';
                    const refRe = /(\\d+)\\s+(\\d+)\\s+R/g;
                    let refMatch;
                    while ((refMatch = refRe.exec(body))) {
                        refs.add(`${refMatch[1]} ${refMatch[2]} R`);
                    }
                }
            }
        };
        enqueueRefs(pageDict, ['Pattern', 'Shading']);
        const seen = new Set();
        while (refs.size) {
            const [ref] = refs;
            refs.delete(ref);
            if (seen.has(ref))
                continue;
            seen.add(ref);
            const obj = await getObjectByKey(ref);
            if (!obj)
                continue;
            const dict = obj.dict || obj.raw || '';
            enqueueRefs(dict, ['Shading', 'Function', 'Pattern']);
        }
    }
    const checkEncryption = (typeof window !== 'undefined' && typeof window.checkEncryption === 'function')
        ? window.checkEncryption
        : (txt) => /\/Encrypt\b/.test(txt || '');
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
    
    // --- Node/CLI rendering helper ------------------------------------------------
    // Reuse the existing parser + renderer to convert PDF pages into canvases (and
    // binary buffers when running under Node).
    function resetCoreStateForApi() {
        objects.clear();
        pages.length = 0;
        fontCache.clear();
        rootKey = '';
        debugInfo.length = 0;
        xrefEntries.clear();
        attachments.length = 0;
        fileBytes = null;
        shared.fileBytes = fileBytes;
        fileText = '';
        shared.fileText = fileText;
    }
    function buildExportCanvas(sourceCanvas, options = {}) {
        if (!sourceCanvas || typeof sourceCanvas.getContext !== 'function' || options.transparentBackground === true) {
            return sourceCanvas;
        }
        const exportCanvas = document.createElement('canvas');
        exportCanvas.width = sourceCanvas.width;
        exportCanvas.height = sourceCanvas.height;
        const exportCtx = exportCanvas.getContext('2d', { alpha: false }) || exportCanvas.getContext('2d');
        if (!exportCtx) {
            return sourceCanvas;
        }
        exportCtx.fillStyle = '#fff';
        exportCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
        exportCtx.drawImage(sourceCanvas, 0, 0);
        return exportCanvas;
    }
    async function renderPdfToImages(pdfInput, options = {}) {
        const fs = (typeof require !== 'undefined') ? require('fs') : null;
        const fmt = (options.format || 'png').toLowerCase();
        const pageFilter = Array.isArray(options.pages) ? options.pages : null;
        const password = options.password || null;
        let bytes = null;
        if (pdfInput instanceof Uint8Array) {
            bytes = pdfInput;
        }
        else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(pdfInput)) {
            bytes = new Uint8Array(pdfInput);
        }
        else if (typeof pdfInput === 'string' && fs) {
            bytes = new Uint8Array(fs.readFileSync(pdfInput));
        }
        if (!(bytes instanceof Uint8Array)) {
            throw new Error('renderPdfToImages expects a file path, Buffer, or Uint8Array.');
        }
        resetCoreStateForApi();
        fileBytes = bytes;
        shared.fileBytes = fileBytes;
        fileText = new TextDecoder('latin1').decode(bytes);
        shared.fileText = fileText;
        if (typeof window !== 'undefined') {
            try {
                window.__pdfFileBytes = fileBytes;
            }
            catch (_) { /* ignore */ }
        }
        await discoverRootAndXrefs(fileText, fileBytes);
        rootKey = shared.rootKey || rootKey || '';
        if (checkEncryption(fileText) && typeof window !== 'undefined' && typeof window.__setupPdfEncryption === 'function') {
            const ok = await window.__setupPdfEncryption(password);
            if (!ok) {
                throw new Error('Encrypted PDF; password missing or unsupported encryption method.');
            }
        }
        const rootObj = rootKey ? await getObjectByKey(rootKey) : null;
        if (!pages.length && rootKey && rootObj) {
            await collectPagesFromRoot(rootKey);
        }
        if (!pages.length) {
            await collectPages();
        }
        dedupePagesInPlace();
        const targets = pageFilter
            ? pageFilter.map(p => (p > 0 ? p - 1 : p)).filter(i => i >= 0 && i < pages.length)
            : pages.map((_, i) => i);
        if (!targets.length) {
            console.error('[renderPdfToImages] No pages discovered for rendering');
            return [{
                    ok: false,
                    pageIndex: 0,
                    pageNumber: 1,
                    width: 0,
                    height: 0,
                    error: 'No pages discovered',
                    canvas: null,
                    renderOutcome: null
                }];
        }
        const results = [];
        if (typeof window !== 'undefined') {
            window.__PDF_RENDER_HEADLESS = true;
            window.__PDF_RENDER_ANNOTS = true;
            const outputScale = Number(options.outputScale);
            if (Number.isFinite(outputScale) && outputScale > 0 && outputScale !== 1 && window.PDF_RENDER_DPI == null) {
                window.PDF_RENDER_DPI = 72 * outputScale;
            }
        }
        for (const idx of targets) {
            const page = pages[idx];
            if (!page)
                continue;
            const pageKey = `${page.num} ${page.gen}`;
            const obj = await getObjectByKey(pageKey);
            if (!obj)
                continue;
            if (obj.raw && obj.raw.indexOf('stream') !== -1 && !obj.processed) {
                await extractAndDecodeStream(obj, fileBytes, fileText);
                obj.processed = true;
            }
            let mediaBox = null;
            try {
                mediaBox = await getPageBox(pageKey);
            }
            catch (_) { /* fallback below */ }
            if (!mediaBox)
                mediaBox = [0, 0, 612, 792];
            const width = (mediaBox[2] - mediaBox[0]) || 612;
            const height = (mediaBox[3] - mediaBox[1]) || 792;
            fontCache.clear();
            try {
                const dictText = obj.dict || '';
                const rawText = obj.raw || '';
                const pageDictText = rawText.length > dictText.length ? rawText : dictText;
                const resourceValue = extractNamedResourceValue(pageDictText, 'Resources');
                const resM = resourceValue
                    ? resourceValue.match(/^(?:(\d+)\s+(\d+)\s+R|(<<[\s\S]*>>))$/)
                    : null;
                if (resM) {
                    if (resM[1] && resM[2]) {
                        const rKey = `${resM[1]} ${resM[2]}`;
                        const rObj = await getObjectByKey(rKey);
                        if (rObj)
                            await cacheFontsFromResources(rObj.dict || '', pageKey);
                    }
                    else if (resM[3]) {
                        await cacheFontsFromResources(resM[3], pageKey);
                    }
                }
                if (fontCache.size === 0) {
                    await cacheFontsFromResources(obj.dict || obj.raw || '', pageKey);
                }
            }
            catch (_) { /* non-fatal for API use */ }
            // Content first, so the XObject preload can be filtered to the names
            // this page actually draws (shared-resources docs otherwise decode the
            // whole document's images here).
            const contentResult = await getPageContent(obj, true);
            const content = (typeof contentResult === 'string') ? contentResult : ((contentResult && contentResult.content) || '');
            const contentBytes = (contentResult && contentResult.contentBytes) || null;
            try {
                await preloadPageXObjects(pageKey, obj.dict || obj.raw || '', content);
            }
            catch (_) { /* non-fatal */ }
            try {
                await preloadPatternsAndShadings(obj.dict || obj.raw || '');
            }
            catch (_) { /* non-fatal */ }
            try {
                const keys = Array.from(fontCache.keys());
                console.log(`[renderPdfToImages] fontCache size=${fontCache.size} keys=${keys.join(',')}`);
            }
            catch (_) { /* ignore logging errors */ }
            const container = document.createElement('div');
            const renderParams = {
                content,
                contentBytes,
                fontCache,
                width,
                height,
                pageBox: mediaBox,
                xrefEntries,
                objects,
                fileBytes,
                pageDict: obj.dict || obj.raw || '',
                pageIndex: idx
            };
            const renderOutcome = await window.renderPage(renderParams, container, document.getElementById('viewportWrapper') || null);
            try {
                if (typeof window.renderAnnotations === 'function') {
                    const pgList = pages.map(p => ({ num: p.num, gen: p.gen }));
                    await window.renderAnnotations({ pageDict: obj.dict || obj.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: pageKey, pageIndex: idx }, container);
                    if (typeof window.__pdfRenderRichMedia === 'function') {
                        try { await window.__pdfRenderRichMedia({ pageDict: obj.dict || obj.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: pageKey, pageIndex: idx }, container); }
                        catch (_) { /* non-fatal */ }
                    }
                    if (typeof window.__pdfEnsureDocOutline === 'function') {
                        try { window.__pdfEnsureDocOutline({ objects, pages: pgList }); }
                        catch (_) { /* non-fatal */ }
                    }
                }
            }
            catch (e) {
                console.warn('annotations render error:', e);
            }
            const canvas = container.querySelector('canvas');
            if (!canvas) {
                results.push({ pageIndex: idx, ok: false, error: 'Canvas not produced', renderOutcome });
                continue;
            }
            const exportCanvas = buildExportCanvas(canvas, options);
            let buffer = null;
            let dataUrl = null;
            const mime = (fmt === 'jpg' || fmt === 'jpeg') ? 'image/jpeg' : 'image/png';
            if (typeof exportCanvas.toBuffer === 'function') {
                buffer = exportCanvas.toBuffer(mime);
            }
            else if (typeof exportCanvas.toDataURL === 'function') {
                dataUrl = exportCanvas.toDataURL(mime);
                if (typeof Buffer !== 'undefined' && dataUrl.startsWith('data:')) {
                    buffer = Buffer.from(dataUrl.split(',')[1], 'base64');
                }
            }
            results.push({
                ok: true,
                pageIndex: idx,
                pageNumber: idx + 1,
                width,
                height,
                buffer,
                dataUrl,
                canvas: exportCanvas,
                renderOutcome
            });
        }
        return results;
    }
    window.renderPdfToImages = renderPdfToImages;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports.renderPdfToImages = renderPdfToImages;
    }

    // Viewport controller IIFE (part of render module)
    (() => {
    const KEY = '__pdfViewportControllerSingleton__';
    if (window[KEY])
        return;
    window[KEY] = true;
    // Signal to other scripts (e.g., viewport.js fallback) that the advanced
    // zoom/viewport controller is active so they don't override it.
    window.__PDF_ADVANCED_VIEWPORT = true;
    const ZS = {
        mode: 'fit-page',
        zoom: 1,
        min: 0.05,
        max: 20,
        padding: 16,
    };
    // Track panning offsets separately from the inherent centering. These values
    // represent additional translation in pixels applied on top of the normal
    // fit calculations. Exposed on the window so other parts of the app can
    // reset or inspect pan state.
    const PDFPan = { x: 0, y: 0 };
    window.PDFPan = PDFPan;
    const ZOOM_STEPS = [
        0.05, 0.0833, 0.125, 0.25, 0.3333, 0.5, 0.667, 0.75,
        1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16, 20
    ];
    let textLayerRefreshTimer = 0;
    let lastTextLayerScale = null;
    let lastRenderedScale = null;
    const RENDER_SCALE_RATIO = 1.35;
    let textLayerRefreshInFlight = false;
    function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
    function snapZoomScale(current, factor) {
        const cur = clamp(Number(current) || 1, ZS.min, ZS.max);
        const rawFactor = Number(factor) || 1;
        if (Math.abs(rawFactor - 1) < 0.0001)
            return cur;
        const target = clamp(cur * rawFactor, ZS.min, ZS.max);
        const steps = ZOOM_STEPS
            .filter((v) => v >= ZS.min && v <= ZS.max)
            .slice()
            .sort((a, b) => a - b);
        const dir = rawFactor > 1 ? 1 : -1;
        const EPS = 0.002;
        const targetStep = steps.reduce((best, step) => {
            return Math.abs(step - target) < Math.abs(best - target) ? step : best;
        }, steps[0]);
        if (dir > 0) {
            if (targetStep > cur + EPS)
                return targetStep;
            return steps.find((step) => step > cur + EPS) || ZS.max;
        }
        if (targetStep < cur - EPS)
            return targetStep;
        for (let i = steps.length - 1; i >= 0; i--) {
            if (steps[i] < cur - EPS)
                return steps[i];
        }
        return ZS.min;
    }
    function scaleChangeIsSignificant(current) {
        if (!Number.isFinite(current) || current <= 0) return false;
        if (!Number.isFinite(lastRenderedScale) || lastRenderedScale <= 0) return true;
        const ratio = current / lastRenderedScale;
        return ratio >= RENDER_SCALE_RATIO || ratio <= 1 / RENDER_SCALE_RATIO;
    }
    function queueTextLayerRefresh(force = false) {
        if (textLayerRefreshTimer) {
            clearTimeout(textLayerRefreshTimer);
            textLayerRefreshTimer = 0;
        }
        const run = () => {
            textLayerRefreshTimer = 0;
            if (textLayerRefreshInFlight) return;
            const currentScale = Number(window.__PDF_LAST_VIEW_SCALE) || null;
            if (!force && currentScale && !scaleChangeIsSignificant(currentScale)) return;
            const out = document.getElementById('outputContainer');
            if (!out || (typeof out.__pdfRerenderTextLayer !== 'function' && typeof out.__pdfRerenderFullPage !== 'function'))
                return;
            textLayerRefreshInFlight = true;
            if (currentScale) lastRenderedScale = currentScale;
            const onDone = () => { textLayerRefreshInFlight = false; };
            try {
                const rerender = (typeof out.__pdfRerenderTextLayer === 'function')
                    ? out.__pdfRerenderTextLayer
                    : out.__pdfRerenderFullPage;
                Promise.resolve(rerender.call(out, {
                    fast: true,
                    visibleOnly: rerender === out.__pdfRerenderFullPage
                }))
                    .then(onDone, onDone);
            }
            catch (_) { onDone(); }
        };
        if (force) { run(); return; }
        textLayerRefreshTimer = window.setTimeout(run, 500);
    }
    function detectPageSize(out) {
        if (!out)
            return { w: 1024, h: 1024 };
        const cached = out.__pdfDetectedPageSize;
        const first = out.firstElementChild;
        if (cached && cached.first === first && cached.styleWidth === out.style.width && cached.styleHeight === out.style.height) {
            return cached.value;
        }
        let w = parseFloat(out.style.width);
        let h = parseFloat(out.style.height);
        const c = first;
        if ((!w || !h) && c) {
            if (c.tagName === 'CANVAS' && c.width && c.height) {
                w = w || c.width;
                h = h || c.height;
            }
            if (c.tagName === 'SVG') {
                const vb = c.getAttribute('viewBox');
                if (vb) {
                    const parts = vb.trim().split(/[ ,]+/).map(Number);
                    if (parts.length === 4) {
                        w = w || parts[2];
                        h = h || parts[3];
                    }
                }
                const sw = parseFloat(c.getAttribute('width'));
                const sh = parseFloat(c.getAttribute('height'));
                if (!w && sw)
                    w = sw;
                if (!h && sh)
                    h = sh;
            }
            if (c.tagName === 'IMG' && c.naturalWidth && c.naturalHeight) {
                w = w || c.naturalWidth;
                h = h || c.naturalHeight;
            }
            if ((!w || !h) && c.offsetWidth && c.offsetHeight) {
                w = w || c.offsetWidth;
                h = h || c.offsetHeight;
            }
        }
        if (!w || !h) {
            if (out.scrollWidth && out.scrollHeight) {
                w = w || out.scrollWidth;
                h = h || out.scrollHeight;
            }
        }
        const value = { w: w || 1024, h: h || 1024 };
        out.__pdfDetectedPageSize = {
            first,
            styleWidth: out.style.width,
            styleHeight: out.style.height,
            value
        };
        return value;
    }
    window.fitPDFViewport = function fitPDFViewport() {
        const wrap = document.getElementById('viewportWrapper');
        const out = document.getElementById('outputContainer');
        if (!wrap || !out)
            return;
        const { w: pageW, h: pageH } = detectPageSize(out);
        const vw = wrap.clientWidth - ZS.padding * 2;
        const vh = wrap.clientHeight - ZS.padding * 2;
        // Guard: if the viewport has no dimensions yet (e.g. during fullscreen
        // transition) skip the fit — applying scale(0) would make pages invisible.
        if (!vw || !vh || !pageW || !pageH)
            return;
        let S;
        if (ZS.mode === 'fit-width')
            S = vw / pageW;
        else if (ZS.mode === 'fit-height')
            S = vh / pageH;
        else if (ZS.mode === 'custom')
            S = ZS.zoom;
        else
            S = Math.min(vw / pageW, vh / pageH);
        if (ZS.mode === 'fit-page')
            S = Math.min(S, 1);
        S = clamp(S, ZS.min, ZS.max);
        if (typeof window !== 'undefined') {
            window.__PDF_LAST_VIEW_SCALE = S;
        }
        // Apply panning offsets on top of the default centered translation. The
        // PDFPan values allow the user to drag the page within the viewport.
        const tx = Math.floor((wrap.clientWidth - pageW * S) / 2) + (PDFPan.x || 0);
        const ty = Math.floor((wrap.clientHeight - pageH * S) / 2) + (PDFPan.y || 0);
        out.style.transformOrigin = 'left top';
        out.style.transform = `translate(${tx}px, ${ty}px) scale(${S})`;
        if (Math.abs((lastTextLayerScale || 0) - S) > 0.001) {
            lastTextLayerScale = S;
            queueTextLayerRefresh();
        }
    };
    window.fitPage = () => {
        // Reset pan offsets when fitting the page
        PDFPan.x = 0;
        PDFPan.y = 0;
        ZS.mode = 'fit-page';
        window.fitPDFViewport();
    };
    window.fitWidth = () => {
        PDFPan.x = 0;
        PDFPan.y = 0;
        ZS.mode = 'fit-width';
        window.fitPDFViewport();
    };
    window.fitHeight = () => {
        PDFPan.x = 0;
        PDFPan.y = 0;
        ZS.mode = 'fit-height';
        window.fitPDFViewport();
    };
    function zoomAtPoint(clientX, clientY, factor) {
        const wrap = document.getElementById('viewportWrapper');
        const out = document.getElementById('outputContainer');
        const { w: pageW, h: pageH } = detectPageSize(out);
        const rect = wrap.getBoundingClientRect();
        const vw = wrap.clientWidth - ZS.padding * 2;
        const vh = wrap.clientHeight - ZS.padding * 2;
        let S;
        if (ZS.mode === 'fit-width')
            S = vw / pageW;
        else if (ZS.mode === 'fit-height')
            S = vh / pageH;
        else if (ZS.mode === 'custom')
            S = ZS.zoom;
        else
            S = Math.min(vw / pageW, vh / pageH);
        if (ZS.mode === 'fit-page')
            S = Math.min(S, 1);
        S = clamp(S, ZS.min, ZS.max);
        // Convert point to page space
        const px = clientX - rect.left - (wrap.clientWidth - pageW * S) / 2 - (PDFPan.x || 0);
        const py = clientY - rect.top - (wrap.clientHeight - pageH * S) / 2 - (PDFPan.y || 0);
        const fx = px / S, fy = py / S;
        // Apply zoom
        ZS.mode = 'custom';
        const newS = snapZoomScale(S, factor);
        ZS.zoom = newS;
        // Keep focus point under cursor
        const nx = fx * newS - px;
        const ny = fy * newS - py;
        PDFPan.x -= nx;
        PDFPan.y -= ny;
        window.fitPDFViewport();
    }
    window.zoomTo = (v) => {
        // Zoom centered on viewport center (used by +/- buttons)
        const wrap = document.getElementById('viewportWrapper');
        const rect = wrap.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const factor = clamp(Number(v) || 1, 0.01, 100);
        zoomAtPoint(cx, cy, factor);
    };
    window.getPDFZoom = () => ({ mode: ZS.mode, value: ZS.mode === 'custom' ? ZS.zoom : null });
    function burstRefit() {
        // Reduce frequency of viewport updates for better performance
        if (burstRefit.pending)
            return;
        burstRefit.pending = true;
        requestAnimationFrame(() => {
            window.fitPDFViewport();
            burstRefit.pending = false;
        });
    }
    window.onPDFFileLoaded = function () {
        window.fitPage();
        burstRefit();
    };
    const originalRenderPage = window.renderPage;
    if (typeof originalRenderPage !== 'function') {
        console.error('[renderPage] Base renderer missing; text/images modules likely failed to load.');
    }
    else {
        window.renderPage = async function (...args) {
            if (typeof window.spanStart === 'function') {
                window.spanStart('Render page');
            }
            const pageData = args[0] || {};
            renderCtxStack.push({ pageData, pageDict: pageData.pageDict || '', resources: pageData.resources || '', resourceStack: pageData.resourceStack || [] });
            let renderResult = null;
            try {
                if (typeof originalRenderPage === 'function') {
                    renderResult = await originalRenderPage.apply(this, args);
                }
                try {
                    // `processCommands` (from `dist/text.js`) already executes `Do` operators
                    // in correct paint order on the main canvas. The extra "Do pass" is a
                    // fallback for renderers that don't handle XObjects, but it cannot
                    // preserve ordering relative to non-Do drawing ops (fills/strokes/text).
                    //
                    // Enable explicitly with `window.PDF_RUN_XOBJECT_DO_PASS = true`.
                    const forceDoPass = !!window.PDF_RUN_XOBJECT_DO_PASS;
                    const hasPrimaryDoHandling = typeof window.processCommands === 'function' &&
                        typeof window.preparePageImageResources === 'function';
                    if (forceDoPass || !hasPrimaryDoHandling) {
                        await runXObjectDoPass(pageData, renderResult, args[1]);
                    }
                }
                catch (err) {
                    console.warn('[XObjectFallback] Error while replaying Do operators:', err);
                }
            }
            finally {
                renderCtxStack.pop();
            }
            let _renderMs = 0;
            if (typeof window.spanEnd === 'function') {
                _renderMs = window.spanEnd('Render page');
            }
            // Offscreen exports do not mutate the live viewer dimensions.
            if (!pageData || pageData.renderIntent !== 'export') {
                burstRefit();
            }
            return renderResult;
        };
    }
    const outEl = document.getElementById('outputContainer');
    if (outEl && 'MutationObserver' in window) {
        const mo = new MutationObserver(() => {
            const z = window.getPDFZoom();
            if (z.mode !== 'custom')
                burstRefit();
        });
        mo.observe(outEl, { childList: true, subtree: true, attributes: true });
    }
    const wrapEl = document.getElementById('viewportWrapper');
    if (wrapEl && 'ResizeObserver' in window) {
        const ro = new ResizeObserver(burstRefit);
        ro.observe(wrapEl);
    }
    else {
        window.addEventListener('resize', burstRefit);
    }
    // -----------------------------------------------------------------------
    // XObject renderer for nested Form/Image Do operators. This pass ensures
    // Do operators are executed and propagates resource stacks and Form
    // matrices during recursive renders.
    const PDF_CT_IDENTITY = [1, 0, 0, 1, 0, 0];
    const renderCtxStack = [];
    function currentCtxEntry() {
        return renderCtxStack[renderCtxStack.length - 1] || null;
    }
    function mult(a, b) {
        // Standard PDF/Canvas 2x3 matrix multiply (concatenate transforms).
        return [
            a[0] * b[0] + a[2] * b[1],
            a[1] * b[0] + a[3] * b[1],
            a[0] * b[2] + a[2] * b[3],
            a[1] * b[2] + a[3] * b[3],
            a[0] * b[4] + a[2] * b[5] + a[4],
            a[1] * b[4] + a[3] * b[5] + a[5],
        ];
    }
    function resolveCanvasElement(renderResult, outContainer) {
        if (renderResult && typeof renderResult.getContext === 'function')
            return renderResult;
        if (outContainer && typeof outContainer.querySelector === 'function') {
            const found = outContainer.querySelector('canvas');
            if (found)
                return found;
        }
        if (typeof window !== 'undefined' && typeof window.getLastRenderedCanvas === 'function') {
            return window.getLastRenderedCanvas();
        }
        return null;
    }
    async function runXObjectDoPass(pageData, renderResult, outContainer) {
        var _a, _b;
        if (!pageData || typeof pageData.content !== 'string' || !pageData.content.length)
            return;
        if (typeof window.__pdfDrawXObject !== 'function')
            return;
        const canvas = resolveCanvasElement(renderResult, outContainer);
        if (!canvas)
            return;
        const ctx = canvas.getContext('2d');
        if (!ctx)
            return;
        const tokenize = (typeof tokenizePdf === 'function')
            ? tokenizePdf
            : (typeof window !== 'undefined' && typeof window.tokenizePdf === 'function'
                ? window.tokenizePdf
                : null);
        if (!tokenize)
            return;
        const tokens = tokenize(pageData.content);
        if (!tokens || !tokens.some((tok) => tok && tok.type === 'operator' && tok.value === 'Do'))
            return;
        const logicalW = Math.max(1, Math.round((_a = pageData.width) !== null && _a !== void 0 ? _a : canvas.width || 1));
        const logicalH = Math.max(1, Math.round((_b = pageData.height) !== null && _b !== void 0 ? _b : canvas.height || 1));
        const scaleX = logicalW ? canvas.width / logicalW : 1;
        const scaleY = logicalH ? canvas.height / logicalH : 1;
        ctx.save();
        ctx.translate(0, canvas.height);
        ctx.scale(Number.isFinite(scaleX) && scaleX !== 0 ? scaleX : 1, -(Number.isFinite(scaleY) && scaleY !== 0 ? scaleY : 1));
        const stack = [];
        let currentMatrix = PDF_CT_IDENTITY.slice();
        const toMatrix = (values) => {
            return [values[0], values[1], values[2], values[3], values[4], values[5]];
        };
        const readName = (tok) => {
            if (!tok)
                return '';
            const raw = String(tok.value || '');
            if (!raw)
                return '';
            return raw[0] === '/' ? raw.slice(1) : raw;
        };
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (!tok || tok.type !== 'operator')
                continue;
            if (tok.value === 'q') {
                stack.push(currentMatrix.slice());
                continue;
            }
            if (tok.value === 'Q') {
                currentMatrix = stack.length ? stack.pop() : PDF_CT_IDENTITY.slice();
                continue;
            }
            if (tok.value === 'cm') {
                const nums = [];
                let valid = true;
                for (let back = 6; back >= 1; back--) {
                    const op = tokens[i - back];
                    if (!op || op.type !== 'number') {
                        valid = false;
                        break;
                    }
                    nums.push(op.value);
                }
                if (valid) {
                    currentMatrix = mult(currentMatrix, toMatrix(nums));
                }
                continue;
            }
            if (tok.value === 'Do') {
                const name = readName(tokens[i - 1]);
                if (!name)
                    continue;
                try {
                    await window.__pdfDrawXObject(name, ctx, currentMatrix.slice());
                }
                catch (err) {
                    console.warn('[XObjectDoPass] Failed to draw XObject', name, err);
                }
            }
        }
        ctx.restore();
    }
    if (typeof window !== 'undefined') {
        window.runXObjectDoPass = runXObjectDoPass;
    }
    function parseNumberArrayFromDict(dictStr, key) {
        if (!dictStr)
            return null;
        const m = dictStr.match(new RegExp(`/${key}\\s*\\[([^\\]]+)\\]`));
        if (!m)
            return null;
        const parts = m[1].trim().split(/\s+/);
        const out = [];
        for (const p of parts) {
            const n = parseFloat(p);
            if (!Number.isNaN(n))
                out.push(n);
        }
        return out.length ? out : null;
    }
    function extractTopLevelDictSlice(src) {
        if (!src)
            return '';
        const start = src.indexOf('<<');
        if (start === -1)
            return '';
        let depth = 0;
        for (let i = start; i < src.length - 1; i++) {
            if (src[i] === '<' && src[i + 1] === '<') {
                depth++;
                i++;
            }
            else if (src[i] === '>' && src[i + 1] === '>') {
                depth--;
                i++;
                if (depth === 0)
                    return src.slice(start, i + 1);
            }
        }
        return src.slice(start);
    }
    async function resolveResourcesStack(dictStr, params, parentStack) {
        const stack = Array.isArray(parentStack) ? parentStack.slice() : [];
        if (!dictStr)
            return stack;
        const inline = dictStr.match(/\/Resources\s*<<([\s\S]*?)>>/);
        if (inline) {
            const full = extractTopLevelDictSlice(inline[0]) || inline[0];
            stack.unshift(full);
            return stack;
        }
        const ref = dictStr.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
        if (ref) {
            const key = `${ref[1]} ${ref[2]}`;
            const loader = (typeof window !== 'undefined' && (window.__pdfGetObjectByKey || window.getObjectByKey))
                || (typeof globalThis !== 'undefined' && typeof globalThis.getObjectByKey === 'function' ? globalThis.getObjectByKey : null)
                || (typeof getObjectByKey === 'function' ? getObjectByKey : null);
            if (!loader) {
                console.error('[resolveResourcesStack] window.__pdfGetObjectByKey is not available');
                return stack;
            }
            const obj = await loader(key);
            if (obj && (obj.dict || obj.raw)) {
                const nested = await resolveResourcesStack(obj.dict || obj.raw || '', params, stack);
                if (nested.length)
                    return nested;
                stack.unshift(obj.dict || obj.raw || '');
            }
        }
        return stack;
    }
    function findXObjectRefInResourceStack(name, stack) {
        const re = new RegExp(`/${name.replace(/([.*+?^${}()|[\\]\\\\])/g, '\\$1')}\\s+(\\d+)\\s+(\\d+)\\s+R`);
        for (const res of stack) {
            if (!res)
                continue;
            const xo = res.match(/\/XObject\s*<<([\s\S]*?)>>/);
            if (!xo)
                continue;
            const m = re.exec(xo[1]);
            if (m)
                return `${m[1]} ${m[2]}`;
        }
        return null;
    }
    async function ensureDecodedObject(obj) {
        if (!obj || obj.processed)
            return;
        if (obj.raw && obj.raw.indexOf('stream') !== -1) {
            await (window.__pdfExtractAndDecodeStream || extractAndDecodeStream)(obj, fileBytes, fileText);
            obj.processed = true;
        }
    }
    function getDecodedStreamString(obj) {
        if (!obj)
            return '';
        // Prefer the byte cache over a pre-analyzer string. WHATWG "latin1"
        // decoding is Windows-1252 and mutates PDF character codes 0x80-0x9f.
        if (obj._decodedBytes instanceof Uint8Array)
            return toLatin1String(obj._decodedBytes);
        if (typeof obj.decoded === 'string' && obj.decoded.length)
            return obj.decoded;
        if (obj.stream)
            return obj.stream;
        if (obj._fileStreamBytes instanceof Uint8Array)
            return toLatin1String(obj._fileStreamBytes);
        return '';
    }
    async function renderFormXObject(key, obj, dictStr, currentMatrix, baseCtxEntry, ctx) {
        var _j, _k, _l, _m, _o, _p;
        await ensureDecodedObject(obj);
        const objectMap = (baseCtxEntry === null || baseCtxEntry === void 0 ? void 0 : baseCtxEntry.pageData.objects) || (typeof objects !== 'undefined' ? objects : (typeof window !== 'undefined' && window.__pdfObjects) || null);
        const bytesRef = (baseCtxEntry === null || baseCtxEntry === void 0 ? void 0 : baseCtxEntry.pageData.fileBytes) || (typeof fileBytes !== 'undefined' ? fileBytes : (typeof window !== 'undefined' && window.__pdfFileBytes) || null);
        const bbox = parseNumberArrayFromDict(dictStr || '', 'BBox');
        const mtxArr = parseNumberArrayFromDict(dictStr || '', 'Matrix') || [];
        const formMtx = [
            (_j = mtxArr[0]) !== null && _j !== void 0 ? _j : 1,
            (_k = mtxArr[1]) !== null && _k !== void 0 ? _k : 0,
            (_l = mtxArr[2]) !== null && _l !== void 0 ? _l : 0,
            (_m = mtxArr[3]) !== null && _m !== void 0 ? _m : 1,
            (_o = mtxArr[4]) !== null && _o !== void 0 ? _o : 0,
            (_p = mtxArr[5]) !== null && _p !== void 0 ? _p : 0
        ];
        const composed = mult(currentMatrix || PDF_CT_IDENTITY, formMtx);
        let content = getDecodedStreamString(obj);
        if (!content)
            return;
        const w = bbox && bbox.length >= 4 ? Math.max(1e-3, bbox[2] - bbox[0]) : (baseCtxEntry.pageData.width || 1);
        const h = bbox && bbox.length >= 4 ? Math.max(1e-3, bbox[3] - bbox[1]) : (baseCtxEntry.pageData.height || 1);
        const childResources = await resolveResourcesStack(dictStr || '', baseCtxEntry.pageData, baseCtxEntry.resourceStack);
        // Prefer the render context's xref map, but fall back to the global map when available.
        const formXrefEntries = (baseCtxEntry === null || baseCtxEntry === void 0 ? void 0 : baseCtxEntry.pageData.xrefEntries) || (typeof xrefEntries !== 'undefined' ? xrefEntries : null);
        const formOpts = {
            content,
            fontCache: baseCtxEntry.pageData.fontCache || new Map(),
            width: w,
            height: h,
            xrefEntries: formXrefEntries,
            objects: objectMap,
            fileBytes: bytesRef,
            pageDict: dictStr || '',
            resources: childResources[0] || '',
            resourceStack: childResources
        };
        const off = document.createElement('div');
        renderCtxStack.push({ pageData: formOpts, resourceStack: childResources, pageDict: formOpts.pageDict, resources: formOpts.resources });
        try {
            if (typeof window.renderPage === 'function') {
                const renderOutcome = await window.renderPage(formOpts, off, null);
                const resultObj = renderOutcome && typeof renderOutcome.ok === 'boolean'
                    ? renderOutcome
                    : { ok: true, subsystem: "text", stage: 'render-page', data: renderOutcome };
                if (!resultObj.ok) {
                    const cnv = off.querySelector('canvas');
                    const ctx = cnv && cnv.getContext ? cnv.getContext('2d') : null;
                    if (ctx) {
                        overlayRenderer(ctx, resultObj, { x: 0, y: 0, width: cnv.width, height: cnv.height });
                    }
                }
            }
        }
        finally {
            renderCtxStack.pop();
        }
        const rendered = off.querySelector('canvas');
        if (!rendered)
            return;
        const logicalW = rendered.style.width ? (parseFloat(rendered.style.width) || w) : w;
        const logicalH = rendered.style.height ? (parseFloat(rendered.style.height) || h) : h;
        ctx.save();
        ctx.transform(composed[0], composed[1], composed[2], composed[3], composed[4], composed[5]);
        if (bbox && bbox.length >= 4) {
            ctx.beginPath();
            ctx.rect(bbox[0], bbox[1], bbox[2] - bbox[0], bbox[3] - bbox[1]);
            ctx.clip();
        }
        ctx.drawImage(rendered, 0, 0, logicalW, logicalH);
        ctx.restore();
    }
    window.__pdfDrawXObject = async function (name, ctx, currentMatrix) {
        const entry = currentCtxEntry();
        if (!entry || !entry.pageData)
            return;
        // If the image helper is available, delegate to it for full feature support.
        if (typeof window.preparePageImageResources === 'function') {
            try {
                const helper = await window.preparePageImageResources(entry.pageData, ctx);
                if (helper && typeof helper.drawXObject === 'function') {
                    await helper.drawXObject(name, ctx, currentMatrix || PDF_CT_IDENTITY);
                    return;
                }
            }
            catch (_a) {
                // Fall through to local handling
            }
        }
        const resStack = await resolveResourcesStack(entry.pageDict || entry.resources || '', entry.pageData, entry.resourceStack);
        const ref = findXObjectRefInResourceStack(name, resStack);
        if (!ref)
            return;
        const loader = (typeof window !== 'undefined' && (window.__pdfGetObjectByKey || window.getObjectByKey))
            || (typeof globalThis !== 'undefined' && typeof globalThis.getObjectByKey === 'function' ? globalThis.getObjectByKey : null)
            || (typeof getObjectByKey === 'function' ? getObjectByKey : null);
        if (!loader) {
            console.error('[__pdfDrawXObject] window.__pdfGetObjectByKey is not available');
            return;
        }
        const obj = await loader(ref);
        if (!obj)
            return;
        const dictStr = obj.dict || obj.raw || '';
        const subtype = (dictStr.match(/\/Subtype\s*\/([A-Za-z0-9]+)/) || [])[1] || '';
        if (/^Form$/i.test(subtype)) {
            await renderFormXObject(ref, obj, dictStr, currentMatrix || PDF_CT_IDENTITY, entry, ctx);
            return;
        }
        if (/^Image$/i.test(subtype)) {
            // Without the image module we lack full decoding; best effort using canvas native decode
            await ensureDecodedObject(obj);
            const streamStr = getDecodedStreamString(obj);
            // Minimal JPEG sniff
            const u8 = obj._decodedBytes instanceof Uint8Array ? obj._decodedBytes : null;
            if (u8 && u8.length > 3 && u8[0] === 0xFF && u8[1] === 0xD8) {
                const blob = new Blob([u8], { type: 'image/jpeg' });
                const url = URL.createObjectURL(blob);
                try {
                    const img = new Image();
                    const load = new Promise((res, rej) => { img.onload = () => res(null); img.onerror = rej; });
                    img.src = url;
                    await load;
                    ctx.save();
                    const m = currentMatrix || PDF_CT_IDENTITY;
                    ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
                    ctx.drawImage(img, 0, 0, 1, 1);
                    ctx.restore();
                }
                finally {
                    URL.revokeObjectURL(url);
                }
            }
            else if (streamStr) {
                // As a fallback, attempt data URL if stream already text of an image
                try {
                    const dataUrl = `data:image/png;base64,${btoa(streamStr)}`;
                    const img = new Image();
                    const load = new Promise((res, rej) => { img.onload = () => res(null); img.onerror = rej; });
                    img.src = dataUrl;
                    await load;
                    ctx.save();
                    const m = currentMatrix || PDF_CT_IDENTITY;
                    ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
                    ctx.drawImage(img, 0, 0, 1, 1);
                    ctx.restore();
                }
                catch (_b) { }
            }
        }
    };
    // ---------------------------------------------------------------------------
    // Interactive panning and smooth zoom controls
    //
    // Allow users to drag the page by holding the primary mouse button and
    // moving the pointer. The global PDFPan object stores the accumulated
    // translation offsets which are applied in fitPDFViewport(). We also
    // intercept the wheel event to implement smooth zooming. The zoom factor
    // responds to the scroll direction: scrolling up zooms in; down zooms out.
    {
        const wrap = document.getElementById('viewportWrapper');
        if (wrap) {
            let isPanning = false;
            let startX = 0, startY = 0, origX = 0, origY = 0;
            let spaceIsDown = false;
            let wheelZoomDelta = 0;
            let lastWheelZoomAt = 0;
            let wheelZoomResetTimer = 0;
            // Track Space for hand-tool panning
            document.addEventListener('keydown', (e) => {
                if (e.code === 'Space') {
                    if (!spaceIsDown) {
                        spaceIsDown = true;
                        wrap.style.cursor = 'grab';
                        e.preventDefault();
                    }
                }
            });
            document.addEventListener('keyup', (e) => {
                var _a;
                if (e.code === 'Space') {
                    spaceIsDown = false;
                    wrap.style.cursor = '';
                    if (isPanning) {
                        isPanning = false;
                        (_a = wrap.releasePointerCapture) === null || _a === void 0 ? void 0 : _a.call(wrap, e.pointerId || 0);
                    }
                }
            });
            wrap.addEventListener('pointerdown', (e) => {
                // Start panning only with Space+Left or Middle button
                const allowPan = (spaceIsDown && e.button === 0) || e.button === 1;
                if (!allowPan)
                    return;
                isPanning = true;
                startX = e.clientX;
                startY = e.clientY;
                origX = PDFPan.x;
                origY = PDFPan.y;
                wrap.setPointerCapture(e.pointerId);
                wrap.style.cursor = 'grabbing';
            });
            wrap.addEventListener('pointermove', (e) => {
                if (!isPanning)
                    return;
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                PDFPan.x = origX + dx;
                PDFPan.y = origY + dy;
                window.fitPDFViewport();
            });
            const endPan = () => { isPanning = false; wrap.style.cursor = spaceIsDown ? 'grab' : ''; };
            wrap.addEventListener('pointerup', endPan);
            wrap.addEventListener('pointercancel', endPan);
            wrap.addEventListener('wheel', (e) => {
                // Ctrl+wheel (or pinch on trackpad which sets ctrlKey) = zoom
                if (e.ctrlKey) {
                    e.preventDefault();
                    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                    if (now - lastWheelZoomAt < 220) {
                        wheelZoomDelta = 0;
                        return;
                    }
                    const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? wrap.clientHeight : 1);
                    wheelZoomDelta += (Number(e.deltaY) || 0) * unit;
                    if (wheelZoomResetTimer) clearTimeout(wheelZoomResetTimer);
                    wheelZoomResetTimer = window.setTimeout(() => { wheelZoomDelta = 0; }, 180);
                    if (Math.abs(wheelZoomDelta) < 40) return;
                    const zoomIn = wheelZoomDelta < 0;
                    wheelZoomDelta = 0;
                    lastWheelZoomAt = now;
                    const STEP = 1.12;
                    const factor = zoomIn ? STEP : 1 / STEP;
                    if (factor !== 1)
                        zoomAtPoint(e.clientX, e.clientY, factor);
                    return;
                }
                // Plain scroll or shift+scroll = pan the viewport
                const out = document.getElementById('outputContainer');
                const { w: pageW, h: pageH } = detectPageSize(out);
                const vw = wrap.clientWidth - ZS.padding * 2;
                const vh = wrap.clientHeight - ZS.padding * 2;
                let S;
                if (ZS.mode === 'fit-width') S = vw / pageW;
                else if (ZS.mode === 'fit-height') S = vh / pageH;
                else if (ZS.mode === 'custom') S = ZS.zoom;
                else S = Math.min(vw / pageW, vh / pageH);
                const contentW = pageW * S;
                const contentH = pageH * S;
                const canPanHoriz = contentW > wrap.clientWidth;
                const canPanVert = contentH > wrap.clientHeight;
                // Shift forces horizontal pan; otherwise pan vertically (or horizontally if wider than view)
                const horiz = e.shiftKey || (canPanHoriz && !canPanVert);
                const stepX = horiz ? (e.deltaY || e.deltaX) : (e.deltaX || 0);
                const stepY = !horiz ? (e.deltaY || 0) : 0;
                if (stepX !== 0 || stepY !== 0) {
                    e.preventDefault();
                    const k = 0.9;
                    PDFPan.x -= stepX * k;
                    PDFPan.y -= stepY * k;
                    window.fitPDFViewport();
                }
            }, { passive: false });
        }
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', window.onPDFFileLoaded);
    }
    else {
        window.onPDFFileLoaded();
    }
})();
function setupFontPreview() {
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
    let currentFontData = null;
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
            return latin1ToUint8(source);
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
                    let glyph = font.loadGlyphByCode(cp & 0xFF, currentFontData);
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
    const TYPE1_CHAR_NAME_MAP = {
        ' ': 'space', '!': 'exclam', '"': 'quotedbl', '#': 'numbersign', '$': 'dollar', '%': 'percent', '&': 'ampersand', '\'': 'quotesingle',
        '(': 'parenleft', ')': 'parenright', '*': 'asterisk', '+': 'plus', ',': 'comma', '-': 'hyphen', '.': 'period', '/': 'slash',
        ':': 'colon', ';': 'semicolon', '<': 'less', '=': 'equal', '>': 'greater', '?': 'question', '@': 'at', '[': 'bracketleft',
        '\\': 'backslash', ']': 'bracketright', '^': 'asciicircum', '_': 'underscore', '`': 'grave', '{': 'braceleft', '|': 'bar',
        '}': 'braceright', '~': 'asciitilde',
        '0': 'zero', '1': 'one', '2': 'two', '3': 'three', '4': 'four', '5': 'five', '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine'
    };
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
            currentFontData = fontData || null;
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

    // ========================================================================
    // Annotation & Forms System
    // ========================================================================

    // Initialize managers
    let annotationManager = null;
    let formFieldManager = null;
    let drawingTool = null;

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
    }

    // Toggle toolbar visibility
    const $toggleAnnotationsBtn = document.getElementById('toggleAnnotationsBtn');
    const $annotationTools = document.getElementById('annotationTools');

    if ($toggleAnnotationsBtn && $annotationTools) {
        $toggleAnnotationsBtn.onclick = () => {
            initializeAnnotationSystem();
            const isVisible = $annotationTools.style.display !== 'none';
            $annotationTools.style.display = isVisible ? 'none' : 'block';
            $toggleAnnotationsBtn.textContent = isVisible ? '📝 Annotations & Forms' : '✖️ Close Tools';
            console.log('Annotation toolbar toggled:', !isVisible ? 'visible' : 'hidden');
        };
    }

    // Wire up annotation tool buttons
    const $highlightBtn = document.getElementById('highlightBtn');
    const $drawBtn = document.getElementById('drawBtn');
    const $commentBtn = document.getElementById('commentBtn');
    const $stampBtn = document.getElementById('stampBtn');

    if ($highlightBtn) {
        $highlightBtn.onclick = () => {
            if (!annotationManager) {
                alert('Please open the Annotations & Forms toolbar first');
                return;
            }

            // Create highlight from selection
            const highlightId = annotationManager.createHighlightFromSelection();

            if (highlightId) {
                console.log('Created highlight:', highlightId);
                alert('Highlight created! You should see it on the page.');
            }
            else {
                alert('Please select some text first, then click Highlight');
            }
        };
    }

    if ($drawBtn) {
        $drawBtn.onclick = () => {
            alert('Drawing mode coming in Phase 3!');
        };
    }

    if ($commentBtn) {
        $commentBtn.onclick = () => {
            alert('Text comments coming in Phase 4!');
        };
    }

    if ($stampBtn) {
        $stampBtn.onclick = () => {
            alert('Stamps coming in Phase 4!');
        };
    }

    // Wire up form field tool buttons
    const $formCheckboxBtn = document.getElementById('formCheckboxBtn');
    const $formTextBtn = document.getElementById('formTextBtn');
    const $formRadioBtn = document.getElementById('formRadioBtn');
    const $formDropdownBtn = document.getElementById('formDropdownBtn');

    if ($formCheckboxBtn) {
        $formCheckboxBtn.onclick = () => {
            alert('Checkbox fields coming in Phase 5!');
        };
    }

    if ($formTextBtn) {
        $formTextBtn.onclick = () => {
            alert('Text fields coming in Phase 6!');
        };
    }

    if ($formRadioBtn) {
        $formRadioBtn.onclick = () => {
            alert('Radio buttons coming in Phase 7!');
        };
    }

    if ($formDropdownBtn) {
        $formDropdownBtn.onclick = () => {
            alert('Dropdowns coming in Phase 7!');
        };
    }

    // Wire up color buttons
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
                if (annotationManager) {
                    annotationManager.setHighlightColor(btn.color);
                    console.log('Highlight color set to:', btn.color);

                    // Visual feedback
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
}
// Expose for modules that initialize before this file is parsed.
if (typeof window !== 'undefined') {
    window.setupFontPreview = window.setupFontPreview || setupFontPreview;
}

    // Expose functions
    window.__pdfRender = { renderPdfToImages, resetCoreStateForApi };
})();
