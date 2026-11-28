"use strict";
(function () {
    function esc(text) {
        return String(text == null ? '' : text).replace(/</g, '&lt;');
    }
    function showDebugInfo(ctx, options = {}) {
        const skipHistory = !!(options && options.skipHistory);
        const debugInfo = (ctx && Array.isArray(ctx.debugInfo)) ? ctx.debugInfo : [];
        const objects = (ctx && ctx.objects) || new Map();
        const xrefEntries = (ctx && ctx.xrefEntries) || new Map();
        const fontCache = (ctx && ctx.fontCache) || new Map();
        const outEl = ctx && ctx.outEl;
        const collectStructureNamespaceSummary = ctx && ctx.collectStructureNamespaceSummary;
        const recordView = ctx && ctx.recordView;
        if (!outEl)
            return;
        let html = '<div class="debug-info"><h3>Debug Information</h3>';
        html += debugInfo.map(info => `<div>${esc(info)}</div>`).join('');
        html += '<h4>Objects Summary</h4>';
        const sortedObjects = [...objects.entries()].sort(([a], [b]) => (+String(a).split(' ')[0]) - (+String(b).split(' ')[0]));
        for (const [key, obj] of sortedObjects) {
            const hasStream = (obj.raw && obj.raw.indexOf('stream') !== -1) ? ' [stream]' : '';
            const hasDecoded = obj.decoded ? ' [decoded]' : '';
            const hasError = obj.streamError ? ' [ERROR]' : '';
            const type = obj.dict ? (obj.dict.match(/\/Type\s*\/(\w+)/) || ['', 'Unknown'])[1] : 'No dict';
            let line = `Obj <a class="ref" data-obj="${key}" title="Click to view object ${key}">${key} R</a>: Type=${type}${hasStream}${hasDecoded}${hasError}`;
            if (obj.streamInfo)
                line += ` -- ${obj.streamInfo}`;
            if (obj.streamError)
                line += ` -- ${obj.streamError}`;
            html += `<div>${line}</div>`;
        }
        html += '<h4>XRef Entries</h4>';
        const objNums = Array.from(xrefEntries.keys()).sort((a, b) => a - b);
        for (const objNum of objNums) {
            const entry = xrefEntries.get(objNum);
            const gen = entry.gen || 0;
            let desc = `${objNum}/${gen}: `;
            if (entry.type === 'free')
                desc += `free; next_free = ${entry.nextFree}`;
            else if (entry.type === 'in-use')
                desc += `uncompressed; offset = ${entry.offset}`;
            else if (entry.type === 'compressed')
                desc += `compressed; stream = ${entry.objStm}, index = ${entry.index}`;
            html += `<div>${desc}</div>`;
        }
        html += '<h4>Tagged Structure</h4>';
        const struct = typeof collectStructureNamespaceSummary === 'function'
            ? collectStructureNamespaceSummary()
            : { present: false, roleMap: [], namespaces: [] };
        if (!struct.present) {
            html += '<div>No /StructTreeRoot found.</div>';
        }
        else {
            html += `<div>RoleMap entries: ${struct.roleMap.length}</div>`;
            for (const role of struct.roleMap) {
                html += `<div>/${role.from} -> /${role.to}</div>`;
            }
            html += `<div>Namespaces: ${struct.namespaces.length}</div>`;
            for (const ns of struct.namespaces) {
                const hasRoleMapNs = ns.hasRoleMapNS ? ' (RoleMapNS)' : '';
                html += `<div>${(ns.source || 'namespace')}: ${esc(ns.ns)}${hasRoleMapNs}</div>`;
            }
        }
        html += '<h4>Font Cache</h4>';
        if (fontCache.size === 0) {
            html += '<div>No fonts cached.</div>';
        }
        else {
            for (const [fontKey, fontData] of fontCache) {
                let desc = `${fontKey}: Type=${fontData.type}, Name=${fontData.name}, Encoding=${fontData.encoding}`;
                if (fontData.ttfBytes instanceof Uint8Array) {
                    desc += `, TTF Data=${fontData.ttfBytes.byteLength} bytes`;
                }
                else if (typeof fontData.ttf === 'string') {
                    desc += `, TTF Data=${fontData.ttf.length} chars`;
                }
                if (fontData.type1Bytes instanceof Uint8Array) {
                    desc += `, Type1 Data=${fontData.type1Bytes.byteLength} bytes`;
                }
                else if (typeof fontData.type1 === 'string') {
                    desc += `, Type1 Data=${fontData.type1.length} chars`;
                }
                if (fontData.cffBytes instanceof Uint8Array) {
                    desc += `, CFF Data=${fontData.cffBytes.byteLength} bytes`;
                }
                else if (typeof fontData.cff === 'string') {
                    desc += `, CFF Data=${fontData.cff.length} chars`;
                }
                if (fontData.fontFileType) {
                    desc += `, Program=${fontData.fontFileType}`;
                }
                if (fontData.extension) {
                    desc += `, Extension=${fontData.extension}`;
                }
                html += `<div>${desc}</div>`;
            }
        }
        html += '</div>';
        outEl.innerHTML = html;
        if (!skipHistory && typeof recordView === 'function')
            recordView({ type: 'debug' });
    }

    if (typeof window !== 'undefined') {
        window.__pdfDebugGraphic = window.__pdfDebugGraphic || {};
        window.__pdfDebugGraphic.showDebugInfo = showDebugInfo;
    }
})();
