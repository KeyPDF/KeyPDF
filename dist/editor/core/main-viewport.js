// Expose initializer so non-browser contexts (e.g., Node renderers) can bootstrap manually.
if (typeof window !== 'undefined') {
    window.initPDFExplorer = initPDFExplorer;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports.initPDFExplorer = initPDFExplorer;
}
window.addEventListener('load', initPDFExplorer);
(() => {
    const KEY = '__pdfViewportControllerSingleton__';
    if (window[KEY])
        return;
    window[KEY] = true;
    // Signal to other scripts (e.g., viewport.js fallback) that the advanced
    // zoom/viewport controller is active so they don't override it.
    window.__PDF_ADVANCED_VIEWPORT = true;
    const ZS = {
        // Initial view scales the WHOLE page to fit the viewport (both
        // dimensions visible) — see fitPDFViewport's fit-page branch, which now
        // fills the viewport instead of capping at 1x.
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
    // Scale at which the text layer was last actually rendered. We keep
    // this separate from lastTextLayerScale (which only gates wheel-path
    // scheduling). The rerender pipeline calls window.renderPage which
    // blocks the main thread for hundreds of ms on complex PDFs (e.g.
    // tracemonkey), so we want to fire it as rarely as possible. The CSS
    // transform already scales the existing canvas visually, so the only
    // gain from a rerender is pixel crispness — an optimization we can
    // defer until the user crosses a meaningful zoom threshold.
    let lastRenderedScale = null;
    const RENDER_SCALE_RATIO = 1.10; // require ~10% scale change before re-rasterizing
    // Rapid zoom used to block the main thread for seconds because each
    // wheel tick scheduled a full rerenderDedicatedTextLayer() (canvas
    // alloc + renderPage pipeline). Now:
    //   1. Wheel events only update the CSS transform; the GPU handles
    //      the visual scale instantly.
    //   2. We wait 500ms of zoom inactivity before queueing a re-render.
    //   3. If a re-render is already in-flight, we DROP the new request.
    //   4. We skip the re-render entirely if the current scale hasn't
    //      crossed the significant-change threshold vs. lastRenderedScale.
    let textLayerRefreshInFlight = false;
    let textLayerRefreshPending = false;
    let annotationLayerRefreshTimer = 0;
    let zoomRerenderCount = 0;
    let zoomRerenderTotalMs = 0;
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
    function queueAnnotationLayerRefresh(delay = 650) {
        if (typeof window === 'undefined' || typeof window.__pdfRefreshLoadedAnnotationLayers !== 'function')
            return;
        if (annotationLayerRefreshTimer) {
            clearTimeout(annotationLayerRefreshTimer);
            annotationLayerRefreshTimer = 0;
        }
        annotationLayerRefreshTimer = window.setTimeout(() => {
            annotationLayerRefreshTimer = 0;
            const out = document.getElementById('outputContainer');
            if (!out) return;
            try {
                window.__pdfRefreshLoadedAnnotationLayers(out);
            }
            catch (_) { /* non-fatal */ }
        }, Math.max(0, delay || 0));
    }
    function isPdfTextboxEditingActive() {
        if (typeof document === 'undefined')
            return false;
        if (typeof window !== 'undefined' && window.editorV2 && window.editorV2.activeTextbox)
            return true;
        // Authoritative source: the textbox editor's own active overlay state.
        // Focus alone is unreliable — pinch gestures, panel clicks, and a
        // host of other interactions move document.activeElement out of the
        // .txt-edit-wrap while the user is clearly still editing.
        if (typeof window !== 'undefined'
            && typeof window.__pdfHasActiveTextboxOverlay === 'function'
            && window.__pdfHasActiveTextboxOverlay()) {
            return true;
        }
        const active = document.activeElement;
        if (active && active.closest && active.closest('.txt-edit-wrap')) return true;
        // Last-resort DOM check: an overlay may exist even if it isn't focused.
        // Committed overlays (data-committed-hitbox) are not "active editing" — don't block zoom refresh.
        return !!document.querySelector('.txt-edit-wrap:not([data-committed-hitbox])');
    }
    function clearSharpZoomOverlays() {
        if (typeof document === 'undefined')
            return;
        document.querySelectorAll('canvas.pdf-viewport-rerender-canvas').forEach((canvas) => {
            if (canvas.parentNode)
                canvas.parentNode.removeChild(canvas);
        });
    }
    function queueTextLayerRefresh(force = false) {
        if (typeof window !== 'undefined' && window.__PDF_JSON_EDIT_MODE_ACTIVE === true) {
            clearSharpZoomOverlays();
            return;
        }
        if (isPdfTextboxEditingActive()) {
            clearSharpZoomOverlays();
            return;
        }
        if (textLayerRefreshTimer) {
            clearTimeout(textLayerRefreshTimer);
            textLayerRefreshTimer = 0;
        }
        const run = () => {
            textLayerRefreshTimer = 0;
            // A queued rerender may fire after the user enters edit mode (the
            // initial bail-out only checked at schedule time). Re-check here
            // so we don't tear down the textbox layers underneath an active
            // overlay, which causes text to disappear/reflow on zoom.
            if (isPdfTextboxEditingActive()) {
                clearSharpZoomOverlays();
                textLayerRefreshPending = false;
                return;
            }
            if (textLayerRefreshInFlight) {
                textLayerRefreshPending = true;
                return;
            }
            const currentScale = Number(window.__PDF_LAST_VIEW_SCALE) || null;
            if (!force && currentScale && !scaleChangeIsSignificant(currentScale)) return;
            const out = document.getElementById('outputContainer');
            if (!out) return;
            // Continuous mode: rerender every visible .pdf-page (each has its own rerender hooks).
            // Single-page mode: outputContainer itself carries the rerender hooks.
            const targets = [];
            if (typeof window !== 'undefined' && window.__continuousMode) {
                const wrapper = document.getElementById('viewportWrapper');
                const wrapRect = wrapper ? wrapper.getBoundingClientRect() : null;
                const pages = out.querySelectorAll('.pdf-page[data-render-state="rendered"]');
                pages.forEach((pg) => {
                    if (typeof pg.__pdfRerenderTextLayer !== 'function' &&
                        typeof pg.__pdfRerenderFullPage !== 'function') return;
                    if (wrapRect) {
                        const r = pg.getBoundingClientRect();
                        if (r.bottom < wrapRect.top - 200 || r.top > wrapRect.bottom + 200) return;
                    }
                    targets.push(pg);
                });
            } else if (typeof out.__pdfRerenderTextLayer === 'function' || typeof out.__pdfRerenderFullPage === 'function') {
                targets.push(out);
            }
            if (!targets.length) return;
            textLayerRefreshInFlight = true;
            textLayerRefreshPending = false;
            if (currentScale) lastRenderedScale = currentScale;
            const onDone = () => {
                textLayerRefreshInFlight = false;
                // Re-crisp annotation layers at the new zoom (they lay out in page
                // space but back onto a resolution-scaled canvas).
                if (typeof window !== 'undefined' && typeof window.__pdfRefreshAnnotationLayers === 'function') {
                    try { window.__pdfRefreshAnnotationLayers(); } catch (_) {}
                }
                const nextScale = Number(window.__PDF_LAST_VIEW_SCALE) || null;
                if (textLayerRefreshPending || (nextScale && scaleChangeIsSignificant(nextScale))) {
                    textLayerRefreshPending = false;
                    queueTextLayerRefresh(true);
                }
            };
            try {
                const rerenderStart = (typeof performance !== 'undefined' && performance.now)
                    ? performance.now()
                    : Date.now();
                const calls = targets.map((node) => {
                    const pageLabel = node && node.dataset && node.dataset.pageIndex != null
                        ? `p${Number(node.dataset.pageIndex) + 1}`
                        : 'page';
                    const pageStart = (typeof performance !== 'undefined' && performance.now)
                        ? performance.now()
                        : Date.now();
                    // In edit mode the visible text lives on the dedicated textbox
                    // overlay canvases, which __pdfRerenderTextLayer sizes by the
                    // current view scale. __pdfRerenderFullPage only refreshes the
                    // viewport-rerender base canvas (text-free in edit mode), so
                    // preferring it leaves textbox canvases at their old (now
                    // blurry) bitmap size when the user zooms in.
                    const editModeActive = typeof window !== 'undefined' &&
                        window.__PDF_EDIT_MODE_ENABLED === true &&
                        window.__PDF_JSON_EDIT_MODE_ACTIVE !== true;
                    const preferTextLayer = editModeActive
                        && typeof node.__pdfRerenderTextLayer === 'function';
                    const rerender = preferTextLayer
                        ? node.__pdfRerenderTextLayer
                        : (typeof node.__pdfRerenderFullPage === 'function'
                            ? node.__pdfRerenderFullPage
                            : node.__pdfRerenderTextLayer);
                    const options = {
                        fast: true,
                        visibleOnly: rerender === node.__pdfRerenderFullPage
                    };
                    try {
                        return Promise.resolve(rerender.call(node, options)).then(
                            (value) => {
                                try {
                                    if (typeof window !== 'undefined'
                                        && typeof window.__pdfReapplyEditOverlayHiding === 'function') {
                                        window.__pdfReapplyEditOverlayHiding(node);
                                    }
                                } catch (_) {}
                                const pageEnd = (typeof performance !== 'undefined' && performance.now)
                                    ? performance.now()
                                    : Date.now();
                                return { pageLabel, ms: pageEnd - pageStart, ok: true, value };
                            },
                            (err) => {
                                const pageEnd = (typeof performance !== 'undefined' && performance.now)
                                    ? performance.now()
                                    : Date.now();
                                return { pageLabel, ms: pageEnd - pageStart, ok: false, err };
                            }
                        );
                    }
                    catch (err) {
                        const pageEnd = (typeof performance !== 'undefined' && performance.now)
                            ? performance.now()
                            : Date.now();
                        return Promise.resolve({ pageLabel, ms: pageEnd - pageStart, ok: false, err });
                    }
                });
                Promise.all(calls).then((results) => {
                    const rerenderEnd = (typeof performance !== 'undefined' && performance.now)
                        ? performance.now()
                        : Date.now();
                    const totalMs = rerenderEnd - rerenderStart;
                    zoomRerenderCount++;
                    zoomRerenderTotalMs += totalMs;
                    const perPage = (Array.isArray(results) ? results : [])
                        .map((r) => `${r.pageLabel}=${Math.round(r.ms)}ms${r.ok ? '' : ' failed'}`)
                        .join(', ');
                    console.log(`[ZoomRerender] total=${Math.round(totalMs)}ms zoom#${zoomRerenderCount} cumulative=${Math.round(zoomRerenderTotalMs)}ms scale=${currentScale || 'n/a'} pages=${targets.length}${perPage ? ` per-page: ${perPage}` : ''}`);
                    onDone();
                }, () => {
                    const rerenderEnd = (typeof performance !== 'undefined' && performance.now)
                        ? performance.now()
                        : Date.now();
                    const totalMs = rerenderEnd - rerenderStart;
                    zoomRerenderCount++;
                    zoomRerenderTotalMs += totalMs;
                    console.log(`[ZoomRerender] total=${Math.round(totalMs)}ms zoom#${zoomRerenderCount} cumulative=${Math.round(zoomRerenderTotalMs)}ms scale=${currentScale || 'n/a'} pages=${targets.length} failed`);
                    onDone();
                });
            }
            catch (_) {
                onDone();
            }
        };
        if (force) {
            run();
            return;
        }
        textLayerRefreshTimer = window.setTimeout(run, 500);
    }
    function detectPageSize(out) {
        if (!out)
            return { w: 1024, h: 1024 };
        const cached = out.__pdfDetectedPageSize;
        // Windowed (virtualized) mode: the set of materialized pages changes as the
        // user scrolls, so measuring "the first page" gives a DIFFERENT size over
        // time — that jitter kept changing the fit scale, which re-triggered
        // annotation-layer refreshes and, on huge PDFs, ran the tab out of memory.
        // Lock the fit reference to the first page size we ever measure per doc.
        const virtActive = typeof window !== 'undefined' && window.__kpVirtual && window.__kpVirtual.active;
        if (virtActive && out.__pdfVirtualPageSize && window.__KP_VIRT_ANTISTORM !== false) {
            return out.__pdfVirtualPageSize;
        }
        // Prefer a real page card. In windowed (virtualized) mode the first child
        // is a spacer div, and out.style has no width/height, so the old
        // firstElementChild path fell through to out.scrollHeight — the entire
        // multi-million-px virtual scroll area — making fit-page compute a
        // near-zero scale (pages opened at the minimum ~5-8% zoom).
        const first = out.querySelector('.pdf-page') || out.firstElementChild;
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
        // Lock the windowed-mode fit reference the first time we measure a real
        // page card (not the scrollHeight fallback), so later reconciles don't
        // change the fit scale (see the guard at the top of this function).
        if (virtActive && !out.__pdfVirtualPageSize && first && first.classList && first.classList.contains('pdf-page') && w && h) {
            out.__pdfVirtualPageSize = value;
        }
        return value;
    }
    // Height actually available to one page in fit-height / fit-page modes.
    // The generic vh (clientHeight - 2*ZS.padding) ignores the real chrome
    // around a page in the continuous stack — the wrapper's own CSS padding
    // plus the layout gap above the first page card. Scaling by vh made the
    // page taller than the space it gets, so "Fit Height" showed the page
    // shifted down with its bottom clipped.
    function fitAvailableHeight(wrap, out, vh) {
        if (typeof window === 'undefined' || !window.__continuousMode)
            return vh;
        try {
            const cs = getComputedStyle(wrap);
            let chrome = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
            const pg = out.querySelector('.pdf-page');
            if (pg) {
                // normalize by the current transform scale — rects are visual
                const outRect = out.getBoundingClientRect();
                const pgRect = pg.getBoundingClientRect();
                const curScale = out.offsetHeight ? (outRect.height / out.offsetHeight) : 1;
                chrome += Math.max(0, (pgRect.top - outRect.top) / (curScale || 1));
            }
            const usable = wrap.clientHeight - chrome;
            if (usable > 0)
                return usable;
        }
        catch (_) { }
        return vh;
    }
    window.fitPDFViewport = function fitPDFViewport() {
        const wrap = document.getElementById('viewportWrapper');
        const out = document.getElementById('outputContainer');
        if (!wrap || !out)
            return;
        const { w: pageW, h: pageH } = detectPageSize(out);
        const vw = wrap.clientWidth - ZS.padding * 2;
        const vh = wrap.clientHeight - ZS.padding * 2;
        // Guard: zero viewport dimensions (e.g. during fullscreen transition) would
        // compute scale(0) making pages invisible. Skip until dimensions settle.
        if (!vw || !vh || !pageW || !pageH)
            return;
        let S;
        if (ZS.mode === 'fit-width')
            S = vw / pageW;
        else if (ZS.mode === 'fit-height')
            S = fitAvailableHeight(wrap, out, vh) / pageH;
        else if (ZS.mode === 'custom')
            S = ZS.zoom;
        else
            S = Math.min(vw / pageW, fitAvailableHeight(wrap, out, vh) / pageH);
        // fit-page = scale the whole page to fill the viewport (no 1x cap), so
        // both dimensions are visible and the page isn't left tiny.
        S = clamp(S, ZS.min, ZS.max);
        if (typeof window !== 'undefined') {
            window.__PDF_LAST_VIEW_SCALE = S;
        }
        if (S <= 1.01) {
            restore1xRenderCaches();
        }
        // In continuous-scroll mode (multi-page stack), let flex layout center the
        // pages and let the viewport handle vertical scroll. Only apply the scale
        // (anchored to top-center) — no translate that would offset the whole stack.
        if (typeof window !== 'undefined' && window.__continuousMode) {
            // Mobile: anchor top-left so zoomed-in content stays fully reachable
            // by native touch scrolling (a centered origin puts the left overflow
            // at negative scroll offsets, unreachable by touch), and CENTER the
            // stack with an explicit translate whenever the scaled content is
            // narrower than the viewport — otherwise pinch-out parked the
            // document against the left edge.
            const mobileViewport = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 768px)').matches;
            if (mobileViewport) {
                // Measure the actual PAGE CARD, not the container: #outputContainer
                // is width:100%, so its offsetWidth is just the wrapper width and
                // the old math ignored where the page really sits — with flex
                // centering an over-wide card even lands at NEGATIVE offsetLeft
                // (the classic centering data-loss), which parked the document
                // off the left screen edge at several zoom states.
                let contentW = 0;
                let contentLeft = 0;
                for (const el of out.children) {
                    if (el.offsetWidth > contentW) { contentW = el.offsetWidth; contentLeft = el.offsetLeft; }
                }
                if (!contentW) { contentW = out.offsetWidth; contentLeft = 0; }
                const scaledW = contentW * S;
                const freeW = wrap.clientWidth - scaledW;
                const cx = (freeW > 0 ? Math.floor(freeW / 2) : 0) - Math.round(contentLeft * S);
                out.style.transformOrigin = 'top left';
                out.style.transform = `translate(${cx}px, 0) scale(${S})`;
                // Content fits: clear any stale horizontal pan from a prior zoom.
                if (freeW >= 0 && wrap.scrollLeft !== 0) wrap.scrollLeft = 0;
            } else {
                // Desktop continuous: same translate+scale logic as the mobile
                // path so that wide/zoomed-in content is reachable from BOTH
                // sides. A pure top-center scale parks the left overflow at
                // negative scroll offsets (only right side scrollable).
                let contentW = 0;
                let contentLeft = 0;
                for (const el of out.children) {
                    if (el.offsetWidth > contentW) { contentW = el.offsetWidth; contentLeft = el.offsetLeft; }
                }
                if (!contentW) { contentW = out.offsetWidth; contentLeft = 0; }
                const scaledW = contentW * S;
                const freeW = wrap.clientWidth - scaledW;
                if (freeW >= 0) {
                    // Content fits: center with top-center origin, clear stale pan.
                    PDFPan.x = 0;
                    out.style.transformOrigin = 'top center';
                    out.style.transform = S === 1 ? '' : `scale(${S})`;
                } else {
                    // Content wider than viewport: clamp PDFPan.x to [freeW, 0]
                    // (0 = leftmost view, freeW = rightmost). Default to
                    // freeW/2 (centered) so user can pan left AND right.
                    PDFPan.x = Math.max(freeW, Math.min(0, (PDFPan.x || freeW / 2)));
                    const cx = Math.floor(PDFPan.x) - Math.round(contentLeft * S);
                    out.style.transformOrigin = 'top left';
                    out.style.transform = `translate(${cx}px, 0) scale(${S})`;
                }
            }
        } else {
            // Single-page mode: classic centered transform.
            const tx = Math.floor((wrap.clientWidth - pageW * S) / 2) + (PDFPan.x || 0);
            const ty = Math.floor((wrap.clientHeight - pageH * S) / 2) + (PDFPan.y || 0);
            out.style.transformOrigin = 'left top';
            out.style.transform = `translate(${tx}px, ${ty}px) scale(${S})`;
        }
        if (Math.abs((lastTextLayerScale || 0) - S) > 0.001) {
            lastTextLayerScale = S;
            queueAnnotationLayerRefresh();
            if (S > 1.01) {
                queueTextLayerRefresh();
            }
            // Continuous-mode pages render capped at 1.5x then CSS-scale; re-render
            // the visible ones sharp once the zoom settles (debounced).
            if (typeof window !== 'undefined' && window.__continuousMode &&
                typeof window.__pdfRefreshContinuousSharpness === 'function') {
                window.__pdfRefreshContinuousSharpness(300);
            }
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
    function zoomAtPoint(clientX, clientY, factor, options = null) {
        if (typeof window !== 'undefined'
            && window.editorV2
            && window.editorV2.editMode
            && typeof window.editorV2.notifyZoomInteraction === 'function') {
            window.editorV2.notifyZoomInteraction();
        }
        if (isPdfTextboxEditingActive()) {
            clearSharpZoomOverlays();
        }
        const wrap = document.getElementById('viewportWrapper');
        const out = document.getElementById('outputContainer');
        // Continuous-mode anchor: remember which page (and where within it) sits
        // under the cursor so we can restore that anchor after the new transform
        // — otherwise scaling from top-center slides the current page out of view.
        let anchorPage = null;
        let anchorFraction = 0;
        if (typeof window !== 'undefined' && window.__continuousMode && wrap) {
            const pageNodes = out ? out.querySelectorAll('.pdf-page') : [];
            let bestDist = Infinity;
            for (const pg of pageNodes) {
                const r = pg.getBoundingClientRect();
                const center = (r.top + r.bottom) / 2;
                const d = Math.abs(center - clientY);
                if (d < bestDist) { bestDist = d; anchorPage = pg; }
            }
            if (anchorPage) {
                const r = anchorPage.getBoundingClientRect();
                anchorFraction = r.height ? (clientY - r.top) / r.height : 0;
            }
        }
        const { w: pageW, h: pageH } = detectPageSize(out);
        const rect = wrap.getBoundingClientRect();
        const vw = wrap.clientWidth - ZS.padding * 2;
        const vh = wrap.clientHeight - ZS.padding * 2;
        let S;
        if (ZS.mode === 'fit-width')
            S = vw / pageW;
        else if (ZS.mode === 'fit-height')
            S = fitAvailableHeight(wrap, out, vh) / pageH;
        else if (ZS.mode === 'custom')
            S = ZS.zoom;
        else
            S = Math.min(vw / pageW, fitAvailableHeight(wrap, out, vh) / pageH);
        S = clamp(S, ZS.min, ZS.max);
        // Convert point to page space
        const px = clientX - rect.left - (wrap.clientWidth - pageW * S) / 2 - (PDFPan.x || 0);
        const py = clientY - rect.top - (wrap.clientHeight - pageH * S) / 2 - (PDFPan.y || 0);
        const fx = px / S, fy = py / S;
        // Apply zoom
        ZS.mode = 'custom';
        const useSnap = !(options && options.snap === false);
        const newS = useSnap ? snapZoomScale(S, factor) : clamp(S * factor, ZS.min, ZS.max);
        ZS.zoom = newS;
        // Keep focus point under cursor — single-page mode only. In continuous
        // mode the vertical anchor is restored via scrollTop below and horizontal
        // pan (PDFPan.x) is managed independently; applying single-page translate
        // math here would push PDFPan.x out of range.
        if (!(typeof window !== 'undefined' && window.__continuousMode)) {
            const nx = fx * newS - px;
            const ny = fy * newS - py;
            PDFPan.x -= nx;
            PDFPan.y -= ny;
        }
        window.fitPDFViewport();
        if (anchorPage && wrap) {
            const r = anchorPage.getBoundingClientRect();
            const newAnchorY = r.top + r.height * anchorFraction;
            const delta = newAnchorY - clientY;
            if (delta) wrap.scrollTop += delta;
        }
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
    // Continuous (unsnapped) zoom for pinch gestures: preset-step snapping
    // turns a gentle pinch into whole-step jumps.
    window.zoomAtPointRaw = (clientX, clientY, factor) => {
        zoomAtPoint(clientX, clientY, factor, { snap: false });
    };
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
        // Initial view: scale the whole page to fit the viewport.
        window.fitPage();
        burstRefit();
    };
    // A page that finishes rendering AFTER a scroll settles (continuous-mode lazy
    // render) shows via the CSS scale transform at base resolution — blurry when
    // zoomed in — and no scroll event fires to re-crisp it. Debounce a sharp
    // refresh after such renders so newly-materialised pages sharpen on their own.
    let postRenderSharpTimer = 0;
    function schedulePostRenderSharpRefresh() {
        if (postRenderSharpTimer) return;
        postRenderSharpTimer = window.setTimeout(() => {
            postRenderSharpTimer = 0;
            const wrapper = document.getElementById('viewportWrapper');
            if (wrapper && scrollNeedsSharpOverlayRefresh(wrapper)) {
                queueTextLayerRefresh(true);
            }
        }, 350);
    }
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
                renderResult = await originalRenderPage.apply(this, args);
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
                    const needsDoFallback = (() => {
                        if (forceDoPass || !hasPrimaryDoHandling)
                            return true;
                        // Auto "blank-canvas" fallback is disabled by default because it
                        // can false-positive on light pages and double-paint XObjects.
                        // Enable explicitly only when needed for troubleshooting.
                        const allowAutoFallback = !!window.PDF_AUTO_XOBJECT_DO_FALLBACK;
                        if (!allowAutoFallback)
                            return false;
                        if (typeof pageData.content !== 'string' || pageData.content.indexOf('Do') === -1)
                            return false;
                        const canvas = resolveCanvasElement(renderResult, args[1]);
                        return canvasLooksBlankOrWhite(canvas);
                    })();
                    if (needsDoFallback) {
                        await runXObjectDoPass(pageData, renderResult, args[1]);
                        await runSimpleVectorTextFallback(pageData, renderResult, args[1]);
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
            if (renderResult && typeof renderResult.ok === 'boolean') {
                renderResult.ms = _renderMs || undefined;
                renderResult.duration = _renderMs || renderResult.duration;
            }
            try {
                renderObjectPngLayers(pageData, renderResult, args[1]);
            }
            catch (err) {
                console.warn('[ObjectLayers] Failed to build per-object PNG layers:', err);
            }
            // Export/headless rendering uses an offscreen stage and does not
            // change the live viewport. Re-fitting here forces layout and page
            // size detection once per exported page for no visual effect.
            if (!pageData || pageData.renderIntent !== 'export') {
                burstRefit();
                // After a genuine page render (not the crisp overlay pass itself),
                // sharpen it if we're zoomed in — catches lazily-rendered pages that
                // materialise after a scroll has already settled.
                const ri = pageData && pageData.renderIntent;
                if (ri !== 'viewport-overlay' &&
                    typeof window !== 'undefined' && window.__continuousMode &&
                    (Number(window.__PDF_LAST_VIEW_SCALE) || 1) > 1.01) {
                    schedulePostRenderSharpRefresh();
                }
            }
            return renderResult;
        };
    }
    const outEl = document.getElementById('outputContainer');
    if (outEl && 'MutationObserver' in window) {
        const mo = new MutationObserver(() => {
            // The windowed (virtualized) renderer constantly adds/removes page
            // divs and resizes spacers as the user scrolls. Refitting on every one
            // of those mutations drove a fitPDFViewport → annotation-layer refresh
            // storm that re-decoded streams until the tab ran out of memory on very
            // large PDFs (blanking text). Windowing changes never alter the page
            // geometry that fit depends on, so skip the refit while it's churning.
            const virtBusy = window.__KP_VIRT_ANTISTORM !== false &&
                typeof window.__kpVirtualMutatingUntil === 'number' &&
                performance.now() < window.__kpVirtualMutatingUntil;
            if (virtBusy)
                return;
            const z = window.getPDFZoom();
            if (z.mode !== 'custom')
                burstRefit();
        });
        mo.observe(outEl, { childList: true, subtree: true, attributes: true });
    }
    function pageNeedsSharpOverlayRefresh(pageNode, wrapper) {
        if (!pageNode || !wrapper || typeof pageNode.getBoundingClientRect !== 'function')
            return false;
        if (typeof pageNode.__pdfRerenderFullPage !== 'function')
            return false;
        const overlay = pageNode.querySelector && pageNode.querySelector('canvas.pdf-viewport-rerender-canvas');
        const pageRect = pageNode.getBoundingClientRect();
        const wrapRect = wrapper.getBoundingClientRect();
        const left = Math.max(pageRect.left, wrapRect.left);
        const top = Math.max(pageRect.top, wrapRect.top);
        const right = Math.min(pageRect.right, wrapRect.right);
        const bottom = Math.min(pageRect.bottom, wrapRect.bottom);
        if (!(right > left && bottom > top))
            return false;
        if (!overlay || typeof overlay.getBoundingClientRect !== 'function')
            return true;
        // Scale-stale overlay: it may still cover the visible region but was
        // rasterised at a lower zoom, so it is blurry now. Re-crisp it.
        const overlayScale = parseFloat(overlay.dataset && overlay.dataset.renderScale);
        const viewScale = Number(window.__PDF_LAST_VIEW_SCALE) || 1;
        if (Number.isFinite(overlayScale) && overlayScale > 0 && viewScale / overlayScale >= RENDER_SCALE_RATIO) {
            return true;
        }
        const overlayRect = overlay.getBoundingClientRect();
        const tolerance = 2;
        return overlayRect.left > left + tolerance ||
            overlayRect.top > top + tolerance ||
            overlayRect.right < right - tolerance ||
            overlayRect.bottom < bottom - tolerance;
    }
    function scrollNeedsSharpOverlayRefresh(wrapper) {
        const scale = Number(window.__PDF_LAST_VIEW_SCALE) || 1;
        if (!(scale > 1.01))
            return false;
        const out = document.getElementById('outputContainer');
        if (!out)
            return false;
        if (typeof window !== 'undefined' && window.__continuousMode) {
            const pages = out.querySelectorAll('.pdf-page[data-render-state="rendered"]');
            for (const pg of pages) {
                if (pageNeedsSharpOverlayRefresh(pg, wrapper))
                    return true;
            }
            return false;
        }
        return pageNeedsSharpOverlayRefresh(out, wrapper);
    }
    function restore1xRenderCaches() {
        const out = document.getElementById('outputContainer');
        if (!out)
            return;
        if (typeof window !== 'undefined' && window.__PDF_EDIT_MODE_ENABLED === true) {
            // In edit mode the main canvas is rendered text-free (layerMode='base');
            // text lives on dedicated overlay layers. The 1x cache may be stale from
            // a prior view-mode render with text baked in — restoring it would
            // re-paint the original text underneath the editable overlay.
            return;
        }
        const restore = (node) => {
            if (node && typeof node.__pdfRestore1xRenderCache === 'function') {
                try { node.__pdfRestore1xRenderCache(); } catch (_) { }
            }
        };
        if (typeof window !== 'undefined' && window.__continuousMode) {
            out.querySelectorAll('.pdf-page').forEach(restore);
        } else {
            restore(out);
        }
    }
    const wrapEl = document.getElementById('viewportWrapper');
    let scrollSharpRefreshTimer = 0;
    let lastScrollSharpRefreshMs = 0;
    if (wrapEl) {
        const scheduleScrollSharpRefresh = (delay) => {
            if (scrollSharpRefreshTimer)
                clearTimeout(scrollSharpRefreshTimer);
            scrollSharpRefreshTimer = window.setTimeout(() => {
                scrollSharpRefreshTimer = 0;
                if (scrollNeedsSharpOverlayRefresh(wrapEl)) {
                    lastScrollSharpRefreshMs = (typeof performance !== 'undefined' && performance.now)
                        ? performance.now()
                        : Date.now();
                    queueTextLayerRefresh(true);
                }
            }, Math.max(0, delay || 0));
        };
        wrapEl.addEventListener('scroll', () => {
            const now = (typeof performance !== 'undefined' && performance.now)
                ? performance.now()
                : Date.now();
            const interval = 240;
            const elapsed = now - lastScrollSharpRefreshMs;
            scheduleScrollSharpRefresh(elapsed >= interval ? 0 : interval - elapsed);
            // Sharpen continuous-mode pages revealed by scrolling while zoomed in.
            if (typeof window !== 'undefined' && window.__continuousMode &&
                (Number(window.__PDF_LAST_VIEW_SCALE) || 1) > 1.05 &&
                typeof window.__pdfRefreshContinuousSharpness === 'function') {
                window.__pdfRefreshContinuousSharpness(350);
            }
        }, { passive: true });
    }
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
            const found = outContainer.querySelector('canvas.pdf-main-canvas') || outContainer.querySelector('canvas');
            if (found)
                return found;
        }
        if (typeof window !== 'undefined' && typeof window.getLastRenderedCanvas === 'function') {
            return window.getLastRenderedCanvas();
        }
        return null;
    }
    function ensureObjectLayerRoot(outContainer) {
        if (!outContainer || typeof outContainer.querySelector !== 'function')
            return null;
        let root = outContainer.querySelector('.pdf-object-layer-root');
        if (!root) {
            root = document.createElement('div');
            root.className = 'pdf-object-layer-root';
            root.style.position = 'absolute';
            root.style.left = '0';
            root.style.top = '0';
            root.style.width = '100%';
            root.style.height = '100%';
            root.style.pointerEvents = 'none';
            root.style.zIndex = '2';
            outContainer.appendChild(root);
        }
        return root;
    }
    function clearObjectLayerRoot(outContainer) {
        if (!outContainer || typeof outContainer.querySelector !== 'function')
            return;
        const root = outContainer.querySelector('.pdf-object-layer-root');
        if (root && root.parentNode) {
            // PERFORMANCE: Return pooled canvases before removing
            const canvases = root.querySelectorAll('canvas');
            canvases.forEach(c => canvasPool.release(c));
            root.parentNode.removeChild(root);
        }
    }
    function setMainCanvasVisible(canvas, visible) {
        if (!canvas || !canvas.style)
            return;
        canvas.style.visibility = visible ? 'visible' : 'hidden';
    }
    function getMainCanvasScale(mainCanvas, outContainer) {
        if (!mainCanvas)
            return { scaleX: 1, scaleY: 1 };
        const cssW = parseFloat(mainCanvas.style.width) || (outContainer && outContainer.offsetWidth) || mainCanvas.width || 1;
        const cssH = parseFloat(mainCanvas.style.height) || (outContainer && outContainer.offsetHeight) || mainCanvas.height || 1;
        const scaleX = (mainCanvas.width && cssW) ? (mainCanvas.width / cssW) : 1;
        const scaleY = (mainCanvas.height && cssH) ? (mainCanvas.height / cssH) : 1;
        return {
            scaleX: Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1,
            scaleY: Number.isFinite(scaleY) && scaleY > 0 ? scaleY : 1
        };
    }
    // PERFORMANCE: Canvas pool to reuse canvas elements and reduce GC pressure
    const canvasPool = {
        pool: [],
        maxSize: 300, // Match maxLayers limit
        acquire(width, height) {
            let canvas = this.pool.pop();
            if (!canvas) {
                canvas = document.createElement('canvas');
                canvas.__pooled = true;
            }
            canvas.width = width;
            canvas.height = height;
            return canvas;
        },
        release(canvas) {
            if (!canvas || !canvas.__pooled)
                return;
            if (this.pool.length < this.maxSize) {
                // Clear canvas context
                const ctx = canvas.getContext('2d');
                if (ctx)
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                this.pool.push(canvas);
            }
        },
        clear() {
            this.pool.length = 0;
        }
    };
    function createPngLayerImage(canvas, bounds, scale) {
        if (!canvas || !bounds || !scale)
            return null;
        const left = Number(bounds.left);
        const top = Number(bounds.top);
        const width = Number(bounds.width);
        const height = Number(bounds.height);
        if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height))
            return null;
        if (!(width > 0.75 && height > 0.75))
            return null;
        const sx = Math.max(0, Math.floor(left * scale.scaleX));
        const sy = Math.max(0, Math.floor(top * scale.scaleY));
        const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil(width * scale.scaleX)));
        const sh = Math.max(1, Math.min(canvas.height - sy, Math.ceil(height * scale.scaleY)));
        if (!(sw > 0 && sh > 0))
            return null;
        const maxPixels = 1024 * 1024;
        let dw = sw;
        let dh = sh;
        const total = sw * sh;
        if (total > maxPixels) {
            const ratio = Math.sqrt(maxPixels / total);
            dw = Math.max(1, Math.floor(sw * ratio));
            dh = Math.max(1, Math.floor(sh * ratio));
        }
        // PERFORMANCE: Use pooled canvas to reduce allocations and GC pressure
        const layerCanvas = canvasPool.acquire(dw, dh);
        const layerCtx = layerCanvas.getContext('2d', { alpha: true }) || layerCanvas.getContext('2d');
        if (!layerCtx)
            return null;
        layerCtx.imageSmoothingEnabled = false;
        layerCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, dw, dh);
        // PERFORMANCE FIX: Always use canvas directly (avoids expensive toDataURL())
        // Previous Edge workaround with toDataURL() was causing 10x slowdown with 100+ layers
        layerCanvas.style.display = 'block';
        layerCanvas.style.width = '100%';
        layerCanvas.style.height = '100%';
        layerCanvas.style.pointerEvents = 'none';
        return layerCanvas;
    }
    function collectTextObjectRects(outContainer) {
        if (!outContainer)
            return [];
        const pushUniqueRects = (items, out, seen) => {
            if (!Array.isArray(items))
                return;
            for (const it of items) {
                if (!it)
                    continue;
                const runIds = Array.isArray(it.runIds) ? it.runIds : [];
                if (runIds.length) {
                    const runKey = runIds
                        .map((id) => Number(id))
                        .filter((id) => Number.isFinite(id))
                        .sort((a, b) => a - b)
                        .join(',');
                    if (runKey) {
                        const keyed = `runs:${runKey}`;
                        if (seen.has(keyed))
                            continue;
                        seen.add(keyed);
                    }
                }
                const b = it.bounds ? it.bounds : it;
                const left = Number(b && b.left);
                const top = Number(b && b.top);
                const width = Number(b && b.width);
                const height = Number(b && b.height);
                if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height))
                    continue;
                if (!(width > 0.75 && height > 0.75))
                    continue;
                const key = `${Math.round(left)}:${Math.round(top)}:${Math.round(width)}:${Math.round(height)}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                out.push({ left, top, width, height, kind: 'text' });
            }
        };
        const out = [];
        const seen = new Set();
        try {
            if (typeof window !== 'undefined' && typeof window.__pdfCollectTextboxes === 'function') {
                const grouped = window.__pdfCollectTextboxes(outContainer);
                pushUniqueRects(grouped, out, seen);
            }
        }
        catch (_) { }
        if (out.length)
            return out;
        const model = outContainer.__pdfTextSelectionModel || null;
        if (model && Array.isArray(model.runs)) {
            pushUniqueRects(model.runs.map((r) => r && r.bounds ? r.bounds : null), out, seen);
        }
        return out;
    }
    function getPdfObjectByRef(pageData, num, gen) {
        const objects = pageData && pageData.objects;
        if (!(objects instanceof Map))
            return null;
        const key = `${Number(num)} ${Number(gen)}`;
        if (objects.has(key))
            return objects.get(key);
        const withR = `${key} R`;
        if (objects.has(withR))
            return objects.get(withR);
        return null;
    }
    function getPdfXObjectSubtypeMap(pageData) {
        const pageDict = String((pageData && pageData.pageDict) || '');
        const resourcesRaw = String((pageData && pageData.resources) || '');
        const candidates = [];
        if (resourcesRaw)
            candidates.push(resourcesRaw);
        if (pageDict)
            candidates.push(pageDict);
        let xobjBody = '';
        for (const src of candidates) {
            const m = String(src).match(/\/XObject\s*<<([\s\S]*?)>>/);
            if (m && m[1]) {
                xobjBody = m[1];
                break;
            }
            const ref = String(src).match(/\/XObject\s+(\d+)\s+(\d+)\s+R/);
            if (ref) {
                const obj = getPdfObjectByRef(pageData, ref[1], ref[2]);
                const dictText = String((obj && (obj.dict || obj.raw)) || '');
                const mRef = dictText.match(/<<([\s\S]*?)>>/);
                if (mRef && mRef[1]) {
                    xobjBody = mRef[1];
                    break;
                }
            }
        }
        if (!xobjBody)
            return null;
        const subtypeMap = new Map();
        const entRe = /\/([A-Za-z0-9._-]+)\s+(\d+)\s+(\d+)\s+R/g;
        let m;
        while ((m = entRe.exec(xobjBody))) {
            const name = String(m[1] || '').replace(/^\//, '');
            if (!name)
                continue;
            const obj = getPdfObjectByRef(pageData, m[2], m[3]);
            const dictText = String((obj && (obj.dict || obj.raw)) || '');
            const subtypeMatch = dictText.match(/\/Subtype\s*\/([A-Za-z0-9._-]+)/);
            const subtype = subtypeMatch && subtypeMatch[1] ? String(subtypeMatch[1]).toLowerCase() : 'unknown';
            subtypeMap.set(name, subtype);
        }
        return subtypeMap.size ? subtypeMap : null;
    }
    function collectXObjectRects(pageData) {
        if (!pageData || typeof pageData.content !== 'string' || !pageData.content.length)
            return [];
        const tokenize = (typeof tokenizePdf === 'function')
            ? tokenizePdf
            : (typeof window !== 'undefined' && typeof window.tokenizePdf === 'function'
                ? window.tokenizePdf
                : null);
        if (!tokenize)
            return [];
        const tokens = tokenize(pageData.content, pageData.contentBytes);
        if (!Array.isArray(tokens) || !tokens.length)
            return [];
        const subtypeMap = getPdfXObjectSubtypeMap(pageData);
        const pageHeight = Math.max(1, Number(pageData.height) || 1);
        const stack = [];
        let ctm = [1, 0, 0, 1, 0, 0];
        const seen = new Set();
        const out = [];
        const multM = (m1, m2) => [
            m1[0] * m2[0] + m1[2] * m2[1],
            m1[1] * m2[0] + m1[3] * m2[1],
            m1[0] * m2[2] + m1[2] * m2[3],
            m1[1] * m2[2] + m1[3] * m2[3],
            m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
            m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
        ];
        const proj = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (!tok || tok.type !== 'operator')
                continue;
            const op = String(tok.value || '');
            if (op === 'q') {
                stack.push(ctm.slice());
                continue;
            }
            if (op === 'Q') {
                ctm = stack.length ? stack.pop() : [1, 0, 0, 1, 0, 0];
                continue;
            }
            if (op === 'cm') {
                const nums = [];
                let ok = true;
                for (let back = 6; back >= 1; back--) {
                    const nTok = tokens[i - back];
                    if (!nTok || nTok.type !== 'number') {
                        ok = false;
                        break;
                    }
                    nums.push(Number(nTok.value) || 0);
                }
                if (ok)
                    ctm = multM(ctm, nums);
                continue;
            }
            if (op !== 'Do')
                continue;
            const nameTok = tokens[i - 1];
            const rawName = nameTok ? String(nameTok.value || '') : '';
            const name = rawName[0] === '/' ? rawName.slice(1) : rawName;
            if (!name)
                continue;
            const subtype = subtypeMap && subtypeMap.get(name) ? String(subtypeMap.get(name)) : 'unknown';
            const kind = subtype === 'image' ? 'image' : 'graphic';
            const p1 = proj(ctm, 0, 0);
            const p2 = proj(ctm, 1, 0);
            const p3 = proj(ctm, 1, 1);
            const p4 = proj(ctm, 0, 1);
            // PERFORMANCE: Direct Math.min/max is faster than apply() for fixed-size arrays
            const left = Math.min(p1[0], p2[0], p3[0], p4[0]);
            const right = Math.max(p1[0], p2[0], p3[0], p4[0]);
            const bottom = Math.min(p1[1], p2[1], p3[1], p4[1]);
            const top = Math.max(p1[1], p2[1], p3[1], p4[1]);
            const width = Math.max(0, right - left);
            const height = Math.max(0, top - bottom);
            if (!(width > 0.75 && height > 0.75))
                continue;
            const localTop = pageHeight - top;
            const key = `${kind}:${Math.round(left)}:${Math.round(localTop)}:${Math.round(width)}:${Math.round(height)}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push({ left, top: localTop, width, height, kind });
        }
        return out;
    }
    function renderObjectPngLayers(pageData, renderResult, outContainer) {
        if (!outContainer || typeof outContainer.querySelector !== 'function')
            return;
        try {
            const editorActive = typeof window !== 'undefined' && window.editorV2 && window.editorV2.activeTextbox;
            if (editorActive) {
                // While actively editing, avoid rebuilding PNG object layers to prevent
                // transient duplicate stacks during click/open and input updates.
                clearObjectLayerRoot(outContainer);
                const mainCanvas = resolveCanvasElement(renderResult, outContainer);
                setMainCanvasVisible(mainCanvas, true);
                return;
            }
        }
        catch (_) { }
        // Keep the live render canvas as the default source of truth.
        // The PNG object-layer snapshot path is useful for debugging, but it can
        // lag or omit vector content and make graphics "appear" only after edit
        // mode temporarily reveals the real canvas.
        const enabled = (typeof window !== 'undefined')
            ? (window.__PDF_OBJECT_LAYER_MODE === true)
            : false;
        const canvas = resolveCanvasElement(renderResult, outContainer);
        if (!enabled || !canvas) {
            setMainCanvasVisible(canvas, true);
            clearObjectLayerRoot(outContainer);
            return;
        }
        const textItems = collectTextObjectRects(outContainer);
        const xobjItems = collectXObjectRects(pageData);
        const items = xobjItems.concat(textItems);
        if (!items.length) {
            setMainCanvasVisible(canvas, true);
            clearObjectLayerRoot(outContainer);
            return;
        }
        const root = ensureObjectLayerRoot(outContainer);
        if (!root) {
            setMainCanvasVisible(canvas, true);
            return;
        }
        root.innerHTML = '';
        const scale = getMainCanvasScale(canvas, outContainer);
        const maxLayers = 300;
        const renderItems = items.slice(0, maxLayers);
        const frag = document.createDocumentFragment();
        let meaningfulArea = 0;
        for (let i = 0; i < renderItems.length; i++) {
            const item = renderItems[i];
            const img = createPngLayerImage(canvas, item, scale);
            if (!img)
                continue;
            const holder = document.createElement('div');
            holder.className = `pdf-object-layer-item pdf-object-layer-${item.kind || 'graphic'}`;
            holder.style.position = 'absolute';
            holder.style.left = `${item.left}px`;
            holder.style.top = `${item.top}px`;
            holder.style.width = `${item.width}px`;
            holder.style.height = `${item.height}px`;
            holder.style.pointerEvents = 'none';
            holder.style.overflow = 'hidden';
            holder.style.zIndex = String(i + 1);
            holder.dataset.layerKind = String(item.kind || 'graphic');
            holder.appendChild(img);
            frag.appendChild(holder);
            meaningfulArea += Math.max(0, Number(item.width) || 0) * Math.max(0, Number(item.height) || 0);
        }
        root.appendChild(frag);
        if (!root.children.length || meaningfulArea < 64) {
            clearObjectLayerRoot(outContainer);
            setMainCanvasVisible(canvas, true);
            return;
        }
        setMainCanvasVisible(canvas, false);
    }
    function canvasLooksBlankOrWhite(canvas) {
        if (!canvas || typeof canvas.getContext !== 'function')
            return false;
        const width = canvas.width | 0;
        const height = canvas.height | 0;
        if (width <= 0 || height <= 0)
            return true;
        const probeSize = Math.max(24, Math.min(96, Math.max(width, height)));
        const probe = document.createElement('canvas');
        probe.width = Math.min(probeSize, width);
        probe.height = Math.min(probeSize, height);
        const probeCtx = probe.getContext('2d', { willReadFrequently: true });
        if (!probeCtx || typeof probeCtx.getImageData !== 'function')
            return false;
        const regionHasInk = (sx, sy, sw, sh) => {
            if (!(sw > 0) || !(sh > 0))
                return false;
            try {
                probeCtx.setTransform(1, 0, 0, 1, 0, 0);
                probeCtx.clearRect(0, 0, probe.width, probe.height);
                probeCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, probe.width, probe.height);
                const data = probeCtx.getImageData(0, 0, probe.width, probe.height).data;
                for (let i = 0; i < data.length; i += 4) {
                    if (data[i + 3] > 8 && (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245)) {
                        return true;
                    }
                }
            }
            catch (_) {
                return false;
            }
            return false;
        };
        try {
            const cols = width > 256 ? 3 : 1;
            const rows = height > 256 ? 3 : 1;
            for (let row = 0; row < rows; row++) {
                for (let col = 0; col < cols; col++) {
                    const sx = Math.floor((col * width) / cols);
                    const sy = Math.floor((row * height) / rows);
                    const ex = Math.floor(((col + 1) * width) / cols);
                    const ey = Math.floor(((row + 1) * height) / rows);
                    if (regionHasInk(sx, sy, Math.max(1, ex - sx), Math.max(1, ey - sy))) {
                        return false;
                    }
                }
            }
            if (regionHasInk(0, 0, width, height)) {
                return false;
            }
        }
        catch (_) {
            return false;
        }
        return true;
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
        const xObjectBoxes = [];
        let currentMatrix = PDF_CT_IDENTITY.slice();
        let currentPath = [];
        let currentClipPath = null;
        const toMatrix = (values) => {
            return [values[0], values[1], values[2], values[3], values[4], values[5]];
        };
        const projectPoint = (matrix, x, y) => {
            const m = matrix || PDF_CT_IDENTITY;
            return [
                m[0] * x + m[2] * y + m[4],
                m[1] * x + m[3] * y + m[5]
            ];
        };
        const clonePath = (path) => Array.isArray(path) ? path.map((seg) => (Object.assign({}, seg))) : null;
        const pushRectPath = (x, y, w, h) => {
            const p1 = projectPoint(currentMatrix, x, y);
            const p2 = projectPoint(currentMatrix, x + w, y);
            const p3 = projectPoint(currentMatrix, x + w, y + h);
            const p4 = projectPoint(currentMatrix, x, y + h);
            currentPath.push({ t: 'm', x: p1[0], y: p1[1] });
            currentPath.push({ t: 'l', x: p2[0], y: p2[1] });
            currentPath.push({ t: 'l', x: p3[0], y: p3[1] });
            currentPath.push({ t: 'l', x: p4[0], y: p4[1] });
            currentPath.push({ t: 'h' });
        };
        const replayPath = (path) => {
            if (!Array.isArray(path) || !path.length)
                return false;
            ctx.beginPath();
            for (const seg of path) {
                if (!seg)
                    continue;
                if (seg.t === 'm')
                    ctx.moveTo(seg.x, seg.y);
                else if (seg.t === 'l')
                    ctx.lineTo(seg.x, seg.y);
                else if (seg.t === 'h')
                    ctx.closePath();
            }
            return true;
        };
        const pathBounds = (path) => {
            if (!Array.isArray(path) || !path.length)
                return null;
            const xs = [];
            const ys = [];
            for (const seg of path) {
                if (!seg || !Number.isFinite(seg.x) || !Number.isFinite(seg.y))
                    continue;
                xs.push(seg.x);
                ys.push(seg.y);
            }
            if (!xs.length || !ys.length)
                return null;
            return {
                left: Math.min.apply(Math, xs),
                right: Math.max.apply(Math, xs),
                bottom: Math.min.apply(Math, ys),
                top: Math.max.apply(Math, ys)
            };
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
                stack.push({
                    matrix: currentMatrix.slice(),
                    clipPath: clonePath(currentClipPath)
                });
                continue;
            }
            if (tok.value === 'Q') {
                const state = stack.length ? stack.pop() : null;
                currentMatrix = state && state.matrix ? state.matrix : PDF_CT_IDENTITY.slice();
                currentClipPath = state ? clonePath(state.clipPath) : null;
                currentPath = [];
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
            if (tok.value === 'm') {
                const nums = fallbackReadPreviousNumbers(tokens, i);
                if (nums.length >= 2) {
                    const pt = projectPoint(currentMatrix, nums[nums.length - 2], nums[nums.length - 1]);
                    currentPath.push({ t: 'm', x: pt[0], y: pt[1] });
                }
                continue;
            }
            if (tok.value === 'l') {
                const nums = fallbackReadPreviousNumbers(tokens, i);
                if (nums.length >= 2) {
                    const pt = projectPoint(currentMatrix, nums[nums.length - 2], nums[nums.length - 1]);
                    currentPath.push({ t: 'l', x: pt[0], y: pt[1] });
                }
                continue;
            }
            if (tok.value === 're') {
                const nums = fallbackReadPreviousNumbers(tokens, i);
                if (nums.length >= 4)
                    pushRectPath(nums[nums.length - 4], nums[nums.length - 3], nums[nums.length - 2], nums[nums.length - 1]);
                continue;
            }
            if (tok.value === 'h') {
                currentPath.push({ t: 'h' });
                continue;
            }
            if (tok.value === 'W' || tok.value === 'W*') {
                currentClipPath = clonePath(currentPath);
                continue;
            }
            if (tok.value === 'n') {
                currentPath = [];
                continue;
            }
            if (tok.value === 'Do') {
                const name = readName(tokens[i - 1]);
                if (!name)
                    continue;
                try {
                    const p1 = projectPoint(currentMatrix, 0, 0);
                    const p2 = projectPoint(currentMatrix, 1, 0);
                    const p3 = projectPoint(currentMatrix, 1, 1);
                    const p4 = projectPoint(currentMatrix, 0, 1);
                    // PERFORMANCE: Direct Math.min/max is faster than apply() for fixed-size arrays
                    const imageBounds = {
                        name,
                        left: Math.min(p1[0], p2[0], p3[0], p4[0]),
                        right: Math.max(p1[0], p2[0], p3[0], p4[0]),
                        bottom: Math.min(p1[1], p2[1], p3[1], p4[1]),
                        top: Math.max(p1[1], p2[1], p3[1], p4[1])
                    };
                    const clipBounds = pathBounds(currentClipPath);
                    xObjectBoxes.push(Object.assign({}, imageBounds, clipBounds || {}));
                    if (currentClipPath && replayPath(currentClipPath)) {
                        ctx.save();
                        ctx.clip();
                        await window.__pdfDrawXObject(name, ctx, currentMatrix.slice());
                        ctx.restore();
                    }
                    else {
                        await window.__pdfDrawXObject(name, ctx, currentMatrix.slice());
                    }
                }
                catch (err) {
                    console.warn('[XObjectDoPass] Failed to draw XObject', name, err);
                }
            }
        }
        ctx.restore();
        canvas.__pdfXObjectBoxes = xObjectBoxes;
        if (renderResult && typeof renderResult === 'object')
            renderResult.__pdfXObjectBoxes = xObjectBoxes;
    }
    if (typeof window !== 'undefined') {
        window.runXObjectDoPass = runXObjectDoPass;
    }
    function fallbackBytesFromToken(tok) {
        if (!tok)
            return new Uint8Array(0);
        if (tok.type === 'hexstring' && tok.bytes instanceof Uint8Array)
            return tok.bytes;
        if (tok.type === 'string') {
            const value = tok.value || '';
            const out = new Uint8Array(value.length);
            for (let i = 0; i < value.length; i++)
                out[i] = value.charCodeAt(i) & 255;
            return out;
        }
        return new Uint8Array(0);
    }
    function fallbackReadPreviousNumbers(tokens, opIndex) {
        const values = [];
        let j = opIndex - 1;
        while (j >= 0 && tokens[j] && tokens[j].type === 'number') {
            values.unshift(Number(tokens[j].value) || 0);
            j--;
        }
        return values;
    }
    function fallbackTokenName(tok) {
        if (!tok)
            return '';
        const raw = tok.value !== undefined ? tok.value : tok;
        return String(raw || '').replace(/^\//, '');
    }
    function fallbackNormalizeFontName(raw) {
        return String(raw || '')
            .replace(/^\//, '')
            .replace(/^[A-Z]{6}\+/, '')
            .trim();
    }
    async function runSimpleVectorTextFallback(pageData, renderResult, outContainer) {
        if (!pageData || typeof pageData.content !== 'string' || !pageData.content.length)
            return;
        const omitRunIds = pageData && pageData.omitRunIds;
        const hasOmittedRuns = Array.isArray(omitRunIds)
            ? omitRunIds.length > 0
            : !!(omitRunIds && typeof omitRunIds.size === 'number' && omitRunIds.size > 0);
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
                : (typeof window !== 'undefined' && typeof window.tokenize === 'function'
                    ? window.tokenize
                    : null));
        if (!tokenize || typeof multiplyMatrix !== 'function' || typeof transformPoint !== 'function')
            return;
        const tokens = tokenize(pageData.content, pageData.contentBytes);
        if (!Array.isArray(tokens) || !tokens.length)
            return;
        const pageWidth = Math.max(1, Number(pageData.width) || 0);
        const pageHeight = Math.max(1, Number(pageData.height) || 0);
        if (!pageWidth || !pageHeight)
            return;
        const fontMapBuilder = (typeof buildFontMapFromCache === 'function')
            ? buildFontMapFromCache
            : (typeof window !== 'undefined' && typeof window.buildFontMapFromCache === 'function'
                ? window.buildFontMapFromCache
                : null);
        const parsedFonts = fontMapBuilder ? fontMapBuilder(pageData.fontCache || new Map()) : {};
        const fontCache = pageData.fontCache || new Map();
        const getFontEntrySimple = (fontName) => {
            if (fontName && parsedFonts && parsedFonts[fontName])
                return parsedFonts[fontName];
            if (fontName && fontCache && typeof fontCache.get === 'function') {
                const raw = fontCache.get(fontName);
                if (raw)
                    return { pdf: raw };
            }
            return null;
        };
        const decodeTextTokenSimple = (tok, fontName) => {
            const fontEntry = getFontEntrySimple(fontName);
            const pdfFont = (fontEntry && fontEntry.pdf) || {};
            const bytes = fallbackBytesFromToken(tok);
            if (!bytes.length)
                return '';
            if (typeof decodeWithPdfFont === 'function')
                return decodeWithPdfFont(bytes, pdfFont) || '';
            if (typeof window !== 'undefined' && typeof window.decodeWithPdfFont === 'function')
                return window.decodeWithPdfFont(bytes, pdfFont) || '';
            let fallback = '';
            for (let i = 0; i < bytes.length; i++)
                fallback += String.fromCharCode(bytes[i]);
            return fallback;
        };
        try {
            const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const data = image.data;
            const width = canvas.width | 0;
            const height = canvas.height | 0;
            const seen = new Uint8Array(width * height);
            const queue = new Int32Array(width * height);
            let head = 0;
            let tail = 0;
            const isBlankAt = (idx) => {
                const i = idx * 4;
                const alpha = data[i + 3];
                return alpha < 8 || (data[i] > 245 && data[i + 1] > 245 && data[i + 2] > 245);
            };
            const enqueue = (x, y) => {
                if (x < 0 || y < 0 || x >= width || y >= height)
                    return;
                const idx = y * width + x;
                if (seen[idx] || !isBlankAt(idx))
                    return;
                seen[idx] = 1;
                queue[tail++] = idx;
            };
            for (let x = 0; x < width; x++) {
                enqueue(x, 0);
                enqueue(x, height - 1);
            }
            for (let y = 1; y < height - 1; y++) {
                enqueue(0, y);
                enqueue(width - 1, y);
            }
            while (head < tail) {
                const idx = queue[head++];
                const x = idx % width;
                const y = (idx / width) | 0;
                enqueue(x - 1, y);
                enqueue(x + 1, y);
                enqueue(x, y - 1);
                enqueue(x, y + 1);
            }
            for (let idx = 0; idx < seen.length; idx++) {
                if (!seen[idx])
                    continue;
                const i = idx * 4;
                data[i] = 0;
                data[i + 1] = 0;
                data[i + 2] = 0;
                data[i + 3] = 255;
            }
            ctx.putImageData(image, 0, 0);
        }
        catch (err) {
            console.warn('[VectorTextFallback] Background pixel rewrite failed:', err);
        }
        try {
            const xObjectBoxes = (renderResult && renderResult.__pdfXObjectBoxes) || canvas.__pdfXObjectBoxes || [];
            const scaleX = canvas.width / pageWidth;
            const scaleY = canvas.height / pageHeight;
            const seenBoxes = new Set();
            ctx.save();
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1;
            for (const box of xObjectBoxes) {
                if (!box)
                    continue;
                const left = Number(box.left);
                const right = Number(box.right);
                const top = Number(box.top);
                const bottom = Number(box.bottom);
                if (!Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(top) || !Number.isFinite(bottom))
                    continue;
                const x = Math.min(left, right) * scaleX;
                const y = canvas.height - Math.max(top, bottom) * scaleY;
                const w = Math.abs(right - left) * scaleX;
                const h = Math.abs(top - bottom) * scaleY;
                if (w < 8 || h < 8)
                    continue;
                const key = `${Math.round(x)}:${Math.round(y)}:${Math.round(w)}:${Math.round(h)}`;
                if (seenBoxes.has(key))
                    continue;
                seenBoxes.add(key);
                ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.max(1, Math.round(w) - 1), Math.max(1, Math.round(h) - 1));
            }
            ctx.restore();
        }
        catch (err) {
            console.warn('[VectorTextFallback] XObject outline replay failed:', err);
        }
        if (hasOmittedRuns)
            return;
        const renderGlyphText = (typeof renderStringToken === 'function')
            ? renderStringToken
            : (typeof window !== 'undefined' && typeof window.renderStringToken === 'function'
                ? window.renderStringToken
                : null);
        if (renderGlyphText) {
            const textStateStack = [];
            let textCtm = [1, 0, 0, 1, 0, 0];
            let textMatrixSimple = [1, 0, 0, 1, 0, 0];
            let textLineMatrixSimple = [1, 0, 0, 1, 0, 0];
            let textActiveSimple = false;
            let fontNameSimple = '';
            let fontSizeSimple = 12;
            let renderedGlyphText = false;
            ctx.save();
            ctx.setTransform(canvas.width / pageWidth, 0, 0, -canvas.height / pageHeight, 0, canvas.height);
            try {
                for (let i = 0; i < tokens.length; i++) {
                    const tok = tokens[i];
                    if (!tok || tok.type !== 'operator')
                        continue;
                    const op = tok.value;
                    if (op === 'q') {
                        textStateStack.push({
                            ctm: textCtm.slice(),
                            textMatrix: textMatrixSimple.slice(),
                            textLineMatrix: textLineMatrixSimple.slice(),
                            textActive: textActiveSimple,
                            fontName: fontNameSimple,
                            fontSize: fontSizeSimple
                        });
                        continue;
                    }
                    if (op === 'Q') {
                        const state = textStateStack.pop();
                        if (state) {
                            textCtm = state.ctm.slice();
                            textMatrixSimple = state.textMatrix.slice();
                            textLineMatrixSimple = state.textLineMatrix.slice();
                            textActiveSimple = state.textActive;
                            fontNameSimple = state.fontName;
                            fontSizeSimple = state.fontSize;
                        }
                        continue;
                    }
                    if (op === 'cm') {
                        const nums = fallbackReadPreviousNumbers(tokens, i);
                        if (nums.length >= 6)
                            textCtm = multiplyMatrix(textCtm, nums.slice(-6));
                        continue;
                    }
                    if (op === 'BT') {
                        textActiveSimple = true;
                        textMatrixSimple = [1, 0, 0, 1, 0, 0];
                        textLineMatrixSimple = [1, 0, 0, 1, 0, 0];
                        continue;
                    }
                    if (op === 'ET') {
                        textActiveSimple = false;
                        continue;
                    }
                    if (op === 'Tf') {
                        fontNameSimple = fallbackTokenName(tokens[i - 2]);
                        const nums = fallbackReadPreviousNumbers(tokens, i);
                        if (nums.length >= 1)
                            fontSizeSimple = Math.abs(Number(nums[nums.length - 1]) || fontSizeSimple);
                        continue;
                    }
                    if (op === 'Tm') {
                        const nums = fallbackReadPreviousNumbers(tokens, i);
                        if (nums.length >= 6) {
                            textMatrixSimple = nums.slice(-6);
                            textLineMatrixSimple = textMatrixSimple.slice();
                        }
                        continue;
                    }
                    if (op === 'Td') {
                        const nums = fallbackReadPreviousNumbers(tokens, i);
                        if (nums.length >= 2) {
                            textLineMatrixSimple = multiplyMatrix(textLineMatrixSimple, [1, 0, 0, 1, nums[nums.length - 2], nums[nums.length - 1]]);
                            textMatrixSimple = textLineMatrixSimple.slice();
                        }
                        continue;
                    }
                    if (op === 'Tj' && textActiveSimple) {
                        const fontEntry = getFontEntrySimple(fontNameSimple);
                        const decoded = decodeTextTokenSimple(tokens[i - 1], fontNameSimple);
                        if (!fontEntry || !decoded)
                            continue;
                        const matrix = multiplyMatrix(textCtm, textMatrixSimple);
                        renderGlyphText(tokens[i - 1], ctx, fontEntry, matrix, 0, fontSizeSimple, '#ffffff', 0, 0, null, null, fontNameSimple, { textRenderMode: 0 });
                        renderedGlyphText = true;
                    }
                }
            }
            catch (err) {
                console.warn('[VectorTextFallback] Glyph text replay failed:', err);
            }
            finally {
                ctx.restore();
            }
            if (renderedGlyphText)
                return;
        }
        return;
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
        const formFontKeys = collectReferencedFontKeys(content);
        if (formFontKeys.size) {
            const sharedFontCache = baseCtxEntry.pageData.fontCache || new Map();
            const missingFontKeys = new Set(Array.from(formFontKeys).filter(fontKey => !sharedFontCache.has(fontKey)));
            if (missingFontKeys.size) {
                try {
                    await cacheFontsFromResources(dictStr || '', key, missingFontKeys);
                    if (Array.from(missingFontKeys).some(fontKey => !sharedFontCache.has(fontKey))) {
                        await cacheFontsFromResources(dictStr || '', key);
                    }
                }
                catch (err) {
                    debugInfo.push(`[FontCache] Form XObject ${key} font preload failed: ${err && err.message ? err.message : err}`);
                }
            }
        }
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
            let wheelZoomRaf = 0;
            let wheelZoomAnchor = null;
            let wheelZoomFactor = 1;
            const isEditableTarget = (eventTarget) => {
                if (!eventTarget || !(eventTarget instanceof Element))
                    return false;
                if (eventTarget.closest('input, textarea, select, [contenteditable="true"]'))
                    return true;
                const ae = document.activeElement;
                return !!(ae && ae instanceof Element && ae.closest('input, textarea, select, [contenteditable="true"]'));
            };
            // Track Space for hand-tool panning
            document.addEventListener('keydown', (e) => {
                if (isEditableTarget(e.target))
                    return;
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
                if (isEditableTarget(e.target))
                    return;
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
                // Ctrl+wheel or trackpad pinch (ctrlKey=true) = zoom
                if (e.ctrlKey) {
                    e.preventDefault();
                    const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? wrap.clientHeight : 1);
                    const delta = (Number(e.deltaY) || 0) * unit;
                    const sensitivity = 0.0015;
                    const factor = Math.exp(-delta * sensitivity);
                    if (!Number.isFinite(factor) || Math.abs(factor - 1) < 0.0001)
                        return;
                    wheelZoomFactor *= clamp(factor, 0.7, 1.3);
                    wheelZoomAnchor = { x: e.clientX, y: e.clientY };
                    if (!wheelZoomRaf) {
                        wheelZoomRaf = requestAnimationFrame(() => {
                            wheelZoomRaf = 0;
                            const anchor = wheelZoomAnchor;
                            const pendingFactor = wheelZoomFactor;
                            wheelZoomFactor = 1;
                            if (anchor && Number.isFinite(pendingFactor) && Math.abs(pendingFactor - 1) >= 0.0001) {
                                zoomAtPoint(anchor.x, anchor.y, pendingFactor, { snap: false });
                            }
                        });
                    }
                    return;
                }
                if (typeof window !== 'undefined' && window.__continuousMode) {
                    // Horizontal pan: Shift+scroll, or a pure horizontal trackpad swipe.
                    const isHoriz = e.shiftKey
                        ? (e.deltaY !== 0 || e.deltaX !== 0)
                        : (Math.abs(e.deltaX) > Math.abs(e.deltaY) && e.deltaX !== 0);
                    if (isHoriz) {
                        const outEl = document.getElementById('outputContainer');
                        if (outEl) {
                            let cW = 0;
                            for (const el of outEl.children) { if (el.offsetWidth > cW) cW = el.offsetWidth; }
                            if (!cW) cW = outEl.offsetWidth;
                            const curS = (typeof window.__PDF_LAST_VIEW_SCALE === 'number')
                                ? window.__PDF_LAST_VIEW_SCALE : 1;
                            const fw = wrap.clientWidth - cW * curS;
                            if (fw < 0) {
                                e.preventDefault();
                                const dx = e.shiftKey ? (e.deltaY || e.deltaX) : e.deltaX;
                                PDFPan.x = Math.max(fw, Math.min(0, (PDFPan.x || 0) - dx * 0.9));
                                window.fitPDFViewport();
                                return;
                            }
                        }
                    }
                    return;
                }
                // Plain scroll = pan the viewport; shift+scroll = pan horizontally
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
    const g = (typeof window !== 'undefined' && window.__pdfDebugFont) ? window.__pdfDebugFont : null;
    const ctx = (typeof window !== 'undefined') ? window.__pdfMainCtx : null;
    if (g && typeof g.setupFontPreview === 'function' && ctx) {
        return g.setupFontPreview({
            latin1ToUint8: ctx.latin1ToUint8,
            parseCharString: ctx.parseCharString,
            parseCFFFont: ctx.parseCFFFont
        });
    }
    return { open: async () => { } };
}
if (typeof window !== 'undefined' && typeof window.__pdfInitAnnotationTooling === 'function') {
    window.__pdfInitAnnotationTooling();
}
