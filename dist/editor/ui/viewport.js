"use strict";
// @ts-nocheck
// Fallback viewport/zoom controller. If the advanced controller (from main.js)
// is present, skip installing handlers to avoid double-binding and noisy logs.
(function () {
    if (typeof window !== 'undefined' && window.__PDF_ADVANCED_VIEWPORT) {
        return;
    }
    // Simple zoom state
    let currentZoom = 1.0;
    function getPDFZoom() {
        return { value: currentZoom };
    }
    function zoomTo(zoom) {
        currentZoom = Math.max(0.1, Math.min(5.0, zoom)); // Clamp between 0.1 and 5.0
        const container = document.getElementById('outputContainer');
        if (container) {
            container.style.transform = `scale(${currentZoom})`;
        }
    }
    function fitPage() {
        const wrapper = document.getElementById('viewportWrapper');
        const container = document.getElementById('outputContainer');
        if (!wrapper || !container)
            return;
        const wrapperWidth = wrapper.clientWidth;
        const wrapperHeight = wrapper.clientHeight;
        const containerWidth = container.offsetWidth;
        const containerHeight = container.offsetHeight;
        const scaleX = wrapperWidth / containerWidth;
        const scaleY = wrapperHeight / containerHeight;
        const scale = Math.min(scaleX, scaleY) * 0.95; // 95% to add small margin
        zoomTo(scale);
    }
    function fitWidth() {
        const wrapper = document.getElementById('viewportWrapper');
        const container = document.getElementById('outputContainer');
        if (!wrapper || !container)
            return;
        const wrapperWidth = wrapper.clientWidth;
        const containerWidth = container.offsetWidth;
        const scale = (wrapperWidth / containerWidth) * 0.95;
        zoomTo(scale);
    }
    function fitHeight() {
        const wrapper = document.getElementById('viewportWrapper');
        const container = document.getElementById('outputContainer');
        if (!wrapper || !container)
            return;
        const wrapperHeight = wrapper.clientHeight;
        const containerHeight = container.offsetHeight;
        const scale = (wrapperHeight / containerHeight) * 0.95;
        zoomTo(scale);
    }
    function isNativeFullscreen() {
        return !!(document.fullscreenElement || document.webkitFullscreenElement);
    }
    function requestNativeFullscreen(el) {
        if (el.requestFullscreen)
            return el.requestFullscreen();
        if (el.webkitRequestFullscreen)
            return el.webkitRequestFullscreen();
        return Promise.reject(new Error('Fullscreen API unavailable'));
    }
    function exitNativeFullscreen() {
        if (document.exitFullscreen)
            return document.exitFullscreen();
        if (document.webkitExitFullscreen)
            return document.webkitExitFullscreen();
        return Promise.reject(new Error('Fullscreen API unavailable'));
    }
    // Commit any in-flight text edits into the document model so the clean
    // full-screen view reflects them ("bake any changes").
    function bakePendingEdits() {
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
    function toggleFullscreen() {
        const target = document.querySelector('.app') || document.documentElement;
        if (isNativeFullscreen()) {
            return Promise.resolve(exitNativeFullscreen()).catch(() => {});
        }
        // CSS-only fallback already active (native API was unavailable): exit it.
        if (document.body.classList.contains('fullscreen') || document.body.classList.contains('fullscreen-view')) {
            document.body.classList.remove('fullscreen', 'fullscreen-view');
            return Promise.resolve();
        }
        bakePendingEdits();
        // In view mode the full screen should show ONLY the PDF (no chrome).
        // In edit mode keep the editor chrome so editing still works.
        const editing = window.__PDF_EDIT_MODE_ENABLED === true;
        if (!editing) {
            document.body.classList.add('fullscreen-view');
        }
        return Promise.resolve(requestNativeFullscreen(target)).catch((err) => {
            // Fall back to a CSS-only fullscreen if the native API is blocked.
            console.warn('[Fullscreen] native request failed, using CSS fallback:', err);
            document.body.classList.add('fullscreen');
        });
    }
    // Keep the body classes in sync with the actual fullscreen state so CSS
    // (and any UI that reads the class) reflects reality, including when the
    // user exits via the Esc key rather than the button.
    function syncFullscreenClass() {
        const fs = isNativeFullscreen();
        document.body.classList.toggle('fullscreen', fs);
        if (!fs) {
            document.body.classList.remove('fullscreen-view');
        }
    }
    if (typeof document !== 'undefined') {
        document.addEventListener('fullscreenchange', syncFullscreenClass);
        document.addEventListener('webkitfullscreenchange', syncFullscreenClass);
    }
    // Export to global scope
    if (typeof window !== 'undefined') {
        window.getPDFZoom = window.getPDFZoom || getPDFZoom;
        window.zoomTo = window.zoomTo || zoomTo;
        window.fitPage = window.fitPage || fitPage;
        window.fitWidth = window.fitWidth || fitWidth;
        window.fitHeight = window.fitHeight || fitHeight;
        window.toggleFullscreen = window.toggleFullscreen || toggleFullscreen;
    }
})();
