// Operator Manager - PDF operator routing and processing
// Routes PDF operators to appropriate handlers and manages XObject type detection

(function() {
  // Colour-setting operators suppressed inside a Type3 d1 glyph (§9.6.5).
  const T3_COLOR_OPS = new Set([
    'rg', 'RG', 'g', 'G', 'k', 'K',
    'cs', 'CS', 'sc', 'SC', 'scn', 'SCN'
  ]);
  // Access font manager from window
  const renderStringToken = (typeof window !== 'undefined' && window.renderStringToken) || function() {};

  // Will be set from text.js main module
  let tokenize, VectorRenderer;

  // Dependency injection for utilities from main module
  function setDependencies(deps) {
    if (deps.tokenize) tokenize = deps.tokenize;
    if (deps.VectorRenderer) VectorRenderer = deps.VectorRenderer;
  }

async function processCommands(tokens, ctx, canvas, fonts, paintResources, textCollector, initialState, rawContent, renderOptions = null) {
    var _a, _b, _c, _d;
    const layerMode = (renderOptions && typeof renderOptions.layerMode === 'string')
        ? renderOptions.layerMode
        : 'all';
    const skipTextPainting = layerMode === 'base';
    const textOnlyLayer = layerMode === 'text';
    const globalSkipImages = typeof window !== 'undefined' && window.__PDF_JSON_EDIT_SKIP_IMAGES === true;
    const globalSkipVectors = typeof window !== 'undefined' && window.__PDF_JSON_EDIT_SKIP_VECTORS === true;
    const skipImagePainting = !!(renderOptions && renderOptions.skipImagePainting) || globalSkipImages;
    const skipVectorPainting = !!(renderOptions && renderOptions.skipVectorPainting) || globalSkipVectors;
    const skipPathPainting = textOnlyLayer || skipVectorPainting;
    const textOnlyOperators = textOnlyLayer ? new Set([
        'q', 'Q', 'cm', 'gs',
        'Do',
        'CS', 'cs',
        'SC', 'SCN', 'sc', 'scn',
        'G', 'g',
        'RG', 'rg',
        'K', 'k',
        'ri',
        'w', 'J', 'j', 'M', 'd',
        'BT', 'ET', 'Tf', 'Tm', 'Td', 'TD', 'T*', 'Tc', 'Tw', 'Tz', 'TL', 'Tr', 'Ts',
        'Tj', 'TJ', "'", '"',
        'BMC', 'BDC', 'EMC', 'MP', 'DP'
    ]) : null;
    let globalTransform = identity.slice();
    let textTransform = identity.slice();
    let textLineMatrix = identity.slice();
    let currentFont = null;
    let currentFontName = null;
    let currentFontSize = 12;
    let currentColor = '#000000';
    let inTextObject = false;
    let textLeading = 0;
    let charSpacing = 0;
    let wordSpacing = 0;
    let textRise = 0;
    let textHScale = 1;
    let textRenderMode = 0; // 0=fill, 1=stroke, 2=fill+stroke, 3=invisible, 4-7=clipping modes
    // When a Type3 glyph CharProc opens with d1, colour operators inside it are
    // ignored (glyph shape only; §9.6.5). Set when a d1 is seen in this stream.
    let suppressColorOps = false;
    let pendingTextClipPath = null;
    let pendingTextClipHasGeometry = false;
    // Base (text-free) layer for edit mode: text isn't painted, so a text CLIP
    // (Tr 4–7) can't be built — an image drawn "through" that clip (e.g. a
    // Photoshop layer that paints the lyrics inside the glyph shapes) would fill
    // its whole rectangle as a solid block. In base mode, once a clip-mode text
    // object ends, skip the clip-target image: the text it draws is the editable
    // content and is shown separately, so the block must not appear.
    let baseTextClipActive = false;
    const baseClipStack = [];
    let currentActualText = null; // Track ActualText from BDC/EMC
    const markedContentStack = []; // Track nested BMC/BDC visibility + ActualText scopes
    const stateStack = [];
    // PERFORMANCE: State object pool to reduce allocations and GC pressure
    const statePool = [];
    const MAX_POOL_SIZE = 100;
    const acquireState = () => statePool.pop() || {};
    const releaseState = (state) => {
        if (statePool.length < MAX_POOL_SIZE) {
            // Clear object properties
            for (const key in state) delete state[key];
            statePool.push(state);
        }
    };
    const vector = new VectorRenderer(ctx);
    vector.setGraphicsTransform(globalTransform);
    let currentFillRGB = [0, 0, 0];
    let currentStrokeRGB = [0, 0, 0];
    let currentFillOpacity = 1;
    let currentStrokeOpacity = 1;
    let fillOpacityMultiplier = 1;
    let strokeOpacityMultiplier = 1;
    let currentNonStrokeCS = 'DeviceRGB';
    let currentStrokeCS = 'DeviceRGB';
    // Raw (un-normalised) colour-space resource names, kept so the scn/sc path can
    // tell a genuine DeviceCMYK colorant from an ICCBased space that merely
    // normalises to DeviceCMYK — the two differ for overprint eligibility.
    let currentNonStrokeCSRaw = 'DeviceRGB';
    let currentStrokeCSRaw = 'DeviceRGB';
    let currentBlendMode = 'source-over';
    let currentRenderingIntent = 'RelativeColorimetric';
    let currentFlatness = 1;
    let currentSmoothness = 0; // SM: range 0–1 (§8.4.5)
    let currentStrokeAdjust = false; // SA (§10.6.5)
    let currentAlphaIsShape = false; // AIS (§11.6.4.2)
    let currentTextKnockout = true; // TK, default true per spec (§9.3.8)
    let currentOverprintStroke = false; // OP (§8.6.7)
    let currentOverprintFill = false; // op (§8.6.7)
    let currentOPM = 0; // OPM (§8.6.7)
    let currentBG = null; // BG - black generation function
    let currentBG2 = null; // BG2
    let currentUCR = null; // UCR - undercolor removal function
    let currentUCR2 = null; // UCR2
    let currentTR = null; // TR - transfer function
    let currentTR2 = null; // TR2
    let currentHT = null; // HT - halftone
    let currentSMask = null; // SMask - soft mask
    let currentUseBlackPtComp = null; // UseBlackPtComp
    // ExtGState soft-mask-group compositing (§11.5 / §11.6.5.1).
    // When a non-/None SMask is set via `gs`, subsequent painting is redirected to an
    // offscreen layer; when the mask is cleared (/None) or its scope ends (Q), the layer
    // is composited back through the mask's per-pixel alpha (destination-in).
    let realCtx = null;          // the true target ctx while a mask layer is active
    let smaskLayer = null;       // { canvas, ctx, maskAlphaCanvas, smaskToken, blendMode }
    const softMasksEnabled = !(typeof window !== 'undefined' && window.__KP_SMASK === false)
        && layerMode === 'all'
        && !(renderOptions && renderOptions.skipVectorPainting)
        && !(renderOptions && renderOptions.skipImagePainting);
    // Compare two SMask tokens for "same mask" (avoid re-building on identical gs).
    const smaskKey = (tok) => {
        if (!tok) return 'none';
        if (typeof tok === 'string') return /None/.test(tok) ? 'none' : tok;
        if (tok.type === 'name') return String(tok.value).replace(/^\//, '') === 'None' ? 'none' : `name:${tok.value}`;
        if (tok.type === 'ref') return `ref:${tok.num} ${tok.gen}`;
        return 'obj';
    };
    const smaskIsNone = (tok) => smaskKey(tok) === 'none';
    // Open a redirected offscreen layer for the given (non-None) SMask token.
    // Builds the mask alpha immediately (over the CURRENT ctx transform), then points
    // ctx + vector.ctx at a fresh transparent layer so subsequent painting accumulates
    // there and can be masked on flush.
    const openSoftMaskLayer = async (smaskToken) => {
        try {
            if (!softMasksEnabled) return;
            if (!resourceHelper || typeof resourceHelper.buildSoftMaskAlpha !== 'function') return;
            const activeCtx = realCtx || ctx;
            if (!activeCtx || !activeCtx.canvas) return;
            // Build the mask alpha using the live transform so it aligns in device space.
            const built = await resourceHelper.buildSoftMaskAlpha(smaskToken, activeCtx, globalTransform.slice());
            if (!built || !built.canvas) return; // nothing to mask (e.g. resolve failed)
            const W = activeCtx.canvas.width, H = activeCtx.canvas.height;
            const layerCanvas = (typeof document !== 'undefined')
                ? document.createElement('canvas') : null;
            if (!layerCanvas) return;
            layerCanvas.width = W; layerCanvas.height = H;
            const layerCtx = layerCanvas.getContext('2d', { willReadFrequently: false }) || layerCanvas.getContext('2d');
            if (!layerCtx) return;
            // Mirror the current device transform so painting lands at the same coords.
            if (typeof activeCtx.getTransform === 'function' && typeof layerCtx.setTransform === 'function') {
                const t = activeCtx.getTransform();
                layerCtx.setTransform(t.a, t.b, t.c, t.d, t.e, t.f);
            }
            layerCtx.__pdfBaseTransform = activeCtx.__pdfBaseTransform;
            // Remember what we're on top of so flush composites with the group blend mode.
            realCtx = activeCtx;
            smaskLayer = {
                canvas: layerCanvas,
                ctx: layerCtx,
                maskAlphaCanvas: built.canvas,
                token: smaskToken,
                saveDepth: stateStack.length
            };
            // Redirect drawing.
            ctx = layerCtx;
            vector.ctx = layerCtx;
            ctx.globalCompositeOperation = currentBlendMode || 'source-over';
        } catch (err) {
            try { console.warn('[operator-manager] openSoftMaskLayer failed', err); } catch (_) {}
        }
    };
    // Composite the active mask layer back onto the real ctx through the mask alpha, then
    // restore drawing to the real ctx.
    const flushSoftMaskLayer = () => {
        try {
            if (!smaskLayer || !realCtx) return;
            const layer = smaskLayer;
            const rctx = realCtx;
            // Apply the mask: keep only layer pixels where the mask has alpha.
            const lctx = layer.ctx;
            const prevOp = lctx.globalCompositeOperation;
            const prevAlpha = lctx.globalAlpha;
            lctx.save();
            lctx.setTransform(1, 0, 0, 1, 0, 0);
            lctx.globalCompositeOperation = 'destination-in';
            lctx.globalAlpha = 1;
            lctx.drawImage(layer.maskAlphaCanvas, 0, 0);
            lctx.restore();
            lctx.globalCompositeOperation = prevOp;
            lctx.globalAlpha = prevAlpha;
            // Blit the masked layer back onto the real target in device space.
            rctx.save();
            rctx.setTransform(1, 0, 0, 1, 0, 0);
            rctx.globalCompositeOperation = 'source-over';
            rctx.globalAlpha = 1;
            rctx.drawImage(layer.canvas, 0, 0);
            rctx.restore();
        } catch (err) {
            try { console.warn('[operator-manager] flushSoftMaskLayer failed', err); } catch (_) {}
        } finally {
            // Restore drawing to the real ctx.
            if (realCtx) { ctx = realCtx; vector.ctx = realCtx; }
            smaskLayer = null;
            realCtx = null;
        }
    };
    // Initialize global blend mode tracker
    if (typeof window !== 'undefined') {
        window.__pdfCurrentBlendMode = 'source-over';
    }
    const resourceHelper = paintResources || null;
    const tokenToName = (tok) => {
        if (!tok)
            return '';
        const raw = (tok && (tok.value !== undefined ? tok.value : tok)) || '';
        let out = String(raw || '').trim();
        if (out.startsWith('/'))
            out = out.slice(1);
        return out;
    };
    const refreshActualTextFromStack = () => {
        currentActualText = null;
        for (let s = markedContentStack.length - 1; s >= 0; s--) {
            const scope = markedContentStack[s];
            if (scope && typeof scope.actualText === 'string' && scope.actualText.length) {
                currentActualText = scope.actualText;
                break;
            }
        }
    };
    const isCurrentMarkedContentVisible = () => {
        if (!markedContentStack.length)
            return true;
        const top = markedContentStack[markedContentStack.length - 1];
        return !top || top.visible !== false;
    };
    const evaluateMarkedContentVisibility = (tagTok, propTok) => {
        const parentVisible = isCurrentMarkedContentVisible();
        if (!parentVisible)
            return false;
        if (!resourceHelper || typeof resourceHelper.evaluateOCVisibility !== 'function')
            return true;
        let tagName = tokenToName(tagTok);
        let propName = tokenToName(propTok);
        // "/OC/MyLayer BDC" with no whitespace between the two names tokenises as a
        // SINGLE name ("OC/MyLayer") on the property token, so the tag/property split
        // is lost and optional content is never recognised — hidden OCG layers get
        // rendered. Recover the tag from the combined property name.
        if (tagName !== 'OC' && typeof propName === 'string') {
            const slash = propName.indexOf('/');
            if (slash > 0 && propName.slice(0, slash) === 'OC') {
                tagName = 'OC';
                propName = propName.slice(slash + 1);
            }
        }
        if (tagName !== 'OC')
            return true;
        if (propName && propName !== '<<' && propName !== '>>') {
            try {
                return resourceHelper.evaluateOCVisibility(propName) !== false;
            }
            catch (_) {
                return true;
            }
        }
        return true;
    };
    // Optional external blend parser (populated by dist/image-blend.js)
    const blendParser = (typeof globalThis !== 'undefined' && globalThis.__pdfBlendParser) ||
        (typeof window !== 'undefined' && window.__pdfBlendParser) ||
        null;
    // Minimal parser for ExtGState dictionaries expressed as raw strings.
    const parseExtGStateString = (raw) => {
        if (!raw || typeof raw !== 'string')
            return null;
        const out = {};
        const ca = raw.match(/\/ca\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
        const CA = raw.match(/\/CA\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
        if (ca)
            out.ca = parseFloat(ca[1]);
        if (CA)
            out.CA = parseFloat(CA[1]);
        const bmMatch = raw.match(/\/BM\s*(\[[^\]]+\]|\/[A-Za-z0-9._+-]+)/);
        if (bmMatch) {
            let bm = bmMatch[1] || '';
            if (bm.startsWith('[')) {
                const nameMatch = bm.match(/\/([A-Za-z0-9._+-]+)/);
                bm = nameMatch ? nameMatch[1] : '';
            }
            if (bm.startsWith('/'))
                bm = bm.slice(1);
            if (bm)
                out.BM = bm;
        }
        const fontMatch = raw.match(/\/Font\s*\[\s*\/?([A-Za-z0-9._+-]+)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\]/);
        if (fontMatch) {
            out.Font = [fontMatch[1], parseFloat(fontMatch[2])];
        }
        // Additional ExtGState entries (Table 57)
        const numPat = (key) => {
            const m = raw.match(new RegExp('\\/' + key + '\\s+(-?\\d*\\.?\\d+(?:[eE][+-]?\\d+)?)'));
            return m ? parseFloat(m[1]) : undefined;
        };
        const boolPat = (key) => {
            const m = raw.match(new RegExp('\\/' + key + '\\s+(true|false)'));
            return m ? m[1] === 'true' : undefined;
        };
        const namePat = (key) => {
            const m = raw.match(new RegExp('\\/' + key + '\\s+\\/([A-Za-z0-9._+-]+)'));
            return m ? m[1] : undefined;
        };
        const lw = numPat('LW'); if (lw !== undefined) out.LW = lw;
        const lc = numPat('LC'); if (lc !== undefined) out.LC = lc;
        const lj = numPat('LJ'); if (lj !== undefined) out.LJ = lj;
        const ml = numPat('ML'); if (ml !== undefined) out.ML = ml;
        const fl = numPat('FL'); if (fl !== undefined) out.FL = fl;
        const sm = numPat('SM'); if (sm !== undefined) out.SM = sm;
        const opm = numPat('OPM'); if (opm !== undefined) out.OPM = opm;
        const opStroke = boolPat('OP'); if (opStroke !== undefined) out.OP = opStroke;
        // /op is tricky because /OP also matches — use word boundary
        const opFillM = raw.match(/\/op\s+(true|false)/);
        if (opFillM) out.op = opFillM[1] === 'true';
        const sa = boolPat('SA'); if (sa !== undefined) out.SA = sa;
        const ais = boolPat('AIS'); if (ais !== undefined) out.AIS = ais;
        const tk = boolPat('TK'); if (tk !== undefined) out.TK = tk;
        const ri = namePat('RI'); if (ri !== undefined) out.RI = ri;
        const ubpc = namePat('UseBlackPtComp'); if (ubpc !== undefined) out.UseBlackPtComp = ubpc;
        // Dash array
        const dMatch = raw.match(/\/D\s*\[\s*\[([^\]]*)\]\s+(-?\d*\.?\d+)\s*\]/);
        if (dMatch) {
            const pattern = dMatch[1].trim().split(/\s+/).map(Number).filter(Number.isFinite);
            const phase = parseFloat(dMatch[2]) || 0;
            out.D = { pattern, phase };
        }
        return Object.keys(out).length ? out : null;
    };
    const mapBlendMode = (bm) => {
        if (!bm)
            return null;
        if (blendParser && typeof blendParser.mapBlendModeValue === 'function') {
            const mapped = blendParser.mapBlendModeValue(bm);
            if (mapped)
                return mapped;
        }
        const map = {
            Normal: 'source-over',
            Compatible: 'source-over',
            Multiply: 'multiply',
            Screen: 'screen',
            Overlay: 'overlay',
            Darken: 'darken',
            Lighten: 'lighten',
            ColorDodge: 'color-dodge',
            ColorBurn: 'color-burn',
            HardLight: 'hard-light',
            SoftLight: 'soft-light',
            Difference: 'difference',
            Exclusion: 'exclusion',
            Hue: 'hue',
            Saturation: 'saturation',
            Color: 'color',
            Luminosity: 'luminosity'
        };
        return map[bm] || null;
    };
    const readGsNumber = (gs, key) => {
        if (!gs)
            return null;
        const keys = [key, `/${key}`, key.toLowerCase(), `/${key.toLowerCase()}`];
        const readTokenValue = (value) => {
            if (value && typeof value === 'object' && 'value' in value) {
                return value.value;
            }
            return value;
        };
        if (gs instanceof Map) {
            for (const k of keys) {
                if (gs.has(k)) {
                    const raw = readTokenValue(gs.get(k));
                    const num = Number(raw);
                    if (Number.isFinite(num))
                        return num;
                }
            }
            return null;
        }
        if (typeof gs === 'object') {
            for (const k of keys) {
                if (k in gs) {
                    const raw = readTokenValue(gs[k]);
                    const num = Number(raw);
                    if (Number.isFinite(num))
                        return num;
                }
            }
        }
        return null;
    };
  // Optional external lookups for PDF resources (patterns, ExtGState, images)
  const lookupPattern = async (name) => {
        try {
            if (resourceHelper && typeof resourceHelper.lookupPattern === 'function') {
                const resolved = await resourceHelper.lookupPattern(name, globalTransform.slice());
                if (resolved)
                    return resolved;
            }
            if (typeof window !== 'undefined' && typeof window.__pdfLookupPattern === 'function') {
                const resolved = await window.__pdfLookupPattern(name, ctx, globalTransform.slice());
                if (resolved)
                    return resolved;
            }
        }
        catch (_) { }
        return null;
    };
    const lookupShading = async (name) => {
        try {
            if (resourceHelper && typeof resourceHelper.lookupShading === 'function') {
                const resolved = await resourceHelper.lookupShading(name, globalTransform.slice());
                if (resolved)
                    return resolved;
            }
            if (typeof window !== 'undefined' && typeof window.__pdfLookupShading === 'function') {
                const resolved = await window.__pdfLookupShading(name, ctx, globalTransform.slice());
                if (resolved)
                    return resolved;
            }
        }
        catch (_) { }
        return null;
    };
    const lookupExtGState = (name) => {
        try {
            if (resourceHelper && typeof resourceHelper.lookupExtGState === 'function') {
                return resourceHelper.lookupExtGState(name) || null;
            }
            if (typeof window !== 'undefined' && typeof window.__pdfLookupExtGState === 'function') {
                return window.__pdfLookupExtGState(name) || null;
            }
        }
        catch (_) { }
        return null;
    };
    const drawXObject = async (name, inheritState) => {
        try {
            if (resourceHelper && typeof resourceHelper.drawXObject === 'function') {
                await resourceHelper.drawXObject(name, ctx, globalTransform.slice(), inheritState, {
                    layerMode,
                    textCollector,
                    runState: sharedTextRunState,
                    operatorGroupsByRunId,
                    omitRunIds,
                    onlyRunIds,
                    skipImagePainting,
                    skipVectorPainting
                });
                return;
            }
            if (typeof window !== 'undefined' && typeof window.__pdfDrawXObject === 'function') {
                await window.__pdfDrawXObject(name, ctx, globalTransform.slice(), inheritState, {
                    layerMode,
                    textCollector,
                    runState: sharedTextRunState,
                    operatorGroupsByRunId,
                    omitRunIds,
                    onlyRunIds,
                    skipImagePainting,
                    skipVectorPainting
                });
            }
        }
        catch (err) {
            console.warn('[images] draw error', err);
        }
    };
    const normalizeColorSpaceName = (csName) => {
        if (!csName)
            return 'DeviceRGB';
        let out = csName;
        if (out.startsWith('/'))
            out = out.slice(1);
        if (out !== 'Pattern' &&
            out !== 'DeviceGray' &&
            out !== 'DeviceRGB' &&
            out !== 'DeviceCMYK' &&
            resourceHelper &&
            typeof resourceHelper.resolveColorSpaceName === 'function') {
            const resolved = resourceHelper.resolveColorSpaceName(out);
            if (resolved)
                out = resolved;
        }
        return out || 'DeviceRGB';
    };
    // Apply transfer function (TR/TR2) to RGB components (§8.4.5, §7.10)
    const applyTransferFunction = (rgb) => {
        const tr = currentTR2 || currentTR;
        if (!tr) return rgb;
        // TR can be /Identity (no-op), a function, or array of 4 functions (one per component + gray)
        if (tr.type === 'name' && (tr.value === 'Identity' || tr.value === '/Identity')) return rgb;
        // Evaluate function if resourceHelper supports it
        if (resourceHelper && typeof resourceHelper.evalTransferFunction === 'function') {
            try {
                return resourceHelper.evalTransferFunction(tr, rgb);
            } catch (_) { /* fallback to identity */ }
        }
        return rgb;
    };
    const syncFillColor = () => {
        const rgb = applyTransferFunction(currentFillRGB);
        vector.setFillColor(rgbToCss(rgb, 1));
        vector.setFillOpacity(currentFillOpacity);
        currentColor = rgbToCss(rgb, currentFillOpacity);
    };
    const syncStrokeColor = () => {
        const rgb = applyTransferFunction(currentStrokeRGB);
        vector.setStrokeColor(rgbToCss(rgb, 1));
        vector.setStrokeOpacity(currentStrokeOpacity);
    };
    const setFillRGB = (rgb) => {
        var _a, _b, _c;
        currentFillRGB = [
            clamp01((_a = rgb[0]) !== null && _a !== void 0 ? _a : currentFillRGB[0]),
            clamp01((_b = rgb[1]) !== null && _b !== void 0 ? _b : currentFillRGB[1]),
            clamp01((_c = rgb[2]) !== null && _c !== void 0 ? _c : currentFillRGB[2])
        ];
        syncFillColor();
    };
    const applyFillOpacityValue = (value) => {
        currentFillOpacity = clamp01(clamp01(value) * fillOpacityMultiplier);
        vector.setFillOpacity(currentFillOpacity);
        if (vector && vector.fillPattern) {
            const rgb = applyTransferFunction(currentFillRGB);
            if (!(currentColor && typeof currentColor === 'object')) {
                currentColor = rgbToCss(rgb, currentFillOpacity);
            }
            return;
        }
        syncFillColor();
    };
    const applyStrokeOpacityValue = (value) => {
        currentStrokeOpacity = clamp01(clamp01(value) * strokeOpacityMultiplier);
        vector.setStrokeOpacity(currentStrokeOpacity);
        if (vector && vector.strokePattern) {
            return;
        }
        syncStrokeColor();
    };
    const setStrokeRGB = (rgb) => {
        var _a, _b, _c;
        currentStrokeRGB = [
            clamp01((_a = rgb[0]) !== null && _a !== void 0 ? _a : currentStrokeRGB[0]),
            clamp01((_b = rgb[1]) !== null && _b !== void 0 ? _b : currentStrokeRGB[1]),
            clamp01((_c = rgb[2]) !== null && _c !== void 0 ? _c : currentStrokeRGB[2])
        ];
        syncStrokeColor();
    };
    const readPreviousNumbers = (startIdx) => {
        const vals = [];
        let j = startIdx;
        while (j >= 0 && tokens[j].type === 'number') {
            vals.unshift(tokens[j].value);
            j--;
        }
        return vals;
    };
    const translateTextLine = (dx, dy) => {
        textLineMatrix = multiplyMatrix(textLineMatrix, translationMatrix(dx, dy));
        textTransform = textLineMatrix.slice();
    };
    const applyLineFeed = () => {
        const leading = Number.isFinite(textLeading) ? textLeading : 0;
        translateTextLine(0, -leading);
    };
    const ensureDefaultLeading = () => {
        if (!Number.isFinite(textLeading) || textLeading === 0) {
            textLeading = Number.isFinite(currentFontSize) && currentFontSize > 0 ? currentFontSize : 12;
        }
    };
    const sharedTextRunState = (renderOptions && renderOptions.runState && Number.isFinite(renderOptions.runState.ordinal))
        ? renderOptions.runState
        : { ordinal: 0 };
    const operatorGroupsByRunId = (renderOptions && renderOptions.operatorGroupsByRunId instanceof Map)
        ? renderOptions.operatorGroupsByRunId
        : null;
    const omitRunIds = renderOptions && renderOptions.omitRunIds
        ? new Set(Array.from(renderOptions.omitRunIds).map((v) => Number(v)).filter((v) => Number.isFinite(v)))
        : null;
    const onlyRunIds = renderOptions && renderOptions.onlyRunIds
        ? new Set(Array.from(renderOptions.onlyRunIds).map((v) => Number(v)).filter((v) => Number.isFinite(v)))
        : null;
    const createTextRenderOptions = () => {
        const mode = skipTextPainting ? 3 : (textRenderMode | 0);
        // Device stroke width for stroked text (Tr 1/2): the current line width
        // (`w`, user space) mapped to device px via the CTM scale. Without this
        // stroked text fell back to a debug-only env var and silently vanished.
        let textStrokeWidthPx = 0;
        if ((mode & 3) === 1 || (mode & 3) === 2) {
            const lw = (vector && Number.isFinite(vector.lineWidth)) ? vector.lineWidth : 1;
            const g = globalTransform;
            const sc = Math.sqrt(Math.abs(g[0] * g[3] - g[1] * g[2])) || 1;
            textStrokeWidthPx = Math.max(0, lw * sc);
        }
        const needsClip = mode >= 4 && mode <= 7 && typeof Path2D !== 'undefined';
        if (!needsClip) {
            return { textRenderMode: mode, omitRunIds, onlyRunIds, runState: sharedTextRunState, layerMode, textStrokeWidthPx };
        }
        if (!pendingTextClipPath) {
            pendingTextClipPath = new Path2D();
        }
        return {
            textRenderMode: mode,
            omitRunIds,
            onlyRunIds,
            runState: sharedTextRunState,
            layerMode,
            textStrokeWidthPx,
            clipPath: pendingTextClipPath,
            clipUsed: false
        };
    };
    const serializeTokenForOperatorCapture = (token) => {
        if (!token)
            return '';
        if (token.type === 'string') {
            const rawBytes = typeof window !== 'undefined' && typeof window.bytesFromToken === 'function'
                ? window.bytesFromToken(token)
                : null;
            const bytes = rawBytes instanceof Uint8Array
                ? rawBytes
                : (() => {
                    const source = String(token.value || '');
                    const out = new Uint8Array(source.length);
                    for (let idx = 0; idx < source.length; idx++) {
                        out[idx] = source.charCodeAt(idx) & 255;
                    }
                    return out;
                })();
            let value = '';
            for (let idx = 0; idx < bytes.length; idx++) {
                const byte = bytes[idx] & 255;
                if (byte === 0x28)
                    value += '\\(';
                else if (byte === 0x29)
                    value += '\\)';
                else if (byte === 0x5c)
                    value += '\\\\';
                else if (byte >= 0x20 && byte <= 0x7e)
                    value += String.fromCharCode(byte);
                else
                    value += `\\${byte.toString(8).padStart(3, '0')}`;
            }
            return `(${value})`;
        }
        if (token.type === 'hexstring') {
            const bytes = token.bytes instanceof Uint8Array ? token.bytes : new Uint8Array(0);
            let hex = '';
            for (let idx = 0; idx < bytes.length; idx++) {
                hex += bytes[idx].toString(16).padStart(2, '0').toUpperCase();
            }
            return `<${hex}>`;
        }
        if (token.type === 'number') {
            return String(token.value);
        }
        if (token.type === 'name') {
            return String(token.value || '');
        }
        if (token.type === 'operator') {
            return String(token.value || '');
        }
        if (token.type === 'array' && Array.isArray(token.value)) {
            return `[${token.value.map((item) => serializeTokenForOperatorCapture(item)).join(' ')}]`;
        }
        return String(token.value || '');
    };
    const captureOperatorGroup = (startOrdinal, endOrdinal, blockText) => {
        if (!operatorGroupsByRunId || !Number.isFinite(startOrdinal) || !Number.isFinite(endOrdinal) || !blockText)
            return;
        // Call sites may pass a THUNK so the (expensive) operand serialization
        // only happens when capture is actually active.
        if (typeof blockText === 'function') blockText = blockText();
        if (!blockText) return;
        for (let runId = startOrdinal; runId < endOrdinal; runId++) {
            if (!operatorGroupsByRunId.has(runId)) {
                operatorGroupsByRunId.set(runId, []);
            }
            const groups = operatorGroupsByRunId.get(runId);
            if (Array.isArray(groups) && !groups.includes(blockText)) {
                groups.push(blockText);
            }
        }
    };
    const capturePendingOperatorForNextRun = (blockText) => {
        if (!operatorGroupsByRunId || !blockText)
            return;
        if (typeof blockText === 'function') blockText = blockText();
        if (!blockText) return;
        const runId = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
        if (!Number.isFinite(runId))
            return;
        if (!operatorGroupsByRunId.has(runId)) {
            operatorGroupsByRunId.set(runId, []);
        }
        const groups = operatorGroupsByRunId.get(runId);
        if (Array.isArray(groups)) {
            groups.push(blockText);
        }
    };
    // Stack of pending-capture snapshots, one per active q-scope. On Q, if no
    // text run was emitted inside the just-closed scope, drop captures added
    // there — those state ops were reverted by Q and don't apply to the next
    // run, so attaching them to a future run would cause the byte-range match
    // in PageRebuilder to swallow operators outside the scope.
    const pendingCapturesStack = operatorGroupsByRunId ? [] : null;
    const applyRenderingIntent = (intentName) => {
        if (!intentName)
            return;
        currentRenderingIntent = intentName;
        // Best-effort mapping for canvas-based rendering (no direct PDF RI support).
        try {
            if ('imageSmoothingEnabled' in ctx) {
                ctx.imageSmoothingEnabled = true;
            }
            if ('imageSmoothingQuality' in ctx) {
                const qMap = {
                    Perceptual: 'high',
                    RelativeColorimetric: 'medium',
                    Saturation: 'low',
                    AbsoluteColorimetric: 'high'
                };
                const q = qMap[intentName] || 'medium';
                ctx.imageSmoothingQuality = q;
            }
        }
        catch (_) { /* ignore canvas compatibility differences */ }
        if (typeof window !== 'undefined') {
            window.__pdfCurrentRenderingIntent = intentName;
        }
    };
    // Type3 glyph painter (ISO 32000-2 §9.6.5). For every code in a Tj/TJ shown
    // in a Type3 font, resolve the glyph name from the font /Encoding
    // /Differences, look up /CharProcs[name] (a content stream), compose the
    // glyph CTM as (current text rendering matrix) x (FontMatrix scaled by the
    // font size), and RE-RUN the CharProc through this same operator engine so
    // the glyph is genuinely drawn. FontMatrix (not the 1/1000 default) defines
    // Type3 glyph space; d1 glyphs are colour-independent (handled by the engine
    // via suppressColorOps). A recursion guard prevents a CharProc that shows
    // text in its own Type3 font from looping forever.
    const T3_MAX_DEPTH = 6;
    const paintType3Run = async (operand, textStateMatrix, glyphColor, startPos) => {
        const t3 = currentFont && currentFont.pdf && currentFont.pdf.type3;
        if (!t3 || !t3.charProcs)
            return 0;
        if ((processCommands.__type3Depth || 0) >= T3_MAX_DEPTH)
            return 0;
        const bytes = (typeof window !== 'undefined' && typeof window.bytesFromToken === 'function')
            ? window.bytesFromToken(operand)
            : null;
        if (!bytes || !bytes.length)
            return 0;
        const fm = (Array.isArray(t3.fontMatrix) && t3.fontMatrix.length === 6)
            ? t3.fontMatrix
            : [0.001, 0, 0, 0.001, 0, 0];
        const enc = t3.encoding || (currentFont.pdf.differences) || null;
        const widthsMap = t3.widths || null; // Map keyed by absolute code
        const missW = Number.isFinite(t3.missingWidth) ? t3.missingWidth : 0;
        const Tfs = Number.isFinite(currentFontSize) ? currentFontSize : 12;
        // Glyph space -> text space: FontMatrix scaled by the font size.
        const glyphMatrix = [fm[0] * Tfs, fm[1] * Tfs, fm[2] * Tfs, fm[3] * Tfs, fm[4] * Tfs, fm[5] * Tfs];
        // Current text rendering matrix (already includes page CTM, Tm, Th, Trise).
        const M = multiplyMatrix(globalTransform, textStateMatrix);
        const parseType3Tokens = (src) => {
            if (!src)
                return null;
            if (typeof tokenize === 'function')
                return tokenize(src);
            if (typeof window !== 'undefined' && typeof window.tokenize === 'function')
                return window.tokenize(src);
            return null;
        };
        const t3Fill = Array.isArray(currentFillRGB) ? currentFillRGB.slice(0, 3) : [0, 0, 0];
        let charPos = Number.isFinite(startPos) ? startPos : 0; // text-space horizontal offset (pre-Th, matches renderStringToken)
        for (let bi = 0; bi < bytes.length; bi++) {
            const code = bytes[bi]; // Type3 is a simple (single-byte) font
            const glyphName = enc ? enc[code] : null;
            const charProc = glyphName ? t3.charProcs[glyphName] : null;
            // Advance width: /Widths[code] in glyph space, mapped to text space via
            // FontMatrix x-scale and font size (§9.6.5 / §9.2.4).
            let wGlyph = null;
            if (widthsMap && typeof widthsMap.get === 'function' && widthsMap.has(code))
                wGlyph = widthsMap.get(code);
            else if (widthsMap && !(widthsMap instanceof Map) && Number.isFinite(widthsMap[code]))
                wGlyph = widthsMap[code];
            if (!Number.isFinite(wGlyph))
                wGlyph = missW;
            const wText = wGlyph * fm[0] * Tfs;
            if (charProc && typeof charProc === 'string') {
                const glyphTokens = parseType3Tokens(charProc);
                if (glyphTokens && glyphTokens.length) {
                    // CTMk = M . translate(charPos) . glyphMatrix  (text space offset
                    // is applied through M, which carries Th, exactly like the
                    // renderStringToken text-layer advance).
                    const ctmk = multiplyMatrix(multiplyMatrix(M, translationMatrix(charPos, 0)), glyphMatrix);
                    processCommands.__type3Depth = (processCommands.__type3Depth || 0) + 1;
                    try {
                        await processCommands(
                            glyphTokens,
                            ctx,
                            canvas,
                            {},   // no font map: d0/d1 glyphs paint shapes, not text
                            paintResources, // best-effort for the rare image/XObject glyph
                            null, // no text collector (handled by renderStringToken)
                            {
                                globalTransform: ctmk,
                                fillRGB: t3Fill,
                                strokeRGB: t3Fill,
                                fillOpacity: currentFillOpacity,
                                strokeOpacity: currentStrokeOpacity
                            },
                            charProc,
                            { layerMode: 'all' }
                        );
                    } catch (err) {
                        debugLog('Type3 glyph render failed', { glyphName, error: err && err.message });
                    } finally {
                        processCommands.__type3Depth = Math.max(0, (processCommands.__type3Depth || 1) - 1);
                    }
                }
            }
            // Char/word spacing (word spacing only applies to single-byte code 32).
            let spacing = Number.isFinite(charSpacing) ? charSpacing : 0;
            if (code === 32 && Number.isFinite(wordSpacing))
                spacing += wordSpacing;
            charPos += wText + spacing;
        }
        return charPos;
    };
    const drawTextOperand = async (operand) => {
        var _a;
        if (!currentFont || !operand || !(operand.type === 'string' || operand.type === 'hexstring'))
            return 0;
        const textStateMatrix = multiplyMatrix(textTransform, [textHScale, 0, 0, 1, 0, textRise]);
        const M = multiplyMatrix(globalTransform, textStateMatrix);

        if (__dbg) {
            const preview = (operand.value || '').substring(0, 30);
            debugLog('[RENDER-DEBUG] Drawing text', {
                text: preview,
                textTransform: textTransform.slice(),
                globalTransform: globalTransform.slice(),
                textStateMatrix: textStateMatrix.slice(),
                finalMatrix_M: M.slice(),
                fontSize: currentFontSize
            });
        }

        // Use transparent color for invisible rendering modes (3 and 7)
        const renderColor = (textRenderMode === 3 || textRenderMode === 7) ? 'transparent' : currentColor;
        const textRenderOptions = createTextRenderOptions();
        // Apply fill opacity (ExtGState /ca) to text fills to keep OCR/invisible text hidden when ca=0
        const prevAlpha = ctx.globalAlpha;
        if (renderColor !== 'transparent' && Number.isFinite(currentFillOpacity)) {
            ctx.globalAlpha = clamp01(currentFillOpacity);
        }
        const adv = renderStringToken(operand, ctx, currentFont, M, 0, currentFontSize, renderColor, charSpacing, wordSpacing, textCollector, currentActualText, currentFontName, textRenderOptions);
        if (textRenderOptions.clipUsed) {
            pendingTextClipHasGeometry = true;
        }
        ctx.globalAlpha = prevAlpha;
        // Type3 glyph painting (ISO 32000-2 §9.6.5). renderStringToken above only
        // handled the text-layer collection + advance for Type3 fonts; the actual
        // glyph shapes are drawn by RE-EXECUTING each glyph's CharProc content
        // stream through this same operator engine (no second interpreter). Skipped
        // for invisible render modes (3/7) and the text-free base layer.
        const _t3 = currentFont && currentFont.pdf && currentFont.pdf.type3;
        if (_t3 && !skipTextPainting && textRenderMode !== 3 && textRenderMode !== 7) {
            await paintType3Run(operand, textStateMatrix, renderColor);
        }
        // Vertical writing mode (WMode 1): renderStringToken returns the total
        // vertical displacement (negative = downward) in `adv`, so translate the
        // text line matrix along Y instead of X (ISO 32000-2 §9.4.4). Horizontal
        // scaling (Tz) does not apply to the vertical advance.
        const _vfont = currentFont && currentFont.pdf && currentFont.pdf.vertical;
        if (_vfont) {
            textTransform = multiplyMatrix(textTransform, translationMatrix(0, adv));
        } else {
            textTransform = multiplyMatrix(textTransform, translationMatrix(adv * textHScale, 0));
        }
        return adv;
    };
    if (initialState && typeof initialState === 'object') {
        // Seed the current transformation matrix. Used for recursively executed
        // sub-content streams (e.g. Type3 glyph CharProcs, §9.6.5) whose path
        // coordinates must already be threaded through the parent CTM: the caller
        // passes the composed page*text*fontMatrix matrix so glyph paths land in
        // the right place, since path ops here pre-transform points by
        // globalTransform before handing them to the vector renderer.
        if (Array.isArray(initialState.globalTransform) && initialState.globalTransform.length === 6) {
            globalTransform = initialState.globalTransform.slice();
            textTransform = globalTransform.slice();
            vector.setGraphicsTransform(globalTransform);
        }
        if (initialState.currentFont && typeof initialState.currentFont === 'object') {
            currentFont = initialState.currentFont;
        }
        if (typeof initialState.currentFontName === 'string' && initialState.currentFontName) {
            currentFontName = initialState.currentFontName;
        }
        if (Number.isFinite(initialState.currentFontSize) && initialState.currentFontSize > 0) {
            currentFontSize = initialState.currentFontSize;
        }
        if (Number.isFinite(initialState.fillOpacityMultiplier)) {
            fillOpacityMultiplier = clamp01(initialState.fillOpacityMultiplier);
        }
        if (Number.isFinite(initialState.strokeOpacityMultiplier)) {
            strokeOpacityMultiplier = clamp01(initialState.strokeOpacityMultiplier);
        }
        if (Array.isArray(initialState.fillRGB) && initialState.fillRGB.length >= 3) {
            currentFillRGB = initialState.fillRGB.slice(0, 3);
        }
        if (Array.isArray(initialState.strokeRGB) && initialState.strokeRGB.length >= 3) {
            currentStrokeRGB = initialState.strokeRGB.slice(0, 3);
        }
        if (Number.isFinite(initialState.fillOpacity)) {
            currentFillOpacity = clamp01(clamp01(initialState.fillOpacity) * fillOpacityMultiplier);
        }
        if (Number.isFinite(initialState.strokeOpacity)) {
            currentStrokeOpacity = clamp01(clamp01(initialState.strokeOpacity) * strokeOpacityMultiplier);
        }
        if (typeof initialState.nonStrokeCS === 'string') {
            currentNonStrokeCS = initialState.nonStrokeCS;
        }
        if (typeof initialState.strokeCS === 'string') {
            currentStrokeCS = initialState.strokeCS;
        }
        if (typeof initialState.blendMode === 'string') {
            currentBlendMode = initialState.blendMode;
            ctx.globalCompositeOperation = initialState.blendMode;
            // Update global tracker
            if (typeof window !== 'undefined') {
                window.__pdfCurrentBlendMode = initialState.blendMode;
            }
        }
        if (typeof initialState.renderingIntent === 'string') {
            applyRenderingIntent(initialState.renderingIntent);
        }
        if (Number.isFinite(initialState.flatness)) {
            currentFlatness = initialState.flatness;
        }
    }
    vector.setFlatness(currentFlatness);
    applyRenderingIntent(currentRenderingIntent);
    syncFillColor();
    syncStrokeColor();
    let i = 0;
    debugLog('Starting processCommands', { tokenCount: tokens.length, fontKeys: Object.keys(fonts || {}) });
    // Cooperative yield: when running interactively, pause every ~6ms so scroll/
    // input events can dispatch between operator batches. Skip in headless export
    // where there is no user input to keep responsive.
    const _yieldEnabled = typeof window !== 'undefined'
        && !window.__PDF_RENDER_HEADLESS
        && window.__pdfFirstPagePending !== true
        && window.__pdfInitialPagesPending !== true
        && !(Number(window.__pdfForegroundThumbnailPending) > 0)
        && typeof performance !== 'undefined'
        && typeof performance.now === 'function';
    // Hot-path debug gate: debugLog's own gate is cheap now, but ARGUMENT
    // construction at call sites (matrix .slice()s, preview substrings, object
    // literals) still ran per text op. Build args only when a sink exists.
    const __dbg = (typeof window !== 'undefined') &&
        ((window.__KEYPDF_DEBUG_CAPTURE === true && typeof window.__pdfAppendDebug === 'function') || window.__PDF_TEXT_RENDER_DEBUG === true);
    // Yield through a MessageChannel: still a REAL macrotask (input/scroll
    // dispatch between slices) but WITHOUT setTimeout(0)'s 1-4ms browser clamp.
    // The timer-based yield burned 90-180ms of pure wall-clock sleep per dense
    // page (~45 yields x the clamp) — profiling misattributed it to op work.
    const _yieldNow = (typeof MessageChannel === 'function') ? (() => {
        const mc = new MessageChannel();
        let pendingResolve = null;
        mc.port1.onmessage = () => { const r = pendingResolve; pendingResolve = null; if (r) r(); };
        return () => new Promise((r) => { pendingResolve = r; mc.port2.postMessage(0); });
    })() : (() => new Promise((r) => setTimeout(r, 0)));
    const _yieldSlice = 6;
    let _yieldDeadline = _yieldEnabled ? (performance.now() + _yieldSlice) : Infinity;
    // Benchmark op-category buckets (renderspeed harness): time between
    // iteration starts is attributed to the PREVIOUS op's category, giving
    // independent totals for text / vector / image / state work. Zero cost when
    // window.__kpPageProf is absent.
    const __kpP = (typeof window !== 'undefined' && window.__KP_OP_BUCKETS === true && window.__kpPageProf) || null;
    const __kpCat = __kpP ? ((op) => {
        if (op === 'Tj' || op === 'TJ' || op === "'" || op === '"') return '7d1t text show ops';
        if (op === 'm' || op === 'l' || op === 'c' || op === 'v' || op === 'y' || op === 're' || op === 'h') return '7d3 vector geometry';
        if (op === 'f' || op === 'F' || op === 'f*' || op === 'S' || op === 's' || op === 'B' || op === 'B*' || op === 'b' || op === 'b*' || op === 'n' || op === 'W' || op === 'W*') return '7d4 vector paint';
        if (op === 'Do' || op === 'INLINE' || op === 'BI') return '7d2i image/xobject ops';
        if (op === 'BT' || op === 'ET' || op === 'Tf' || op === 'Td' || op === 'TD' || op === 'Tm' || op === 'T*' ||
            op === 'Tc' || op === 'Tw' || op === 'Tz' || op === 'TL' || op === 'Tr' || op === 'Ts') return '7d5 text state ops';
        return '7d6 other ops';
    }) : null;
    let __kpLastT = __kpP ? performance.now() : 0;
    let __kpLastCat = null;
    while (i < tokens.length) {
        if (_yieldEnabled && performance.now() > _yieldDeadline) {
            await _yieldNow();
            // Keep the in-flight foreground page moving during scroll. Parking
            // here until scroll events stopped made keyboard scrolling a
            // deadlock in practice: visible pages could not finish painting
            // while ArrowDown was held. The MessageChannel yield above still
            // gives input and compositing regular main-thread turns; separate
            // thumbnail/background queues honor __pdfScrollBusyUntil.
            _yieldDeadline = performance.now() + _yieldSlice;
        }
        const tok = tokens[i];
        if (__kpP) {
            const __now = performance.now();
            if (__kpLastCat) __kpP[__kpLastCat] = (__kpP[__kpLastCat] || 0) + (__now - __kpLastT);
            __kpLastT = __now;
            __kpLastCat = (tok && tok.type === 'operator') ? __kpCat(tok.value) : '7d6 other ops';
        }
        // Operands are consumed by looking backwards when their operator is
        // dispatched.  They never execute on their own, so do not send every
        // number/name/string through the full operator chain.  `tok.op` is the
        // compact WASM representation used for inline-image control tokens.
        if (!tok || (tok.type !== 'operator' && !tok.op)) {
            i++;
            continue;
        }
        // If current marked content is hidden, skip all operators except
        // marked-content delimiters so nested visibility can still be tracked.
        if (!isCurrentMarkedContentVisible() && tok.type === 'operator') {
            const op = tok.value;
            if (op !== 'BMC' && op !== 'BDC' && op !== 'EMC' && op !== 'MP' && op !== 'DP') {
                i++;
                continue;
            }
        }
        if (tok.type === 'operator' && tok.value === 'q') {
            if (pendingCapturesStack) {
                const ord = sharedTextRunState.ordinal;
                const arr = operatorGroupsByRunId.get(ord);
                pendingCapturesStack.push({
                    ordinal: ord,
                    len: arr ? arr.length : 0,
                    hadEntry: !!arr,
                });
            }
            baseClipStack.push(baseTextClipActive);
            ctx.save();
            // PERFORMANCE: Use pooled state object to reduce allocations
            const state = acquireState();
            state.globalTransform = globalTransform.slice();
            state.textTransform = textTransform.slice();
            state.textLineMatrix = textLineMatrix.slice();
            state.currentFont = currentFont;
            state.currentFontName = currentFontName;
            state.currentFontSize = currentFontSize;
            state.currentColor = currentColor;
            state.fillRGB = currentFillRGB.slice();
            state.strokeRGB = currentStrokeRGB.slice();
            state.fillOpacity = currentFillOpacity;
            state.strokeOpacity = currentStrokeOpacity;
            state.fillOpacityMultiplier = fillOpacityMultiplier;
            state.strokeOpacityMultiplier = strokeOpacityMultiplier;
            state.nonStrokeCS = currentNonStrokeCS;
            state.strokeCS = currentStrokeCS;
            state.blendMode = currentBlendMode;
            state.renderingIntent = currentRenderingIntent;
            state.flatness = currentFlatness;
            state.smoothness = currentSmoothness;
            state.strokeAdjust = currentStrokeAdjust;
            state.alphaIsShape = currentAlphaIsShape;
            state.textKnockout = currentTextKnockout;
            state.overprintStroke = currentOverprintStroke;
            state.overprintFill = currentOverprintFill;
            state.opm = currentOPM;
            state.bg = currentBG;
            state.bg2 = currentBG2;
            state.ucr = currentUCR;
            state.ucr2 = currentUCR2;
            state.tr = currentTR;
            state.tr2 = currentTR2;
            state.ht = currentHT;
            state.smask = currentSMask;
            state.useBlackPtComp = currentUseBlackPtComp;
            state.textLeading = textLeading;
            state.charSpacing = charSpacing;
            state.wordSpacing = wordSpacing;
            state.textRise = textRise;
            state.textHScale = textHScale;
            state.textRenderMode = textRenderMode;
            state.vectorState = vector.snapshot();
            stateStack.push(state);
            i++;
            continue;
        }
        if (tok.type === 'operator' && tok.value === 'Q') {
            // If an active soft-mask layer was opened at (or below) the q-level this Q
            // closes, flush it BEFORE ctx.restore() so the restore balances the real ctx's
            // matching save() from the opening q.
            if (smaskLayer && smaskLayer.saveDepth >= stateStack.length) {
                flushSoftMaskLayer();
            }
            if (pendingCapturesStack && pendingCapturesStack.length) {
                const snap = pendingCapturesStack.pop();
                if (snap && sharedTextRunState.ordinal === snap.ordinal) {
                    if (!snap.hadEntry) {
                        operatorGroupsByRunId.delete(snap.ordinal);
                    } else {
                        const arr = operatorGroupsByRunId.get(snap.ordinal);
                        if (arr && arr.length > snap.len) arr.length = snap.len;
                    }
                }
            }
            baseTextClipActive = baseClipStack.length ? baseClipStack.pop() : false;
            const state = stateStack.pop();
            if (state) {
                ctx.restore();
                globalTransform = state.globalTransform.slice();
                textTransform = state.textTransform.slice();
                textLineMatrix = state.textLineMatrix.slice();
                currentFont = state.currentFont;
                currentFontName = state.currentFontName;
                currentFontSize = state.currentFontSize;
                currentColor = state.currentColor;
                currentFillRGB = state.fillRGB.slice();
                currentStrokeRGB = state.strokeRGB.slice();
                currentFillOpacity = state.fillOpacity;
                currentStrokeOpacity = state.strokeOpacity;
                fillOpacityMultiplier = Number.isFinite(state.fillOpacityMultiplier) ? state.fillOpacityMultiplier : fillOpacityMultiplier;
                strokeOpacityMultiplier = Number.isFinite(state.strokeOpacityMultiplier) ? state.strokeOpacityMultiplier : strokeOpacityMultiplier;
                currentNonStrokeCS = state.nonStrokeCS;
                currentStrokeCS = state.strokeCS;
                currentBlendMode = state.blendMode || 'source-over';
                currentRenderingIntent = typeof state.renderingIntent === 'string' ? state.renderingIntent : currentRenderingIntent;
                currentFlatness = Number.isFinite(state.flatness) ? state.flatness : currentFlatness;
                currentSmoothness = Number.isFinite(state.smoothness) ? state.smoothness : currentSmoothness;
                currentStrokeAdjust = typeof state.strokeAdjust === 'boolean' ? state.strokeAdjust : currentStrokeAdjust;
                currentAlphaIsShape = typeof state.alphaIsShape === 'boolean' ? state.alphaIsShape : currentAlphaIsShape;
                currentTextKnockout = typeof state.textKnockout === 'boolean' ? state.textKnockout : currentTextKnockout;
                currentOverprintStroke = typeof state.overprintStroke === 'boolean' ? state.overprintStroke : currentOverprintStroke;
                currentOverprintFill = typeof state.overprintFill === 'boolean' ? state.overprintFill : currentOverprintFill;
                currentOPM = Number.isFinite(state.opm) ? state.opm : currentOPM;
                currentBG = state.bg !== undefined ? state.bg : currentBG;
                currentBG2 = state.bg2 !== undefined ? state.bg2 : currentBG2;
                currentUCR = state.ucr !== undefined ? state.ucr : currentUCR;
                currentUCR2 = state.ucr2 !== undefined ? state.ucr2 : currentUCR2;
                currentTR = state.tr !== undefined ? state.tr : currentTR;
                currentTR2 = state.tr2 !== undefined ? state.tr2 : currentTR2;
                currentHT = state.ht !== undefined ? state.ht : currentHT;
                currentSMask = state.smask !== undefined ? state.smask : currentSMask;
                currentUseBlackPtComp = state.useBlackPtComp !== undefined ? state.useBlackPtComp : currentUseBlackPtComp;
                ctx.globalCompositeOperation = currentBlendMode;
                applyRenderingIntent(currentRenderingIntent);
                textLeading = state.textLeading;
                charSpacing = state.charSpacing;
                wordSpacing = state.wordSpacing;
                textRise = state.textRise;
                textHScale = state.textHScale;
                textRenderMode = state.textRenderMode || 0;
                vector.restore(state.vectorState);
                if (vector.fillPattern) {
                    vector.setFillOpacity(currentFillOpacity);
                }
                else {
                    syncFillColor();
                }
                if (vector.strokePattern) {
                    vector.setStrokeOpacity(currentStrokeOpacity);
                }
                else {
                    syncStrokeColor();
                }
                // PERFORMANCE: Return state object to pool
                releaseState(state);
            }
            i++;
            continue;
        }
        if (tok.type === 'operator') {
            const op = tok.value;
            if (textOnlyOperators && !textOnlyOperators.has(op)) {
                i++;
                continue;
            }
            // Type3 d1 glyphs: the CharProc "describes only the shape of the
            // glyph, not its colour" (ISO 32000-2 §9.6.5, Table 113). Any colour
            // operators inside a d1 glyph are ignored — the colour is inherited
            // from the graphics state at the point the glyph is shown. d0 glyphs
            // may set their own colour, so this flag is only set for d1.
            if (suppressColorOps && T3_COLOR_OPS.has(op)) {
                i++;
                continue;
            }
            if (op === 'rg' || op === 'RG') {
                if (i >= 3) {
                    const rgbVals = [tokens[i - 3].value, tokens[i - 2].value, tokens[i - 1].value];
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 3])} ${serializeTokenForOperatorCapture(tokens[i - 2])} ${serializeTokenForOperatorCapture(tokens[i - 1])} ${op}`);
                    if (op === 'rg') {
                        setFillRGB(rgbVals);
                        currentNonStrokeCS = 'DeviceRGB';
                        vector.setFillColorSpace('DeviceRGB', null);
                    } else {
                        setStrokeRGB(rgbVals);
                        currentStrokeCS = 'DeviceRGB';
                        vector.setStrokeColorSpace('DeviceRGB', null);
                    }
                }
                i++;
                continue;
            }
            if (op === 'g' || op === 'G') {
                if (i >= 1) {
                    const gray = clamp01(tokens[i - 1].value);
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 1])} ${op}`);
                    if (op === 'g') {
                        setFillRGB([gray, gray, gray]);
                        currentNonStrokeCS = 'DeviceGray';
                        vector.setFillColorSpace('DeviceGray', null);
                    } else {
                        setStrokeRGB([gray, gray, gray]);
                        currentStrokeCS = 'DeviceGray';
                        vector.setStrokeColorSpace('DeviceGray', null);
                    }
                }
                i++;
                continue;
            }
            if (op === 'k' || op === 'K') {
                if (i >= 4) {
                    const comps = [tokens[i - 4].value, tokens[i - 3].value, tokens[i - 2].value, tokens[i - 1].value];
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 4])} ${serializeTokenForOperatorCapture(tokens[i - 3])} ${serializeTokenForOperatorCapture(tokens[i - 2])} ${serializeTokenForOperatorCapture(tokens[i - 1])} ${op}`);
                    const cmykComps = [clamp01(comps[0]), clamp01(comps[1]), clamp01(comps[2]), clamp01(comps[3])];
                    const rgb = cmykToRgb(cmykComps[0], cmykComps[1], cmykComps[2], cmykComps[3]);
                    if (op === 'k') {
                        setFillRGB(rgb);
                        currentNonStrokeCS = 'DeviceCMYK';
                        vector.setFillColorSpace('DeviceCMYK', cmykComps);
                    } else {
                        setStrokeRGB(rgb);
                        currentStrokeCS = 'DeviceCMYK';
                        vector.setStrokeColorSpace('DeviceCMYK', cmykComps);
                    }
                }
                i++;
                continue;
            }
            if (op === 'cs' || op === 'CS') {
                const nameTok = i >= 1 ? tokens[i - 1] : null;
                let rawCsName = (nameTok && (nameTok.type === 'name' || nameTok.type === 'operator')) ? String(nameTok.value) : 'DeviceRGB';
                if (rawCsName.startsWith('/')) rawCsName = rawCsName.slice(1);
                const csName = normalizeColorSpaceName(rawCsName);
                if (op === 'cs') {
                    currentNonStrokeCS = csName;
                    currentNonStrokeCSRaw = rawCsName;
                }
                else {
                    currentStrokeCS = csName;
                    currentStrokeCSRaw = rawCsName;
                }
                i++;
                continue;
            }
            if (op === 'sc' || op === 'SC' || op === 'scn' || op === 'SCN') {
                const nums = readPreviousNumbers(i - 1);
                let isStroke = (op === 'SC' || op === 'SCN');
                // Handle PDFs that incorrectly use sc/SC with non-stroking color spaces
                // If sc/SC is used but a non-device color space was set with cs, apply to fill instead
                if ((op === 'sc' || op === 'SC') && currentNonStrokeCS && !currentNonStrokeCS.match(/^Device/)) {
                    isStroke = false;
                }
                const csName = normalizeColorSpaceName(isStroke ? currentStrokeCS : currentNonStrokeCS);
                if (csName === 'Pattern' && (op === 'scn' || op === 'SCN')) {
                    // Pattern color space: operand before numbers is the pattern name
                    let j = i - 1;
                    while (j >= 0 && tokens[j].type === 'number')
                        j--;
                    const patTok = tokens[j];
                    let patName = patTok && (patTok.type === 'name' || patTok.type === 'operator') ? String(patTok.value) : '';
                    if (patName.startsWith('/'))
                        patName = patName.slice(1);
                    let patternStyle = await lookupPattern(patName);
                    if (patternStyle) {
                        // Collect the color components before the pattern name for uncolored patterns
                        // Token order: <c1> <c2> ... <cN> /PatName scn
                        // j currently points to the name token; numbers are before it
                        const patColorNums = readPreviousNumbers(j - 1);
                        // Tint uncolored tiling patterns (PaintType 2) with the base color from scn operands
                        if (patternStyle.paintType === 2 && Array.isArray(patColorNums) && patColorNums.length && patternStyle.tileCanvas) {
                            // The color space is [/Pattern /UnderlyingCS]; use DeviceRGB as fallback
                            const base = componentsToRGB(patColorNums, 'DeviceRGB');
                            const r = Math.round(clamp01(base[0]) * 255);
                            const g = Math.round(clamp01(base[1]) * 255);
                            const b = Math.round(clamp01(base[2]) * 255);
                            try {
                                const tc = patternStyle.tileCanvas;
                                const tctx = tc.getContext('2d');
                                // Use source-in to replace black pixels with the base color while preserving alpha
                                tctx.globalCompositeOperation = 'source-in';
                                tctx.fillStyle = `rgb(${r},${g},${b})`;
                                tctx.fillRect(0, 0, tc.width, tc.height);
                                tctx.globalCompositeOperation = 'source-over';
                                // Recreate the pattern from the tinted canvas
                                const tintedPattern = ctx.createPattern(tc, 'repeat');
                                if (tintedPattern && patternStyle.tileMatrix) {
                                    const [a, bm, c, d, e, f] = patternStyle.tileMatrix;
                                    tintedPattern.setTransform(new DOMMatrix([a, bm, c, d, e, f]));
                                }
                                patternStyle = { style: tintedPattern || patternStyle.style, paintType: 2 };
                            } catch (_) { }
                            if (isStroke)
                                setStrokeRGB(base);
                            else
                                setFillRGB(base);
                        }
                        if (isStroke)
                            vector.setStrokePattern(patternStyle);
                        else {
                            vector.setFillPattern(patternStyle);
                            // Text rendering uses currentColor directly; propagate
                            // non-stroking pattern/gradient styles to text fills.
                            if (patternStyle && typeof patternStyle === 'object' && patternStyle.style) {
                                const styleObj = patternStyle.style;
                                currentColor = styleObj;
                            }
                            else {
                                currentColor = patternStyle;
                            }
                        }
                        // If uncolored (Pattern with underlying base color), nums may carry fallback color; apply if provided
                        if (patternStyle.paintType !== 2 && Array.isArray(nums) && nums.length) {
                            const base = componentsToRGB(nums, 'DeviceRGB');
                            if (isStroke)
                                setStrokeRGB(base);
                            else
                                setFillRGB(base);
                        }
                        i++;
                        continue;
                    }
                    // Fallback if pattern not resolved: leave current color as-is
                    i++;
                    continue;
                }
                // Non-pattern color spaces
                const resolvedRgb = (!isStroke && resourceHelper && typeof resourceHelper.colorToRGB === 'function' && csName && csName !== 'DeviceGray' && csName !== 'DeviceRGB' && csName !== 'DeviceCMYK')
                    ? resourceHelper.colorToRGB(csName, nums)
                    : (isStroke && resourceHelper && typeof resourceHelper.colorToRGB === 'function' && csName && csName !== 'DeviceGray' && csName !== 'DeviceRGB' && csName !== 'DeviceCMYK')
                        ? resourceHelper.colorToRGB(csName, nums)
                        : null;
                if (!resolvedRgb) {
                    const csDetails = resourceHelper && typeof resourceHelper.resolveColorSpaceDetails === 'function'
                        ? resourceHelper.resolveColorSpaceDetails(csName)
                        : null;
                    if (csDetails && csDetails.originalKind === 'Separation' && csDetails.separationName === 'Black') {
                        const k = clamp01(nums && nums.length ? nums[0] : 0);
                        const gray = 1 - k;
                        const rgb = [gray, gray, gray];
                        if (!isStroke)
                            setFillRGB(rgb);
                        else
                            setStrokeRGB(rgb);
                        i++;
                        continue;
                    }
                }
                const rgb = resolvedRgb || componentsToRGB(nums, csName);
                if (!isStroke)
                    setFillRGB(rgb);
                else
                    setStrokeRGB(rgb);
                // Keep the vector renderer's colour-space state in sync. Overprint
                // compositing must only fire for a genuine DeviceCMYK colorant; an
                // ICCBased space (even with a CMYK alternate, which normalises to
                // "DeviceCMYK") must never overprint (Ghent ICCbasedCMYK test). The
                // scn/sc path previously left stale DeviceCMYK state from a prior
                // `k`, so ICCBased fills wrongly overprinted.
                {
                    const rawCsForVec = isStroke ? currentStrokeCSRaw : currentNonStrokeCSRaw;
                    let isGenuineCmyk = (csName === 'DeviceCMYK');
                    if (isGenuineCmyk && rawCsForVec && rawCsForVec !== 'DeviceCMYK' &&
                        resourceHelper && typeof resourceHelper.resolveColorSpaceDetails === 'function') {
                        try {
                            const d = resourceHelper.resolveColorSpaceDetails(rawCsForVec);
                            if (d && d.kind && d.kind !== 'DeviceCMYK') isGenuineCmyk = false;
                        } catch (_) { /* keep normalised classification */ }
                    }
                    const cmykForVec = (isGenuineCmyk && Array.isArray(nums))
                        ? [clamp01(nums[0] || 0), clamp01(nums[1] || 0), clamp01(nums[2] || 0), clamp01(nums[3] || 0)]
                        : null;
                    if (!isStroke)
                        vector.setFillColorSpace(isGenuineCmyk ? 'DeviceCMYK' : (csName || 'DeviceRGB'), cmykForVec);
                    else
                        vector.setStrokeColorSpace(isGenuineCmyk ? 'DeviceCMYK' : (csName || 'DeviceRGB'), cmykForVec);
                    // Capture CMYK for the DeviceCMYK blend-space buffer even when the
                    // space is ICCBased-CMYK (normalises to "DeviceCMYK", 4 components):
                    // its components map numerically into the DeviceCMYK blend space.
                    // Distinct from overprint (fillCMYK) which stays DeviceCMYK-only.
                    const capCmyk = (isGenuineCmyk && Array.isArray(nums) && nums.length >= 4)
                        ? [clamp01(nums[0] || 0), clamp01(nums[1] || 0), clamp01(nums[2] || 0), clamp01(nums[3] || 0)]
                        : null;
                    if (!isStroke) vector.fillCmykCapture = capCmyk;
                    else vector.strokeCmykCapture = capCmyk;
                }
                i++;
                continue;
            }
            if (op === 'gs') {
                // Set graphics state from ExtGState
                const nameTok = i >= 1 ? tokens[i - 1] : null;
                let gsName = (nameTok && (nameTok.type === 'name' || nameTok.type === 'operator')) ? String(nameTok.value) : '';
                if (gsName.startsWith('/'))
                    gsName = gsName.slice(1);
                const gsRaw = lookupExtGState(gsName);
                const gs = (gsRaw && typeof gsRaw === 'object') ? gsRaw : parseExtGStateString(String(gsRaw || ''));
                if (gs) {
                    const caValue = readGsNumber(gs, 'ca');
                    if (caValue != null) {
                        applyFillOpacityValue(caValue);
                    }
                    const CAValue = readGsNumber(gs, 'CA');
                    if (CAValue != null) {
                        applyStrokeOpacityValue(CAValue);
                    }
                    if (gs.BM) {
                        const mapped = mapBlendMode(gs.BM);
                        if (mapped) {
                            currentBlendMode = mapped;
                            ctx.globalCompositeOperation = mapped;
                            // Set blend mode on vector renderer for custom PDF blending
                            vector.setBlendMode(gs.BM); // Use PDF name (e.g., 'Multiply'), not Canvas name
                            // Expose blend mode for form XObject rendering
                            if (typeof window !== 'undefined') {
                                window.__pdfCurrentBlendMode = mapped;
                            }
                        }
                    }
                    if (Array.isArray(gs.Font) && gs.Font.length >= 2) {
                        let fname = String(gs.Font[0] || '');
                        if (fname.startsWith('/'))
                            fname = fname.slice(1);
                        const dot = fname.indexOf('.');
                        if (dot >= 0)
                            fname = fname.slice(0, dot);
                        const fSize = Number(gs.Font[1]);
                        if (Number.isFinite(fSize))
                            currentFontSize = fSize;
                        if (fonts && fonts[fname]) {
                            currentFont = fonts[fname];
                            currentFontName = fname;
                        }
                        debugLog('ExtGState font', { name: fname, size: currentFontSize, found: !!(fonts && fonts[fname]) });
                    }
                    // Line width (LW)
                    const lwVal = readGsNumber(gs, 'LW');
                    if (lwVal != null) vector.setLineWidth(lwVal);
                    // Line cap (LC): 0=butt, 1=round, 2=square
                    const lcVal = readGsNumber(gs, 'LC');
                    if (lcVal != null) {
                        const capMap = { 0: 'butt', 1: 'round', 2: 'square' };
                        vector.setLineCap(capMap[lcVal] || 'butt');
                    }
                    // Line join (LJ): 0=miter, 1=round, 2=bevel
                    const ljVal = readGsNumber(gs, 'LJ');
                    if (ljVal != null) {
                        const joinMap = { 0: 'miter', 1: 'round', 2: 'bevel' };
                        vector.setLineJoin(joinMap[ljVal] || 'miter');
                    }
                    // Miter limit (ML)
                    const mlVal = readGsNumber(gs, 'ML');
                    if (mlVal != null) vector.setMiterLimit(mlVal);
                    // Dash pattern (D)
                    if (gs.D && typeof gs.D === 'object' && Array.isArray(gs.D.pattern)) {
                        vector.setDash(gs.D.pattern, gs.D.phase || 0);
                    }
                    // Rendering intent (RI)
                    const riVal = typeof gs.RI === 'string' ? gs.RI :
                        (gs.RI && typeof gs.RI === 'object' && gs.RI.value) ? String(gs.RI.value) : null;
                    if (riVal) applyRenderingIntent(riVal);
                    // Flatness (FL)
                    const flVal = readGsNumber(gs, 'FL');
                    if (flVal != null) {
                        currentFlatness = flVal;
                        vector.setFlatness(flVal);
                    }
                    // Smoothness (SM)
                    const smVal = readGsNumber(gs, 'SM');
                    if (smVal != null) currentSmoothness = Math.max(0, Math.min(1, smVal));
                    // Stroke adjustment (SA)
                    if (gs.SA === true || gs.SA === false) currentStrokeAdjust = gs.SA;
                    // Alpha is shape (AIS)
                    if (gs.AIS === true || gs.AIS === false) currentAlphaIsShape = gs.AIS;
                    // Text knockout (TK)
                    if (gs.TK === true || gs.TK === false) currentTextKnockout = gs.TK;
                    // Overprint stroke (OP)
                    if (gs.OP === true || gs.OP === false) {
                        currentOverprintStroke = gs.OP;
                        // Per spec: if op is absent, inherit from OP
                        if (gs.op === undefined) currentOverprintFill = gs.OP;
                    }
                    // Overprint fill (op)
                    if (gs.op === true || gs.op === false) currentOverprintFill = gs.op;
                    // Overprint mode (OPM)
                    const opmVal = readGsNumber(gs, 'OPM');
                    if (opmVal != null) currentOPM = opmVal;
                    // Sync overprint state to vector renderer
                    vector.setOverprint(currentOverprintStroke, currentOverprintFill, currentOPM);
                    // Store function/dict references
                    if (gs.BG !== undefined) currentBG = gs.BG;
                    if (gs.BG2 !== undefined) currentBG2 = gs.BG2;
                    if (gs.UCR !== undefined) currentUCR = gs.UCR;
                    if (gs.UCR2 !== undefined) currentUCR2 = gs.UCR2;
                    if (gs.TR !== undefined) currentTR = gs.TR;
                    if (gs.TR2 !== undefined) currentTR2 = gs.TR2;
                    if (gs.HT !== undefined) currentHT = gs.HT;
                    if (gs.SMask !== undefined) {
                        const prevKey = smaskKey(currentSMask);
                        currentSMask = gs.SMask;
                        const newKey = smaskKey(currentSMask);
                        if (softMasksEnabled && newKey !== prevKey) {
                            // Mask changed: finish any active layer, then start the new one.
                            if (smaskLayer) flushSoftMaskLayer();
                            if (!smaskIsNone(currentSMask)) {
                                await openSoftMaskLayer(currentSMask);
                            }
                        }
                    }
                    if (gs.UseBlackPtComp !== undefined) currentUseBlackPtComp = gs.UseBlackPtComp;
                }
                i++;
                continue;
            }
        }
        if (tok.type === 'operator') {
            let op = tok.value;
            // Normalize operator: strip trailing % (PDF comment character)
            if (typeof op === 'string' && op.includes('%')) {
                op = op.split('%')[0];
            }
            if (op === 'm' && i >= 2) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                const p = transformPoint(tokens[i - 2].value, tokens[i - 1].value, globalTransform);
                vector.moveTo(p[0], p[1]);
                i++;
                continue;
            }
            if (op === 'l' && i >= 2) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                const p = transformPoint(tokens[i - 2].value, tokens[i - 1].value, globalTransform);
                vector.lineTo(p[0], p[1]);
                i++;
                continue;
            }
            if (op === 'c' && i >= 6) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                const p1 = transformPoint(tokens[i - 6].value, tokens[i - 5].value, globalTransform);
                const p2 = transformPoint(tokens[i - 4].value, tokens[i - 3].value, globalTransform);
                const p3 = transformPoint(tokens[i - 2].value, tokens[i - 1].value, globalTransform);
                vector.curveTo(p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]);
                i++;
                continue;
            }
            if (op === 'v' && i >= 4) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                // v operator: x2 y2 x3 y3 - initial control point is current point
                const p2 = transformPoint(tokens[i - 4].value, tokens[i - 3].value, globalTransform);
                const p3 = transformPoint(tokens[i - 2].value, tokens[i - 1].value, globalTransform);
                vector.curveToV(p2[0], p2[1], p3[0], p3[1]);
                i++;
                continue;
            }
            if (op === 'y' && i >= 4) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                // y operator: x1 y1 x3 y3 - final control point equals final point
                const p1 = transformPoint(tokens[i - 4].value, tokens[i - 3].value, globalTransform);
                const p3 = transformPoint(tokens[i - 2].value, tokens[i - 1].value, globalTransform);
                vector.curveToY(p1[0], p1[1], p3[0], p3[1]);
                i++;
                continue;
            }
            if (op === 'h') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.closePath();
                i++;
                continue;
            }
            if (op === 're' && i >= 4) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                const x = tokens[i - 4].value;
                const y = tokens[i - 3].value;
                const w = tokens[i - 2].value;
                const h = tokens[i - 1].value;
                const rectPts = [
                    transformPoint(x, y, globalTransform),
                    transformPoint(x + w, y, globalTransform),
                    transformPoint(x + w, y + h, globalTransform),
                    transformPoint(x, y + h, globalTransform)
                ];
                vector.rect(rectPts);
                i++;
                continue;
            }
            if (op === 'W' || op === 'W*') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.markClip(op === 'W*' ? 'evenodd' : 'nonzero');
                i++;
                continue;
            }
            if (op === 'f' || op === 'F' || op === 'f*') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.fill(op === 'f*' ? 'evenodd' : 'nonzero');
                i++;
                continue;
            }
            if (op === 'S') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.stroke();
                i++;
                continue;
            }
            if (op === 's') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.closePath();
                vector.stroke();
                i++;
                continue;
            }
            if (op === 'B' || op === 'B*') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.fillAndStroke(op === 'B*' ? 'evenodd' : 'nonzero');
                i++;
                continue;
            }
            if (op === 'b' || op === 'b*') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.closePath();
                vector.fillAndStroke(op === 'b*' ? 'evenodd' : 'nonzero');
                i++;
                continue;
            }
            if (op === 'n') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.discardPath();
                i++;
                continue;
            }
        }
        if (tok.type === 'operator') {
            const op = tok.value;
            if (op === 'w' && i >= 1) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.setLineWidth(tokens[i - 1].value);
                i++;
                continue;
            }
            if (op === 'J' && i >= 1) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                const capIdx = Math.round(tokens[i - 1].value) | 0;
                const caps = ['butt', 'round', 'square'];
                vector.setLineCap(caps[capIdx] || 'butt');
                i++;
                continue;
            }
            if (op === 'j' && i >= 1) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                const joinIdx = Math.round(tokens[i - 1].value) | 0;
                const joins = ['miter', 'round', 'bevel'];
                vector.setLineJoin(joins[joinIdx] || 'miter');
                i++;
                continue;
            }
            if (op === 'M' && i >= 1) {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                vector.setMiterLimit(tokens[i - 1].value);
                i++;
                continue;
            }
            if (op === 'd' && i >= 2 && tokens[i - 2].type === 'array' && tokens[i - 1].type === 'number') {
                if (skipPathPainting) {
                    i++;
                    continue;
                }
                const arrTokens = tokens[i - 2].value || [];
                const pattern = arrTokens.filter(t => t.type === 'number').map(t => t.value);
                vector.setDash(pattern, tokens[i - 1].value);
                i++;
                continue;
            }
            if (op === 'ri' && i >= 1) {
                // Rendering intent (best-effort mapped to canvas quality hints).
                const intentTok = tokens[i - 1];
                let intent = (intentTok && (intentTok.type === 'name' || intentTok.type === 'operator')) ? String(intentTok.value) : '';
                if (intent.startsWith('/')) intent = intent.slice(1);
                // Valid values: AbsoluteColorimetric, RelativeColorimetric, Saturation, Perceptual
                if (intent)
                    applyRenderingIntent(intent);
                debugLog('Set rendering intent', intent);
                i++;
                continue;
            }
            if (op === 'i' && i >= 1) {
                // Flatness tolerance - controls curve approximation precision
                const flatness = Number(tokens[i - 1].value);
                if (Number.isFinite(flatness)) {
                    currentFlatness = flatness;
                    vector.setFlatness(currentFlatness);
                }
                debugLog('Set flatness tolerance', flatness);
                i++;
                continue;
            }
        }
        // Handle BI (Begin Inline Image)
        // Support both old-style tokens {type: 'operator', value: 'BI'}
        // and new-style from tokenizeContent {op: 'BI', args: [...]}
        const isBI = (tok.type === 'operator' && tok.value === 'BI') || (tok.op === 'BI');
        if (isBI) {
            if (textOnlyLayer || skipImagePainting) {
                i++;
                continue;
            }
            debugLog('BI - begin inline image');

            // Check if next token is INLINE (from tokenizeContent)
            if (i + 1 < tokens.length && tokens[i + 1].op === 'INLINE') {
                // New tokenizer format with extracted binary data
                const dictStr = tok.args && tok.args[0] ? tok.args[0] : '';
                const bin = tokens[i + 1].args && tokens[i + 1].args[0] ? tokens[i + 1].args[0] : null;

                if (paintResources && typeof paintResources.decodeInlineImage === 'function' && bin) {
                    try {
                        const result = await paintResources.decodeInlineImage(dictStr, bin);
                        if (result && result.ok && result.data && result.data.el) {
                            let drawable = result.data.el;
                            // Apply current fill color to image masks (inline /IM true)
                            if (result.meta && result.meta.imageMask) {
                                const maskW = result.data.w || (drawable && drawable.width) || 0;
                                const maskH = result.data.h || (drawable && drawable.height) || 0;
                                if (maskW > 0 && maskH > 0) {
                                    const maskCanvas = document.createElement('canvas');
                                    maskCanvas.width = maskW;
                                    maskCanvas.height = maskH;
                                    const maskCtx = maskCanvas.getContext('2d');
                                    if (maskCtx) {
                                        maskCtx.drawImage(drawable, 0, 0, maskW, maskH);
                                        const img = maskCtx.getImageData(0, 0, maskW, maskH);
                                        const data = img.data;
                                        for (let p = 0; p < data.length; p += 4) {
                                            const v = data[p];
                                            data[p] = 255;
                                            data[p + 1] = 255;
                                            data[p + 2] = 255;
                                            data[p + 3] = 255 - v; // 0=paint, 1=transparent
                                        }
                                        maskCtx.putImageData(img, 0, 0);
                                        const tinted = document.createElement('canvas');
                                        tinted.width = maskW;
                                        tinted.height = maskH;
                                        const tctx = tinted.getContext('2d');
                                        if (tctx) {
                                            const fill = Array.isArray(currentFillRGB) ? currentFillRGB : [0, 0, 0];
                                            const fillOpacity = Number.isFinite(currentFillOpacity) ? currentFillOpacity : 1;
                                            tctx.fillStyle = `rgba(${Math.round(fill[0] * 255)}, ${Math.round(fill[1] * 255)}, ${Math.round(fill[2] * 255)}, ${Math.max(0, Math.min(1, fillOpacity))})`;
                                            tctx.fillRect(0, 0, maskW, maskH);
                                            tctx.globalCompositeOperation = 'destination-in';
                                            tctx.drawImage(maskCanvas, 0, 0, maskW, maskH);
                                            drawable = tinted;
                                        }
                                    }
                                }
                            }
                            // Render inline image using current transformation matrix
                            ctx.save();
                            // Inline images use the CTM for positioning
                            // The image should be 1×1 unit square in user space
                            const mat = globalTransform;
                            ctx.transform(mat[0], mat[1], mat[2], mat[3], mat[4], mat[5]);
                            ctx.scale(1, -1); // Flip vertically (PDF images are bottom-up)
                            ctx.drawImage(drawable, 0, -1, 1, 1);
                            ctx.restore();
                            debugLog('Inline image rendered successfully');
                        }
                    } catch (err) {
                        console.error('[processCommands] Inline image rendering failed:', err);
                    }
                }

                // Skip INLINE and EI tokens
                i += 2; // Skip BI and INLINE
                if (i < tokens.length && tokens[i].op === 'EI') {
                    i++; // Skip EI
                }
            } else {
                // Old tokenizer format - skip forward to find EI
                let j = i + 1;
                let foundID = false;
                while (j < tokens.length) {
                    if (tokens[j].type === 'operator' && tokens[j].value === 'ID') {
                        foundID = true;
                        debugLog('ID - inline image data start');
                        j++;
                        continue;
                    }
                    if (tokens[j].type === 'operator' && tokens[j].value === 'EI') {
                        debugLog('EI - end inline image');
                        i = j + 1;
                        break;
                    }
                    j++;
                }
                if (j >= tokens.length) {
                    i++;
                }
            }
            continue;
        }
        // Handle ID (Inline Image Data) - handled within BI block above
        if ((tok.type === 'operator' && tok.value === 'ID') || tok.op === 'ID') {
            if (textOnlyLayer || skipImagePainting) {
                i++;
                continue;
            }
            debugLog('ID - standalone inline image data (unexpected)');
            i++;
            continue;
        }
        // Handle INLINE token (from tokenizeContent) - handled within BI block above
        if (tok.op === 'INLINE') {
            if (textOnlyLayer || skipImagePainting) {
                i++;
                continue;
            }
            debugLog('INLINE - standalone inline image data (unexpected)');
            i++;
            continue;
        }
        // Handle EI (End Inline Image) - handled within BI block above
        if ((tok.type === 'operator' && tok.value === 'EI') || tok.op === 'EI') {
            if (textOnlyLayer || skipImagePainting) {
                i++;
                continue;
            }
            debugLog('EI - standalone end inline image (unexpected)');
            i++;
            continue;
        }
        if (tok.type === 'operator' && tok.value === 'Do') {
            const nameTok = tokens[i - 1];
            let xoName = '';
            if (nameTok && (nameTok.type === 'name' || nameTok.type === 'operator' || nameTok.type === 'string')) {
                xoName = String(nameTok.value || '');
                if (xoName.startsWith('/'))
                    xoName = xoName.slice(1);
            }
            if (xoName && skipTextPainting && baseTextClipActive) {
                // Skip a clip-target image on the text-free background — its
                // pixels belong to the (editable) text layer, not the base.
                debugLog('Do XObject skipped (base text-clip target)', xoName);
                i++;
                continue;
            }
            if (xoName) {
                debugLog('Do XObject', xoName);
                await drawXObject(xoName, {
                    fillRGB: currentFillRGB.slice(),
                    strokeRGB: currentStrokeRGB.slice(),
                    fillOpacity: currentFillOpacity,
                    strokeOpacity: currentStrokeOpacity,
                    nonStrokeCS: currentNonStrokeCS,
                    strokeCS: currentStrokeCS,
                    blendMode: currentBlendMode,
                    renderingIntent: currentRenderingIntent
                });
            }
            else {
                debugLog('Do without name', nameTok);
            }
            i++;
            continue;
        }
        if (tok.type === 'operator' && tok.value === 'sh') {
            if (skipPathPainting) {
                i++;
                continue;
            }
            const nameTok = tokens[i - 1];
            let shName = '';
            if (nameTok && (nameTok.type === 'name' || nameTok.type === 'operator')) {
                shName = String(nameTok.value || '');
                if (shName.startsWith('/'))
                    shName = shName.slice(1);
            }
            if (shName) {
                const shading = await lookupShading(shName, globalTransform);
                const style = shading && shading.style ? shading.style : shading;
                if (shading && shading.shadingCanvas) {
                    ctx.save();
                    ctx.globalAlpha = currentFillOpacity;
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.drawImage(shading.shadingCanvas, 0, 0);
                    ctx.restore();
                }
                else if (shading && shading.meshPatternCanvas) {
                    // A mesh used by the `sh` operator paints once in shading
                    // coordinates; it is not a repeating path pattern. The
                    // ambient clipping path established by W/W* remains active
                    // across save/restore and clips this draw as required by
                    // ISO 32000-2, 8.7.4.1.
                    const t = Array.isArray(shading.meshPatternTransform) &&
                        shading.meshPatternTransform.length === 6
                        ? shading.meshPatternTransform
                        : [1, 0, 0, 1, 0, 0];
                    ctx.save();
                    ctx.globalAlpha = currentFillOpacity;
                    ctx.setTransform(t[0], t[1], t[2], t[3], t[4], t[5]);
                    ctx.drawImage(shading.meshPatternCanvas, 0, 0);
                    ctx.restore();
                }
                else if (style) {
                    ctx.save();
                    ctx.globalAlpha = currentFillOpacity;
                    ctx.fillStyle = style;
                    const targetCanvas = canvas || ctx.canvas;
                    let w = 0;
                    let h = 0;
                    if (targetCanvas && typeof ctx.getTransform === 'function') {
                        const t = ctx.getTransform();
                        const sx = t && Number.isFinite(t.a) ? Math.abs(t.a) : 1;
                        const sy = t && Number.isFinite(t.d) ? Math.abs(t.d) : 1;
                        w = targetCanvas.width / (sx || 1);
                        h = targetCanvas.height / (sy || 1);
                    }
                    if (!w || !h) {
                        w = 10000;
                        h = 10000;
                    }
                    ctx.fillRect(-w, -h, w * 2, h * 2);
                    ctx.restore();
                }
            }
            i++;
            continue;
        }
        if (tok.type === 'operator' && tok.value === 'cm') {
            if (i >= 6 &&
                tokens[i - 6].type === 'number' &&
                tokens[i - 5].type === 'number' &&
                tokens[i - 4].type === 'number' &&
                tokens[i - 3].type === 'number' &&
                tokens[i - 2].type === 'number' &&
                tokens[i - 1].type === 'number') {
                const matrix = [
                    tokens[i - 6].value, tokens[i - 5].value,
                    tokens[i - 4].value, tokens[i - 3].value,
                    tokens[i - 2].value, tokens[i - 1].value
                ];
                debugLog('Concat matrix', matrix);
                globalTransform = multiplyMatrix(globalTransform, matrix);
                vector.setGraphicsTransform(globalTransform);
            }
            i++;
            continue;
        }
        // Handle MP (Mark Point) - simpler version of marked content
        if (tok.type === 'operator' && tok.value === 'MP') {
            // MP has format: tag MP
            // Just log for now, as it marks a point in the content stream
            if (i >= 1) {
                const tagTok = tokens[i - 1];
                let tag = (tagTok && (tagTok.type === 'name' || tagTok.type === 'operator')) ? String(tagTok.value) : '';
                if (tag.startsWith('/')) tag = tag.slice(1);
                debugLog('MP mark point', { tag });
            }
            i++;
            continue;
        }
        // Handle DP (Mark Point with properties)
        if (tok.type === 'operator' && tok.value === 'DP') {
            // DP has format: tag properties DP
            if (i >= 2) {
                const propTok = tokens[i - 1];
                const tagTok = tokens[i - 2];
                let tag = (tagTok && (tagTok.type === 'name' || tagTok.type === 'operator')) ? String(tagTok.value) : '';
                if (tag.startsWith('/')) tag = tag.slice(1);
                debugLog('DP mark point', { tag, hasProperties: propTok.type === 'dictionary' });
            }
            i++;
            continue;
        }
        // Handle BMC (Begin Marked Content) - simple version without properties
        if (tok.type === 'operator' && tok.value === 'BMC') {
            // BMC has format: tag BMC
            // Begins a marked content sequence without a property dictionary
            const tagTok = i >= 1 ? tokens[i - 1] : null;
            const scopeVisible = evaluateMarkedContentVisibility(tagTok, null);
            markedContentStack.push({ visible: scopeVisible, actualText: null });
            if (i >= 1) {
                let tag = (tagTok && (tagTok.type === 'name' || tagTok.type === 'operator')) ? String(tagTok.value) : '';
                if (tag.startsWith('/')) tag = tag.slice(1);
                debugLog('BMC - begin marked content', { tag, visible: scopeVisible });
            }
            i++;
            continue;
        }
        // Handle BDC (Begin Dictionary-defined Content) for ActualText
        if (tok.type === 'operator' && tok.value === 'BDC') {
            debugLog('BDC encountered', { prevType: i >= 1 ? tokens[i-1].type : 'none', prev2Type: i >= 2 ? tokens[i-2].type : 'none' });
            // BDC has format: tag dict BDC
            const tagTok = i >= 2 ? tokens[i - 2] : null;
            const propTok = i >= 1 ? tokens[i - 1] : null;
            const scopeVisible = evaluateMarkedContentVisibility(tagTok, propTok);
            const scope = { visible: scopeVisible, actualText: null };
            // Look back for dictionary with /ActualText
            if (i >= 1 && tokens[i - 1].type === 'dictionary') {
                const dict = tokens[i - 1].value || {};
                debugLog('BDC dictionary found', { keys: Object.keys(dict) });
                if (dict['/ActualText']) {
                    const actualTextValue = dict['/ActualText'];
                    // ActualText is a hex string like <feffd83cddfad83cddf2>
                    if (typeof actualTextValue === 'string') {
                        scope.actualText = decodeUtf16BeHexString(actualTextValue);
                        debugLog('BDC ActualText', { text: scope.actualText, raw: actualTextValue });
                    }
                }
            }
            markedContentStack.push(scope);
            refreshActualTextFromStack();
            i++;
            continue;
        }
        // Handle EMC (End Marked Content)
        if (tok.type === 'operator' && tok.value === 'EMC') {
            markedContentStack.pop();
            refreshActualTextFromStack();
            debugLog('EMC - ended marked content', { visible: isCurrentMarkedContentVisible(), hasActualText: !!currentActualText });
            i++;
            continue;
        }
        // Handle BX (Begin Compatibility Section)
        if (tok.type === 'operator' && tok.value === 'BX') {
            // Marks beginning of compatibility section - ignore unrecognized operators until EX
            debugLog('BX - begin compatibility section');
            i++;
            continue;
        }
        // Handle EX (End Compatibility Section)
        if (tok.type === 'operator' && tok.value === 'EX') {
            // Marks end of compatibility section
            debugLog('EX - end compatibility section');
            i++;
            continue;
        }
        // Handle d0 (Type 3 font - set glyph width)
        if (tok.type === 'operator' && tok.value === 'd0') {
            // d0: wx wy d0 - sets the glyph width for Type 3 fonts
            if (i >= 2) {
                const wx = tokens[i - 2].value;
                const wy = tokens[i - 1].value;
                debugLog('Type 3 font glyph width', { wx, wy });
            }
            i++;
            continue;
        }
        // Handle d1 (Type 3 font - set glyph width and bounding box)
        if (tok.type === 'operator' && tok.value === 'd1') {
            // d1: wx wy llx lly urx ury d1 - sets glyph width and bounding box for Type 3 fonts
            if (i >= 6) {
                const wx = tokens[i - 6].value;
                const wy = tokens[i - 5].value;
                const llx = tokens[i - 4].value;
                const lly = tokens[i - 3].value;
                const urx = tokens[i - 2].value;
                const ury = tokens[i - 1].value;
                debugLog('Type 3 font glyph width and bbox', { wx, wy, bbox: [llx, lly, urx, ury] });
            }
            // d1 declares a colour-independent glyph: ignore colour operators for
            // the remainder of this CharProc so the glyph inherits the caller's
            // fill colour (§9.6.5).
            suppressColorOps = true;
            i++;
            continue;
        }
        // Handle Tf (set font and size) - can be used both inside and outside text objects
        if (tok.type === 'operator') {
            let op = tok.value;
            // Normalize operator: strip trailing % (PDF comment character)
            if (typeof op === 'string' && op.includes('%')) {
                op = op.split('%')[0];
            }
            if (op === 'Tf') {
            if (i >= 2) {
                capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 2])} ${serializeTokenForOperatorCapture(tokens[i - 1])} Tf`);
                const sizeTok = tokens[i - 1];
                const fontTok = tokens[i - 2];
                if (sizeTok.type === 'number') {
                    currentFontSize = sizeTok.value;
                }
                if (fontTok.type === 'operator' || fontTok.type === 'string' || fontTok.type === 'name') {
                    let fname = String(fontTok.value);
                    if (fname.startsWith('/'))
                        fname = fname.slice(1);
                    const dot = fname.indexOf('.');
                    if (dot >= 0)
                        fname = fname.slice(0, dot);
                    currentFont = fonts[fname] || null;
                    currentFontName = fname;
                    debugLog('Set font', { name: fname, size: currentFontSize, found: !!currentFont });
                }
                else if (!currentFont) {
                    debugLog('Tf operator without font operand');
                }
            }
            i++;
            continue;
            }
        }
        if (tok.type === 'operator') {
            let op = tok.value;
            // Normalize operator: strip trailing % (PDF comment character)
            if (typeof op === 'string' && op.includes('%')) {
                op = op.split('%')[0];
            }
            if (op === 'BT') {
                inTextObject = true;
                debugLog('Begin text object');
                // Per PDF text object semantics, BT resets only the text and text-line
                // matrices. Text state parameters (Tc/Tw/Tz/TL/Tf/Tr/Ts) persist
                // until explicitly changed.
                textTransform = identity.slice();
                textLineMatrix = identity.slice();
                i++;
                continue;
            }
            if (op === 'ET') {
                // Base/text-free layer: a clip-mode text object means the next
                // image is a clip target (renders the text visual) — flag it so
                // the Do handler skips it, leaving the editable text to stand in.
                if (skipTextPainting && textRenderMode >= 4 && textRenderMode <= 7) {
                    baseTextClipActive = true;
                }
                if (pendingTextClipPath && pendingTextClipHasGeometry) {
                    try {
                        ctx.clip(pendingTextClipPath, 'nonzero');
                    }
                    catch (_) {
                        try {
                            ctx.clip(pendingTextClipPath);
                        }
                        catch (_) { }
                    }
                }
                pendingTextClipPath = null;
                pendingTextClipHasGeometry = false;
                inTextObject = false;
                debugLog('End text object');
                i++;
                continue;
            }
        }
        if (inTextObject && tok.type === 'operator') {
            let op = tok.value;
            // Normalize operator: strip trailing % (PDF comment character)
            if (typeof op === 'string' && op.includes('%')) {
                op = op.split('%')[0];
            }
            if (op === 'Tm') {
                debugLog('[DEBUG] Tm operator found at token index', i);
                if (i >= 6 &&
                    tokens[i - 6].type === 'number' &&
                    tokens[i - 5].type === 'number' &&
                    tokens[i - 4].type === 'number' &&
                    tokens[i - 3].type === 'number' &&
                    tokens[i - 2].type === 'number' &&
                    tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 6])} ${serializeTokenForOperatorCapture(tokens[i - 5])} ${serializeTokenForOperatorCapture(tokens[i - 4])} ${serializeTokenForOperatorCapture(tokens[i - 3])} ${serializeTokenForOperatorCapture(tokens[i - 2])} ${serializeTokenForOperatorCapture(tokens[i - 1])} Tm`);
                    const oldTransform = textTransform.slice();
                    textTransform = [
                        tokens[i - 6].value, tokens[i - 5].value,
                        tokens[i - 4].value, tokens[i - 3].value,
                        tokens[i - 2].value, tokens[i - 1].value
                    ];
                    textLineMatrix = textTransform.slice();
                    debugLog('[TM-DEBUG] Set text matrix', {
                        old: oldTransform,
                        new: textTransform.slice(),
                        tokenIndex: i
                    });
                } else {
                    debugLog('[DEBUG] Tm skipped - insufficient number tokens', {i, hasEnough: i >= 6});
                }
                i++;
                continue;
            }
            if (op === 'Td' || op === 'TD') {
                if (i >= 2 && tokens[i - 2].type === 'number' && tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 2])} ${serializeTokenForOperatorCapture(tokens[i - 1])} ${op}`);
                    const dx = tokens[i - 2].value;
                    const dy = tokens[i - 1].value;
                    const beforeTransform = textTransform.slice();
                    debugLog('[TD-DEBUG] Before Td/TD', {
                        dx, dy,
                        textTransform: beforeTransform,
                        textLineMatrix: textLineMatrix.slice(),
                        tokenIndex: i
                    });
                    translateTextLine(dx, dy);
                    if (op === 'TD')
                        textLeading = -dy;
                    debugLog('[TD-DEBUG] After Td/TD', {
                        textTransform: textTransform.slice(),
                        delta: {
                            e: textTransform[4] - beforeTransform[4],
                            f: textTransform[5] - beforeTransform[5]
                        }
                    });
                }
                i++;
                continue;
            }
            if (op === 'TL') {
                if (i >= 1 && tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 1])} TL`);
                    textLeading = tokens[i - 1].value;
                    debugLog('Set text leading', textLeading);
                }
                i++;
                continue;
            }
            if (op === 'Tc') {
                if (i >= 1 && tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 1])} Tc`);
                    charSpacing = tokens[i - 1].value;
                    debugLog('Set char spacing', charSpacing);
                }
                i++;
                continue;
            }
            if (op === 'Tw') {
                if (i >= 1 && tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 1])} Tw`);
                    wordSpacing = tokens[i - 1].value;
                    debugLog('Set word spacing', wordSpacing);
                }
                i++;
                continue;
            }
            if (op === 'Tz') {
                if (i >= 1 && tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 1])} Tz`);
                    const scalePct = tokens[i - 1].value;
                    textHScale = Number.isFinite(scalePct) ? scalePct / 100 : 1;
                    debugLog('Set horizontal scale', textHScale);
                }
                i++;
                continue;
            }
            if (op === 'Ts') {
                if (i >= 1 && tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 1])} Ts`);
                    textRise = tokens[i - 1].value;
                    debugLog('Set text rise', textRise);
                }
                i++;
                continue;
            }
            if (op === 'Tr') {
                if (i >= 1 && tokens[i - 1].type === 'number') {
                    capturePendingOperatorForNextRun(() => `${serializeTokenForOperatorCapture(tokens[i - 1])} Tr`);
                    textRenderMode = Math.round(tokens[i - 1].value) | 0;
                    debugLog('Set text rendering mode', textRenderMode);
                }
                i++;
                continue;
            }
            if (op === 'T*') {
                capturePendingOperatorForNextRun('T*');
                applyLineFeed();
                debugLog('Line feed', { leading: textLeading });
                i++;
                continue;
            }
            if (op === "'") {
                const runStart = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                applyLineFeed();
                if (currentFont && i >= 1) {
                    const operand = tokens[i - 1];
                    if (operand && (operand.type === 'string' || operand.type === 'hexstring')) {
                        const adv = await drawTextOperand(operand);
                        const runEnd = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                        captureOperatorGroup(runStart, runEnd, () => `${serializeTokenForOperatorCapture(operand)} '`);
                        debugLog('Single-quote text draw', { advance: adv });
                    }
                    else {
                        debugLog('Single-quote operand ignored', operand);
                    }
                }
                else {
                    debugLog('Single-quote skipped - no current font');
                }
                i++;
                continue;
            }
            if (op === '"') {
                const runStart = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                if (i >= 3) {
                    const stringTok = tokens[i - 1];
                    const charTok = tokens[i - 2];
                    const wordTok = tokens[i - 3];
                    if (wordTok && wordTok.type === 'number')
                        wordSpacing = wordTok.value;
                    if (charTok && charTok.type === 'number')
                        charSpacing = charTok.value;
                    applyLineFeed();
                    if (currentFont && (stringTok.type === 'string' || stringTok.type === 'hexstring')) {
                        const adv = await drawTextOperand(stringTok);
                        const runEnd = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                        captureOperatorGroup(runStart, runEnd, () => `${serializeTokenForOperatorCapture(wordTok)} ${serializeTokenForOperatorCapture(charTok)} ${serializeTokenForOperatorCapture(stringTok)} "`);
                        debugLog('Double-quote text draw', { advance: adv, charSpacing, wordSpacing });
                    }
                    else {
                        debugLog('Double-quote operand ignored', stringTok);
                    }
                }
                else {
                    applyLineFeed();
                }
                i++;
                continue;
            }
            if (op === 'Tj') {
                const runStart = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                if (currentFont && i >= 1) {
                    const operand = tokens[i - 1];
                    if (operand.type === 'string' || operand.type === 'hexstring') {
                        if (__dbg) debugLog('[DEBUG] Tj drawing', {text: (operand.value || '').substring(0, 20), textTransform: textTransform.slice(), tokenIndex: i});
                        const consumed = await drawTextOperand(operand);
                        const runEnd = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                        captureOperatorGroup(runStart, runEnd, () => `${serializeTokenForOperatorCapture(operand)} Tj`);
                        if (__dbg) debugLog('Tj draw', { length: (_d = (_b = (_a = operand === null || operand === void 0 ? void 0 : operand.value) === null || _a === void 0 ? void 0 : _a.length) !== null && _b !== void 0 ? _b : (_c = operand === null || operand === void 0 ? void 0 : operand.bytes) === null || _c === void 0 ? void 0 : _c.length) !== null && _d !== void 0 ? _d : 0, advance: consumed });
                    }
                    else {
                        if (__dbg) debugLog('Tj operand ignored', operand);
                    }
                }
                else if (currentActualText && textCollector && i >= 1) {
                    // Even without font, collect ActualText for selection (e.g., emojis in Type3 fonts)
                    const operand = tokens[i - 1];
                    if (operand.type === 'string' || operand.type === 'hexstring') {
                        const M = multiplyMatrix(globalTransform, textTransform);
                        const sourceRunId = Number.isFinite(sharedTextRunState.ordinal)
                            ? sharedTextRunState.ordinal++
                            : null;
                        const includeCurrentRun = !onlyRunIds || !Number.isFinite(sourceRunId) || onlyRunIds.has(sourceRunId);
                        const suppressCurrentRun = !!(omitRunIds && Number.isFinite(sourceRunId) && omitRunIds.has(sourceRunId));
                        if (!includeCurrentRun || suppressCurrentRun) {
                            i++;
                            continue;
                        }
                        textCollector.push({
                            text: currentActualText,
                            matrix: M.slice(),
                            start: 0,
                            end: currentFontSize || 12,
                            sourceRunId,
                            fontSize: currentFontSize || 12
                        });
                        const runEnd = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                        captureOperatorGroup(runStart, runEnd, () => `${serializeTokenForOperatorCapture(operand)} Tj`);
                        debugLog('Tj ActualText collected (no font)', { text: currentActualText });
                    }
                }
                else {
                    if (__dbg) debugLog('Tj skipped - no current font');
                }
                i++;
                continue;
            }
            if (op === 'TJ') {
                const runStart = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                if (currentFont && i >= 1) {
                    const arrToken = tokens[i - 1];
                    if (arrToken.type === 'array' && Array.isArray(arrToken.value)) {
                        const textStateMatrix = multiplyMatrix(textTransform, [textHScale, 0, 0, 1, 0, textRise]);
                        const M = multiplyMatrix(globalTransform, textStateMatrix);
                        // Use transparent color for invisible rendering modes (3 and 7)
                        const renderColor = (textRenderMode === 3 || textRenderMode === 7) ? 'transparent' : currentColor;
                        const textRenderOptions = createTextRenderOptions();
                        let charPos = 0;
                        const tcBefore = textCollector ? textCollector.length : 0;
                        const tjKernValues = [];
                        let tjStringSegCount = 0;
                        for (let segIndex = 0; segIndex < arrToken.value.length; segIndex++) {
                            const seg = arrToken.value[segIndex];
                            if (seg.type === 'string' || seg.type === 'hexstring') {
                                const nextPos = renderStringToken(seg, ctx, currentFont, M, charPos, currentFontSize, renderColor, charSpacing, wordSpacing, textCollector, currentActualText, currentFontName, textRenderOptions);
                                if (__dbg) debugLog('TJ segment', { delta: nextPos - charPos, start: charPos });
                                // Type3 glyph painting for TJ-array segments (§9.6.5):
                                // renderStringToken only advances/collects for Type3
                                // fonts, so re-execute each glyph's CharProc here.
                                const _t3TJ = currentFont && currentFont.pdf && currentFont.pdf.type3;
                                if (_t3TJ && !skipTextPainting && textRenderMode !== 3 && textRenderMode !== 7) {
                                    await paintType3Run(seg, textStateMatrix, renderColor, charPos);
                                }
                                charPos = nextPos;
                                tjStringSegCount++;
                            }
                            else if (seg.type === 'number') {
                                const nextSeg = arrToken.value[segIndex + 1];
                                // Tolerate malformed PDFs that embed text-state operators inside TJ arrays,
                                // e.g. [ (A) 0 Tc -250 (B) ] TJ.
                                if (nextSeg && nextSeg.type === 'operator') {
                                    const inlineOp = nextSeg.value;
                                    if (inlineOp === 'Tc') {
                                        charSpacing = seg.value;
                                        if (__dbg) debugLog('TJ inline Tc', { value: charSpacing });
                                        segIndex++;
                                        continue;
                                    }
                                    if (inlineOp === 'Tw') {
                                        wordSpacing = seg.value;
                                        if (__dbg) debugLog('TJ inline Tw', { value: wordSpacing });
                                        segIndex++;
                                        continue;
                                    }
                                    if (inlineOp === 'Tz') {
                                        const scalePct = seg.value;
                                        textHScale = Number.isFinite(scalePct) ? scalePct / 100 : 1;
                                        if (__dbg) debugLog('TJ inline Tz', { value: textHScale });
                                        segIndex++;
                                        continue;
                                    }
                                    if (inlineOp === 'Ts') {
                                        textRise = seg.value;
                                        if (__dbg) debugLog('TJ inline Ts', { value: textRise });
                                        segIndex++;
                                        continue;
                                    }
                                    if (inlineOp === 'Tr') {
                                        textRenderMode = Math.round(seg.value) | 0;
                                        if (__dbg) debugLog('TJ inline Tr', { value: textRenderMode });
                                        segIndex++;
                                        continue;
                                    }
                                }
                                const dx = -(seg.value / 1000) * currentFontSize;
                                charPos += dx;
                                tjKernValues.push(dx);
                                if (__dbg) debugLog('TJ adjust', { value: seg.value, dx });
                            }
                        }
                        if (textCollector && tjKernValues.length > 0 && tjStringSegCount > 1) {
                            const newItems = textCollector.slice(tcBefore);
                            const allSingleChar = newItems.every(item => item && typeof item.text === 'string' && item.text.length <= 1);
                            if (allSingleChar) {
                                const sorted = tjKernValues.slice().sort((a, b) => a - b);
                                const mid = Math.floor(sorted.length / 2);
                                const medianKern = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
                                if (Math.abs(medianKern) > 0.0001) {
                                    for (let j = tcBefore; j < textCollector.length; j++) {
                                        if (textCollector[j]) {
                                            textCollector[j].charSpacing = (textCollector[j].charSpacing || 0) + medianKern;
                                        }
                                    }
                                }
                            }
                        }
                        if (textRenderOptions.clipUsed) {
                            pendingTextClipHasGeometry = true;
                        }
                        textTransform = multiplyMatrix(textTransform, translationMatrix(charPos * textHScale, 0));
                        const runEnd = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                        captureOperatorGroup(runStart, runEnd, () => `${serializeTokenForOperatorCapture(arrToken)} TJ`);
                    }
                    else if (arrToken.type === 'string' || arrToken.type === 'hexstring') {
                        // Some generators incorrectly emit `(text) TJ` instead of `(text) Tj`
                        // or `[ (text) ] TJ`. Treat it like a regular Tj.
                        const adv = await drawTextOperand(arrToken);
                        const runEnd = Number.isFinite(sharedTextRunState.ordinal) ? sharedTextRunState.ordinal : null;
                        captureOperatorGroup(runStart, runEnd, () => `${serializeTokenForOperatorCapture(arrToken)} TJ`);
                        debugLog('TJ treated as Tj', { advance: adv });
                    }
                    else {
                        debugLog('TJ operand ignored', arrToken);
                    }
                }
                else {
                    debugLog('TJ skipped - no current font');
                }
                i++;
                continue;
            }
        }
        i++;
    }
    // End of content: composite any still-active soft-mask layer (page-level SMask
    // with no closing Q, or unbalanced content).
    if (smaskLayer) {
        try { flushSoftMaskLayer(); } catch (_) {}
    }
}

  // Expose to window
  if (typeof window !== 'undefined') {
    window.processCommands = processCommands;
    window.setOperatorDependencies = setDependencies;
  }
})();
