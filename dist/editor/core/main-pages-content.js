window.__pdfAttachMainPagesContent = function __pdfAttachMainPagesContent(ctx) {
    return (function () {
        with (ctx) {
    async function ensureAttachmentsLoaded() {
        if (attachmentsLoaded) {
            return attachments;
        }
        if (attachmentsLoadPromise) {
            return attachmentsLoadPromise;
        }
        attachmentsLoadPromise = (async () => {
            if (!rootKey) {
                attachmentsLoaded = true;
                return attachments;
            }
            attachments.length = 0;
            await collectAttachmentsFromCatalog(rootKey);
            attachmentsLoaded = true;
            return attachments;
        })().finally(() => {
            attachmentsLoadPromise = null;
        });
        return attachmentsLoadPromise;
    }
    async function warmPageIndexInBackground(sessionId, selectedKey = '') {
        if (pageIndexWarmupPromise || !(fileBytes instanceof Uint8Array)) {
            return pageIndexWarmupPromise;
        }
        pageIndexWarmupPromise = (async () => {
            try {
                const workerResult = await runAdvancedAnalyzerInWorker(fileBytes, {
                    includeLogs: false,
                    includeObjects: false,
                    includeXrefEntries: false
                });
                if (!workerResult || !workerResult.ok || !workerResult.payload || loadSessionId !== sessionId) {
                    return;
                }
                const analysis = workerResult.payload.analysis || null;
                const pageObjs = Array.isArray(analysis === null || analysis === void 0 ? void 0 : analysis.pageStructure) ? analysis.pageStructure : [];
                if (!pageObjs.length) {
                    return;
                }
                pages.length = 0;
                for (const pageObjNum of pageObjs) {
                    if (!Number.isFinite(pageObjNum)) {
                        continue;
                    }
                    const gen = ((xrefEntries.get(pageObjNum) || {}).gen) || 0;
                    pages.push({ num: pageObjNum, gen });
                }
                pagesTrustedByAnalyzer = true;
                dedupePagesInPlace();
                if (loadSessionId === sessionId) {
                    refreshPageControls(selectedKey || ($pages && $pages.value ? $pages.value : ''));
                }
            }
            catch (err) {
                debugInfo.push(`[PageIndex] Background index warmup failed: ${err && err.message ? err.message : err}`);
            }
        })().finally(() => {
            pageIndexWarmupPromise = null;
        });
        return pageIndexWarmupPromise;
    }
    async function collectAttachmentsFromCatalog(catalogKey) {
        console.log('[Attachments] Scanning for embedded files...');
        const cat = await getObjectByKey(catalogKey);
        if (!cat) {
            console.log('[Attachments] Could not load catalog object');
            return;
        }
        console.log('[Attachments] Catalog dict:', (cat.dict || '').substring(0, 200));

        // Look for /Names -> /EmbeddedFiles and /AF (Associated Files)
        // Case 1: /Names is an indirect reference like "/Names 123 0 R"
        const namesRef = (cat.dict || '').match(/\/Names\s+(\d+)\s+(\d+)\s+R/);
        if (namesRef) {
            console.log(`[Attachments] Found /Names indirect reference: ${namesRef[1]} ${namesRef[2]} R`);
            const k = `${namesRef[1]} ${namesRef[2]}`;
            const namesObj = await getObjectByKey(k);
            if (namesObj) {
                await scanNamesTreeForEmbedded(namesObj);
            }
        }
        // Case 2: /Names is inline like "/Names << ... >>"
        else {
            const inlineNames = (cat.dict || '').match(/\/Names\s*<<([\s\S]*?)>>/);
            if (inlineNames) {
                console.log('[Attachments] Found inline /Names dictionary');
                // Look for /EmbeddedFiles in the inline dict
                const efRef = inlineNames[1].match(/\/EmbeddedFiles\s+(\d+)\s+(\d+)\s+R/);
                if (efRef) {
                    console.log(`[Attachments] Found /EmbeddedFiles reference: ${efRef[1]} ${efRef[2]} R`);
                    const k = `${efRef[1]} ${efRef[2]}`;
                    const efNode = await getObjectByKey(k);
                    if (efNode) {
                        await scanNamesTreeForEmbedded(efNode);
                    }
                }
            } else {
                console.log('[Attachments] No /Names dictionary found in catalog');
            }
        }

        // Associated files at catalog
        await scanAFDict(cat.dict || '');

        // Enable button if any
        if ($attachmentsBtn)
            $attachmentsBtn.disabled = attachments.length === 0;
        console.log(`[Attachments] Found ${attachments.length} attachment(s)`);
    }
    async function scanNamesTreeForEmbedded(node) {
        const dict = node.dict || '';
        console.log('[Attachments] Scanning names tree node:', dict.substring(0, 150));

        // If this node points to the EmbeddedFiles subtree, follow it
        const efRef = dict.match(/\/EmbeddedFiles\s+(\d+)\s+(\d+)\s+R/);
        if (efRef) {
            console.log(`[Attachments] Following /EmbeddedFiles reference: ${efRef[1]} ${efRef[2]} R`);
            const k = `${efRef[1]} ${efRef[2]}`;
            const efNode = await getObjectByKey(k);
            if (efNode)
                await scanNamesTreeForEmbedded(efNode);
        }
        // If it has /Kids, traverse
        const kids = (dict.match(/\/Kids\s*\[([\s\S]*?)\]/) || [])[1];
        if (kids) {
            console.log('[Attachments] Found /Kids array, traversing...');
            const refs = kids.match(/(\d+)\s+(\d+)\s+R/g) || [];
            for (const r of refs) {
                const m = r.match(/(\d+)\s+(\d+)\s+R/);
                if (!m)
                    continue;
                const child = await getObjectByKey(`${m[1]} ${m[2]}`);
                if (child)
                    await scanNamesTreeForEmbedded(child);
            }
        }
        // /EmbeddedFiles name tree holds /Names [ name fileSpec name fileSpec ... ]
        if (/\/EmbeddedFiles\b/.test(dict) || /\/Names\s*\[/.test(dict)) {
            console.log('[Attachments] Found /Names array in EmbeddedFiles tree');
            const arr = (dict.match(/\/Names\s*\[([\s\S]*?)\]/) || [])[1];
            if (arr) {
                // Case 1: name + indirect reference
                const refPairs = arr.match(/\(([^)]*)\)\s+(\d+)\s+(\d+)\s+R/g) || [];
                for (const p of refPairs) {
                    const raw = (p.match(/\(([^)]*)\)/) || [])[1] || 'attachment';
                    const name = (typeof decodePdfString === 'function') ? decodePdfString(raw) : raw;
                    const m = p.match(/(\d+)\s+(\d+)\s+R/);
                    if (m)
                        await addFileSpec(`${m[1]} ${m[2]}`, name);
                }
                // Case 2: name + inline FileSpec dict
                const inlineRe = /\(([^)]*)\)\s*<<([\s\S]*?)>>/g;
                let im;
                while ((im = inlineRe.exec(arr))) {
                    const raw = im[1] || 'attachment';
                    const name = (typeof decodePdfString === 'function') ? decodePdfString(raw) : raw;
                    const dictBody = `<<${im[2]}>>`;
                    await addInlineFileSpec(dictBody, name);
                }
            }
        }
    }
    async function addInlineFileSpec(dictStr, displayName) {
        let fileName = displayName || (dictStr.match(/\/UF\s*\(([^)]*)\)/) || [])[1] || (dictStr.match(/\/F\s*\(([^)]*)\)/) || [])[1] || 'attachment';
        if (typeof decodePdfString === 'function')
            fileName = decodePdfString(fileName);
        const ef = (dictStr.match(/\/EF\s*<<([\s\S]*?)>>/) || [])[1] || '';
        const ref = ef.match(/\/(?:UF|F)\s+(\d+)\s+(\d+)\s+R/);
        if (!ref)
            return;
        const k = `${ref[1]} ${ref[2]}`;
        const streamObj = await getObjectByKey(k);
        if (!streamObj)
            return;
        if (!streamObj.processed) {
            await extractAndDecodeStream(streamObj, fileBytes, fileTextRaw);
            streamObj.processed = true;
        }
        const mime = 'application/octet-stream';
        let blob = null;
        if (streamObj._decodedBytes instanceof Uint8Array) {
            blob = new Blob([streamObj._decodedBytes], { type: mime });
        }
        else if (typeof streamObj.decoded === 'string') {
            blob = new Blob([latin1ToUint8(streamObj.decoded)], { type: mime });
        }
        if (!blob)
            return;
        const url = URL.createObjectURL(blob);
        attachments.push({ name: fileName, url, size: blob.size, type: mime });
        if ($attachmentsBtn)
            $attachmentsBtn.disabled = attachments.length === 0;
    }
    async function scanAFDict(dictStr) {
        const processAFArray = async (arrText) => {
            if (!arrText)
                return;
            // Case 1: indirect FileSpec references inside /AF array.
            const refs = arrText.match(/(\d+)\s+(\d+)\s+R/g) || [];
            for (const r of refs) {
                const m = r.match(/(\d+)\s+(\d+)\s+R/);
                if (m)
                    await addFileSpec(`${m[1]} ${m[2]}`);
            }
            // Case 2: inline FileSpec dictionaries inside /AF array.
            const inlineDicts = arrText.match(/<<[\s\S]*?>>/g) || [];
            for (const d of inlineDicts) {
                if (/\/Type\s*\/Filespec\b/i.test(d) || /\/EF\s*<</i.test(d)) {
                    await addInlineFileSpec(d);
                }
            }
        };
        // /AF can be:
        // - direct array in this dictionary
        // - direct reference to FileSpec
        // - reference to an array object containing FileSpec refs/dicts
        const arr = (dictStr.match(/\/AF\s*\[([\s\S]*?)\]/) || [])[1];
        if (arr) {
            await processAFArray(arr);
        }
        const single = dictStr.match(/\/AF\s+(\d+)\s+(\d+)\s+R/);
        if (single) {
            const afKey = `${single[1]} ${single[2]}`;
            const afObj = await getObjectByKey(afKey);
            if (!afObj) {
                await addFileSpec(afKey);
                return;
            }
            const afRaw = (afObj.raw || afObj.dict || '');
            // If this is directly a FileSpec object, add it.
            if (/\/Type\s*\/Filespec\b/i.test(afRaw) || /\/EF\s*<</i.test(afRaw)) {
                await addFileSpec(afKey);
                return;
            }
            // If this object contains an array, process its entries.
            const embeddedArr = (afRaw.match(/\[([\s\S]*?)\]/) || [])[1];
            if (embeddedArr) {
                await processAFArray(embeddedArr);
            }
        }
    }
    async function addFileSpec(filespecKey, displayName) {
        console.log(`[Attachments] Processing FileSpec: ${filespecKey}`);
        const fs = await getObjectByKey(filespecKey);
        if (!fs) {
            console.log(`[Attachments] FileSpec object not found: ${filespecKey}`);
            return;
        }
        let fileName = displayName || (fs.dict.match(/\/UF\s*\(([^)]*)\)/) || [])[1] || (fs.dict.match(/\/F\s*\(([^)]*)\)/) || [])[1] || 'attachment';
        if (typeof decodePdfString === 'function')
            fileName = decodePdfString(fileName);
        console.log(`[Attachments] File name: ${fileName}`);

        // Find /EF dict -> /F or /UF stream ref
        const efDict = (fs.dict.match(/\/EF\s*<<([\s\S]*?)>>/) || [])[1] || '';
        const ref = efDict.match(/\/(?:UF|F)\s+(\d+)\s+(\d+)\s+R/);
        if (!ref) {
            console.log(`[Attachments] No embedded file stream reference found in /EF dict`);
            return;
        }
        console.log(`[Attachments] Found stream reference: ${ref[1]} ${ref[2]} R`);
        const k = `${ref[1]} ${ref[2]}`;
        const streamObj = await getObjectByKey(k);
        if (!streamObj) {
            console.log(`[Attachments] Stream object not found: ${k}`);
            return;
        }
        if (!streamObj.processed) {
            await extractAndDecodeStream(streamObj, fileBytes, fileTextRaw);
            streamObj.processed = true;
        }
        const mime = (fs.dict.match(/\/Type\s*\/Filespec/) ? (fs.dict.match(/\/Subtype\s*\/([\w.+-]+)/) || [])[1] : '') || 'application/octet-stream';
        let blob;
        if (streamObj.decoded && typeof streamObj.decoded === 'string') {
            const u8 = new TextEncoder().encode(streamObj.decoded);
            blob = new Blob([u8], { type: mime });
        }
        else if (streamObj._decodedBytes instanceof Uint8Array) {
            blob = new Blob([streamObj._decodedBytes], { type: mime });
        }
        else if (streamObj.decoded) {
            blob = new Blob([streamObj.decoded], { type: mime });
        }
        else {
            return;
        }
        const url = URL.createObjectURL(blob);
        attachments.push({ name: fileName, url, size: blob.size, type: mime });
        if ($attachmentsBtn)
            $attachmentsBtn.disabled = attachments.length === 0;
        console.log(`[Attachments] Successfully added: ${fileName} (${blob.size} bytes)`);
    }
    // Attachment modal functions
    function formatFileSize(bytes) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i];
    }

    function getFileExtension(filename) {
        const parts = filename.split('.');
        return parts.length > 1 ? parts[parts.length - 1].toUpperCase() : 'FILE';
    }

    function openAttachmentModal() {
        const modal = document.getElementById('attachmentModal');
        const listEl = document.getElementById('attachmentList');

        if (!modal || !listEl) return;

        // Clear previous content
        listEl.innerHTML = '';

        // Populate attachment list
        attachments.forEach(att => {
            const li = document.createElement('li');
            li.className = 'attachment-item';

            const ext = getFileExtension(att.name);
            const size = formatFileSize(att.size);

            li.innerHTML = `
                <div class="attachment-icon">${ext.substring(0, 3)}</div>
                <div class="attachment-info">
                    <p class="attachment-name">${att.name}</p>
                    <p class="attachment-meta">${att.type || 'application/octet-stream'} • ${size}</p>
                </div>
                <a href="${att.url}" download="${att.name}" class="attachment-download">Download</a>
            `;

            listEl.appendChild(li);
        });

        modal.classList.add('show');

        // Close on background click
        modal.onclick = (e) => {
            if (e.target === modal) {
                closeAttachmentModal();
            }
        };
    }

    function closeAttachmentModal() {
        const modal = document.getElementById('attachmentModal');
        if (modal) {
            modal.classList.remove('show');
            modal.onclick = null;
        }
    }

    // Close modal on ESC key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const modal = document.getElementById('attachmentModal');
            if (modal && modal.classList.contains('show')) {
                closeAttachmentModal();
            }
        }
    });

    // Expose to window for HTML onclick handlers
    if (typeof window !== 'undefined') {
        window.openAttachmentModal = openAttachmentModal;
        window.closeAttachmentModal = closeAttachmentModal;
    }

    if ($attachmentsBtn) {
        $attachmentsBtn.addEventListener('click', async () => {
            try {
                await ensureAttachmentsLoaded();
            }
            catch (err) {
                alert(`Failed to load attachments: ${err && err.message ? err.message : err}`);
                return;
            }
            if (attachments.length === 0) {
                alert('No attachments found in this PDF.');
                return;
            }
            openAttachmentModal();
        });
    }
    async function collectPagesFromRoot(key, visited = new Set(), limit = Infinity) {
        if (pages.length >= limit)
            return;
        if (visited.has(key))
            return;
        visited.add(key);
        const [num, gen] = key.split(' ').map(Number);
        const obj = await getObjectByKey(key);
        if (!obj) {
            console.warn(`Object ${key} not found during traversal`);
            debugInfo.push(`[Traversal] Object ${key} not found during page tree traversal`);
            return;
        }
        const typeMatch = (obj.dict || '').match(/\/Type\s*\/(\w+)/);
        const type = typeMatch ? typeMatch[1] : null;
        if (type === 'Catalog') {
            const pagesRefMatch = (obj.dict || '').match(/\/Pages\s+(\d+)\s+(\d+)\s+R/);
            if (pagesRefMatch) {
                const pagesKey = `${pagesRefMatch[1]} ${pagesRefMatch[2]}`;
                debugInfo.push(`[Traversal] /Catalog ${key} -> /Pages ${pagesKey}`);
                await collectPagesFromRoot(pagesKey, visited, limit);
            }
            else {
                debugInfo.push(`[Traversal] /Catalog ${key} has no /Pages reference`);
            }
            return;
        }
        if (type === 'Page') {
            pages.push({ num: obj.num, gen: obj.gen });
            if (pages.length >= limit)
                return;
        }
        else if (type === 'Pages') {
            const kidsMatch = (obj.dict || '').match(/\/Kids\s*\[([\s\S]*?)\]/);
            if (kidsMatch) {
                const kids = kidsMatch[1].match(/(\d+)\s+(\d+)\s+R/g) || [];
                for (const kidRef of kids) {
                    if (pages.length >= limit)
                        break;
                    const kidMatch = kidRef.match(/(\d+)\s+(\d+)\s+R/);
                    if (kidMatch) {
                        const kidKey = `${kidMatch[1]} ${kidMatch[2]}`;
                        const [kidNum, kidGen] = kidKey.split(' ').map(Number);
                        await collectPagesFromRoot(kidKey, visited, limit);
                    }
                }
            }
            else {
                debugInfo.push(`[Traversal] /Pages ${key} has no /Kids array`);
            }
        }
        else {
            debugInfo.push(`[Traversal] Object ${key} Type=${type || 'Unknown'} ignored in page-tree traversal`);
        }
    }
    async function collectDirectPagesFromCatalogRoot(catalogKey) {
        const catalogObj = await getObjectByKey(catalogKey);
        if (!catalogObj) {
            return false;
        }
        const pagesRefMatch = (catalogObj.dict || catalogObj.raw || '').match(/\/Pages\s+(\d+)\s+(\d+)\s+R/);
        if (!pagesRefMatch) {
            return false;
        }
        const pagesKey = `${pagesRefMatch[1]} ${pagesRefMatch[2]}`;
        const pagesObj = await getObjectByKey(pagesKey);
        if (!pagesObj) {
            return false;
        }
        const dict = pagesObj.dict || pagesObj.raw || '';
        const countMatch = dict.match(/\/Count\s+(\d+)/);
        const kidsMatch = dict.match(/\/Kids\s*\[([\s\S]*?)\]/);
        if (!countMatch || !kidsMatch) {
            return false;
        }
        const expectedCount = parseInt(countMatch[1], 10);
        const kidRefs = kidsMatch[1].match(/(\d+)\s+(\d+)\s+R/g) || [];
        if (!Number.isFinite(expectedCount) || expectedCount <= 0 || kidRefs.length !== expectedCount) {
            return false;
        }
        pages.length = 0;
        for (const kidRef of kidRefs) {
            const kidMatch = kidRef.match(/(\d+)\s+(\d+)\s+R/);
            if (!kidMatch) {
                continue;
            }
            pages.push({ num: parseInt(kidMatch[1], 10), gen: parseInt(kidMatch[2], 10) || 0 });
        }
        debugInfo.push(`[Traversal] Fast path populated ${pages.length} direct page refs from ${pagesKey}`);
        return pages.length === expectedCount;
    }
    // Resolve page MediaBox (and CropBox fallback) by walking up the /Parent chain.
    // Returns [llx, lly, urx, ury] or null.
    async function getInheritedBox(pageKey, boxName = 'MediaBox') {
        let curKey = pageKey;
        const seen = new Set();
        while (curKey && !seen.has(curKey)) {
            seen.add(curKey);
            const obj = await getObjectByKey(curKey);
            if (!obj)
                break;
            const dict = obj.dict || '';
            // Direct array
            let m = dict.match(new RegExp(`/${boxName}\\s*\\[\\s*([^\\]]+)\\]`));
            if (m) {
                const parts = m[1].trim().split(/\s+/).map(parseFloat).filter(n => !isNaN(n));
                if (parts.length >= 4)
                    return parts.slice(0, 4);
            }
            // Indirect ref
            m = dict.match(new RegExp(`/${boxName}\\s+(\\d+)\\s+(\\d+)\\s+R`));
            if (m) {
                const k = `${m[1]} ${m[2]}`;
                const o2 = await getObjectByKey(k);
                if (o2) {
                    const d2 = o2.dict || '';
                    const m2 = d2.match(/\[\s*([^\]]+)\]/);
                    if (m2) {
                        const parts = m2[1].trim().split(/\s+/).map(parseFloat).filter(n => !isNaN(n));
                        if (parts.length >= 4)
                            return parts.slice(0, 4);
                    }
                }
            }
            // Walk to parent
            const p = dict.match(/\/Parent\s+(\d+)\s+(\d+)\s+R/);
            if (!p)
                break;
            const pKey = `${p[1]} ${p[2]}`;
            curKey = pKey;
        }
        // If MediaBox not found, try CropBox as a fallback
        if (boxName === 'MediaBox')
            return await getInheritedBox(pageKey, 'CropBox');
        return null;
    }
    // A PDF viewer's visible page is the CropBox when present. Use it for the
    // rendered canvas size; falling back to MediaBox keeps malformed/minimal
    // pages renderable.
    async function getPageBox(pageKey) {
        const cropBox = await getInheritedBox(pageKey, 'CropBox');
        if (cropBox)
            return cropBox;
        return await getInheritedBox(pageKey, 'MediaBox');
    }
    async function collectPages() {
        for (const [objNum, entry] of xrefEntries.entries()) {
            if (entry.type !== 'in-use' && entry.type !== 'compressed')
                continue;
            const gen = entry.type === 'in-use' ? (entry.gen >>> 0) : 0;
            const obj = await loadObject(objNum, gen);
            if (!obj)
                continue;
            if (/\/Type\s*\/Page\b/.test(obj.dict || '')) {
                pages.push({ num: obj.num, gen: obj.gen });
            }
        }
    }
    async function collectPagesFromRawText() {
        if (typeof fileText !== 'string' || !fileText.length)
            return;
        const headerRe = /(\d+)\s+(\d+)\s+obj/g;
        let match;
        while ((match = headerRe.exec(fileText))) {
            const num = parseInt(match[1], 10);
            const gen = parseInt(match[2], 10);
            if (!Number.isFinite(num) || num < 0)
                continue;
            const start = match.index;
            const end = fileText.indexOf('endobj', start);
            const body = fileText.slice(start, end > start ? end : Math.min(fileText.length, start + 8192));
            if (/\/Type\s*\/Page\b/.test(body)) {
                pages.push({ num, gen: Number.isFinite(gen) ? gen : 0 });
            }
        }
    }
    async function getPageContent(obj, returnBytes = false) {
        // Display-list cache: if we already assembled this page's content, reuse it.
        // Edits invalidate via obj._pageContentCache = null in the editor save path.
        if (obj && obj._pageContentCache && (!returnBytes || obj._pageContentCache.contentBytes)) {
            return returnBytes ? obj._pageContentCache : obj._pageContentCache.content;
        }
        const contentsMatch = (obj.dict || '').match(/\/Contents\s*(?:(\d+)\s+(\d+)\s+R|\[([\s\S]*?)\])/);
        let content = '';
        let contentBytes = null;
        const contentByteParts = [];
        const pushStreamBytes = (bytes, appendSeparator = false) => {
            if (!(bytes instanceof Uint8Array) || !bytes.length)
                return;
            contentByteParts.push(bytes);
            if (appendSeparator)
                contentByteParts.push(Uint8Array.of(0x0A));
        };
        const finalizeContentBytes = () => {
            if (!contentByteParts.length)
                return null;
            if (contentByteParts.length === 1)
                return contentByteParts[0];
            let total = 0;
            for (const part of contentByteParts)
                total += part.length;
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const part of contentByteParts) {
                merged.set(part, offset);
                offset += part.length;
            }
            return merged;
        };
        if (contentsMatch) {
            if (contentsMatch[1] && contentsMatch[2]) {
                const contentKey = `${contentsMatch[1]} ${contentsMatch[2]}`;
                const contentObj = await getObjectByKey(contentKey);
                let handledIndirectArray = false;
                // Check if the referenced object is an array of content streams
                if (contentObj && contentObj.dict) {
                    const arrayMatch = contentObj.dict.match(/^\s*<<\s*\[\s*([\s\S]*?)\s*\]\s*>>\s*$/);
                    if (arrayMatch) {
                        handledIndirectArray = true;
                        // Object contains an array of references - process each one
                        const refs = arrayMatch[1].match(/(\d+)\s+(\d+)\s+R/g) || [];
                        for (const ref of refs) {
                            const refMatch = ref.match(/(\d+)\s+(\d+)\s+R/);
                            if (refMatch) {
                                const streamKey = `${refMatch[1]} ${refMatch[2]}`;
                                const streamObj = await getObjectByKey(streamKey);
                                if (streamObj && (!streamObj.processed || !(streamObj._decodedBytes instanceof Uint8Array))) {
                                    await extractAndDecodeStream(streamObj, fileBytes, fileTextRaw);
                                    streamObj.processed = true;
                                }
                                if (streamObj) {
                                    if (streamObj._decodedBytes instanceof Uint8Array) {
                                        content += toLatin1String(streamObj._decodedBytes).trim() + '\n';
                                        pushStreamBytes(streamObj._decodedBytes, true);
                                    }
                                    else if (typeof streamObj.decoded === 'string') {
                                        content += streamObj.decoded.trim() + '\n';
                                    }
                                }
                            }
                        }
                        const prev = content.slice(0, 120).replace(/\s+/g, ' ').trim();
                        debugInfo.push(`[Content] Page ${obj.num} ${obj.gen} uses indirect array ${contentKey} with ${refs.length} streams; concatenated length ${content.length}. Preview: "${prev}"`);
                    }
                }
                // Not an array - process as a single stream
                if (!handledIndirectArray) {
                    if (contentObj && (!contentObj.processed || !(contentObj._decodedBytes instanceof Uint8Array))) {
                        await extractAndDecodeStream(contentObj, fileBytes, fileTextRaw);
                        contentObj.processed = true;
                    }
                    if (contentObj) {
                        if (contentObj._decodedBytes instanceof Uint8Array) {
                            content = toLatin1String(contentObj._decodedBytes).trim();
                            pushStreamBytes(contentObj._decodedBytes, false);
                        }
                        else if (typeof contentObj.decoded === 'string') {
                            content = contentObj.decoded.trim();
                        }
                        const prev = content.slice(0, 120).replace(/\s+/g, ' ').trim();
                        debugInfo.push(`[Content] Page ${obj.num} ${obj.gen} uses ${contentKey}; decoded ${content.length} chars. Preview: "${prev}"`);
                    }
                }
            }
            else if (contentsMatch[3]) {
                const refs = contentsMatch[3].match(/(\d+)\s+(\d+)\s+R/g) || [];
                for (const ref of refs) {
                    const refMatch = ref.match(/(\d+)\s+(\d+)\s+R/);
                    if (refMatch) {
                        const contentKey = `${refMatch[1]} ${refMatch[2]}`;
                        const contentObj = await getObjectByKey(contentKey);
                        if (contentObj && (!contentObj.processed || !(contentObj._decodedBytes instanceof Uint8Array))) {
                            await extractAndDecodeStream(contentObj, fileBytes, fileTextRaw);
                            contentObj.processed = true;
                        }
                        if (contentObj) {
                            if (contentObj._decodedBytes instanceof Uint8Array) {
                                content += toLatin1String(contentObj._decodedBytes).trim() + '\n';
                                pushStreamBytes(contentObj._decodedBytes, true);
                            }
                            else if (typeof contentObj.decoded === 'string') {
                                content += contentObj.decoded.trim() + '\n';
                            }
                        }
                    }
                }
                const prev = content.slice(0, 120).replace(/\s+/g, ' ').trim();
                debugInfo.push(`[Content] Page ${obj.num} ${obj.gen} uses array; concatenated length ${content.length}. Preview: "${prev}"`);
            }
        }
        contentBytes = finalizeContentBytes();
        if (!content)
            debugInfo.push(`[Content] Page ${obj.num} ${obj.gen} has empty/absent /Contents.`);
        // When decoded bytes are unavailable (e.g., analyzer provided only decoded text),
        // rebuild a byte buffer from the latin1 string so inline image data stays intact.
        if (returnBytes && !contentBytes && typeof content === 'string') {
            const buf = new Uint8Array(content.length);
            for (let i = 0; i < content.length; i++)
                buf[i] = content.charCodeAt(i) & 0xFF;
            contentBytes = buf;
        }
        if (obj) {
            obj._pageContentCache = { content, contentBytes };
        }
        return returnBytes ? { content, contentBytes } : content;
    }
    // --- Text extraction utilities (approx) ---
    function decodePdfString(inner) {
        let out = '';
        for (let i = 0; i < inner.length; i++) {
            const ch = inner[i];
            if (ch === '\\') {
                i++;
                if (i >= inner.length)
                    break;
                const n = inner[i];
                if (/[0-7]/.test(n)) {
                    let oct = n;
                    if (/[0-7]/.test(inner[i + 1] || '')) {
                        i++;
                        oct += inner[i];
                        if (/[0-7]/.test(inner[i + 1] || '')) {
                            i++;
                            oct += inner[i];
                        }
                    }
                    out += String.fromCharCode(parseInt(oct, 8));
                }
                else if (n === 'n')
                    out += '\n';
                else if (n === 'r')
                    out += '\r';
                else if (n === 't')
                    out += '\t';
                else if (n === 'b')
                    out += '\b';
                else if (n === 'f')
                    out += '\f';
                else if (n === '\r' || n === '\n') {
                    // Line continuation in literal strings: backslash + EOL
                    // does not emit a character (ISO 32000 string rules).
                    if (n === '\r' && inner[i + 1] === '\n')
                        i++;
                }
                else if (n === '(')
                    out += '(';
                else if (n === ')')
                    out += ')';
                else if (n === '\\')
                    out += '\\';
                else
                    out += n;
            }
            else
                out += ch;
        }
        return out;
    }
    function decodePdfNameToken(name) {
        if (typeof name !== 'string' || name.length === 0)
            return name;
        // PDF name objects may encode bytes as #xx; decode to canonical form.
        return name.replace(/#([0-9A-Fa-f]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    function tokenizePdf(input, rawBytes) {
        const wasm = getPdfWasmApi();
        const hasRawBytes = rawBytes instanceof Uint8Array && rawBytes.length > 0;
        // The WASM tokenizer returns JSON, so ordinary content streams pay for
        // UTF-8 decoding, JSON.parse and a recursive object/typed-array revival
        // on the way back into JS.  That bridge costs substantially more than
        // the local tokenizer for the common (non-inline-image) case.  Keep the
        // WASM path for binary inline images, where raw-byte parsing is needed,
        // and as an explicit diagnostics/compatibility override.
        const sourceText = typeof input === 'string' ? input : String(input || '');
        const mayContainInlineImage = hasRawBytes && /(?:^|\s)BI(?:\s|$)/.test(sourceText);
        const forceWasmTokenizer = typeof window !== 'undefined' && window.__PDF_WASM_TOKENIZER === true;
        if ((mayContainInlineImage || forceWasmTokenizer) && wasm && typeof wasm.tokenizePdf === 'function') {
            try {
                const wasmInput = hasRawBytes
                    ? rawBytes
                    : (() => {
                        const src = sourceText;
                        const bytes = new Uint8Array(src.length);
                        for (let j = 0; j < src.length; j++)
                            bytes[j] = src.charCodeAt(j) & 255;
                        return bytes;
                    })();
                const wasmTokens = wasm.tokenizePdf(wasmInput, hasRawBytes);
                if (Array.isArray(wasmTokens))
                    return wasmTokens;
            }
            catch (_err) { /* fall back to JS tokenizer */ }
        }
        const tokens = [];
        let i = 0;
        const readBalancedArray = (startIdx) => {
            let depth = 0;
            let bodyStart = -1;
            let pos = startIdx;
            while (pos < input.length) {
                const c = input[pos];
                if (c === '%') {
                    pos++;
                    while (pos < input.length && input[pos] !== '\n' && input[pos] !== '\r')
                        pos++;
                    continue;
                }
                if (c === '(') {
                    let strDepth = 1;
                    pos++;
                    while (pos < input.length && strDepth > 0) {
                        const strCh = input[pos];
                        if (strCh === '\\') {
                            pos += 2;
                            continue;
                        }
                        if (strCh === '(')
                            strDepth++;
                        else if (strCh === ')')
                            strDepth--;
                        pos++;
                    }
                    continue;
                }
                if (c === '<' && input[pos + 1] === '<') {
                    let dictDepth = 1;
                    pos += 2;
                    while (pos < input.length && dictDepth > 0) {
                        const dictCh = input[pos];
                        if (dictCh === '%') {
                            pos++;
                            while (pos < input.length && input[pos] !== '\n' && input[pos] !== '\r')
                                pos++;
                            continue;
                        }
                        if (dictCh === '(') {
                            let strDepth = 1;
                            pos++;
                            while (pos < input.length && strDepth > 0) {
                                const strCh = input[pos];
                                if (strCh === '\\') {
                                    pos += 2;
                                    continue;
                                }
                                if (strCh === '(')
                                    strDepth++;
                                else if (strCh === ')')
                                    strDepth--;
                                pos++;
                            }
                            continue;
                        }
                        if (dictCh === '<' && input[pos + 1] === '<') {
                            dictDepth++;
                            pos += 2;
                            continue;
                        }
                        if (dictCh === '>' && input[pos + 1] === '>') {
                            dictDepth--;
                            pos += 2;
                            continue;
                        }
                        if (dictCh === '<') {
                            pos++;
                            while (pos < input.length && input[pos] !== '>')
                                pos++;
                            if (pos < input.length)
                                pos++;
                            continue;
                        }
                        pos++;
                    }
                    continue;
                }
                if (c === '<') {
                    pos++;
                    while (pos < input.length && input[pos] !== '>')
                        pos++;
                    if (pos < input.length)
                        pos++;
                    continue;
                }
                if (c === '[') {
                    depth++;
                    if (depth === 1)
                        bodyStart = pos + 1;
                    pos++;
                    continue;
                }
                if (c === ']') {
                    depth--;
                    if (depth === 0 && bodyStart !== -1) {
                        return {
                            body: input.slice(bodyStart, pos),
                            nextIndex: pos + 1
                        };
                    }
                    pos++;
                    continue;
                }
                pos++;
            }
            return null;
        };
        while (i < input.length) {
            const ch = input[i];
            if (/\s/.test(ch)) {
                i++;
                continue;
            }
            if (ch === '(') {
                let str = '', depth = 1;
                i++;
                while (i < input.length && depth > 0) {
                    const c = input[i];
                    if (c === '\\') {
                        str += '\\';
                        i += 2;
                    }
                    else if (c === '(') {
                        depth++;
                        str += '(';
                        i++;
                    }
                    else if (c === ')') {
                        depth--;
                        if (depth > 0)
                            str += ')';
                        i++;
                    }
                    else {
                        str += c;
                        i++;
                    }
                }
                tokens.push({ type: 'string', value: decodePdfString(str) });
                continue;
            }
            // Dictionary << ... >> — used by BDC/DP property lists (e.g.
            // /Span <</ActualText(...)>> BDC). Parse the balanced dict body and
            // capture it as a 'dictionary' token so callers can read keys like
            // /ActualText and /Alt. Without this, the hexstring branch below
            // would eat the dict as garbage hex (destroying ActualText).
            if (ch === '<' && input[i + 1] === '<') {
                let depth = 0;
                const bodyStart = i;
                while (i < input.length) {
                    if (input[i] === '<' && input[i + 1] === '<') { depth++; i += 2; continue; }
                    if (input[i] === '>' && input[i + 1] === '>') { depth--; i += 2; if (depth === 0) break; continue; }
                    if (input[i] === '(') {
                        // Skip a literal string so ()-nested >> don't confuse us.
                        let sd = 1; i++;
                        while (i < input.length && sd > 0) {
                            if (input[i] === '\\') { i += 2; continue; }
                            if (input[i] === '(') sd++;
                            else if (input[i] === ')') sd--;
                            i++;
                        }
                        continue;
                    }
                    i++;
                }
                const inner = input.slice(bodyStart + 2, Math.max(bodyStart + 2, i - 2));
                const dictVal = {};
                // Extract known text-string keys as decoded strings. Hex form
                // <..> (optionally UTF-16BE with FEFF BOM) or literal (..).
                const grabTextString = (raw) => {
                    raw = raw.trim();
                    if (raw[0] === '<') {
                        const hx = raw.replace(/[<>\s]/g, '');
                        const bytes = [];
                        for (let k = 0; k + 1 < hx.length; k += 2) bytes.push(parseInt(hx.substr(k, 2), 16));
                        if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
                            let s = '';
                            for (let k = 2; k + 1 < bytes.length; k += 2) s += String.fromCharCode((bytes[k] << 8) | bytes[k + 1]);
                            return s;
                        }
                        let s = '';
                        for (let k = 0; k < bytes.length; k++) s += String.fromCharCode(bytes[k]);
                        return s;
                    }
                    if (raw[0] === '(') {
                        // Balanced literal string extract.
                        let sd = 0, s = '', started = false;
                        for (let k = 0; k < raw.length; k++) {
                            const c = raw[k];
                            if (c === '\\') { s += raw[k + 1] || ''; k++; continue; }
                            if (c === '(') { sd++; if (sd === 1) { started = true; continue; } }
                            if (c === ')') { sd--; if (sd === 0) break; }
                            if (started) s += c;
                        }
                        // literal string may itself be UTF-16BE with BOM
                        if (s.length >= 2 && s.charCodeAt(0) === 0xFE && s.charCodeAt(1) === 0xFF) {
                            let o = '';
                            for (let k = 2; k + 1 < s.length; k += 2) o += String.fromCharCode((s.charCodeAt(k) << 8) | s.charCodeAt(k + 1));
                            return o;
                        }
                        return s;
                    }
                    return '';
                };
                const atM = inner.match(/\/ActualText\s*((?:<[^>]*>)|(?:\([\s\S]*?\)))/);
                if (atM) dictVal['/ActualText'] = grabTextString(atM[1]);
                const altM = inner.match(/\/Alt\s*((?:<[^>]*>)|(?:\([\s\S]*?\)))/);
                if (altM) dictVal['/Alt'] = grabTextString(altM[1]);
                tokens.push({ type: 'dictionary', value: dictVal });
                continue;
            }
            if (ch === '<' && input[i + 1] !== '<') {
                let hex = '';
                i++;
                while (i < input.length && input[i] !== '>') {
                    if (!/\s/.test(input[i]))
                        hex += input[i];
                    i++;
                }
                i++;
                if (hex.length % 2 === 1)
                    hex += '0';
                const bytes = new Uint8Array(hex.length / 2);
                for (let k = 0; k < hex.length; k += 2)
                    bytes[k / 2] = parseInt(hex.substr(k, 2), 16);
                tokens.push({ type: 'hexstring', bytes });
                continue;
            }
            if (ch === '[') {
                const parsed = readBalancedArray(i);
                if (!parsed) {
                    i++;
                    continue;
                }
                tokens.push({ type: 'array', value: tokenizePdf(parsed.body.trim()) });
                i = parsed.nextIndex;
                continue;
            }
            let tok = '';
            while (i < input.length && !/\s/.test(input[i]) && !'()<>[]'.includes(input[i])) {
                tok += input[i];
                i++;
            }
            if (!tok) {
                i++;
                continue;
            }
            if (!isNaN(tok))
                tokens.push({ type: 'number', value: parseFloat(tok) });
            else if (tok[0] === '/')
                tokens.push({ type: 'name', value: decodePdfNameToken(tok) });
            else
                tokens.push({ type: 'operator', value: tok });
        }
        return tokens;
    }
    // Expose tokenizer globally so other helper passes (like XObject fallback)
    // can reuse it even when called from different scopes.
    if (typeof window !== 'undefined' && typeof window.tokenizePdf !== 'function') {
        window.tokenizePdf = tokenizePdf;
    }
    function bytesFromToken(tok) {
        if (tok.type === 'hexstring')
            return tok.bytes;
        if (tok.type === 'string') {
            const s = tok.value;
            const u8 = new Uint8Array(s.length);
            for (let i = 0; i < s.length; i++)
                u8[i] = s.charCodeAt(i) & 0xFF;
            return u8;
        }
        return new Uint8Array(0);
    }
    function decodeWithFont(bytes, font) {
        if (font && font.toUnicode) {
            const map = font.toUnicode.map || font.toUnicode; // tolerate structure
            const bpc = font.toUnicode.bytesPerChar || 1;
            let out = '';
            for (let i = 0; i < bytes.length; i += bpc) {
                let code = 0;
                for (let k = 0; k < bpc; k++)
                    code = (code << 8) | (bytes[i + k] || 0);
                const u = map[code];
                out += (u != null ? u : String.fromCharCode(code));
            }
            return out;
        }
        if (font && font.encodingMap) {
            let out = '';
            const m = font.encodingMap;
            for (let i = 0; i < bytes.length; i++)
                out += m[bytes[i]] || '';
            return out;
        }
        // Predefined non-Identity CJK CMap (e.g. /Encoding /GBK-EUC-H) with no
        // ToUnicode: recover Unicode via the bundled Adobe predefined CMap
        // (code->CID) chained with the registry CID->Unicode tables. Precomputed
        // on the font-cache entry (ISO 32000-2 §9.10.2 step 3). This is tried
        // AFTER ToUnicode + encodingMap and BEFORE the raw UCS2/Identity fallback.
        if (font && font.predefinedCidToUnicode && typeof font.predefinedCidToUnicode.decode === 'function') {
            const rec = font.predefinedCidToUnicode.decode(bytes);
            if (rec) return rec;
        }
        const enc = (font === null || font === void 0 ? void 0 : font.encoding) || '';
        const utf16CMap = /UTF16|UTF-16|UCS2|UCS-2/i.test(enc) || /UniJIS-UTF16/i.test(enc);
        if ((font === null || font === void 0 ? void 0 : font.isComposite) && (utf16CMap || /Identity-H/i.test(enc)) && bytes.length >= 2) {
            let out = '';
            for (let i = 0; i + 1 < bytes.length; i += 2) {
                const code = (bytes[i] << 8) | bytes[i + 1];
                out += String.fromCharCode(code);
            }
            return out;
        }
        return String.fromCharCode.apply(null, Array.from(bytes));
    }
    function extractTextFromContent(content, fontCache) {
        const tokens = tokenizePdf(content);
        let currentFontKey = null;
        let out = '';
        // Marked-content scope stack for ActualText/Alt (ISO 32000-2 §9.10.1,
        // §14.9.3-4). When a /Span (or any BDC) carries /ActualText, that string
        // REPLACES the actual text of the ENTIRE marked-content sequence (which
        // may span multiple Tj/TJ), so we emit the replacement once at BDC and
        // suppress the wrapped glyph runs until the matching EMC. /Alt is a
        // fallback used only where ActualText is absent (ActualText wins per
        // §14.9.4). Nesting is tracked; each BMC/BDC pushes, EMC pops.
        const mcStack = [];
        // True while inside a scope whose ActualText/Alt has already been
        // emitted — glyph draws in that scope must be suppressed.
        const inReplacedScope = () => {
            for (let s = mcStack.length - 1; s >= 0; s--) {
                if (mcStack[s].replaced)
                    return true;
            }
            return false;
        };
        // Text-position tracking so the extracted text carries line and
        // paragraph structure (used for text/markdown export). PDF text space
        // has Y increasing upward; a new line moves the baseline DOWN. We infer
        // a break at each drawn string from the drop since the previous draw:
        // a normal drop -> newline, a drop bigger than ~1.7x the typical line
        // gap -> blank line (paragraph). Search normalizes whitespace, so the
        // added newlines are invisible to it.
        let curY = 0;         // current baseline Y (text space, pre-CTM)
        let lastDrawY = null; // Y at the previous drawn string
        const gaps = [];      // observed line gaps (|dy|) -> median ≈ line height
        let leading = 0;      // TL (used by T*, ', ")
        let pendingLine = false; // explicit line op (T*, ', ") since last draw
        const medianGap = () => {
            if (!gaps.length) return 0;
            const s = gaps.slice().sort((a, b) => a - b);
            return s[Math.floor(s.length / 2)];
        };
        const num = (k) => {
            const tk = tokens[k];
            if (!tk) return null;
            if (tk.type === 'number') return Number(tk.value);
            const n = Number(tk.value);
            return isNaN(n) ? null : n;
        };
        const breakBefore = () => {
            let br = '';
            // Use the MAGNITUDE of the baseline change: the page CTM may flip Y
            // (1 0 0 -1 cm), so "next line" can move Y either sign. Anything
            // beyond a hair is a line change; text stays in stream (reading)
            // order so direction doesn't matter for break detection.
            const ady = (lastDrawY != null) ? Math.abs(lastDrawY - curY) : 0;
            if (lastDrawY == null) {
                br = '';
            } else if (ady > 0.5) {
                const typ = medianGap();
                gaps.push(ady);
                // A gap noticeably larger than the typical line height is a
                // paragraph/section break; a normal line gap is a soft newline.
                br = (typ && ady > typ * 1.5) ? '\n\n' : '\n';
            } else if (pendingLine) {
                br = '\n';
            }
            pendingLine = false;
            return br;
        };
        const drawStr = (bytes, font) => {
            // Inside a BDC scope whose ActualText/Alt replaced the sequence, the
            // actual glyph text is suppressed (the replacement was already
            // emitted at BDC). Still advance lastDrawY so line-break inference
            // stays consistent with the glyph positions.
            if (inReplacedScope()) {
                lastDrawY = curY;
                return;
            }
            out += breakBefore();
            out += decodeWithFont(bytes, font);
            lastDrawY = curY;
        };
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t.type !== 'operator') continue;
            const op = t.value;
            if (op === 'Tf' && i >= 2) {
                const fontTok = tokens[i - 2];
                if (fontTok && (fontTok.type === 'name' || fontTok.type === 'operator')) {
                    currentFontKey = String(fontTok.value).replace(/^\//, '');
                }
            } else if (op === 'BT') {
                // Keep lastDrawY across text blocks so line breaks between
                // consecutive per-line BT/ET blocks are still detected; Tm sets
                // the absolute baseline for the block.
                pendingLine = false;
            } else if (op === 'BMC') {
                // Marked content with no property dictionary: no ActualText.
                mcStack.push({ replaced: false });
            } else if (op === 'BDC') {
                // BDC format: tag properties BDC. The property dictionary is the
                // token immediately before BDC (type 'dictionary'). Prefer
                // /ActualText, fall back to /Alt (ActualText wins per §14.9.4).
                const propTok = tokens[i - 1];
                let replacement = '';
                if (propTok && propTok.type === 'dictionary' && propTok.value) {
                    if (typeof propTok.value['/ActualText'] === 'string')
                        replacement = propTok.value['/ActualText'];
                    else if (typeof propTok.value['/Alt'] === 'string')
                        replacement = propTok.value['/Alt'];
                }
                const scope = { replaced: false };
                if (replacement && !inReplacedScope()) {
                    // Emit the replacement text once, in place of the wrapped
                    // sequence, honouring accumulated line-break state.
                    out += breakBefore();
                    out += replacement;
                    lastDrawY = curY;
                    scope.replaced = true;
                }
                mcStack.push(scope);
            } else if (op === 'EMC') {
                if (mcStack.length) mcStack.pop();
            } else if (op === 'Tm' && i >= 1) {
                const f = num(i - 1); if (f != null) curY = f;
            } else if ((op === 'Td' || op === 'TD') && i >= 1) {
                const ty = num(i - 1); if (ty != null) curY += ty;
                if (op === 'TD' && ty != null) leading = -ty;
            } else if (op === 'TL' && i >= 1) {
                const l = num(i - 1); if (l != null) leading = l;
            } else if (op === 'T*') {
                curY -= leading; pendingLine = true;
            } else if (op === 'Tj' && i >= 1) {
                const tok = tokens[i - 1];
                if (tok.type === 'string' || tok.type === 'hexstring') {
                    drawStr(bytesFromToken(tok), fontCache.get(currentFontKey));
                }
            } else if ((op === "'" || op === '"') && i >= 1) {
                // ' and " advance a line (") then show the string operand.
                curY -= leading; pendingLine = true;
                const tok = tokens[i - 1];
                if (tok.type === 'string' || tok.type === 'hexstring') {
                    drawStr(bytesFromToken(tok), fontCache.get(currentFontKey));
                }
            } else if (op === 'TJ' && i >= 1) {
                const arr = tokens[i - 1];
                if (arr.type === 'array') {
                    const font = fontCache.get(currentFontKey);
                    let first = true;
                    for (const sub of arr.value) {
                        if (sub.type === 'string' || sub.type === 'hexstring') {
                            const bytes = bytesFromToken(sub);
                            if (first) { drawStr(bytes, font); first = false; }
                            else { out += decodeWithFont(bytes, font); }
                        }
                    }
                }
            }
        }
        return out;
    }
    // 1) Replace the old linkify with this:
    function linkifyToHtml(s) {
        // Step A: mark refs with placeholders (no lookbehind -- Safari-safe)
        // Matches at start OR when previous char isn't a digit
        const withMarks = s.replace(/(^|[^\d])(\d+\s+\d+\s+R)\b/g, (m, pre, ref) => {
            const parts = ref.split(/\s+/); // ["3","0","R"]
            return `${pre}@@REF:${parts[0]}:${parts[1]}@@`;
        });
        // Step B: escape everything to show raw << … >>, names, etc.
        const safe = withMarks
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        // Step C: turn placeholders back into real anchors
        return safe.replace(/@@REF:(\d+):(\d+)@@/g, (m, n, g) => `<a class="ref" data-obj="${n} ${g}" title="Click to view object ${n} ${g}">${n} ${g} R</a>`);
    }
    // --- XObject preloading helper ---
    async function preloadPageXObjects(pageKey, pageDict, contentText) {
        debugInfo.push(`[XObject] Starting preload for page ${pageKey}`);
        const preloadedXObjects = new Set();
        // Names the given content stream actually DRAWS (`/Name Do`). Documents
        // with a SHARED inherited /Resources (e.g. Apache FOP: one dict listing
        // every image in the whole file) made this function decode the ENTIRE
        // document's XObjects on the first page (~4.8s measured on a 1826-page
        // doc) even though the page draws 2-3 of them. When the caller passes the
        // page content, only the referenced names are preloaded; anything missed
        // still decodes lazily at draw time. KILL SWITCH: __KP_PRELOAD_ALL=true.
        const namesUsedIn = (text) => {
            if (typeof text !== 'string' || !text) return null;
            const used = new Set();
            const re = /\/([^\s\/<>\[\]()%]+)\s+Do\b/g;
            let m;
            while ((m = re.exec(text)) !== null) used.add(m[1]);
            return used;
        };
        const filterEnabled = !(typeof window !== 'undefined' && window.__KP_PRELOAD_ALL === true);
        const pageUsedNames = filterEnabled ? namesUsedIn(contentText) : null;
        // Helper function to extract dictionary content handling nested <<>>
        function extractDictContent(text, dictKey) {
            const keyPattern = new RegExp(`\\/${dictKey}\\s*<<`);
            const match = keyPattern.exec(text);
            if (!match)
                return null;
            const startPos = match.index + match[0].length - 2; // Position of opening <<
            let depth = 0;
            let i = startPos;
            while (i < text.length) {
                if (text.substr(i, 2) === '<<') {
                    depth++;
                    i += 2;
                }
                else if (text.substr(i, 2) === '>>') {
                    depth--;
                    if (depth === 0) {
                        // Found the matching closing >>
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
        // Recursive function to preload XObjects and their nested XObjects.
        // `usedNames` (Set|null): when set, only XObjects whose RESOURCE NAME the
        // parent's content actually draws are preloaded (null = preload all).
        async function preloadXObjectsRecursive(objContent, parentKey = 'page', usedNames = null) {
            // Extract Resources dictionary (either indirect ref or inline)
            const resIndirectMatch = objContent.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
            let resourcesContent = '';
            if (resIndirectMatch) {
                // Resources is an indirect reference
                const rKey = `${resIndirectMatch[1]} ${resIndirectMatch[2]}`;
                debugInfo.push(`[XObject] ${parentKey} has indirect Resources -> ${rKey}`);
                const rObj = await getObjectByKey(rKey);
                if (rObj)
                    resourcesContent = rObj.dict || rObj.raw || '';
            }
            else {
                // Resources is inline - extract the full dictionary
                resourcesContent = extractDictContent(objContent, 'Resources') || '';
                if (resourcesContent) {
                    // Wrap in << >> for consistent processing
                    resourcesContent = `<<${resourcesContent}>>`;
                    debugInfo.push(`[XObject] ${parentKey} has inline Resources`);
                }
            }
            if (!resourcesContent) {
                debugInfo.push(`[XObject] ${parentKey}: No Resources content found`);
                return;
            }
            // Extract XObject references from /Resources/XObject dictionary
            let xobjDictContent = extractDictContent(resourcesContent, 'XObject');
            // If /XObject is an indirect dictionary reference, fetch it
            if (!xobjDictContent) {
                const xoRef = resourcesContent.match(/\/XObject\s+(\d+)\s+(\d+)\s+R/);
                if (xoRef) {
                    const xoKey = `${xoRef[1]} ${xoRef[2]}`;
                    const xoDictObj = await getObjectByKey(xoKey);
                    if (xoDictObj) {
                        const dictBody = extractTopLevelDict(xoDictObj.dict || xoDictObj.raw || '');
                        if (dictBody) {
                            xobjDictContent = dictBody.replace(/^<<\s*|\s*>>$/g, '');
                            debugInfo.push(`[XObject] ${parentKey}: /XObject is indirect -> using dict ${xoKey}`);
                        }
                    }
                }
            }
            if (xobjDictContent) {
                debugInfo.push(`[XObject] ${parentKey}: Found XObject dict`);
                // Find name -> indirect reference pairs in the XObject dictionary
                // so entries can be filtered by the names the content draws.
                const xobjRefs = xobjDictContent.matchAll(/\/([^\s\/<>\[\]()%]+)\s+(\d+)\s+(\d+)\s+R/g);
                for (const refPair of xobjRefs) {
                    const resName = refPair[1];
                    const ref = [null, refPair[2], refPair[3]];
                    if (usedNames && !usedNames.has(resName)) {
                        continue; // page/form never draws this XObject — lazy-load at Do time if ever needed
                    }
                    const xobjKey = `${ref[1]} ${ref[2]}`;
                    debugInfo.push(`[XObject] ${parentKey} -> references ${xobjKey}`);
                    if (!preloadedXObjects.has(xobjKey)) {
                        preloadedXObjects.add(xobjKey);
                        debugInfo.push(`[XObject] Preloading ${xobjKey} (parent: ${parentKey})...`);
                        // Preload the XObject
                        const xObj = await getObjectByKey(xobjKey);
                        if (xObj) {
                            // Decode the stream if present and not already processed
                            if (xObj.raw.indexOf('stream') !== -1 && !xObj.processed) {
                                debugInfo.push(`[XObject] ${xobjKey}: Decoding stream...`);
                                await extractAndDecodeStream(xObj, fileBytes, fileTextRaw);
                                xObj.processed = true;
                                debugInfo.push(`[XObject] ${xobjKey}: Stream decoded`);
                            }
                            else {
                                debugInfo.push(`[XObject] ${xobjKey}: No stream or already processed`);
                            }
                            const xobjContent = xObj.dict || xObj.raw || '';
                            // Determine XObject subtype
                            const isForm = /\/Subtype\s*\/Form/.test(xobjContent);
                            const isImage = /\/Subtype\s*\/Image/.test(xobjContent);
                            debugInfo.push(`[XObject] ${xobjKey}: Type=${isForm ? 'Form' : (isImage ? 'Image' : 'Unknown')}`);
                            // Preload fonts referenced by this XObject (if it's a Form XObject)
                            if (/\/Type\s*\/XObject/.test(xobjContent) && isForm) {
                                debugInfo.push(`[XObject] ${xobjKey}: Preloading fonts for Form XObject`);
                                try {
                                    await cacheFontsFromResources(xobjContent, xobjKey);
                                }
                                catch (e) {
                                    debugInfo.push(`[XObject] ${xobjKey}: Font preload failed: ${e.message}`);
                                }
                            }
                            // Preload SMask for Image XObjects
                            if (/\/Type\s*\/XObject/.test(xobjContent) && isImage) {
                                const smaskMatch = xobjContent.match(/\/SMask\s+(\d+)\s+(\d+)\s+R/);
                                if (smaskMatch) {
                                    const smaskKey = `${smaskMatch[1]} ${smaskMatch[2]}`;
                                    debugInfo.push(`[XObject] ${xobjKey}: Has SMask -> ${smaskKey}`);
                                    if (!preloadedXObjects.has(smaskKey)) {
                                        preloadedXObjects.add(smaskKey);
                                        const smaskObj = await getObjectByKey(smaskKey);
                                        if (smaskObj && smaskObj.raw.indexOf('stream') !== -1 && !smaskObj.processed) {
                                            debugInfo.push(`[XObject] Preloading SMask ${smaskKey}...`);
                                            await extractAndDecodeStream(smaskObj, fileBytes, fileTextRaw);
                                            smaskObj.processed = true;
                                        }
                                    }
                                }
                            }
                            // Recursively preload nested XObjects. For Form
                            // XObjects the DRAWN names come from the form's own
                            // decoded content stream — filter the recursion by it.
                            debugInfo.push(`[XObject] ${xobjKey}: Checking for nested XObjects...`);
                            const nestedUsed = (filterEnabled && isForm && typeof xObj.decoded === 'string' && xObj.decoded)
                                ? namesUsedIn(xObj.decoded)
                                : (filterEnabled ? usedNames : null);
                            await preloadXObjectsRecursive(xobjContent, xobjKey, nestedUsed);
                        }
                    }
                    else {
                        debugInfo.push(`[XObject] ${xobjKey} already preloaded, skipping`);
                    }
                }
            }
            else {
                debugInfo.push(`[XObject] ${parentKey}: No XObject dictionary found in Resources`);
            }
        }
        await preloadXObjectsRecursive(pageDict, pageKey, pageUsedNames);
        debugInfo.push(`[XObject] Preload completed for page ${pageKey}, loaded ${preloadedXObjects.size} XObjects`);
    }
    // --- full show() ---
            return { ensureAttachmentsLoaded, warmPageIndexInBackground, collectAttachmentsFromCatalog, scanNamesTreeForEmbedded, addInlineFileSpec, scanAFDict, addFileSpec, formatFileSize, getFileExtension, openAttachmentModal, closeAttachmentModal, collectPagesFromRoot, collectDirectPagesFromCatalogRoot, getInheritedBox, getPageBox, collectPages, collectPagesFromRawText, getPageContent, decodePdfString, decodePdfNameToken, tokenizePdf, bytesFromToken, decodeWithFont, extractTextFromContent, linkifyToHtml, preloadPageXObjects };
        }
    }).call(ctx);
};
