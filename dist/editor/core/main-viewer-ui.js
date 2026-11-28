(function () {
    // Kill browser page-zoom on ctrl+wheel / trackpad pinch EVERYWHERE. The
    // per-viewport wheel handlers only preventDefault when the event reaches the
    // viewport wrapper — over the sidebar, toolbar, edit overlays or the gaps
    // between pages the ctrl+wheel fell through and the browser zoomed the whole
    // UI instead of the document ("sometimes it zooms the entire page"). A
    // capture-phase window listener always preventDefaults; preventDefault does
    // NOT stop propagation, so the app's own zoom (the wrap bubble handler) still
    // runs when the pointer is over the viewport.
    if (typeof window !== 'undefined' && !window.__pdfCtrlWheelGuard) {
        window.__pdfCtrlWheelGuard = true;
        window.addEventListener('wheel', function (e) {
            if (e.ctrlKey) { try { e.preventDefault(); } catch (_) {} }
        }, { passive: false, capture: true });
    }
})();
window.__pdfAttachMainViewerUi = function __pdfAttachMainViewerUi(ctx) {
    return (function () {
        with (ctx) {
    async function show(key, options = {}) {
        const skipHistory = !!(options && options.skipHistory);
        // inspectOnly: update the #out inspector without re-rendering the page into
        // #outputContainer (so it won't clobber the continuous-scroll viewer).
        const inspectOnly = !!(options && options.inspectOnly);

        const [num, gen] = key.split(' ').map(Number);
        const o = await getObjectByKey(key);
        const $out = document.getElementById('out');
        const outCont = document.getElementById('outputContainer');
        clearImageDownloadUrls();
        if (!o) {
            $out.textContent = `Object ${key} not found.`;
            outCont.innerHTML = '';
            return;
        }
        const isPage = /\/Type\s*\/Page\b/.test(o.dict || o.raw || '');
        // Always decode streams when present to keep XObject/image rendering consistent
        if (o.raw.indexOf('stream') !== -1) {
            await extractAndDecodeStream(o, fileBytes, fileText);
            o.processed = true;
        }
        // Use dict only if it looks like a proper "<< >>" dict; else fall back to raw
        const hasValidDict = !!(o.dict && /<<[\s\S]*>>/.test(o.dict));
        const dictOrRaw = hasValidDict ? o.dict : (o.raw || '');
        // Header + linkified dictionary/raw (escaped so << and >> display correctly)
        let header = `Object ${key} obj\n`;
        let body = linkifyToHtml(dictOrRaw);
        // Add download links for stream objects
        function buildDownloadLinks(obj) {
            const parts = [];
            const makeUrl = (u8, name) => {
                try {
                    const blob = new Blob([u8 instanceof Uint8Array ? u8 : latin1ToUint8(String(u8 || ''))], { type: 'application/octet-stream' });
                    const url = URL.createObjectURL(blob);
                    parts.push(`<a href="${url}" download="obj-${obj.num}-${obj.gen}-${name}.bin">Download ${name}</a>`);
                }
                catch (_) { }
            };
            if (obj._fileStreamBytes instanceof Uint8Array)
                makeUrl(obj._fileStreamBytes, 'compressed-file');
            if (obj._decryptedStreamBytes instanceof Uint8Array && obj._decryptedStreamBytes !== obj._fileStreamBytes)
                makeUrl(obj._decryptedStreamBytes, 'compressed-decrypted');
            if (obj._decodedBytes instanceof Uint8Array)
                makeUrl(obj._decodedBytes, 'decompressed');
            return parts.length ? ('\n\n----- Download -----\n' + parts.join(' | ')) : '';
        }
        async function buildImageDownloadSection(obj) {
            if (!obj || !/\/Subtype\s*\/Image\b/i.test(dictOrRaw || ''))
                return '';
            const decoder = (typeof decodeImageObject === 'function')
                ? decodeImageObject
                : (typeof window !== 'undefined' && typeof window.decodeImageObject === 'function'
                    ? window.decodeImageObject
                    : null);
            if (!decoder)
                return '';
            try {
                const result = await decoder(key, {
                    objects,
                    xrefEntries,
                    fileBytes,
                    pageDict: obj.dict || obj.raw || '',
                    pageIndex: pages.findIndex(p => `${p.num} ${p.gen}` === key)
                });
                if (!result || !result.ok || !result.data || !result.data.el)
                    return '';
                const el = result.data.el;
                const fallbackW = (el && (el.naturalWidth || el.width)) || 0;
                const fallbackH = (el && (el.naturalHeight || el.height)) || 0;
                const targetW = Math.max(1, result.data.w || fallbackW || 1);
                const targetH = Math.max(1, result.data.h || fallbackH || 1);
                const canvas = (el instanceof HTMLCanvasElement) ? el : (() => {
                    const cnv = document.createElement('canvas');
                    cnv.width = targetW;
                    cnv.height = targetH;
                    const ctx = cnv.getContext('2d');
                    if (ctx) {
                        ctx.drawImage(el, 0, 0, targetW, targetH);
                    }
                    return cnv;
                })();
                const makeUrl = async (type, quality) => {
                    if (canvas && typeof canvas.toBlob === 'function') {
                        const blob = await new Promise((res) => canvas.toBlob(res, type, quality));
                        if (blob) {
                            const url = URL.createObjectURL(blob);
                            imageDownloadUrls.push(url);
                            return url;
                        }
                    }
                    if (canvas && typeof canvas.toDataURL === 'function') {
                        try {
                            return canvas.toDataURL(type, quality);
                        }
                        catch (_e) { /* ignore */ }
                    }
                    return '';
                };
                const pngUrl = await makeUrl('image/png');
                const jpgUrl = await makeUrl('image/jpeg', 0.92);
                const links = [];
                if (pngUrl)
                    links.push(`<a href="${pngUrl}" download="obj-${obj.num}-${obj.gen}.png">Download PNG</a>`);
                if (jpgUrl)
                    links.push(`<a href="${jpgUrl}" download="obj-${obj.num}-${obj.gen}.jpg">Download JPEG</a>`);
                const meta = result.meta;
                const metaLine = meta
                    ? `Dimensions: ${meta.W}×${meta.H}  BPC=${meta.BPC}  ColorSpace=${meta.colorSpace}`
                    : `Dimensions: ${targetW}×${targetH}`;
                const preview = pngUrl
                    ? `<div><img src="${pngUrl}" alt="Image preview" style="max-width:100%;height:auto;border:1px solid #d1d5db;margin:4px 0;"></div>`
                    : '';
                const linksLine = links.length ? links.join(' | ') : '';
                if (!preview && !linksLine)
                    return '';
                return `\n\n----- Image Preview -----\n${metaLine}\n${preview}${linksLine}`;
            }
            catch (_e) {
                return '';
            }
        }
        if (o.raw.indexOf('stream') !== -1) {
            body += buildDownloadLinks(o);
            if (o.decoded) {
                const preview = o.decoded.length > 4000 ? `${o.decoded.slice(0, 4000)}\n… (truncated)` : o.decoded;
                body += `\n\n----- Decoded Stream Preview -----\n${linkifyToHtml(preview)}`;
            }
        }
        const imageDownloads = await buildImageDownloadSection(o);
        if (imageDownloads)
            body += imageDownloads;
        // If this is a /Page, show fonts, content stream, and render it
        let extra = '';
        if (isPage) {
            const contentResult = await getPageContent(o, true);
            const hasAnnots = /\/Annots\b/.test(o.dict || o.raw || '');
            const content = contentResult.content || contentResult;
            const contentText = typeof content === 'string' ? content : '';
            const contentBytes = contentResult.contentBytes || null;
            const pageFontCache = await getOrBuildPageFontCache(o, key, contentText);
            if (shouldEagerPreloadXObjects()) {
                try {
                    await preloadPageXObjects(key, o.dict || o.raw || '', contentText);
                }
                catch (e) {
                    debugInfo.push(`[XObject] Preload error for page ${key}: ${e && e.message}`);
                }
            }
            // Fonts section
            extra += `\n\n----- Fonts for Page ${key} -----\n`;
            if (fontCache.size === 0) {
                extra += 'No fonts cached for this page.\n';
            }
            else {
                const escapeAttr = (s) => String(s || '').replace(/"/g, '"');
                for (const [fontKey, f] of fontCache) {
                    let line = `${fontKey}: Type=${f.type}, Name=${f.name}, Encoding=${f.encoding}`;
                    const hasTTFBytes = f.ttfBytes instanceof Uint8Array && f.ttfBytes.length;
                    const hasTTFString = typeof f.ttf === 'string' && f.ttf.length;
                    const hasType1Bytes = f.type1Bytes instanceof Uint8Array && f.type1Bytes.length;
                    const hasType1String = typeof f.type1 === 'string' && f.type1.length;
                    const hasCFFBytes = f.cffBytes instanceof Uint8Array && f.cffBytes.length;
                    const hasCFFString = typeof f.cff === 'string' && f.cff.length;
                    if (hasTTFBytes) {
                        line += `, TTF Data=${f.ttfBytes.byteLength} bytes`;
                    }
                    else if (hasTTFString) {
                        line += `, TTF Data=${f.ttf.length} chars`;
                    }
                    if (hasType1Bytes) {
                        line += `, Type1 Data=${f.type1Bytes.byteLength} bytes`;
                    }
                    else if (hasType1String) {
                        line += `, Type1 Data=${f.type1.length} chars`;
                    }
                    if (hasCFFBytes) {
                        line += `, CFF Data=${f.cffBytes.byteLength} bytes`;
                    }
                    else if (hasCFFString) {
                        line += `, CFF Data=${f.cff.length} chars`;
                    }
                    if (f.fontFileType) {
                        line += `, Program=${f.fontFileType}`;
                    }
                    if (f.extension)
                        line += `, Extension=${f.extension}`;
                    const canPreview = hasTTFBytes || hasTTFString || hasType1Bytes || hasType1String || hasCFFBytes || hasCFFString;
                    if (canPreview) {
                        line += ` — <button type="button" class="font-preview-btn" data-font-preview="${escapeAttr(fontKey)}">Preview</button>`;
                    }
                    extra += line + '\n';
                }
            }
            // Enable fonts button if fonts are cached
            if ($fontsBtn)
                $fontsBtn.disabled = fontCache.size === 0;
            debugInfo.push(`[ContentBytes] contentResult type: ${typeof contentResult}, has contentBytes: ${!!contentBytes}, length: ${contentBytes ? contentBytes.length : 'N/A'}`);
            if (contentText.length) {
                extra += `\n\n----- Content Stream -----\n` + linkifyToHtml(contentText);
            }
            // Compute page size and render (even if content stream is empty)
            if (!inspectOnly) {
            let mediaBox = null;
            try {
                mediaBox = await getPageBox(key);
            }
            catch (_) { }
            if (!mediaBox)
                mediaBox = [0, 0, 612, 792];
            let width = (mediaBox[2] - mediaBox[0]) || 612;
            let height = (mediaBox[3] - mediaBox[1]) || 792;

            // Check for page rotation and swap dimensions if needed
            let pageRotation = 0;
            const rotateMatch = (o.dict || o.raw || '').match(/\/Rotate\s+(\d+)/);
            if (rotateMatch) {
                pageRotation = parseInt(rotateMatch[1]) % 360;
            }
            const needsSwap = pageRotation === 90 || pageRotation === 270;
            if (needsSwap) {
                // Swap width and height for display container
                outCont.style.width = `${height}px`;
                outCont.style.height = `${width}px`;
            } else {
                outCont.style.width = `${width}px`;
                outCont.style.height = `${height}px`;
            }

            outCont.innerHTML = '';
            if (typeof window.renderPage === 'function') {
                try {
                    const pageParams = { content: contentText, contentBytes, fontCache: pageFontCache, width, height, pageBox: mediaBox, xrefEntries, objects, fileBytes, pageDict: o.dict || o.raw || '', pageKey: key, currentPageKey: key };
                    // Extract root object number from rootKey (e.g., "1 0 R" -> 1)
                    const rootNum = rootKey ? parseInt(rootKey.split(' ')[0]) : 1;
                    const pageObjNum = o.num || 0;

                    // Store page data globally for isolated editor
                    window.__currentPageData = pageParams;
                    window.__currentPageContent = content;
                    window.__currentPageDict = o.dict || {};
                    window.fontCache = pageFontCache;
                    window.__rootObjNum = rootNum;
                    window.__currentPageObjNum = pageObjNum;
                    window.__currentPageIndex = pages.indexOf(o);
                    window.__currentPageKey = key;

                    const renderOutcome = await window.renderPage(pageParams, outCont, document.getElementById('viewportWrapper'));
                    const resultObj = renderOutcome && typeof renderOutcome.ok === 'boolean'
                        ? renderOutcome
                        : { ok: true, subsystem: "text", stage: 'render-page', data: renderOutcome };
                    if (resultObj.ok) {
                        debugInfo.push(`[Render] Page ${o.num} ${o.gen} rendered OK (w=${width}, h=${height}, contentLen=${contentText.length}).`);
                    }
                    else {
                        debugInfo.push(`[Render] ERROR rendering page ${o.num} ${o.gen}: ${resultObj.error || 'unknown error'}`);
                        const canvas = outCont.querySelector('canvas');
                        const ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null;
                        if (ctx) {
                            overlayRenderer(ctx, resultObj, { x: 0, y: 0, width: canvas.width, height: canvas.height });
                        }
                    }
                }
                catch (err) {
                    console.error('renderPage error:', err);
                    debugInfo.push(`[Render] ERROR rendering page ${o.num} ${o.gen}: ${err && err.message}`);
                }
                const pgList = (pages || []).map(p => ({ num: p.num, gen: p.gen }));
                const currentKey = `${o.num} ${o.gen}`;
                const currentPageIndex = pages.indexOf(o);
                // Render annotations overlay
                try {
                    if (typeof window.renderAnnotations === 'function') {
                        // Load Annots object if it's an indirect reference
                        const annotsRef = (o.dict || o.raw || '').match(/\/Annots\s+(\d+)\s+(\d+)\s+R/);
                        if (annotsRef) {
                            const annotsKey = `${annotsRef[1]} ${annotsRef[2]}`;
                            if (!objects.has(annotsKey)) {
                                await getObjectByKey(annotsKey);
                            }
                        }
                        await window.renderAnnotations({ pageDict: o.dict || o.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: currentKey, pageIndex: currentPageIndex }, outCont, async (destKey) => {
                            // Update dropdown and navigate
                            const idx = pgList.findIndex(pp => `${pp.num} ${pp.gen}` === destKey);
                            if (idx >= 0) {
                                const key = `${pages[idx].num} ${pages[idx].gen}`;
                                const sel = document.getElementById('pageSel');
                                if (sel)
                                    sel.value = key;
                                await show(key);
                            }
                        });
                        if (typeof window.__pdfRenderRichMedia === 'function') {
                            try { await window.__pdfRenderRichMedia({ pageDict: o.dict || o.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: currentKey, pageIndex: currentPageIndex }, outCont); }
                            catch (_) { /* non-fatal */ }
                        }
                    }
                }
                catch (e) {
                    console.warn('annotations render error:', e);
                }
                // Update object layers after annotations are rendered
                try {
                    if (typeof window.renderObjectPngLayers === 'function' && pageParams && resultObj) {
                        window.renderObjectPngLayers(pageParams, resultObj, outCont);
                    }
                }
                catch (e) {
                    console.warn('[ObjectLayers] Failed to update layers after annotations:', e);
                }
                // Render form widgets overlay for single-page mode
                try {
                    if (typeof window.renderForms === 'function') {
                        const __catalogDictForJs = (() => { try { if (!rootKey) return ''; const c = objects.get(rootKey) || objects.get(parseInt(String(rootKey).split(/\s+/)[0], 10)) || null; return c ? (c.dict || c.raw || '') : ''; } catch (_) { return ''; } })();
                        await window.renderForms({ pageDict: o.dict || o.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: currentKey, pageIndex: currentPageIndex, catalogDict: __catalogDictForJs }, outCont, async (destKey) => {
                            const targetIdx = pgList.findIndex(pp => `${pp.num} ${pp.gen}` === destKey);
                            if (targetIdx >= 0) {
                                const key = `${pages[targetIdx].num} ${pages[targetIdx].gen}`;
                                const sel = document.getElementById('pageSel');
                                if (sel)
                                    sel.value = key;
                                await show(key);
                            }
                        });
                    }
                }
                catch (e) {
                    console.warn('forms render error:', e);
                }
                if (!isPageWithinRenderWindow(pageDiv) && !isEditableContinuousPage(pageDiv)) {
                    unloadContinuousPage(pageDiv);
                }
            }
            else {
                debugInfo.push(`[Render] Skipped: window.renderPage is not defined.`);
                if (!hasAnnots) {
                    outCont.innerHTML = '<div style="padding: 20px; text-align: center;">No content to render</div>';
                }
            }
            } // end if (!inspectOnly)
        }
        else if (!inspectOnly) {
            outCont.innerHTML = '';
        }
        // Write to the inspector
        $out.innerHTML = `<pre>${header}${body}${extra}</pre>`;
        if (!skipHistory)
            recordView({ type: 'object', key });
    }
    // Expose the object inspector so the debug drawer can show the current page.
    if (typeof window !== 'undefined')
        window.__pdfShowObject = show;
    function extractInlineDictContent(text, key) {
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
            if (text.substr(i, 2) === '<<') {
                depth++;
                i += 2;
                continue;
            }
            if (text.substr(i, 2) === '>>') {
                depth--;
                if (depth === 0) {
                    return text.substring(startPos + 2, i);
                }
                i += 2;
                continue;
            }
            i++;
        }
        return null;
    }
    function extractInlineArrayContent(text, key) {
        if (!text)
            return null;
        const keyPattern = new RegExp(`\\/${key}\\s*\\[`);
        const match = keyPattern.exec(text);
        if (!match)
            return null;
        const startPos = match.index + match[0].length - 1;
        let depth = 0;
        for (let i = startPos; i < text.length; i++) {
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
        }
        return null;
    }
    function decodePdfTokenString(token) {
        const t = String(token || '').trim();
        if (!t)
            return '';
        if (t[0] === '/') {
            return decodePdfNameToken(t.slice(1));
        }
        if (t[0] === '(' && t[t.length - 1] === ')') {
            return decodePdfString(t.slice(1, -1));
        }
        if (t[0] === '<' && t[t.length - 1] === '>' && t[1] !== '<') {
            let hex = t.slice(1, -1).replace(/\s+/g, '');
            if (hex.length % 2 === 1)
                hex += '0';
            let out = '';
            for (let i = 0; i < hex.length; i += 2) {
                out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
            }
            return out;
        }
        return t;
    }
    function getObjectFromRefToken(refToken) {
        const m = String(refToken || '').match(/(\d+)\s+(\d+)\s+R/);
        if (!m)
            return null;
        const key = `${m[1]} ${m[2]}`;
        return objects.get(key) || objects.get(parseInt(m[1], 10)) || null;
    }
    function parseNamespaceDict(dictRaw, sourceLabel) {
        const dict = dictRaw || '';
        if (!dict)
            return null;
        const nsMatch = dict.match(/\/NS\s*(\((?:\\.|[^\\)])*\)|<[^>]*>|\/[^\s<>\[\]\(\){}]+)/);
        if (!nsMatch)
            return null;
        const roleMapNSMatch = dict.match(/\/RoleMapNS\s*(\d+)\s+(\d+)\s+R/);
        return {
            source: sourceLabel || '',
            ns: decodePdfTokenString(nsMatch[1]),
            hasRoleMapNS: !!roleMapNSMatch
        };
    }
    function collectStructureNamespaceSummary() {
        let catalogObj = null;
        if (rootKey) {
            catalogObj = objects.get(rootKey) || objects.get(parseInt(String(rootKey).split(/\s+/)[0], 10)) || null;
        }
        if (!catalogObj) {
            for (const obj of objects.values()) {
                const raw = obj && (obj.dict || obj.raw || '');
                if (raw && /\/Type\s*\/Catalog\b/.test(raw)) {
                    catalogObj = obj;
                    break;
                }
            }
        }
        if (!catalogObj) {
            return { present: false, roleMap: [], namespaces: [] };
        }
        const catalogDict = catalogObj.dict || catalogObj.raw || '';
        let structRaw = '';
        const structRef = catalogDict.match(/\/StructTreeRoot\s+(\d+)\s+(\d+)\s+R/);
        if (structRef) {
            const obj = getObjectFromRefToken(`${structRef[1]} ${structRef[2]} R`);
            structRaw = obj ? (obj.dict || obj.raw || '') : '';
        }
        else {
            const inlineStruct = extractInlineDictContent(catalogDict, 'StructTreeRoot');
            if (inlineStruct)
                structRaw = `<<${inlineStruct}>>`;
        }
        if (!structRaw) {
            return { present: false, roleMap: [], namespaces: [] };
        }
        const roleMap = [];
        const roleMapBody = extractInlineDictContent(structRaw, 'RoleMap');
        if (roleMapBody) {
            const roleRe = /\/([^\s<>\[\]\(\){}\/]+)\s+\/([^\s<>\[\]\(\){}\/]+)/g;
            let m;
            while ((m = roleRe.exec(roleMapBody))) {
                roleMap.push({
                    from: decodePdfNameToken(m[1]),
                    to: decodePdfNameToken(m[2])
                });
            }
        }
        const namespaces = [];
        const nsArray = extractInlineArrayContent(structRaw, 'Namespaces');
        if (nsArray) {
            const refRe = /(\d+)\s+(\d+)\s+R/g;
            let rm;
            while ((rm = refRe.exec(nsArray))) {
                const key = `${rm[1]} ${rm[2]} R`;
                const nsObj = getObjectFromRefToken(key);
                const parsed = parseNamespaceDict(nsObj ? (nsObj.dict || nsObj.raw || '') : '', key);
                if (parsed)
                    namespaces.push(parsed);
            }
            const inlineDictRe = /<<[\s\S]*?>>/g;
            let dm;
            while ((dm = inlineDictRe.exec(nsArray))) {
                const parsed = parseNamespaceDict(dm[0], 'inline');
                if (parsed)
                    namespaces.push(parsed);
            }
        }
        return {
            present: true,
            roleMap,
            namespaces
        };
    }
    function showDebugInfo(options = {}) {
        const g = (typeof window !== 'undefined' && window.__pdfDebugGraphic) ? window.__pdfDebugGraphic : null;
        if (g && typeof g.showDebugInfo === 'function') {
            g.showDebugInfo({
                debugInfo,
                objects,
                xrefEntries,
                fontCache,
                outEl: $out,
                collectStructureNamespaceSummary,
                recordView
            }, options);
            return;
        }
        const skipHistory = !!(options && options.skipHistory);
        $out.innerHTML = '<div class="debug-info"><h3>Debug Information</h3><div>Debug module unavailable.</div></div>';
        if (!skipHistory)
            recordView({ type: 'debug' });
    }
    async function drawSvgElementToCanvas(ctx, svg, dx, dy, dw, dh) {
        if (!ctx || !svg || typeof XMLSerializer === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
            return false;
        }
        let url = '';
        try {
            const text = new XMLSerializer().serializeToString(svg);
            const blob = new Blob([text], { type: 'image/svg+xml;charset=utf-8' });
            url = URL.createObjectURL(blob);
            const img = new Image();
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = () => reject(new Error('Could not rasterize SVG preview layer.'));
                img.src = url;
            });
            ctx.drawImage(img, dx, dy, dw, dh);
            return true;
        }
        catch (_) {
            return false;
        }
        finally {
            if (url)
                URL.revokeObjectURL(url);
        }
    }
    async function compositeRenderedThumbnailSource(sourceHost) {
        if (!sourceHost || !sourceHost.querySelectorAll)
            return null;
        const base = sourceHost.querySelector('canvas.pdf-main-canvas') || sourceHost.querySelector('canvas');
        if (!base || !base.width || !base.height)
            return null;
        const out = document.createElement('canvas');
        out.width = base.width;
        out.height = base.height;
        const ctx = out.getContext('2d', { alpha: true }) || out.getContext('2d');
        if (!ctx)
            return base;
        ctx.clearRect(0, 0, out.width, out.height);
        const hostWidth = Number(parseFloat(sourceHost.style.width)) || Number(parseFloat(base.style.width)) || base.width;
        const hostHeight = Number(parseFloat(sourceHost.style.height)) || Number(parseFloat(base.style.height)) || base.height;
        const scaleX = out.width / Math.max(1, hostWidth);
        const scaleY = out.height / Math.max(1, hostHeight);
        ctx.drawImage(base, 0, 0);
        const layers = Array.from(sourceHost.querySelectorAll('canvas, svg'))
            .filter((el) => el && el !== base && !(el.style && el.style.visibility === 'hidden'));
        for (const layer of layers) {
            const style = layer.style || {};
            const cssLeft = Number(parseFloat(style.left)) || 0;
            const cssTop = Number(parseFloat(style.top)) || 0;
            const cssWidth = Number(parseFloat(style.width)) || (Number(layer.width) ? Number(layer.width) / scaleX : hostWidth);
            const cssHeight = Number(parseFloat(style.height)) || (Number(layer.height) ? Number(layer.height) / scaleY : hostHeight);
            const dx = cssLeft * scaleX;
            const dy = cssTop * scaleY;
            const dw = cssWidth * scaleX;
            const dh = cssHeight * scaleY;
            if (layer.tagName === 'CANVAS') {
                if (layer.width && layer.height)
                    ctx.drawImage(layer, dx, dy, dw, dh);
            }
            else if (layer.tagName && layer.tagName.toLowerCase() === 'svg') {
                await drawSvgElementToCanvas(ctx, layer, dx, dy, dw, dh);
            }
        }
        return out;
    }
    function getCanvasInkCropRect(sourceCanvas) {
        if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height)
            return null;
        const ctx = sourceCanvas.getContext('2d', { willReadFrequently: true }) || sourceCanvas.getContext('2d');
        if (!ctx)
            return null;
        let data = null;
        try {
            data = ctx.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height).data;
        }
        catch (_) {
            return null;
        }
        let minX = sourceCanvas.width;
        let minY = sourceCanvas.height;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0; y < sourceCanvas.height; y++) {
            for (let x = 0; x < sourceCanvas.width; x++) {
                const i = (y * sourceCanvas.width + x) * 4;
                const a = data[i + 3];
                if (a <= 0)
                    continue;
                const r = data[i];
                const g = data[i + 1];
                const b = data[i + 2];
                if (r > 245 && g > 245 && b > 245)
                    continue;
                if (x < minX)
                    minX = x;
                if (y < minY)
                    minY = y;
                if (x > maxX)
                    maxX = x;
                if (y > maxY)
                    maxY = y;
            }
        }
        if (maxX < minX || maxY < minY)
            return null;
        const contentWidth = maxX - minX + 1;
        const contentHeight = maxY - minY + 1;
        const pad = Math.max(18, Math.min(54, Math.max(contentWidth, contentHeight) * 0.18));
        minX = Math.max(0, Math.floor(minX - pad));
        minY = Math.max(0, Math.floor(minY - pad));
        maxX = Math.min(sourceCanvas.width - 1, Math.ceil(maxX + pad));
        maxY = Math.min(sourceCanvas.height - 1, Math.ceil(maxY + pad));
        const width = Math.max(1, maxX - minX + 1);
        const height = Math.max(1, maxY - minY + 1);
        if (width >= sourceCanvas.width * 0.92 && height >= sourceCanvas.height * 0.92)
            return null;
        return { left: minX, top: minY, width, height };
    }
    async function goBackOneView(fromPopstate = false) {
        if (viewHistory.length <= 1)
            return;
        if (!fromPopstate && typeof history !== 'undefined' && typeof history.back === 'function') {
            try {
                history.back();
                return;
            }
            catch (_) { }
        }
        viewHistory.pop();
        const previous = viewHistory[viewHistory.length - 1];
        updateBackButtonState();
        if (!previous)
            return;
        if (previous.type === 'object' && previous.key) {
            await show(previous.key, { skipHistory: true });
        }
        else if (previous.type === 'debug') {
            showDebugInfo({ skipHistory: true });
        }
    }
    if (typeof window !== 'undefined') {
        window.__pdfRefreshCurrentPage = async function __pdfRefreshCurrentPage() {
            const key = getCurrentSelectedPageId();
            if (key) {
                await show(key, { skipHistory: true });
            }
        };
        window.__pdfGetPageCount = function __pdfGetPageCount() {
            return pages.length;
        };
        // Thumbnail bitmap cache: the page organizer releases canvases as they
        // scroll offscreen (memory hardening) and re-renders on re-entry, so
        // scrolling back over pages re-ran the FULL render pipeline per page.
        // Store each finished thumb as a lossless PNG blob (pixel-identical on
        // redraw) in a byte-bounded LRU. Invalidated automatically when the
        // document bytes are swapped (save/edit): entries are keyed against the
        // fileBytes object identity. KILL SWITCH: window.__KP_THUMB_CACHE = false
        // fully disables the cache (checked live on every call).
        const thumbBlobCache = new Map(); // key -> {blob, bytes, cw, ch, pageW, pageH, docRef}
        let thumbBlobCacheBytes = 0;
        // Budget scales with the device: ~24MB per GiB of reported RAM
        // (navigator.deviceMemory: Chrome reports the RAM class 0.25..8, where 8
        // means "8GiB or more"), clamped to [12MB, 192MB]. So an old 1GiB laptop
        // holds 24MB while an 8GiB+ desktop gets 192MB — enough to cache an
        // ENTIRE ~1800-page document's thumbs (~1500-4000 at 50-150KB/PNG); more
        // than "whole doc fits" buys nothing, hence the ceiling. Browsers without
        // the API (Firefox/Safari) fall back to 48MB. Override at runtime with
        // window.__KP_THUMB_CACHE_MB = <n>.
        const thumbCacheBudget = () => {
            const override = Number(window.__KP_THUMB_CACHE_MB);
            if (Number.isFinite(override) && override > 0) return override * 1024 * 1024;
            const gib = Number(typeof navigator !== 'undefined' && navigator.deviceMemory) || 0;
            if (!gib) return 48 * 1024 * 1024; // API unavailable -> mid-range default
            return Math.max(12, Math.min(192, Math.round(gib * 24))) * 1024 * 1024;
        };
        const thumbCacheEvictToBudget = () => {
            const budget = thumbCacheBudget();
            while (thumbBlobCacheBytes > budget && thumbBlobCache.size) {
                const k0 = thumbBlobCache.keys().next().value;
                thumbBlobCacheBytes -= thumbBlobCache.get(k0).bytes;
                thumbBlobCache.delete(k0);
            }
        };
        // Debug/inspection hook: current budget + usage.
        window.__pdfThumbCacheStats = () => ({
            budgetMB: Math.round(thumbCacheBudget() / 1024 / 1024),
            usedMB: Math.round(thumbBlobCacheBytes / 1024 / 1024 * 10) / 10,
            entries: thumbBlobCache.size,
            deviceMemory: (typeof navigator !== 'undefined' && navigator.deviceMemory) || null
        });
        // ── Lightweight page-reorder: reuse rendered thumbnail bitmaps ──────────
        // A reorder is a permutation of already-rendered pages, so their thumbnail
        // bitmaps are still valid — only the slot each page sits in changes. Rather
        // than re-render the whole strip after the reordered document reloads,
        // snapshot the current bitmaps (by page index) BEFORE the reload, then
        // re-key them to their new positions AFTER — the cache-hit path then draws
        // them instantly with no page render.
        //
        // GUARDS (anything failing a guard re-renders normally — never wrong):
        //   • pdfIndex must be 0 (page came from THIS document, not an appended PDF)
        //   • rotation must be 0 (a rotated page's bitmap no longer matches)
        //   • a cached bitmap must actually exist for that old page
        // Snapshot the currently-RENDERED rail thumbnail canvases (by 0-based page
        // index) as raw pixels. Reads the live DOM canvases directly so it works
        // regardless of the blob-cache state. Only rendered (width>1) thumbs are
        // captured; un-rendered off-screen ones have nothing to reuse.
        window.__pdfSnapshotThumbnailBitmaps = () => {
            const snap = new Map();
            document.querySelectorAll('#pageThumbs .thumb[data-page] canvas').forEach((cv) => {
                try {
                    if (!(cv.width > 1) || cv.dataset.rendered !== '1') return;
                    const thumb = cv.closest('.thumb');
                    const idx = Math.max(0, (parseInt(thumb && thumb.dataset && thumb.dataset.page, 10) || 1) - 1);
                    const g = cv.getContext('2d');
                    snap.set(idx, {
                        data: g.getImageData(0, 0, cv.width, cv.height),
                        w: cv.width, h: cv.height,
                        aspect: thumb ? thumb.style.aspectRatio : ''
                    });
                } catch (_) { /* tainted / oversized — skip, it re-renders */ }
            });
            return snap;
        };
        // After the reordered document reloads and its (blank) strip is rebuilt,
        // paint each reusable page's snapshotted bitmap straight into its new slot
        // and mark it rendered so the observer/queue skips a redundant re-render.
        // GUARDS: only pdfIndex 0 (this doc), rotation 0, and a snapshot present.
        // Anything else falls through to a normal render (never wrong content).
        window.__pdfReuseThumbnailsForReorder = (plan, rotations, snapshot) => {
            if (!Array.isArray(plan) || !snapshot || !snapshot.size) return 0;
            let reused = 0;
            for (let i = 0; i < plan.length; i++) {
                const item = plan[i] || {};
                const rot = rotations && rotations[i] ? ((((rotations[i]) % 360) + 360) % 360) : 0;
                if (Number(item.pdfIndex) !== 0 || rot !== 0) continue;   // must re-render
                const src = snapshot.get(Number(item.pageNumber));        // old 0-based page index
                if (!src) continue;
                const thumb = document.querySelector('#pageThumbs .thumb[data-page="' + (i + 1) + '"]');
                const cv = thumb && thumb.querySelector('canvas');
                if (!cv) continue;
                try {
                    cv.width = src.w; cv.height = src.h;
                    cv.style.width = '100%'; cv.style.height = '100%';
                    if (src.aspect) { thumb.style.aspectRatio = src.aspect; thumb.style.minHeight = '0'; }
                    cv.getContext('2d').putImageData(src.data, 0, 0);
                    cv.dataset.rendered = '1';                            // skip re-render
                    if (window.__thumbRenderQueue instanceof Set) window.__thumbRenderQueue.delete(cv);
                    reused++;
                } catch (_) { cv.dataset.rendered = '0'; /* fall back to render */ }
            }
            return reused;
        };
        // Cheap membership test for the organizer's background prewarmer: is this
        // page already cached against the CURRENT document bytes?
        window.__pdfThumbCacheHas = (pageNumber) => {
            const pi = Math.min(pages.length - 1, Math.max(0, Math.floor(Number(pageNumber) || 1) - 1));
            const ent = thumbBlobCache.get(pi + '@' + Math.round((Number(window.devicePixelRatio) || 1) * 100));
            return !!(ent && ent.docRef === fileBytes);
        };
        // Draw a cached thumb into an arbitrary canvas (blurry instant preview
        // for continuous-mode pages entering view before their real render).
        window.__pdfThumbCacheDraw = async (pageNumber, canvas) => {
            try {
                const pi = Math.min(pages.length - 1, Math.max(0, Math.floor(Number(pageNumber) || 1) - 1));
                const ent = thumbBlobCache.get(pi + '@' + Math.round((Number(window.devicePixelRatio) || 1) * 100));
                if (!ent || ent.docRef !== fileBytes || typeof createImageBitmap !== 'function') return false;
                const bmp = await createImageBitmap(ent.blob);
                canvas.width = ent.cw;
                canvas.height = ent.ch;
                const c2 = canvas.getContext('2d');
                if (!c2) return false;
                c2.fillStyle = '#fff';
                c2.fillRect(0, 0, canvas.width, canvas.height);
                c2.drawImage(bmp, 0, 0);
                if (bmp.close) bmp.close();
                return true;
            } catch (_) { return false; }
        };
        window.__pdfRenderPageThumbnail = async function __pdfRenderPageThumbnail(pageNumber, canvas) {
            const thumbnailStarted = performance.now();
            const thumbProfile = window.__pdfThumbnailProfile = { pageNumber: Number(pageNumber) || 0 };
            let thumbPhaseStarted = performance.now();
            const thumbPhase = (name) => {
                thumbProfile[name] = performance.now() - thumbPhaseStarted;
                thumbPhaseStarted = performance.now();
            };
            if (!canvas || typeof canvas.getContext !== 'function' || !pages.length || typeof window.renderPage !== 'function') {
                return false;
            }
            const pageIndex = Math.min(pages.length - 1, Math.max(0, Math.floor(Number(pageNumber) || 1) - 1));
            const page = pages[pageIndex];
            if (!page) {
                return false;
            }
            const thumbCacheOn = window.__KP_THUMB_CACHE !== false && typeof createImageBitmap === 'function';
            const thumbCk = pageIndex + '@' + Math.round((Number(window.devicePixelRatio) || 1) * 100);
            if (thumbCacheOn) {
                const ent = thumbBlobCache.get(thumbCk);
                // docRef identity ties the entry to the exact bytes it was drawn
                // from — any save/apply swaps fileBytes and the entry no longer
                // matches, so it is dropped instead of showing a stale page.
                if (ent && ent.docRef === fileBytes) {
                    thumbBlobCache.delete(thumbCk);
                    thumbBlobCache.set(thumbCk, ent); // LRU bump
                    try {
                        const bmp = await createImageBitmap(ent.blob);
                        canvas.width = ent.cw;
                        canvas.height = ent.ch;
                        canvas.style.width = '100%';
                        canvas.style.height = '100%';
                        const tEl = canvas.closest && canvas.closest('.thumb');
                        if (tEl && ent.pageW > 0 && ent.pageH > 0) { tEl.style.aspectRatio = ent.pageW + ' / ' + ent.pageH; tEl.style.minHeight = '0'; }
                        const c2 = canvas.getContext('2d');
                        c2.clearRect(0, 0, ent.cw, ent.ch);
                        c2.drawImage(bmp, 0, 0);
                        if (bmp.close) bmp.close();
                        return true;
                    } catch (_) {
                        thumbBlobCache.delete(thumbCk);
                        thumbBlobCacheBytes -= ent.bytes;
                        // fall through to the full render
                    }
                } else if (ent) {
                    thumbBlobCache.delete(thumbCk);
                    thumbBlobCacheBytes -= ent.bytes;
                }
            }
            const sourceCanvas = document.createElement('canvas');
            window.__pdfForegroundThumbnailPending =
                (Number(window.__pdfForegroundThumbnailPending) || 0) + 1;
            try {
                const pageKey = `${page.num} ${page.gen}`;
                const obj = await getObjectByKey(pageKey);
                thumbPhase('objectMs');
                if (!obj) {
                    return false;
                }
                if (obj.raw.indexOf('stream') !== -1) {
                    await extractAndDecodeStream(obj, fileBytes, fileText);
                    obj.processed = true;
                }
                let mediaBox = Array.isArray(page.box) ? page.box : null;
                if (!mediaBox) {
                    try {
                        mediaBox = await getPageBox(pageKey);
                    }
                    catch (_) { }
                }
                if (!mediaBox)
                    mediaBox = [0, 0, 612, 792];
                const width = (mediaBox[2] - mediaBox[0]) || 612;
                const height = (mediaBox[3] - mediaBox[1]) || 792;
                const contentResult = await getPageContent(obj, true);
                thumbPhase('contentMs');
                const content = (typeof contentResult === 'string') ? contentResult : ((contentResult && contentResult.content) || '');
                const contentBytes = (contentResult && contentResult.contentBytes) || null;
                window.__pdfThumbnailApproxFonts = true;
                let pageFontCache;
                try {
                    pageFontCache = await getOrBuildPageFontCache(obj, pageKey, content);
                }
                finally {
                    window.__pdfThumbnailApproxFonts = false;
                }
                // A thumbnail may reuse a normalized face from another subset.
                // Never let that approximation become the page's full-view cache.
                if (window.__pdfFontCachesByPage instanceof Map)
                    window.__pdfFontCachesByPage.delete(pageKey);
                thumbPhase('fontMs');
                const thumbDpr = Math.min(3, Math.max(1, Number(window.devicePixelRatio) || 1));
                const thumbTargetW = 220;
                const thumbTargetH = 320;
                const thumbRenderScale = Math.max(0.2, Math.min(1.25, Math.min(thumbTargetW / Math.max(1, width), thumbTargetH / Math.max(1, height)) * thumbDpr));
                const renderParams = {
                    content,
                    contentBytes,
                    fontCache: pageFontCache,
                    width,
                    height,
                    pageBox: mediaBox,
                    xrefEntries,
                    objects,
                    fileBytes,
                    pageDict: obj.dict || obj.raw || '',
                    pageKey,
                    currentPageKey: pageKey,
                    pageIndex,
                    renderIntent: 'thumbnail',
                    renderScale: thumbRenderScale
                };
                if (shouldEagerPreloadXObjects() && typeof preloadPageXObjects === 'function') {
                    try {
                        await preloadPageXObjects(pageKey, obj.dict || obj.raw || '', content);
                    }
                    catch (_) { }
                }
                const stage = document.createElement('div');
                stage.className = 'pdf-page pdf-thumbnail-render-stage';
                stage.dataset.pageIndex = String(pageIndex);
                stage.dataset.pageKey = pageKey;
                stage.style.cssText = 'position:fixed;left:-10000px;top:0;opacity:0;pointer-events:none;z-index:-1;';
                document.body.appendChild(stage);
                try {
                    await window.renderPage(renderParams, stage, null);
                    thumbPhase('renderMs');
                    const renderedCanvas = stage.querySelector && stage.querySelector('canvas.pdf-main-canvas');
                    const fallbackCanvas = renderedCanvas || (stage.querySelector && stage.querySelector('canvas'));
                    if (!fallbackCanvas || !fallbackCanvas.width || !fallbackCanvas.height) {
                        return false;
                    }
                    sourceCanvas.width = fallbackCanvas.width;
                    sourceCanvas.height = fallbackCanvas.height;
                    const sourceCtx = sourceCanvas.getContext('2d');
                    if (!sourceCtx) {
                        return false;
                    }
                    sourceCtx.drawImage(fallbackCanvas, 0, 0);
                } finally {
                    stage.remove();
                }
                if (!sourceCanvas.width || !sourceCanvas.height) {
                    return false;
                }
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    return false;
                }
                const maxWidth = 220;
                const maxHeight = 320;
                // Page thumbnails must represent the actual page box. Cropping
                // to detected ink/content makes copied/organized pages look
                // shifted or zoomed, especially on cover pages with large
                // margins or sparse footer/header content.
                const crop = { left: 0, top: 0, width: sourceCanvas.width, height: sourceCanvas.height };
                const displayScale = Math.min(maxWidth / Math.max(1, crop.width), maxHeight / Math.max(1, crop.height));
                const displayWidth = Math.max(1, Math.round(crop.width * displayScale));
                const displayHeight = Math.max(1, Math.round(crop.height * displayScale));
                const pixelRatio = Math.min(3, Math.max(1, Number(window.devicePixelRatio) || 1));
                canvas.width = Math.max(1, Math.round(displayWidth * pixelRatio));
                canvas.height = Math.max(1, Math.round(displayHeight * pixelRatio));
                canvas.style.width = '100%';
                canvas.style.height = '100%';
                // Match the thumb frame to the real page aspect (landscape pages
                // like a .canvas board otherwise sat in a portrait slot).
                const thumbEl2 = canvas.closest && canvas.closest('.thumb');
                if (thumbEl2 && width > 0 && height > 0) { thumbEl2.style.aspectRatio = width + ' / ' + height; thumbEl2.style.minHeight = '0'; }
                ctx.clearRect(0, 0, canvas.width, canvas.height);
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(sourceCanvas, crop.left, crop.top, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
                thumbPhase('copyMs');
                if (thumbCacheOn) {
                    // Store the finished thumb as a lossless PNG so a later cache
                    // hit is pixel-identical to this render. Encoding is an
                    // asynchronous cache concern and must never delay display.
                    try {
                        const cacheDocRef = fileBytes;
                        const cacheWidth = canvas.width;
                        const cacheHeight = canvas.height;
                        const cacheCanvas = document.createElement('canvas');
                        cacheCanvas.width = cacheWidth;
                        cacheCanvas.height = cacheHeight;
                        const cacheCtx = cacheCanvas.getContext('2d');
                        if (cacheCtx) cacheCtx.drawImage(canvas, 0, 0);
                        const encode = () => {
                            cacheCanvas.toBlob((blob) => {
                                cacheCanvas.width = 0;
                                cacheCanvas.height = 0;
                                if (!blob || !blob.size || fileBytes !== cacheDocRef) return;
                                const prev = thumbBlobCache.get(thumbCk);
                                if (prev) { thumbBlobCache.delete(thumbCk); thumbBlobCacheBytes -= prev.bytes; }
                                thumbBlobCache.set(thumbCk, {
                                    blob, bytes: blob.size,
                                    cw: cacheWidth, ch: cacheHeight,
                                    pageW: width, pageH: height,
                                    docRef: cacheDocRef
                                });
                                thumbBlobCacheBytes += blob.size;
                                thumbCacheEvictToBudget();
                            }, 'image/png');
                        };
                        if (typeof requestIdleCallback === 'function')
                            requestIdleCallback(encode, { timeout: 5000 });
                        else
                            setTimeout(encode, 1000);
                    } catch (_) { /* cache write is best-effort */ }
                }
                thumbProfile.totalMs = performance.now() - thumbnailStarted;
                return true;
            }
            finally {
                window.__pdfForegroundThumbnailPending = Math.max(
                    0,
                    (Number(window.__pdfForegroundThumbnailPending) || 1) - 1
                );
                sourceCanvas.width = 0;
                sourceCanvas.height = 0;
            }
        };
        // Render a full page to a fresh canvas at a caller-chosen scale (for
        // image export). Same pipeline as the thumbnail renderer but returns the
        // full-resolution canvas instead of downscaling into a thumb.
        window.__pdfRenderPageImage = async function __pdfRenderPageImage(pageNumber, scale) {
            if (!pages.length || typeof window.renderPage !== 'function') return null;
            // Per-phase timing for the render-speed hunt. Reset per call; the
            // benchmark harness (renderspeed/keypdf.html) reads it after each
            // page. renderPage adds its own inner buckets to the same object.
            const prof = (window.__kpPageProf = {});
            const mark = async (label, fn) => {
                const t0 = performance.now();
                const v = await fn();
                prof[label] = (prof[label] || 0) + (performance.now() - t0);
                return v;
            };
            const pageIndex = Math.min(pages.length - 1, Math.max(0, Math.floor(Number(pageNumber) || 1) - 1));
            const page = pages[pageIndex];
            if (!page) return null;
            const pageKey = `${page.num} ${page.gen}`;
            const obj = await mark('1 object fetch', () => getObjectByKey(pageKey));
            if (!obj) return null;
            if (obj.raw.indexOf('stream') !== -1) {
                await mark('2 page stream decode', async () => {
                    await extractAndDecodeStream(obj, fileBytes, fileText);
                    obj.processed = true;
                });
            }
            let mediaBox = null;
            try { mediaBox = await mark('3 page box', () => getPageBox(pageKey)); } catch (_) {}
            if (!mediaBox) mediaBox = [0, 0, 612, 792];
            const width = (mediaBox[2] - mediaBox[0]) || 612;
            const height = (mediaBox[3] - mediaBox[1]) || 792;
            const contentResult = await mark('4 content decode', () => getPageContent(obj, true));
            const content = (typeof contentResult === 'string') ? contentResult : ((contentResult && contentResult.content) || '');
            const contentBytes = (contentResult && contentResult.contentBytes) || null;
            const pageFontCache = await mark('5 font cache build', () => getOrBuildPageFontCache(obj, pageKey, content));
            if (typeof preloadPageXObjects === 'function') {
                try { await mark('6 xobject preload', () => preloadPageXObjects(pageKey, obj.dict || obj.raw || '', content)); } catch (_) {}
            }
            const renderParams = {
                content, contentBytes, fontCache: pageFontCache, width, height,
                pageBox: mediaBox, xrefEntries, objects, fileBytes,
                pageDict: obj.dict || obj.raw || '', pageKey, currentPageKey: pageKey, pageIndex,
                renderIntent: 'export', renderScale: Math.max(0.5, Math.min(4, Number(scale) || 2))
            };
            const stage = document.createElement('div');
            stage.className = 'pdf-page pdf-export-render-stage';
            stage.style.cssText = 'position:fixed;left:-10000px;top:0;opacity:0;pointer-events:none;z-index:-1;';
            document.body.appendChild(stage);
            try {
                await mark('7 renderPage total', () => window.renderPage(renderParams, stage, null));
                // No rAF settle: canvas 2D paints synchronously — the pixels are
                // complete when renderPage resolves and are read below with
                // drawImage (no dependency on a composited frame). The old
                // double-rAF added ~30ms per exported page.
                const rendered = stage.querySelector && (stage.querySelector('canvas.pdf-main-canvas') || stage.querySelector('canvas'));
                if (!rendered || !rendered.width || !rendered.height) return null;
                const out = document.createElement('canvas');
                out.width = rendered.width;
                out.height = rendered.height;
                const octx = out.getContext('2d');
                if (!octx) return null;
                // White matte so JPEG (no alpha) doesn't come out black.
                octx.fillStyle = '#ffffff';
                octx.fillRect(0, 0, out.width, out.height);
                octx.drawImage(rendered, 0, 0);
                return out;
            } finally {
                stage.remove();
            }
        };
    }
    // Standard/base fonts are loaded on demand for the current page. Eagerly
    // fetching every bundled font blocks first-open responsiveness on large PDFs.
    if (typeof window !== 'undefined') {
        window.__pdfPrefetchStandardFonts = () => prefetchStandardFonts().catch(err => debugInfo.push(`[FontCache] Prefetch error: ${err && err.message ? err.message : err}`));
    }
    function keypdfHasUnsavedChanges() {
        return !!(typeof window !== 'undefined' && window.__pdfHasUnsavedStructuralChanges);
    }
    let lastDiscardConfirmAt = 0;
    function confirmDiscardIfDirty(actionLabel) {
        if (!keypdfHasUnsavedChanges()) return true;
        // The same file gesture can hit two listeners (e.g. capture-phase docx
        // drop + the window drop handler). Suppress a second prompt right after
        // the user already agreed to discard.
        if (Date.now() - lastDiscardConfirmAt < 1500) return true;
        const ok = window.confirm('You have unsaved edits.\n\nThey will be lost if you ' + (actionLabel || 'continue') + '. Save first?\n\nOK = discard and continue · Cancel = go back and save.');
        if (ok) lastDiscardConfirmAt = Date.now();
        return ok;
    }
    // In-flight long operations (open/convert/save/import). Reloading mid-way
    // loses the work, so beforeunload asks while this is > 0.
    let keypdfBusyCount = 0;
    function keypdfTrackBusy(promiseOrValue) {
        if (!promiseOrValue || typeof promiseOrValue.then !== 'function') return promiseOrValue;
        keypdfBusyCount++;
        const done = () => { keypdfBusyCount = Math.max(0, keypdfBusyCount - 1); };
        promiseOrValue.then(done, done);
        return promiseOrValue;
    }
    function wrapBusyGlobals() {
        ['__pdfRunSave', '__pdfLoadBytes', '__pdfConvertFileToPdfBytes', '__importDocxFile'].forEach((name) => {
            const fn = window[name];
            if (typeof fn !== 'function' || fn.__kpBusyWrapped) return;
            const wrapped = function () { return keypdfTrackBusy(fn.apply(this, arguments)); };
            wrapped.__kpBusyWrapped = true;
            window[name] = wrapped;
        });
    }
    // Ask before reload/close whenever a document is open (unsaved or not) or
    // an operation is still running.
    function keypdfShouldWarnOnLeave() {
        if (keypdfHasUnsavedChanges()) return true;
        if (keypdfBusyCount > 0) return true;
        if (window.__pdfFileBytes) return true;
        if (document.querySelector('#outputContainer .pdf-page')) return true;
        const prog = document.getElementById('exportProgress');
        return !!(prog && prog.offsetParent !== null);
    }
    if (typeof window !== 'undefined') {
        window.__keypdfHasUnsavedChanges = keypdfHasUnsavedChanges;
        window.__keypdfConfirmDiscardIfDirty = confirmDiscardIfDirty;
        window.__keypdfShouldWarnOnLeave = keypdfShouldWarnOnLeave;
        window.__keypdfTrackBusy = keypdfTrackBusy;
        // The globals are assigned by scripts that load after this one.
        wrapBusyGlobals();
        window.addEventListener('load', () => { wrapBusyGlobals(); setTimeout(wrapBusyGlobals, 0); });
    }
    async function loadAnyFileSafely(file) {
        if (!confirmDiscardIfDirty('open another file')) return;
        // New document — drop any prior Save target so the next Save prompts.
        if (typeof window !== 'undefined') window.__keypdfSaveFileHandle = null;
        try {
            await keypdfTrackBusy(loadAnyFile(file));
        }
        catch (err) {
            const message = err && err.message ? err.message : String(err || 'Could not open file.');
            console.error('[KeyPDF] Open file failed:', err);
            const out = document.getElementById('out');
            if (out) out.textContent = message;
        }
    }
    $file.addEventListener('change', async (e) => {
        const f = e.target.files[0];
        if (f) await loadAnyFileSafely(f);
    });
    // Drag-and-drop support for loading PDFs
    if (typeof window !== 'undefined') {
        let dragDepth = 0;
        const setDragging = (active) => {
            const body = document.body;
            if (body)
                body.classList.toggle('dragging', active);
        };
        const isFileDrag = (e) => {
            const types = e.dataTransfer && e.dataTransfer.types;
            if (!types) return false;
            // DataTransferItemList vs DOMStringList vs Array — all support indexOf/contains.
            if (typeof types.includes === 'function') return types.includes('Files');
            if (typeof types.contains === 'function') return types.contains('Files');
            for (let i = 0; i < types.length; i++) if (types[i] === 'Files') return true;
            return false;
        };
        const isToolFileDrop = (e) => {
            const target = e && e.target;
            return !!(target && target.closest && target.closest('.kp-cpdf-overlay, #pageOrgModal, .kpc-ov, .kpc-res, .kpo-ov'));
        };
        window.addEventListener('dragenter', (e) => {
            if (!isFileDrag(e) || isToolFileDrop(e)) return;
            e.preventDefault();
            dragDepth++;
            if (e.dataTransfer)
                e.dataTransfer.dropEffect = 'copy';
            setDragging(true);
        });
        window.addEventListener('dragover', (e) => {
            if (!isFileDrag(e) || isToolFileDrop(e)) return;
            e.preventDefault();
            if (e.dataTransfer)
                e.dataTransfer.dropEffect = 'copy';
        });
        window.addEventListener('dragleave', (e) => {
            if (!isFileDrag(e) || isToolFileDrop(e)) return;
            e.preventDefault();
            dragDepth = Math.max(0, dragDepth - 1);
            if (dragDepth === 0)
                setDragging(false);
        });
        window.addEventListener('drop', async (e) => {
            if (!isFileDrag(e) || isToolFileDrop(e)) return;
            e.preventDefault();
            dragDepth = 0;
            setDragging(false);
            const file = (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) || null;
            if (!file) return;
            if ($file)
                $file.value = '';
            await loadAnyFileSafely(file);
        });
    }
    const syncPageJumpUi = () => {
        if (!$pageJumpInput)
            return;
        const hasPages = pages.length > 0;
        $pageJumpInput.disabled = !hasPages;
        if (!hasPages) {
            $pageJumpInput.value = '';
            $pageJumpInput.removeAttribute('max');
            return;
        }
        $pageJumpInput.setAttribute('max', String(pages.length));
        let idx = 0;
        if ($pages && $pages.tagName === 'INPUT') {
            const currentNum = Number($pages.value);
            idx = Number.isFinite(currentNum) && currentNum > 0 ? Math.max(0, Math.floor(currentNum) - 1) : 0;
        }
        else {
            idx = Math.max(0, $pages.selectedIndex);
        }
        $pageJumpInput.value = String(idx + 1);
    };
    const getPageIdByNumber = (pageNum) => {
        const safeNum = Math.min(pages.length, Math.max(1, Math.floor(Number(pageNum) || 1)));
        const page = pages[safeNum - 1];
        if (!page)
            return '';
        return `${page.num} ${page.gen}`;
    };
    const getCurrentSelectedPageId = () => {
        if (!$pages || !pages.length)
            return '';
        if ($pages.tagName === 'INPUT') {
            return getPageIdByNumber(Number($pages.value) || 1);
        }
        return String($pages.value || '');
    };
    const setPageControlToId = (id) => {
        if (!$pages)
            return;
        if ($pages.tagName === 'INPUT') {
            const idx = pages.findIndex((p) => `${p.num} ${p.gen}` === id);
            if (idx >= 0) {
                $pages.value = String(idx + 1);
            }
            return;
        }
        $pages.value = id;
    };
    const pageFontCachePromises = new Map();
    let pageFontCacheBuildQueue = Promise.resolve();
    function getCachedPageFontCache(pageKey) {
        if (typeof window === 'undefined' || !(window.__pdfFontCachesByPage instanceof Map) || !pageKey)
            return null;
        const cached = window.__pdfFontCachesByPage.get(pageKey);
        return cached instanceof Map ? cached : null;
    }
    function storePageFontCache(pageKey, pageFontCache) {
        if (typeof window === 'undefined' || !pageKey || !(pageFontCache instanceof Map))
            return;
        if (!(window.__pdfFontCachesByPage instanceof Map)) {
            window.__pdfFontCachesByPage = new Map();
        }
        window.__pdfFontCachesByPage.set(pageKey, pageFontCache);
    }
    function syncGlobalFontCache(pageFontCache) {
        fontCache.clear();
        if (pageFontCache instanceof Map) {
            for (const [key, value] of pageFontCache) {
                fontCache.set(key, value);
            }
        }
        if (typeof window !== 'undefined') {
            window.fontCache = pageFontCache instanceof Map ? pageFontCache : fontCache;
        }
    }
    async function getOrBuildPageFontCache(pageObj, pageKey, contentText) {
        const cached = getCachedPageFontCache(pageKey);
        if (cached) {
            syncGlobalFontCache(cached);
            return cached;
        }
        if (pageKey && pageFontCachePromises.has(pageKey)) {
            const pending = await pageFontCachePromises.get(pageKey);
            syncGlobalFontCache(pending);
            return pending;
        }
        const buildSessionId = loadSessionId;
        const build = async () => {
            fontCache.clear();
            await cacheFontsForPageContent(pageObj, pageKey, contentText || '');
            const pageFontCache = new Map(fontCache);
            if (buildSessionId === loadSessionId)
                storePageFontCache(pageKey, pageFontCache);
            if (typeof window !== 'undefined') {
                window.fontCache = pageFontCache;
            }
            return pageFontCache;
        };
        const promise = pageFontCacheBuildQueue.then(build, build);
        pageFontCacheBuildQueue = promise.catch(() => null);
        if (pageKey)
            pageFontCachePromises.set(pageKey, promise);
        try {
            return await promise;
        }
        finally {
            if (pageKey)
                pageFontCachePromises.delete(pageKey);
        }
    }
    // Exporters need every page's font programs, including pages that have not
    // entered the viewport yet. Expose the same serialized cache builder used by
    // rendering so export does not depend on a timer or prior scrolling.
    if (typeof window !== 'undefined') window.__pdfGetOrBuildPageFontCache = getOrBuildPageFontCache;
    // Continuous-mode jump helper. Smooth-scrolling across many virtualized
    // pages makes the IntersectionObserver queue a render for every page the
    // animation passes through, jamming the main thread — the animation crawls
    // and the viewport can end up parked dozens of pages short of the target.
    // Long jumps teleport instantly (no intermediate intersections); short
    // hops keep the smooth feel.
    const scrollPageDivIntoView = (el) => {
        if (!el) return;
        const wrapper = document.getElementById('viewportWrapper');
        let far = true;
        if (wrapper) {
            const dist = Math.abs(el.getBoundingClientRect().top - wrapper.getBoundingClientRect().top);
            far = dist > wrapper.clientHeight * 3;
        }
        el.scrollIntoView({ behavior: far ? 'auto' : 'smooth', block: 'start' });
    };
    if (typeof window !== 'undefined') window.__pdfScrollPageDivIntoView = scrollPageDivIntoView;
    const goToPageNumber = async (requestedPage) => {
        if (!pages.length)
            return;
        const n = Number(requestedPage);
        if (!Number.isFinite(n))
            return;
        const pageNum = Math.min(pages.length, Math.max(1, Math.floor(n)));
        const page = pages[pageNum - 1];
        if (!page)
            return;
        // Windowed (virtualized) documents: the target page div may not be
        // materialized, so drive the scroll from the precomputed offsets and let
        // the window reconcile in the target page.
        if (typeof window !== 'undefined' && window.__kpVirtual && window.__kpVirtual.active) {
            const sel = document.getElementById('pageSel');
            if (sel && parseInt(sel.value, 10) !== pageNum) sel.value = String(pageNum);
            window.__kpVirtual.scrollToIndex(pageNum - 1);
            syncPageJumpUi();
            return;
        }
        const id = `${page.num} ${page.gen}`;
        if (getCurrentSelectedPageId() !== id) {
            setPageControlToId(id);
            $pages.dispatchEvent(new Event('change'));
        }
        else if (document.body.classList.contains('fullscreen') || window.__continuousMode) {
            const el = document.querySelector(`[data-page-key="${id}"]`);
            if (el)
                scrollPageDivIntoView(el);
        }
        else {
            await show(id);
        }
        syncPageJumpUi();
    };
    if ($pageJumpBtn) {
        $pageJumpBtn.addEventListener('click', async () => {
            await goToPageNumber($pageJumpInput ? $pageJumpInput.value : '');
        });
    }
    if ($pageJumpInput) {
        $pageJumpInput.addEventListener('keydown', async (e) => {
            if (e.key !== 'Enter')
                return;
            e.preventDefault();
            await goToPageNumber($pageJumpInput.value);
        });
        $pageJumpInput.addEventListener('blur', () => {
            if (!pages.length)
                return;
            const n = Number($pageJumpInput.value);
            if (!Number.isFinite(n) || n < 1 || n > pages.length) {
                syncPageJumpUi();
            }
        });
    }
    // ── Adjacent-page preloader ──────────────────────────────────────────────
    let _preloadToken = 0;
    async function preloadAdjacentPages(currentPageNum) {
        const token = ++_preloadToken;
        const count = pages.length;
        for (let delta = 1; delta <= 2; delta++) {
            if (token !== _preloadToken) return; // cancelled by newer navigation
            const nextNum = currentPageNum + delta;
            if (nextNum > count) break;
            const p = pages[nextNum - 1];
            if (!p) continue;
            const key = `${p.num} ${p.gen}`;
            try {
                const obj = await getObjectByKey(key);
                if (!obj || token !== _preloadToken) return;
                const contentResult = await getPageContent(obj, true);
                if (token !== _preloadToken) return;
                const contentText = typeof (contentResult.content || contentResult) === 'string'
                    ? (contentResult.content || contentResult) : '';
                await getOrBuildPageFontCache(obj, key, contentText);
                if (token !== _preloadToken) return;
                if (shouldEagerPreloadXObjects()) {
                    await preloadPageXObjects(key, obj.dict || obj.raw || '', contentText).catch(() => {});
                }
            } catch (_) { /* preload failures are non-fatal */ }
        }
    }

    $pages.addEventListener('change', async () => {
        if (typeof window !== 'undefined' && typeof window.__keypdfHasCanvasDoc === 'function' && window.__keypdfHasCanvasDoc()) {
            if (typeof window.__pdfGoToPageNumber === 'function') {
                window.__pdfGoToPageNumber(parseInt($pages.value, 10) || 1);
            }
            return;
        }
        const id = getCurrentSelectedPageId();
        if (!id)
            return;

        // Text editing is stripped from the default viewer build.
        const wasInEditMode = false;
        const previousPageId = window.__currentPageId;

        // Save current page edit state before switching
        if (wasInEditMode && previousPageId && window.editorV2) {
            if (!window.__pageEditStates) {
                window.__pageEditStates = new Map();
            }

            // Commit any active textbox
            if (window.editorV2.activeTextbox) {
                window.editorV2.commitTextbox();
            }

            // Save the edit state for this page
            const editState = window.editorV2.getEditState();
            if (editState) {
                window.__pageEditStates.set(previousPageId, editState);
                console.log(`[PageSwitch] Saved edit state for page ${previousPageId}`);
            }
        }

        if (!isFullscreen && window.__PDF_EDIT_MODE_ENABLED === true) {
            window.__pdfHasUnsavedStructuralChanges = true;
        }

        if (window.__continuousMode) {
            if (typeof window !== 'undefined' && window.__kpVirtual && window.__kpVirtual.active) {
                const idx = pages.findIndex((p) => `${p.num} ${p.gen}` === id);
                if (idx >= 0) window.__kpVirtual.scrollToIndex(idx);
            } else {
                const el = document.querySelector(`[data-page-key="${id}"]`);
                if (el)
                    scrollPageDivIntoView(el);
            }
        }
        else {
            await show(id);
            // Fix for low-resolution PDFs: Re-render after layout settles
            const currentSessionId = loadSessionId;
            if (shouldForceLayoutSettledRerender()) {
                requestAnimationFrame(() => {
                    if (loadSessionId !== currentSessionId) return; // Cancel if new PDF loaded
                    requestAnimationFrame(async () => {
                        if (loadSessionId !== currentSessionId) return; // Cancel if new PDF loaded
                        await show(id);

                        // Re-enable edit mode and restore edit state if we were editing
                        if (wasInEditMode && window.editorV2) {
                            const container = document.getElementById('outputContainer');
                            if (container && typeof window.editorV2.initialize === 'function') {
                                await window.editorV2.initialize(container);
                            }
                            if (!window.editorV2.editMode) {
                                window.editorV2.enableEditMode();
                            }

                            // Restore saved edit state for this page
                            if (window.__pageEditStates && window.__pageEditStates.has(id)) {
                                const editState = window.__pageEditStates.get(id);
                                window.editorV2.restoreEditState(editState);
                                console.log(`[PageSwitch] Restored edit state for page ${id}`);
                            }
                        }
                    });
                });
            }
        }

        // Track current page for next switch
        window.__currentPageId = id;
        syncPageJumpUi();
        // Preload adjacent pages after a short settle delay
        const currentPageNum = parseInt($pages.value, 10) || 1;
        setTimeout(() => preloadAdjacentPages(currentPageNum), 350);
    });
    if ($rootBtn) {
        $rootBtn.addEventListener('click', async () => {
            if (rootKey)
                await show(rootKey);
        });
    }
    if ($debugBtn) {
        $debugBtn.addEventListener('click', () => {
            showDebugInfo();
        });
    }
    if ($backBtn) {
        $backBtn.addEventListener('click', () => {
            goBackOneView();
        });
    }
    if ($fontsBtn) {
        $fontsBtn.addEventListener('click', () => {
            const fontKeys = Object.keys(fontCache);
            if (!fontKeys.length) {
                alert('No fonts cached for the current page.');
                return;
            }
            // For simplicity, preview the first font
            const firstKey = fontKeys[0];
            const data = fontCache[firstKey];
            if (data) {
                fontPreview.open(firstKey, data);
            }
        });
    }
    // Edit Mode handlers (make textEditor global so reset() can access it)
    window.textEditor = null;
    const getAnnotationAndFormSaveData = () => {
        if (typeof window === 'undefined' || typeof window.__pdfGetAnnotationSaveData !== 'function') {
            return { annotations: [], formFields: [] };
        }
        try {
            const snapshot = window.__pdfGetAnnotationSaveData() || {};
            const annotations = Array.isArray(snapshot.annotations) ? snapshot.annotations : [];
            const formFields = Array.isArray(snapshot.formFields) ? snapshot.formFields : [];
            return { annotations, formFields };
        }
        catch (err) {
            console.warn('[Save] Failed to collect annotation/form data:', err);
            return { annotations: [], formFields: [] };
        }
    };
    // User-drawn annotations live only on overlay canvases; without this step
    // every save silently dropped them. Serialize them as real PDF annotation
    // objects (incremental update via NativePDFWriter) so the saved file keeps
    // them. Embedded ids are tracked so repeat saves don't duplicate them.
    const escapePdfTextString = (value) => String(value == null ? '' : value)
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
        .replace(/\r?\n/g, '\\n');
    const annotationToPdfDict = (a) => {
        const num2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const rect = Array.isArray(a.rect) ? a.rect.map(num2) : [0, 0, 0, 0];
        const color = Array.isArray(a.color)
            ? a.color.slice(0, 3).map((c) => Math.max(0, Math.min(1, Number(c) || 0)))
            : [0, 0, 0];
        const base = { Type: '/Annot', Rect: rect, C: color, F: 4 };
        switch (a.type) {
            case 'highlight': {
                let quads = Array.isArray(a.quadPoints) ? a.quadPoints : [];
                if (quads.length && Array.isArray(quads[0])) quads = quads.flat(2);
                return { ...base, Subtype: '/Highlight', QuadPoints: quads.map(num2), CA: Number.isFinite(Number(a.opacity)) ? Number(a.opacity) : 0.3 };
            }
            case 'ink': {
                const inkList = (Array.isArray(a.inkList) ? a.inkList : [])
                    .map((path) => (Array.isArray(path) ? path.flat().map(num2) : []))
                    .filter((path) => path.length >= 4);
                if (!inkList.length) return null;
                return { ...base, Subtype: '/Ink', InkList: inkList, BS: { W: Number(a.width) || 2 }, CA: Number.isFinite(Number(a.opacity)) ? Number(a.opacity) : 1 };
            }
            case 'shape': {
                const bs = { W: Number(a.width) || 2 };
                if (a.shape === 'line') {
                    const pts = Array.isArray(a.points) && a.points.length >= 2 ? [...a.points[0], ...a.points[1]].map(num2) : null;
                    if (!pts) return null;
                    return { ...base, Subtype: '/Line', L: pts, BS: bs };
                }
                {
                    const sd = { ...base, Subtype: a.shape === 'ellipse' ? '/Circle' : '/Square', BS: bs };
                    // A filled shape (e.g. a redaction black box) carries an
                    // interior colour so viewers that synthesize appearances draw
                    // a solid fill, not just an outline.
                    if (a.filled) sd.IC = color;
                    return sd;
                }
            }
            case 'freeText':
                return {
                    ...base,
                    Subtype: '/FreeText',
                    Contents: `(${escapePdfTextString(a.contents)})`,
                    DA: `(0 0 0 rg /Helv ${Number(a.fontSize) || 12} Tf)`
                };
            case 'text':
                return {
                    ...base,
                    Subtype: '/Text',
                    Contents: `(${escapePdfTextString(a.contents)})`,
                    Name: '/' + String(a.iconName || 'Comment').replace(/[^A-Za-z0-9]/g, ''),
                    Open: false
                };
            default:
                return null;
        }
    };
    // Appearance stream (/AP /N) for an annotation dict. Poppler synthesizes
    // appearances from annotation properties, but Chrome's viewer and pdf.js
    // frequently render nothing for Ink/Square/Circle/Line/Highlight without
    // an /AP — annotations "vanished" from saved files in those viewers.
    const annotationAppearanceForDict = (dict, a) => {
        const rect = dict.Rect;
        if (!Array.isArray(rect) || rect.length < 4) return null;
        const num2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const color = (dict.C || [0, 0, 0]).map(num2).join(' ');
        const lineWidth = num2((dict.BS && dict.BS.W) || 2);
        const opacity = Number.isFinite(Number(a && a.opacity)) ? Math.max(0, Math.min(1, Number(a.opacity))) : 1;
        const resources = {};
        let ops = '';
        if (opacity < 1 || dict.Subtype === '/Highlight') {
            resources['/ExtGState'] = { '/GSa': { '/Type': '/ExtGState', '/ca': opacity, '/CA': opacity, '/BM': dict.Subtype === '/Highlight' ? '/Multiply' : '/Normal' } };
            ops += '/GSa gs\n';
        }
        switch (dict.Subtype) {
            case '/Ink': {
                if (!Array.isArray(dict.InkList) || !dict.InkList.length) return null;
                ops += `${color} RG ${lineWidth} w 1 J 1 j\n`;
                for (const path of dict.InkList) {
                    if (!Array.isArray(path) || path.length < 4) continue;
                    for (let i = 0; i + 1 < path.length; i += 2) {
                        ops += `${num2(path[i])} ${num2(path[i + 1])} ${i ? 'l' : 'm'} `;
                    }
                    ops += 'S\n';
                }
                break;
            }
            case '/Square': {
                if (a && a.filled) {
                    // Solid opaque box (redaction): fill the whole rect.
                    ops += `${color} rg ${num2(rect[0])} ${num2(rect[1])} ${num2(rect[2] - rect[0])} ${num2(rect[3] - rect[1])} re f\n`;
                    break;
                }
                const inset = lineWidth / 2;
                ops += `${color} RG ${lineWidth} w ${num2(rect[0] + inset)} ${num2(rect[1] + inset)} ${num2(rect[2] - rect[0] - lineWidth)} ${num2(rect[3] - rect[1] - lineWidth)} re S\n`;
                break;
            }
            case '/Circle': {
                const inset = lineWidth / 2;
                const cx = (rect[0] + rect[2]) / 2;
                const cy = (rect[1] + rect[3]) / 2;
                const rx = Math.max(0.5, (rect[2] - rect[0]) / 2 - inset);
                const ry = Math.max(0.5, (rect[3] - rect[1]) / 2 - inset);
                const k = 0.5523;
                ops += `${color} RG ${lineWidth} w\n`
                    + `${num2(cx + rx)} ${num2(cy)} m\n`
                    + `${num2(cx + rx)} ${num2(cy + ry * k)} ${num2(cx + rx * k)} ${num2(cy + ry)} ${num2(cx)} ${num2(cy + ry)} c\n`
                    + `${num2(cx - rx * k)} ${num2(cy + ry)} ${num2(cx - rx)} ${num2(cy + ry * k)} ${num2(cx - rx)} ${num2(cy)} c\n`
                    + `${num2(cx - rx)} ${num2(cy - ry * k)} ${num2(cx - rx * k)} ${num2(cy - ry)} ${num2(cx)} ${num2(cy - ry)} c\n`
                    + `${num2(cx + rx * k)} ${num2(cy - ry)} ${num2(cx + rx)} ${num2(cy - ry * k)} ${num2(cx + rx)} ${num2(cy)} c\n`
                    + 'S\n';
                break;
            }
            case '/Line': {
                if (!Array.isArray(dict.L) || dict.L.length < 4) return null;
                ops += `${color} RG ${lineWidth} w ${num2(dict.L[0])} ${num2(dict.L[1])} m ${num2(dict.L[2])} ${num2(dict.L[3])} l S\n`;
                break;
            }
            case '/Highlight': {
                const quads = Array.isArray(dict.QuadPoints) ? dict.QuadPoints : [];
                if (quads.length < 8) return null;
                ops += `${color} rg\n`;
                for (let i = 0; i + 7 < quads.length; i += 8) {
                    const xs = [quads[i], quads[i + 2], quads[i + 4], quads[i + 6]];
                    const ys = [quads[i + 1], quads[i + 3], quads[i + 5], quads[i + 7]];
                    const qx = Math.min(...xs);
                    const qy = Math.min(...ys);
                    ops += `${num2(qx)} ${num2(qy)} ${num2(Math.max(...xs) - qx)} ${num2(Math.max(...ys) - qy)} re f\n`;
                }
                break;
            }
            default:
                return null;
        }
        return {
            dict: {
                '/Type': '/XObject',
                '/Subtype': '/Form',
                '/BBox': rect.map(num2),
                '/Resources': resources
            },
            content: ops
        };
    };
    const addAnnotRefsToPageObject = (writer, pageObj, refs) => {
        const refsStr = refs.map((r) => `${r.objNum} ${r.gen || 0} R`).join(' ');
        const key = `${pageObj.num} ${pageObj.gen || 0}`;
        let dictStr = pageObj.dictStr;
        if (!dictStr && typeof pageObj.raw === 'string') {
            const m = pageObj.raw.match(/<<[\s\S]*>>/);
            dictStr = m ? m[0] : null;
        }
        if (dictStr) {
            let next = null;
            const arr = dictStr.match(/\/Annots\s*\[([\s\S]*?)\]/);
            if (arr) {
                next = dictStr.replace(arr[0], `/Annots [${arr[1]} ${refsStr}]`);
            }
            else {
                const ind = dictStr.match(/\/Annots\s+(\d+)\s+(\d+)\s+R/);
                if (ind) {
                    const arrKey = `${ind[1]} ${ind[2]}`;
                    const arrObj = writer.objects.get(arrKey) || writer.objects.get(`${ind[1]} 0`);
                    const arrStr = arrObj ? String(arrObj.dictStr || arrObj.raw || '') : '';
                    const am = arrStr.match(/\[([\s\S]*?)\]/);
                    if (!arrObj || !am) return false;
                    writer.objects.set(arrKey, {
                        num: arrObj.num, gen: arrObj.gen || 0,
                        dict: null, dictStr: `[${am[1]} ${refsStr}]`, stream: null, raw: null
                    });
                    writer.modifiedObjects.add(arrKey);
                    return true;
                }
                const idx = dictStr.lastIndexOf('>>');
                if (idx < 0) return false;
                next = dictStr.slice(0, idx) + `/Annots [${refsStr}]\n` + dictStr.slice(idx);
            }
            writer.objects.set(key, {
                num: pageObj.num, gen: pageObj.gen || 0,
                dict: null, dictStr: next, stream: null, raw: null
            });
            writer.modifiedObjects.add(key);
            return true;
        }
        if (pageObj.dict && typeof pageObj.dict === 'object') {
            const dict = pageObj.dict;
            const akey = ('/Annots' in dict) ? '/Annots' : 'Annots';
            const refObjs = refs.map((r) => ({ ref: r.objNum, gen: r.gen || 0 }));
            const existing = dict[akey];
            if (Array.isArray(existing)) dict[akey] = existing.concat(refObjs);
            else if (!existing) dict[akey] = refObjs;
            else return false;
            writer.modifiedObjects.add(key);
            return true;
        }
        return false;
    };
    async function embedUserAnnotationsIntoPdf(bytes) {
        try {
            if (!(bytes instanceof Uint8Array) || typeof window.NativePDFWriter !== 'function') return bytes;
            const { annotations } = getAnnotationAndFormSaveData();
            if (!window.__pdfEmbeddedAnnotationIds) window.__pdfEmbeddedAnnotationIds = new Set();
            const embedded = window.__pdfEmbeddedAnnotationIds;
            const pending = annotations.filter((a) => a && a.id && !embedded.has(a.id));
            if (!pending.length) return bytes;
            const writer = new window.NativePDFWriter(bytes);
            await writer.init();
            const byPage = new Map();
            pending.forEach((a) => {
                const idx = Number(a.page) || 0;
                if (!byPage.has(idx)) byPage.set(idx, []);
                byPage.get(idx).push(a);
            });
            const doneIds = [];
            for (const [pageIndex, list] of byPage) {
                const page = pages[pageIndex];
                if (!page) continue;
                const pageObj = writer.objects.get(`${page.num} ${page.gen}`) || writer.objects.get(`${page.num} 0`);
                const pageText = pageObj ? String(pageObj.dictStr || pageObj.raw || JSON.stringify(pageObj.dict || {})) : '';
                // The saved bytes may be a full rebuild where this object number
                // no longer is a page — verify before patching.
                if (!pageObj || !/\/Type\s*\/Page\b|"\/?Type"\s*:\s*"\/?Page"/.test(pageText)) continue;
                const refs = [];
                for (const a of list) {
                    const dict = annotationToPdfDict(a);
                    if (!dict) continue;
                    dict.P = { ref: pageObj.num, gen: pageObj.gen || 0 };
                    const ap = annotationAppearanceForDict(dict, a);
                    if (ap) {
                        const apRef = writer.addObject(ap.dict, ap.content);
                        dict.AP = { '/N': { ref: apRef.objNum, gen: apRef.gen || 0 } };
                    }
                    refs.push({ ...writer.addObject(dict), __id: a.id });
                }
                if (refs.length && addAnnotRefsToPageObject(writer, pageObj, refs)) {
                    refs.forEach((r) => doneIds.push(r.__id));
                }
            }
            if (!doneIds.length) return bytes;
            const out = await writer.build();
            doneIds.forEach((id) => embedded.add(id));
            console.log(`[Save] Embedded ${doneIds.length} user annotation(s) into the PDF.`);
            return out instanceof Uint8Array ? out : bytes;
        }
        catch (err) {
            console.warn('[Save] Annotation embedding failed; saving without them:', err);
            return bytes;
        }
    }

    // ── Interactive form fields ──────────────────────────────────────────────
    // User-created form fields (checkbox/text/radio/dropdown) are widget
    // annotations PLUS AcroForm entries. Serialize them incrementally via
    // NativePDFWriter: a widget dict per field (also the field dict, single-widget
    // form), added to the page /Annots AND to the catalog's /AcroForm /Fields, so
    // the saved PDF is a real fillable form. Radio buttons of one group share a
    // parent field with /Kids. Ids are tracked so repeat saves don't duplicate.
    async function embedFormFieldsIntoPdf(bytes) {
        try {
            if (!(bytes instanceof Uint8Array) || typeof window.NativePDFWriter !== 'function') return bytes;
            const { formFields } = getAnnotationAndFormSaveData();
            if (!window.__pdfEmbeddedFormIds) window.__pdfEmbeddedFormIds = new Set();
            const embedded = window.__pdfEmbeddedFormIds;
            const pending = formFields.filter((f) => f && f.id && !embedded.has(f.id));
            if (!pending.length) return bytes;
            const writer = new window.NativePDFWriter(bytes);
            await writer.init();
            const num2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
            const normRect = (r) => {
                const a = Array.isArray(r) ? r.map(num2) : [0, 0, 0, 0];
                return [Math.min(a[0], a[2]), Math.min(a[1], a[3]), Math.max(a[0], a[2]), Math.max(a[1], a[3])];
            };
            // Per-field colours (chosen in the properties panel) → PDF. hex → [r,g,b]
            // in 0..1, rounded like every other number we emit.
            const hexToRgb01 = (hex) => {
                let h = String(hex || '').replace('#', '').trim();
                if (h.length === 3) h = h.split('').map((c) => c + c).join('');
                if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
                return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255].map(num2);
            };
            const daColorOp = (f) => { const c = f && hexToRgb01(f.textColor); return c ? `${c[0]} ${c[1]} ${c[2]} rg` : '0 g'; };
            const mkWithColors = (f, base) => { const mk = Object.assign({}, base); const bg = f && hexToRgb01(f.fillColor); if (bg) mk['/BG'] = bg; return mk; };
            // Helvetica + ZapfDingbats for field text / checkbox glyphs (DR + AP).
            const helvRef = writer.addObject({ Type: '/Font', Subtype: '/Type1', BaseFont: '/Helvetica', Encoding: '/WinAnsiEncoding' });
            const zadbRef = writer.addObject({ Type: '/Font', Subtype: '/Type1', BaseFont: '/ZapfDingbats' });
            const apForm = (rect, ops, useZadb) => {
                const w = num2(rect[2] - rect[0]), h = num2(rect[3] - rect[1]);
                const res = { '/Font': useZadb ? { '/ZaDb': { ref: zadbRef.objNum, gen: 0 } } : { '/Helv': { ref: helvRef.objNum, gen: 0 } } };
                return writer.addObject({ '/Type': '/XObject', '/Subtype': '/Form', '/BBox': [0, 0, w, h], '/Resources': res }, ops);
            };
            const textAP = (rect, text, field) => {
                const w = num2(rect[2] - rect[0]), h = num2(rect[3] - rect[1]);
                const fs = Math.max(6, Math.min(12, h - 4));
                const ty = Math.max(2, (h - fs) / 2 + fs * 0.15);
                const safe = String(text == null ? '' : text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/\r?\n/g, ') Tj T* (');
                // Paint the chosen fill behind the text (the AP is authoritative — a
                // /MK /BG hint alone only shows in viewers that regenerate appearances).
                const bg = field && hexToRgb01(field.fillColor);
                const bgOps = bg ? `q ${bg[0]} ${bg[1]} ${bg[2]} rg 0 0 ${w} ${h} re f Q\n` : '';
                const ops = `${bgOps}/Tx BMC q BT /Helv ${num2(fs)} Tf ${daColorOp(field)} 2 ${num2(ty)} Td (${safe}) Tj ET Q EMC`;
                return apForm(rect, ops, false);
            };
            const checkAP = (rect, on) => {
                const w = num2(rect[2] - rect[0]), h = num2(rect[3] - rect[1]);
                let ops = `q 0.6 0.6 0.6 RG 1 w 0.5 0.5 ${num2(w - 1)} ${num2(h - 1)} re S Q`;
                if (on) {
                    const fs = Math.max(6, Math.min(w, h) - 2);
                    ops += `\n/Tx BMC q BT /ZaDb ${num2(fs)} Tf 0 g ${num2((w - fs * 0.7) / 2)} ${num2((h - fs * 0.7) / 2)} Td (4) Tj ET Q EMC`;
                }
                return apForm(rect, ops, true);
            };

            const acroFieldRefs = [];
            const byPage = new Map();
            pending.forEach((f) => { const i = Number(f.page) || 0; if (!byPage.has(i)) byPage.set(i, []); byPage.get(i).push(f); });
            const doneIds = [];
            for (const [pageIndex, list] of byPage) {
                const page = pages[pageIndex];
                if (!page) continue;
                const pageObj = writer.objects.get(`${page.num} ${page.gen}`) || writer.objects.get(`${page.num} 0`);
                if (!pageObj) continue;
                const pageText = pageObj ? String(pageObj.dictStr || pageObj.raw || JSON.stringify(pageObj.dict || {})) : '';
                if (!pageObj || !/\/Type\s*\/Page\b|"\/?Type"\s*:\s*"\/?Page"/.test(pageText)) continue;
                const widgetRefs = [];
                const radioGroups = new Map(); // groupName -> { fields:[], pref }
                for (const f of list) {
                    const rect = normRect(f.rect);
                    const nm = `(${escapePdfTextString(f.fieldName || (f.type + '_' + f.id))})`;
                    const pRef = { ref: pageObj.num, gen: pageObj.gen || 0 };
                    let dict = null;
                    if (f.type === 'text') {
                        const val = String(f.value || '');
                        let ff = 0; if (f.multiline) ff |= 4096; if (f.comb) ff |= 16777216;
                        dict = { Type: '/Annot', Subtype: '/Widget', FT: '/Tx', Rect: rect, F: 4, T: nm, V: `(${escapePdfTextString(val)})`, DA: `(/Helv 0 Tf ${daColorOp(f)})`, P: pRef, MK: mkWithColors(f, { '/BC': [0.6, 0.6, 0.6] }) };
                        if (ff) dict.Ff = ff;
                        if (f.maxLength) dict.MaxLen = Number(f.maxLength);
                        const ap = textAP(rect, val, f); dict.AP = { '/N': { ref: ap.objNum, gen: ap.gen || 0 } };
                    } else if (f.type === 'checkbox') {
                        const on = f.value === true || f.value === 'Yes' || f.value === 'On';
                        const exp = '/' + String(f.exportValue || 'Yes').replace(/[^A-Za-z0-9]/g, '') || '/Yes';
                        const onAP = checkAP(rect, true), offAP = checkAP(rect, false);
                        dict = { Type: '/Annot', Subtype: '/Widget', FT: '/Btn', Rect: rect, F: 4, T: nm, V: on ? exp : '/Off', AS: on ? exp : '/Off', DA: '(/ZaDb 0 Tf 0 g)', P: pRef, MK: { '/BC': [0.6, 0.6, 0.6], '/BG': [1, 1, 1], '/CA': '(4)' } };
                        dict.AP = { '/N': { [exp]: { ref: onAP.objNum, gen: 0 }, '/Off': { ref: offAP.objNum, gen: 0 } } };
                    } else if (f.type === 'dropdown') {
                        const opts = (f.options || []).map((o) => {
                            const v = o && o.value != null ? o.value : (o && o.display) || '';
                            const d = o && o.display != null ? o.display : (o && o.value) || '';
                            return `[(${escapePdfTextString(v)}) (${escapePdfTextString(d)})]`;
                        }).join(' ');
                        const val = f.value != null ? String(f.value) : '';
                        dict = { Type: '/Annot', Subtype: '/Widget', FT: '/Ch', Rect: rect, F: 4, T: nm, Ff: 131072, Opt: `[ ${opts} ]`, V: `(${escapePdfTextString(val)})`, DA: `(/Helv 0 Tf ${daColorOp(f)})`, P: pRef, MK: mkWithColors(f, { '/BC': [0.6, 0.6, 0.6] }) };
                        const ap = textAP(rect, val, f); dict.AP = { '/N': { ref: ap.objNum, gen: ap.gen || 0 } };
                    } else if (f.type === 'radio') {
                        const g = f.group || ('RadioGroup_' + f.id);
                        if (!radioGroups.has(g)) radioGroups.set(g, []);
                        radioGroups.get(g).push(f);
                        continue; // handled after the loop
                    }
                    if (dict) {
                        const ref = writer.addObject(dict);
                        widgetRefs.push({ objNum: ref.objNum, gen: ref.gen || 0 });
                        acroFieldRefs.push(`${ref.objNum} ${ref.gen || 0} R`);
                        doneIds.push(f.id);
                    }
                }
                // Radio groups: one parent /Btn field (radio flag) with /Kids widgets.
                for (const [g, members] of radioGroups) {
                    const parent = writer.addObject({ FT: '/Btn', Ff: 32768, T: `(${escapePdfTextString(g)})`, V: '/Off' });
                    const kids = [];
                    members.forEach((f) => {
                        const rect = normRect(f.rect);
                        const on = f.value === true;
                        const exp = '/' + (String(f.exportValue || ('Option_' + f.id)).replace(/[^A-Za-z0-9]/g, '') || 'On');
                        const onAP = checkAP(rect, true), offAP = checkAP(rect, false);
                        const w = writer.addObject({
                            Type: '/Annot', Subtype: '/Widget', Rect: rect, F: 4, P: { ref: pageObj.num, gen: pageObj.gen || 0 },
                            Parent: { ref: parent.objNum, gen: 0 }, AS: on ? exp : '/Off',
                            MK: { '/BC': [0.6, 0.6, 0.6], '/BG': [1, 1, 1] },
                            AP: { '/N': { [exp]: { ref: onAP.objNum, gen: 0 }, '/Off': { ref: offAP.objNum, gen: 0 } } }
                        });
                        widgetRefs.push({ objNum: w.objNum, gen: 0 });
                        kids.push(`${w.objNum} 0 R`);
                        if (on) { /* set parent V below */ }
                        doneIds.push(f.id);
                    });
                    // patch parent with /Kids (rewrite its dict string)
                    const pk = `${parent.objNum} 0`;
                    const pobj = writer.objects.get(pk);
                    const setV = members.find((f) => f.value === true);
                    const vExp = setV ? ('/' + (String(setV.exportValue || ('Option_' + setV.id)).replace(/[^A-Za-z0-9]/g, '') || 'On')) : '/Off';
                    writer.objects.set(pk, { num: parent.objNum, gen: 0, dict: { FT: '/Btn', Ff: 32768, T: `(${escapePdfTextString(g)})`, V: vExp, Kids: `[ ${kids.join(' ')} ]` }, stream: null, raw: null, dictStr: null });
                    writer.modifiedObjects.add(pk);
                    acroFieldRefs.push(`${parent.objNum} 0 R`);
                }
                if (widgetRefs.length) addAnnotRefsToPageObject(writer, pageObj, widgetRefs);
            }
            if (!doneIds.length) return bytes;
            // AcroForm on the catalog.
            addAcroFormToCatalog(writer, acroFieldRefs, helvRef, zadbRef);
            const out = await writer.build();
            doneIds.forEach((id) => embedded.add(id));
            console.log(`[Save] Embedded ${doneIds.length} form field(s) into the PDF.`);
            return out instanceof Uint8Array ? out : bytes;
        }
        catch (err) {
            console.warn('[Save] Form field embedding failed; saving without them:', err);
            return bytes;
        }
    }
    // Add (or extend) the catalog /AcroForm so the saved widgets are a real form.
    const addAcroFormToCatalog = (writer, fieldRefs, helvRef, zadbRef) => {
        const rootNum = writer.rootNum || (window.__rootObjNum || null);
        if (!rootNum) return false;
        const catKey = `${rootNum} 0`;
        const catObj = writer.objects.get(catKey);
        if (!catObj) return false;
        const drStr = `<< /Font << /Helv ${helvRef.objNum} 0 R /ZaDb ${zadbRef.objNum} 0 R >> >>`;
        const acro = writer.addObject({
            Fields: `[ ${fieldRefs.join(' ')} ]`,
            NeedAppearances: true,
            DA: '(/Helv 0 Tf 0 g)',
            DR: drStr
        });
        const acroRefStr = `${acro.objNum} 0 R`;
        let dictStr = catObj.dictStr;
        if (!dictStr && typeof catObj.raw === 'string') { const m = catObj.raw.match(/<<[\s\S]*>>/); dictStr = m ? m[0] : null; }
        if (dictStr) {
            const existing = dictStr.match(/\/AcroForm\s+(\d+)\s+(\d+)\s+R/);
            let next;
            if (existing) {
                // Merge our fields into the existing AcroForm /Fields array.
                const afKey = `${existing[1]} ${existing[2]}`;
                const afObj = writer.objects.get(afKey) || writer.objects.get(`${existing[1]} 0`);
                let afStr = afObj ? String(afObj.dictStr || afObj.raw || '') : '';
                const fm = afStr.match(/\/Fields\s*\[([\s\S]*?)\]/);
                if (afObj && fm) {
                    afStr = afStr.replace(fm[0], `/Fields [${fm[1]} ${fieldRefs.join(' ')}]`);
                    if (!/\/NeedAppearances/.test(afStr)) afStr = afStr.replace(/>>\s*$/, '/NeedAppearances true >>');
                    writer.objects.set(afKey, { num: afObj.num, gen: afObj.gen || 0, dict: null, dictStr: afStr, stream: null, raw: null });
                    writer.modifiedObjects.add(afKey);
                    return true;
                }
                // Existing AcroForm we can't parse — overwrite the ref with ours.
                next = dictStr.replace(existing[0], `/AcroForm ${acroRefStr}`);
            } else {
                const idx = dictStr.lastIndexOf('>>');
                if (idx < 0) return false;
                next = dictStr.slice(0, idx) + `/AcroForm ${acroRefStr}\n` + dictStr.slice(idx);
            }
            writer.objects.set(catKey, { num: catObj.num, gen: catObj.gen || 0, dict: null, dictStr: next, stream: null, raw: null });
            writer.modifiedObjects.add(catKey);
            return true;
        }
        if (catObj.dict && typeof catObj.dict === 'object') {
            catObj.dict['/AcroForm'] = { ref: acro.objNum, gen: 0 };
            writer.modifiedObjects.add(catKey);
            return true;
        }
        return false;
    };
    // Redaction (and any external caller) needs to bake annotations into a byte
    // stream on demand — expose the incremental embed helper.
    if (typeof window !== 'undefined') window.__pdfEmbedAnnotationsIntoPdf = embedUserAnnotationsIntoPdf;
    if (typeof window !== 'undefined') window.__pdfEmbedFormFieldsIntoPdf = embedFormFieldsIntoPdf;

    // Wrap a page's /Contents so a FRONT stream runs first and a BACK stream runs
    // last: /Contents [front …existing back]. Used to draw in default user space
    // — front pushes `q` (saves identity), back pops `Q` (undoes the page's net
    // CTM) before drawing. Modelled on addAnnotRefsToPageObject.
    const wrapPageContents = (writer, pageObj, frontRef, backRef) => {
        const fs = `${frontRef.objNum} ${frontRef.gen || 0} R`;
        const bs = `${backRef.objNum} ${backRef.gen || 0} R`;
        const key = `${pageObj.num} ${pageObj.gen || 0}`;
        let dictStr = pageObj.dictStr;
        if (!dictStr && typeof pageObj.raw === 'string') {
            const m = pageObj.raw.match(/<<[\s\S]*>>/);
            dictStr = m ? m[0] : null;
        }
        if (dictStr) {
            let next = null;
            const arr = dictStr.match(/\/Contents\s*\[([\s\S]*?)\]/);
            if (arr) {
                next = dictStr.replace(arr[0], `/Contents [${fs} ${arr[1]} ${bs}]`);
            } else {
                const single = dictStr.match(/\/Contents\s+(\d+)\s+(\d+)\s+R/);
                if (!single) return false;
                next = dictStr.replace(single[0], `/Contents [${fs} ${single[1]} ${single[2]} R ${bs}]`);
            }
            writer.objects.set(key, { num: pageObj.num, gen: pageObj.gen || 0, dict: null, dictStr: next, stream: null, raw: null });
            writer.modifiedObjects.add(key);
            return true;
        }
        return false;
    };
    // Bake solid black redaction rectangles into the page CONTENT (not as
    // annotations) so every viewer — including keypdf's own renderer — paints an
    // opaque filled box. byPage: { pageIndex: [{x0,y0,x1,y1}, …] } in PDF points.
    window.__pdfBakeRedactionBoxes = async (bytes, byPage) => {
        try {
            if (!(bytes instanceof Uint8Array) || typeof window.NativePDFWriter !== 'function') return bytes;
            const n2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
            const writer = new window.NativePDFWriter(bytes);
            await writer.init();
            let changed = false;
            for (const pi of Object.keys(byPage)) {
                const rects = byPage[pi];
                if (!rects || !rects.length) continue;
                const page = pages[Number(pi)];
                if (!page) continue;
                const pageObj = writer.objects.get(`${page.num} ${page.gen}`) || writer.objects.get(`${page.num} 0`);
                if (!pageObj) continue;
                // BACK stream: pop the page's net CTM (via the FRONT `q`), then draw
                // the boxes in default user space so they land where the removed
                // text was (annotation/default coordinates), unaffected by any flip
                // the page content set up.
                let ops = 'Q\nq\n0 g\n';
                for (const rc of rects) {
                    const x = Math.min(rc.x0, rc.x1), y = Math.min(rc.y0, rc.y1);
                    const w = Math.abs(rc.x1 - rc.x0), h = Math.abs(rc.y1 - rc.y0);
                    if (w < 0.5 || h < 0.5) continue;
                    ops += `${n2(x)} ${n2(y)} ${n2(w)} ${n2(h)} re f\n`;
                }
                ops += 'Q\n';
                const frontRef = writer.addObject({}, 'q\n');
                const backRef = writer.addObject({}, ops);
                if (wrapPageContents(writer, pageObj, frontRef, backRef)) changed = true;
            }
            if (!changed) return bytes;
            const out = await writer.build();
            console.log('[Redact] baked black boxes into page content');
            return out instanceof Uint8Array ? out : bytes;
        } catch (err) {
            console.warn('[Redact] content bake failed:', err);
            return bytes;
        }
    };

    // TRUE image redaction: replace the pixels of an image XObject so the redacted
    // area is physically black in the image data (not just covered). patches:
    // [{ pageIndex, resName, jpeg:Uint8Array, width, height }] — resName is the
    // image's /XObject resource name (model.sourceXObject), jpeg is the already
    // black-patched bitmap re-encoded. We resolve the resource name to its object
    // number and overwrite that object's stream; build()'s GC then drops the old
    // pixels entirely.
    // A page's MediaBox [llx, lly, urx, ury] (inherited from the page tree). The
    // redaction bakes need the lower-left origin: the model/regions are 0-based
    // but the content stream is drawn in default user space, whose origin is the
    // MediaBox lower-left (often non-zero, e.g. [0 -18 612 792]).
    window.__pdfGetPageMediaBox = async (pageIndex) => {
        try {
            const page = pages[Number(pageIndex) || 0];
            if (!page) return null;
            const box = await getPageBox(`${page.num} ${page.gen}`);
            return (Array.isArray(box) && box.length >= 4) ? box.map(Number) : null;
        } catch (e) { return null; }
    };
    // Fetch a page's DECODED, concatenated content stream (for the vector editor).
    window.__pdfGetPageContentString = async (pageIndex) => {
        try {
            const page = pages[Number(pageIndex) || 0];
            if (!page) return null;
            const obj = await getObjectByKey(`${page.num} ${page.gen}`);
            if (!obj) return null;
            const cr = await getPageContent(obj, true);
            const content = (typeof cr === 'string') ? cr : ((cr && cr.content) || '');
            return { content, num: page.num, gen: page.gen };
        } catch (e) { console.warn('[Vector] getPageContent failed', e); return null; }
    };
    // Replace a page's content stream with `newContent` (a single new stream);
    // the old content objects become unreachable and are GC'd on build().
    window.__pdfSetPageContent = async (bytes, pageIndex, newContent) => {
        try {
            if (!(bytes instanceof Uint8Array) || typeof window.NativePDFWriter !== 'function') return bytes;
            const writer = new window.NativePDFWriter(bytes);
            await writer.init();
            const page = pages[Number(pageIndex) || 0];
            if (!page) return bytes;
            const key = writer.objects.get(`${page.num} ${page.gen}`) ? `${page.num} ${page.gen}` : `${page.num} 0`;
            const pageObj = writer.objects.get(key);
            if (!pageObj) return bytes;
            const cref = writer.addObject({}, newContent); // writer flate-compresses + sets /Length
            let dictStr = pageObj.dictStr;
            if (!dictStr && typeof pageObj.raw === 'string') { const mm = pageObj.raw.match(/<<[\s\S]*>>/); dictStr = mm ? mm[0] : null; }
            if (!dictStr) return bytes;
            const refStr = `${cref.objNum} ${cref.gen || 0} R`;
            let next;
            if (/\/Contents\s*\[[^\]]*\]/.test(dictStr)) next = dictStr.replace(/\/Contents\s*\[[^\]]*\]/, `/Contents ${refStr}`);
            else if (/\/Contents\s+\d+\s+\d+\s+R/.test(dictStr)) next = dictStr.replace(/\/Contents\s+\d+\s+\d+\s+R/, `/Contents ${refStr}`);
            else { const idx = dictStr.lastIndexOf('>>'); if (idx < 0) return bytes; next = dictStr.slice(0, idx) + `/Contents ${refStr}\n` + dictStr.slice(idx); }
            writer.objects.set(key, { num: pageObj.num, gen: pageObj.gen || 0, dict: null, dictStr: next, stream: null, raw: null });
            writer.modifiedObjects.add(key);
            const out = await writer.build();
            return out instanceof Uint8Array ? out : bytes;
        } catch (e) { console.warn('[Vector] setPageContent failed', e); return bytes; }
    };
    // SECURITY BACKSTOP: strip any text-show operator whose baseline origin lands
    // inside a redaction region, straight from the raw content stream — WITHOUT
    // the edit model. The normal redaction removes glyphs via the model, but some
    // text isn't in the model at all (Type3 fonts, other parser gaps): the box
    // covers it but it stays recoverable. This walks the page content tracking the
    // CTM (q/Q/cm) and text matrix (BT/Tm/Td/TD/T*/Tf...) exactly, maps each
    // Tj/TJ/'/" origin to page space, and blanks its string when it's under a box.
    // Position tracking is exact, so it only removes text that is genuinely under
    // the redaction (which is precisely what must be removed). Page content stream
    // only (v1) — the common case; XObject/Type3 title text is drawn on the page.
    const stripTextUnderRegions = (content, regions) => {
        // Index of the region containing (x,y), or -1. An op is stripped only when
        // its start AND end fall in the SAME region: regions are convex rects, so
        // both endpoints inside one rect ⟹ the whole baseline segment is inside it
        // (no over-reach past the box, and no spanning the gap between two boxes).
        const regionOf = (x, y) => {
            for (let i = 0; i < regions.length; i++) {
                const r = regions[i];
                const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1);
                const y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1);
                if (x >= x0 && x <= x1 && y >= y0 && y <= y1) return i;
            }
            return -1;
        };
        const mul = (m1, m2) => [
            m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
            m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
            m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
        ];
        // Tokenize into numbers / names / strings / array brackets / operators,
        // each with byte offsets so a show op's operand can be blanked in place.
        const re = /(-?\d*\.?\d+(?:[eE][-+]?\d+)?)|(\/[^\s/<>\[\]()]*)|(\((?:[^()\\]|\\[\s\S])*\))|(<[0-9A-Fa-f\s]*>)|(\[)|(\])|([A-Za-z'"*]+)/g;
        let m; let cur = [1, 0, 0, 1, 0, 0]; const gs = [];
        let tm = [1, 0, 0, 1, 0, 0], tlm = [1, 0, 0, 1, 0, 0];
        let fs = 0, tc = 0, tw = 0, th = 1, tl = 0;
        let operands = []; // {v, type, start, end}
        let arr = null;    // collecting array elements: {start, items:[...]}
        const edits = [];
        const num = (o) => (o && o.type === 'n') ? parseFloat(o.v) : 0;
        const originPage = () => {
            const ux = tm[4], uy = tm[5];
            return [cur[0] * ux + cur[2] * uy + cur[4], cur[1] * ux + cur[3] * uy + cur[5]];
        };
        // Advance the text matrix by a shown string's width. Glyph widths are
        // unknown here (no font metrics), so estimate 0.5em/glyph — only the
        // ADVANCE uses it; the strip decision uses each op's exact START origin.
        const advanceForString = (raw, type) => {
            let glyphs = 0;
            if (type === 'hex') { const h = raw.replace(/[^0-9A-Fa-f]/g, ''); glyphs = Math.max(1, Math.round(h.length / 2)); }
            else { glyphs = Math.max(1, (raw.length - 2)); }
            // OVER-estimate per glyph (0.75em) so the computed end origin is never
            // LEFT of the true end. Combined with the same-region test that means a
            // run reaching past the box tests "end outside" and is left alone —
            // never over-stripped. (Snug fully-covered runs may be missed, which is
            // safe: the box still covers them.)
            return glyphs * (0.75 * fs + tc) * th;
        };
        // Page-space origin for an arbitrary text matrix.
        const originOf = (M) => [cur[0] * M[4] + cur[2] * M[5] + cur[4], cur[1] * M[4] + cur[3] * M[5] + cur[5]];
        // Per-glyph advance (text space) — estimate 0.5em/glyph. Used to walk the
        // pen across a string so each glyph's position can be tested individually.
        const glyphAdvance = () => (0.5 * fs + tc) * th;
        const fmtNum = (n) => String(Math.round(n * 1000) / 1000);
        // Split a string token's inner content into per-glyph pieces. Hex uses the
        // op's inferred byte width; literals split on escape-aware byte units
        // (bytesPerChar). Returns {open, close, glyphs:[substr]} or null.
        const splitStringGlyphs = (tok, isHex, bpc) => {
            const inner = tok.slice(1, -1);
            if (isHex) {
                const digs = 2 * bpc; if (inner.length % digs !== 0) return null;
                const g = []; for (let i = 0; i < inner.length; i += digs) g.push(inner.slice(i, i + digs));
                return { open: '<', close: '>', glyphs: g };
            }
            const units = [];
            for (let i = 0; i < inner.length;) {
                if (inner[i] === '\\') {
                    let j = i + 1;
                    if (j < inner.length && inner[j] >= '0' && inner[j] <= '7') { let k = j; while (k < inner.length && k < j + 3 && inner[k] >= '0' && inner[k] <= '7') k++; units.push(inner.slice(i, k)); i = k; }
                    else { units.push(inner.slice(i, j + 1)); i = j + 1; }
                } else { units.push(inner[i]); i += 1; }
            }
            if (units.length % bpc !== 0) return null;
            const g = []; for (let u = 0; u < units.length; u += bpc) g.push(units.slice(u, u + bpc).join(''));
            return { open: '(', close: ')', glyphs: g };
        };
        // Infer bytes-per-glyph for an array's strings: 2 when every hex string is
        // a non-zero multiple of 4 digits (CID/Identity), else 1.
        const inferBpc = (items) => {
            const hexes = items.filter((it) => it.type === 'hex').map((it) => it.v.length - 2);
            if (hexes.length && hexes.every((n) => n > 0 && n % 4 === 0)) return 2;
            return 1;
        };
        while ((m = re.exec(content))) {
            const start = m.index, end = re.lastIndex;
            if (m[1] !== undefined) { const o = { v: m[1], type: 'n', start, end }; if (arr) arr.items.push(o); else operands.push(o); continue; }
            if (m[2] !== undefined) { operands.push({ v: m[2], type: 'name', start, end }); continue; }
            if (m[3] !== undefined) { const o = { v: m[3], type: 'lit', start, end, empty: '()' }; if (arr) arr.items.push(o); else operands.push(o); continue; }
            if (m[4] !== undefined) { const o = { v: m[4], type: 'hex', start, end, empty: '<>' }; if (arr) arr.items.push(o); else operands.push(o); continue; }
            if (m[5] !== undefined) { arr = { start, items: [] }; continue; }
            if (m[6] !== undefined) { if (arr) { operands.push({ v: 'arr', type: 'arr', start: arr.start, end, items: arr.items }); arr = null; } continue; }
            const op = m[7];
            switch (op) {
                case 'q': gs.push(cur.slice()); break;
                case 'Q': if (gs.length) cur = gs.pop(); break;
                case 'cm': if (operands.length >= 6) { const n = operands.slice(-6).map(num); cur = mul(cur, n); } break;
                case 'BT': tm = [1, 0, 0, 1, 0, 0]; tlm = [1, 0, 0, 1, 0, 0]; break;
                case 'ET': break;
                case 'Tf': if (operands.length >= 2) fs = num(operands[operands.length - 1]); break;
                case 'TL': if (operands.length) tl = num(operands[operands.length - 1]); break;
                case 'Tc': if (operands.length) tc = num(operands[operands.length - 1]); break;
                case 'Tw': if (operands.length) tw = num(operands[operands.length - 1]); break;
                case 'Tz': if (operands.length) th = num(operands[operands.length - 1]) / 100; break;
                case 'Td': if (operands.length >= 2) { const tx = num(operands[operands.length - 2]), ty = num(operands[operands.length - 1]); tlm = mul(tlm, [1, 0, 0, 1, tx, ty]); tm = tlm.slice(); } break;
                case 'TD': if (operands.length >= 2) { const tx = num(operands[operands.length - 2]), ty = num(operands[operands.length - 1]); tl = -ty; tlm = mul(tlm, [1, 0, 0, 1, tx, ty]); tm = tlm.slice(); } break;
                case 'Tm': if (operands.length >= 6) { tlm = operands.slice(-6).map(num); tm = tlm.slice(); } break;
                case 'T*': tlm = mul(tlm, [1, 0, 0, 1, 0, -tl]); tm = tlm.slice(); break;
                case 'Tj': case "'": case '"': {
                    if (op === "'" || op === '"') { tlm = mul(tlm, [1, 0, 0, 1, 0, -tl]); tm = tlm.slice(); }
                    const s = operands[operands.length - 1];
                    if (s && (s.type === 'lit' || s.type === 'hex')) {
                        // Blank ONLY when the whole op sits under a box (start AND end
                        // origin inside a region). Testing just the start would whole-
                        // strip a run that merely begins under the box but extends
                        // past it → visible text removed outside the box.
                        const startO = originOf(tm);
                        const tmEnd = mul(tm, [1, 0, 0, 1, advanceForString(s.v, s.type), 0]);
                        const endO = originOf(tmEnd);
                        const rs = regionOf(startO[0], startO[1]);
                        if (rs >= 0 && rs === regionOf(endO[0], endO[1])) {
                            edits.push({ start: s.start, end: s.end, repl: s.empty });
                        }
                        tm = tmEnd;
                    }
                    break;
                }
                case 'TJ': {
                    const a = operands[operands.length - 1];
                    if (a && a.type === 'arr') {
                        const startO = originOf(tm);
                        let tmEnd = tm.slice();
                        for (const it of a.items) {
                            if (it.type === 'lit' || it.type === 'hex') tmEnd = mul(tmEnd, [1, 0, 0, 1, advanceForString(it.v, it.type === 'hex' ? 'hex' : 'lit'), 0]);
                            else if (it.type === 'n') tmEnd = mul(tmEnd, [1, 0, 0, 1, -parseFloat(it.v) / 1000 * fs * th, 0]);
                        }
                        const endO = originOf(tmEnd);
                        const rs = regionOf(startO[0], startO[1]);
                        if (rs >= 0 && rs === regionOf(endO[0], endO[1])) {
                            edits.push({ start: a.start, end: a.end, repl: '[]' });
                        }
                        tm = tmEnd;
                    }
                    break;
                }
                default: break;
            }
            operands = [];
        }
        if (!edits.length) return { out: content, changed: false };
        edits.sort((a, b) => b.start - a.start);
        let out = content, prev = content.length + 1;
        for (const e of edits) { if (e.end > prev) continue; out = out.slice(0, e.start) + e.repl + out.slice(e.end); prev = e.start; }
        return { out, changed: true, count: edits.length };
    };
    window.__pdfBakeRedactionTextStrip = async (bytes, byPage) => {
        try {
            if (!(bytes instanceof Uint8Array) || !byPage) return bytes;
            let cur = bytes;
            let total = 0;
            for (const pi of Object.keys(byPage)) {
                const regions = byPage[pi];
                if (!regions || !regions.length) continue;
                const got = await window.__pdfGetPageContentString(Number(pi));
                if (!got || typeof got.content !== 'string') continue;
                const { out, changed, count } = stripTextUnderRegions(got.content, regions);
                if (changed) {
                    // The content was decoded as latin1 (one char per byte). Re-encode
                    // it byte-for-byte — passing the raw string would be UTF-8 encoded
                    // by the writer, mangling any byte >127 (binary/Latin-1 content)
                    // and garbling the page. Pass a Uint8Array so it's written exactly.
                    const b = new Uint8Array(out.length);
                    for (let i = 0; i < out.length; i++) b[i] = out.charCodeAt(i) & 0xFF;
                    cur = await window.__pdfSetPageContent(cur, Number(pi), b);
                    total += count || 0;
                }
            }
            if (total) console.log('[Redact] text-strip backstop removed', total, 'residual show-op(s) under redaction');
            return cur;
        } catch (err) { console.warn('[Redact] text-strip backstop failed:', err); return bytes; }
    };
    // LAST-RESORT SECURITY FALLBACK — should fire in ~0.001% of redactions. After
    // the whole model-based redaction is done, this RE-SEARCHES the saved document
    // for the redacted term. If it's STILL findable under a redaction box (the rare
    // parity-gap case: Type3 / scanned / un-modelled text the vector redaction
    // couldn't touch), it destroys the vector text on ONLY that line — nothing else
    // — so the term cannot survive. Uses the same search text layer that found the
    // term in the first place, so it detects exactly what leaked and where.
    window.__pdfRasterizeResidualRedactions = async (bytes, query, byPage, coveredByPage) => {
        try {
            if (!(bytes instanceof Uint8Array) || !query || !window.__pdfSearchHighlight ||
                typeof window.__pdfBakeRedactionTextStrip !== 'function') return bytes;
            const needle = String(query).toLowerCase();
            if (!needle.trim()) return bytes;
            const inAny = (rects, x0, x1, y0, y1) => (rects || []).some((r) => {
                const rx0 = Math.min(r.x0, r.x1), rx1 = Math.max(r.x0, r.x1);
                const ry0 = Math.min(r.y0, r.y1), ry1 = Math.max(r.y0, r.y1);
                return !(rx1 < x0 || rx0 > x1) && !(ry1 < y0 || ry0 > y1);
            });
            const bandsByPage = {};
            for (const pi of Object.keys(byPage || {})) {
                const regions = byPage[pi];
                if (!regions || !regions.length) continue;
                const covered = (coveredByPage && coveredByPage[pi]) || [];
                let layout, matches;
                try {
                    layout = await window.__pdfSearchHighlight.getLayout(Number(pi));
                    matches = await window.__pdfSearchHighlight.compute(Number(pi), query);
                } catch (_) { continue; }
                if (!matches || !matches.length || !layout || !(layout.pageH > 0)) continue;
                const bands = [];
                for (const m of matches) for (const rc of (m.rects || [])) {
                    const x0 = layout.pageW * rc.xPct / 100, w = layout.pageW * rc.wPct / 100;
                    const top = layout.pageH * rc.yPct / 100, h = layout.pageH * rc.hPct / 100;
                    const my0 = layout.pageH - (top + h), my1 = layout.pageH - top;
                    // A leak = a match that (a) still sits under a redaction box, AND
                    // (b) is NOT where the model actually removed text. Guard (b) is
                    // essential: the search text layer is cached from BEFORE the
                    // redaction, so on a normal file it still "finds" the removed term
                    // at the box — but that spot IS covered by a model char-box, so we
                    // skip it. Only genuinely un-removed (parity-gap) text is uncovered.
                    if (!inAny(regions, x0, x0 + w, my0, my1)) continue;
                    if (inAny(covered, x0, x0 + w, my0, my1)) continue;
                    const pad = Math.max(1.5, h * 0.4);
                    bands.push({ x0: 0, x1: layout.pageW, y0: my0 - pad, y1: my1 + pad });
                }
                if (bands.length) bandsByPage[pi] = bands;
            }
            if (!Object.keys(bandsByPage).length) return bytes; // ~always: nothing leaked
            console.warn('[Redact] SECURITY FALLBACK: redacted text still extractable under a box — destroying its line(s):', Object.keys(bandsByPage).join(','));
            // Full-width Y-band → the backstop's whole-op strip removes every text
            // operator on that line (exact Y from the text matrix, no drift), so no
            // vector text of the leaked line can survive. The opaque box stays on top.
            return await window.__pdfBakeRedactionTextStrip(bytes, bandsByPage);
        } catch (err) { console.warn('[Redact] residual security fallback failed:', err); return bytes; }
    };
    window.__pdfBakeRedactionImagePatches = async (bytes, patches) => {
        try {
            if (!(bytes instanceof Uint8Array) || !patches || !patches.length || typeof window.NativePDFWriter !== 'function') return bytes;
            const writer = new window.NativePDFWriter(bytes);
            await writer.init();
            const getDictStr = (obj) => {
                if (!obj) return '';
                if (obj.dictStr) return obj.dictStr;
                if (typeof obj.raw === 'string') { const m = obj.raw.match(/<<[\s\S]*>>/); return m ? m[0] : ''; }
                if (obj.dict) { try { return writer.writer.serializeDictionary(obj.dict); } catch (_) { return ''; } }
                return '';
            };
            const resolveDict = (dictStr, key) => {
                if (!dictStr) return '';
                const inlineRe = new RegExp('/' + key + '\\s*<<');
                const im = inlineRe.exec(dictStr);
                if (im) {
                    const bal = writer._extractBalancedDict(dictStr, im.index + im[0].length - 2);
                    if (bal) return bal.dictStr;
                }
                const refRe = new RegExp('/' + key + '\\s+(\\d+)\\s+(\\d+)\\s+R');
                const rm = refRe.exec(dictStr);
                if (rm) return getDictStr(writer.objects.get(rm[1] + ' ' + rm[2]) || writer.objects.get(rm[1] + ' 0'));
                return '';
            };
            const mul = (m1, m2) => [
                m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
                m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
                m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
            ];
            // Track the graphics-state CTM by walking the content up to the FIRST
            // `/<resName> Do`, honouring q/Q nesting and cm composition. Numbers are
            // reset on any non-cm operator / string / name so stray operands (e.g.
            // a preceding `re` clip) don't pollute the cm.
            const ctmForXObject = (content, resName) => {
                const marker = '/' + resName + ' Do';
                let idx = content.indexOf(marker);
                if (idx < 0) idx = content.indexOf('/' + resName + '\nDo');
                if (idx < 0) return null;
                const pre = content.slice(0, idx);
                let ctm = [1, 0, 0, 1, 0, 0]; const stack = []; let nums = [];
                const re = /(-?\d*\.?\d+(?:[eE][-+]?\d+)?)|([A-Za-z]+\*?|'|")|(\/[^\s/<>\[\]()]+)|(\([^)]*\)|<[0-9A-Fa-f\s]*>|<<|>>|\[|\])/g;
                let m;
                while ((m = re.exec(pre))) {
                    if (m[1] !== undefined) { nums.push(parseFloat(m[1])); if (nums.length > 6) nums.shift(); }
                    else if (m[2] === 'q') { stack.push(ctm.slice()); nums = []; }
                    else if (m[2] === 'Q') { if (stack.length) ctm = stack.pop(); nums = []; }
                    else if (m[2] === 'cm') { if (nums.length >= 6) ctm = mul(ctm, nums.slice(-6)); nums = []; }
                    else { nums = []; }
                }
                return ctm;
            };
            const loadImg = (src) => new Promise((res) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = src; });
            const dataUrlToU8 = (durl) => { const i = durl.indexOf(','); const bin = atob(durl.slice(i + 1)); const u = new Uint8Array(bin.length); for (let j = 0; j < bin.length; j++) u[j] = bin.charCodeAt(j); return u; };

            let changed = false; let patched = 0; let skipped = 0;
            for (const patch of patches) {
                if (!patch || !patch.resName || !patch.dataUrl || !Array.isArray(patch.regions)) continue;
                const page = pages[Number(patch.pageIndex) || 0];
                if (!page) continue;
                const pageObj = writer.objects.get(`${page.num} ${page.gen}`) || writer.objects.get(`${page.num} 0`);
                if (!pageObj) continue;
                const resDS = resolveDict(getDictStr(pageObj), 'Resources');
                const xobjDS = resolveDict(resDS, 'XObject');
                if (!xobjDS) continue;
                const escName = String(patch.resName).replace(/[^A-Za-z0-9]/g, '');
                const nm = new RegExp('/' + escName + '\\s+(\\d+)\\s+(\\d+)\\s+R').exec(xobjDS);
                if (!nm) continue;
                const key = writer.objects.get(`${nm[1]} ${nm[2]}`) ? `${nm[1]} ${nm[2]}` : `${nm[1]} 0`;
                const imgObj = writer.objects.get(key);
                if (!imgObj) continue;
                // Real placement matrix from the page content.
                let content = '';
                try {
                    const pageParsed = await getObjectByKey(`${page.num} ${page.gen}`);
                    const cr = await getPageContent(pageParsed, true);
                    content = (typeof cr === 'string') ? cr : ((cr && cr.content) || '');
                } catch (_) { }
                const ctm = content ? ctmForXObject(content, escName) : null;
                if (!ctm) { skipped++; continue; }
                const det = ctm[0] * ctm[3] - ctm[2] * ctm[1];
                if (!det) { skipped++; continue; }
                const im = await loadImg(patch.dataUrl);
                if (!im || !im.naturalWidth) { skipped++; continue; }
                const W = im.naturalWidth, H = im.naturalHeight;
                // Safety: the decoded bitmap must be the FULL XObject (its unit square
                // == the whole image) for the cm mapping to be valid. If the model
                // handed us a cropped bitmap, skip the pixel patch (the box still
                // covers it) rather than black the wrong pixels.
                const imgDS = getDictStr(imgObj);
                const xw = parseInt((imgDS.match(/\/Width\s+(\d+)/) || [])[1], 10);
                if (xw && Math.abs(xw - W) > 1) { console.warn('[Redact] image patch skipped (decoded bitmap != XObject size):', patch.resName); skipped++; continue; }
                const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
                const ctx = cv.getContext('2d'); ctx.drawImage(im, 0, 0); ctx.fillStyle = '#000';
                // device(page) point -> unit square (s,t) -> pixel (col,row), row0=top(t=1)
                const toPix = (x, y) => {
                    const s = (ctm[3] * (x - ctm[4]) - ctm[2] * (y - ctm[5])) / det;
                    const t = (-ctm[1] * (x - ctm[4]) + ctm[0] * (y - ctm[5])) / det;
                    return [s * W, (1 - t) * H];
                };
                let didBlack = false;
                for (const r of patch.regions) {
                    const pts = [toPix(r.x0, r.y0), toPix(r.x1, r.y0), toPix(r.x1, r.y1), toPix(r.x0, r.y1)];
                    let minX = Math.min(...pts.map(p => p[0])), maxX = Math.max(...pts.map(p => p[0]));
                    let minY = Math.min(...pts.map(p => p[1])), maxY = Math.max(...pts.map(p => p[1]));
                    minX = Math.max(0, minX); minY = Math.max(0, minY); maxX = Math.min(W, maxX); maxY = Math.min(H, maxY);
                    if (maxX > minX && maxY > minY) { ctx.fillRect(Math.floor(minX), Math.floor(minY), Math.ceil(maxX - minX), Math.ceil(maxY - minY)); didBlack = true; }
                }
                if (!didBlack) continue;
                // Encode LOSSLESSLY (raw RGB → build() flate-compresses): a JPEG
                // re-encode perturbs every pixel of the image, showing up as a
                // whole-image visual diff even outside the redacted region. Raw RGB
                // keeps the un-redacted pixels exact. Alpha is carried by /SMask
                // below, so drop it here.
                var rgba = ctx.getImageData(0, 0, W, H).data;
                var rgb = new Uint8Array(W * H * 3);
                for (var pi = 0, pj = 0; pi < rgba.length; pi += 4) { rgb[pj++] = rgba[pi]; rgb[pj++] = rgba[pi + 1]; rgb[pj++] = rgba[pi + 2]; }
                var newImgDict = { '/Type': '/XObject', '/Subtype': '/Image', '/Width': W, '/Height': H, '/ColorSpace': '/DeviceRGB', '/BitsPerComponent': 8 };
                // Preserve transparency. If the image was drawn with a soft mask
                // (/SMask) or colour-key /Mask, keep that reference — otherwise the
                // mask object is orphaned (GC'd on build) and the re-encoded JPEG's
                // now-opaque transparent areas render as a solid black block on
                // EVERY page that draws this (often shared) image. The /SMask alpha
                // still hides those areas over the new RGB, and the redacted region
                // is destroyed in the base image regardless.
                var smaskRef = imgDS.match(/\/SMask\s+(\d+)\s+(\d+)\s+R/);
                if (smaskRef) newImgDict['/SMask'] = smaskRef[1] + ' ' + smaskRef[2] + ' R';
                var maskRef = imgDS.match(/\/Mask\s+(\d+)\s+(\d+)\s+R/);
                if (maskRef) newImgDict['/Mask'] = maskRef[1] + ' ' + maskRef[2] + ' R';
                writer.objects.set(key, {
                    num: parseInt(nm[1], 10), gen: parseInt(nm[2], 10) || 0,
                    dict: newImgDict,
                    stream: rgb, dictStr: null, raw: null
                });
                writer.modifiedObjects.add(key);
                changed = true; patched++;
            }
            if (!changed) return bytes;
            const out = await writer.build();
            console.log('[Redact] patched', patched, 'image XObject(s) — pixels destroyed' + (skipped ? ('; ' + skipped + ' skipped (box-only)') : ''));
            return out instanceof Uint8Array ? out : bytes;
        } catch (err) {
            console.warn('[Redact] image patch failed:', err);
            return bytes;
        }
    };
    const $editModeBtn = document.getElementById('editModeBtn');
    const $convertFlowBtn = document.getElementById('convertFlowBtn');
    const $savePdfBtn = document.getElementById('savePdfBtn');
    const $rebuildPageBtn = document.getElementById('rebuildPageBtn');
    const $cancelEditBtn = document.getElementById('cancelEditBtn');
    const $undoBtn = document.getElementById('undoBtn');
    const $redoBtn = document.getElementById('redoBtn');
    const $pdfMakerBtn = document.getElementById('pdfMakerBtn');
    const PDF_SAVE_DISABLED = false;
    const updateHistoryControls = () => {
        const undoDesc = 'Editing core removed';
        const redoDesc = 'Editing core removed';
        if ($undoBtn) {
            $undoBtn.disabled = true;
            $undoBtn.title = undoDesc;
        }
        if ($redoBtn) {
            $redoBtn.disabled = true;
            $redoBtn.title = redoDesc;
        }
    };
    if ($editModeBtn) {
        $editModeBtn.style.display = 'none';
        $editModeBtn.disabled = true;
    }
    if ($convertFlowBtn) {
        $convertFlowBtn.style.display = 'none';
        $convertFlowBtn.disabled = true;
    }
    async function saveTextEditsToPdf(pdfBytes, modified, logPrefix) {
        if (typeof window !== 'undefined' &&
            typeof window.__keypdfHasCanvasDoc === 'function' &&
            window.__keypdfHasCanvasDoc() &&
            typeof window.__keypdfExportCanvasPdf === 'function') {
            console.log(logPrefix, 'canvas document save: generating PDF from canvas layers');
            return await window.__keypdfExportCanvasPdf();
        }
        const nativeSaver = (typeof window !== 'undefined' && window.PdfSaver && typeof window.PdfSaver.saveTextEdits === 'function')
            ? window.PdfSaver
            : null;
        const currentSourceBytes = () => (pdfBytes instanceof Uint8Array && pdfBytes.length)
            ? pdfBytes
            : (window.__pdfFileBytes instanceof Uint8Array && window.__pdfFileBytes.length)
                ? window.__pdfFileBytes
                : (fileBytes instanceof Uint8Array && fileBytes.length)
                    ? fileBytes
                    : null;
        const hasNativeTextEdits = !!(nativeSaver && typeof nativeSaver.hasPendingEdits === 'function' && nativeSaver.hasPendingEdits());
        if (hasNativeTextEdits) {
            const sourceBytes = currentSourceBytes();
            if (!sourceBytes) {
                throw new Error('Native textbox save requires original PDF bytes');
            }
            console.log(logPrefix, 'native PDF save: rebuilding content streams for edited pages');
            return await nativeSaver.saveTextEdits(sourceBytes);
        }
        const existingBytes = currentSourceBytes();
        if (existingBytes) {
            // No native edits and we still hold the source bytes (a freshly
            // imported/loaded document, e.g. a DOCX import). Those bytes are
            // already a valid PDF from the in-house keypdf engine — return them
            // verbatim. (Annotations are merged afterward by the caller via
            // embedUserAnnotationsIntoPdf.)
            console.log(logPrefix, 'no pending native edits; returning current PDF bytes (keypdf engine)');
            return existingBytes;
        }
        throw new Error('Cannot save: no source PDF bytes available to export.');
    }
    async function rebaseViewerAfterManualSave(updatedPDF) {
        const bytes = updatedPDF instanceof Uint8Array ? updatedPDF : new Uint8Array(updatedPDF || 0);
        const name = window.__currentPdfFileName__ || 'edited.pdf';
        if (typeof window.__pdfLoadBytes === 'function') {
            await window.__pdfLoadBytes(bytes, name);
            return;
        }

        window.__pdfFileBytes = bytes;
        fileBytes = bytes;
        fileText = new TextDecoder('latin1').decode(bytes);
        window.__pdfFileText = fileText;
        window.__pdfLinearizationInfo = inspectLinearizationDictionary(fileText, bytes.length || bytes.byteLength || 0);
        await discoverRootAndXrefs(fileText, fileBytes);
        buildUI();
    }
    function clearCommittedEditVisuals() {
        const root = document.getElementById('outputContainer');
        if (!root) return;
        root.querySelectorAll('.txt-edit-wrap, .custom-rebuilt-textbox-layer').forEach((node) => {
            if (node && node.parentNode) node.parentNode.removeChild(node);
        });
        root.querySelectorAll('.custom-textbox-layer[data-hidden="true"]').forEach((node) => {
            node.dataset.hidden = 'false';
            node.style.visibility = 'visible';
        });
    }
    const $saveAsPdfBtn = document.getElementById('saveAsPdfBtn');
    function ensurePdfFileName(value) {
        let name = String(value || '').trim() || 'edited.pdf';
        if (/\.pdf$/i.test(name)) return name;
        const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        const dot = name.lastIndexOf('.');
        // Replace a real final extension, but preserve leading-dot filenames
        // and extensionless names by appending .pdf.
        if (dot > slash + 1) name = name.slice(0, dot);
        return name + '.pdf';
    }
    // Write generated PDF bytes out. Uses the File System Access API for a true
    // Save / Save As (overwrite the chosen file in place) where supported, and
    // falls back to a normal download elsewhere. Returns {ok, cancelled, name, method}.
    async function deliverPdfBytes(bytes, suggestedName, saveAs, forceDownload) {
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        suggestedName = ensurePdfFileName(suggestedName);
        // Embed "no download" mode: when KeyPDF is mounted as a builder inside a
        // host page that wants the bytes (not a browser download), skip the file
        // picker / <a download> entirely and just hand the host the result Blob.
        if (typeof window !== 'undefined' && window.__KEYPDF_EMBED && window.__KEYPDF_EMBED.noDownload) {
            if (saveAs) window.__currentPdfFileName__ = suggestedName;
            notifyPdfSaved(suggestedName, data && data.length, data);
            return { ok: true, name: suggestedName, method: 'headless' };
        }
        // PostScript is now a "Save as type" here rather than a separate menu
        // action: if the chosen/target file is a .ps, write PostScript bytes.
        const psAvailable = typeof window !== 'undefined' && typeof window.__pdfToPostScript === 'function';
        const outBytesFor = async (targetName) => {
            if (psAvailable && /\.ps$/i.test(String(targetName || ''))) {
                const ps = await window.__pdfToPostScript();
                return ps instanceof Uint8Array ? ps : new Uint8Array(ps || 0);
            }
            return data;
        };
        // Edited documents always use the plain download path, never the native
        // File System Access saver: writing an edited (regenerated) PDF back
        // through a reused showSaveFilePicker handle proved unreliable in the
        // field (silent no-op / stale handle), so edits go straight to a fresh
        // download. Unedited re-saves may still use the native picker.
        // Native File System Access saving is DISABLED (Tim, 2026-09-28): every
        // save is a plain browser download. Set window.__KP_NATIVE_SAVE = true
        // to bring the native save picker back.
        if (!forceDownload && typeof window !== 'undefined' && window.__KP_NATIVE_SAVE === true &&
            typeof window.showSaveFilePicker === 'function') {
            try {
                let handle = window.__keypdfSaveFileHandle || null;
                if (saveAs || !handle) {
                    const types = [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }];
                    if (psAvailable) types.push({ description: 'PostScript', accept: { 'application/postscript': ['.ps'] } });
                    handle = await window.showSaveFilePicker({ suggestedName, types });
                    window.__keypdfSaveFileHandle = handle;
                }
                const outData = await outBytesFor(handle.name);
                const writable = await handle.createWritable();
                await writable.write(outData);
                await writable.close();
                if (handle.name) window.__currentPdfFileName__ = handle.name;
                notifyPdfSaved(handle.name || suggestedName, outData && outData.length, outData);
                return { ok: true, name: handle.name || suggestedName, method: 'fs' };
            }
            catch (err) {
                if (err && err.name === 'AbortError') return { ok: false, cancelled: true };
                console.warn('[SavePDF] File System Access unavailable; falling back to download:', err);
            }
        }
        let name = suggestedName;
        if (saveAs) {
            const entered = window.prompt('Save as — file name (end with .ps for PostScript):', suggestedName);
            if (entered === null) return { ok: false, cancelled: true };
            const trimmed = entered.trim();
            // Respect an explicit .ps here so PostScript stays reachable from the
            // download fallback (browsers without the File System Access API).
            name = (psAvailable && /\.ps$/i.test(trimmed)) ? trimmed : ensurePdfFileName(trimmed || suggestedName);
            window.__currentPdfFileName__ = name;
        }
        const outDataFb = await outBytesFor(name);
        const isPsOut = psAvailable && /\.ps$/i.test(name);
        const blob = new Blob([isPsOut ? outDataFb : data], { type: isPsOut ? 'application/postscript' : 'application/pdf' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        // Revoking synchronously can race large downloads in some Chromium
        // builds. Keep the zero-copy Blob URL alive until the browser has taken
        // ownership of the download, then release it during an idle period.
        const savedBytes = isPsOut ? outDataFb : data;
        setTimeout(() => URL.revokeObjectURL(url), savedBytes.length > 256 * 1024 * 1024 ? 30000 : 1000);
        notifyPdfSaved(name, savedBytes && savedBytes.length, savedBytes);
        return { ok: true, name: name, method: 'download' };
    }

    // Create PDF can deliver very large merge results directly, without first
    // loading/reparsing them in the editor and doubling their memory footprint.
    if (typeof window !== 'undefined') window.__pdfDeliverBytes = deliverPdfBytes;

    // Broadcast a successful save so the embed layer can count it (postMessage
    // to the host page) and any in-page listener can react. Fired for BOTH the
    // File System Access and the download paths.
    function notifyPdfSaved(name, size, bytes) {
        try {
            const detail = { name: name || 'document.pdf', size: Number(size) || 0, ts: Date.now() };
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('keypdf:saved', { detail }));
                if (window.parent && window.parent !== window) {
                    // Carry the saved bytes to the host so it can build a Blob
                    // (transferable ArrayBuffer — copied out of the app, no ref
                    // kept). The embed loader turns this into a Blob + object URL.
                    // Copying a gigabyte-scale document merely for an optional
                    // parent-frame notification can crash an otherwise successful
                    // save. Large saves send metadata only; the file itself has
                    // already been delivered by the selected save method.
                    const mayAttachBytes = bytes instanceof Uint8Array && bytes.length && bytes.length <= 256 * 1024 * 1024;
                    const buf = mayAttachBytes
                        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
                        : null;
                    const msg = { source: 'keypdf', type: 'keypdf-saved', detail };
                    if (!mayAttachBytes && bytes instanceof Uint8Array && bytes.length) msg.bytesOmitted = true;
                    if (buf) { msg.bytes = buf; window.parent.postMessage(msg, '*', [buf]); }
                    else window.parent.postMessage(msg, '*');
                }
            }
        } catch (_) { /* best-effort telemetry */ }
    }

    async function runSave(saveAs) {
        if (!$savePdfBtn) return false;
        try {
            if (PDF_SAVE_DISABLED) {
                alert('PDF saving is disabled for now.');
                return false;
            }
            const jsonPageEditor = window.__pdfJsonPageEditor;
            const hasJsonPageModel = !!(jsonPageEditor && typeof jsonPageEditor.hasModel === 'function' && jsonPageEditor.hasModel());
            if (!hasJsonPageModel) {
                // Commit any open legacy textbox so rebuiltOperatorGroups is set before save.
                if (typeof window.__pdfFlushTextboxEditsForSave === 'function') {
                    window.__pdfFlushTextboxEditsForSave();
                } else if (typeof window.__pdfCommitActiveTextbox === 'function') {
                    window.__pdfCommitActiveTextbox();
                } else if (window.editorV2 && typeof window.editorV2.commitTextbox === 'function') {
                    window.editorV2.commitTextbox();
                }
            }
            cancelPendingEditAutosave();
            $savePdfBtn.textContent = 'Saving...';
            $savePdfBtn.disabled = true;
            if ($saveAsPdfBtn) $saveAsPdfBtn.disabled = true;
            let updatedPDF = hasJsonPageModel
                ? await jsonPageEditor.generatePdf()
                : await saveTextEditsToPdf(null, null, '[IsolatedEditor]');
            updatedPDF = await embedUserAnnotationsIntoPdf(updatedPDF);
            updatedPDF = await embedFormFieldsIntoPdf(updatedPDF);
            // Remember whether save actually rebuilt the document. With no edits,
            // saveTextEditsToPdf and the annotation/form passes return the current
            // Uint8Array verbatim; reparsing it after download is unnecessary.
            const viewerBytesBeforeSave = window.__pdfFileBytes;
            // Apply pending encryption (only to the saved file; working copy stays decrypted)
            let downloadPDF = updatedPDF;
            let encryptionApplied = false;
            if (window.__pendingEncryption && window.__qpdfStructure && typeof window.__qpdfStructure.encryptPdf === 'function') {
                const { userPassword, ownerPassword } = window.__pendingEncryption;
                try {
                    downloadPDF = await window.__qpdfStructure.encryptPdf(updatedPDF, userPassword, ownerPassword);
                    encryptionApplied = true;
                } catch (encErr) {
                    console.error('[SavePDF] Encryption failed:', encErr);
                    alert('Warning: encryption failed — saving without encryption.\n' + encErr.message);
                }
            }
            const suggestedName = (window.__keypdfHasCanvasDoc && window.__keypdfHasCanvasDoc() && window.__keypdfCanvasPdfName)
                ? window.__keypdfCanvasPdfName
                : (window.__currentPdfFileName__ || 'edited.pdf');
            // PDF/A (archival) / PDF/UA (accessible) finishing pass — applied to
            // the DOWNLOADED copy only, exactly like encryption. PDF/A forbids
            // encryption, so an encrypted save skips it (encryption wins).
            if ((window.__KEYPDF_PDFA || window.__KEYPDF_PDFUA) && window.__pdfArchival && !encryptionApplied) {
                try {
                    downloadPDF = await window.__pdfArchival.makeArchival(downloadPDF, {
                        // __KEYPDF_PDFA holds the conformance level ('2B'|'2U'|'2A')
                        pdfa: (typeof window.__KEYPDF_PDFA === 'string' && window.__KEYPDF_PDFA)
                            || (window.__KEYPDF_PDFA ? '2B' : false),
                        pdfua: !!window.__KEYPDF_PDFUA,
                        title: String(suggestedName).replace(/\.pdf$/i, ''),
                        lang: 'en-US'
                    });
                    console.log('[SavePDF] archival finishing applied (PDF/A=' +
                        !!window.__KEYPDF_PDFA + ', PDF/UA=' + !!window.__KEYPDF_PDFUA + ')');
                } catch (archErr) {
                    console.error('[SavePDF] archival finishing failed:', archErr);
                    alert('Warning: PDF/A / PDF/UA conversion failed — saving normally.\n' + archErr.message);
                }
            } else if ((window.__KEYPDF_PDFA || window.__KEYPDF_PDFUA) && encryptionApplied) {
                console.warn('[SavePDF] PDF/A / PDF/UA skipped: the standard forbids encryption.');
            }
            // An edited document (JSON page edits, text edits, or any regenerated
            // bytes) must be delivered via download, not the native file picker.
            const wasEdited = hasJsonPageModel
                || (updatedPDF !== viewerBytesBeforeSave)
                || !!window.__pdfHasUnsavedStructuralChanges;
            const delivered = await deliverPdfBytes(downloadPDF, suggestedName, saveAs, wasEdited);
            if (!delivered.ok) {
                // User cancelled the picker/prompt — keep edits and the dirty flag.
                $savePdfBtn.textContent = '💾 Save PDF';
                $savePdfBtn.disabled = false;
                if ($saveAsPdfBtn) $saveAsPdfBtn.disabled = false;
                return false;
            }
            // Delivery succeeded — now it's safe to commit "saved" state.
            // Re-parse the new bytes in FULL, not just swap fileBytes: images are
            // fetched by byte range at render time, so stale xref offsets applied
            // to the new bytes decode to garbage — post-save thumbnails painted
            // the alpha corner decorations opaque black once the bitmap cache
            // evicted (only the byte swap happened here before; the parse state
            // kept describing the pre-save file).
            if (updatedPDF === viewerBytesBeforeSave) {
                // The viewer already describes these exact bytes. This is crucial
                // for very large documents: the old refresh path decoded the full
                // PDF to a JS string after it had already been saved.
                window.__pdfFileBytes = updatedPDF;
                fileBytes = updatedPDF;
            } else if (typeof window.__pdfApplyUpdatedPdfBytes === 'function') {
                await window.__pdfApplyUpdatedPdfBytes(updatedPDF);
            } else {
                window.__pdfFileBytes = updatedPDF;
                fileBytes = updatedPDF;
            }
            if (typeof window.__pdfInvalidateThumbnails === 'function') {
                window.__pdfInvalidateThumbnails();
            }
            if (hasJsonPageModel && typeof jsonPageEditor.acceptSavedPdf === 'function') {
                jsonPageEditor.acceptSavedPdf(updatedPDF);
            }
            if (encryptionApplied) {
                window.__pendingEncryption = null;
                document.querySelectorAll('[data-pdf-action="encrypt-pdf"]').forEach(el => {
                    el.classList.remove('active');
                    el.title = 'Encrypt PDF';
                });
            }
            window.__pdfHasUnsavedStructuralChanges = false;
            console.log('[SavePDF] Saved (' + delivered.method + ') as ' + delivered.name);
            if (delivered.method === 'download') {
                alert('PDF saved! Check your downloads.');
            }
            $savePdfBtn.textContent = '💾 Save PDF';
            if (window.__PDF_EDIT_MODE_ENABLED !== true) {
                $savePdfBtn.style.display = 'none';
            }
            $savePdfBtn.disabled = false;
            if ($saveAsPdfBtn) $saveAsPdfBtn.disabled = false;
            return true;
        }
        catch (error) {
            console.error('Error saving PDF:', error);
            alert('Error saving PDF: ' + error.message);
            $savePdfBtn.textContent = '💾 Save PDF';
            $savePdfBtn.disabled = false;
            if ($saveAsPdfBtn) $saveAsPdfBtn.disabled = false;
            return false;
        }
    }
    // Awaitable save for flows that need to know it succeeded (e.g. the
    // save-before-opening-a-new-PDF dialog). Resolves false on cancel/error.
    window.__pdfRunSave = runSave;

    // HEADLESS export: produce the current PDF (edits + annotations + form
    // fields applied) as bytes WITHOUT any download / file picker. Used by the
    // embed to hand the host site a Blob instead of triggering a browser
    // download ("give my page the result, don't save a file").
    window.__pdfExportBytes = async function () {
        const jsonPageEditor = window.__pdfJsonPageEditor;
        const hasJsonPageModel = !!(jsonPageEditor && typeof jsonPageEditor.hasModel === 'function' && jsonPageEditor.hasModel());
        if (!hasJsonPageModel) {
            if (typeof window.__pdfFlushTextboxEditsForSave === 'function') window.__pdfFlushTextboxEditsForSave();
            else if (typeof window.__pdfCommitActiveTextbox === 'function') window.__pdfCommitActiveTextbox();
        }
        let out = hasJsonPageModel
            ? await jsonPageEditor.generatePdf()
            : await saveTextEditsToPdf(null, null, '[EmbedExport]');
        out = await embedUserAnnotationsIntoPdf(out);
        out = await embedFormFieldsIntoPdf(out);
        if (window.__pendingEncryption && window.__qpdfStructure && typeof window.__qpdfStructure.encryptPdf === 'function') {
            try {
                const { userPassword, ownerPassword } = window.__pendingEncryption;
                out = await window.__qpdfStructure.encryptPdf(out, userPassword, ownerPassword);
            } catch (e) { console.error('[EmbedExport] encryption failed:', e); }
        }
        return out instanceof Uint8Array ? out : new Uint8Array(out || 0);
    };

    if ($savePdfBtn) {
        $savePdfBtn.addEventListener('click', () => runSave(false));
    }
    if ($saveAsPdfBtn) {
        $saveAsPdfBtn.addEventListener('click', () => runSave(true));
    }
    if ($rebuildPageBtn) {
        $rebuildPageBtn.addEventListener('click', () => {
            if ($savePdfBtn) $savePdfBtn.click();
        });
    }
    if ($cancelEditBtn) {
        $cancelEditBtn.style.display = 'none';
        $cancelEditBtn.disabled = true;
    }
    if ($undoBtn)
        $undoBtn.style.display = 'none';
    if ($redoBtn)
        $redoBtn.style.display = 'none';
    if ($pdfMakerBtn) {
        $pdfMakerBtn.addEventListener('click', () => {
            window.location.href = 'maker.html';
        });
    }
    document.getElementById('out').addEventListener('click', async (e) => {
        const anchor = e.target.closest('a.ref');
        if (anchor && anchor.dataset.obj) {
            // #out lives only in the debug drawer; inspect refs without clobbering
            // the continuous-scroll viewer in #outputContainer.
            await show(anchor.dataset.obj, { inspectOnly: true });
        }
    });
    document.addEventListener('click', async (e) => {
        var _a, _b;
        const btn = (_b = (_a = e.target).closest) === null || _b === void 0 ? void 0 : _b.call(_a, '[data-font-preview]');
        if (!btn)
            return;
        const fontKey = btn.getAttribute('data-font-preview');
        if (!fontKey)
            return;
        const data = fontCache.get(fontKey);
        if (!data) {
            alert(`Font "${fontKey}" is not cached or lacks an embedded stream.`);
            return;
        }
        await fontPreview.open(fontKey, data);
    });
    let swipeStartX = 0;
    let swipeStartY = 0;
    let swipeTracking = false;
    document.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) {
            swipeTracking = false;
            return;
        }
        swipeTracking = true;
        swipeStartX = e.touches[0].clientX;
        swipeStartY = e.touches[0].clientY;
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
        if (!swipeTracking || e.changedTouches.length !== 1)
            return;
        swipeTracking = false;
        const dx = e.changedTouches[0].clientX - swipeStartX;
        const dy = e.changedTouches[0].clientY - swipeStartY;
        if (dx > 80 && Math.abs(dy) < 60) {
            goBackOneView();
        }
    }, { passive: true });
    window.addEventListener('popstate', (e) => {
        // Only respond if history was pushed by this viewer
        if (e.state && e.state.__pdf_view_nav) {
            goBackOneView(true);
        }
    });
    function getPageKey(page) {
        return `${page.num} ${page.gen}`;
    }
    function refreshPageControls(selectedKey = '') {
        const nextSelectedKey = selectedKey || ($pages && $pages.value ? $pages.value : '');
        if (pages.length) {
            $pages.disabled = false;
            if ($pages.tagName === 'INPUT') {
                $pages.setAttribute('min', '1');
                $pages.setAttribute('max', String(pages.length));
                const selectedIndex = pages.findIndex((p) => getPageKey(p) === nextSelectedKey);
                $pages.value = String((selectedIndex >= 0 ? selectedIndex : 0) + 1);
            }
            else {
                $pages.innerHTML = '';
                pages.forEach((p, i) => {
                    const opt = document.createElement('option');
                    opt.value = getPageKey(p);
                    opt.textContent = `Page ${i + 1}`;
                    $pages.appendChild(opt);
                });
                const selectedExists = nextSelectedKey && Array.from($pages.options).some(opt => opt.value === nextSelectedKey);
                $pages.value = selectedExists ? nextSelectedKey : getPageKey(pages[0]);
            }
        }
        else {
            $pages.disabled = true;
            if ($pages.tagName === 'INPUT') {
                $pages.value = '';
                $pages.removeAttribute('max');
            }
        }
        syncPageJumpUi();
        if ($rootBtn)
            $rootBtn.disabled = !rootKey;
        if ($attachmentsBtn)
            $attachmentsBtn.disabled = !rootKey;
        const $editModeBtn = document.getElementById('editModeBtn');
        if ($editModeBtn) {
            $editModeBtn.style.display = 'none';
            $editModeBtn.disabled = true;
        }
        // Enable annotations & forms button when PDF is loaded
        const $toggleAnnotationsBtn = document.getElementById('toggleAnnotationsBtn');
        if ($toggleAnnotationsBtn) {
            $toggleAnnotationsBtn.disabled = pages.length === 0;
        }
    }
    function buildUI() {
        (async () => {
            const uiProfile = typeof window !== 'undefined'
                ? (window.__pdfUiProfile = { startedAt: performance.now() })
                : null;
            if (pages.length > 0) {
                const firstPageKey = getPageKey(pages[0]);
                // Populate the debug "Root / Output" panel first so it doesn't
                // sit on "Parsing…". show() also wipes #outputContainer for
                // non-page objects, so we must run it BEFORE showContinuousPages
                // (which then repopulates #outputContainer with the page stack).
                // Continuous-scroll mode (Acrobat-style): render all pages stacked vertically.
                window.__continuousMode = true;
                const continuousStarted = performance.now();
                await showContinuousPages();
                refreshPageControls();
                if (uiProfile) uiProfile.continuousThroughFirstPageMs = performance.now() - continuousStarted;
                setPageControlToId(firstPageKey);
                syncPageJumpUi();
                // The object inspector is secondary UI. Populate it only after
                // the visible document has had first-paint priority.
                if (rootKey && objects.has(rootKey)) {
                    setTimeout(() => {
                        show(rootKey, { skipHistory: true, inspectOnly: true }).catch(() => {});
                    }, 0);
                }
            }
            else if (rootKey && objects.has(rootKey)) {
                refreshPageControls();
                await show(rootKey);
            }
            else if (rootKey) {
                refreshPageControls();
                $out.textContent = `Root object ${rootKey} was identified, but its content was not found. The PDF might be corrupted or unsupported.`;
            }
            else {
                refreshPageControls();
                $out.textContent = 'No /Page or /Root object could be found. The PDF may be encrypted or corrupted.';
            }
        })();
    }
    // Auto-save helper for fullscreen/page switching
    let isSaving = false;
    function getLegacyModifiedSegments(editor) {
        if (!editor || typeof editor.getModifiedSegments !== 'function') {
            return [];
        }
        const modified = editor.getModifiedSegments();
        return Array.isArray(modified) ? modified : [];
    }
    function richLineSaveSignature(line) {
        if (!line || !Array.isArray(line.rebuiltOperatorGroups) || !line.rebuiltOperatorGroups.length) return '';
        return JSON.stringify({
            id: line.id || '',
            text: line.rebuiltText != null ? line.rebuiltText : line.text,
            align: line.__pdfTextAlign || '',
            fitWidth: Number(line.__pdfFitWidth) || 0,
            lineHeight: Number(line.__pdfLineHeightMultiplier) || 0,
            ops: line.rebuiltOperatorGroups
        });
    }
    function collectRichPendingEditLines() {
        const root = document.getElementById('outputContainer');
        if (!root || !root.querySelectorAll) return [];
        const pending = [];
        root.querySelectorAll('.pdf-page').forEach((pageDiv) => {
            const lines = Array.isArray(pageDiv.__pdfTextLines) ? pageDiv.__pdfTextLines : [];
            for (const line of lines) {
                const sig = richLineSaveSignature(line);
                if (sig && line.__pdfLastAutosavedSignature !== sig) {
                    pending.push(line);
                }
            }
        });
        return pending;
    }
    function markRichPendingEditLinesSaved(lines) {
        for (const line of Array.isArray(lines) ? lines : []) {
            const sig = richLineSaveSignature(line);
            if (sig) line.__pdfLastAutosavedSignature = sig;
        }
    }
    let editAutosaveTimer = 0;
    function cancelPendingEditAutosave() {
        if (editAutosaveTimer) {
            clearTimeout(editAutosaveTimer);
            editAutosaveTimer = 0;
        }
    }
    window.__pdfScheduleEditAutosave = function(reason = 'edit') {
        if (window.__PDF_EDIT_MODE_ENABLED !== true) return;
        cancelPendingEditAutosave();
        window.__pdfHasUnsavedStructuralChanges = true;
        const saveBtn = document.getElementById('savePdfBtn');
        if (saveBtn && window.__PDF_EDIT_MODE_ENABLED === true) {
            saveBtn.style.display = 'inline-flex';
            saveBtn.disabled = false;
        }
        console.log('[AutoSave] deferred until Save:', reason);
    };
    window.__pdfAutoSaveEditsIfNeeded = (...args) => autoSaveEditsIfNeeded(...args);
    // Swap in regenerated PDF bytes and re-parse the document structure so
    // subsequent page renders reflect the new content. Used when leaving the
    // JSON page editor: without the re-parse the viewer would re-render the
    // OLD page content from the stale xref/object cache.
    window.__pdfApplyUpdatedPdfBytes = async (updatedPDF) => {
        if (!(updatedPDF instanceof Uint8Array) || !updatedPDF.length) return false;
        // loadPdfFile has a byte-oriented large-document path and releases its
        // optional text cache after discovery. Reuse it instead of materializing
        // a 2-byte-per-character whole-file string here.
        if (updatedPDF.length > 32 * 1024 * 1024 && typeof window.__pdfLoadBytes === 'function') {
            await window.__pdfLoadBytes(updatedPDF, window.__currentPdfFileName__ || 'edited.pdf');
            return true;
        }
        window.__pdfFileBytes = updatedPDF;
        fileBytes = updatedPDF;
        fileText = new TextDecoder('latin1').decode(updatedPDF);
        window.__pdfFileText = fileText;
        // The qpdf fast path in discoverRootAndXrefs only rebuilds the page
        // ORDER — extracted objects (with their _pageContentCache) survive and
        // renders keep painting the pre-edit content. Drop them so every
        // object re-extracts from the new bytes.
        objects.clear();
        xrefEntries.clear();
        await discoverRootAndXrefs(fileText, fileBytes);
        // The document bytes changed (edit apply, page reorder via organizer,
        // redaction …) — refresh thumbnails so the rail reflects the new content.
        if (typeof window.__pdfInvalidateThumbnails === 'function') window.__pdfInvalidateThumbnails();
        return true;
    };
    async function autoSaveEditsIfNeeded(showFeedback = false) {
        if (PDF_SAVE_DISABLED) {
            if (showFeedback) {
                const feedbackElement = document.createElement('div');
                feedbackElement.style.cssText = 'position:fixed;top:10px;right:10px;background:#607D8B;color:white;padding:12px 20px;border-radius:4px;box-shadow:0 2px 8px rgba(0,0,0,0.2);z-index:10000;font-family:system-ui;font-size:14px;';
                feedbackElement.textContent = 'PDF saving disabled';
                document.body.appendChild(feedbackElement);
                setTimeout(() => feedbackElement.remove(), 2000);
            }
            return { saved: false, reason: 'saving_disabled' };
        }
        // Guard: Prevent concurrent saves
        if (isSaving) {
            console.warn('[AutoSave] Save already in progress, skipping');
            return { saved: false, reason: 'already_saving' };
        }

        if (typeof window.__pdfFlushTextboxEditsForSave === 'function') {
            try { window.__pdfFlushTextboxEditsForSave(); } catch (err) { console.warn('[AutoSave] textbox flush failed:', err); }
        } else if (typeof window.__pdfCommitActiveTextbox === 'function') {
            try { window.__pdfCommitActiveTextbox(); } catch (err) { console.warn('[AutoSave] textbox commit failed:', err); }
        }
        cancelPendingEditAutosave();
        const modified = (window.textEditor && window.textEditor.isEditMode)
            ? getLegacyModifiedSegments(window.textEditor)
            : [];
        const richPending = collectRichPendingEditLines();
        const { annotations, formFields } = getAnnotationAndFormSaveData();
        if (richPending.length === 0 && annotations.length === 0 && formFields.length === 0 && window.__useRichTextboxEditor === true) {
            return { saved: false, reason: modified.length ? 'stale_legacy_segments' : 'no_changes' };
        }
        if (modified.length === 0 && richPending.length === 0 && annotations.length === 0 && formFields.length === 0) {
            return { saved: false, reason: 'no_changes' };
        }

        // Optional UI feedback
        let feedbackElement = null;
        if (showFeedback) {
            feedbackElement = document.createElement('div');
            feedbackElement.style.cssText = 'position:fixed;top:10px;right:10px;background:#2196F3;color:white;padding:12px 20px;border-radius:4px;box-shadow:0 2px 8px rgba(0,0,0,0.2);z-index:10000;font-family:system-ui;font-size:14px;';
            feedbackElement.textContent = 'Saving edits...';
            document.body.appendChild(feedbackElement);
        }

        isSaving = true;
        try {
            let updatedPDF = await saveTextEditsToPdf(null, null, '[AutoSave]');
            updatedPDF = await embedUserAnnotationsIntoPdf(updatedPDF);
            updatedPDF = await embedFormFieldsIntoPdf(updatedPDF);

            // CRITICAL: Update in-memory PDF data
            window.__pdfFileBytes = updatedPDF;
            fileBytes = updatedPDF;
            fileText = new TextDecoder('latin1').decode(updatedPDF);
            if (typeof window !== 'undefined') {
                window.__pdfFileText = fileText;
                window.__pdfLinearizationInfo = inspectLinearizationDictionary(fileText, updatedPDF.length || updatedPDF.byteLength || 0);
            }

            // Re-parse PDF structure with new data
            await discoverRootAndXrefs(fileText, fileBytes);
            // Auto-saved edits changed the bytes — refresh the thumbnail rail.
            if (typeof window.__pdfInvalidateThumbnails === 'function') window.__pdfInvalidateThumbnails();
            markRichPendingEditLinesSaved(richPending);

            // Disable text edit mode only when a text editor exists.
            if (window.__PDF_EDIT_MODE_ENABLED !== true && window.textEditor && typeof window.textEditor.disableEditMode === 'function') {
                window.textEditor.disableEditMode();
                window.__pdfDisableTextMerge = false;
                if (typeof window.__pdfSetAnnotationEditMode === 'function') {
                    window.__pdfSetAnnotationEditMode(false);
                }
            }

            const $editModeBtn = document.getElementById('editModeBtn');
            const $savePdfBtn = document.getElementById('savePdfBtn');
            const $cancelEditBtn = document.getElementById('cancelEditBtn');
            const $undoBtn = document.getElementById('undoBtn');
            const $redoBtn = document.getElementById('redoBtn');

            if ($editModeBtn) {
                $editModeBtn.style.display = 'none';
                $editModeBtn.disabled = true;
            }
            if ($savePdfBtn && window.__PDF_EDIT_MODE_ENABLED !== true) $savePdfBtn.style.display = 'none';
            if ($cancelEditBtn) $cancelEditBtn.style.display = 'none';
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

            // Update feedback
            if (feedbackElement) {
                feedbackElement.textContent = 'Edits saved ✓';
                feedbackElement.style.background = '#4CAF50';
                setTimeout(() => feedbackElement.remove(), 2000);
            }

            const savedCount = modified.length + richPending.length + annotations.length + formFields.length;
            console.log('[AutoSave] Success:', modified.length, 'legacy segments,', richPending.length, 'rich lines,', annotations.length, 'annotations,', formFields.length, 'form fields saved');
            return { saved: true, segmentCount: savedCount };

        } catch (error) {
            console.error('[AutoSave] Failed:', error);

            if (feedbackElement) {
                feedbackElement.textContent = 'Save failed!';
                feedbackElement.style.background = '#f44336';
                setTimeout(() => feedbackElement.remove(), 3000);
            }

            return { saved: false, reason: 'error', error: error.message };
        } finally {
            isSaving = false;
        }
    }

    // Full screen mode state
    let isFullscreen = false;
    let __preFullscreenZoom;
    let renderedPages = new Set();
    let continuousObserver = null;
    let continuousScrollCleanup = null;
    const continuousRenderQueue = [];
    const continuousQueuedPages = new Set();
    let activeContinuousRenders = 0;
    let continuousModeToken = 0;
    let continuousPruneTimer = 0;
    let continuousPruneIdleId = 0;
    let continuousBudgetPruneTimer = 0;
    let continuousScrollActiveUntil = 0;
    let continuousRenderPausedUntil = 0;
    let continuousScrollIdleTimer = 0;
    function getContinuousRenderLimits() {
        const cfg = (typeof window !== 'undefined' && window.__PDF_CONTINUOUS_RENDER_LIMITS__) || {};
        const editModeActive = typeof window !== 'undefined' && window.__PDF_EDIT_MODE_ENABLED === true;
        const deviceMemory = (typeof navigator !== 'undefined' && Number(navigator.deviceMemory)) || 4;
        const lowMemory = deviceMemory > 0 && deviceMemory <= 4;
        const cores = (typeof navigator !== 'undefined' && Number(navigator.hardwareConcurrency)) || 4;
        const pageCount = Array.isArray(pages) ? pages.length : 0;
        const smallDocument = pageCount > 0 && pageCount <= 40 && !lowMemory;
        // A low page count does not imply cheap pages. Prepress test suites and
        // artwork PDFs can pack many megabytes of images, forms, shadings, and
        // transparency into each page. Treat those as resource-heavy so opening
        // the document is not held hostage by eager rendering of every page.
        const sourceByteLength = (fileBytes instanceof Uint8Array)
            ? fileBytes.byteLength
            : ((typeof window !== 'undefined' && window.__pdfFileBytes instanceof Uint8Array)
                ? window.__pdfFileBytes.byteLength
                : 0);
        const bytesPerPage = pageCount > 0 ? sourceByteLength / pageCount : 0;
        const resourceHeavySmallDocument = smallDocument && (
            sourceByteLength >= 8 * 1024 * 1024 ||
            bytesPerPage >= 768 * 1024
        );
        if (typeof window !== 'undefined') {
            window.__pdfResourceHeavyShortDoc = resourceHeavySmallDocument;
        }
        const longDocument = pageCount >= 120;
        // Long documents keep one foreground worker so page painting cannot
        // consume multiple main-thread slices and slow native keyboard scroll.
        // The worker itself remains cooperative and continues during scrolling;
        // nearest-page prioritization keeps the viewport supplied.
        const concurrentDefault = resourceHeavySmallDocument
            ? 1
            : smallDocument
            ? Math.max(3, Math.min(4, Math.floor(cores / 2) || 3))
            : (longDocument
                ? 1
                : (lowMemory ? 2 : Math.max(2, Math.min(4, Math.floor(cores / 2) || 3))));
        if (editModeActive) {
            return {
                maxConcurrent: 1,
                maxRetainedPages: Math.max(1, Math.min(5, Number(cfg.maxRetainedPages) || (longDocument ? 2 : 3))),
                maxCanvasBytes: Math.max(48 * 1024 * 1024, Number(cfg.maxCanvasBytes) || (longDocument ? 96 : 192) * 1024 * 1024),
                rootMarginPx: Math.max(250, Math.min(2500, Number(cfg.rootMarginPx) || (longDocument ? 450 : 900))),
                renderWindowPx: Math.max(450, Math.min(3200, Number(cfg.renderWindowPx) || (longDocument ? 900 : 1600))),
                initialPages: 1,
                prefetchNeighbors: 0,
                deferBackgroundUntilScroll: false
            };
        }
        return {
            maxConcurrent: Math.max(1, Math.min(6, Number(cfg.maxConcurrent) || concurrentDefault)),
            // longDocument floor raised 4 -> 6 so the ±2 neighbour pre-render
            // (current page + 2 above + 2 below = 5 live pages) isn't pruned
            // right back out. ~4.3MB per letter page at 1.5x -> ~26MB, well
            // inside the canvas byte budget below.
            maxRetainedPages: Math.max(1, Math.min(64, Number(cfg.maxRetainedPages) || (smallDocument ? pageCount : (longDocument ? 10 : (lowMemory ? 10 : 18))))),
            maxCanvasBytes: Math.max(48 * 1024 * 1024, Number(cfg.maxCanvasBytes) || (smallDocument ? 512 : (longDocument ? 128 : (lowMemory ? 192 : 384))) * 1024 * 1024),
            rootMarginPx: Math.max(0, Math.min(12000, Number(cfg.rootMarginPx) || (resourceHeavySmallDocument ? 0 : (smallDocument ? 6500 : (longDocument ? 1400 : (lowMemory ? 1800 : 3500)))))),
            renderWindowPx: Math.max(400, Math.min(16000, Number(cfg.renderWindowPx) || (resourceHeavySmallDocument ? 400 : (smallDocument ? 9000 : (longDocument ? 1400 : (lowMemory ? 2400 : 4500)))))),
            initialPages: Math.max(1, Math.min(12, Number(cfg.initialPages) || (resourceHeavySmallDocument ? 1 : (smallDocument ? Math.min(6, pageCount) : (longDocument ? 3 : 2))))),
            prefetchNeighbors: Math.max(0, Math.min(4, Number.isFinite(Number(cfg.prefetchNeighbors))
                ? Number(cfg.prefetchNeighbors)
                : (resourceHeavySmallDocument ? 0 : 2))),
            deferBackgroundUntilScroll: resourceHeavySmallDocument
        };
    }
    function estimateCanvasBytes(node) {
        if (!node || !node.querySelectorAll)
            return 0;
        let total = 0;
        for (const canvas of node.querySelectorAll('canvas')) {
            total += Math.max(0, (canvas.width || 0) * (canvas.height || 0) * 4);
        }
        return total;
    }
    function distanceFromViewport(pageDiv, wrapper) {
        if (!pageDiv || !wrapper || !pageDiv.getBoundingClientRect || !wrapper.getBoundingClientRect)
            return Infinity;
        const rect = pageDiv.getBoundingClientRect();
        const root = wrapper.getBoundingClientRect();
        return distanceFromViewportRect(rect, root);
    }
    function distanceFromViewportRect(rect, root) {
        if (!rect || !root)
            return Infinity;
        if (rect.bottom < root.top)
            return root.top - rect.bottom;
        if (rect.top > root.bottom)
            return rect.top - root.bottom;
        return 0;
    }
    function isPageWithinRenderWindow(pageDiv) {
        const wrapper = document.getElementById('viewportWrapper');
        const limits = getContinuousRenderLimits();
        return distanceFromViewport(pageDiv, wrapper) <= limits.renderWindowPx;
    }
    function isEditableContinuousPage(pageDiv) {
        return !!(pageDiv && (pageDiv.classList.contains('json-page-host') || pageDiv.querySelector('.json-edit-page') || pageDiv.querySelector('.is-editing') || pageDiv.querySelector('.txt-edit-wrap[data-committed-hitbox]')));
    }
    function setPagePlaceholder(pageDiv, text = 'Page unloaded') {
        if (!pageDiv)
            return;
        const w = pageDiv.style.width || (pageDiv.offsetWidth ? `${pageDiv.offsetWidth}px` : '');
        const h = pageDiv.style.height || (pageDiv.offsetHeight ? `${pageDiv.offsetHeight}px` : '');
        if (w)
            pageDiv.style.width = w;
        if (h) {
            pageDiv.style.height = h;
            pageDiv.style.minHeight = h;
        }
        pageDiv.innerHTML = `<div style="padding: 20px; text-align: center; color: #777;">${text}</div>`;
        pageDiv.dataset.renderState = 'placeholder';
    }
    // Preview placeholder: instead of a blank "Page unloaded" box the page keeps
    // a downscaled IMAGE of itself (or a cached thumbnail) until the real render
    // lands — pdf.js-style perceived speed: the user never scrolls into stark
    // white pages. `sourceCanvas` (when provided, e.g. at unload) is copied
    // SYNCHRONOUSLY so there is no flash; otherwise the thumb blob cache is
    // tried async and we fall back to the old text placeholder on miss.
    function setPagePreviewPlaceholder(pageDiv, sourceCanvas) {
        if (!pageDiv) return;
        const w = pageDiv.style.width || (pageDiv.offsetWidth ? `${pageDiv.offsetWidth}px` : '');
        const h = pageDiv.style.height || (pageDiv.offsetHeight ? `${pageDiv.offsetHeight}px` : '');
        if (w) pageDiv.style.width = w;
        if (h) { pageDiv.style.height = h; pageDiv.style.minHeight = h; }
        const preview = document.createElement('canvas');
        preview.className = 'pdf-preview-placeholder';
        preview.style.cssText = 'display:block;width:100%;height:100%;background:#fff;';
        let havePixels = false;
        if (sourceCanvas && sourceCanvas.width > 1 && sourceCanvas.height > 1) {
            // Downscale the page we're about to release (~600px wide keeps the
            // preview legible at a fraction of the memory).
            const scale = Math.min(1, 600 / sourceCanvas.width);
            preview.width = Math.max(1, Math.round(sourceCanvas.width * scale));
            preview.height = Math.max(1, Math.round(sourceCanvas.height * scale));
            const c2 = preview.getContext('2d');
            if (c2) {
                c2.imageSmoothingEnabled = true;
                c2.drawImage(sourceCanvas, 0, 0, preview.width, preview.height);
                havePixels = true;
            }
        }
        pageDiv.innerHTML = '';
        pageDiv.appendChild(preview);
        pageDiv.dataset.renderState = 'placeholder';
        if (!havePixels) {
            const pageNum = (parseInt(pageDiv.dataset.pageIndex, 10) || 0) + 1;
            if (typeof window.__pdfThumbCacheDraw === 'function') {
                window.__pdfThumbCacheDraw(pageNum, preview).then((ok) => {
                    if (!ok && pageDiv.dataset.renderState === 'placeholder' && preview.isConnected) {
                        setPagePlaceholder(pageDiv, 'Loading page…');
                    }
                }).catch(() => {});
            } else {
                setPagePlaceholder(pageDiv, 'Loading page…');
            }
        }
    }
    // Deferred unload snapshots: the sync downscale in setPagePreviewPlaceholder
    // costs 10-40ms per page — fine one at a time, but a fast fling evicts a
    // dozen pages in a burst and those downscales WERE the scroll jank. While
    // scrolling, stash the released canvas and draw the preview on idle.
    const __pendingUnloadSnapshots = [];
    let __unloadSnapshotTimer = 0;
    function __drainUnloadSnapshots() {
        __unloadSnapshotTimer = 0;
        const busyUntil = (typeof window !== 'undefined' && Number(window.__pdfScrollBusyUntil)) || 0;
        if (busyUntil && nowMs() < busyUntil + 120) {
            __unloadSnapshotTimer = setTimeout(__drainUnloadSnapshots, 180);
            return;
        }
        const item = __pendingUnloadSnapshots.shift();
        if (item && item.pageDiv && item.pageDiv.isConnected && item.pageDiv.dataset.renderState === 'placeholder') {
            try { setPagePreviewPlaceholder(item.pageDiv, item.sourceCanvas); } catch (_) {}
        }
        if (__pendingUnloadSnapshots.length) __unloadSnapshotTimer = setTimeout(__drainUnloadSnapshots, 40);
    }
    function unloadContinuousPage(pageDiv) {
        if (!pageDiv || pageDiv.dataset.renderState !== 'rendered')
            return;
        if (isEditableContinuousPage(pageDiv))
            return;
        const pageKey = pageDiv.dataset.pageKey;
        renderedPages.delete(pageKey);
        const releasedCanvas = pageDiv.querySelector('canvas.pdf-main-canvas') || pageDiv.querySelector('canvas:not(.pdf-preview-placeholder)');
        const busyUntil = (typeof window !== 'undefined' && Number(window.__pdfScrollBusyUntil)) || 0;
        if (busyUntil && nowMs() < busyUntil + 120 && releasedCanvas) {
            // Scroll-busy: cheap wipe now (keeps the canvas alive via closure),
            // pixel snapshot on idle.
            setPagePreviewPlaceholder(pageDiv, null);
            __pendingUnloadSnapshots.push({ pageDiv, sourceCanvas: releasedCanvas });
            if (!__unloadSnapshotTimer) __unloadSnapshotTimer = setTimeout(__drainUnloadSnapshots, 180);
        } else {
            setPagePreviewPlaceholder(pageDiv, releasedCanvas);
        }
        if (typeof window !== 'undefined' && window.__PDF_DROP_COLD_PAGE_STREAMS === true) {
            try {
                const shared = window.__pdfShared;
                if (shared && shared.objects && pageKey && shared.objects.has(pageKey)) {
                    const pageObj = shared.objects.get(pageKey);
                    if (pageObj) {
                        pageObj._pageContentCache = null;
                        const dictText = (pageObj.dict || '') + ' ' + (pageObj.raw || '');
                        const contentsRefs = dictText.match(/\/Contents\s*(?:(\d+)\s+(\d+)\s+R|\[([\s\S]*?)\])/);
                        if (contentsRefs) {
                            const refKeys = [];
                            if (contentsRefs[1] && contentsRefs[2]) refKeys.push(`${contentsRefs[1]} ${contentsRefs[2]}`);
                            if (contentsRefs[3]) {
                                const inner = contentsRefs[3].match(/(\d+)\s+(\d+)\s+R/g) || [];
                                for (const r of inner) {
                                    const m2 = r.match(/(\d+)\s+(\d+)\s+R/);
                                    if (m2) refKeys.push(`${m2[1]} ${m2[2]}`);
                                }
                            }
                            for (const rk of refKeys) {
                                const so = shared.objects.get(rk);
                                if (so && so._decodedBytes) {
                                    so._decodedBytes = null;
                                    so.processed = false;
                                    if (typeof so.decoded === 'string' && so.decoded.length > 4096) so.decoded = '';
                                }
                            }
                        }
                    }
                }
            } catch (_) { /* non-fatal */ }
        }
    }
    // Exposed so enterImpl() can release off-page canvases before building the edit model.
    window.__kpUnloadContinuousPage = unloadContinuousPage;
    window.__kpIsPageWithinRenderWindow = isPageWithinRenderWindow;
    function dropStaleContinuousRenderQueue(limits = getContinuousRenderLimits()) {
        const wrapper = document.getElementById('viewportWrapper');
        const rootRect = wrapper && wrapper.getBoundingClientRect ? wrapper.getBoundingClientRect() : null;
        if (!rootRect)
            return;
        for (let i = 0; i < continuousRenderQueue.length; i++) {
            const item = continuousRenderQueue[i];
            if (!item || !item.pageDiv || !item.pageDiv.isConnected || item.token !== continuousModeToken) {
                continuousRenderQueue.splice(i, 1);
                i--;
                item === null || item === void 0 ? void 0 : item.resolve(false);
                continue;
            }
            const pageKey = item.pageDiv.dataset ? item.pageDiv.dataset.pageKey : '';
            if (renderedPages.has(pageKey)) {
                continuousRenderQueue.splice(i, 1);
                i--;
                continuousQueuedPages.delete(pageKey);
                item.resolve(false);
                continue;
            }
            const rect = item.pageDiv.getBoundingClientRect ? item.pageDiv.getBoundingClientRect() : null;
            if (distanceFromViewportRect(rect, rootRect) > limits.renderWindowPx) {
                continuousRenderQueue.splice(i, 1);
                i--;
                continuousQueuedPages.delete(pageKey);
                item.resolve(false);
            }
        }
    }
    function pruneContinuousPages(excludePageKey = '') {
        const container = document.getElementById('outputContainer');
        const wrapper = document.getElementById('viewportWrapper');
        if (!container || !wrapper)
            return;
        const limits = getContinuousRenderLimits();
        const rendered = Array.from(container.querySelectorAll('.pdf-page[data-render-state="rendered"]'))
            .filter(el => el.dataset.pageKey !== excludePageKey)
            .map(el => ({ el, distance: distanceFromViewport(el, wrapper), bytes: estimateCanvasBytes(el) }))
            .sort((a, b) => b.distance - a.distance);
        let retained = rendered.length + (excludePageKey ? 1 : 0);
        // Only rendered pages count against this budget. Scanning every canvas
        // below the document container also walks preview placeholders for a
        // 1,000+ page file and turns routine pruning into a long main-thread
        // task. We already measured every retained page above.
        let bytes = rendered.reduce((sum, item) => sum + item.bytes, 0);
        for (const item of rendered) {
            if (retained <= limits.maxRetainedPages && bytes <= limits.maxCanvasBytes)
                break;
            if (item.distance < limits.renderWindowPx)
                continue;
            unloadContinuousPage(item.el);
            retained--;
            bytes -= item.bytes;
        }
    }
    function scheduleContinuousPrune(excludePageKey = '', delay = 900) {
        if (continuousPruneTimer)
            clearTimeout(continuousPruneTimer);
        if (continuousPruneIdleId && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
            try { window.cancelIdleCallback(continuousPruneIdleId); } catch (_) { }
            continuousPruneIdleId = 0;
        }
        continuousPruneTimer = setTimeout(() => {
            continuousPruneTimer = 0;
            const run = () => {
                continuousPruneIdleId = 0;
                pruneContinuousPages(excludePageKey);
            };
            if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
                continuousPruneIdleId = window.requestIdleCallback(run, { timeout: 2000 });
            }
            else {
                setTimeout(run, 0);
            }
        }, Math.max(0, Number(delay) || 0));
    }
    function cancelContinuousPrune() {
        if (continuousPruneTimer) {
            clearTimeout(continuousPruneTimer);
            continuousPruneTimer = 0;
        }
        if (continuousPruneIdleId && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
            try { window.cancelIdleCallback(continuousPruneIdleId); } catch (_) { }
            continuousPruneIdleId = 0;
        }
    }
    function nowMs() {
        return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    }
    function continuousScrollRemainingMs() {
        return Math.max(0, continuousScrollActiveUntil - nowMs());
    }
    function continuousRenderPauseRemainingMs() {
        return Math.max(0, continuousRenderPausedUntil - nowMs());
    }
    function markContinuousScrollActive() {
        continuousScrollActiveUntil = nowMs() + 80;
        // Shared busy signal: background renderers outside this closure (the
        // sidebar thumbnail pump) must also stand down while the user scrolls.
        if (typeof window !== 'undefined') window.__pdfScrollBusyUntil = continuousScrollActiveUntil;
        // Never inspect/release the page stack from the scroll event. On a
        // thousand-page document even a throttled query + layout read is enough
        // to miss several frames. Queue cleanup and canvas pruning run after the
        // input burst, through the idle scheduler below.
        if (continuousScrollIdleTimer)
            clearTimeout(continuousScrollIdleTimer);
        continuousScrollIdleTimer = setTimeout(() => {
            continuousScrollIdleTimer = 0;
            processContinuousRenderQueue();
            scheduleContinuousPrune('', 0);
        }, 60);
    }
    function cancelContinuousScrollTimers() {
        continuousScrollActiveUntil = 0;
        continuousRenderPausedUntil = 0;
        if (continuousScrollIdleTimer) {
            clearTimeout(continuousScrollIdleTimer);
            continuousScrollIdleTimer = 0;
        }
    }
    function takeNextContinuousRenderItem(limits) {
        const wrapper = document.getElementById('viewportWrapper');
        const rootRect = wrapper && wrapper.getBoundingClientRect ? wrapper.getBoundingClientRect() : null;
        let bestIndex = -1;
        let bestScore = Infinity;
        for (let i = 0; i < continuousRenderQueue.length; i++) {
            const item = continuousRenderQueue[i];
            if (!item || item.token !== continuousModeToken) {
                continuousRenderQueue.splice(i, 1);
                i--;
                item === null || item === void 0 ? void 0 : item.resolve(false);
                continue;
            }
            const pageKey = item.pageDiv && item.pageDiv.dataset ? item.pageDiv.dataset.pageKey : '';
            if (!item.pageDiv || !item.pageDiv.isConnected || renderedPages.has(pageKey)) {
                continuousRenderQueue.splice(i, 1);
                i--;
                continuousQueuedPages.delete(pageKey);
                item.resolve(false);
                continue;
            }
            const rect = item.pageDiv.getBoundingClientRect ? item.pageDiv.getBoundingClientRect() : null;
            const distance = distanceFromViewportRect(rect, rootRect);
            if (distance > limits.renderWindowPx)
                continue;
            const score = distance - (item.priority ? (limits.renderWindowPx + 1) : 0);
            if (score < bestScore) {
                bestScore = score;
                bestIndex = i;
            }
        }
        if (bestIndex < 0)
            return null;
        return continuousRenderQueue.splice(bestIndex, 1)[0] || null;
    }
    function processContinuousRenderQueue() {
        // Do not treat active scrolling as a render barrier. Keyboard scrolling
        // emits an uninterrupted stream of scroll events, so extending the
        // barrier on every event left every newly-visible page at "Loading
        // page…" until the key was released. The queue already prioritizes the
        // nearest page, drops work that has moved outside the render window, and
        // limits concurrency; thumbnail/background pumps still use the shared
        // __pdfScrollBusyUntil signal. Only explicit renderer cooldowns block
        // this foreground page queue.
        const blockedRemaining = continuousRenderPauseRemainingMs();
        if (blockedRemaining > 0) {
            if (!continuousScrollIdleTimer) {
                continuousScrollIdleTimer = setTimeout(() => {
                    continuousScrollIdleTimer = 0;
                    processContinuousRenderQueue();
                }, Math.max(40, blockedRemaining + 20));
            }
            return;
        }
        const limits = getContinuousRenderLimits();
        dropStaleContinuousRenderQueue(limits);
        while (activeContinuousRenders < limits.maxConcurrent && continuousRenderQueue.length) {
            const item = takeNextContinuousRenderItem(limits);
            if (!item)
                break;
            const pageKey = item.pageDiv && item.pageDiv.dataset ? item.pageDiv.dataset.pageKey : '';
            continuousQueuedPages.delete(pageKey);
            if (!item.pageDiv || !item.pageDiv.isConnected || renderedPages.has(pageKey)) {
                item.resolve(false);
                continue;
            }
            activeContinuousRenders++;
            item.pageDiv.dataset.renderState = 'rendering';
            performRenderPageAtIndex(item.pageIndex, item.pageDiv)
                .then(() => item.resolve(true), item.reject)
                .finally(() => {
                activeContinuousRenders--;
                continuousRenderPausedUntil = Math.max(continuousRenderPausedUntil, nowMs() + (item.pageIndex === 0 ? 120 : 0));
                // Enforce the canvas budget soon after each render, not only via the
                // 1200ms debounce: while the user scrolls continuously the debounce
                // keeps getting reset and never fires, so rendered pages would pile
                // up unbounded and OOM the renderer on big/zoomed docs. A short
                // fixed delay (not resettable) guarantees a prune runs even mid-scroll.
                scheduleContinuousPrune(pageKey, 1200);
                if (!continuousBudgetPruneTimer) {
                    continuousBudgetPruneTimer = setTimeout(() => {
                        continuousBudgetPruneTimer = 0;
                        // Budget enforcement is still guaranteed, but the costly
                        // DOM/layout walk is performed in an idle callback.
                        scheduleContinuousPrune('', 0);
                    }, 250);
                }
                processContinuousRenderQueue();
            });
        }
    }
    function queueContinuousPageRender(pageIndex, pageDiv, priority = false) {
        const page = pages[pageIndex];
        if (!page || !pageDiv)
            return Promise.resolve(false);
        const pageKey = `${page.num} ${page.gen}`;
        if (renderedPages.has(pageKey))
            return Promise.resolve(true);
        if (continuousQueuedPages.has(pageKey) && pageDiv.__pdfContinuousRenderPromise) {
            if (priority) {
                for (const item of continuousRenderQueue) {
                    if (item && item.pageDiv === pageDiv) {
                        item.priority = true;
                        break;
                    }
                }
            }
            processContinuousRenderQueue();
            return pageDiv.__pdfContinuousRenderPromise;
        }
        const promise = new Promise((resolve, reject) => {
            const item = { pageIndex, pageDiv, token: continuousModeToken, priority: !!priority, resolve, reject };
            if (priority)
                continuousRenderQueue.unshift(item);
            else
                continuousRenderQueue.push(item);
            continuousQueuedPages.add(pageKey);
            processContinuousRenderQueue();
        });
        pageDiv.__pdfContinuousRenderPromise = promise.finally(() => {
            if (pageDiv.__pdfContinuousRenderPromise === promise)
                pageDiv.__pdfContinuousRenderPromise = null;
        });
        return pageDiv.__pdfContinuousRenderPromise;
    }
    function bakePendingEditsForFullscreen() {
        try {
            if (typeof window.__pdfFlushTextboxEditsForSave === 'function') {
                window.__pdfFlushTextboxEditsForSave();
            }
            else if (typeof window.__pdfCommitActiveTextbox === 'function') {
                window.__pdfCommitActiveTextbox();
            }
        }
        catch (err) {
            console.warn('[Fullscreen] baking pending edits failed:', err);
        }
    }
    async function requestNativeFullscreen() {
        try {
            const target = document.querySelector('.app') || document.documentElement;
            if (target.requestFullscreen)
                await target.requestFullscreen();
            else if (target.webkitRequestFullscreen)
                target.webkitRequestFullscreen();
        }
        catch (err) {
            console.warn('[Fullscreen] native request failed:', err);
        }
    }
    async function exitNativeFullscreen() {
        try {
            if (document.fullscreenElement && document.exitFullscreen)
                await document.exitFullscreen();
            else if (document.webkitFullscreenElement && document.webkitExitFullscreen)
                document.webkitExitFullscreen();
        }
        catch (err) {
            console.warn('[Fullscreen] native exit failed:', err);
        }
    }
    window.toggleFullscreen = async function () {
        isFullscreen = !isFullscreen;
        const body = document.body;
        const controls = document.getElementById('controls');
        const btn = document.getElementById('fullscreenBtn');
        if (isFullscreen) {
            // Commit any in-flight text edits into the document so the clean
            // full-screen view reflects them ("bake any changes").
            bakePendingEditsForFullscreen();
            body.classList.add('fullscreen');
            // View-only full screen shows ONLY the PDF (all editor chrome
            // hidden). In edit mode keep the chrome so editing still works.
            if (window.__PDF_EDIT_MODE_ENABLED !== true) {
                body.classList.add('fullscreen-view');
            }
            if (controls) controls.classList.add('fullscreen-controls');
            if (btn) btn.title = 'Exit Full Screen';
            // Remember the pre-fullscreen zoom so we can restore it on exit.
            try {
                __preFullscreenZoom = (typeof window.getPDFZoom === 'function')
                    ? (window.getPDFZoom() || {}).value
                    : undefined;
            }
            catch (_) { __preFullscreenZoom = undefined; }
            // Go truly full screen via the browser Fullscreen API. We keep the
            // current page (no continuous-mode switch), but centralize/fit it to
            // the screen so the user starts from a clean centered view rather
            // than wherever they happened to be scrolled/zoomed.
            await requestNativeFullscreen();
            centralizeFullscreenPage();
        }
        else {
            body.classList.remove('fullscreen');
            body.classList.remove('fullscreen-view');
            if (controls) controls.classList.remove('fullscreen-controls');
            if (btn) btn.title = 'Full Screen';
            await exitNativeFullscreen();
            // Restore the zoom the user had before entering full screen.
            if (__preFullscreenZoom != null && typeof window.zoomTo === 'function') {
                requestAnimationFrame(() => {
                    try { window.zoomTo(__preFullscreenZoom); } catch (_) {}
                });
            }
            __preFullscreenZoom = undefined;
        }
    };
    // Fit the current page to the (now full-screen) viewport and scroll it to
    // the top-centre. Runs after the fullscreen layout has had a frame to apply
    // so wrapper dimensions reflect the full-screen size.
    function centralizeFullscreenPage() {
        const apply = () => {
            try {
                if (typeof window.fitPage === 'function') window.fitPage();
            }
            catch (_) {}
            const wrapper = document.getElementById('viewportWrapper');
            if (wrapper) {
                wrapper.scrollTop = 0;
                wrapper.scrollLeft = Math.max(0, (wrapper.scrollWidth - wrapper.clientWidth) / 2);
            }
        };
        // Two rAFs: one for the fullscreen resize, one for the post-fit layout.
        requestAnimationFrame(() => requestAnimationFrame(apply));
        // Re-apply after the browser fullscreen transition animation completes
        // (~300ms). Without this, fitPDFViewport may see a zero-dimension viewport
        // (browser still animating) and skip the fit, leaving the page invisible.
        setTimeout(apply, 350);
    }
    // When the user leaves browser full screen via the Esc key, the native
    // state flips but our toggle never ran — re-sync by running the exit path.
    // When entering, we get the FINAL dimensions here (transition complete) and
    // can reliably refit — the earlier centralizeFullscreenPage() fires before
    // the browser has settled so its dimensions are often zero or stale.
    function onNativeFullscreenChange() {
        const native = !!(document.fullscreenElement || document.webkitFullscreenElement);
        if (!native && isFullscreen) {
            window.toggleFullscreen();
        } else if (native && isFullscreen) {
            // fullscreenchange fired after the transition — dimensions are final.
            requestAnimationFrame(() => {
                try { if (typeof window.fitPage === 'function') window.fitPage(); } catch (_) {}
                const wrapper = document.getElementById('viewportWrapper');
                if (wrapper) {
                    wrapper.scrollTop = 0;
                    wrapper.scrollLeft = Math.max(0, (wrapper.scrollWidth - wrapper.clientWidth) / 2);
                    // Nudge scroll by 1px and back so the IntersectionObserver
                    // re-evaluates which pages are visible and triggers renders.
                    requestAnimationFrame(() => {
                        wrapper.scrollTop = 1;
                        requestAnimationFrame(() => { wrapper.scrollTop = 0; });
                    });
                }
            });
        }
    }
    document.addEventListener('fullscreenchange', onNativeFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onNativeFullscreenChange);
    async function showContinuousPages() {
        if (!pages.length)
            return;
        // Very large documents (e.g. a merged 100k+ page PDF) cannot materialize
        // a DOM node per page — that alone freezes/OOMs the tab before a single
        // page paints. Above a threshold, hand off to the windowed renderer,
        // which only keeps page divs for the pages near the viewport.
        const virtualThreshold = (typeof window !== 'undefined' && Number(window.__PDF_VIRTUAL_PAGE_THRESHOLD)) || 2500;
        if (pages.length > virtualThreshold) {
            return showContinuousPagesWindowed();
        }
        const wrapper = document.getElementById('viewportWrapper');
        const container = document.getElementById('outputContainer');
        // Restore the default flex gap in case a windowed document (which sets
        // gap:0 and bakes spacing into the spacers) was open just before this one.
        if (container) container.style.gap = '';
        // A normal-flow document is not virtualized; drop any prior controller so
        // navigation doesn't route through a stale window.
        __kpVirtual = null;
        if (typeof window !== 'undefined') window.__kpVirtual = null;
        continuousModeToken++;
        if (continuousObserver) {
            continuousObserver.disconnect();
            continuousObserver = null;
        }
        if (continuousScrollCleanup) {
            continuousScrollCleanup();
            continuousScrollCleanup = null;
        }
        cancelContinuousPrune();
        cancelContinuousScrollTimers();
        continuousRenderQueue.length = 0;
        continuousQueuedPages.clear();
        activeContinuousRenders = 0;
        container.innerHTML = '';
        renderedPages.clear();
        const limits = getContinuousRenderLimits();
        // Build the page skeleton off-DOM. Appending/restyling 1,234 live nodes
        // one at a time repeatedly invalidated layout before page 1 could start.
        const createPageSkeleton = (i) => {
            const pageDiv = document.createElement('div');
            pageDiv.className = 'pdf-page';
            pageDiv.dataset.pageIndex = i.toString();
            const pageKey = `${pages[i].num} ${pages[i].gen}`;
            pageDiv.dataset.pageKey = pageKey;
            pageDiv.style.position = 'relative';
            pageDiv.style.marginBottom = '20px';
            pageDiv.style.background = '#fff';
            pageDiv.style.border = '1px solid #ddd';
            const mediaBox = Array.isArray(pages[i].box) ? pages[i].box : null;
            if (mediaBox) {
                const rawWidth = (mediaBox[2] - mediaBox[0]) || 612;
                const rawHeight = (mediaBox[3] - mediaBox[1]) || 792;
                const rotated = pages[i].rotate === 90 || pages[i].rotate === 270;
                const width = rotated ? rawHeight : rawWidth;
                const height = rotated ? rawWidth : rawHeight;
                pageDiv.style.width = `${width}px`;
                pageDiv.style.height = `${height}px`;
                pageDiv.style.minHeight = `${height}px`;
            }
            else {
                pageDiv.style.minHeight = '800px';
            }
            pageDiv.dataset.renderState = 'placeholder';
            return pageDiv;
        };
        const criticalSkeletonCount = Math.min(
            pages.length,
            Math.max(1, limits.initialPages)
        );
        const pageFragment = document.createDocumentFragment();
        for (let i = 0; i < criticalSkeletonCount; i++)
            pageFragment.appendChild(createPageSkeleton(i));
        container.appendChild(pageFragment);
        // The native structural parser already resolved inherited page boxes
        // while walking the page tree. Applying those cached values is O(pages)
        // DOM work only; the old Promise.all reloaded every page dictionary and
        // delayed page 1 by more than a second on large documents.
        // Set up intersection observer for dynamic loading
        const observer = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                const pageDiv = entry.target;
                const pageIndex = parseInt(pageDiv.dataset.pageIndex);
                const pageKey = pageDiv.dataset.pageKey;
                if (entry.isIntersecting) {
                    if (!renderedPages.has(pageKey)) {
                        // Instant preview while the real render is queued: a
                        // never-blank page reads as "fast" even when the sharp
                        // render takes a few hundred ms.
                        if (pageDiv.dataset.renderState !== 'rendering' &&
                            !pageDiv.querySelector('.pdf-preview-placeholder')) {
                            try { setPagePreviewPlaceholder(pageDiv, null); } catch (_) {}
                        }
                        queueContinuousPageRender(pageIndex, pageDiv, true);
                    }
                }
                else {
                    // Release far-off-screen pages. Rendered pages were NEVER
                    // freed, so a fast scroll through a long doc can crash the
                    // renderer before edit mode even starts. Page dimensions are
                    // reserved up-front, so unloading keeps layout stable; the
                    // isIntersecting branch re-renders on return.
                    if (!renderedPages.has(pageKey)) return;
                    if (pageDiv.dataset.renderState === 'rendering') return;
                    unloadContinuousPage(pageDiv);
                }
            });
        }, {
            root: wrapper,
            rootMargin: `${limits.rootMarginPx}px`
        });
        continuousObserver = observer;
        let continuousPageDivs = Array.from(container.querySelectorAll('.pdf-page'));
        // Secondary observer: track which page is the "current" one (near top of viewport)
        // so the page input and active thumbnail stay in sync as the user scrolls.
        let activeObserver = null;
        try {
            activeObserver = new IntersectionObserver((entries) => {
                let best = null;
                entries.forEach(entry => {
                    if (entry.isIntersecting) {
                        if (!best || entry.intersectionRatio > best.intersectionRatio) {
                            best = entry;
                        }
                    }
                });
                if (!best) return;
                const idx = parseInt(best.target.dataset.pageIndex);
                if (!Number.isFinite(idx)) return;
                const pageNum = idx + 1;
                const sel = document.getElementById('pageSel');
                if (sel && parseInt(sel.value) !== pageNum) {
                    sel.value = String(pageNum);
                }
                if (window.__currentPageIndex !== idx) {
                    if (window.__PDF_EDIT_MODE_ENABLED === true && typeof window.__pdfScheduleEditAutosave === 'function') {
                        window.__pdfScheduleEditAutosave('page-change');
                    }
                    const activeThumb = document.querySelector('.thumb.active');
                    if (activeThumb)
                        activeThumb.classList.remove('active');
                    const nextThumb = document.querySelector(`.thumb[data-page="${pageNum}"]`);
                    if (nextThumb)
                        nextThumb.classList.add('active');
                    // Rail follows the main scroll (unless the user is scrolling
                    // the rail themselves) + pre-renders ±2 neighbour thumbs.
                    if (typeof window.__pdfThumbRailFollow === 'function') {
                        try { window.__pdfThumbRailFollow(pageNum); } catch (_) {}
                    }
                    // Pre-render nearby PAGES in the main viewer too, so
                    // scrolling on lands on already-painted pages instead of
                    // blanks. queueContinuousPageRender dedupes (rendered/queued
                    // pages are skipped) and the queue's stale-drop keeps fast
                    // scrolling from piling up work.
                    try {
                        const neighborRadius = Math.max(0, Number(limits.prefetchNeighbors) || 0);
                        for (let n = Math.max(0, idx - neighborRadius); n <= idx + neighborRadius; n++) {
                            if (n === idx) continue;
                            const nDiv = document.querySelector(`.pdf-page[data-page-index="${n}"]`);
                            if (nDiv) queueContinuousPageRender(n, nDiv, false);
                        }
                    } catch (_) {}
                }
                window.__currentPageIndex = idx;
                window.__currentPageKey = best.target.dataset.pageKey || '';
            }, {
                root: wrapper,
                rootMargin: '-30% 0px -60% 0px',
                threshold: 0
            });
        } catch (_) { /* no-op */ }
        let pruneTimer = 0;
        let observerKickoff = null;
        const onScroll = () => {
            markContinuousScrollActive();
            if (pruneTimer)
                clearTimeout(pruneTimer);
            pruneTimer = setTimeout(() => {
                pruneTimer = 0;
                scheduleContinuousPrune('', 0);
            }, 900);
        };
        wrapper === null || wrapper === void 0 ? void 0 : wrapper.addEventListener('scroll', onScroll, { passive: true });
        continuousScrollCleanup = () => {
            if (pruneTimer)
                clearTimeout(pruneTimer);
            wrapper === null || wrapper === void 0 ? void 0 : wrapper.removeEventListener('scroll', onScroll);
            if (activeObserver) {
                try { activeObserver.disconnect(); } catch (_) {}
            }
            if (observerKickoff && wrapper) {
                wrapper.removeEventListener('scroll', observerKickoff);
                observerKickoff = null;
            }
        };
        // Give page 1 exclusive priority. Starting observers and neighbour pages
        // before its first stream-decode yield let pages 2/3 and thumbnails take
        // over the main thread, delaying the first visible page by >1 second.
        const initialPagesToRender = Math.min(limits.initialPages, pages.length);
        const firstPageDiv = container.children[0];
        const firstJob = firstPageDiv
            ? queueContinuousPageRender(0, firstPageDiv, true)
            : null;
        if (firstJob)
            await firstJob;
        if (typeof window !== 'undefined') window.__pdfFirstPagePending = false;
        for (let i = 1; i < initialPagesToRender; i++) {
            const pageDiv = container.children[i];
            if (!pageDiv) continue;
            pageDiv.dataset.renderState = 'rendering';
            try {
                await performRenderPageAtIndex(i, pageDiv);
            }
            catch (_) {
                pageDiv.dataset.renderState = 'error';
            }
        }
        if (typeof window !== 'undefined') window.__pdfInitialPagesPending = false;
        // UPGRADE PASS: the fast first paint above skipped the interactive
        // text layer on the initial pages. Re-render them through the FULL
        // path now (flags are cleared, so fastFirstPaint computes false) or
        // text selection and sharp zoom stay broken on those pages forever.
        // A short settle lets the browser commit the initial canvases first;
        // pages that entered edit mode in the meantime are left alone.
        setTimeout(() => {
            (async () => {
                const fastPages = Array.from(container.querySelectorAll('.pdf-page[data-kp-fast-paint="1"]'));
                for (const div of fastPages) {
                    if (!div.isConnected || div.querySelector('.json-page-host')) continue;
                    const idx = parseInt(div.dataset.pageIndex || '', 10);
                    if (!Number.isInteger(idx)) continue;
                    // performRenderPageAtIndex dedupes on renderedPages — evict
                    // so the full re-render actually runs.
                    const pk = div.dataset.pageKey || '';
                    renderedPages.delete(pk);
                    continuousQueuedPages.delete(pk);
                    try { await performRenderPageAtIndex(idx, div); }
                    catch (_) { /* page keeps its fast raster; selection stays off for it */ }
                }
            })();
        }, 300);
        if (criticalSkeletonCount < pages.length) {
            const remainingFragment = document.createDocumentFragment();
            for (let i = criticalSkeletonCount; i < pages.length; i++)
                remainingFragment.appendChild(createPageSkeleton(i));
            container.appendChild(remainingFragment);
            continuousPageDivs = Array.from(container.querySelectorAll('.pdf-page'));
        }
        // Let the browser commit the initial canvases before background
        // intersection work begins. A short grace period also prevents page
        // prefetch from stealing the first visible thumbnail render.
        const observerToken = continuousModeToken;
        const attachContinuousObservers = () => {
            if (observerToken !== continuousModeToken || continuousObserver !== observer)
                return;
            for (const pageDiv of continuousPageDivs) {
                observer.observe(pageDiv);
                if (activeObserver) activeObserver.observe(pageDiv);
            }
        };
        if (limits.deferBackgroundUntilScroll && wrapper) {
            // On resource-heavy short documents, merely observing page 2 can
            // start a minutes-long transparency render before the user has even
            // interacted with page 1. Attach on the first real scroll instead.
            observerKickoff = () => {
                observerKickoff = null;
                attachContinuousObservers();
            };
            wrapper.addEventListener('scroll', observerKickoff, { once: true, passive: true });
        }
        else {
            setTimeout(attachContinuousObservers, 350);
        }
    }
    // ── Windowed (virtualized) continuous renderer ───────────────────────────
    // For documents too large to give every page its own DOM node, we keep only
    // the pages near the viewport materialized. A top + bottom spacer reserve the
    // scroll height of the non-materialized regions (using a per-page height
    // estimate, corrected from real rendered heights), so the scrollbar and the
    // existing CSS-transform zoom model behave exactly as in the normal path.
    let __kpVirtual = null;
    async function showContinuousPagesWindowed() {
        const wrapper = document.getElementById('viewportWrapper');
        const container = document.getElementById('outputContainer');
        if (!wrapper || !container) return;
        continuousModeToken++;
        const token = continuousModeToken;
        // Tear down any prior continuous session (mirrors showContinuousPages).
        if (continuousObserver) { continuousObserver.disconnect(); continuousObserver = null; }
        if (continuousScrollCleanup) { continuousScrollCleanup(); continuousScrollCleanup = null; }
        cancelContinuousPrune();
        cancelContinuousScrollTimers();
        continuousRenderQueue.length = 0;
        continuousQueuedPages.clear();
        activeContinuousRenders = 0;
        container.innerHTML = '';
        renderedPages.clear();
        // Fresh windowed session: drop the locked fit reference from any prior doc
        // and suppress refit churn during the initial build.
        try { container.__pdfVirtualPageSize = null; } catch (_) {}
        if (typeof window !== 'undefined') window.__kpVirtualMutatingUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 1500;

        const N = pages.length;
        const MARGIN = 16; // matches the container's CSS flex gap
        // Inter-page spacing is baked into the spacer math, so drop the flex gap
        // (a gap would also apply around the spacers and skew the reserved height).
        container.style.gap = '0';

        // Per-page height estimate (points), corrected as real pages render.
        let defaultH = 792;
        const heights = new Float64Array(N).fill(defaultH);
        const measured = new Uint8Array(N);
        // prefix[i] = summed row height (height + MARGIN) of pages [0, i).
        const prefix = new Float64Array(N + 1);
        const rebuildPrefix = (from = 0) => {
            for (let i = from; i < N; i++) prefix[i + 1] = prefix[i] + heights[i] + MARGIN;
        };
        rebuildPrefix(0);
        const totalHeight = () => prefix[N];

        const topSpacer = document.createElement('div');
        topSpacer.className = 'kp-virt-spacer';
        topSpacer.style.cssText = 'width:1px;flex:0 0 auto;pointer-events:none;';
        const bottomSpacer = document.createElement('div');
        bottomSpacer.className = 'kp-virt-spacer';
        bottomSpacer.style.cssText = 'width:1px;flex:0 0 auto;pointer-events:none;';
        container.appendChild(topSpacer);
        container.appendChild(bottomSpacer);

        const liveDivs = new Map(); // pageIndex -> div, DOM-ordered between spacers
        let curStart = 0, curEnd = -1;

        // First index whose row bottom exceeds y (binary search over prefix).
        const indexAtY = (y) => {
            let lo = 0, hi = N - 1, ans = N - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (prefix[mid + 1] > y) { ans = mid; hi = mid - 1; }
                else lo = mid + 1;
            }
            return ans;
        };

        const createPageSkeleton = (i) => {
            const pageDiv = document.createElement('div');
            pageDiv.className = 'pdf-page';
            pageDiv.dataset.pageIndex = String(i);
            pageDiv.dataset.pageKey = `${pages[i].num} ${pages[i].gen}`;
            pageDiv.dataset.renderState = 'placeholder';
            pageDiv.style.position = 'relative';
            pageDiv.style.background = '#fff';
            pageDiv.style.marginBottom = `${MARGIN}px`;
            const box = Array.isArray(pages[i].box) ? pages[i].box : null;
            const w = box ? (box[2] - box[0]) || 612 : 612;
            pageDiv.style.width = `${w}px`;
            pageDiv.style.height = `${heights[i]}px`;
            pageDiv.style.minHeight = `${heights[i]}px`;
            return pageDiv;
        };

        const updateSpacers = () => {
            const startTop = curEnd < curStart ? 0 : prefix[curStart];
            const endBottom = curEnd < curStart ? 0 : prefix[curEnd + 1];
            topSpacer.style.height = `${Math.max(0, startTop)}px`;
            bottomSpacer.style.height = `${Math.max(0, totalHeight() - endBottom)}px`;
        };

        const observer = new IntersectionObserver((entries) => {
            if (token !== continuousModeToken) return;
            entries.forEach((entry) => {
                const pageDiv = entry.target;
                const pageIndex = parseInt(pageDiv.dataset.pageIndex, 10);
                const pageKey = pageDiv.dataset.pageKey;
                if (entry.isIntersecting) {
                    if (!renderedPages.has(pageKey)) {
                        if (pageDiv.dataset.renderState !== 'rendering' &&
                            !pageDiv.querySelector('.pdf-preview-placeholder')) {
                            try { setPagePreviewPlaceholder(pageDiv, null); } catch (_) {}
                        }
                        queueContinuousPageRender(pageIndex, pageDiv, true);
                    }
                } else {
                    if (!renderedPages.has(pageKey)) return;
                    if (pageDiv.dataset.renderState === 'rendering') return;
                    unloadContinuousPage(pageDiv);
                }
            });
        }, { root: wrapper, rootMargin: `${getContinuousRenderLimits().rootMarginPx}px` });
        continuousObserver = observer;

        const activeObserver = new IntersectionObserver((entries) => {
            if (token !== continuousModeToken) return;
            let best = null;
            entries.forEach((entry) => {
                if (entry.isIntersecting && (!best || entry.intersectionRatio > best.intersectionRatio)) best = entry;
            });
            if (!best) return;
            const idx = parseInt(best.target.dataset.pageIndex, 10);
            if (!Number.isFinite(idx)) return;
            const pageNum = idx + 1;
            const sel = document.getElementById('pageSel');
            if (sel && parseInt(sel.value, 10) !== pageNum) sel.value = String(pageNum);
            if (window.__currentPageIndex !== idx) {
                if (typeof window.__pdfThumbRailFollow === 'function') {
                    try { window.__pdfThumbRailFollow(pageNum); } catch (_) {}
                }
            }
            window.__currentPageIndex = idx;
            window.__currentPageKey = best.target.dataset.pageKey || '';
        }, { root: wrapper, rootMargin: '-30% 0px -60% 0px', threshold: 0 });

        // Adopt the first real rendered height as the global estimate for every
        // unmeasured page. Merged documents are near-uniform, so this makes the
        // reserved scroll height accurate after a single page paints.
        const adoptGlobalEstimate = (h) => {
            if (!(h > 0) || Math.abs(h - defaultH) < 0.5) return;
            defaultH = h;
            let changed = false;
            for (let i = 0; i < N; i++) {
                if (!measured[i] && heights[i] !== h) { heights[i] = h; changed = true; }
            }
            if (changed) { rebuildPrefix(0); repositionLive(); updateSpacers(); }
        };
        // Correct a single page's height from its real rendered box.
        const correctHeight = (i, div) => {
            if (!div || div.dataset.renderState !== 'rendered') return;
            const real = parseFloat(div.style.height);
            if (!(real > 0) || Math.abs(real - heights[i]) < 0.5) return;
            const scale = viewScale();
            const aboveViewport = prefix[i + 1] <= wrapper.scrollTop / scale;
            const delta = real - heights[i];
            heights[i] = real;
            measured[i] = 1;
            rebuildPrefix(i);
            if (aboveViewport) wrapper.scrollTop += delta * scale; // keep content from jumping
            repositionLive();
            updateSpacers();
        };
        // Live divs sit in normal flow after topSpacer, so their tops follow from
        // the spacer; nothing to reposition per-div, but keep the hook for clarity.
        const repositionLive = () => { /* normal-flow: spacer height carries offset */ };

        const removeDiv = (i, div) => {
            const pageKey = div.dataset.pageKey;
            try { observer.unobserve(div); } catch (_) {}
            try { activeObserver.unobserve(div); } catch (_) {}
            renderedPages.delete(pageKey);
            continuousQueuedPages.delete(pageKey);
            div.remove();
            liveDivs.delete(i);
        };

        const addDiv = (i) => {
            const div = createPageSkeleton(i);
            // Insert before the live div with the smallest index greater than i
            // so DOM order always matches page order.
            let refNode = bottomSpacer;
            let bestIdx = Infinity;
            for (const [idx, d] of liveDivs) {
                if (idx > i && idx < bestIdx) { bestIdx = idx; refNode = d; }
            }
            container.insertBefore(div, refNode);
            liveDivs.set(i, div);
            observer.observe(div);
            activeObserver.observe(div);
            return div;
        };

        // Zoom is a CSS transform on #outputContainer, which scales the wrapper's
        // scrollable area too. Page offsets (prefix/heights) are in unscaled
        // point space, so scroll positions must be divided by the live scale to
        // map back into that space.
        const viewScale = () => {
            const s = (typeof window !== 'undefined' && Number(window.__PDF_LAST_VIEW_SCALE)) || 1;
            return s > 0 ? s : 1;
        };
        let reconcileScheduled = false;
        const reconcile = () => {
            reconcileScheduled = false;
            if (token !== continuousModeToken) return;
            // Tell the viewport MutationObserver to ignore the DOM churn we're about
            // to cause (add/remove page divs, resize spacers). Otherwise every
            // reconcile triggers a refit + annotation-layer refresh, which on huge
            // PDFs re-decodes streams until the tab runs out of memory. Covers the
            // async observer callback that fires just after these mutations.
            if (typeof window !== 'undefined') window.__kpVirtualMutatingUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 400;
            const scale = viewScale();
            const scrollTop = wrapper.scrollTop / scale;
            const vh = (wrapper.clientHeight || 800) / scale;
            const overscan = Math.max(600, getContinuousRenderLimits().rootMarginPx) / scale;
            const y0 = Math.max(0, scrollTop - overscan);
            const y1 = scrollTop + vh + overscan;
            let start = indexAtY(y0);
            let end = indexAtY(y1);
            start = Math.max(0, Math.min(start, N - 1));
            end = Math.max(start, Math.min(end, N - 1));
            const editMode = typeof window !== 'undefined' && window.__PDF_EDIT_MODE_ENABLED === true;
            // Drop pages that left the window (never drop the page being edited,
            // and don't churn the DOM while editing).
            if (!editMode) {
                for (const [idx, div] of liveDivs) {
                    if ((idx < start || idx > end) && !isEditableContinuousPage(div)) removeDiv(idx, div);
                }
            }
            for (let i = start; i <= end; i++) {
                if (!liveDivs.has(i)) addDiv(i);
            }
            curStart = start; curEnd = end;
            updateSpacers();
            // Fold in any real heights learned since last pass.
            for (const [idx, div] of liveDivs) correctHeight(idx, div);
        };
        const scheduleReconcile = () => {
            if (reconcileScheduled) return;
            reconcileScheduled = true;
            requestAnimationFrame(reconcile);
        };

        const onScroll = () => {
            markContinuousScrollActive();
            scheduleReconcile();
        };
        wrapper.addEventListener('scroll', onScroll, { passive: true });
        let resizeObs = null;
        try {
            resizeObs = new ResizeObserver(() => scheduleReconcile());
            resizeObs.observe(wrapper);
        } catch (_) {}
        continuousScrollCleanup = () => {
            wrapper.removeEventListener('scroll', onScroll);
            if (resizeObs) { try { resizeObs.disconnect(); } catch (_) {} }
            try { activeObserver.disconnect(); } catch (_) {}
        };

        // Expose navigation hooks for goToPageNumber / scrollPageDivIntoView.
        __kpVirtual = {
            active: true,
            token,
            get pageCount() { return N; },
            indexToTop: (i) => prefix[Math.max(0, Math.min(N - 1, i))],
            scrollToIndex: (i) => {
                if (token !== continuousModeToken) return;
                const idx = Math.max(0, Math.min(N - 1, i | 0));
                wrapper.scrollTop = prefix[idx] * viewScale();
                reconcile();
            },
            reconcile
        };
        if (typeof window !== 'undefined') window.__kpVirtual = __kpVirtual;

        // Paint page 0 first for a fast first frame, then let the window fill in.
        wrapper.scrollTop = 0;
        curStart = 0; curEnd = 0;
        const firstDiv = addDiv(0);
        updateSpacers();
        try {
            await queueContinuousPageRender(0, firstDiv, true);
        } catch (_) {}
        if (typeof window !== 'undefined') window.__pdfFirstPagePending = false;
        adoptGlobalEstimate(parseFloat(firstDiv.style.height));
        if (typeof window !== 'undefined') window.__pdfInitialPagesPending = false;
        reconcile();
    }
    async function renderPageAtIndex(pageIndex, pageDiv) {
        return queueContinuousPageRender(pageIndex, pageDiv);
    }
    // Sharp-zoom refresh for continuous mode: pages render capped at 1.5x and are
    // then only CSS-scaled, so they blur when zoomed past the cap. When the zoom
    // settles (or a scroll reveals pages) re-render the VISIBLE pages whose backing
    // store is now too low-res for the current zoom, bypassing the cap. Visible-only
    // + debounced keeps memory/CPU bounded on long docs.
    let __sharpRefreshTimer = 0;
    let __sharpRefreshRunning = false;
    async function runContinuousSharpnessRefresh() {
        if (__sharpRefreshRunning) return;
        if (typeof window === 'undefined' || !window.__continuousMode) return;
        const container = document.getElementById('outputContainer');
        const wrapper = document.getElementById('viewportWrapper');
        if (!container || !wrapper) return;
        const scale = Number(window.__PDF_LAST_VIEW_SCALE) || 1;
        const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
        // Only worth sharpening when magnified beyond the base render, and cap the
        // effective target so a huge zoom can't request an enormous canvas.
        if (!(scale > 1.05)) return;
        const targetScale = Math.min(scale, 8);
        const wrapRect = wrapper.getBoundingClientRect();
        const pages = Array.from(container.querySelectorAll('.pdf-page[data-render-state="rendered"]'));
        const stale = [];
        for (const pg of pages) {
            const r = pg.getBoundingClientRect();
            if (r.bottom < wrapRect.top - 50 || r.top > wrapRect.bottom + 50) continue; // visible only
            const renderedScale = parseFloat(pg.dataset.kpRenderedScale) || 0;
            if (renderedScale >= targetScale * 0.9) continue; // already sharp enough
            const idx = parseInt(pg.dataset.pageIndex || '', 10);
            if (!Number.isInteger(idx)) continue;
            if (pg.querySelector('.json-page-host') || pg.querySelector('.json-edit-page')) continue; // don't disturb edit
            stale.push({ pg, idx });
        }
        if (!stale.length) return;
        __sharpRefreshRunning = true;
        try {
            for (const { pg, idx } of stale) {
                if (!pg.isConnected || pg.dataset.renderState !== 'rendered') continue;
                // Re-check visibility (user may have scrolled during the await).
                const r = pg.getBoundingClientRect();
                if (r.bottom < wrapRect.top - 50 || r.top > wrapRect.bottom + 50) continue;
                const pk = pg.dataset.pageKey || '';
                renderedPages.delete(pk);
                if (typeof continuousQueuedPages !== 'undefined' && continuousQueuedPages.delete) {
                    continuousQueuedPages.delete(pk);
                }
                try { await performRenderPageAtIndex(idx, pg, { bypassScaleCap: true, silent: true }); }
                catch (_) { /* keep the capped raster */ }
            }
        } finally {
            __sharpRefreshRunning = false;
        }
    }
    if (typeof window !== 'undefined') {
        window.__pdfRefreshContinuousSharpness = function (delay = 300) {
            if (__sharpRefreshTimer) clearTimeout(__sharpRefreshTimer);
            __sharpRefreshTimer = window.setTimeout(() => {
                __sharpRefreshTimer = 0;
                runContinuousSharpnessRefresh().catch(() => {});
            }, Math.max(0, delay));
        };
    }
    // Public hook used by the edit-mode toggle: forget already-rendered pages so
    // their editor layer gets built on the next render, then re-queue every page
    // that is currently rendered or queued. View-mode renders skip the editor
    // scaffolding entirely, so toggling edit mode is the trigger to materialize it.
    if (typeof window !== 'undefined') {
        window.__pdfRerenderForEditModeChange = function() {
            const container = document.getElementById('outputContainer');
            if (!container) return Promise.resolve();
            const wrapper = document.getElementById('viewportWrapper');
            const limits = getContinuousRenderLimits();
            const allPages = Array.from(container.querySelectorAll('.pdf-page'));
            const editModeActive = window.__PDF_EDIT_MODE_ENABLED === true;
            const getCurrentContinuousPageIndex = () => {
                const fromGlobal = Number(window.__currentPageIndex);
                if (Number.isFinite(fromGlobal) && fromGlobal >= 0)
                    return fromGlobal | 0;
                const pageInput = document.getElementById('pageSel');
                const fromInput = pageInput ? (parseInt(pageInput.value || '1', 10) - 1) : NaN;
                if (Number.isFinite(fromInput) && fromInput >= 0)
                    return fromInput | 0;
                if (!wrapper)
                    return 0;
                let bestIdx = 0;
                let bestDistance = Infinity;
                for (const pageDiv of allPages) {
                    const idx = parseInt(pageDiv.dataset.pageIndex || '-1', 10);
                    if (!Number.isFinite(idx) || idx < 0)
                        continue;
                    const distance = distanceFromViewport(pageDiv, wrapper);
                    if (distance < bestDistance) {
                        bestDistance = distance;
                        bestIdx = idx;
                    }
                }
                return bestIdx;
            };
            const editModeTargetIndex = editModeActive ? getCurrentContinuousPageIndex() : -1;
            // Continuous-mode path: re-queue pages whose .pdf-page wrapper is
            // tracked in renderedPages.
            const targets = [];
            for (const pageDiv of allPages) {
                const pageKey = pageDiv.dataset.pageKey || '';
                const idx = parseInt(pageDiv.dataset.pageIndex || '-1', 10);
                if (!pageKey || !Number.isFinite(idx) || idx < 0) continue;
                if (editModeActive && idx !== editModeTargetIndex) continue;
                const rendered = renderedPages.has(pageKey);
                const nearViewport = wrapper ? (distanceFromViewport(pageDiv, wrapper) <= limits.renderWindowPx) : false;
                if (editModeActive || rendered || nearViewport) {
                    targets.push({ pageDiv, pageKey, idx });
                }
            }
            const jobs = [];
            for (const t of targets) {
                if (editModeActive && t.pageDiv.dataset.pdfEditPrepared === 'true' && t.pageDiv.dataset.renderState === 'rendered') {
                    renderedPages.add(t.pageKey);
                    continue;
                }
                // While edit mode is ON, pages owned by the JSON editor must
                // keep their edit DOM — performRenderPageAtIndex early-returns
                // for json-page-host, so wiping them with a placeholder here
                // would leave the page stuck on "Preparing editor…" forever.
                const ownedByJsonEditor = t.pageDiv.classList.contains('json-page-host') || t.pageDiv.querySelector('.json-edit-page');
                if (ownedByJsonEditor && window.__PDF_EDIT_MODE_ENABLED === true) {
                    renderedPages.add(t.pageKey);
                    continue;
                }
                // Edit mode is off (e.g. redact toggled): release the editor
                // DOM so the standard text-layer render replaces it.
                if (ownedByJsonEditor) {
                    t.pageDiv.classList.remove('json-page-host');
                    delete t.pageDiv.dataset.pdfEditPrepared;
                }
                renderedPages.delete(t.pageKey);
                setPagePlaceholder(t.pageDiv, window.__PDF_EDIT_MODE_ENABLED === true ? 'Preparing editor…' : 'Reloading…');
                jobs.push(queueContinuousPageRender(t.idx, t.pageDiv, true));
            }
            if (jobs.length) {
                return Promise.allSettled(jobs);
            }
            // Single-page-mode path: outputContainer is the page itself and
            // exposes __pdfRerenderFullPage from the text-layer install. This
            // re-runs renderPage so the base canvas refreshes (layerMode='base'
            // when edit mode is now on → no text painted on the main canvas,
            // text goes onto the dedicated SVG/canvas layer instead).
            if (!targets.length && typeof container.__pdfRerenderFullPage === 'function') {
                try { return Promise.resolve(container.__pdfRerenderFullPage()); } catch (_) { /* non-fatal */ }
            }
            return Promise.resolve();
        };
    }
    async function performRenderPageAtIndex(pageIndex, pageDiv, opts = {}) {
        const initialPageProfile = pageIndex < 3 && typeof window !== 'undefined'
            ? (() => {
                const profiles = Array.isArray(window.__pdfInitialPageProfiles)
                    ? window.__pdfInitialPageProfiles
                    : (window.__pdfInitialPageProfiles = []);
                const profile = { startedAt: performance.now(), pageIndex };
                profiles[pageIndex] = profile;
                if (pageIndex === 0) window.__pdfFirstPageProfile = profile;
                return profile;
            })()
            : null;
        let phaseStarted = performance.now();
        const finishPhase = (name) => {
            if (initialPageProfile) initialPageProfile[name] = performance.now() - phaseStarted;
            phaseStarted = performance.now();
        };
        const page = pages[pageIndex];
        const pageKey = `${page.num} ${page.gen}`;
        if (pageDiv && (pageDiv.classList.contains('json-page-host') || pageDiv.querySelector('.json-edit-page'))) {
            renderedPages.add(pageKey);
            pageDiv.dataset.renderState = 'rendered';
            return;
        }
        if (renderedPages.has(pageKey))
            return;
        renderedPages.add(pageKey);
        if (window.__PDF_EDIT_MODE_ENABLED !== true) {
            delete pageDiv.dataset.pdfEditPrepared;
        }
        // On a silent re-render (e.g. sharpening after zoom) keep the existing
        // pixels as a background so the page doesn't flash a "Loading" panel.
        if (opts.silent && pageDiv.querySelector('canvas')) {
            try {
                const prev = pageDiv.querySelector('canvas.pdf-main-canvas') || pageDiv.querySelector('canvas');
                if (prev && prev.width && prev.toDataURL) {
                    pageDiv.style.backgroundImage = `url(${prev.toDataURL('image/png')})`;
                    pageDiv.style.backgroundSize = '100% 100%';
                    pageDiv.dataset.kpSharpPreview = '1';
                }
            } catch (_) { /* non-fatal */ }
        } else {
            pageDiv.innerHTML = '<div style="padding: 20px; text-align: center;">Loading page...</div>';
        }
        try {
            const obj = await getObjectByKey(pageKey);
            finishPhase('getPageObjectMs');
            if (!obj) {
                pageDiv.innerHTML = '<div style="padding: 20px; text-align: center; color: red;">Failed to load page</div>';
                pageDiv.dataset.renderState = 'error';
                renderedPages.delete(pageKey);
                return;
            }
            // Lazy-decode stream if present
            if (obj.raw.indexOf('stream') !== -1) {
                await extractAndDecodeStream(obj, fileBytes, fileText);
                obj.processed = true;
            }
            // Get page dimensions
            let mediaBox = Array.isArray(page.box) ? page.box : null;
            if (!mediaBox) {
                try {
                    mediaBox = await getPageBox(pageKey);
                }
                catch (_) { }
            }
            if (!mediaBox)
                mediaBox = [0, 0, 612, 792];
            const width = (mediaBox[2] - mediaBox[0]) || 612;
            const height = (mediaBox[3] - mediaBox[1]) || 792;
            // Apply /Rotate: swap container dimensions for 90/270 like single-page show() does.
            let pageRotation = Number(page.rotate) || 0;
            const rotateMatch = (obj.dict || obj.raw || '').match(/\/Rotate\s+(\d+)/);
            if (!pageRotation && rotateMatch) {
                pageRotation = parseInt(rotateMatch[1]) % 360;
            }
            const needsSwap = pageRotation === 90 || pageRotation === 270;
            if (needsSwap) {
                pageDiv.style.width = `${height}px`;
                pageDiv.style.height = `${width}px`;
            } else {
                pageDiv.style.width = `${width}px`;
                pageDiv.style.height = `${height}px`;
            }
            pageDiv.style.minHeight = 'auto';
            pageDiv.innerHTML = '';
            // Get content stream before font caching so we only decode fonts the page uses.
            const contentResult = await getPageContent(obj, true);
            finishPhase('getContentMs');
            const contentText = typeof contentResult === 'string' ? contentResult : (contentResult && contentResult.content) || '';
            const contentBytes = (contentResult && contentResult.contentBytes) || null;
            const hasAnnots = /\/Annots\b/.test(obj.dict || obj.raw || '');
            if (!isPageWithinRenderWindow(pageDiv) && !isEditableContinuousPage(pageDiv)) {
                renderedPages.delete(pageKey);
                setPagePlaceholder(pageDiv);
                return;
            }
            // Snapshot this page's fonts so prior/later pages can still resolve
            // them while editing. Reuse the same Map object on later renders so
            // buildFontMapFromCache can hit its WeakMap parse cache.
            const pageFontCache = await getOrBuildPageFontCache(obj, pageKey, contentText);
            finishPhase('fontCacheMs');
            if (typeof window !== 'undefined') {
                pageDiv.dataset.pageKey = pageKey;
                window.__currentPageKey = pageKey;
            }
            if (shouldEagerPreloadXObjects()) {
                try {
                    await preloadPageXObjects(pageKey, obj.dict || obj.raw || '', contentText);
                }
                catch (e) {
                    debugInfo.push(`[XObject] Preload error for page ${pageKey}: ${e && e.message}`);
                }
            }
            if (typeof window.renderPage === 'function') {
                try {
                    const pageParams = {
                        content: contentText,
                        contentBytes,
                        fontCache: pageFontCache,
                        width,
                        height,
                        pageBox: mediaBox,
                        xrefEntries,
                        objects,
                        fileBytes,
                        pageDict: obj.dict || obj.raw || '',
                        pageKey,
                        currentPageKey: pageKey,
                        pageIndex,
                        fastFirstPaint: pageIndex < 3 && (
                            window.__pdfFirstPagePending === true ||
                            window.__pdfInitialPagesPending === true
                        )
                    };
                    // Sharp-zoom re-render: bypass the continuous render-scale cap so
                    // the backing store matches the current zoom (otherwise pages are
                    // capped at 1.5x and look blurry when zoomed in further).
                    if (opts.bypassScaleCap) {
                        pageParams.bypassViewerRenderScaleCap = true;
                        pageParams.fastFirstPaint = false;
                    }
                    // Fast-painted pages skip the interactive text layer
                    // (selection model + rerender hooks). Mark them so the
                    // post-initial upgrade pass re-renders them fully — without
                    // it the first pages of EVERY document permanently lose
                    // text selection and sharp zoom re-rendering.
                    if (pageParams.fastFirstPaint) pageDiv.dataset.kpFastPaint = '1';
                    else delete pageDiv.dataset.kpFastPaint;
                    const statsBefore = window.__pdfProfStats2
                        ? Object.assign({}, window.__pdfProfStats2)
                        : {};
                    const renderOutcome = await window.renderPage(pageParams, pageDiv, document.getElementById('viewportWrapper'));
                    finishPhase('renderPageMs');
                    if (initialPageProfile && window.__pdfProfStats2) {
                        initialPageProfile.renderBreakdown = {};
                        for (const key of ['buildFontMap', 'paintResources', 'tokenize', 'processCommands', 'n']) {
                            initialPageProfile.renderBreakdown[key] =
                                (Number(window.__pdfProfStats2[key]) || 0) - (Number(statsBefore[key]) || 0);
                        }
                    }
                    const resultObj = renderOutcome && typeof renderOutcome.ok === 'boolean'
                        ? renderOutcome
                        : { ok: true, subsystem: "text", stage: 'render-page', data: renderOutcome };
                    if (resultObj.ok) {
                        pageDiv.dataset.renderState = 'rendered';
                        // Record the view scale this page's backing store was rendered
                        // at, so the sharpness refresh can detect a stale (blurry) page.
                        try {
                            pageDiv.dataset.kpRenderedScale = String(
                                (typeof window !== 'undefined' && Number(window.__PDF_LAST_VIEW_SCALE)) || 1
                            );
                        } catch (_) {}
                        if (pageDiv.dataset.kpSharpPreview === '1') {
                            pageDiv.style.backgroundImage = '';
                            delete pageDiv.dataset.kpSharpPreview;
                        }
                        if (typeof window !== 'undefined') {
                            const renderedKeys = window.__pdfRenderedPageKeysThisLoad instanceof Set
                                ? window.__pdfRenderedPageKeysThisLoad
                                : (window.__pdfRenderedPageKeysThisLoad = new Set());
                            renderedKeys.add(pageKey);
                            const milestones = Array.isArray(window.__pdfRenderedPageMilestones)
                                ? window.__pdfRenderedPageMilestones
                                : (window.__pdfRenderedPageMilestones = []);
                            if (!milestones[renderedKeys.size])
                                milestones[renderedKeys.size] = performance.now();
                            if (!window.__pdfFirstPageRenderedAt)
                                window.__pdfFirstPageRenderedAt = performance.now();
                        }
                        if (window.__PDF_EDIT_MODE_ENABLED === true) {
                            pageDiv.dataset.pdfEditPrepared = 'true';
                        }
                        debugInfo.push(`[Render] Continuous page ${pageIndex + 1} rendered OK (w=${width}, h=${height}).`);
                        // Do not sharp-rerender newly loaded pages just because
                        // scrolling exposed them at a non-1x zoom. Zoom gestures
                        // own viewport overlay rerenders; scroll keeps the
                        // existing page bitmap scaled.
                        if (!isPageWithinRenderWindow(pageDiv) && !isEditableContinuousPage(pageDiv)) {
                            unloadContinuousPage(pageDiv);
                            return;
                        }
                    }
                    else {
                        pageDiv.dataset.renderState = 'error';
                        renderedPages.delete(pageKey);
                        debugInfo.push(`[Render] ERROR rendering continuous page ${pageIndex + 1}: ${resultObj.error || 'unknown error'}`);
                        const canvas = pageDiv.querySelector('canvas');
                        const ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null;
                        if (ctx) {
                            overlayRenderer(ctx, resultObj, { x: 0, y: 0, width: canvas.width, height: canvas.height });
                        }
                        else if (!ctx) {
                            pageDiv.innerHTML = `<div style="padding: 20px; color: red;">Render error: ${resultObj.error || 'Unknown error'}</div>`;
                        }
                    }
                }
                catch (err) {
                    console.error('renderPage error:', err);
                    pageDiv.dataset.renderState = 'error';
                    renderedPages.delete(pageKey);
                    pageDiv.innerHTML = `<div style="padding: 20px; color: red;">Render error: ${err && err.message}</div>`;
                    debugInfo.push(`[Render] ERROR rendering continuous page ${pageIndex + 1}: ${err && err.message}`);
                }
                const pgList = pages.map(p => ({ num: p.num, gen: p.gen }));
                // Render annotations
                try {
                    if (typeof window.renderAnnotations === 'function') {
                        // Load Annots object if it's an indirect reference
                        const annotsRef = (obj.dict || obj.raw || '').match(/\/Annots\s+(\d+)\s+(\d+)\s+R/);
                        if (annotsRef) {
                            const annotsKey = `${annotsRef[1]} ${annotsRef[2]}`;
                            if (!objects.has(annotsKey)) {
                                await getObjectByKey(annotsKey);
                            }
                        }
                        await window.renderAnnotations({ pageDict: obj.dict || obj.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: pageKey, pageIndex }, pageDiv, async (destKey) => {
                            // Scroll to the target page
                            const targetDiv = document.querySelector(`[data-page-key="${destKey}"]`);
                            if (targetDiv) {
                                scrollPageDivIntoView(targetDiv);
                            }
                        });
                        if (typeof window.__pdfRenderRichMedia === 'function') {
                            try { await window.__pdfRenderRichMedia({ pageDict: obj.dict || obj.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: pageKey, pageIndex }, pageDiv); }
                            catch (_) { /* non-fatal */ }
                        }
                    }
                }
                catch (e) {
                    console.warn('annotations render error:', e);
                }
                // Update object layers after annotations are rendered
                try {
                    if (typeof window.renderObjectPngLayers === 'function' && pageParams && resultObj) {
                        window.renderObjectPngLayers(pageParams, resultObj, pageDiv);
                    }
                }
                catch (e) {
                    console.warn('[ObjectLayers] Failed to update layers after annotations:', e);
                }
                // Render form widgets
                try {
                    if (typeof window.renderForms === 'function') {
                        const __catalogDictForJs2 = (() => { try { if (!rootKey) return ''; const c = objects.get(rootKey) || objects.get(parseInt(String(rootKey).split(/\s+/)[0], 10)) || null; return c ? (c.dict || c.raw || '') : ''; } catch (_) { return ''; } })();
                        await window.renderForms({ pageDict: obj.dict || obj.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: pageKey, pageIndex, catalogDict: __catalogDictForJs2 }, pageDiv, async (destKey) => {
                            const targetDiv = document.querySelector(`[data-page-key="${destKey}"]`);
                            if (targetDiv) {
                                scrollPageDivIntoView(targetDiv);
                            }
                        });
                    }
                }
                catch (e) {
                    console.warn('forms render error:', e);
                }
            }
            else {
                if (!hasAnnots) {
                    pageDiv.innerHTML = '<div style="padding: 20px; text-align: center;">No content to render</div>';
                    pageDiv.dataset.renderState = 'empty';
                }
            }
        }
        catch (error) {
            console.error('Error rendering page:', error);
            pageDiv.dataset.renderState = 'error';
            renderedPages.delete(pageKey);
            pageDiv.innerHTML = `<div style="padding: 20px; color: red;">Error: ${error.message}</div>`;
        }
    }

    // --- Node/CLI rendering helper ------------------------------------------------
    // Reuse the existing parser + renderer to convert PDF pages into canvases (and
    // binary buffers when running under Node).
            return { show, extractInlineDictContent, extractInlineArrayContent, decodePdfTokenString, getObjectFromRefToken, parseNamespaceDict, collectStructureNamespaceSummary, showDebugInfo, goBackOneView, syncPageJumpUi, getPageIdByNumber, getCurrentSelectedPageId, setPageControlToId, goToPageNumber, getAnnotationAndFormSaveData, updateHistoryControls, getPageKey, refreshPageControls, buildUI, autoSaveEditsIfNeeded, getOrBuildPageFontCache };
        }
    }).call(ctx);
};
