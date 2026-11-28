window.__pdfAttachMainRenderCore = function __pdfAttachMainRenderCore(ctx) {
    return (function () {
        with (ctx) {
    function resetCoreStateForApi() {
        objects.clear();
        pages.length = 0;
        fontCache.clear();
        rootKey = '';
        debugInfo = [];
        xrefEntries.clear();
        attachments.length = 0;
        fileBytes = null;
        fileText = '';
        if (typeof window !== 'undefined') {
            try {
                window.__pdfFileBytes = null;
                window.__pdfFileText = '';
                // Encryption state is document-scoped. Leaving an RC4/AES key
                // installed causes the next unencrypted API render to decrypt
                // ordinary streams into garbage after an encrypted document.
                window.__pdfDecrypt = null;
                window.__pdfEncryptionStatus = null;
                // Reset the document outline for the incoming document.
                window.__pdfDocOutline = [];
                window.__pdfDocOutlineToken = undefined;
                window.__pdfDocOutlineParsing = false;
                if (typeof window.__pdfRenderSidebarTabs === 'function') {
                    try { window.__pdfRenderSidebarTabs(); } catch (_) {}
                }
            }
            catch (_) { /* ignore */ }
        }
        pagesTrustedByAnalyzer = false;
        attachmentsLoaded = false;
        attachmentsLoadPromise = null;
        pageIndexWarmupPromise = null;
    }
    // Extract the DeviceCMYK→sRGB output-intent ICC profile so headless renders
    // apply the same colour management as the interactive open path (loadPdfFile).
    // Without this, DeviceCMYK fills fall back to the naive conversion and colours
    // diverge sharply from an ICC-managed reference renderer (e.g. Ghostscript).
    async function extractCmykOutputIntentIccApi(catalogObj, preferPerceptual) {
        try {
            if (!catalogObj || !catalogObj.dict) return;
            const dictStr = catalogObj.dict;
            if (!dictStr.includes('/OutputIntents')) return;
            let intentKey = null;
            const inlineArr = dictStr.match(/\/OutputIntents\s*\[([^\]]*)\]/);
            if (inlineArr) {
                const refM = inlineArr[1].match(/(\d+)\s+(\d+)\s+R/);
                if (refM) intentKey = `${refM[1]} ${refM[2]}`;
            }
            if (!intentKey) {
                const refM = dictStr.match(/\/OutputIntents\s+(\d+)\s+(\d+)\s+R/);
                if (refM) {
                    const arrObj = await getObjectByKey(`${refM[1]} ${refM[2]}`);
                    if (arrObj) {
                        const arrContent = arrObj.raw || arrObj.dict || '';
                        const innerRef = arrContent.match(/(\d+)\s+(\d+)\s+R/);
                        if (innerRef) intentKey = `${innerRef[1]} ${innerRef[2]}`;
                    }
                }
            }
            if (!intentKey) return;
            const intentObj = await getObjectByKey(intentKey);
            if (!intentObj || !intentObj.dict) return;
            const profMatch = intentObj.dict.match(/\/DestOutputProfile\s+(\d+)\s+(\d+)\s+R/);
            if (!profMatch) return;
            const profileObj = await getObjectByKey(`${profMatch[1]} ${profMatch[2]}`);
            if (!profileObj) return;
            let iccBytes = null;
            if (typeof extractAndDecodeStream === 'function') {
                try {
                    await extractAndDecodeStream(profileObj, fileBytes, fileText);
                    if (profileObj._decodedBytes instanceof Uint8Array && profileObj._decodedBytes.length > 100) {
                        iccBytes = profileObj._decodedBytes;
                    }
                } catch (_) {}
            }
            if (!iccBytes || iccBytes.length < 100) return;
            const parseCmykIcc = typeof window !== 'undefined' && window.__pdfUtils && window.__pdfUtils.parseCmykIccProfile;
            if (typeof parseCmykIcc !== 'function') return;
            const lookup = parseCmykIcc(iccBytes, { preferPerceptual: !!preferPerceptual });
            if (typeof lookup === 'function' && typeof window !== 'undefined') {
                window.__kpCmykIccLookup = lookup;
            }
        } catch (_) { /* colour management is best-effort */ }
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
        // WHATWG's "latin1" decoder is actually Windows-1252: bytes 0x80-0x9f
        // become Unicode punctuation instead of preserving their byte values.
        // That corrupts binary PDF literal strings such as /O and /U in an
        // encryption dictionary and makes a valid empty password fail. Keep the
        // one-byte-to-one-code-unit representation used by the parser.
        const __largeByteFirst = bytes.length > 8 * 1024 * 1024;
        let __encryptionProbeText = '';
        if (__largeByteFirst) {
            const head = bytes.subarray(0, Math.min(bytes.length, 4096));
            const tail = bytes.subarray(Math.max(0, bytes.length - 262144));
            __encryptionProbeText = toLatin1String(head) + '\n' + toLatin1String(tail);
        }
        const __encryptedProbe = __largeByteFirst && checkEncryption(__encryptionProbeText);
        // Large unencrypted files stay byte-first. The xref/object parser can
        // decode only the tiny ranges it needs, avoiding a multi-second,
        // hundreds-of-MB JS string allocation before first-page rendering.
        // Encrypted files keep the exact one-byte mapping because /O and /U may
        // contain bytes that WHATWG TextDecoder('latin1') remaps as Windows-1252.
        if (!__largeByteFirst || __encryptedProbe) {
            if (typeof toLatin1String === 'function') {
                fileText = toLatin1String(bytes);
            }
            else {
                fileText = '';
                for (let offset = 0; offset < bytes.length; offset += 0x7fff) {
                    fileText += String.fromCharCode.apply(null, Array.from(bytes.subarray(offset, offset + 0x7fff)));
                }
            }
        }
        else {
            fileText = '';
        }
        if (typeof window !== 'undefined') {
            try {
                window.__pdfFileBytes = fileBytes;
                window.__pdfFileText = fileText;
                window.__pdfLinearizationInfo = inspectLinearizationDictionary(fileText || __encryptionProbeText, bytes.length);
            }
            catch (_) { /* ignore */ }
        }
        let __usedReadyXrefShortcut = false;
        if (typeof window !== 'undefined') window.__PDF_RENDER_USE_READY_XREF = true;
        try {
            await discoverRootAndXrefs(fileText, fileBytes);
            __usedReadyXrefShortcut = !!(typeof window !== 'undefined' && window.__PDF_RENDER_USE_READY_XREF === true);
        }
        finally {
            if (typeof window !== 'undefined') delete window.__PDF_RENDER_USE_READY_XREF;
        }
        const __PDF_DEBUG = (typeof window !== 'undefined' && window.__PDF_DEBUG_RENDER === true);
        if (__PDF_DEBUG) console.log(`[DEBUG] After discoverRootAndXrefs, objects.size = ${objects.size}`);
        if ((__encryptedProbe || checkEncryption(fileText)) && typeof window !== 'undefined' && typeof window.__setupPdfEncryption === 'function') {
            const ok = await window.__setupPdfEncryption(password, { noPrompt: true });
            if (!ok) {
                throw new Error('Encrypted PDF; password missing or unsupported encryption method.');
            }
        }
        const rootObj = rootKey ? await getObjectByKey(rootKey) : null;
        if (typeof window !== 'undefined') { try { window.__pdfRootKey = rootKey || ''; } catch (_) {} }
        // Reset then (re)install the DeviceCMYK output-intent ICC lookup for this
        // document so headless renders colour-manage CMYK like the browser open path.
        if (typeof window !== 'undefined') { try { window.__kpCmykIccLookup = null; window.__kpDocPerceptual = false; window.__kpPageBlendCS = null; window.__kpFnCache = new Map(); window.__kpT4Cache = new Map(); window.__kpRefObjCache = new Map(); window.__kpParsedCffCache = new Map(); window.__kpCffFontObjectCache = new Map(); } catch (_) {} }
        // The output-intent ICC lookup is built lazily below, once the first page's
        // content has revealed the rendering intent (see the render loop).
        let __iccOutputIntentBuilt = false;
        if (!pages.length && rootKey && rootObj) {
            await collectPagesFromRoot(rootKey);
        }
        if (!pages.length) {
            await collectPages();
        }
        if (!pages.length && __usedReadyXrefShortcut && typeof tryAdvancedAnalyzer === 'function') {
            try {
                await tryAdvancedAnalyzer(fileText, fileBytes);
                if (rootKey) await collectPagesFromRoot(rootKey);
                if (!pages.length) await collectPages();
            }
            catch (_) { /* normal fallback handling below */ }
        }
        dedupePagesInPlace();
        if (!pagesTrustedByAnalyzer) {
            await filterValidPagesInPlace();
        }
        if (pageFilter && pageFilter.length) {
            const requested = pageFilter
                .map(p => (p > 0 ? p - 1 : p))
                .filter(i => Number.isFinite(i));
            const maxRequested = requested.length ? Math.max.apply(null, requested) : -1;
            if (maxRequested >= pages.length) {
                await collectPages();
                dedupePagesInPlace();
                if (!pagesTrustedByAnalyzer) {
                    await filterValidPagesInPlace();
                }
                if (maxRequested >= pages.length) {
                    await collectPagesFromRawText();
                }
                dedupePagesInPlace();
                await filterValidPagesInPlace();
            }
        }
        const targets = pageFilter
            ? pageFilter.map(p => (p > 0 ? p - 1 : p)).filter(i => i >= 0 && i < pages.length)
            : pages.map((_, i) => i);
        const results = [];
        // Hint downstream renderers that we're doing a headless export so they can
        // avoid aggressive supersampling that can wash out text weight.
        if (typeof window !== 'undefined') {
            window.__PDF_RENDER_HEADLESS = true;
            window.__PDF_RENDER_ANNOTS = true; // Enable annotations in headless mode
            const outputScale = Number(options.outputScale);
            // outputScale is an explicit output contract, including scale=1.
            // Previously 1 was ignored and the text renderer's headless default
            // (144 DPI / 2x) won, so callers asking for scale 1 paid four times the
            // pixel work and received an image twice the requested dimensions.
            if (Number.isFinite(outputScale) && outputScale > 0) {
                window.PDF_RENDER_DPI = 72 * outputScale;
                window.__PDF_RENDER_API_SET_DPI = true;
            }
            else if (window.__PDF_RENDER_API_SET_DPI === true) {
                delete window.PDF_RENDER_DPI;
                delete window.__PDF_RENDER_API_SET_DPI;
            }
            // Default headless exports to 1x rendering. Additional supersampling
            // lightens text edges on this renderer and increases diff vs Poppler.
            if (window.PDF_RENDER_OVERSAMPLE == null) {
                window.PDF_RENDER_OVERSAMPLE = 1;
            }
            if (window.PDF_RENDER_CONTRAST == null) {
                window.PDF_RENDER_CONTRAST = 1.0;
            }
            if (window.PDF_RENDER_GAMMA == null) {
                window.PDF_RENDER_GAMMA = 1.0;
            }
            if (window.__PDF_RENDER_ANNOTS == null) {
                window.__PDF_RENDER_ANNOTS = true;
            }
        }
        const __profile = (typeof window !== 'undefined' && window.__PDF_PROFILE === true);
        const __profStats = __profile ? { getObj: 0, decodeStream: 0, getBox: 0, getContent: 0, fontCache: 0, renderPage: 0, annotations: 0, n: 0 } : null;
        if (__profile && typeof window !== 'undefined') window.__pdfProfStats = __profStats;
        for (const idx of targets) {
            const page = pages[idx];
            if (!page)
                continue;
            const pageKey = `${page.num} ${page.gen}`;
            const __t0 = __profile ? performance.now() : 0;
            const obj = await getObjectByKey(pageKey);
            if (__profile) { __profStats.getObj += performance.now() - __t0; }
            if (!obj)
                continue;
            const __t1 = __profile ? performance.now() : 0;
            if (obj.raw && obj.raw.indexOf('stream') !== -1 && !obj.processed) {
                await extractAndDecodeStream(obj, fileBytes, fileTextRaw);
                obj.processed = true;
            }
            if (__profile) { __profStats.decodeStream += performance.now() - __t1; }
            let mediaBox = null;
            const __t2 = __profile ? performance.now() : 0;
            try {
                mediaBox = await getPageBox(pageKey);
            }
            catch (_) { /* fallback below */ }
            if (__profile) { __profStats.getBox += performance.now() - __t2; }
            if (!mediaBox)
                mediaBox = [0, 0, 612, 792];
            const width = (mediaBox[2] - mediaBox[0]) || 612;
            const height = (mediaBox[3] - mediaBox[1]) || 792;
            const __t3 = __profile ? performance.now() : 0;
            const contentResult = await getPageContent(obj, true);
            if (__profile) { __profStats.getContent += performance.now() - __t3; }
            const content = (typeof contentResult === 'string') ? contentResult : ((contentResult && contentResult.content) || '');
            const contentBytes = (contentResult && contentResult.contentBytes) || null;
            // Detect the perceptual rendering intent (`/Perceptual ri`) so ICCBased
            // CMYK source colours use the profile's perceptual table (see images.js).
            if (typeof window !== 'undefined' && content && /\/Perceptual\b/.test(content)) {
                try { window.__kpDocPerceptual = true; } catch (_) {}
            }
            // Build the DeviceCMYK output-intent lookup once, now that the intent
            // is known, so it uses the matching (perceptual vs relative) A2B table.
            if (!__iccOutputIntentBuilt && rootObj) {
                __iccOutputIntentBuilt = true;
                const preferPerceptual = (typeof window !== 'undefined' && window.__kpDocPerceptual === true);
                try { await extractCmykOutputIntentIccApi(rootObj, preferPerceptual); } catch (_) {}
            }
            const __t4 = __profile ? performance.now() : 0;
            fontCache.clear();
            await cacheFontsForPageContent(obj, pageKey, content);
            if (__profile) { __profStats.fontCache += performance.now() - __t4; }
            if (typeof window !== 'undefined') {
                window.fontCache = fontCache;
            }
            if (shouldEagerPreloadXObjects()) {
                try {
                    await preloadPageXObjects(pageKey, obj.dict || obj.raw || '');
                }
                catch (_) { /* non-fatal */ }
            }
            // ISO 32000 §11.4.7: a transparency group composites in its blend colour
            // space. Detect the PAGE group's /CS — when it's DeviceCMYK, activate the
            // true-CMYK fill capture (vector.js _captureCmykFill → ctx.__kpCmyk) so that
            // DeviceCMYK groups can composite separable blend modes (§11.3.5) on real
            // colorants instead of RGB-recovered ones. Gated so all other pages are
            // completely unaffected (no capture cost, no behaviour change).
            if (typeof window !== 'undefined') {
                let pageBlendCS = null;
                try {
                    const pd = obj.dict || obj.raw || '';
                    let groupStr = '';
                    const gm = pd.match(/\/Group\s+(\d+)\s+(\d+)\s+R/);
                    if (gm) {
                        const go = await getObjectByKey(`${gm[1]} ${gm[2]}`);
                        groupStr = (go && (go.dict || go.raw)) || '';
                    } else {
                        const im = pd.match(/\/Group\s*(<<[\s\S]*?>>)/);
                        if (im) groupStr = im[1];
                    }
                    if (/\/S\s*\/Transparency/.test(groupStr) && /\/CS\s*\/DeviceCMYK\b/.test(groupStr)) {
                        // The per-fill CMYK capture (vector.js _captureCmykFill) is EXPENSIVE
                        // (a temp-canvas getImageData per fill). Only turn it on when the page
                        // ACTUALLY uses a non-Normal separable blend mode — otherwise it's pure
                        // overhead. Scan the page's ExtGState /BM entries; if none blend, skip
                        // (the vast majority of pages, incl. plain DeviceCMYK print docs, stay
                        // at full speed). Missing a nested blend mode only means the compositor
                        // falls back to the RGB blit for that page — safe, never wrong.
                        let hasBlend = false;
                        try {
                            const rm = pd.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
                            let resStr = '';
                            if (rm) { const ro = await getObjectByKey(`${rm[1]} ${rm[2]}`); resStr = (ro && (ro.dict || ro.raw)) || ''; }
                            else { const im = pd.match(/\/Resources\s*(<<[\s\S]*?>>)/); if (im) resStr = im[1]; }
                            const em = resStr.match(/\/ExtGState\s+(\d+)\s+(\d+)\s+R/) || resStr.match(/\/ExtGState\s*(<<[\s\S]*?>>)/);
                            let egStr = '';
                            if (em) { if (/^\d+$/.test(em[1])) { const eo = await getObjectByKey(`${em[1]} ${em[2]}`); egStr = (eo && (eo.dict || eo.raw)) || ''; } else egStr = em[1]; }
                            const BLEND_RE = /(Multiply|Screen|Overlay|Darken|Lighten|ColorDodge|ColorBurn|HardLight|SoftLight|Difference|Exclusion)/;
                            if (BLEND_RE.test(egStr)) hasBlend = true; // inline BM in the ExtGState dict
                            if (!hasBlend) {
                                const refs = Array.from(egStr.matchAll(/\/[A-Za-z0-9._+-]+\s+(\d+)\s+(\d+)\s+R/g)).slice(0, 64);
                                for (const r of refs) {
                                    const gso = await getObjectByKey(`${r[1]} ${r[2]}`);
                                    const gsStr = (gso && (gso.dict || gso.raw)) || '';
                                    const bm = gsStr.match(/\/BM\s*(\/[A-Za-z]+|\[[^\]]*\])/);
                                    if (bm && BLEND_RE.test(bm[1])) { hasBlend = true; break; }
                                }
                            }
                        } catch (_) { /* if unsure, leave off (safe: RGB blit) */ }
                        if (hasBlend && !(typeof window !== 'undefined' && window.__KP_CMYK_BLEND === false)) pageBlendCS = 'DeviceCMYK';
                    }
                } catch (_) { /* non-fatal */ }
                try { window.__kpPageBlendCS = pageBlendCS; } catch (_) {}
            }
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
            const __t5 = __profile ? performance.now() : 0;
            const renderOutcome = await window.renderPage(renderParams, container, document.getElementById('viewportWrapper') || null);
            if (__profile) { __profStats.renderPage += performance.now() - __t5; __profStats.n++; }
            // Skip annotations when doing headless exports unless explicitly enabled.
            const allowAnnotations = !(typeof window !== 'undefined' && window.__PDF_RENDER_HEADLESS && !window.__PDF_RENDER_ANNOTS);
            if (__PDF_DEBUG) console.log(`[DEBUG] HEADLESS=${window.__PDF_RENDER_HEADLESS}, ANNOTS=${window.__PDF_RENDER_ANNOTS}, allow=${allowAnnotations}`);
            if (allowAnnotations) {
                if (__PDF_DEBUG) console.log(`[DEBUG] Entering annotation block, typeof renderAnnotations=${typeof window.renderAnnotations}`);
                // Load Annots object if it's an indirect reference
                const annotsRef = (obj.dict || obj.raw || '').match(/\/Annots\s+(\d+)\s+(\d+)\s+R/);
                if (annotsRef) {
                    const annotsKey = `${annotsRef[1]} ${annotsRef[2]}`;
                    if (__PDF_DEBUG) console.log(`[DEBUG] Found /Annots reference: ${annotsKey}`);
                    if (!objects.has(annotsKey)) {
                        if (__PDF_DEBUG) console.log(`[DEBUG] Loading Annots object ${annotsKey}`);
                        const annotsObj = await getObjectByKey(annotsKey);
                        if (__PDF_DEBUG) console.log(`[DEBUG] Annots object loaded:`, annotsObj ? 'yes' : 'no');
                    }
                }
                if (__PDF_DEBUG) {
                    console.log(`[DEBUG] objects.size before renderAnnotations = ${objects.size}`);
                    console.log(`[DEBUG] objects keys: ${JSON.stringify(Array.from(objects.keys()))}`);
                }
                try {
                    if (typeof window.renderAnnotations === 'function') {
                        if (__PDF_DEBUG) console.log(`[DEBUG] Calling renderAnnotations`);
                        const pgList = pages.map(p => ({ num: p.num, gen: p.gen }));
                        await window.renderAnnotations({ pageDict: obj.dict || obj.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: pageKey, pageIndex: idx }, container);
                        if (__PDF_DEBUG) console.log(`[DEBUG] renderAnnotations completed`);
                        // Embedded video/audio (Screen/RichMedia/Movie annotations).
                        if (typeof window.__pdfRenderRichMedia === 'function') {
                            try { await window.__pdfRenderRichMedia({ pageDict: obj.dict || obj.raw || '', objects, width, height, pageBox: mediaBox, pages: pgList, currentPageKey: pageKey, pageIndex: idx }, container); }
                            catch (_) { /* non-fatal */ }
                        }
                        // Parse the document outline (bookmarks) once per loaded doc.
                        if (typeof window.__pdfEnsureDocOutline === 'function') {
                            try { window.__pdfEnsureDocOutline({ objects, pages: pgList }); }
                            catch (_) { /* non-fatal */ }
                        }
                    } else if (__PDF_DEBUG) {
                        console.log(`[DEBUG] renderAnnotations is not a function!`);
                    }
                }
                catch (e) {
                    if (__PDF_DEBUG) console.warn('[DEBUG] annotations render error:', e);
                }
            } else if (__PDF_DEBUG) {
                console.log(`[DEBUG] Annotations disabled`);
            }
            let canvas = null;
            if (renderOutcome && renderOutcome.data && typeof renderOutcome.data.getContext === 'function') {
                canvas = renderOutcome.data;
            }
            if (!canvas) {
                canvas = container.querySelector('canvas.pdf-main-canvas')
                    || container.querySelector('canvas[data-render-role=\"main\"]')
                    || null;
            }
            if (!canvas) {
                const allCanvases = Array.from(container.querySelectorAll('canvas'));
                if (allCanvases.length) {
                    canvas = allCanvases.reduce((best, current) => {
                        const bestArea = best ? ((best.width || 0) * (best.height || 0)) : -1;
                        const currentArea = (current.width || 0) * (current.height || 0);
                        return currentArea > bestArea ? current : best;
                    }, null);
                }
            }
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
            // Real per-page pageData (objects store + page dict) so the PS exporter
            // can drive KeyPDF's own image decoder (preparePageImageResources /
            // drawXObject) — the "one standard" path for all image/colorspace types.
            if (typeof window !== 'undefined') {
                window.__pdfGetPageData = async function (idx) {
                    try {
                        const page = pages[idx]; if (!page) return null;
                        const obj = await getObjectByKey(`${page.num} ${page.gen}`); if (!obj) return null;
                        return { objects, fileBytes, pageDict: obj.dict || obj.raw || '' };
                    } catch (_) { return null; }
                };
            }
            return { resetCoreStateForApi, buildExportCanvas, renderPdfToImages };
        }
    }).call(ctx);
};
