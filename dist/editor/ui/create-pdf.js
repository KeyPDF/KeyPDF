// "Create PDF" tool — a source picker (Acrobat-style) that turns many inputs
// into a PDF and opens it in the editor. Each source routes to a real KeyPDF
// pipeline:
//   Single File   → window.__pdfConvertFileToPdfBytes (docx/img/svg/html/md/txt/pdf)
//   Multiple Files→ convert each + window.__qpdfStructure.mergePdfs
//   Screenshot    → getDisplayMedia frame → image→PDF
//   Scanner       → getUserMedia (camera) frame → image→PDF
//   Clipboard     → navigator.clipboard image/text → PDF
//   Blank Page    → generated blank PDF (Letter/A4, portrait/landscape)
//
// Opened via window.__pdfOpenCreateDialog() (wired to the File menu +
// data-pdf-action="create-pdf").
(function () {
    'use strict';
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var STYLE_ID = 'kp-createpdf-style';
    var LARGE_DIRECT_SAVE_BYTES = 256 * 1024 * 1024;
    function injectStyle() {
        if (document.getElementById(STYLE_ID)) return;
        var css = [
            '.kp-cpdf-overlay{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;',
            'background:rgba(15,23,42,.45);backdrop-filter:blur(2px);}',
            '.kp-cpdf{width:min(880px,94vw);max-height:90vh;display:flex;flex-direction:column;background:var(--surface,#fff);',
            'color:var(--text,#1f2937);border:1px solid var(--border,#d9dde3);border-radius:12px;overflow:hidden;',
            'box-shadow:0 24px 70px rgba(15,23,42,.35);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;}',
            '.kp-cpdf-head{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid var(--border-soft,#e7eaef);}',
            '.kp-cpdf-title{font-size:20px;font-weight:600;}',
            '.kp-cpdf-x{border:0;background:transparent;color:var(--muted,#8a94a6);font-size:22px;line-height:1;cursor:pointer;padding:4px 8px;border-radius:6px;}',
            '.kp-cpdf-x:hover{background:var(--hover,rgba(15,23,42,.06));color:var(--text,#1f2937);}',
            '.kp-cpdf-body{display:flex;min-height:340px;flex:1;overflow:hidden;}',
            '.kp-cpdf-nav{width:210px;flex:none;padding:14px 8px;border-right:1px solid var(--border-soft,#e7eaef);overflow:auto;}',
            '.kp-cpdf-src{display:block;width:100%;text-align:right;padding:9px 16px;border:0;background:transparent;color:var(--text,#1f2937);',
            'font-size:15px;cursor:pointer;border-radius:7px;margin-bottom:2px;}',
            '.kp-cpdf-src:hover{background:var(--hover,rgba(15,23,42,.06));}',
            '.kp-cpdf-src.active{color:var(--accent,#2f6fe4);font-weight:600;}',
            '.kp-cpdf-src:disabled{opacity:.45;cursor:not-allowed;}',
            '.kp-cpdf-main{flex:1;padding:26px 30px;overflow:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:14px;}',
            '.kp-cpdf-drop{width:150px;height:150px;border:1px dashed var(--border,#c7ccd6);border-radius:10px;display:flex;',
            'align-items:center;justify-content:center;color:var(--muted,#8a94a6);background:var(--surface-sunken,#f2f4f7);}',
            '.kp-cpdf-drop.drag{border-color:var(--accent,#2f6fe4);background:var(--hover,rgba(47,111,228,.08));}',
            '.kp-cpdf-drop svg{width:52px;height:52px;stroke:currentColor;fill:none;stroke-width:1.4;}',
            '.kp-cpdf-link{color:var(--accent,#2f6fe4);cursor:pointer;text-decoration:none;font-size:15px;}',
            '.kp-cpdf-link:hover{text-decoration:underline;}',
            '.kp-cpdf-note{color:var(--muted,#8a94a6);font-size:13px;}',
            '.kp-cpdf-input{width:min(420px,80%);padding:9px 12px;border:1px solid var(--border,#d9dde3);border-radius:8px;',
            'background:var(--surface,#fff);color:var(--text,#1f2937);font-size:14px;}',
            '.kp-cpdf-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:center;}',
            '.kp-cpdf-sel{padding:8px 10px;border:1px solid var(--border,#d9dde3);border-radius:8px;background:var(--surface,#fff);color:var(--text,#1f2937);}',
            '.kp-cpdf-files{width:min(460px,90%);max-height:150px;overflow:auto;text-align:left;border:1px solid var(--border-soft,#e7eaef);border-radius:8px;}',
            '.kp-cpdf-files div{padding:6px 12px;border-bottom:1px solid var(--border-soft,#e7eaef);font-size:13px;display:flex;justify-content:space-between;gap:10px;}',
            '.kp-cpdf-files div:last-child{border-bottom:0;}',
            '.kp-cpdf-preview{max-width:100%;max-height:220px;border:1px solid var(--border-soft,#e7eaef);border-radius:8px;}',
            '.kp-cpdf-btn{background:var(--accent,#2f6fe4);color:#fff;border:0;border-radius:22px;padding:10px 30px;font-size:15px;',
            'font-weight:600;cursor:pointer;min-width:120px;}',
            '.kp-cpdf-btn:hover{filter:brightness(1.06);}',
            '.kp-cpdf-btn:disabled{opacity:.5;cursor:not-allowed;filter:none;}',
            '.kp-cpdf-ghost{background:transparent;color:var(--accent,#2f6fe4);border:1px solid var(--border,#d9dde3);}',
            '.kp-cpdf-foot{display:flex;flex-direction:column;align-items:center;gap:8px;padding:14px 20px 20px;}',
            '.kp-cpdf-status{min-height:18px;font-size:13px;color:var(--muted,#8a94a6);}',
            '.kp-cpdf-status.err{color:#dc2626;}',
            '.kp-cpdf-progress{width:min(360px,70vw);height:6px;margin:7px auto 0;border-radius:999px;overflow:hidden;background:var(--border,#d9dde3);}',
            '.kp-cpdf-progress>i{display:block;height:100%;border-radius:inherit;background:var(--accent,#2f6fe4);transition:width .15s ease;}',
            '.kp-cpdf-recovery{max-width:560px;padding:10px 12px;border:1px solid #e3a008;border-radius:8px;background:rgba(227,160,8,.08);color:var(--text,#1f2937);text-align:left;}',
            '.kp-cpdf-recovery strong{display:block;overflow-wrap:anywhere;}',
            '.kp-cpdf-recovery-msg{margin:3px 0 9px;color:var(--muted,#8a94a6);overflow-wrap:anywhere;}',
            '.kp-cpdf-recovery-actions{display:flex;gap:8px;flex-wrap:wrap;}',
            '.kp-cpdf-recovery-actions button{padding:6px 12px;border:1px solid var(--border,#d9dde3);border-radius:7px;background:var(--surface,#fff);color:var(--text,#1f2937);cursor:pointer;}',
            '.kp-cpdf-recovery-actions button.danger{color:#dc2626;}',
            '.kp-cpdf-spin{display:inline-block;width:14px;height:14px;border:2px solid var(--border,#d9dde3);border-top-color:var(--accent,#2f6fe4);',
            'border-radius:50%;animation:kpcpdfspin .7s linear infinite;vertical-align:-2px;margin-right:6px;}',
            '@keyframes kpcpdfspin{to{transform:rotate(360deg)}}'
        ].join('');
        var el = document.createElement('style');
        el.id = STYLE_ID;
        el.textContent = css;
        document.head.appendChild(el);
    }

    var DOC_ICON = '<svg viewBox="0 0 24 24"><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4"/><path d="M9 13h6M9 16h6M9 10h3"/></svg>';

    // ---- helpers ---------------------------------------------------------
    function el(tag, cls, html) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (html != null) e.innerHTML = html;
        return e;
    }
    function pickFiles(multiple, accept) {
        return new Promise(function (resolve) {
            var inp = document.createElement('input');
            inp.type = 'file';
            if (multiple) inp.multiple = true;
            if (accept) inp.accept = accept;
            inp.style.display = 'none';
            document.body.appendChild(inp);
            inp.addEventListener('change', function () {
                var files = Array.prototype.slice.call(inp.files || []);
                inp.remove();
                resolve(files);
            });
            // If the user cancels, there is no reliable event; clean up on focus.
            window.addEventListener('focus', function once() {
                window.removeEventListener('focus', once);
                setTimeout(function () { if (inp.parentNode) { inp.remove(); resolve([]); } }, 400);
            });
            inp.click();
        });
    }
    var ACCEPT = '.pdf,.docx,.epub,image/*,.svg,.ps,.eps,.html,.htm,.md,.markdown,.txt,.text,.log';

    // Minimal valid one-page blank PDF at the given point size.
    function blankPdfBytes(wPt, hPt) {
        var objs = [
            '<< /Type /Catalog /Pages 2 0 R >>',
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + wPt.toFixed(2) + ' ' + hPt.toFixed(2) + '] /Resources << >> >>'
        ];
        var body = '%PDF-1.7\n';
        var offsets = [];
        for (var i = 0; i < objs.length; i++) {
            offsets.push(body.length);
            body += (i + 1) + ' 0 obj\n' + objs[i] + '\nendobj\n';
        }
        var xref = body.length;
        body += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
        for (var j = 0; j < offsets.length; j++) {
            body += ('0000000000' + offsets[j]).slice(-10) + ' 00000 n \n';
        }
        body += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
        var u = new Uint8Array(body.length);
        for (var k = 0; k < body.length; k++) u[k] = body.charCodeAt(k) & 0xff;
        return u;
    }

    function canvasToImageFile(canvas, name) {
        return new Promise(function (resolve) {
            canvas.toBlob(function (blob) {
                resolve(new File([blob], name || 'capture.png', { type: 'image/png' }));
            }, 'image/png');
        });
    }

    function looksLikeHtmlBytes(bytes) {
        if (!(bytes instanceof Uint8Array) || !bytes.length) return false;
        var prefix = new TextDecoder('utf-8').decode(bytes.subarray(0, Math.min(bytes.length, 4096)))
            .replace(/^\uFEFF/, '').trimStart().toLowerCase();
        return prefix.indexOf('<!doctype html') === 0 || prefix.indexOf('<html') === 0 ||
            prefix.indexOf('<head') === 0 || prefix.indexOf('<body') === 0;
    }

    async function convertFileForMerge(file) {
        var convert = window.__pdfConvertFileToPdfBytes;
        if (typeof convert !== 'function') throw new Error('File converter unavailable');
        var bytes = await convert(file);

        // Some download sites return an HTML error/landing page with a .pdf
        // filename. Extension-based dispatch treats it as PDF, so sniff the
        // produced bytes and deliberately re-enter the HTML import pipeline.
        if (looksLikeHtmlBytes(bytes)) {
            var base = String(file && file.name || 'document').replace(/\.[^.]+$/, '');
            bytes = await convert(new File([bytes], base + '.html', { type: 'text/html' }));
        }

        var ops = window.__qpdfStructure;
        if (!ops || typeof ops.getPageCount !== 'function') return bytes;
        try {
            await ops.getPageCount(bytes);
        } catch (error) {
            var encrypted = typeof ops.isEncrypted === 'function'
                ? await ops.isEncrypted(bytes).catch(function () { return false; })
                : false;
            if (!encrypted) throw error;
            // A real open password must be collected now. Otherwise the merge
            // worker reaches an encrypted object stream later and reports an
            // unrelated structure/decompression failure.
            var decryptor = window.__qpdfEncryption;
            if (!decryptor || typeof decryptor.decryptForOpen !== 'function') throw error;
            var decrypted = await decryptor.decryptForOpen(bytes, file && file.name || 'document.pdf');
            if (!decrypted || !decrypted.ok || !(decrypted.bytes instanceof Uint8Array)) {
                throw new Error(decrypted && decrypted.message ? decrypted.message : 'Encrypted PDF could not be decrypted');
            }
            bytes = decrypted.bytes;
            await ops.getPageCount(bytes);
        }
        return bytes;
    }

    // ---- dialog ----------------------------------------------------------
    var overlay = null;

    function close() {
        if (overlay) { overlay.remove(); overlay = null; }
        document.removeEventListener('keydown', onKey);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }

    function open() {
        if (overlay) return;
        injectStyle();
        overlay = el('div', 'kp-cpdf-overlay');
        // Do not dismiss when the backdrop is clicked. Preparing a web page,
        // clipboard item, screenshot, or large file selection can involve
        // several steps, and a stray click outside the panel must not discard
        // that work. The explicit Close button and Escape remain available.

        var panel = el('div', 'kp-cpdf');
        var head = el('div', 'kp-cpdf-head');
        head.appendChild(el('div', 'kp-cpdf-title', 'Create a PDF from any format'));
        var x = el('button', 'kp-cpdf-x', '&times;');
        x.title = 'Close';
        x.addEventListener('click', close);
        head.appendChild(x);
        panel.appendChild(head);

        var bodyRow = el('div', 'kp-cpdf-body');
        var nav = el('div', 'kp-cpdf-nav');
        var main = el('div', 'kp-cpdf-main');
        bodyRow.appendChild(nav);
        bodyRow.appendChild(main);
        panel.appendChild(bodyRow);

        var foot = el('div', 'kp-cpdf-foot');
        var status = el('div', 'kp-cpdf-status', '');
        var createBtn = el('button', 'kp-cpdf-btn', 'Create');
        foot.appendChild(createBtn);
        foot.appendChild(status);
        panel.appendChild(foot);

        overlay.appendChild(panel);
        document.body.appendChild(overlay);
        document.addEventListener('keydown', onKey);

        // Shared state per selected source: prepare() fills `pending` (a function
        // returning {bytes,name}) or `pending` stays null and Create runs source.create().
        var current = null;

        function setStatus(msg, isErr) {
            status.textContent = msg || '';
            status.classList.toggle('err', !!isErr);
        }
        function busy(on, msg, progress) {
            createBtn.disabled = on;
            setStatus((on ? '<span class="kp-cpdf-spin"></span>' : '') + (msg || ''));
            if (on) {
                status.innerHTML = '<span class="kp-cpdf-spin"></span>' + (msg || 'Working…');
                if (Number.isFinite(progress)) {
                    var pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
                    status.innerHTML += '<div class="kp-cpdf-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><i style="width:' + pct + '%"></i></div>';
                }
            }
        }
        function recoverFailedFile(file, error) {
            createBtn.disabled = true;
            status.classList.add('err');
            status.innerHTML = '';
            var box = el('div', 'kp-cpdf-recovery');
            var title = el('strong');
            title.textContent = 'Could not process “' + (file && file.name || 'file') + '”';
            var message = el('div', 'kp-cpdf-recovery-msg');
            message.textContent = error && error.message ? error.message : String(error || 'Unknown error');
            box.appendChild(title);
            box.appendChild(message);
            var actions = el('div', 'kp-cpdf-recovery-actions');
            var retry = el('button', '', 'Retry');
            var remove = el('button', 'danger', 'Delete / Skip file');
            var replace = el('button', '', 'Replace file…');
            actions.appendChild(retry);
            actions.appendChild(remove);
            actions.appendChild(replace);
            box.appendChild(actions);
            status.appendChild(box);
            return new Promise(function (resolve) {
                retry.addEventListener('click', function () { resolve({ action: 'retry' }); }, { once: true });
                remove.addEventListener('click', function () { resolve({ action: 'delete' }); }, { once: true });
                replace.addEventListener('click', async function () {
                    var selected = await pickFiles(false, ACCEPT);
                    if (selected && selected[0]) resolve({ action: 'replace', file: selected[0] });
                });
            });
        }
        // expose for help handler
        window.__kpCpdfSetStatus = setStatus;

        async function finalize(bytes, name) {
            if (!bytes || !bytes.length) throw new Error('No PDF produced');
            // Loading a huge completed merge into the viewer immediately parses it,
            // builds page state, and leaves another full document resident for the
            // subsequent Save. Deliver it directly instead: the user gets the same
            // KeyPDF-produced PDF while the tab stays comfortably below its limit.
            if (bytes.length >= LARGE_DIRECT_SAVE_BYTES && typeof window.__pdfDeliverBytes === 'function') {
                var mb = Math.round(bytes.length / 1048576);
                busy(true, 'Saving large PDF directly (' + mb + ' MB)…', 1);
                var delivered = await window.__pdfDeliverBytes(bytes, name || 'created.pdf', false);
                if (!delivered || !delivered.ok) throw new Error('Large PDF save was cancelled');
                close();
                return;
            }
            if (typeof window.__pdfLoadBytes !== 'function') throw new Error('Viewer not ready');
            await window.__pdfLoadBytes(bytes, name || 'created.pdf');
            close();
        }
        async function prepareLargeMergeTarget(files, name) {
            var estimated = files.reduce(function (sum, file) { return sum + (Number(file && file.size) || 0); }, 0);
            if (estimated < LARGE_DIRECT_SAVE_BYTES) return null;
            name = name || 'merged.pdf';
            // native picker disabled — large merges stage in browser storage and download
            if (window.__KP_NATIVE_SAVE === true && typeof window.showSaveFilePicker === 'function') {
                try {
                    var picked = await window.showSaveFilePicker({
                        suggestedName: name,
                        types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }]
                    });
                    return { handle: picked, method: 'fs', name: picked.name || name };
                } catch (error) {
                    if (error && error.name === 'AbortError') throw new Error('Large PDF save was cancelled');
                }
            }
            // Stage in origin-private storage when a native picker is unavailable.
            // The final download remains File-backed and never enters page memory.
            if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
                var root = await navigator.storage.getDirectory();
                var tempName = 'keypdf-large-' + Date.now() + '.pdf';
                var handle = await root.getFileHandle(tempName, { create: true });
                return { handle: handle, root: root, tempName: tempName, method: 'opfs', name: name };
            }
            return null;
        }
        async function finishLargeMergeTarget(target, result) {
            if (!target || !result || !result.saved) return false;
            if (target.method === 'opfs') {
                var file = await target.handle.getFile();
                var url = URL.createObjectURL(file);
                var anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = target.name || 'merged.pdf';
                anchor.click();
                setTimeout(function () {
                    URL.revokeObjectURL(url);
                    if (target.root && target.tempName) target.root.removeEntry(target.tempName).catch(function () {});
                }, 120000);
            }
            try {
                window.dispatchEvent(new CustomEvent('keypdf:saved', {
                    detail: { name: target.name || 'merged.pdf', size: Number(result.size) || 0, ts: Date.now() }
                }));
            } catch (_) {}
            close();
            return true;
        }
        async function mergeAll(list, onProgress, outputTarget) {
            if (list.length === 1) return list[0];
            var ops = window.__qpdfStructure;
            if (!ops || typeof ops.mergePdfs !== 'function') throw new Error('Merge engine unavailable');
            // Own this array from here onward. Each paired input is transferred to
            // the worker and detached, then its reference is cleared immediately.
            var pending = list, total = list.length - 1, done = 0;
            // On very large selections leave a small slice of time between worker
            // jobs. This trades roughly 15 seconds per thousand merges for lower
            // sustained CPU pressure and smoother input/painting on the main tab.
            var cooldownMs = total >= 99 ? 15 : 0;
            while (pending.length > 1) {
                var next = [];
                for (var i = 0; i < pending.length; i += 2) {
                    if (i + 1 >= pending.length) { next.push(pending[i]); continue; }
                    var left = pending[i], right = pending[i + 1];
                    pending[i] = null;
                    pending[i + 1] = null;
                    if (outputTarget && pending.length === 2 && typeof ops.mergePdfsToFile === 'function') {
                        var saved = await ops.mergePdfsToFile(left, right, outputTarget.handle);
                        done++;
                        if (onProgress) onProgress(done, total);
                        return { directSaved: true, result: saved, target: outputTarget };
                    }
                    next.push(await ops.mergePdfs(left, right, true));
                    left = null;
                    right = null;
                    done++;
                    if (onProgress) onProgress(done, total);
                    if (cooldownMs) await new Promise(function (resolve) { setTimeout(resolve, cooldownMs); });
                }
                pending = next;
                await new Promise(function (resolve) { setTimeout(resolve, 0); });
            }
            return pending[0];
        }

        // ---- source definitions ----
        var sources = [
            {
                id: 'single', label: 'Single File',
                render: function (host) {
                    var picked = null;
                    var drop = el('div', 'kp-cpdf-drop', DOC_ICON);
                    var link = el('a', 'kp-cpdf-link', 'Select a File');
                    var note = el('div', 'kp-cpdf-note', 'Choose a PDF, Word (.docx), image, SVG, PostScript (.ps/.eps), HTML, Markdown or text file.');
                    var chosen = el('div', 'kp-cpdf-note', '');
                    function choose(f) { picked = f; chosen.textContent = f ? ('Selected: ' + f.name) : ''; }
                    link.addEventListener('click', async function () {
                        var fs = await pickFiles(false, ACCEPT);
                        if (fs[0]) choose(fs[0]);
                    });
                    drop.addEventListener('click', function () { link.click(); });
                    drop.addEventListener('dragenter', function (e) { e.preventDefault(); e.stopPropagation(); drop.classList.add('drag'); });
                    drop.addEventListener('dragover', function (e) { e.preventDefault(); e.stopPropagation(); drop.classList.add('drag'); });
                    drop.addEventListener('dragleave', function () { drop.classList.remove('drag'); });
                    drop.addEventListener('drop', function (e) {
                        e.preventDefault(); e.stopPropagation(); drop.classList.remove('drag');
                        document.body.classList.remove('dragging');
                        if (e.dataTransfer && e.dataTransfer.files[0]) choose(e.dataTransfer.files[0]);
                    });
                    host.appendChild(drop);
                    host.appendChild(link);
                    host.appendChild(note);
                    host.appendChild(chosen);
                    current.create = async function () {
                        if (!picked) { var fs = await pickFiles(false, ACCEPT); picked = fs[0]; choose(picked); }
                        if (!picked) throw new Error('No file selected');
                        // EPUB is multi-doc: open through the standard path directly.
                        if (/\.epub$/i.test(picked.name)) { await window.__pdfLoadAnyFile(picked); return close(); }
                        var bytes = await window.__pdfConvertFileToPdfBytes(picked);
                        await finalize(bytes, picked.name.replace(/\.[^.]+$/, '') + '.pdf');
                    };
                }
            },
            {
                id: 'multi', label: 'Multiple Files',
                render: function (host) {
                    var files = [];
                    var drop = el('div', 'kp-cpdf-drop', DOC_ICON);
                    drop.title = 'Drop multiple files here';
                    var link = el('a', 'kp-cpdf-link', 'Select Files');
                    var listBox = el('div', 'kp-cpdf-files');
                    var note = el('div', 'kp-cpdf-note', 'Drop or select multiple files. They are converted and merged in the displayed order.');
                    function addFiles(incoming) {
                        Array.prototype.forEach.call(incoming || [], function (f) {
                            if (f && typeof f.arrayBuffer === 'function') files.push(f);
                        });
                        redraw();
                        if (files.length) setStatus(files.length + ' files ready — press Create.');
                    }
                    function redraw() {
                        listBox.innerHTML = '';
                        files.forEach(function (f, i) {
                            var row = el('div', '', '<span>' + (i + 1) + '. ' + f.name + '</span>');
                            var rm = el('a', 'kp-cpdf-link', 'remove');
                            rm.style.fontSize = '12px';
                            rm.addEventListener('click', function () { files.splice(i, 1); redraw(); });
                            row.appendChild(rm);
                            listBox.appendChild(row);
                        });
                    }
                    link.addEventListener('click', async function () {
                        var fs = await pickFiles(true, ACCEPT);
                        addFiles(fs);
                    });
                    function dragOver(e) {
                        e.preventDefault();
                        e.stopPropagation();
                        drop.classList.add('drag');
                        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                    }
                    function dragLeave(e) {
                        e.stopPropagation();
                        if (!host.contains(e.relatedTarget)) drop.classList.remove('drag');
                    }
                    function dropped(e) {
                        e.preventDefault();
                        e.stopPropagation();
                        drop.classList.remove('drag');
                        document.body.classList.remove('dragging');
                        if (e.dataTransfer) addFiles(e.dataTransfer.files);
                    }
                    // Accept a multi-file drop anywhere in this source pane. Stop
                    // propagation so the viewer's global drop handler cannot open
                    // only dataTransfer.files[0] and replace the current document.
                    host.addEventListener('dragenter', dragOver);
                    host.addEventListener('dragover', dragOver);
                    host.addEventListener('dragleave', dragLeave);
                    host.addEventListener('drop', dropped);
                    drop.addEventListener('click', function () { link.click(); });
                    host.appendChild(drop);
                    host.appendChild(link);
                    host.appendChild(listBox);
                    host.appendChild(note);
                    current.create = async function () {
                        if (!files.length) { var fs = await pickFiles(true, ACCEPT); addFiles(fs); }
                        if (!files.length) throw new Error('No files selected');
                        // Merging multiple files should behave like a normal import:
                        // the result opens in the editor. Do NOT stage a save-file
                        // target here — that path silently downloads the merge instead
                        // of loading it (only wanted for truly enormous batches).
                        var largeTarget = null;
                        var out = [];
                        for (var i = 0; i < files.length; i++) {
                            var processed = null;
                            while (!processed) {
                                busy(true, 'Processing ' + (i + 1) + '/' + files.length + ': ' + files[i].name + '…', i / files.length);
                                try {
                                    processed = await convertFileForMerge(files[i]);
                                } catch (error) {
                                    var decision = await recoverFailedFile(files[i], error);
                                    if (decision.action === 'delete') {
                                        files.splice(i, 1);
                                        i--;
                                        redraw();
                                        break;
                                    }
                                    if (decision.action === 'replace' && decision.file) {
                                        files[i] = decision.file;
                                        redraw();
                                    }
                                    // Retry uses the same file; Replace retries the
                                    // new file. Neither discards prior successes.
                                }
                            }
                            if (processed) out.push(processed);
                        }
                        if (!out.length) throw new Error('No usable files remain');
                        busy(true, 'Merging 0/' + Math.max(0, out.length - 1) + '…', out.length <= 1 ? 1 : 0);
                        var merged = await mergeAll(out, function (done, total) {
                            busy(true, 'Merging ' + done + '/' + total + '…', total ? done / total : 1);
                        }, largeTarget);
                        if (merged && merged.directSaved) {
                            await finishLargeMergeTarget(merged.target, merged.result);
                            return;
                        }
                        // Always open the merged document in the viewer rather than
                        // delivering it as a download, so multi-file import matches
                        // every other import path.
                        if (typeof window.__pdfLoadBytes !== 'function') throw new Error('Viewer not ready');
                        await window.__pdfLoadBytes(merged, 'merged.pdf');
                        close();
                    };
                }
            },
            {
                id: 'screenshot', label: 'Screenshot',
                render: function (host) {
                    var shot = null;
                    var btn = el('button', 'kp-cpdf-btn kp-cpdf-ghost', 'Capture screen');
                    var img = el('img', 'kp-cpdf-preview');
                    img.style.display = 'none';
                    var note = el('div', 'kp-cpdf-note', 'Share a screen or window; the current frame becomes a PDF page.');
                    btn.addEventListener('click', async function () {
                        try {
                            if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) throw new Error('Screen capture not supported here');
                            var stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
                            var video = document.createElement('video');
                            video.srcObject = stream; await video.play();
                            await new Promise(function (r) { setTimeout(r, 350); });
                            var c = document.createElement('canvas');
                            c.width = video.videoWidth; c.height = video.videoHeight;
                            c.getContext('2d').drawImage(video, 0, 0);
                            stream.getTracks().forEach(function (t) { t.stop(); });
                            shot = c;
                            img.src = c.toDataURL('image/png'); img.style.display = '';
                            setStatus('Captured — press Create.');
                        } catch (err) { setStatus(err.message || 'Capture failed', true); }
                    });
                    host.appendChild(btn); host.appendChild(img); host.appendChild(note);
                    current.create = async function () {
                        if (!shot) throw new Error('Capture a screen first');
                        var file = await canvasToImageFile(shot, 'screenshot.png');
                        var bytes = await window.__pdfConvertFileToPdfBytes(file);
                        await finalize(bytes, 'screenshot.pdf');
                    };
                }
            },
            {
                id: 'scanner', label: 'Scanner',
                render: function (host) {
                    var stream = null, shot = null;
                    var video = document.createElement('video');
                    video.className = 'kp-cpdf-preview'; video.autoplay = true; video.playsInline = true;
                    video.style.display = 'none';
                    var img = el('img', 'kp-cpdf-preview'); img.style.display = 'none';
                    var startBtn = el('button', 'kp-cpdf-btn kp-cpdf-ghost', 'Start camera');
                    var snapBtn = el('button', 'kp-cpdf-btn kp-cpdf-ghost', 'Capture'); snapBtn.style.display = 'none';
                    var note = el('div', 'kp-cpdf-note', 'Use a connected camera to scan a document page.');
                    startBtn.addEventListener('click', async function () {
                        try {
                            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Camera not supported here');
                            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
                            video.srcObject = stream; video.style.display = ''; snapBtn.style.display = '';
                            startBtn.style.display = 'none';
                        } catch (err) { setStatus(err.message || 'Camera failed', true); }
                    });
                    snapBtn.addEventListener('click', function () {
                        var c = document.createElement('canvas');
                        c.width = video.videoWidth; c.height = video.videoHeight;
                        c.getContext('2d').drawImage(video, 0, 0);
                        shot = c; img.src = c.toDataURL('image/png'); img.style.display = '';
                        setStatus('Captured — press Create.');
                    });
                    current.cleanup = function () { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); };
                    host.appendChild(startBtn); host.appendChild(snapBtn);
                    host.appendChild(video); host.appendChild(img); host.appendChild(note);
                    current.create = async function () {
                        if (!shot) throw new Error('Capture a page first');
                        var file = await canvasToImageFile(shot, 'scan.png');
                        var bytes = await window.__pdfConvertFileToPdfBytes(file);
                        if (current.cleanup) current.cleanup();
                        await finalize(bytes, 'scan.pdf');
                    };
                }
            },
            {
                id: 'clipboard', label: 'Clipboard',
                render: function (host) {
                    var captured = null; // {kind:'image'|'text', file|text}
                    var btn = el('button', 'kp-cpdf-btn kp-cpdf-ghost', 'Paste from clipboard');
                    var img = el('img', 'kp-cpdf-preview'); img.style.display = 'none';
                    var note = el('div', 'kp-cpdf-note', 'Pastes an image or text copied to your clipboard.');
                    btn.addEventListener('click', async function () {
                        try {
                            if (navigator.clipboard && navigator.clipboard.read) {
                                var items = await navigator.clipboard.read();
                                for (var i = 0; i < items.length; i++) {
                                    var it = items[i];
                                    var imgType = it.types.filter(function (t) { return t.indexOf('image/') === 0; })[0];
                                    if (imgType) {
                                        var blob = await it.getType(imgType);
                                        captured = { kind: 'image', file: new File([blob], 'clipboard.png', { type: blob.type || 'image/png' }) };
                                        img.src = URL.createObjectURL(blob); img.style.display = '';
                                        setStatus('Image pasted — press Create.'); return;
                                    }
                                }
                            }
                            var text = navigator.clipboard && navigator.clipboard.readText ? await navigator.clipboard.readText() : '';
                            if (text) { captured = { kind: 'text', text: text }; setStatus('Text pasted (' + text.length + ' chars) — press Create.'); }
                            else setStatus('Clipboard is empty or blocked by the browser.', true);
                        } catch (err) { setStatus(err.message || 'Clipboard read failed', true); }
                    });
                    host.appendChild(btn); host.appendChild(img); host.appendChild(note);
                    current.create = async function () {
                        if (!captured) throw new Error('Paste something first');
                        var file;
                        if (captured.kind === 'image') file = captured.file;
                        else file = new File([captured.text], 'clipboard.txt', { type: 'text/plain' });
                        var bytes = await window.__pdfConvertFileToPdfBytes(file);
                        await finalize(bytes, 'clipboard.pdf');
                    };
                }
            },
            {
                id: 'blank', label: 'Blank Page',
                render: function (host) {
                    var sizeSel = el('select', 'kp-cpdf-sel');
                    [['letter', 'Letter (8.5×11)'], ['a4', 'A4'], ['legal', 'Legal (8.5×14)']].forEach(function (o) {
                        var op = document.createElement('option'); op.value = o[0]; op.textContent = o[1]; sizeSel.appendChild(op);
                    });
                    var orientSel = el('select', 'kp-cpdf-sel');
                    [['portrait', 'Portrait'], ['landscape', 'Landscape']].forEach(function (o) {
                        var op = document.createElement('option'); op.value = o[0]; op.textContent = o[1]; orientSel.appendChild(op);
                    });
                    var row = el('div', 'kp-cpdf-row');
                    row.appendChild(sizeSel); row.appendChild(orientSel);
                    host.appendChild(el('div', 'kp-cpdf-note', 'Create an empty PDF page to start from scratch.'));
                    host.appendChild(row);
                    current.create = async function () {
                        var dims = { letter: [612, 792], a4: [595.28, 841.89], legal: [612, 1008] }[sizeSel.value] || [612, 792];
                        var w = dims[0], h = dims[1];
                        if (orientSel.value === 'landscape') { var t = w; w = h; h = t; }
                        await finalize(blankPdfBytes(w, h), 'blank.pdf');
                    };
                }
            }
        ];

        function select(src) {
            if (current && current.cleanup) { try { current.cleanup(); } catch (_) {} }
            current = { id: src.id, create: null, cleanup: null };
            Array.prototype.forEach.call(nav.children, function (b) {
                b.classList.toggle('active', b.dataset.id === src.id);
            });
            main.innerHTML = '';
            setStatus('');
            src.render(main);
        }

        sources.forEach(function (src) {
            var b = el('button', 'kp-cpdf-src', src.label);
            b.dataset.id = src.id;
            b.addEventListener('click', function () { select(src); });
            nav.appendChild(b);
        });

        createBtn.addEventListener('click', async function () {
            if (!current || typeof current.create !== 'function') { setStatus('Pick a source first.', true); return; }
            try {
                busy(true, 'Creating…');
                await current.create();
            } catch (err) {
                busy(false);
                setStatus((err && err.message) ? err.message : 'Create failed', true);
            } finally {
                createBtn.disabled = false;
            }
        });

        select(sources[0]);
    }

    window.__pdfOpenCreateDialog = open;
})();
