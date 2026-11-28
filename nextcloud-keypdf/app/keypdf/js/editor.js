/* KeyPDF editor page — loads the PDF from Nextcloud, then saves it back. */
(function () {
    'use strict';

    function setStatus(msg, kind) {
        var el = document.getElementById('kp-status');
        if (!el) { return; }
        el.textContent = msg;
        el.className = 'kp-status' + (kind ? ' kp-' + kind : '');
    }

    document.addEventListener('DOMContentLoaded', function () {
        var app = document.getElementById('keypdf-app');
        var kp = document.getElementById('ed');
        if (!app || !kp) { return; }

        var boot = {
            name: app.dataset.name,
            fileUrl: app.dataset.fileUrl,
            saveUrl: app.dataset.saveUrl
        };
        var token = (typeof OC !== 'undefined' && OC.requestToken) ? OC.requestToken : '';

        // Surface a blocked / errored embed clearly (see KeyPDF Troubleshooting).
        kp.addEventListener('keypdf-error', function (e) {
            var m = (e.detail && e.detail.message) || 'embed blocked';
            setStatus('KeyPDF error: ' + m, 'error');
        });

        start();

        async function start() {
            try {
                await kp.ready();
            } catch (err) {
                setStatus('KeyPDF failed to start: ' + (err && err.message || err), 'error');
                return;
            }

            // Load the PDF bytes from Nextcloud (same-origin, session-authenticated).
            setStatus('Loading ' + boot.name + '…');
            try {
                var buf = await fetch(boot.fileUrl, { credentials: 'include' })
                    .then(function (r) {
                        if (!r.ok) { throw new Error('HTTP ' + r.status); }
                        return r.arrayBuffer();
                    });
                await kp.load(new Uint8Array(buf), boot.name);
                setStatus('Ready — edit, then press Save to write back to Nextcloud.', 'ok');
            } catch (err) {
                setStatus('Could not load file: ' + (err && err.message || err), 'error');
                return;
            }

            // The editor's own Save button hands us the Blob via keypdf-saved.
            // (Newer embed builds also fire this for a programmatic save(); the
            // `saving` guard in saveBack dedupes if both paths fire for one save.)
            kp.addEventListener('keypdf-saved', function (e) {
                var blob = e.detail && e.detail.blob;
                if (blob) { saveBack(blob); }
            });

            // Our "Save to Nextcloud" button uses save()'s returned Blob directly,
            // so it works regardless of whether the deployed embed emits
            // keypdf-saved for programmatic saves.
            var saveBtn = document.getElementById('kp-save');
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.addEventListener('click', async function () {
                    if (saving) { return; }
                    setStatus('Rendering PDF…');
                    var blob;
                    try {
                        blob = await kp.save();
                    } catch (err) {
                        setStatus('Save failed in editor: ' + (err && err.message || err), 'error');
                        return;
                    }
                    if (!blob) { setStatus('Save produced no data.', 'error'); return; }
                    saveBack(blob);
                });
            }
        }

        var saving = false;
        async function saveBack(blob) {
            if (saving) { return; }
            saving = true;
            setStatus('Saving to Nextcloud…');
            try {
                var res = await fetch(boot.saveUrl, {
                    method: 'PUT',
                    credentials: 'include',
                    headers: {
                        'Content-Type': 'application/pdf',
                        'requesttoken': token
                    },
                    body: blob
                });
                var data = {};
                try { data = await res.json(); } catch (_) {}
                if (res.ok && data.ok) {
                    var kb = Math.max(1, Math.round(data.size / 1024));
                    setStatus('Saved to Nextcloud (' + kb + ' KB).', 'ok');
                    if (typeof OCP !== 'undefined' && OCP.Toast) {
                        OCP.Toast.success('Saved “' + boot.name + '” to Nextcloud');
                    }
                } else {
                    setStatus('Save failed: ' + (data.error || ('HTTP ' + res.status)), 'error');
                }
            } catch (err) {
                setStatus('Save error: ' + (err && err.message || err), 'error');
            } finally {
                saving = false;
            }
        }
    });
})();
