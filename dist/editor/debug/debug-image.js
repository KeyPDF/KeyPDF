"use strict";
(function () {
    function pushImageDebug(debugInfo, message) {
        if (!Array.isArray(debugInfo))
            return;
        debugInfo.push(`[ImageDebug] ${message}`);
    }
    function pushXObjectDebug(debugInfo, message) {
        if (!Array.isArray(debugInfo))
            return;
        debugInfo.push(`[XObject] ${message}`);
    }
    if (typeof window !== 'undefined') {
        window.__pdfDebugImage = window.__pdfDebugImage || {};
        window.__pdfDebugImage.pushImageDebug = pushImageDebug;
        window.__pdfDebugImage.pushXObjectDebug = pushXObjectDebug;
    }
})();
