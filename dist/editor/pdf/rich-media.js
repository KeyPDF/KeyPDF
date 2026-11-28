// Rich-media (multimedia) annotation support for the viewer.
//
// Renders embedded VIDEO and AUDIO carried by a PDF's multimedia annotations as
// positioned HTML5 <video>/<audio> players over the page. Handles the three
// annotation families that carry a movie/sound clip:
//   • /Screen  (+ Rendition action /S /Rendition → /R → /C MediaClip → /D
//               Filespec → /EF embedded stream, plus /CT content type)  [PDF 1.5]
//   • /RichMedia (/RichMediaContent → /Assets name tree → Filespec → /EF)  [PDF 2.0]
//   • /Movie   (legacy /Movie << /F Filespec-or-name >>)                  [PDF 1.2]
//
// The embedded stream is only decoded on the first Play click (large videos are
// not touched while their page is merely visible). Anything that isn't a
// recognised video/audio type is ignored, so 3D/Flash assets are skipped rather
// than mis-rendered.
//
// Exposes window.__pdfRenderRichMedia(params, container), called from the render
// pipeline right after renderAnnotations with the same params.
(function () {
    'use strict';
    if (typeof window === 'undefined') return;

    const EXT_MIME = {
        mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
        ogv: 'video/ogg', mpg: 'video/mpeg', mpeg: 'video/mpeg', avi: 'video/x-msvideo',
        '3gp': 'video/3gpp', mkv: 'video/x-matroska',
        mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
        oga: 'audio/ogg', ogg: 'audio/ogg', weba: 'audio/webm', flac: 'audio/flac', wma: 'audio/x-ms-wma'
    };

    const isPlayable = (mime) => /^(video|audio)\//i.test(mime || '');
    const kindOf = (mime) => (/^video\//i.test(mime || '') ? 'video' : (/^audio\//i.test(mime || '') ? 'audio' : null));

    function extMime(name) {
        const m = /\.([A-Za-z0-9]+)\s*$/.exec(String(name || ''));
        return m ? (EXT_MIME[m[1].toLowerCase()] || null) : null;
    }

    // Sniff a container type from the leading bytes when /CT and the filename
    // extension are both missing or unhelpful.
    function sniffMime(b) {
        if (!(b instanceof Uint8Array) || b.length < 12) return null;
        const a = (i) => b[i];
        // ISO-BMFF (MP4/MOV/M4A): bytes 4..7 == 'ftyp'
        if (a(4) === 0x66 && a(5) === 0x74 && a(6) === 0x79 && a(7) === 0x70) {
            const brand = String.fromCharCode(a(8), a(9), a(10), a(11));
            if (/^(M4A|mp42|M4V)/.test(brand)) return brand[0] === 'M' && brand[1] === '4' && brand[2] === 'A' ? 'audio/mp4' : 'video/mp4';
            return 'video/mp4';
        }
        // ID3-tagged MP3 or raw MPEG audio frame sync
        if (a(0) === 0x49 && a(1) === 0x44 && a(2) === 0x33) return 'audio/mpeg';
        if (a(0) === 0xFF && (a(1) & 0xE0) === 0xE0) return 'audio/mpeg';
        // EBML (WebM/Matroska)
        if (a(0) === 0x1A && a(1) === 0x45 && a(2) === 0xDF && a(3) === 0xA3) return 'video/webm';
        // OGG
        if (a(0) === 0x4F && a(1) === 0x67 && a(2) === 0x67 && a(3) === 0x53) return 'video/ogg';
        // RIFF/WAVE
        if (a(0) === 0x52 && a(1) === 0x49 && a(2) === 0x46 && a(3) === 0x46 &&
            a(8) === 0x57 && a(9) === 0x41 && a(10) === 0x56 && a(11) === 0x45) return 'audio/wav';
        return null;
    }

    function latin1ToU8(s) {
        const u = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff;
        return u;
    }

    const rawOf = (obj) => (obj && (obj.dict || obj.raw)) || '';

    async function resolveObj(key, objects) {
        try {
            if (objects && objects.has && objects.has(key)) {
                const o = objects.get(key);
                if (o && (o.dict || o.raw)) return o;
            }
            const loader = window.__pdfGetObjectByKey || window.getObjectByKey;
            if (typeof loader === 'function') return await loader(key);
        } catch (_) {}
        return null;
    }

    // Refs that lead OUT of the annotation subtree (page, tree links, structure)
    // — never follow these or the walk escapes into the whole document.
    const OUTWARD_KEY = /\/(P|Parent|Prev|Next|First|Last|Dest|A?Pg|StructParent|StructTreeRoot|OC|Root|Pages|Kids)\s+\d+\s+\d+\s+R/g;

    function refsInDict(dict) {
        const cleaned = String(dict || '').replace(OUTWARD_KEY, ' ');
        return cleaned.match(/\d+\s+\d+\s+R/g) || [];
    }

    // BFS from an annotation dict to the embedded media file spec. Returns
    // { streamKey, filename, ctHint } or null. Bounded to avoid runaway walks.
    async function findEmbeddedMedia(startDict, objects) {
        const visited = new Set();
        const queue = [{ dict: startDict, depth: 0 }];
        let ctHint = null;
        let budget = 300;
        while (queue.length && budget-- > 0) {
            const { dict, depth } = queue.shift();
            if (!dict || depth > 8) continue;
            const ct = /\/CT\s*\(([^)]*)\)/.exec(dict);
            if (ct && isPlayable(ct[1])) ctHint = ct[1];
            // Inline /EF << ... /F n g R ... >> — the embedded file stream.
            const ef = /\/EF\s*<<([\s\S]*?)>>/.exec(dict);
            if (ef) {
                const r = /\/(?:F|UF|DOS|Mac|Unix)\s+(\d+)\s+(\d+)\s+R/.exec(ef[1]);
                if (r) {
                    const nm = /\/(?:UF|F)\s*\(((?:[^\\()]|\\.)*)\)/.exec(dict);
                    return { streamKey: `${r[1]} ${r[2]}`, filename: nm ? nm[1] : '', ctHint };
                }
            }
            for (const rf of refsInDict(dict)) {
                const m = /(\d+)\s+(\d+)\s+R/.exec(rf);
                if (!m) continue;
                const key = `${m[1]} ${m[2]}`;
                if (visited.has(key)) continue;
                visited.add(key);
                const child = await resolveObj(key, objects);
                if (child) queue.push({ dict: rawOf(child), depth: depth + 1 });
            }
        }
        return null;
    }

    function parseRect(dict) {
        const m = /\/Rect\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/.exec(dict || '');
        if (!m) return null;
        const a = m.slice(1, 5).map(Number);
        if (a.some((n) => !isFinite(n))) return null;
        return [Math.min(a[0], a[2]), Math.min(a[1], a[3]), Math.max(a[0], a[2]), Math.max(a[1], a[3])];
    }

    async function getAnnotRefs(params) {
        const pd = params.pageDict || '';
        let arrText = null;
        const inline = /\/Annots\s*\[([\s\S]*?)\]/.exec(pd);
        if (inline) arrText = inline[1];
        else {
            const ref = /\/Annots\s+(\d+)\s+(\d+)\s+R/.exec(pd);
            if (ref) {
                const o = await resolveObj(`${ref[1]} ${ref[2]}`, params.objects);
                const raw = rawOf(o);
                const inner = /\[([\s\S]*)\]/.exec(raw);
                arrText = inner ? inner[1] : raw;
            }
        }
        if (!arrText) return [];
        return (arrText.match(/(\d+)\s+(\d+)\s+R/g) || []).map((r) => {
            const m = /(\d+)\s+(\d+)\s+R/.exec(r);
            return `${m[1]} ${m[2]}`;
        });
    }

    async function extractStreamBlob(streamKey, mime) {
        const obj = await resolveObj(streamKey, null);
        if (!obj) return null;
        // Decode the embedded file stream if it hasn't been materialised yet.
        // NOTE: obj.raw carries the "…stream…endstream" body; obj.dict is only the
        // dictionary head, so test obj.raw (not rawOf) for the stream keyword.
        const hasBytes = (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length) ||
            (typeof obj.decoded === 'string' && obj.decoded.length);
        if (!hasBytes && String(obj.raw || '').indexOf('stream') !== -1) {
            const dec = window.__pdfExtractAndDecodeStream;
            const bytes = window.__pdfFileBytes;
            const text = (typeof window.__pdfFileText === 'string') ? window.__pdfFileText : '';
            if (typeof dec === 'function' && bytes instanceof Uint8Array) {
                try { await dec(obj, bytes, text); obj.processed = true; } catch (_) {}
            }
        }
        let data = null;
        if (obj._decodedBytes instanceof Uint8Array && obj._decodedBytes.length) data = obj._decodedBytes;
        else if (typeof obj.decoded === 'string' && obj.decoded.length) data = latin1ToU8(obj.decoded);
        if (!data || !data.length) return null;
        let m = mime;
        if (!isPlayable(m)) m = sniffMime(data) || m || 'application/octet-stream';
        return { blob: new Blob([data], { type: m }), mime: m };
    }

    function alignLayerToCanvas(layer, container, canvas) {
        if (!canvas) { layer.style.left = '0'; layer.style.top = '0'; return; }
        try {
            const cr = container.getBoundingClientRect();
            const kr = canvas.getBoundingClientRect();
            const sx = container.offsetWidth ? (cr.width / container.offsetWidth) : 1;
            const sy = container.offsetHeight ? (cr.height / container.offsetHeight) : 1;
            layer.style.left = `${(kr.left - cr.left) / (sx || 1)}px`;
            layer.style.top = `${(kr.top - cr.top) / (sy || 1)}px`;
            layer.style.width = (canvas.style.width || `${canvas.offsetWidth}px`);
            layer.style.height = (canvas.style.height || `${canvas.offsetHeight}px`);
        } catch (_) {}
    }

    function buildPlayer(item) {
        // Placeholder shown until the user clicks Play (so we don't decode the
        // stream — potentially tens of MB — for every visible page).
        const wrap = document.createElement('div');
        wrap.className = 'pdf-richmedia-item';
        wrap.style.cssText = `position:absolute;left:${item.left}%;top:${item.top}%;width:${item.w}%;height:${item.h}%;` +
            'pointer-events:auto;box-sizing:border-box;overflow:hidden;border-radius:4px;';

        const poster = document.createElement('button');
        poster.type = 'button';
        poster.title = (item.kind === 'audio' ? 'Play audio' : 'Play video') + (item.filename ? ` — ${item.filename}` : '');
        poster.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:1px solid rgba(255,255,255,.35);' +
            'background:rgba(15,23,42,.55);color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;' +
            'flex-direction:column;gap:6px;backdrop-filter:blur(1px);font:500 12px system-ui,sans-serif;padding:0;';
        const icon = document.createElement('div');
        icon.textContent = item.kind === 'audio' ? '♪' : '▶';
        icon.style.cssText = 'font-size:min(40px,40cqmin);line-height:1;text-shadow:0 1px 4px rgba(0,0,0,.6);';
        poster.appendChild(icon);
        if (item.filename) {
            const label = document.createElement('div');
            label.textContent = item.filename;
            label.style.cssText = 'max-width:90%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.85;';
            poster.appendChild(label);
        }
        wrap.appendChild(poster);

        let loading = false;
        poster.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (loading) return;
            loading = true;
            poster.disabled = true;
            icon.textContent = '…';
            try {
                const got = await extractStreamBlob(item.streamKey, item.mime);
                if (!got) { icon.textContent = '⚠'; poster.title = 'Media could not be loaded'; loading = false; poster.disabled = false; return; }
                const kind = kindOf(got.mime) || item.kind || 'video';
                const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
                el.src = URL.createObjectURL(got.blob);
                el.controls = true;
                el.autoplay = true;
                if (kind === 'video') { el.setAttribute('playsinline', ''); el.style.background = '#000'; }
                el.style.cssText += ';position:absolute;inset:0;width:100%;height:100%;object-fit:contain;';
                el.addEventListener('error', () => { icon.textContent = '⚠'; poster.title = 'This browser cannot play this media type (' + got.mime + ')'; });
                wrap.innerHTML = '';
                wrap.appendChild(el);
                const play = el.play && el.play();
                if (play && play.catch) play.catch(() => {});
            } catch (_) {
                icon.textContent = '⚠';
                loading = false;
                poster.disabled = false;
            }
        });
        return wrap;
    }

    // params: { pageDict, objects, width, height, pageBox, currentPageKey, pageIndex }
    window.__pdfRenderRichMedia = async function __pdfRenderRichMedia(params, container) {
        try {
            if (!container || !params) return;
            if (typeof window !== 'undefined' && window.__PDF_RENDER_HEADLESS && !window.__PDF_RENDER_ANNOTS) return;
            if (typeof window !== 'undefined' && window.__KP_RICH_MEDIA === false) return;

            // Drop any stale layer from a previous render of this container.
            const old = container.querySelector && container.querySelector(':scope > .pdf-richmedia-layer');
            if (old) old.remove();

            const annotRefs = await getAnnotRefs(params);
            if (!annotRefs.length) return;

            const box = Array.isArray(params.pageBox) && params.pageBox.length >= 4
                ? params.pageBox : [0, 0, params.width || 612, params.height || 792];
            const boxW = (box[2] - box[0]) || (params.width || 612);
            const boxH = (box[3] - box[1]) || (params.height || 792);

            const items = [];
            for (const key of annotRefs) {
                const annot = await resolveObj(key, params.objects);
                const dict = rawOf(annot);
                if (!dict) continue;
                if (!/\/Subtype\s*\/(Screen|RichMedia|Movie)\b/.test(dict)) continue;
                const rect = parseRect(dict);
                if (!rect) continue;
                const media = await findEmbeddedMedia(dict, params.objects);
                if (!media || !media.streamKey) continue;
                let mime = isPlayable(media.ctHint) ? media.ctHint : (extMime(media.filename) || null);
                // If we still don't know, keep null — extractStreamBlob will sniff
                // on click; default the placeholder to a video affordance.
                if (mime && !isPlayable(mime)) continue;
                items.push({
                    streamKey: media.streamKey,
                    filename: (media.filename || '').split(/[\\/]/).pop() || '',
                    mime: mime || '',
                    kind: kindOf(mime) || 'video',
                    left: 100 * (rect[0] - box[0]) / boxW,
                    top: 100 * (box[3] - rect[3]) / boxH,
                    w: 100 * (rect[2] - rect[0]) / boxW,
                    h: 100 * (rect[3] - rect[1]) / boxH
                });
            }
            if (!items.length) return;

            if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
            const canvas = container.querySelector
                ? (container.querySelector('canvas.pdf-main-canvas') || container.querySelector('canvas[data-render-role="main"]') || container.querySelector('canvas'))
                : null;

            const layer = document.createElement('div');
            layer.className = 'pdf-richmedia-layer';
            layer.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;z-index:11;container-type:size;';
            for (const it of items) layer.appendChild(buildPlayer(it));
            container.appendChild(layer);
            alignLayerToCanvas(layer, container, canvas);

            // Keep the overlay glued to the page canvas as it resizes (zoom/fit).
            if (canvas && typeof ResizeObserver !== 'undefined') {
                try {
                    const ro = new ResizeObserver(() => alignLayerToCanvas(layer, container, canvas));
                    ro.observe(canvas);
                    layer.__kpResizeObserver = ro;
                } catch (_) {}
            }
        } catch (err) {
            try { console.warn('[rich-media] render failed', err); } catch (_) {}
        }
    };
})();
