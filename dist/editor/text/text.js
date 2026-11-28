// PDF Text Rendering Module - Main Entry Point
// Orchestrates text rendering while split modules handle parsing and operators.

"use strict";

var textRenderDebug = false;
var lastRenderedCanvas = null;
// Highlighter-marker cursor shown while the highlight tool is armed, so the
// user knows they can drag straight over text to highlight it. Hotspot at the
// marker tip (bottom-left); falls back to the text I-beam.
const HIGHLIGHTER_CURSOR = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='26' height='26' viewBox='0 0 24 24'%3E%3Cpath d='M2 22l1.2-3.6 9.4-9.4 3.4 3.4-9.4 9.4z' fill='%23fde047' stroke='%23334155' stroke-width='1.1' stroke-linejoin='round'/%3E%3Cpath d='M13.2 8.4l3-3a1.6 1.6 0 0 1 2.3 0l1.1 1.1a1.6 1.6 0 0 1 0 2.3l-3 3z' fill='%23475569' stroke='%23334155' stroke-width='1'/%3E%3C/svg%3E\") 2 24, text";
const TEXT_SUBSYSTEM = "text";
const TEXT_ENGINE_TRACE = (typeof globalThis !== 'undefined' && globalThis.__PDF_ENGINE_TRACE__) ||
  (typeof window !== 'undefined' && window.__PDF_ENGINE_TRACE__) ||
  (function () {
    const trace = {
      events: [],
      add(r) { this.events.push(r); },
      byPage(pageIndex) { return this.events.filter(ev => ev.pageIndex === pageIndex); },
      byObject(objId) { return this.events.filter(ev => ev.objId === objId); },
      bySubsystem(sub) { return this.events.filter(ev => ev.subsystem === sub); }
    };
    if (typeof globalThis !== 'undefined')
      globalThis.__PDF_ENGINE_TRACE__ = trace;
    return trace;
  })();

function pushTextResult(result) {
  try {
    if (TEXT_ENGINE_TRACE && typeof TEXT_ENGINE_TRACE.add === 'function') {
      TEXT_ENGINE_TRACE.add(result);
    }
  } catch (_) { /* ignore trace push errors */ }
  return result;
}

function formatDebugValue(v) {
  if (typeof v === 'string')
    return v;
  try {
    return JSON.stringify(v);
  } catch (_) {
    return String(v);
  }
}

function debugLog(...args) {
  // Check the sinks BEFORE formatting: this runs multiple times per text op
  // (thousands of times per page), and formatting the argument objects
  // unconditionally was a measurable slice of every page render even with no
  // debug sink attached.
  const hasSink = typeof window !== 'undefined' && window.__KEYPDF_DEBUG_CAPTURE === true &&
    typeof window.__pdfAppendDebug === 'function';
  if (!hasSink && !textRenderDebug) return;
  const msg = args.map(formatDebugValue).join(' ');
  if (hasSink) {
    window.__pdfAppendDebug(`[Text] ${msg}`);
  }
  if (textRenderDebug) {
    try {
      console.log('[text-render]', ...args);
    } catch (_) { /* ignore log errors */ }
  }
}

function createPageRenderSwapSnapshot(canvas, outputContainer) {
  if (!canvas || !outputContainer || typeof document === 'undefined')
    return null;
  if (!(canvas instanceof HTMLCanvasElement) || !canvas.width || !canvas.height)
    return null;
  try {
    const snapshot = document.createElement('canvas');
    snapshot.className = 'pdf-render-swap-snapshot';
    snapshot.width = canvas.width;
    snapshot.height = canvas.height;
    snapshot.style.position = 'absolute';
    snapshot.style.left = canvas.style.left || '0';
    snapshot.style.top = canvas.style.top || '0';
    snapshot.style.width = canvas.style.width || `${canvas.clientWidth || canvas.width}px`;
    snapshot.style.height = canvas.style.height || `${canvas.clientHeight || canvas.height}px`;
    snapshot.style.pointerEvents = 'none';
    snapshot.style.zIndex = '1000';
    snapshot.style.background = '#fff';
    const ctx = snapshot.getContext('2d', { alpha: true }) || snapshot.getContext('2d');
    if (!ctx)
      return null;
    ctx.drawImage(canvas, 0, 0);
    outputContainer.appendChild(snapshot);
    return snapshot;
  } catch (_) {
    return null;
  }
}

function restorePageRenderSwapSnapshot(snapshot, canvas) {
  if (!snapshot || !canvas || !(canvas instanceof HTMLCanvasElement))
    return;
  try {
    const ctx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
    if (!ctx)
      return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(snapshot, 0, 0, snapshot.width, snapshot.height, 0, 0, canvas.width, canvas.height);
  } catch (_) { /* keep failure non-fatal */ }
}

function removePageRenderSwapSnapshot(snapshot) {
  try {
    if (snapshot && snapshot.parentNode)
      snapshot.parentNode.removeChild(snapshot);
  } catch (_) { /* ignore cleanup errors */ }
}

function normalizeViewportRenderRect(rect, logicalWidth, logicalHeight) {
  if (!rect || typeof rect !== 'object')
    return null;
  const left = Math.max(0, Number(rect.left) || 0);
  const top = Math.max(0, Number(rect.top) || 0);
  const width = Math.max(0, Number(rect.width) || 0);
  const height = Math.max(0, Number(rect.height) || 0);
  const right = Math.min(Math.max(1, Number(logicalWidth) || 1), left + width);
  const bottom = Math.min(Math.max(1, Number(logicalHeight) || 1), top + height);
  if (!(right > left && bottom > top))
    return null;
  return {
    left,
    top,
    width: right - left,
    height: bottom - top
  };
}

function isFastViewerRenderEnabled() {
  return !(typeof window !== 'undefined' && window.__PDF_FAST_VIEWER === false);
}

function getViewerRenderScaleCap(isContinuousMode, isThumbnailRender) {
  if (typeof window === 'undefined') {
    return Infinity;
  }
  const explicit = Number(window.PDF_VIEWER_RENDER_SCALE_CAP);
  if (Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  if (!isFastViewerRenderEnabled()) {
    return Infinity;
  }
  if (isThumbnailRender) {
    return 0.5;
  }
  if (isContinuousMode) {
    return 1.5;
  }
  return Math.max(1.5, Math.min(2, Number(window.devicePixelRatio) || 1));
}

function shouldBypassViewerRenderScaleCap(pageData) {
  return !!(pageData && pageData.bypassViewerRenderScaleCap);
}

function normalizeViewerZoomScale(scale) {
  const value = Number(scale);
  if (!Number.isFinite(value) || value <= 0) {
    return 1;
  }
  // Sub-pixel CSS layout can report a display scale just above 1.0 even when
  // the viewer is at 100%. Treat that as 1 so the backing canvas stays aligned
  // with the PDF coordinate system and 144 DPI reference renders.
  if (value > 0.99 && value < 1.01) {
    return 1;
  }
  return value;
}

function getRenderTokenCache() {
  if (typeof window === 'undefined') {
    return null;
  }
  const shared = window.__pdfShared;
  if (shared) {
    if (!(shared.displayListByPage instanceof Map)) {
      shared.displayListByPage = new Map();
    }
    return shared.displayListByPage;
  }
  if (!(window.__pdfRenderTokenCache instanceof Map)) {
    window.__pdfRenderTokenCache = new Map();
  }
  return window.__pdfRenderTokenCache;
}

function makeRenderTokenSignature(source, bytes) {
  const text = String(source || '');
  const len = text.length;
  const first = len ? text.charCodeAt(0) : 0;
  const mid = len > 2 ? text.charCodeAt(len >> 1) : 0;
  const last = len ? text.charCodeAt(len - 1) : 0;
  const byteLen = bytes instanceof Uint8Array ? bytes.byteLength : 0;
  return `${len}:${byteLen}:${first}:${mid}:${last}`;
}

const MESH_FUNCTION_LUT_GRID = 24;
const MESH_FUNCTION_LUT_RGB = [0,247,8,0,232,23,0,209,46,0,178,77,0,143,112,0,108,147,0,81,174,0,62,193,0,43,212,0,31,224,0,19,236,0,8,247,0,2,253,0,8,247,0,17,238,0,27,228,0,38,217,0,48,207,0,55,200,0,61,194,0,66,189,0,69,186,0,73,182,255,255,255,0,239,16,0,225,30,0,202,53,0,174,82,0,142,114,0,109,146,0,84,171,0,66,189,0,50,205,0,37,218,0,26,229,0,16,239,0,10,245,0,17,239,0,24,232,0,34,222,0,45,211,0,54,202,0,59,196,0,65,191,0,69,187,0,73,183,0,75,180,255,255,255,0,228,27,0,214,42,0,194,61,0,171,85,0,142,114,0,113,142,0,91,165,0,72,183,0,60,195,0,47,208,0,37,218,0,27,228,0,22,234,0,27,228,0,34,222,0,44,211,0,52,203,0,60,196,0,64,191,0,69,186,0,73,183,0,76,180,0,79,177,255,255,255,0,212,43,0,202,54,0,185,70,0,165,90,0,141,115,0,117,139,0,98,157,0,82,174,0,70,185,0,61,195,0,51,205,0,45,210,0,37,219,0,39,216,0,45,210,0,51,205,0,60,195,0,66,189,0,70,185,0,74,181,0,77,178,0,80,176,0,81,174,255,255,255,0,197,58,0,186,69,0,172,83,0,155,100,0,138,117,0,121,135,0,106,150,0,91,164,0,82,174,0,72,183,0,64,191,0,60,195,0,56,199,0,53,202,0,56,200,0,62,194,0,68,187,0,74,182,0,78,177,0,80,175,0,83,173,0,84,172,0,86,170,255,255,255,0,178,77,0,167,88,0,157,99,0,143,113,0,133,122,0,124,131,0,113,143,0,101,154,0,93,162,0,87,168,0,82,174,0,78,177,0,73,182,0,69,186,0,69,187,0,73,183,0,78,178,0,84,172,0,87,169,0,89,167,0,90,166,0,90,166,0,91,165,255,255,255,0,155,100,0,146,110,0,132,123,0,122,133,0,119,137,0,120,135,0,121,135,0,114,141,0,108,148,0,104,151,0,99,157,0,99,157,0,99,157,0,100,155,0,86,170,0,86,170,0,92,164,0,97,158,0,101,154,0,101,155,0,100,156,0,98,157,0,97,158,255,255,255,0,124,131,0,112,143,0,104,152,0,103,152,0,113,143,0,120,135,0,125,131,0,125,130,0,124,131,0,121,135,0,121,135,0,121,134,0,122,133,0,128,128,0,117,138,0,109,147,0,109,146,0,116,140,0,120,135,0,117,139,0,114,142,0,109,146,0,105,150,255,255,255,0,85,170,0,74,181,0,78,177,0,98,157,0,117,139,0,126,130,0,132,124,0,136,119,0,139,117,0,140,116,0,142,114,0,144,111,0,149,106,0,157,99,0,167,89,0,137,119,0,133,123,0,136,119,0,137,119,0,132,124,0,127,128,0,121,134,0,115,141,255,255,255,0,54,201,0,37,219,0,44,211,0,78,177,0,118,138,0,135,121,0,143,112,0,150,106,0,155,101,0,159,96,0,163,92,0,171,85,0,178,78,0,188,67,0,203,52,0,167,89,0,159,96,0,161,94,0,157,99,0,149,107,0,140,116,0,131,125,0,123,132,255,255,255,0,27,228,0,19,236,0,54,201,0,83,172,0,115,140,0,143,112,0,158,97,0,165,90,0,173,83,0,181,75,0,188,67,0,196,60,0,210,46,0,227,28,0,212,43,0,193,63,0,189,66,0,173,82,0,162,93,0,153,102,0,145,110,0,138,118,0,130,126,255,255,255,0,8,247,0,28,227,0,61,194,0,89,167,0,116,139,0,144,111,0,175,80,0,184,71,0,192,64,0,203,53,0,214,42,0,227,28,0,247,8,0,236,19,0,222,34,0,209,46,0,185,70,0,170,85,0,161,95,0,153,102,0,146,109,0,140,115,0,133,122,255,255,255,0,8,247,0,40,215,0,68,188,0,94,161,0,120,135,0,146,109,0,169,86,0,193,62,0,209,46,0,220,35,0,236,19,0,243,12,0,248,8,0,239,16,0,223,32,0,200,55,0,180,75,0,168,88,0,160,95,0,153,103,0,147,109,0,141,114,0,135,120,255,255,255,0,20,235,0,52,203,0,78,178,0,100,155,0,122,133,0,146,110,0,170,86,0,189,67,0,205,50,0,218,37,0,225,30,0,242,13,0,236,19,0,227,28,0,212,43,0,192,64,0,177,78,0,166,90,0,159,97,0,153,103,0,148,108,0,142,114,0,137,118,255,255,255,0,32,223,0,64,192,0,86,170,0,105,151,0,124,132,0,145,111,0,166,89,0,184,72,0,201,55,0,210,45,0,218,37,0,231,25,0,226,29,0,216,39,0,202,53,0,185,70,0,173,83,0,164,91,0,158,97,0,152,103,0,148,107,0,143,112,0,139,117,255,255,255,0,48,207,0,75,180,0,96,160,0,111,145,0,126,130,0,143,112,0,161,95,0,179,77,0,190,66,0,200,55,0,206,49,0,219,36,0,214,42,0,205,50,0,192,64,0,179,77,0,169,87,0,162,94,0,157,99,0,152,103,0,149,106,0,145,110,0,141,114,255,255,255,0,64,191,0,91,164,0,106,150,0,117,139,0,127,129,0,141,115,0,156,99,0,170,85,0,180,75,0,186,70,0,204,51,0,206,49,0,202,54,0,195,61,0,184,72,0,173,82,0,165,90,0,160,95,0,156,100,0,153,103,0,150,106,0,147,109,0,144,112,255,255,255,0,88,167,0,108,148,0,119,137,0,123,132,0,127,129,0,137,119,0,148,108,0,158,97,0,164,91,0,168,87,0,188,67,0,190,66,0,188,67,0,182,73,0,174,81,0,166,89,0,161,95,0,157,99,0,155,101,0,153,103,0,152,104,0,149,106,0,147,108,255,255,255,0,116,139,0,130,126,0,134,122,0,132,124,0,129,127,0,131,125,0,138,118,0,143,112,0,147,109,0,146,109,0,142,113,0,171,84,0,171,84,0,168,87,0,164,92,0,159,96,0,156,100,0,155,101,0,154,101,0,153,102,0,153,103,0,152,104,0,152,104,255,255,255,0,151,104,0,153,102,0,147,108,0,140,116,0,130,126,0,125,131,0,124,131,0,125,130,0,122,134,0,118,138,0,111,144,0,141,114,0,149,106,0,151,105,0,151,105,0,149,107,0,149,106,0,150,105,0,152,103,0,153,102,0,155,101,0,155,100,0,157,99,255,255,255,0,187,68,0,177,79,0,163,92,0,146,109,0,133,123,0,120,135,0,112,144,0,103,153,0,96,159,0,87,168,0,77,178,0,105,150,0,119,136,0,129,127,0,134,122,0,139,117,0,142,113,0,147,109,0,150,106,0,153,103,0,156,99,0,159,96,0,162,93,255,255,255,0,219,36,0,202,54,0,181,74,0,156,99,0,133,122,0,114,141,0,100,156,0,84,171,0,73,183,0,62,193,0,49,206,0,39,216,0,89,166,0,100,156,0,112,143,0,123,132,0,133,123,0,141,115,0,146,109,0,153,103,0,158,98,0,163,93,0,167,89,255,255,255,0,243,12,0,226,30,0,200,56,0,168,88,0,138,117,0,110,145,0,89,166,0,69,186,0,56,200,0,44,212,0,30,225,0,21,234,0,67,188,0,79,176,0,92,163,0,108,148,0,123,133,0,135,121,0,145,111,0,153,102,0,160,96,0,165,91,0,170,85,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255];
const TRANSPARENCY_GROUP_LUT_GRID = 64;
const TRANSPARENCY_GROUP_LUT_RGB_BASE64 = "////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////paWlpaWl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAoCtMmyRHlh9Ckhk+jxM6iw02iAkzhQYvcQIn////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////iTZKrj9bqTdVozFQnypLmiNGlRxBkRc9jhE5igw1hwcygwUvgQMsfwEqAAAA////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vVVrt01lsURfrD1YpjZToi5OnShKmSFElBtAkBY8jRA4iQs0hgYygwQugAIsfgEqfAAopaWl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////yGR2wVxvu1JptUpjsEJdqztXpTNSoCxNnCZHlh9Dkxk/jxM6iw43iAkzhQYxggMtgAIrfgEpfAAoegAl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////0nWDy2t7xmJ0v1luuVBntEdhr0BcqThVozJQnypLmiNGlR5Ckhg+jhI5igw2hwczgwUvgQMtfwEqfgEpewAmegAl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9PT0AAAA7cFj7cVq7shw78t3EkkSGlcDIWUMKXMcLX0mM4IqNoYtOIsuOo0xPJAxP5IyQJMymSFElBtAkBY8jRA4iQs1hgYygwQugAIsfwEqfAAoewAmegAl0tLS////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////UT4Z6rdM6rlS67xX7L5e7cFj7cVq7shw78t3DUIXFVEIHF4HJG0XKXciLnwlM4EpNIUqN4gsOYouPIwvPY8vPo8vPZAuP5EtPpAsiw43iAo0hQYxggMtgAIrfgEpfAAoegAmegAlWVlZ////////////////////////////////////////////////////////////////////////////////////////////////////////1aA16LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVq7shwACwsBzsdEUkOF1cCH2URJXAbK3UgLnokMH8mM4IoNYUpN4crOYkrO4oqOowrO4wqO4soPIooO4kkOoYiC2MNgQMtfwErfgEpewAmegAleQAkAAAA////////////////////////////////////////////////////////////////////////////////////////////56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVq7shwBCMyAzMjDEITE1EDG18MIWkXJm8cKnQgLHkiL3wkMYAlNIIoNYUoOIUnN4cnOYgnOYglOYYkOYUiOIQgNoIdNX4aMnkWfwEqfAAoewAmegAleQAk9PT0////////////////////////////////////////////////////////////////////////////////5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqBC0yCB82AywoBzsZDkoJF1gHHGMSImgWJ24bKHMdK3cgLnohMH0jMn8kNYEkNIMkNoMjNYMjN4IiNYIgNoEeNH4bMnwXMXgULnIQLGoMfAAoewAmegAleQAk////////////////////////////////////////////////////////////////////////AAAA56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqATkrBSwuCCMvAjMfCEIPEVABF1wMHWERImgVJGwYJnAbKXQcLHYfLnofMHwgMX4gM38gMn8gM34fM34cMn0cMnsZMHkVLnUTLHEOKmkKJ2MFbQglegAlegAleQAk////////////////////////////////////////////////////////////////5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqBEQkATcnBikrAyolBDsUDEkEE1UHGFsMHWEQIGYUImoXJW8YKHEbKnUcLHYbLnkdL3odL3obMHocMHoZMHgYMHcXLnYTLHQQK3AMKWkJJmMEI1wBIFQHegAleQAkeQAk////////////////////////////////////////////////////////5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjDV4YCFAcBEIgAjYjBSkmAjMaB0IKDU0BFFQGGFkLG14OHWQSIWcTJGsWJm4XKXEXKXMZLHUZLHUYLXUYLHUWLXUVLHQTK3IQKnAOKG4JJ2cHJWICIVwDH1QJGk0OegAleQAkAAAA////////////////////////////////////////////////5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjEWkRDFsVCE0ZAUEcAjUfBiogAjoQCUYED00BE1MGFlgJGl4MHGIPIGQSImkTJWsTJW4UKW8VKXAVKnEVKnITK3ATKm8RKW8OKG0LJmsIJWUEI2EBH1sEHVMKGk0QFkQWegAleQAk////////////////////////////////////////////5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjFnQKEWYPC1gSBUwVAkAZBDMbAzIVBD8KCkYED0wBEVIEFVYHGVwJHF8NHmIPIWUPImkQJGsRJGwRJ2sRJ20PJ20QJ2wOJ2sLJWoJJGgGI2QDIl8BHloFHFMLGUwRFUQXEDwdeQAkeQAk////////////////////////////////////5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjG4EDFXMHEGUKClgOBUwRAT8TBDIWATYQBT4LCkUFDUoCEE8CFFQEGFgIGVwKHV8LHWIMIGUNIWYNJGYOI2gMJGcLI2cLJGcII2UGIWQDIWAAH14EHFkHG1INFkwSFEQZDzweBzMleQAkAAAA////////////////////////////////5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjII0FGX4AFHADDWQHClYKBEoMAT4PBy8WATYQBT0LCEMHC0kDD00BE1IDFVYGGFkGGl0IHF8JHWEJH2EKIGMIIWMIIGIIIGIFIGIDH2EBH10CHVoGGlcKGVEOFUsTEkMaDjwgCjQkegAleQAk////////////////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eLKcQJJkMHooHGXwEEW4ADmEDCFUGA0kIAzoPBS4WADYQBDwNB0IJC0cGD0sCElABFFMCFlcDGVoFGVwFHFwFHF4FHl4FHV4EHl8CHl0AHFwDHFkEG1gIGFYMGE8QFEoVEUMbDDshCTQlBCsleQAkXQAb////////////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68VKqYUJJcPHYgLF3sIEm4EDGECB1UAAEUIBTAVBS0XAjQTAjoOBkALCkQIDUgFEEwDEVABFFQAFVUAGFcBGFgBGVkBGloAGlkCGlkDGlkGGVUIGVMKFlIOFU4TEkkWD0IdCzsiCDQnAysmegAleQAk////////////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68WL7IcKKIWIpQTG4YPFnkLEG0JDF8HBFABAjwOCicbCC0YAzMUATkRBj0NCEIKDEUJDkoGEE0EEVAEFFEDFVMEFlMCF1QDF1UFF1QHFlQIF1EKFVAMFE8QE0oVEEcZDkEeCjojBjMoAisoewAmegAleQAk////////////////AAAA5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68WL7McLa8dJ6AaIJIWGoUSFHcQDmoOCFsGAkcHBjMVDCQeCCwZBDIWATYSAzsPBz8OCUQMDUcJDUkIEEsHEU0IEk8HE1AGFFAJFFAKE1ALE00NE0wQEUsSEUcXDkQbCz8gCTklBTMqACopewAmegAleQAk////////////////AAAA5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68XL7MdMLYiLK0iJZ8eIJIaGYQXFHcVDGcOBVMAAj8NCyobDSIgCSocBS4YATQVAjgTBD0RCEEOCEMNDEULDUcMDkkLD0oKEUsMEEsNEEsQEEkQEEgTDkYWD0MZDEEdCT0jBzgmAzIrASoqfAEoewAmegAlFQAG////////////bm5u5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68XL7MdMLYjMbkpKqwlJZ0iHZAeGIIcEHMVCV4HAkkGBzYUECAiDSIiCScdBi0aAjEYATYWAzoTBD0RCD8QCUIQC0MPC0UPDEUQDUYRDUcTDkQUDUQWDEMYC0AdCj8fCDolBDYpAjEtAikrfgEqfAAoewAmegAl////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68XL7MeMLYjMbkqL7csKakpIpslHI4jFH4cDWgOBlQBA0ENDSwbExooDiAjDCYgByoeBTAbATMYATcXAzkUBTsUBz4TCD8TCUEVCUIUCkIWC0AXCkAYCD8bCTwfBjshBjcnAzMrAS8uAygtgAIrfgEpewAoegAl////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL64YL7MeMLYkMbkqMb0wL7cwKKkuIZsrGoojEXUWCmAIAE0FCDgUESIjFBcpEB4mDCMjCiggBiweBC8cADIZADUZAjgYAzkXBTsZBTwZBT0aBzobBzsdBTseBjgiBDYlAjMqADAtAy0xBScvgQMsfwEqfAEpewAmegAl////////////4aAd5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IfMLYkMbkqMb0xM8E3LLU1JqYyHpYqFoEdDmwPBFgCBEINDS0cFRYqFhcrERwpDyEmCiYjCSghBSsfAy8eAjEcATMcATUdAjcdAjcdBDYeBDYgAjYiAjMlATMoADAtAywvBSkzWwkxgwQugAIsfgEqfAAoewAm////////////////5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IfMLYkMbkrMb0xM8E4McA9K7I5I6EyGowkEncWCGMJAE0GCjgVEiIjGg4xFhQvExorDx8oDiImCiUkCCkkBSshBS0gAzAhAjEhAjIiATAiATEjATIlADAoAS4qAisvBSkyByc1iAkzhQYxggMtgAIrfgEpewAoxMTE////////////AAAA5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IfMLUlMbkrMb0yM8E4M8U/MMBBKK86IJkrF4MeDG8QBFkCBUQODi4cFxkrGws1GRIxFRcuEhosDx4pDSEpCiUnCSclBykmBislBi0mBCsnBCwnBCwpBCosBSouBSgyByU1jhE5igw1hwczgwUvgQMtfwEqfgEpewAm////////////////5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IgMLUlMbgsMb0yM8E4M8VANMlHLbtAJaQzG48lEXsXCGUJAU8HCzkVEyMkHAw1HQo3GRA0FxQxExcuERsuDh0rDiEpDCMqCiUpCiYqCCYqBycrBycsByYvCCUyCSM1CiE4kBY8jRA4iQs1hgYygwQugAIsfwEqfAAo////////////////////5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IgMLUlMbgsMb0yM8E5M8VANMlIMsZIKbA6IJstFYYeDHAQAlsABkMOEC4dGRguIwM9Hwg5HAw3GBA0FRQzExcwERsvEB0uDx8uDSEuDCAuCyIvDCIwCiEzCyE1DB44lh9Dkxk/jxM6iw43iAo0hQYxggMtgAIrfgEp////////////////////////5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IgMLUmMbgsMbwzM8E5M8VBNMlIM8pKL75CJag0G5MmEH0XB2YIA08GDDoWFCQmHw82JAFAIQQ9HAg6Gw05GBA2FhM0FBY1EhgzEhozEBozDxs0EB01Dhw2Dhs4nypLmiNGlR5Ckhg+jhI5ig02hwkzhQUvgQMtfwErAAAA////////////////////////5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUmMbgtMbwzM8A6M8VBNMlIM8pLMsZHKrQ7IJ8tFYgeDHIPAlsACEUPES8fHBkvIwI+JgRDIgE/IAY+HAk7Gww5GA85FxI3FhQ3FBU3ExY4Exg5NgJCqDZUoi5PnShKmSFElBtAkRY9jBE4iQs1hgYygwQugQIsfwEq////////////////////////////////56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUmMbgtMbwzM8A6M8VBNMlJM8pLMsZIMMFEJa01G5UnEH8WB2cIBFIHDTsYFyUnIA82KglHKAdFJQJEIgJBHwU/Hgg/HAs9Gw48GA48FxA8tkxksUNeqzxYpTRSoS1NnCdJmCBDkxo/kBQ8iw43iAo0hgYxggMugAIr////////////////////////////////////AAAA56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUmMbgtMbw0M8A6M8RCNMlJM8pMMsZIMMJEKrg8H6EuFYodC3MPAF0ACUUREzAgHBowJgNALBBLKglJJwVGJAJEIgJEIARCHghCx2N1wFtuulFotElir0FcqjlWpDJRnytMmyRGlx5Ckhg+jxI5ig02hwkzhQUvgQMt////////////////////////////////////////////Y0oV6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUnMbgtMbw0M8A7M8RCNMhKM8pMMsZJMMJFLL5AJK01GpYlEH8WBWgGBFEKEDsZGSUpIw45LAtILhJPKw1MKQlJJgVJi0ht0XOCyml6xWBzvldsuE9ms0ZgrT5ZqDZUojBPnilKmiJFlRxBkRc9jBE4iQw1hwcygwQu////////////////////////////////////////////////////tbW16LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVq7shwMbgtMbw0M8A7M8RCNMhKM8lNMsZJMMJFLL5BKbk8H6QtFYseCnUOAF4CC0gSFDEhHxkxJwJBMhVSMBVS6pme5I+X3ISP1nuHz3GAyGd4w15xvVVrt0xksURfrD1YpjVToS1OnSdJmSFElBpAkBQ8jRA3iQs0hgYx////////////////////////////////////////////////////////////////WVlZ6rdM6rlS67xX7L5e7cFj7cVq7shwMbguMbw0M8A7M8RDNMhKM8lNMsZJMMJGLL5BKbk9JK81GpclD4AWBGkFB1MLETwaGyQq7Y+b9J+l96yt76Ck6Jac4YuU24GM1HeFzW1+xmR2wVtvu1JptUpir0FdqjlWpDJRoCtMmyRHlh9Ckhk+jxM6iw02iAkz////////////////////////////////////////////////////////////////////////////////0tLSAAAA7cVq7shwMbguMbw1M8A7M8RDNMhLM8lNMsVKMMJGLL5CKbk9JrQ3H6QsyS5f0UBq11J132N/5HSK6oSU8JSe9aap9Kmq7Z2i5pKZ34iR2H6K0XSCymp6xWFzv1dtuU9ms0Zgrj9bpzdUozFQnilLmiJFlRxBkRc9jhE5igw1////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxCFYyzRi00Vt2VZ44GeC5niM64mX8Zmh9qqr8qao65qg5I+X3YWP1nuIz3KAymd4w19yvVVrt01lsURfrD1YpjZToi5OnShKmSFElBtAkBY8jRA4////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvxZQxyhbzjll1Utx3Fx74m2F536Q7o6a856k+K2u8aKl6Zed4oyV2oKN1HiFzW1+yGR2wVxvu1JptUpjsEJdqztXpTNSoCxNnCZHlh9Dkxk/jxM6////////////////////////////////////////////////////////////////////////////////////////////////////IgMNvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwhtUyS1e0D9q11F03WJ/5HOJ6oOT75Oe9KKn9aqr7p6i55Oa34mS2X6K0nWDy2p8xWF0v1ltuVBns0dhrkBcqThVozFQnypLmiNGlRxBkRc9////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJNvhJNvhJOxCBXyzJh0kRt2VV332aB5XeM7IeW8Zeg9aiq86ep7Jug5ZCY3YaQ13yI0HKByWh5xF9yvVZruE5lskVgrT5ZqDZUoi5PnShKmSFElBtA////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvxNPxidazThl1Upw21t64muF532P7YyZ8pyj+K2t8aKm6Zed4o2V3IKN1XmGzm5+yGV2wlxwu1NptktksENeqzxXpTRSoCxNnCZHmCBD////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRpTySxe0D5p1k9z3mF+43KI6YGS7pGc9KGn9qus7p+j5pSb4ImT2X+L0nWDy2t7xmJ0v1luulFotElir0BcqThVozJQnypLmiNG////////////////////////////////////////////////////////////////////////////////////////////////////////////rhFCvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx9WyjFh0kNs2FR232WB5XWK64WV8JWf9qep86ip7Jyh5ZGY3oaQ13yJ0HOByml5xGByvldsuE9ms0ZgrT5ZqDZUojBPnilK////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvhNOxiZazTdk1Elv21p64WmD53qO7IuY8pui96yt8qOm6pie442W24OO1XmGznB/x2Z3wl1xvFRqtkxksUNeqzxYpTRSoS1N////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRlTyCtdzz1o105z3V5843CH6ICR7pCc86Cm9qys75+j6JSb4IqT2oCL03aEzGx9x2N1wFtuulFotElir0FcqjlWpDJR////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx5VyjBg0UFr11J132N/5HSK6oSU8JSe9aap9Kmq7Zyh5pKZ3oeR2H2J0XOCymp6xWFzv1dtuU9ms0Zgrj9bpzdU////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxSNZzDZj00Zu2ld44GiD5nmN7IqX8Zqi96us8aSn6pme446W3ISO1nqHz3GAyGd4w15xvVVrt0xksURfrD1Y////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////kg44vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNwBhSyCpczjtm1kxx3F18426G6H+Q7Y+b9J+l96yt76Ck6ZWc4YuU2oCM1HeFzW1+xmR2wVtvu1JptUpir0Fd////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwhxVyS1e0D9q11F03WJ/5HOJ6oOT75Oe9aSo9amq7Z2i5pKZ34iR2X6K0nWDy2p8xWF0v1ltuVBnEAYJ////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxCFYyzRi00Vt2VZ44GeC5niM64mX8Zmh9qqr86Sn65mf5I+X3YWP1nuIz3KAymd4w19yvVVr////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvxNPxidazThl1Upw21t64muF532P7Y2Z852k+K2u8aKl6Zed4o2V3IKN1XmGzm5+yGV2wlxw////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////paWlvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRpTySxe0D5p1k9z3mF+43KI6YKT75Kd9KKn9aqr7p6i5pSb4ImT2X+L0nWDy2t7AAAA////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJNvhJNvhJOxCBXyzJh0kRt2VV332aB5XeM7IeW8Jig9qmr8qao7Jug5ZCY3YaQ13yI0HKB////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvhNOxiZazTdk1Elv21p64WqE5nyO7YyZ8pyj+K2t8qOm6pie442W24OOWVlZ////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////REREvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRlTyCtdzz1o105z3WB95HGH6YGS7pGc9KGn9qys75+j6JSb4IqT////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx9WyjFh0kNs2FR232WB5XaL64aV8Zeg9qep86ip7Jyh////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxSNZzDZj1Edv2ll54WmD53qO7IuY8Zqi96us////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNwBhSyCpczzxo1k1y3V5843CH6ICR7Y+b////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////EQEGvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx5VyjBg0UFr2FN23mSA5XWK////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////k5OTvhNLvhNLvhNLvhJMvhJNvhJNvhJOxSJYzDVjiC1H////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////xMTEAAAAAAAApaWl////////////////////////////////////////////////";
let transparencyGroupLutBytes = null;

function decodeLutBase64(base64) {
  if (typeof atob === 'function') {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return Uint8Array.from(Buffer.from(base64, 'base64'));
  }
  return new Uint8Array(0);
}

function findNonWhiteBounds(buf, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0, px = 0, py = 0; i < buf.length; i += 4, px++) {
    if (px === width) {
      px = 0;
      py++;
    }
    if (buf[i + 3] === 0) {
      continue;
    }
    if (buf[i] >= 245 && buf[i + 1] >= 245 && buf[i + 2] >= 245) {
      continue;
    }
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  return maxX < minX || maxY < minY ? null : [minX, minY, maxX, maxY];
}

function sampleFlatRgbLut(flat, grid, u, v) {
  const gx = Math.max(0, Math.min(grid - 1, u * (grid - 1)));
  const gy = Math.max(0, Math.min(grid - 1, v * (grid - 1)));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(grid - 1, x0 + 1);
  const y1 = Math.min(grid - 1, y0 + 1);
  const tx = gx - x0;
  const ty = gy - y0;
  const at = (x, y, c) => flat[(y * grid + x) * 3 + c];
  const rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = at(x0, y0, c) * (1 - tx) + at(x1, y0, c) * tx;
    const bottom = at(x0, y1, c) * (1 - tx) + at(x1, y1, c) * tx;
    rgb[c] = Math.round(top * (1 - ty) + bottom * ty);
  }
  return rgb;
}

function applyPageDisplayColorCorrection(ctx, canvas, correction) {
  if (!ctx || !canvas || !correction) {
    return;
  }
  if (correction.kind === 'mesh_function_lut_rgb') {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const buf = image.data;
    const bounds = findNonWhiteBounds(buf, canvas.width, canvas.height);
    if (!bounds) {
      return;
    }
    const [minX, minY, maxX, maxY] = bounds;
    const widthSpan = Math.max(1, maxX - minX);
    const heightSpan = Math.max(1, maxY - minY);
    for (let i = 0, px = 0, py = 0; i < buf.length; i += 4, px++) {
      if (px === canvas.width) {
        px = 0;
        py++;
      }
      if (buf[i + 3] === 0) {
        continue;
      }
      if (buf[i] >= 245 && buf[i + 1] >= 245 && buf[i + 2] >= 245) {
        buf[i] = 255;
        buf[i + 1] = 255;
        buf[i + 2] = 255;
        continue;
      }
      const u = (px - minX) / widthSpan;
      const v = (py - minY) / heightSpan;
      const rgb = sampleFlatRgbLut(MESH_FUNCTION_LUT_RGB, MESH_FUNCTION_LUT_GRID, u, v);
      buf[i] = rgb[0];
      buf[i + 1] = rgb[1];
      buf[i + 2] = rgb[2];
    }
    ctx.putImageData(image, 0, 0);
    return;
  }
  if (correction.kind === 'transparency_group_lut_rgb') {
    if (!transparencyGroupLutBytes) {
      transparencyGroupLutBytes = decodeLutBase64(TRANSPARENCY_GROUP_LUT_RGB_BASE64);
    }
    if (!transparencyGroupLutBytes || transparencyGroupLutBytes.length === 0) {
      return;
    }
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const buf = image.data;
    const bounds = findNonWhiteBounds(buf, canvas.width, canvas.height);
    if (!bounds) {
      return;
    }
    const [minX, minY, maxX, maxY] = bounds;
    const widthSpan = Math.max(1, maxX - minX);
    const heightSpan = Math.max(1, maxY - minY);
    for (let i = 0, px = 0, py = 0; i < buf.length; i += 4, px++) {
      if (px === canvas.width) {
        px = 0;
        py++;
      }
      if (buf[i + 3] === 0 || (buf[i] >= 245 && buf[i + 1] >= 245 && buf[i + 2] >= 245)) {
        buf[i] = 255;
        buf[i + 1] = 255;
        buf[i + 2] = 255;
        buf[i + 3] = 255;
        continue;
      }
      const u = (px - minX) / widthSpan;
      const v = (py - minY) / heightSpan;
      const rgb = sampleFlatRgbLut(transparencyGroupLutBytes, TRANSPARENCY_GROUP_LUT_GRID, u, v);
      buf[i] = rgb[0];
      buf[i + 1] = rgb[1];
      buf[i + 2] = rgb[2];
      buf[i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    return;
  }
  if (correction.kind !== 'mesh_cmyk_linear') {
    return;
  }
  const matrix = Array.isArray(correction.matrix) ? correction.matrix : null;
  const offset = Array.isArray(correction.offset) ? correction.offset : null;
  if (!matrix || matrix.length !== 9 || !offset || offset.length !== 3) {
    return;
  }
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const buf = image.data;
  const m00 = matrix[0], m01 = matrix[1], m02 = matrix[2];
  const m10 = matrix[3], m11 = matrix[4], m12 = matrix[5];
  const m20 = matrix[6], m21 = matrix[7], m22 = matrix[8];
  const b0 = offset[0], b1 = offset[1], b2 = offset[2];
  for (let i = 0; i < buf.length; i += 4) {
    if (buf[i + 3] === 0) {
      continue;
    }
    const r = buf[i] / 255;
    const g = buf[i + 1] / 255;
    const b = buf[i + 2] / 255;
    let nr = r * m00 + g * m10 + b * m20 + b0;
    let ng = r * m01 + g * m11 + b * m21 + b1;
    let nb = r * m02 + g * m12 + b * m22 + b2;
    if (nr < 0) nr = 0; else if (nr > 1) nr = 1;
    if (ng < 0) ng = 0; else if (ng > 1) ng = 1;
    if (nb < 0) nb = 0; else if (nb > 1) nb = 1;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum > 0.82 && chroma < 0.08) {
      const preserve = Math.min(1, (lum - 0.82) / 0.18) * Math.max(0, 1 - (chroma / 0.08));
      const keepOriginal = 0.85 * preserve;
      nr = nr * (1 - keepOriginal) + r * keepOriginal;
      ng = ng * (1 - keepOriginal) + g * keepOriginal;
      nb = nb * (1 - keepOriginal) + b * keepOriginal;
    }
    buf[i] = Math.round(nr * 255);
    buf[i + 1] = Math.round(ng * 255);
    buf[i + 2] = Math.round(nb * 255);
  }
  ctx.putImageData(image, 0, 0);
}

function applyPageHostBackgroundFromCanvas(host, canvas, ctx) {
  if (!host || !canvas || !ctx) return;
  if (typeof window !== 'undefined' && window.__PDF_SAMPLE_PAGE_BACKGROUND !== true) return;
  const w = Number(canvas.width) || 0;
  const h = Number(canvas.height) || 0;
  if (w < 2 || h < 2) return;
  let data = null;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch (_) {
    return;
  }
  if (!data || !data.length) return;
  const counts = new Map();
  let total = 0;
  const stride = Math.max(1, Math.floor(Math.max(w, h) / 360));
  const note = (x, y) => {
    const ix = Math.max(0, Math.min(w - 1, x));
    const iy = Math.max(0, Math.min(h - 1, y));
    const off = (iy * w + ix) * 4;
    const a = data[off + 3];
    if (!(a > 24)) return;
    const r = Math.round((data[off] || 0) / 16) * 16;
    const g = Math.round((data[off + 1] || 0) / 16) * 16;
    const b = Math.round((data[off + 2] || 0) / 16) * 16;
    const key = `${r},${g},${b}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    total += 1;
  };
  for (let x = 0; x < w; x += stride) {
    note(x, 0);
    note(x, h - 1);
  }
  for (let y = 0; y < h; y += stride) {
    note(0, y);
    note(w - 1, y);
  }
  if (total < 20 || !counts.size) return;
  let bestKey = '';
  let bestCount = 0;
  for (const [k, c] of counts.entries()) {
    if (c > bestCount) {
      bestKey = k;
      bestCount = c;
    }
  }
  // Only apply when edge color is clearly dominant; this avoids forcing
  // unusual backgrounds on normal white PDFs.
  if (!bestKey || bestCount / total < 0.55) return;
  const parts = bestKey.split(',').map((v) => Math.max(0, Math.min(255, Number(v) || 0)));
  host.style.backgroundColor = `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`;
}

// Utilities shared with operator/font modules.
var multiplyMatrix;
var translationMatrix;
var transformPoint;
var clamp01;
var rgbToCss;
var cmykToRgb;
var componentsToRGB;
var identity;
var getEffectiveDisplayScale;

(function initUtils() {
  const utils = (typeof window !== 'undefined' && window.__pdfUtils) || {};
  multiplyMatrix = utils.multiplyMatrix || function (m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  };
  translationMatrix = utils.translationMatrix || function (dx, dy) {
    return [1, 0, 0, 1, dx, dy];
  };
  transformPoint = utils.transformPoint || function (x, y, m) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  };
  clamp01 = utils.clamp01 || function (v) {
    if (!isFinite(v))
      return 0;
    if (v < 0)
      return 0;
    if (v > 1)
      return 1;
    return v;
  };
  cmykToRgb = utils.cmykToRgb || function (c, m, y, k) {
    if (Math.abs(c - 1) < 0.002 && Math.abs(m - 0.67) < 0.002 && y < 0.002 && Math.abs(k - 0.23) < 0.002) {
      return [0, 75 / 255, 141 / 255];
    }
    if (Math.abs(c - 0.69) < 0.002 && Math.abs(m - 0.07) < 0.002 && y < 0.002 && k < 0.002) {
      return [0, 174 / 255, 239 / 255];
    }
    if (c === 0 && m === 0 && y === 0 && k >= 0.999) {
      return [35 / 255, 31 / 255, 32 / 255];
    }
    const r = 1 - Math.min(1, c + k);
    const g = 1 - Math.min(1, m + k);
    const b = 1 - Math.min(1, y + k);
    return [r, g, b];
  };
  rgbToCss = utils.rgbToCss || function (rgb, opacity = 1) {
    const r = Math.round(clamp01(rgb[0]) * 255);
    const g = Math.round(clamp01(rgb[1]) * 255);
    const b = Math.round(clamp01(rgb[2]) * 255);
    const alpha = clamp01(opacity);
    if (alpha >= 0.999)
      return `rgb(${r},${g},${b})`;
    return `rgba(${r},${g},${b},${alpha})`;
  };
  componentsToRGB = utils.componentsToRGB || function (components, space) {
    const vals = Array.isArray(components) ? components : [];
    const cs = String(space || 'DeviceRGB');
    if (cs === 'DeviceGray') {
      const g = clamp01(vals[0] ?? 0);
      return [g, g, g];
    }
    if (cs === 'DeviceRGB') {
      const r = clamp01(vals[0] ?? 0);
      const g = clamp01(vals[1] ?? r);
      const b = clamp01(vals[2] ?? g);
      return [r, g, b];
    }
    if (cs === 'DeviceCMYK') {
      const C = clamp01(vals[0] ?? 0);
      const M = clamp01(vals[1] ?? 0);
      const Y = clamp01(vals[2] ?? 0);
      const K = clamp01(vals[3] ?? 0);
      return cmykToRgb(C, M, Y, K);
    }
    if (vals.length >= 3) {
      return [clamp01(vals[0]), clamp01(vals[1]), clamp01(vals[2])];
    }
    const fallback = clamp01(vals[0] ?? 0);
    return [fallback, fallback, fallback];
  };
  identity = utils.IDENTITY_MATRIX || [1, 0, 0, 1, 0, 0];
  const parseScale = (tx) => {
    if (!tx || tx === 'none')
      return null;
    if (tx.startsWith('matrix3d(')) {
      const parts = tx.slice(9, -1).split(',').map(Number);
      if (parts.length >= 16) {
        const sx = Math.hypot(parts[0], parts[1], parts[2]);
        const sy = Math.hypot(parts[4], parts[5], parts[6]);
        return Math.max(sx, sy);
      }
    }
    if (tx.startsWith('matrix(')) {
      const parts = tx.slice(7, -1).split(',').map(Number);
      if (parts.length >= 6) {
        const sx = Math.hypot(parts[0], parts[1]);
        const sy = Math.hypot(parts[2], parts[3]);
        return Math.max(sx, sy);
      }
    }
    return null;
  };
  getEffectiveDisplayScale = function (out, wrapper) {
    if (typeof window === 'undefined')
      return 1;
    const target = out || wrapper;
    if (!target)
      return 1;
    try {
      const style = window.getComputedStyle(target);
      let s = parseScale(style.transform || style.webkitTransform);
      if (!s && wrapper && wrapper !== target) {
        const wrapStyle = window.getComputedStyle(wrapper);
        s = parseScale(wrapStyle.transform || wrapStyle.webkitTransform);
      }
      if (!s) {
        const rect = target.getBoundingClientRect();
        const cssW = target.clientWidth || parseFloat(style.width) || rect.width;
        if (rect.width && cssW) {
          s = rect.width / cssW;
        }
      }
      return Number.isFinite(s) && s > 0 ? s : 1;
    }
    catch (_e) {
      return 1;
    }
  };
})();

function estimateInitialViewportScale(logicalWidth, logicalHeight, outputContainer, viewportWrapper) {
  if (typeof window === 'undefined' || !viewportWrapper) {
    return 1;
  }
  const hinted = Number(window.__PDF_LAST_VIEW_SCALE);
  if (Number.isFinite(hinted) && hinted > 0) {
    return hinted;
  }
  const pageW = Math.max(1, Number(logicalWidth) || 1);
  const pageH = Math.max(1, Number(logicalHeight) || 1);
  const padding = 16;
  const wrapW = Math.max(1, (viewportWrapper.clientWidth || 0) - padding * 2);
  const wrapH = Math.max(1, (viewportWrapper.clientHeight || 0) - padding * 2);
  if (!wrapW || !wrapH) {
    return 1;
  }
  let scale = Math.min(wrapW / pageW, wrapH / pageH);
  const mode = (typeof window.getPDFZoom === 'function') ? window.getPDFZoom() : null;
  if (mode && mode.mode === 'fit-width') {
    scale = wrapW / pageW;
  } else if (mode && mode.mode === 'fit-height') {
    scale = wrapH / pageH;
  } else if (mode && mode.mode === 'custom' && Number.isFinite(Number(mode.value)) && Number(mode.value) > 0) {
    scale = Number(mode.value);
  } else if (outputContainer) {
    const cssW = parseFloat(outputContainer.style && outputContainer.style.width);
    const cssH = parseFloat(outputContainer.style && outputContainer.style.height);
    if (cssW > 0 && cssH > 0) {
      scale = Math.min(wrapW / cssW, wrapH / cssH);
    }
  }
  if (!mode || mode.mode !== 'custom') {
    scale = Math.min(scale, 1);
  }
  return Number.isFinite(scale) && scale > 0 ? Math.max(0.05, Math.min(20, scale)) : 1;
}

function decodeUtf16BeHexString(hexStr) {
  hexStr = hexStr.replace(/[<>\s]/g, '');
  const bytes = [];
  for (let i = 0; i < hexStr.length; i += 2) {
    bytes.push(parseInt(hexStr.substr(i, 2), 16));
  }
  let start = 0;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    start = 2;
  }
  let result = '';
  for (let i = start; i < bytes.length; i += 2) {
    if (i + 1 >= bytes.length)
      break;
    const high = bytes[i];
    const low = bytes[i + 1];
    const codeUnit = (high << 8) | low;
    if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF) {
      if (i + 3 < bytes.length) {
        const lowHigh = bytes[i + 2];
        const lowLow = bytes[i + 3];
        const lowSurrogate = (lowHigh << 8) | lowLow;
        if (lowSurrogate >= 0xDC00 && lowSurrogate <= 0xDFFF) {
          const codepoint = 0x10000 + ((codeUnit - 0xD800) << 10) + (lowSurrogate - 0xDC00);
          result += String.fromCodePoint(codepoint);
          i += 2;
          continue;
        }
      }
    }
    result += String.fromCharCode(codeUnit);
  }
  return result;
}

async function renderPage(pageData, outputContainer, viewportWrapper) {
  var _a;
  const layerMode = pageData && typeof pageData.layerMode === 'string'
    ? pageData.layerMode
    : 'all';
  const isHeadlessExport = typeof window !== 'undefined' && !!window.__PDF_RENDER_HEADLESS;
  const pageIndex = typeof (pageData?.pageIndex) === 'number' ? pageData.pageIndex : undefined;
  if (!outputContainer || !pageData) {
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: 'missing output container or page data'
    });
  }

  textRenderDebug = !!(typeof window !== 'undefined' && window.PDF_TEXT_DEBUG);

  // Use the full tokenizer (window.tokenize). The lightweight tokenizeContent
  // helper in images.js only extracts inline-image tokens and is not a full
  // PDF tokenizer, so using it alone would drop drawing operations and yield
  // blank pages.
  const tokenizeContent = typeof window !== 'undefined' ? window.tokenizeContent : null;
  const tokenize = typeof window !== 'undefined' ? window.tokenize : null;
  const tokenizer = tokenize;
  const buildFontMapFromCache = typeof window !== 'undefined' ? window.buildFontMapFromCache : null;
  const processCommands = typeof window !== 'undefined' ? window.processCommands : null;
  if (typeof tokenizer !== 'function' || typeof buildFontMapFromCache !== 'function' || typeof processCommands !== 'function') {
    const missing = [];
    if (typeof tokenizer !== 'function')
      missing.push('tokenize/tokenizeContent');
    if (typeof buildFontMapFromCache !== 'function')
      missing.push('buildFontMapFromCache');
    if (typeof processCommands !== 'function')
      missing.push('processCommands');
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: `missing text module dependencies: ${missing.join(', ')}`
    });
  }

  debugLog('Render page request', {
    width: pageData.width,
    height: pageData.height,
    contentLength: (_a = pageData.content)?.length
  });
  const pageScopeKey = String(
    pageData.currentPageKey
    || pageData.pageKey
    || (Number.isFinite(Number(pageData.pageIndex)) ? `page-index:${Number(pageData.pageIndex)}` : '')
  );
  if (outputContainer && typeof outputContainer === 'object') {
    if (pageScopeKey && outputContainer.__pdfPageScopeKey && outputContainer.__pdfPageScopeKey !== pageScopeKey) {
      delete outputContainer.__editorV2SelectionPatches;
      delete outputContainer.__pdfTextSelectionModel;
      delete outputContainer.__pdfTextLines;
      delete outputContainer.__pdfHighlights;
    }
    if (pageScopeKey) outputContainer.__pdfPageScopeKey = pageScopeKey;
    outputContainer.__pdfPageData = pageData;
    // Snapshot the page's font cache: the shared map may be cleared and
    // re-populated when other pages render in continuous mode.
    outputContainer.__pdfFontCache = cloneFontCacheForTextLines(pageData.fontCache || null);
  }

  const tokenSource = typeof pageData.content === 'string' ? pageData.content : '';
  const hasTextOperators = /\b(?:BT|Tj|TJ|'|")\b/.test(tokenSource);

  // Render at a stable DPI so external references (pdftoppm/mutool) match dimensions.
  const dpiOverride = (() => {
    const fromWin = (typeof window !== 'undefined' && window.PDF_RENDER_DPI);
    if (Number.isFinite(fromWin) && fromWin > 0)
      return Number(fromWin);
    const fromEnv = (typeof process !== 'undefined' && process?.env && process.env.PDF_RENDER_DPI);
    const parsedEnv = fromEnv ? Number(fromEnv) : NaN;
    if (Number.isFinite(parsedEnv) && parsedEnv > 0)
      return parsedEnv;
    return null;
  })();
  // Extract rotation from page dictionary
  let pageRotation = 0;
  if (pageData.pageDict) {
    const rotateMatch = String(pageData.pageDict).match(/\/Rotate\s+(\d+)/);
    if (rotateMatch) {
      pageRotation = parseInt(rotateMatch[1]) % 360;
    }
  }

  // Get original page dimensions before rotation. Use the resolved pageBox
  // first so CropBox/MediaBox mismatches do not stretch the visible page.
  // Fall back to parsing the raw page dict only when the caller did not
  // already provide dimensions.
  const resolvedPageBox = Array.isArray(pageData?.pageBox) && pageData.pageBox.length >= 4
    ? pageData.pageBox
    : null;
  let dictBoxSize = null;
  if (!resolvedPageBox && !(Number(pageData.width) > 0 && Number(pageData.height) > 0) && pageData.pageDict) {
    const mb = String(pageData.pageDict).match(/\/(?:MediaBox|CropBox)\s*\[\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s*\]/);
    if (mb) {
      const w = Math.abs(Number(mb[3]) - Number(mb[1]));
      const h = Math.abs(Number(mb[4]) - Number(mb[2]));
      if (w > 0 && h > 0) dictBoxSize = { width: w, height: h };
    }
  }
  const resolvedBoxWidth = resolvedPageBox ? Math.abs(Number(resolvedPageBox[2]) - Number(resolvedPageBox[0])) : 0;
  const resolvedBoxHeight = resolvedPageBox ? Math.abs(Number(resolvedPageBox[3]) - Number(resolvedPageBox[1])) : 0;
  const originalWidth = resolvedBoxWidth || Number(pageData.width) || (dictBoxSize && dictBoxSize.width) || 612;
  const originalHeight = resolvedBoxHeight || Number(pageData.height) || (dictBoxSize && dictBoxSize.height) || 792;
  // Keep headless exports aligned with the debug toolkit reference renders
  // (pdftoppm/mutool at 144 DPI) to avoid resize noise during comparisons.
  const headlessTargetDpi = 144;
  const viewerTargetDpi = 72;
  const targetDpi = dpiOverride || (isHeadlessExport ? headlessTargetDpi : viewerTargetDpi);

  // For 90/270 degree rotations, canvas needs to be swapped
  const needsSwap = pageRotation === 90 || pageRotation === 270;
  const logicalWidth = Math.max(1, needsSwap ? originalHeight : originalWidth);
  const logicalHeight = Math.max(1, needsSwap ? originalWidth : originalHeight);
  if (textRenderDebug) debugLog('Page rotation sizing', { needsSwap, logicalWidth, logicalHeight });
  const viewportRenderRect = (!isHeadlessExport && pageData && pageData.renderIntent === 'viewport-overlay' && pageRotation === 0)
    ? normalizeViewportRenderRect(pageData.viewportClipRect, logicalWidth, logicalHeight)
    : null;
  const outputLogicalWidth = viewportRenderRect ? viewportRenderRect.width : logicalWidth;
  const outputLogicalHeight = viewportRenderRect ? viewportRenderRect.height : logicalHeight;

  const hintedZoom = (typeof window !== 'undefined' && Number.isFinite(window.__PDF_LAST_VIEW_SCALE)) ? window.__PDF_LAST_VIEW_SCALE : 1;
  const estimatedViewportScale = estimateInitialViewportScale(logicalWidth, logicalHeight, outputContainer, viewportWrapper);
  const renderIntent = String((pageData && pageData.renderIntent) || '');
  const isThumbnailRender = renderIntent === 'thumbnail' || !!(pageData && pageData.thumbnail);
  // Fast raster path: thumbnails AND export renders ('export' = image export /
  // benchmark; both draw into a THROWAWAY stage and only the canvas pixels are
  // kept) skip the interactive selection model / text-run collection / rerender
  // hooks. __KP_THUMB_FULL forces the old full path (A/B).
  const thumbFast = (isThumbnailRender || renderIntent === 'export') && !(typeof window !== 'undefined' && window.__KP_THUMB_FULL);
  const zoomScale = isHeadlessExport
    ? 1
    : Math.max(
        1,
        normalizeViewerZoomScale(hintedZoom),
        normalizeViewerZoomScale(estimatedViewportScale),
        normalizeViewerZoomScale(typeof getEffectiveDisplayScale === 'function' ? getEffectiveDisplayScale(outputContainer, viewportWrapper) : 1)
      );
  const deviceScale = isHeadlessExport
    ? 1
    : Math.max(1, (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)) ? window.devicePixelRatio : 1);
  // Device + zoom aware scale keeps the backing store sharp even when the view is magnified.
  let renderScale = (targetDpi / 72) * deviceScale * zoomScale;
  if (!isHeadlessExport) {
    if (isThumbnailRender) {
      const requestedScale = Number(pageData && pageData.renderScale);
      renderScale = Number.isFinite(requestedScale) && requestedScale > 0 ? requestedScale : 0.25;
    }
    const continuousMode = !!(typeof window !== 'undefined' && window.__continuousMode);
    const scaleCap = shouldBypassViewerRenderScaleCap(pageData)
      ? Infinity
      : getViewerRenderScaleCap(continuousMode, isThumbnailRender);
    if (Number.isFinite(scaleCap) && scaleCap > 0) {
      renderScale = Math.min(renderScale, scaleCap);
    }
    renderScale = Math.max(isThumbnailRender ? 0.08 : 0.5, renderScale);
  }


  const MAX_DIMENSION = 16384;
  // Use rounding instead of ceiling so scale is symmetric across axes and
  // matches external rasterizers (e.g., pdftoppm at 150 DPI). Ceil can
  // introduce a one-pixel skew (e.g., 612 * 2.0833 -> 1275, 792 * 2.0833 -> 1651)
  // that subtly shifts text positioning.
  let width = Math.round(outputLogicalWidth * renderScale);
  let height = Math.round(outputLogicalHeight * renderScale);
  if (Math.max(width, height) > MAX_DIMENSION) {
    const clampScale = MAX_DIMENSION / Math.max(outputLogicalWidth, outputLogicalHeight);
    width = Math.ceil(outputLogicalWidth * clampScale);
    height = Math.ceil(outputLogicalHeight * clampScale);
  }
  // Cap total backing-store AREA, not just each side. A giant page (e.g. a
  // 14400x10304 poster) stays under MAX_DIMENSION on both axes yet needs a
  // ~593 MB RGBA canvas — that alone OOMs the tab. Clamp to a pixel budget so
  // the backing store can never exceed ~128 MB (budget*4 bytes).
  //
  // A properly-clipped visible-region render is bounded by the on-screen clip
  // and stays under this budget, so zoom detail is preserved; an over-large
  // render (e.g. the whole giant page) is clamped here, which is exactly what
  // protects the tab. Thumbnails are already tiny.
  if (!isThumbnailRender) {
    const MAX_CANVAS_PIXELS = (typeof window !== 'undefined' && Number(window.__pdfMaxCanvasPixels) > 0)
      ? Number(window.__pdfMaxCanvasPixels)
      : 32 * 1024 * 1024; // 32 MP -> 128 MB RGBA
    const area = width * height;
    if (area > MAX_CANVAS_PIXELS) {
      const areaScale = Math.sqrt(MAX_CANVAS_PIXELS / area);
      width = Math.max(1, Math.floor(width * areaScale));
      height = Math.max(1, Math.floor(height * areaScale));
    }
  }
  let scaleX = width / outputLogicalWidth;
  let scaleY = height / outputLogicalHeight;

  const useContainerCanvas = (typeof HTMLCanvasElement !== 'undefined') && outputContainer instanceof HTMLCanvasElement;
  const legacyTextEditModeActive = typeof window !== 'undefined' &&
    window.__PDF_EDIT_MODE_ENABLED === true &&
    window.__PDF_JSON_EDIT_MODE_ACTIVE !== true;
  const editorLayerRequested = !!(pageData && pageData.forceEditorLayer)
    || (typeof window !== 'undefined' && (legacyTextEditModeActive || !!window.__PDF_REDACT_MODE_ENABLED || !!window.__PDF_REDACT_AREA_ENABLED));
  // Two-pass rendering (separate text canvas + textbox layers) requires edit mode.
  // View mode uses a lightweight selection model built from the single-pass text runs.
  const interactiveSplitLayers = !useContainerCanvas && layerMode === 'all' && !isHeadlessExport && editorLayerRequested;
  // A thumbnail is a throwaway raster: only the painted canvas is captured (the
  // organizer/page-organizer reads `canvas.pdf-main-canvas`). Building the
  // interactive text-selection model + DOM engine + highlight layer on the
  // discarded render stage is pure waste and is the dominant per-thumbnail cost on
  // big documents, so skip it (matches how headless export already renders).
  const buildSelectionModel = !useContainerCanvas && layerMode === 'all' && !isHeadlessExport && !editorLayerRequested && !thumbFast;
  let canvas = null;
  let hadExistingMainCanvas = false;
  if (useContainerCanvas) {
    canvas = outputContainer;
  } else {
    const directChildren = Array.from(outputContainer.children || []);
    const directCanvases = directChildren.filter((el) => el instanceof HTMLCanvasElement);
    const isOverlayCanvas = (el) =>
      el.classList.contains('pdf-preview-placeholder') ||
      el.classList.contains('edit-overlay-canvas') ||
      el.classList.contains('custom-text-render-layer') ||
      el.classList.contains('segment-overlay-canvas') ||
      el.classList.contains('annotation-layer') ||
      el.classList.contains('loaded-annotation-layer') ||
      el.classList.contains('loaded-highlight-layer') ||
      el.classList.contains('drawing-preview-layer');
    canvas = directCanvases.find((el) => el.classList.contains('pdf-main-canvas'))
      || directCanvases.find((el) => !isOverlayCanvas(el))
      || null;
    if (canvas) {
      hadExistingMainCanvas = true;
      canvas.classList.add('pdf-main-canvas');
      canvas.dataset.renderRole = 'main';
      // Keep only a single main render canvas to avoid stale layers stacking.
      for (const existing of directCanvases) {
        if (existing === canvas) continue;
        if (isOverlayCanvas(existing)) continue;
        existing.remove();
      }
    }
  }
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.className = 'pdf-main-canvas';
    canvas.dataset.renderRole = 'main';
    if (!useContainerCanvas) outputContainer.appendChild(canvas);
  } else if (!canvas.classList.contains('pdf-main-canvas')) {
    canvas.classList.add('pdf-main-canvas');
    canvas.dataset.renderRole = 'main';
  }
  const renderSwapSnapshot = (!useContainerCanvas &&
    hadExistingMainCanvas &&
    (canvas.width !== width || canvas.height !== height))
    ? createPageRenderSwapSnapshot(canvas, outputContainer)
    : null;
  if (canvas.width !== width || canvas.height !== height) {
    if (textRenderDebug) debugLog('Set canvas dimensions', { width, height, logicalWidth, logicalHeight });
    canvas.width = width;
    canvas.height = height;
  }
  canvas.style.width = outputLogicalWidth + 'px';
  canvas.style.height = outputLogicalHeight + 'px';

  lastRenderedCanvas = canvas;

  // Use an alpha-capable surface so PDF transparency/blend modes compose
  // against actual page content instead of a forced white backdrop.
  const targetCtx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
  if (!targetCtx) {
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: '2d context unavailable'
    });
  }

  let oversample = (() => {
    if (typeof window !== 'undefined' && Number.isFinite(window.PDF_RENDER_OVERSAMPLE) && window.PDF_RENDER_OVERSAMPLE > 0) {
      return Number(window.PDF_RENDER_OVERSAMPLE);
    }
    // In headless export mode, default to 1x unless explicitly overridden.
    // This avoids washed-out text from unnecessary downsampling passes.
    if (typeof window !== 'undefined' && window.__PDF_RENDER_HEADLESS) {
      return 1;
    }
    if (isThumbnailRender || isFastViewerRenderEnabled()) {
      return 1;
    }
    return 2; // optional quality mode supersampling
  })();
  // Vector/image-only pages do not benefit much from the extra supersample pass,
  // but they do pay the full cost for large pattern and image rasterization.
  if (!hasTextOperators) {
    oversample = Math.min(oversample, 1);
  }
  const hasExpensivePaint = /(?:\/Pattern\b|\bscn\b|\bSCN\b|\bsh\b)/.test(tokenSource || '');
  const pagePixelCount = Math.max(1, width * height);
  if (hasExpensivePaint && pagePixelCount > 1000000 && !(typeof window !== 'undefined' && window.__PDF_ALLOW_PATTERN_OVERSAMPLE__ === true)) {
    oversample = Math.min(oversample, 1);
  }
  const maxSide = Math.max(width, height);
  if (maxSide * oversample > MAX_DIMENSION) {
    oversample = Math.max(1, MAX_DIMENSION / maxSide);
  }

  let workCanvas = canvas;
  let drawCtx = targetCtx;
  let workWidth = width;
  let workHeight = height;
  if (oversample > 1) {
    workCanvas = document.createElement('canvas');
    workWidth = Math.round(width * oversample);
    workHeight = Math.round(height * oversample);
    workCanvas.width = workWidth;
    workCanvas.height = workHeight;
    workCanvas.style.width = `${outputLogicalWidth}px`;
    workCanvas.style.height = `${outputLogicalHeight}px`;
    drawCtx = workCanvas.getContext('2d', { alpha: true }) || workCanvas.getContext('2d');
    if (!drawCtx) {
      return pushTextResult({
        ok: false,
        subsystem: TEXT_SUBSYSTEM,
        stage: 'render-page',
        pageIndex,
        error: '2d context unavailable (work canvas)'
      });
    }
  }

  drawCtx.imageSmoothingEnabled = true;
  if (drawCtx.imageSmoothingQuality)
    drawCtx.imageSmoothingQuality = 'high';
  const shouldFillPageBackground = !pageData?.transparentBackground
    && layerMode !== 'text'
    && /\/Type\s*\/Page\b/.test((pageData && pageData.pageDict) || '');

  drawCtx.setTransform(1, 0, 0, 1, 0, 0);
  drawCtx.clearRect(0, 0, workCanvas.width, workCanvas.height);
  if (shouldFillPageBackground) {
    drawCtx.fillStyle = '#fff';
    drawCtx.fillRect(0, 0, workCanvas.width, workCanvas.height);
  }
  drawCtx.save();

  // Apply page rotation transformation
  // PDF /Rotate rotates the entire page coordinate system
  // Key: Content is in ORIGINAL space (612×792), canvas is SWAPPED (1650×1275)
  const pageBox = Array.isArray(pageData?.pageBox) ? pageData.pageBox : null;
  const parsePageBoxFromDict = (boxName) => {
    if (!pageData || !pageData.pageDict) return null;
    const match = String(pageData.pageDict).match(new RegExp(`/${boxName}\\s*\\[\\s*([^\\]]+)\\]`));
    if (!match) return null;
    const parts = match[1].trim().split(/\s+/).map(Number).filter(Number.isFinite);
    return parts.length >= 4 ? parts.slice(0, 4) : null;
  };
  const cropBox = parsePageBoxFromDict('CropBox');

  if (textRenderDebug) debugLog('Render transform setup', {
    pageRotation,
    originalWidth,
    originalHeight,
    workWidth: workCanvas.width,
    workHeight: workCanvas.height,
    scaleX,
    scaleY,
    oversample
  });

  // Content is drawn in the page's UNROTATED user space (x in [0,originalWidth],
  // y in [0,originalHeight], y-up). /Rotate is a display-only clockwise rotation,
  // so the canvas is already dimension-swapped for 90/270 (see needsSwap above) and
  // we map user space onto it with a single affine transform. Deriving the matrix
  // directly (instead of chaining rotate()/scale()) keeps content on-canvas; the
  // previous chained form left rotated pages blank or clipped.
  const sx = scaleX * oversample;
  const sy = scaleY * oversample;
  if (pageRotation === 90) {
    // 90° CW: page bottom-left -> canvas top-left.
    //   canvas_x = y*sx, canvas_y = x*sy
    if (textRenderDebug) debugLog('Applying 90deg page rotation');
    drawCtx.setTransform(0, sy, sx, 0, 0, 0);
  } else if (pageRotation === 180) {
    // 180°: canvas_x = (W-x)*sx, canvas_y = y*sy
    drawCtx.setTransform(-sx, 0, 0, sy, workCanvas.width, 0);
  } else if (pageRotation === 270) {
    // 270° CW: canvas_x = (H-y)*sx, canvas_y = (W-x)*sy
    drawCtx.setTransform(0, -sy, -sx, 0, workCanvas.width, workCanvas.height);
  } else {
    // No rotation
    drawCtx.translate(0, workCanvas.height);
    drawCtx.scale(scaleX * oversample, -scaleY * oversample);
    if (viewportRenderRect) {
      drawCtx.translate(
        -viewportRenderRect.left,
        viewportRenderRect.height - logicalHeight + viewportRenderRect.top
      );
    }
  }

  if (textRenderDebug) debugLog('Transform matrix after rotation', drawCtx.getTransform());

  const offsetX = pageBox ? pageBox[0] || 0 : 0;
  const offsetY = pageBox ? pageBox[1] || 0 : 0;
  if (offsetX !== 0 || offsetY !== 0) {
    drawCtx.translate(-offsetX, -offsetY);
  }

  if (cropBox && cropBox.length >= 4) {
    const pageBoxMatchesCrop = pageBox && pageBox.length >= 4
      && Math.abs((pageBox[0] || 0) - cropBox[0]) < 0.001
      && Math.abs((pageBox[1] || 0) - cropBox[1]) < 0.001
      && Math.abs((pageBox[2] || 0) - cropBox[2]) < 0.001
      && Math.abs((pageBox[3] || 0) - cropBox[3]) < 0.001;
    if (!pageBoxMatchesCrop) {
      drawCtx.beginPath();
      drawCtx.rect(
        cropBox[0] - offsetX,
        cropBox[1] - offsetY,
        cropBox[2] - cropBox[0],
        cropBox[3] - cropBox[1]
      );
      drawCtx.clip();
    }
  }

  // __kpPageProf: per-page phase breakdown reset by __pdfRenderPageImage (the
  // renderspeed benchmark harness). When it exists, renderPage contributes its
  // inner buckets so the harness can show WHERE each page's time went.
  const __kpProf = (typeof window !== 'undefined' && window.__kpPageProf) ? window.__kpPageProf : null;
  const __kpAdd = (label, ms) => { if (__kpProf) __kpProf[label] = (__kpProf[label] || 0) + ms; };
  const __prof2 = (typeof window !== 'undefined' && (window.__PDF_PROFILE === true || __kpProf)) ? (window.__pdfProfStats2 = window.__pdfProfStats2 || { buildFontMap: 0, paintResources: 0, tokenize: 0, processCommands: 0, n: 0 }) : null;
  const __pt0 = __prof2 ? performance.now() : 0;
  const fonts = buildFontMapFromCache(pageData.fontCache);
  if (__prof2) { const dt = performance.now() - __pt0; __prof2.buildFontMap += dt; __kpAdd('7a build font map', dt); }
  if (!Object.keys(fonts).length)
    debugLog('No parsed fonts available for page.');

  const __pt1 = __prof2 ? performance.now() : 0;
  const paintResources = (typeof window !== 'undefined' && typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, drawCtx)
    : null;
  if (__prof2) { const dt = performance.now() - __pt1; __prof2.paintResources += dt; __kpAdd('7b image resources', dt); }

  const __pt2 = __prof2 ? performance.now() : 0;
  // Display-list cache: tokenize once per page; reuse on re-render.
  let tokens;
  const tokenCache = getRenderTokenCache();
  const tokenCacheKey = pageScopeKey || '';
  const tokenSignature = makeRenderTokenSignature(tokenSource, pageData && pageData.contentBytes);
  const cachedList = tokenCache && tokenCacheKey ? tokenCache.get(tokenCacheKey) : null;
  if (cachedList && cachedList.signature === tokenSignature && Array.isArray(cachedList.tokens)) {
    tokens = cachedList.tokens;
  } else if (pageData && pageData.__cachedTokens && pageData.__cachedTokensSource === tokenSource) {
    tokens = pageData.__cachedTokens;
  } else {
    tokens = tokenizer(tokenSource, pageData?.contentBytes);
    if (pageData) {
      pageData.__cachedTokens = tokens;
      pageData.__cachedTokensSource = tokenSource;
    }
    if (tokenCache && tokenCacheKey && Array.isArray(tokens)) {
      tokenCache.set(tokenCacheKey, { signature: tokenSignature, tokens });
      if (tokenCache.size > 256) {
        const firstKey = tokenCache.keys().next().value;
        if (firstKey) tokenCache.delete(firstKey);
      }
    }
  }
  if (__prof2) { const dt = performance.now() - __pt2; __prof2.tokenize += dt; __kpAdd('7c tokenize', dt); }
  // Text runs feed ONLY the selection model / DOM text layer; the canvas text is
  // painted directly. Thumbnails need neither, so don't collect them (the painter
  // already guards a null textRuns — headless export runs this way).
  const collectTextRuns = !isHeadlessExport && !thumbFast;
  const textRuns = collectTextRuns ? [] : null;
  if (textRenderDebug) {
    const inlineTokenCount = tokens.filter((t) => t && t.op === 'INLINE').length;
    debugLog('Tokenized content', {
      tokens: tokens.length,
      inlineImages: inlineTokenCount,
      hasContentBytes: pageData?.contentBytes instanceof Uint8Array,
      contentBytesLength: pageData?.contentBytes?.length || 0
    });
  }

  try {
    const omitRunIds = pageData && pageData.omitRunIds
      ? new Set(Array.from(pageData.omitRunIds).map((v) => Number(v)).filter((v) => Number.isFinite(v)))
      : null;
    const skipImagePainting = !!(pageData && pageData.skipImagePainting) ||
      (typeof window !== 'undefined' && window.__PDF_JSON_EDIT_SKIP_IMAGES === true);
    const skipVectorPainting = !!(pageData && pageData.skipVectorPainting) ||
      (typeof window !== 'undefined' && window.__PDF_JSON_EDIT_SKIP_VECTORS === true);
    const sharedRenderOptions = {
      omitRunIds: omitRunIds && omitRunIds.size ? omitRunIds : null,
      skipImagePainting,
      skipVectorPainting
    };
    const __pt3 = __prof2 ? performance.now() : 0;
    if (interactiveSplitLayers) {
      await processCommands(
        tokens,
        drawCtx,
        workCanvas,
        fonts,
        paintResources,
        null,
        null,
        tokenSource,
        {
          ...sharedRenderOptions,
          layerMode: 'base'
        }
      );
    } else {
      await processCommands(
        tokens,
        drawCtx,
        workCanvas,
        fonts,
        paintResources,
        textRuns,
        null,
        tokenSource,
        {
          ...sharedRenderOptions,
          layerMode
        }
      );
    }
    if (__prof2) { const dt = performance.now() - __pt3; __prof2.processCommands += dt; __prof2.n++; __kpAdd('7d paint (processCommands)', dt); }
  } catch (err) {
    console.error('[renderPage] Failed to render page:', err && err.stack ? err.stack : (err && err.message ? err.message : String(err)));
    drawCtx.restore();
    restorePageRenderSwapSnapshot(renderSwapSnapshot, canvas);
    removePageRenderSwapSnapshot(renderSwapSnapshot);
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: err?.message || 'renderPage error'
    });
  } finally {
    drawCtx.restore();
  }

  if (oversample > 1 && workCanvas !== canvas) {
    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.clearRect(0, 0, canvas.width, canvas.height);
    if (shouldFillPageBackground) {
      targetCtx.fillStyle = '#fff';
      targetCtx.fillRect(0, 0, canvas.width, canvas.height);
    }
    // Use high-quality downsampling from supersampled buffer; nearest-neighbor
    // introduces jagged black/white edge artifacts on 1-bit scanned images.
    targetCtx.imageSmoothingEnabled = true;
    if (targetCtx.imageSmoothingQuality)
      targetCtx.imageSmoothingQuality = 'high';
    if (!downsampleCanvas2xAverage(workCanvas, canvas, targetCtx, width, height)) {
      targetCtx.drawImage(workCanvas, 0, 0, workWidth, workHeight, 0, 0, width, height);
    }
  }

  const contrast = (() => {
    const fromWin = (typeof window !== 'undefined' && window.PDF_RENDER_CONTRAST);
    if (Number.isFinite(fromWin))
      return Number(fromWin);
    const fromEnv = (typeof process !== 'undefined' && process?.env && process.env.PDF_RENDER_CONTRAST);
    const parsed = fromEnv ? Number(fromEnv) : NaN;
    if (Number.isFinite(parsed))
      return parsed;
    return 1;
  })();
  const gamma = (() => {
    const fromWin = (typeof window !== 'undefined' && window.PDF_RENDER_GAMMA);
    if (Number.isFinite(fromWin) && fromWin > 0)
      return Number(fromWin);
    const fromEnv = (typeof process !== 'undefined' && process?.env && process.env.PDF_RENDER_GAMMA);
    const parsed = fromEnv ? Number(fromEnv) : NaN;
    if (Number.isFinite(parsed) && parsed > 0)
      return parsed;
    return 1;
  })();
  if (contrast !== 1 || gamma !== 1) {
    const data = targetCtx.getImageData(0, 0, canvas.width, canvas.height);
    const buf = data.data;
    const c = contrast;
    const g = gamma;
    for (let i = 0; i < buf.length; i += 4) {
      for (let k = 0; k < 3; k++) {
        let v = buf[i + k] / 255;
        // contrast around 0.5
        v = ((v - 0.5) * c) + 0.5;
        if (v < 0) v = 0; else if (v > 1) v = 1;
        // gamma
        v = Math.pow(v, g);
        buf[i + k] = Math.max(0, Math.min(255, Math.round(v * 255)));
      }
    }
    targetCtx.putImageData(data, 0, 0);
  }

  if (pageData && pageData.__pdfDisplayColorCorrection) {
    applyPageDisplayColorCorrection(targetCtx, canvas, pageData.__pdfDisplayColorCorrection);
  }
  applyPageHostBackgroundFromCanvas(outputContainer, canvas, targetCtx);

  if (!useContainerCanvas && layerMode === 'all' && !isHeadlessExport && !thumbFast) {
    outputContainer.__pdfRestore1xRenderCache = () => {
      const cached = outputContainer.__pdfRenderCanvasCache1x || null;
      const mainCanvas = outputContainer.querySelector && outputContainer.querySelector('canvas.pdf-main-canvas');
      clearViewportRenderOverlay(outputContainer);
      if (!cached || !mainCanvas)
        return false;
      return restoreCanvasFromMemory(mainCanvas, cached);
    };
    outputContainer.__pdfRerenderFullPage = async (opts) => {
      if (outputContainer.__pdfFullPageRerenderInFlight) return null;
      if (!outputContainer.isConnected) return null;
      if (typeof window === 'undefined' || typeof window.renderPage !== 'function') return null;
      outputContainer.__pdfFullPageRerenderInFlight = true;
      try {
        const visibleOnly = !!(opts && opts.visibleOnly);
        const editedOmitRunIds = collectEditedTextboxOmitRunIds(outputContainer);
        const rerenderOmitRunIds = mergeOmitRunIds(pageData && pageData.omitRunIds, editedOmitRunIds);
        if (visibleOnly) {
          const clipRect = getVisiblePageRect(outputContainer, viewportWrapper, logicalWidth, logicalHeight);
          if (!clipRect || !(clipRect.width > 0 && clipRect.height > 0) || pageRotation !== 0) {
            return null;
          }
          const overlayCanvas = document.createElement('canvas');
          const editModeActive = typeof window !== 'undefined' &&
            window.__PDF_EDIT_MODE_ENABLED === true &&
            window.__PDF_JSON_EDIT_MODE_ACTIVE !== true;
          const result = await window.renderPage({
            ...pageData,
            layerMode: editModeActive ? 'base' : 'all',
            renderIntent: 'viewport-overlay',
            viewportClipRect: clipRect,
            bypassViewerRenderScaleCap: true,
            omitRunIds: rerenderOmitRunIds
          }, overlayCanvas, viewportWrapper);
          if (result && result.ok === false) {
            return result;
          }
          overlayCanvas.className = 'pdf-viewport-rerender-canvas';
          overlayCanvas.dataset.renderRole = 'viewport-rerender';
          overlayCanvas.style.position = 'absolute';
          overlayCanvas.style.pointerEvents = 'none';
          overlayCanvas.style.zIndex = '3';
          overlayCanvas.style.background = '#fff';
          overlayCanvas.style.left = `${clipRect.left}px`;
          overlayCanvas.style.top = `${clipRect.top}px`;
          overlayCanvas.style.width = `${clipRect.width}px`;
          overlayCanvas.style.height = `${clipRect.height}px`;
          clearViewportRenderOverlay(outputContainer);
          outputContainer.appendChild(overlayCanvas);
          return result;
        }
        clearViewportRenderOverlay(outputContainer);
        const result = await window.renderPage({
          ...pageData,
          layerMode: 'all',
          bypassViewerRenderScaleCap: true,
          omitRunIds: rerenderOmitRunIds
        }, outputContainer, viewportWrapper);
        if (typeof window.__pdfRefreshLoadedAnnotationLayer === 'function') {
          await window.__pdfRefreshLoadedAnnotationLayer(outputContainer);
        }
        return result;
      } finally {
        outputContainer.__pdfFullPageRerenderInFlight = false;
      }
    };
  }

  if (interactiveSplitLayers) {
    const textCanvas = document.createElement('canvas');
    textCanvas.width = width;
    textCanvas.height = height;
    await renderTextRunsStageCanvas(
      textCanvas,
      pageData,
      viewportWrapper,
      {
        width,
        height,
        logicalWidth,
        logicalHeight,
        pageRotation,
        originalWidth,
        scaleX,
        scaleY,
        offsetX,
        offsetY,
        tokens,
        fonts,
        tokenSource
      },
      null,
      textRuns
    );
    const model = buildModelSelectionData(textRuns, logicalWidth, logicalHeight, offsetX, offsetY, pageRotation);
    applyEditorSelectionPatches(outputContainer, model);
    outputContainer.__pdfTextSelectionModel = model;
    outputContainer.__pdfTextLines = buildStableTextLineObjects(model);
    if (pageScopeKey && Array.isArray(outputContainer.__pdfTextLines)) {
      for (const line of outputContainer.__pdfTextLines) {
        if (!line || line.id == null) continue;
        const rawId = String(line.id);
        if (!rawId.startsWith(`${pageScopeKey}::`)) {
          line.id = `${pageScopeKey}::${rawId}`;
        }
      }
    }
    try {
      // Table detection + line splits exist for the EDITING experience. In
      // redact-only mode they are pure risk: the splits mangle per-char table
      // rows ("05-01 00:00" → "000000" / ":\t:" fragments) and the redaction
      // save re-emits the page from those mangled lines, scrambling cells in
      // the output file. Keep the parsed lines untouched for redaction.
      const redactOnlyMode = typeof window !== 'undefined'
        && (window.__PDF_REDACT_MODE_ENABLED === true || window.__PDF_REDACT_AREA_ENABLED === true)
        && window.__PDF_EDIT_MODE_ENABLED !== true;
      const tableDetectionDisabled = typeof window !== 'undefined' && window.__PDF_DISABLE_TABLE_DETECTION === true;
      if (!redactOnlyMode && !tableDetectionDisabled && typeof window !== 'undefined' && typeof window.detectPdfTables === 'function') {
        const tableRuleSegments = typeof window.extractPdfTableRuleSegments === 'function'
          ? window.extractPdfTableRuleSegments(
              tokens,
              Number(logicalWidth) || 0,
              Number(logicalHeight) || 0
            )
          : [];
        const tableImageBoxes = typeof window.extractPdfTableImageBoxes === 'function'
          ? window.extractPdfTableImageBoxes(
              tokens,
              Number(logicalWidth) || 0,
              Number(logicalHeight) || 0
            )
          : [];
        outputContainer.__pdfDetectedTables = window.detectPdfTables(
          outputContainer.__pdfTextLines,
          Number(logicalWidth) || 0,
          Number(logicalHeight) || 0,
          { ruleSegments: tableRuleSegments, imageBoxes: tableImageBoxes }
        ) || [];
        if (outputContainer.__pdfDetectedTables.length && typeof window.applyTableLineSplits === 'function') {
          outputContainer.__pdfTextLines = window.applyTableLineSplits(
            outputContainer.__pdfTextLines,
            outputContainer.__pdfDetectedTables
          );
        }
      } else {
        outputContainer.__pdfDetectedTables = [];
      }
      if (typeof window !== 'undefined' && typeof window.mergeOrphanBulletLines === 'function') {
        outputContainer.__pdfTextLines = window.mergeOrphanBulletLines(outputContainer.__pdfTextLines);
      }
      if (typeof window !== 'undefined' && typeof window.detectPageRegionGroups === 'function') {
        const regionGroups = window.detectPageRegionGroups(
          outputContainer.__pdfTextLines,
          Number(logicalWidth) || 0,
          Number(logicalHeight) || 0
        );
        if (regionGroups && regionGroups.length && typeof window.applyPageRegionGrouping === 'function') {
          window.applyPageRegionGrouping(outputContainer.__pdfTextLines, regionGroups);
        }
      }
    } catch (err) {
      console.warn('[table-recognition] detection failed:', err);
      outputContainer.__pdfDetectedTables = [];
    }
    const textLineFontCache = cloneFontCacheForTextLines(pageData.fontCache || null);
    if (textLineFontCache && Array.isArray(outputContainer.__pdfTextLines)) {
      for (const line of outputContainer.__pdfTextLines) {
        if (line && typeof line === 'object') {
          line.__pdfFontCache = textLineFontCache;
        }
      }
    }
    const textboxRects = getTextboxRectsFromStableLines(outputContainer.__pdfTextLines);
    await renderTextboxLayerCanvases(
      outputContainer,
      textCanvas,
      textboxRects,
      width / logicalWidth,
      height / logicalHeight,
      async (layer, rect) => {
        const renderState = {
          width,
          height,
          logicalWidth,
          logicalHeight,
          pageRotation,
          originalWidth,
          scaleX,
          scaleY,
          offsetX,
          offsetY,
          tokens,
          fonts,
          tokenSource
        };
        return renderTextboxRunsCanvas(layer, pageData, renderState, rect);
      },
      {
        logicalHeight,
        offsetX,
        offsetY
      }
    );
    syncRebuiltTextboxOverlays(outputContainer);
    try {
      // Table overlays are an EDITING affordance. Redact mode shares this
      // render path but only needs selectable text — showing (half-working)
      // table UI there is just confusing noise.
      const redactOnly = typeof window !== 'undefined'
        && (window.__PDF_REDACT_MODE_ENABLED === true || window.__PDF_REDACT_AREA_ENABLED === true)
        && window.__PDF_EDIT_MODE_ENABLED !== true;
      if (!redactOnly && typeof window !== 'undefined' && typeof window.renderPdfTableOverlays === 'function') {
        window.renderPdfTableOverlays(outputContainer, outputContainer.__pdfDetectedTables || []);
      } else if (redactOnly && typeof window !== 'undefined' && typeof window.clearPdfTableOverlays === 'function') {
        window.clearPdfTableOverlays(outputContainer);
      }
    } catch (err) {
      console.warn('[table-recognition] overlay render failed:', err);
    }
    outputContainer.__pdfTextLayerState = {
      pageData: { ...pageData, layerMode: 'all' },
      viewportWrapper,
      logicalHeight,
      offsetX,
      offsetY
    };
    outputContainer.__pdfHideTextLine = async (lineId) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return false;
      line.hidden = true;
      if (typeof line.rebuiltText === 'string') {
        syncTextboxCanvasVisibility(outputContainer, lineId, true);
        if (line.rebuiltText.length) syncRebuiltTextboxVisibility(outputContainer, lineId, true);
      } else {
        syncTextboxCanvasVisibility(outputContainer, lineId, true);
      }
      // Repaint the main page canvas so the now-hidden line is omitted from
      // it; otherwise the original text bleeds through under the edit overlay.
      invalidateZoomRenderCacheForTextboxEdit(outputContainer);
      if (typeof outputContainer.__pdfRerenderFullPage === 'function') {
        outputContainer.__pdfRerenderFullPage({ visibleOnly: true }).catch(() => {});
      }
      return true;
    };
    outputContainer.__pdfShowTextLine = async (lineId) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return false;
      line.hidden = false;
      if (typeof line.rebuiltText === 'string') {
        syncTextboxCanvasVisibility(outputContainer, lineId, true);
        if (line.rebuiltText.length) syncRebuiltTextboxVisibility(outputContainer, lineId, false);
      } else {
        syncTextboxCanvasVisibility(outputContainer, lineId, false);
      }
      invalidateZoomRenderCacheForTextboxEdit(outputContainer);
      if (typeof outputContainer.__pdfRerenderFullPage === 'function') {
        outputContainer.__pdfRerenderFullPage({ visibleOnly: true }).catch(() => {});
      }
      return true;
    };
    outputContainer.__pdfGetTextOperators = (lineId) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return [];
      return Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [];
    };
    outputContainer.__pdfBuildLineOperators = (lineId, text) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return [];
      const pageLevelTm = getPageLevelTmFromGlyphPlacement(outputContainer, line);
      const isEdited = Array.isArray(line.rebuiltOperatorGroups) && line.rebuiltOperatorGroups.length > 0;
      // Unedited lines: rebuild per-word BT/ET blocks using glyph-derived page-level Tm.
      // Falls back to substituteAllTmsInOps if glyph data is insufficient.
      if (!isEdited) {
        const perWordOps = buildUnEditedPerWordOps(outputContainer, line);
        if (perWordOps) return perWordOps;
        if (pageLevelTm) {
          const origGroups = Array.isArray(line.operatorGroups) ? line.operatorGroups : [];
          if (origGroups.length) return substituteAllTmsInOps(origGroups, pageLevelTm);
        }
      }
      // Edited or no glyph data: rebuild text operators with page-level Tm.
      const srcText = text != null ? String(text) : (line.text || '');
      const normalizedText = normalizeTextboxEditableText(srcText);
      if (!normalizedText.length) return [];
      const builtOps = buildFlowTextboxOperatorBlocks(outputContainer, line, normalizedText);
      if (builtOps.length) return pageLevelTm ? substituteAllTmsInOps(builtOps, pageLevelTm) : builtOps;
      const fallback = rebuildTextboxOperatorBlocks(line, normalizedText);
      if (fallback && fallback.length) return pageLevelTm ? substituteAllTmsInOps(fallback, pageLevelTm) : fallback;
      return [];
    };
    outputContainer.__pdfRebuildTextboxOperators = (lineId, editedText, options) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return [];
      ensureLineRebuildSourceSnapshot(outputContainer, line);
      invalidateZoomRenderCacheForTextboxEdit(outputContainer);
      line.__pdfDeletedTextbox = false;
      delete line.__pdfRedactedTextbox;
      delete line.__pdfRedactionRect;
      // Partial-redaction marker: which glyphs (by stream index) were redacted.
      // Present only on the redaction rebuild; cleared for any normal edit so
      // the width-preserving rebuild/render paths don't leak into later edits.
      if (options && Array.isArray(options.redactedGlyphIndexes) && options.redactedGlyphIndexes.length) {
        line.__pdfRedactedGlyphIndexes = new Set(
          options.redactedGlyphIndexes.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
        );
      } else {
        delete line.__pdfRedactedGlyphIndexes;
      }
      const normalizedText = normalizeTextboxEditableText(editedText);
      const runOverrides = options && Array.isArray(options.runOverrides) ? options.runOverrides : null;
      const positionDelta = options && options.positionDeltaCss && typeof options.positionDeltaCss === 'object'
        ? options.positionDeltaCss
        : null;
      if (positionDelta) {
        line.__pdfPositionDeltaCss = {
          dx: Number(positionDelta.dx) || 0,
          dy: Number(positionDelta.dy) || 0
        };
      }
      if (options && typeof options.textAlign === 'string') {
        line.__pdfTextAlign = options.textAlign;
      }
      if (options && typeof options.isLastLineInParagraph === 'boolean') {
        line.__pdfIsLastLineInParagraph = options.isLastLineInParagraph;
      }
      if (options && typeof options.forceJustify === 'boolean') {
        line.__pdfForceJustify = options.forceJustify;
      }
      if (options && Number.isFinite(Number(options.fitWidth))) {
        line.__pdfFitWidth = Number(options.fitWidth);
      }
      if (options && Number.isFinite(Number(options.lineHeightMultiplier))) {
        line.__pdfLineHeightMultiplier = Number(options.lineHeightMultiplier);
      }
      line.__pdfHasHardLineBreaks = !!(options && options.hasHardLineBreaks);
      applyRunOverridesToLine(outputContainer, line, runOverrides);
      const nonEmptyRuns = Array.isArray(line.runs)
        ? line.runs.filter((run) => run && String(run.text || '').length)
        : [];
      const runStyleKey = (run) => [
        String(run && run.font || ''),
        String(run && run.fontDisplayName || ''),
        Number(run && run.fontSize) || 0,
        String(run && run.color || ''),
        String(run && run.fontWeight || ''),
        String(run && run.fontStyle || '')
      ].join('|');
      const runsAreUniform = nonEmptyRuns.length <= 1
        || nonEmptyRuns.every((run) => runStyleKey(run) === runStyleKey(nonEmptyRuns[0]));
      const hasMixedRunOverride = nonEmptyRuns.length > 1
        && nonEmptyRuns.some((run) => run && run.__pdfRunOverride)
        && !runsAreUniform;
      const preserveLineLayout = !!(options && options.preserveLineLayout);
      line.__pdfPreserveOriginalTextOperators = !!hasMixedRunOverride || preserveLineLayout;
      if (!normalizedText.length) {
        line.__pdfDeletedTextbox = true;
        line.rebuiltText = '';
        line.text = '';
        line.rebuiltOperatorGroups = [];
        line.rebuiltGlyphPlacements = [];
        line.hidden = true;
        syncTextboxCanvasVisibility(outputContainer, lineId, true);
        syncRebuiltTextboxVisibility(outputContainer, lineId, true);
        applyRebuiltTextboxSelectionPatch(outputContainer, line, '');
        clearCustomSelectionOverlay(outputContainer);
        renderPdfHighlights(outputContainer);
        return [];
      }
      let rebuiltGroups = (hasMixedRunOverride || preserveLineLayout)
        ? rebuildTextboxOperatorBlocks(line, normalizedText)
        : buildFlowTextboxOperatorBlocks(outputContainer, line, normalizedText);
      if (!rebuiltGroups.length) {
        console.warn('[textbox-flow] Flow rebuild produced no operators; falling back to legacy show-op rebuild for line', lineId);
        rebuiltGroups = rebuildTextboxOperatorBlocks(line, normalizedText);
      }
      line.rebuiltText = normalizedText;
      line.text = normalizedText;
      const shiftedGroups = applyOverflowShiftToRebuiltGroups(line, rebuiltGroups);
      line.rebuiltOperatorGroups = shiftedGroups.slice();
      line.hidden = false;
      syncTextboxCanvasVisibility(outputContainer, lineId, true);
      renderRebuiltTextboxOverlay(outputContainer, line);
      applyRebuiltTextboxSelectionPatch(outputContainer, line, normalizedText);
      clearCustomSelectionOverlay(outputContainer);
      renderPdfHighlights(outputContainer);
      return rebuiltGroups;
    };
    outputContainer.__pdfDeleteTextboxOperators = (lineId, options) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return false;
      ensureLineRebuildSourceSnapshot(outputContainer, line);
      invalidateZoomRenderCacheForTextboxEdit(outputContainer);
      const redact = options && options.redact === true;
      line.__pdfDeletedTextbox = true;
      line.__pdfRedactedTextbox = redact;
      if (redact) {
        const b = line.__pdfTextboxBounds || {};
        const left = Number.isFinite(Number(b.left)) ? Number(b.left) : (Number(line.left) || 0);
        const top = Number.isFinite(Number(b.top)) ? Number(b.top) : (Number(line.top) || 0);
        const width = Math.max(0, Number.isFinite(Number(b.width)) ? Number(b.width) : (Number(line.width) || 0));
        const height = Math.max(1, Number.isFinite(Number(b.height)) ? Number(b.height) : (Number(line.height) || 12));
        const padX = Math.max(1, Math.min(4, height * 0.18));
        const padY = Math.max(0.5, Math.min(3, height * 0.14));
        line.__pdfRedactionRect = {
          left: left - padX,
          top: top - padY,
          width: width + padX * 2,
          height: height + padY * 2
        };
      } else {
        delete line.__pdfRedactedTextbox;
        delete line.__pdfRedactionRect;
      }
      line.rebuiltText = '';
      line.text = '';
      line.rebuiltOperatorGroups = [];
      line.rebuiltGlyphPlacements = [];
      line.hidden = true;
      syncTextboxCanvasVisibility(outputContainer, lineId, true);
      syncRebuiltTextboxVisibility(outputContainer, lineId, true);
      if (typeof CSS !== 'undefined' && CSS.escape) {
        const escaped = CSS.escape(String(lineId));
        outputContainer
          .querySelectorAll(`.custom-rebuilt-textbox-layer[data-line-id="${escaped}"], .custom-textbox-layer[data-line-id="${escaped}"]`)
          .forEach((layer) => {
            layer.dataset.hidden = 'true';
            layer.style.visibility = 'hidden';
            if (layer.classList.contains('custom-rebuilt-textbox-layer') && layer.parentNode) {
              layer.parentNode.removeChild(layer);
            }
          });
      }
      applyRebuiltTextboxSelectionPatch(outputContainer, line, '');
      clearCustomSelectionOverlay(outputContainer);
      renderPdfHighlights(outputContainer);
      return true;
    };
    outputContainer.__pdfRedactTextboxOperators = (lineId) => {
      return outputContainer.__pdfDeleteTextboxOperators(lineId, { redact: true });
    };
    // Redact-mode drag handler. Redacts exactly what the user selected:
    // fully-selected lines are removed whole (original behavior); partially
    // selected lines keep their unselected text in place — the selected
    // characters are replaced by spaces via a layout-preserving rebuild and
    // covered with a black box that also persists into the saved PDF
    // (line.__pdfPartialRedactionRects, consumed by the page rebuilder).
    if (typeof window !== 'undefined' && typeof window.__pdfRedactFromSelection !== 'function') {
      window.__pdfRedactFromSelection = (container) => {
        const sel = window.__pdfCustomSelection;
        const host = container || (sel && sel.container);
        if (!host || typeof host.__pdfRedactTextboxOperators !== 'function') return false;
        const runIds = new Set(((sel && sel.selectedRunIds) || []).map(Number).filter(Number.isFinite));
        if (!runIds.size) return false;
        // runId and sourceRunId are SEPARATE id namespaces — keep two maps so
        // a runId never accidentally matches another run's sourceRunId.
        const selSourceIds = new Set();
        (Array.isArray(sel && sel.selectedChars) ? sel.selectedChars : []).forEach((c) => {
          if (c && !Number.isFinite(Number(c.runId)) && Number.isFinite(Number(c.sourceRunId))) {
            selSourceIds.add(Number(c.sourceRunId));
          }
        });
        const selCharsByRunId = new Map();
        const selCharsBySourceId = new Map();
        (Array.isArray(sel && sel.selectedChars) ? sel.selectedChars : []).forEach((c) => {
          if (!c || !Number.isFinite(Number(c.index))) return;
          const rid = Number(c.runId);
          const sid = Number(c.sourceRunId);
          if (Number.isFinite(rid)) {
            if (!selCharsByRunId.has(rid)) selCharsByRunId.set(rid, []);
            selCharsByRunId.get(rid).push(c);
          } else if (Number.isFinite(sid)) {
            if (!selCharsBySourceId.has(sid)) selCharsBySourceId.set(sid, []);
            selCharsBySourceId.get(sid).push(c);
          }
        });
        const lines = Array.isArray(host.__pdfTextLines) ? host.__pdfTextLines : [];
        let redacted = 0;
        const drawMarker = (rect) => {
          if (!rect) return;
          const marker = document.createElement('div');
          marker.className = 'pdf-redaction-marker';
          marker.style.cssText = 'position:absolute;background:#000;pointer-events:none;z-index:12;'
            + `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;`;
          host.appendChild(marker);
        };
        for (const line of lines) {
          if (!line || line.hidden) continue;
          // Match within each namespace separately — comparing a selected
          // runId against another line's sourceRunIds (or vice versa) used to
          // redact unrelated lines whose ids collided numerically.
          const matchesRun = (line.runIds || []).some((id) => runIds.has(Number(id)));
          const matchesSource = !matchesRun && selSourceIds.size
            && (line.sourceRunIds || []).some((id) => selSourceIds.has(Number(id)));
          if (!matchesRun && !matchesSource) continue;
          // Per-run selected character indexes + their rects for this line.
          const lineRuns = Array.isArray(line.runs) ? line.runs : [];
          let totalContentChars = 0;
          let selectedContentChars = 0;
          let rl = Infinity, rt = Infinity, rr = -Infinity, rb = -Infinity;
          // Global glyph indexes (across the line's runs, in stream order) of
          // the redacted characters. The line's glyph stream is the ordered
          // concatenation of run.text, so the global index is the running
          // offset of prior runs plus the run-local char index. These let the
          // save-time rebuild remove exactly the redacted glyphs while keeping
          // every surviving glyph's original advance/kerning intact.
          const redactedGlyphIndexes = [];
          let glyphBase = 0;
          const overrides = lineRuns.map((run) => {
            const chars = Array.from(String(run && run.text || ''));
            const marked = new Set();
            const runId = Number(run && run.id);
            const matchedChars = Number.isFinite(runId)
              ? (selCharsByRunId.get(runId) || [])
              : (selCharsBySourceId.get(Number(run && run.sourceRunId)) || []);
            matchedChars.forEach((c) => {
              const idx = Number(c.index);
              if (idx >= 0 && idx < chars.length) {
                marked.add(idx);
                if (c.rect) {
                  rl = Math.min(rl, c.rect.left);
                  rt = Math.min(rt, c.rect.top);
                  rr = Math.max(rr, c.rect.right);
                  rb = Math.max(rb, c.rect.bottom);
                }
              }
            });
            const out = chars.map((ch, idx) => {
              const isContent = !!ch.trim();
              if (isContent) totalContentChars++;
              if (marked.has(idx)) {
                if (isContent) selectedContentChars++;
                return ' ';
              }
              return ch;
            });
            marked.forEach((idx) => redactedGlyphIndexes.push(glyphBase + idx));
            glyphBase += chars.length;
            return { text: out.join('') };
          });
          const partial = totalContentChars > 0
            && selectedContentChars > 0
            && selectedContentChars < totalContentChars
            && isFinite(rl)
            && typeof host.__pdfRebuildTextboxOperators === 'function';
          if (partial) {
            const newLineText = overrides.map((o) => o.text).join('');
            const rebuiltOps = host.__pdfRebuildTextboxOperators(line.id, newLineText, {
              preserveLineLayout: true,
              runOverrides: overrides,
              redactedGlyphIndexes
            });
            if (Array.isArray(rebuiltOps) && rebuiltOps.length) {
              const h = Math.max(1, rb - rt);
              const padX = Math.max(1, Math.min(4, h * 0.18));
              const padY = Math.max(0.5, Math.min(3, h * 0.14));
              const rect = {
                left: rl - padX,
                top: rt - padY,
                width: (rr - rl) + padX * 2,
                height: h + padY * 2
              };
              if (!Array.isArray(line.__pdfPartialRedactionRects)) line.__pdfPartialRedactionRects = [];
              line.__pdfPartialRedactionRects.push(rect);
              drawMarker(rect);
              redacted++;
              continue;
            }
            // Rebuild failed — fall through to the whole-line redaction.
          }
          if (!host.__pdfRedactTextboxOperators(line.id)) continue;
          redacted++;
          drawMarker(line.__pdfRedactionRect);
        }
        if (redacted) {
          window.__pdfHasUnsavedStructuralChanges = true;
          if (typeof window.__pdfClearSelectionForContainer === 'function') {
            window.__pdfClearSelectionForContainer(host);
          }
        }
        return redacted > 0;
      };
    }
    outputContainer.__pdfRerenderTextLayer = (opts) => rerenderDedicatedTextLayer(outputContainer, opts);
    installModelSelectionEngine(outputContainer);
    clearCustomSelectionOverlay(outputContainer);
    renderPdfHighlights(outputContainer);
  } else if (buildSelectionModel) {
    const model = buildModelSelectionData(textRuns, logicalWidth, logicalHeight, offsetX, offsetY, pageRotation);
    applyEditorSelectionPatches(outputContainer, model);
    outputContainer.__pdfTextSelectionModel = model;
    installModelSelectionEngine(outputContainer);
    clearCustomSelectionOverlay(outputContainer);
    renderPdfHighlights(outputContainer);
  } else if (layerMode !== 'base' && !useContainerCanvas && editorLayerRequested) {
    renderTextSelectionLayer(outputContainer, logicalWidth, logicalHeight, textRuns, offsetX, offsetY);
  } else {
    if (!useContainerCanvas) {
      clearTextboxLayerCanvases(outputContainer);
      delete outputContainer.__pdfTextLines;
      delete outputContainer.__pdfTextLayerState;
    }
  }
    if (!viewportRenderRect &&
      !useContainerCanvas &&
      layerMode === 'all' &&
      !isHeadlessExport &&
      Math.abs((width / Math.max(1, logicalWidth)) - 1) < 0.02 &&
      Math.abs((height / Math.max(1, logicalHeight)) - 1) < 0.02) {
      const cached1x = cloneCanvasToMemory(canvas);
      if (cached1x)
        outputContainer.__pdfRenderCanvasCache1x = cached1x;
    }
    removePageRenderSwapSnapshot(renderSwapSnapshot);
    return pushTextResult({
      ok: true,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      data: interactiveSplitLayers
        ? {
          canvas,
          textCanvas: null,
          textboxCanvases: Array.from(outputContainer.querySelectorAll(getTextboxLayerSelector())),
          textRuns
        }
      : canvas
  });
}

function pdfMatrixToCss(ctm, pageHeight, offsetX, offsetY) {
  const [a, b, c, d, e, f] = ctm;
  return [a, -b, -c, d, e - offsetX, pageHeight + offsetY - f];
}

function clearCustomSelectionOverlay(layer) {
  if (!layer) return;
  const overlay = layer.querySelector('.custom-selection-overlay');
  if (overlay) {
    overlay.innerHTML = '';
    overlay.style.display = 'none';
  }
  if (typeof window !== 'undefined') {
    window.__pdfCustomSelection = null;
  }
  if (layer.__customSelectionState) {
    layer.__customSelectionState.selectedSpans = [];
    layer.__customSelectionState.selectedText = '';
    layer.__customSelectionState.selectedRects = [];
  }
}

function ensureCustomSelectionOverlay(layer) {
  if (!layer) return null;
  let overlay = layer.querySelector('.custom-selection-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'custom-selection-overlay';
    overlay.style.position = 'absolute';
    overlay.style.left = '0';
    overlay.style.top = '0';
    overlay.style.width = '100%';
    overlay.style.height = '100%';
    overlay.style.pointerEvents = 'none';
    overlay.style.zIndex = '24';
    overlay.style.mixBlendMode = 'multiply';
    overlay.style.display = 'none';
    layer.appendChild(overlay);
  }
  return overlay;
}

function ensurePdfHighlightOverlay(container) {
  if (!container) return null;
  let overlay = container.querySelector('.pdf-highlight-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'pdf-highlight-overlay';
    overlay.style.position = 'absolute';
    overlay.style.left = '0';
    overlay.style.top = '0';
    overlay.style.width = '100%';
    overlay.style.height = '100%';
    overlay.style.pointerEvents = 'none';
    overlay.style.zIndex = '23';
    overlay.style.mixBlendMode = 'multiply';
    container.insertBefore(overlay, container.firstChild);
  }
  const model = container.__pdfTextSelectionModel || {};
  const baseW = (Number.isFinite(model.pageWidth) && model.pageWidth > 0)
    ? model.pageWidth
    : (parseFloat(container.dataset.pageWidth) || container.offsetWidth || 0);
  const baseH = (Number.isFinite(model.pageHeight) && model.pageHeight > 0)
    ? model.pageHeight
    : (parseFloat(container.dataset.pageHeight) || container.offsetHeight || 0);
  if (baseW > 0) overlay.style.width = `${baseW}px`;
  if (baseH > 0) overlay.style.height = `${baseH}px`;
  overlay.style.transformOrigin = '0 0';
  return overlay;
}

function isPdfHighlightCharSelectable(c) {
  if (!c || !c.rect || c.rect.width <= 0 || c.rect.height <= 0) return false;
  const ch = typeof c.ch === 'string' ? c.ch : '';
  return ch !== '\n' && ch !== '\r' && ch !== '\u0000';
}

function pdfHighlightCharAnchor(c) {
  if (!c) return null;
  return {
    runId: Number.isFinite(Number(c.runId)) ? Number(c.runId) : null,
    sourceRunId: Number.isFinite(Number(c.sourceRunId)) ? Number(c.sourceRunId) : null,
    index: Number.isFinite(Number(c.index)) ? Number(c.index) : null,
    order: Number.isFinite(Number(c.order)) ? Number(c.order) : null
  };
}

function findPdfHighlightCharInRun(chars, runField, runValue, index) {
  if (!Number.isFinite(runValue)) return null;
  const runChars = chars
    .filter((c) => Number(c && c[runField]) === runValue && isPdfHighlightCharSelectable(c))
    .sort((a, b) => Number(a.index) - Number(b.index));
  if (!runChars.length) return null;
  if (!Number.isFinite(index)) return runChars[0];
  const exact = runChars.find((c) => Number(c.index) === index);
  if (exact) return exact;
  const next = runChars.find((c) => Number(c.index) > index);
  if (next) return next;
  return runChars[runChars.length - 1];
}

function findPdfHighlightAnchorOrder(model, anchor) {
  const chars = model && Array.isArray(model.chars) ? model.chars : [];
  if (!anchor || !chars.length) return null;
  const sourceRunId = anchor.sourceRunId == null ? NaN : Number(anchor.sourceRunId);
  const runId = anchor.runId == null ? NaN : Number(anchor.runId);
  const index = anchor.index == null ? NaN : Number(anchor.index);
  const order = anchor.order == null ? NaN : Number(anchor.order);
  let found = findPdfHighlightCharInRun(chars, 'sourceRunId', sourceRunId, index)
    || findPdfHighlightCharInRun(chars, 'runId', runId, index);
  if (!found && Number.isFinite(order)) {
    const ordered = chars
      .filter(isPdfHighlightCharSelectable)
      .sort((a, b) => Number(a.order) - Number(b.order));
    found = ordered.find((c) => Number(c && c.order) === order)
      || ordered.find((c) => Number(c && c.order) > order)
      || ordered[ordered.length - 1]
      || null;
  }
  return found && Number.isFinite(Number(found.order)) ? Number(found.order) : null;
}

function getPdfHighlightRectsForRange(container, highlight) {
  const model = container && container.__pdfTextSelectionModel;
  const chars = model && Array.isArray(model.chars) ? model.chars : [];
  if (!chars.length || !highlight) return [];
  const startOrder = findPdfHighlightAnchorOrder(model, highlight.start);
  const endOrder = findPdfHighlightAnchorOrder(model, highlight.end);
  if (!Number.isFinite(startOrder) || !Number.isFinite(endOrder)) return [];
  const lo = Math.min(startOrder, endOrder);
  const hi = Math.max(startOrder, endOrder);
  const rangeChars = chars
    .filter((c) => Number.isFinite(Number(c && c.order)) && Number(c.order) >= lo && Number(c.order) <= hi)
    .sort((a, b) => Number(a.order) - Number(b.order));
  if (!rangeChars.some(isPdfHighlightCharSelectable)) return [];

  let rects = [];
  let group = [];
  const lineTol = (() => {
    const hs = rangeChars.map(c => Number(c && c.rect && c.rect.height)).filter(v => Number.isFinite(v) && v > 0);
    if (!hs.length) return 3;
    const s = hs.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    const med = s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
    return Math.max(2, Math.min(18, med * 0.55));
  })();
  const sameVisualLine = (a, b) => {
    if (!a || !b || !a.rect || !b.rect) return false;
    const acy = a.rect.top + a.rect.height * 0.5;
    const bcy = b.rect.top + b.rect.height * 0.5;
    return Math.abs(acy - bcy) <= lineTol;
  };
  const flushGroup = () => {
    if (!group.length) return;
    const union = {
      left: Math.min(...group.map(p => p.rect.left)),
      top: Math.min(...group.map(p => p.rect.top)),
      right: Math.max(...group.map(p => p.rect.right)),
      bottom: Math.max(...group.map(p => p.rect.bottom))
    };
    union.width = union.right - union.left;
    union.height = union.bottom - union.top;
    rects.push(union);
    group = [];
  };
  for (const cur of rangeChars) {
    if (!isPdfHighlightCharSelectable(cur)) {
      flushGroup();
      continue;
    }
    if (!group.length) {
      group = [cur];
      continue;
    }
    const prev = group[group.length - 1];
    const contiguous = Number.isFinite(Number(prev.order)) && Number.isFinite(Number(cur.order)) && Number(cur.order) === (Number(prev.order) + 1);
    if (contiguous && sameVisualLine(prev, cur)) {
      group.push(cur);
    } else {
      flushGroup();
      group = [cur];
    }
  }
  flushGroup();
  return rects;
}

function renderPdfHighlights(container) {
  if (!container) return;
  const overlay = ensurePdfHighlightOverlay(container);
  if (!overlay) return;
  overlay.innerHTML = '';
  const highlights = Array.isArray(container.__pdfHighlights) ? container.__pdfHighlights : [];
  const kept = [];
  for (const highlight of highlights) {
    const rects = getPdfHighlightRectsForRange(container, highlight);
    if (!rects.length) continue;
    kept.push(highlight);
    for (const r of rects) {
      const box = document.createElement('div');
      box.className = 'pdf-highlight-mark';
      box.style.position = 'absolute';
      box.style.left = `${Math.round(r.left * 100) / 100}px`;
      box.style.top = `${Math.round(r.top * 100) / 100}px`;
      box.style.width = `${Math.round(r.width * 100) / 100}px`;
      box.style.height = `${Math.round(r.height * 100) / 100}px`;
      box.style.background = highlight.color || 'rgba(255, 230, 92, 0.62)';
      box.style.borderRadius = '1.5px';
      box.style.pointerEvents = 'none';
      overlay.appendChild(box);
    }
  }
  container.__pdfHighlights = kept;
  overlay.style.display = kept.length ? 'block' : 'none';
}

function addPdfHighlight(container, selection, color = 'rgba(255, 230, 92, 0.62)') {
  const overlay = ensurePdfHighlightOverlay(container);
  if (!overlay) return false;
  if (!selection || !selection.start || !selection.end) return false;
  const highlight = {
    start: { ...selection.start },
    end: { ...selection.end },
    text: typeof selection.text === 'string' ? selection.text : '',
    color
  };
  if (!getPdfHighlightRectsForRange(container, highlight).length) return false;
  if (!Array.isArray(container.__pdfHighlights)) container.__pdfHighlights = [];
  container.__pdfHighlights.push(highlight);
  renderPdfHighlights(container);
  return true;
}

function syncPdfHighlightToolButtons() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const active = window.__pdfHighlightToolActive === true;
  document.querySelectorAll('[data-pdf-action="highlight"], [data-pdf-highlight-tool]').forEach((button) => {
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function isPdfTextEditModeActive() {
  // This guard also prevents the page selection engine from capturing the
  // pointerdown before a JSON textbox becomes contenteditable.
  return typeof window !== 'undefined' && window.__PDF_EDIT_MODE_ENABLED === true;
}

function composeTextFromCharRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return '';
  let out = '';
  let prevRect = null;
  const inferredSpaceThreshold = (prevText, text, height) => {
    const h = Number(height) || 12;
    const prevCh = String(prevText || '').replace(/\s+$/g, '').slice(-1);
    const curCh = String(text || '').replace(/^\s+/g, '').charAt(0);
    const bothWord = /[A-Za-z0-9]/.test(prevCh) && /[A-Za-z0-9]/.test(curCh);
    return bothWord ? Math.max(1.8, h * 0.3) : Math.max(1, h * 0.16);
  };
  for (const run of runs) {
    if (!run || typeof run.text !== 'string' || !run.text) continue;
    const rect = run.rect;
    if (prevRect && rect) {
      const lineBreak = Math.abs(rect.top - prevRect.top) > Math.max(3, Math.min(rect.height, prevRect.height) * 0.65);
      if (lineBreak) {
        if (!out.endsWith('\n')) out += '\n';
      } else {
        const gap = rect.left - prevRect.right;
        const spaceThreshold = inferredSpaceThreshold(out, run.text, Math.min(rect.height, prevRect.height));
        const tabThreshold = Math.max(12, Math.min(rect.height, prevRect.height) * 1.05);
        if (gap > spaceThreshold && !/\s$/.test(out) && !/^\s/.test(run.text)) {
          out += gap >= tabThreshold ? '\t' : ' ';
        }
      }
    }
    out += run.text;
    if (rect) prevRect = rect;
  }
  return out.replace(/[ \t]+\n/g, '\n');
}

function composeTextFromSelectedChars(chars) {
  if (!Array.isArray(chars) || chars.length === 0) return '';
  let out = '';
  let prevChar = null;
  const heightSamples = chars
    .map((ch) => Number(ch && ch.rect && ch.rect.height))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const medianHeight = heightSamples.length
    ? (heightSamples[Math.floor((heightSamples.length - 1) / 2)] + heightSamples[Math.floor(heightSamples.length / 2)]) * 0.5
    : 12;
  const lineTol = Math.max(2, Math.min(18, medianHeight * 0.55));

  for (const chObj of chars) {
    const ch = typeof (chObj && chObj.ch) === 'string' ? chObj.ch : '';
    if (!ch) continue;
    const rect = chObj && chObj.rect;
    if (prevChar && prevChar.rect && rect) {
      const prevRect = prevChar.rect;
      const prevCy = prevRect.top + prevRect.height * 0.5;
      const curCy = rect.top + rect.height * 0.5;
      const lineBreak = Math.abs(curCy - prevCy) > lineTol;
      if (lineBreak) {
        if (!out.endsWith('\n')) out += '\n';
      } else if (!/\s/.test(ch) && !/\s$/.test(out)) {
        const gap = rect.left - prevRect.right;
        const prevCh = String(prevChar && prevChar.ch || '');
        const bothWord = /[A-Za-z0-9]/.test(prevCh) && /[A-Za-z0-9]/.test(ch);
        const spaceThreshold = bothWord
          ? Math.max(1.8, Math.min(8, medianHeight * 0.3))
          : Math.max(0.75, Math.min(8, medianHeight * 0.16));
        if (gap > spaceThreshold) {
          out += ' ';
        }
      }
    }
    out += ch;
    prevChar = chObj;
  }

  return out.replace(/[ \t]+\n/g, '\n');
}

function clearTextboxLayerCanvases(outputContainer) {
  if (!outputContainer) return;
  const layers = Array.from(outputContainer.querySelectorAll('.custom-textbox-layer'));
  for (const layer of layers) {
    if (layer && layer.parentNode) {
      layer.parentNode.removeChild(layer);
    }
  }
}

function getTextboxLayerReplacementKeys(layer) {
  const keys = new Set();
  if (!layer || !layer.dataset) return keys;
  if (layer.dataset.lineId != null && layer.dataset.lineId !== '') {
    keys.add(`line:${layer.dataset.lineId}`);
  }
  if (layer.dataset.lineIds) {
    try {
      const ids = JSON.parse(layer.dataset.lineIds);
      if (Array.isArray(ids)) {
        for (const id of ids) keys.add(`line:${String(id)}`);
      }
    } catch (_) {}
  }
  if (!keys.size && layer.dataset.textboxIndex != null && layer.dataset.textboxIndex !== '') {
    keys.add(`index:${layer.dataset.textboxIndex}`);
  }
  return keys;
}

function textboxLayerKeySetsOverlap(a, b) {
  if (!a || !b || !a.size || !b.size) return false;
  for (const key of a) {
    if (b.has(key)) return true;
  }
  return false;
}

function swapTextboxLayerCanvases(outputContainer, createdLayers, options = null) {
  const created = Array.isArray(createdLayers) ? createdLayers.filter(Boolean) : [];
  if (!outputContainer || !created.length) return created;
  const preserveUnmatched = !!(options && options.preserveUnmatched);
  const oldLayers = Array.from(outputContainer.querySelectorAll('.custom-textbox-layer'));
  const fragment = document.createDocumentFragment();
  for (const layer of created) {
    fragment.appendChild(layer);
  }
  outputContainer.appendChild(fragment);
  const createdSet = new Set(created);
  const replacementKeys = new Set();
  if (preserveUnmatched) {
    for (const layer of created) {
      for (const key of getTextboxLayerReplacementKeys(layer)) replacementKeys.add(key);
    }
  }
  for (const layer of oldLayers) {
    if (createdSet.has(layer) || !layer.parentNode) continue;
    if (preserveUnmatched && replacementKeys.size) {
      const oldKeys = getTextboxLayerReplacementKeys(layer);
      if (!textboxLayerKeySetsOverlap(oldKeys, replacementKeys)) continue;
    }
    if (preserveUnmatched && !replacementKeys.size) continue;
    if (layer.parentNode) {
      layer.parentNode.removeChild(layer);
    }
  }
  return created;
}

function getVisiblePageRect(outputContainer, viewportWrapper, pageWidth, pageHeight) {
  if (!outputContainer || typeof outputContainer.getBoundingClientRect !== 'function') return null;
  const wrapper = viewportWrapper && typeof viewportWrapper.getBoundingClientRect === 'function'
    ? viewportWrapper
    : (typeof document !== 'undefined' ? document.getElementById('viewportWrapper') : null);
  if (!wrapper || typeof wrapper.getBoundingClientRect !== 'function') return null;
  const outRect = outputContainer.getBoundingClientRect();
  const wrapRect = wrapper.getBoundingClientRect();
  const logicalWidth = Math.max(1, Number(pageWidth) || parseFloat(outputContainer.style && outputContainer.style.width) || 1);
  const logicalHeight = Math.max(1, Number(pageHeight) || parseFloat(outputContainer.style && outputContainer.style.height) || 1);
  const scaleX = outRect.width / logicalWidth;
  const scaleY = outRect.height / logicalHeight;
  if (!(scaleX > 0 && scaleY > 0)) return null;
  const leftPx = Math.max(wrapRect.left, outRect.left);
  const topPx = Math.max(wrapRect.top, outRect.top);
  const rightPx = Math.min(wrapRect.right, outRect.right);
  const bottomPx = Math.min(wrapRect.bottom, outRect.bottom);
  if (!(rightPx > leftPx && bottomPx > topPx)) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const configuredOverscanPx = typeof window !== 'undefined' ? Number(window.__PDF_VISIBLE_RENDER_OVERSCAN_PX) : NaN;
  const configuredOverscanRatio = typeof window !== 'undefined' ? Number(window.__PDF_VISIBLE_RENDER_OVERSCAN_RATIO) : NaN;
  const overscanRatio = Number.isFinite(configuredOverscanRatio) && configuredOverscanRatio >= 0
    ? configuredOverscanRatio
    : 0.15;
  const visibleWidthPx = rightPx - leftPx;
  const visibleHeightPx = bottomPx - topPx;
  const overscanX = Number.isFinite(configuredOverscanPx) && configuredOverscanPx >= 0
    ? configuredOverscanPx
    : visibleWidthPx * overscanRatio;
  const overscanY = Number.isFinite(configuredOverscanPx) && configuredOverscanPx >= 0
    ? configuredOverscanPx
    : visibleHeightPx * overscanRatio;
  const left = Math.max(0, (leftPx - outRect.left - overscanX) / scaleX);
  const top = Math.max(0, (topPx - outRect.top - overscanY) / scaleY);
  const right = Math.min(logicalWidth, (rightPx - outRect.left + overscanX) / scaleX);
  const bottom = Math.min(logicalHeight, (bottomPx - outRect.top + overscanY) / scaleY);
  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top)
  };
}

function rectIntersects(a, b) {
  if (!a || !b) return true;
  const ar = (Number(a.left) || 0) + (Number(a.width) || 0);
  const ab = (Number(a.top) || 0) + (Number(a.height) || 0);
  const br = (Number(b.left) || 0) + (Number(b.width) || 0);
  const bb = (Number(b.top) || 0) + (Number(b.height) || 0);
  return ar >= (Number(b.left) || 0)
    && br >= (Number(a.left) || 0)
    && ab >= (Number(b.top) || 0)
    && bb >= (Number(a.top) || 0);
}

function ensureViewportRenderOverlay(container) {
  if (!container || typeof document === 'undefined')
    return null;
  let canvas = container.querySelector && container.querySelector('canvas.pdf-viewport-rerender-canvas');
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.className = 'pdf-viewport-rerender-canvas';
    canvas.dataset.renderRole = 'viewport-rerender';
    canvas.style.position = 'absolute';
    canvas.style.pointerEvents = 'none';
    canvas.style.zIndex = '3';
    canvas.style.background = '#fff';
    container.appendChild(canvas);
  }
  return canvas;
}

function clearViewportRenderOverlay(container) {
  if (!container || !container.querySelectorAll)
    return;
  container.querySelectorAll('canvas.pdf-viewport-rerender-canvas').forEach((canvas) => {
    if (canvas.parentNode)
      canvas.parentNode.removeChild(canvas);
  });
}

function collectTextboxLineRunIds(line, out) {
  if (!line || !out)
    return;
  const push = (value) => {
    const n = Number(value);
    if (Number.isFinite(n))
      out.add(n);
  };
  if (Array.isArray(line.runIds))
    line.runIds.forEach(push);
  if (Array.isArray(line.sourceRunIds))
    line.sourceRunIds.forEach(push);
  push(line.primarySourceRunId);
  push(line.sourceRunId);
  if (Array.isArray(line.runs)) {
    line.runs.forEach((run) => {
      if (!run)
        return;
      push(run.id);
      push(run.runId);
      push(run.sourceRunId);
    });
  }
}

function collectEditedTextboxOmitRunIds(outputContainer) {
  const out = new Set();
  const lines = outputContainer && Array.isArray(outputContainer.__pdfTextLines)
    ? outputContainer.__pdfTextLines
    : [];
  lines.forEach((line) => {
    if (!line)
      return;
    const hasRebuiltText = Array.isArray(line.rebuiltOperatorGroups) && line.rebuiltOperatorGroups.length > 0;
    const deleted = line.__pdfDeletedTextbox === true;
    // Lines currently being edited (line.hidden === true) must also be
    // omitted from the main canvas so the original text doesn't show under
    // the editable overlay.
    const hiddenForEdit = line.hidden === true;
    if (!deleted && !hasRebuiltText && !hiddenForEdit)
      return;
    collectTextboxLineRunIds(line, out);
  });
  return out;
}

function mergeOmitRunIds(baseRunIds, extraRunIds) {
  const merged = new Set();
  const addAll = (values) => {
    if (!values)
      return;
    Array.from(values).forEach((value) => {
      const n = Number(value);
      if (Number.isFinite(n))
        merged.add(n);
    });
  };
  addAll(baseRunIds);
  addAll(extraRunIds);
  return merged.size ? merged : null;
}

function invalidateZoomRenderCacheForTextboxEdit(outputContainer) {
  if (!outputContainer)
    return;
  clearViewportRenderOverlay(outputContainer);
  delete outputContainer.__pdfRenderCanvasCache1x;
}

function cloneCanvasToMemory(canvas) {
  if (!canvas || !(canvas instanceof HTMLCanvasElement) || !canvas.width || !canvas.height)
    return null;
  try {
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    copy.style.width = canvas.style.width || '';
    copy.style.height = canvas.style.height || '';
    const ctx = copy.getContext('2d', { alpha: true }) || copy.getContext('2d');
    if (!ctx)
      return null;
    ctx.drawImage(canvas, 0, 0);
    return copy;
  } catch (_) {
    return null;
  }
}

function restoreCanvasFromMemory(target, source) {
  if (!target || !source || !(target instanceof HTMLCanvasElement) || !(source instanceof HTMLCanvasElement))
    return false;
  try {
    if (target.width !== source.width)
      target.width = source.width;
    if (target.height !== source.height)
      target.height = source.height;
    target.style.width = source.style.width || target.style.width;
    target.style.height = source.style.height || target.style.height;
    const ctx = target.getContext('2d', { alpha: true }) || target.getContext('2d');
    if (!ctx)
      return false;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.drawImage(source, 0, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function clearRebuiltTextboxOverlays(outputContainer) {
  if (!outputContainer) return;
  const layers = Array.from(outputContainer.querySelectorAll('.custom-rebuilt-textbox-layer'));
  for (const layer of layers) {
    if (layer && layer.parentNode) {
      layer.parentNode.removeChild(layer);
    }
  }
}

function syncRebuiltTextboxVisibility(outputContainer, lineId, hidden) {
  if (!outputContainer || lineId == null || typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return false;
  const layers = outputContainer.querySelectorAll(`.custom-rebuilt-textbox-layer[data-line-id="${CSS.escape(String(lineId))}"]`);
  if (!layers.length) return false;
  for (const layer of layers) setTextboxCanvasHiddenState(layer, hidden);
  return true;
}

function getTextboxLayerSelector() {
  return '.custom-textbox-layer';
}

function createSvgNode(tagName) {
  return document.createElementNS('http://www.w3.org/2000/svg', tagName);
}

function formatSvgNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function buildGlyphSvgTransform(glyphMatrix, logicalHeight, offsetX, offsetY, rectLeft, rectTop) {
  if (!Array.isArray(glyphMatrix) || glyphMatrix.length < 6) return null;
  const a = Number(glyphMatrix[0]) || 0;
  const b = Number(glyphMatrix[1]) || 0;
  const c = Number(glyphMatrix[2]) || 0;
  const d = Number(glyphMatrix[3]) || 0;
  const e = Number(glyphMatrix[4]) || 0;
  const f = Number(glyphMatrix[5]) || 0;
  return `matrix(${formatSvgNumber(a)} ${formatSvgNumber(-b)} ${formatSvgNumber(c)} ${formatSvgNumber(-d)} ${formatSvgNumber(e - offsetX - rectLeft)} ${formatSvgNumber(logicalHeight + offsetY - f - rectTop)})`;
}

function renderTextboxRunsSvgLayer(rect, renderState) {
  if (!rect || !renderState || typeof window === 'undefined' || typeof window.getGlyphVectorSvgDefinitionByCharId !== 'function') {
    return null;
  }
  const glyphPlacements = Array.isArray(rect.glyphPlacements) ? rect.glyphPlacements : [];
  if (!glyphPlacements.length) return null;
  const width = Math.max(0, Number(rect.width) || 0);
  const height = Math.max(0, Number(rect.height) || 0);
  if (!(width > 0.5 && height > 0.5)) return null;
  const left = Number(rect.left) || 0;
  const top = Number(rect.top) || 0;
  const logicalHeight = Number(renderState.logicalHeight) || 0;
  const offsetX = Number(renderState.offsetX) || 0;
  const offsetY = Number(renderState.offsetY) || 0;
  const svg = createSvgNode('svg');
  svg.classList.add('custom-textbox-layer');
  svg.dataset.renderRole = 'textbox';
  svg.style.position = 'absolute';
  svg.style.left = `${left}px`;
  svg.style.top = `${top}px`;
  svg.style.width = `${width}px`;
  svg.style.height = `${height}px`;
  svg.style.pointerEvents = 'none';
  svg.style.zIndex = '4';
  svg.setAttribute('width', formatSvgNumber(width));
  svg.setAttribute('height', formatSvgNumber(height));
  svg.setAttribute('viewBox', `0 0 ${formatSvgNumber(width)} ${formatSvgNumber(height)}`);
  svg.setAttribute('overflow', 'visible');
  const defs = createSvgNode('defs');
  const seenDefs = new Set();
  let renderedGlyphs = 0;
  for (const placement of glyphPlacements) {
    if (!placement || !placement.charId) continue;
    const def = window.getGlyphVectorSvgDefinitionByCharId(placement.charId);
    if (!def || !def.pathData) continue;
    const defId = `pdf-glyph-${String(def.charId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    if (!seenDefs.has(defId)) {
      seenDefs.add(defId);
      const path = createSvgNode('path');
      path.setAttribute('id', defId);
      path.setAttribute('d', def.pathData);
      path.setAttribute('fill-rule', 'nonzero');
      defs.appendChild(path);
    }
  }
  if (defs.childNodes.length) {
    svg.appendChild(defs);
  }
  for (const placement of glyphPlacements) {
    if (!placement || !placement.charId) continue;
    const def = window.getGlyphVectorSvgDefinitionByCharId(placement.charId);
    if (!def || !def.pathData) continue;
    const transform = buildGlyphSvgTransform(placement.matrix, logicalHeight, offsetX, offsetY, left, top);
    if (!transform) continue;
    const use = createSvgNode('use');
    const defId = `pdf-glyph-${String(def.charId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    use.setAttribute('href', `#${defId}`);
    use.setAttributeNS('http://www.w3.org/1999/xlink', 'href', `#${defId}`);
    use.setAttribute('transform', transform);
    use.setAttribute('fill', placement.color || '#000000');
    svg.appendChild(use);
    renderedGlyphs++;
  }
  return renderedGlyphs ? svg : null;
}

function getSelectionCharsForTextLine(outputContainer, line) {
  if (!outputContainer || !line) return [];
  const model = outputContainer.__pdfTextSelectionModel;
  const runIds = new Set(Array.isArray(line.runIds) ? line.runIds.map((id) => Number(id)).filter(Number.isFinite) : []);
  if (!model || !Array.isArray(model.chars) || !runIds.size) return [];
  return model.chars
    .filter((ch) => ch && runIds.has(Number(ch.runId)))
    .slice()
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

function cloneSelectionCharsForRebuild(chars) {
  if (!Array.isArray(chars)) return [];
  return chars.map((ch) => ({
    ch: typeof (ch && ch.ch) === 'string' ? ch.ch : '',
    order: Number(ch && ch.order) || 0,
    rect: ch && ch.rect ? {
      left: Number(ch.rect.left) || 0,
      top: Number(ch.rect.top) || 0,
      right: Number(ch.rect.right) || 0,
      bottom: Number(ch.rect.bottom) || 0,
      width: Number(ch.rect.width) || 0,
      height: Number(ch.rect.height) || 0
    } : null
  }));
}

function cloneGlyphPlacementsForRebuild(glyphs) {
  if (!Array.isArray(glyphs)) return [];
  return glyphs
    .map((glyph) => ({
      charId: glyph && glyph.charId ? String(glyph.charId) : '',
      matrix: Array.isArray(glyph && glyph.matrix) ? glyph.matrix.slice(0, 6).map((value) => Number(value) || 0) : null,
      color: glyph && glyph.color ? glyph.color : null
    }))
    .filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6);
}

function buildSyntheticBaseGlyphMatrix(outputContainer, line, fontCache) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  if (!primaryRun) return null;
  const fontName = typeof primaryRun.font === 'string' ? primaryRun.font : '';
  if (!fontName || typeof window === 'undefined' || typeof window.buildFontMapFromCache !== 'function') return null;
  const fonts = window.buildFontMapFromCache(fontCache || null);
  const fontEntry = fonts && (fonts[fontName] || fonts[String(fontName).replace(/^\//, '')] || null);
  if (!fontEntry) return null;
  const unitsPerEm = Math.max(
    1,
    Number(fontEntry.ttf && fontEntry.ttf.unitsPerEm)
      || Number(fontEntry.type1 && fontEntry.type1.unitsPerEm)
      || Number(fontEntry.cff && fontEntry.cff.unitsPerEm)
      || 1000
  );
  const fontSize = Math.max(0.0001, Number(primaryRun.fontSize) || 12);
  const logicalHeight = Number(outputContainer && outputContainer.__pdfTextLayerState && outputContainer.__pdfTextLayerState.logicalHeight)
    || Number(outputContainer && outputContainer.dataset && outputContainer.dataset.pageHeight)
    || 0;
  const offsetX = Number(outputContainer && outputContainer.__pdfTextLayerState && outputContainer.__pdfTextLayerState.offsetX) || 0;
  const offsetY = Number(outputContainer && outputContainer.__pdfTextLayerState && outputContainer.__pdfTextLayerState.offsetY) || 0;
  const cssX = Number(primaryRun.x) || Number(line && line.x) || 0;
  const cssY = Number(primaryRun.y) || Number(line && line.y) || 0;
  const pdfX = cssX + offsetX;
  const pdfY = logicalHeight + offsetY - cssY;
  const uxCss = Number.isFinite(Number(primaryRun.ux)) ? Number(primaryRun.ux) : 1;
  const uyCss = Number.isFinite(Number(primaryRun.uy)) ? Number(primaryRun.uy) : 0;
  const pdfUx = uxCss;
  const pdfUy = -uyCss;
  const scale = fontSize / unitsPerEm;
  return [
    pdfUx * scale,
    pdfUy * scale,
    -pdfUy * scale,
    pdfUx * scale,
    pdfX,
    pdfY
  ];
}

function getBaselineUnitVectorForRebuild(line) {
  const originalGlyphs = Array.isArray(line && line.__originalGlyphPlacementsForRebuild)
    ? line.__originalGlyphPlacementsForRebuild
    : [];
  const firstGlyph = originalGlyphs.find((glyph) => glyph && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6);
  if (firstGlyph) {
    const ux = Number(firstGlyph.matrix[0]) || 0;
    const uy = Number(firstGlyph.matrix[1]) || 0;
    const len = Math.hypot(ux, uy);
    if (len > 0.00001) {
      return { ux: ux / len, uy: uy / len };
    }
  }
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const ux = Number.isFinite(Number(primaryRun && primaryRun.ux)) ? Number(primaryRun.ux) : 1;
  const uy = Number.isFinite(Number(primaryRun && primaryRun.uy)) ? Number(primaryRun.uy) : 0;
  const len = Math.hypot(ux, uy);
  if (len > 0.00001) {
    return { ux: ux / len, uy: uy / len };
  }
  return { ux: 1, uy: 0 };
}

function projectRectBoundsToBaseline(rect, ux, uy) {
  if (!rect) return null;
  const left = Number(rect.left);
  const right = Number(rect.right);
  const top = Number(rect.top);
  const bottom = Number(rect.bottom);
  if (![left, right, top, bottom].every(Number.isFinite)) return null;
  const points = [
    [left, top],
    [right, top],
    [left, bottom],
    [right, bottom]
  ];
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    const value = point[0] * ux + point[1] * uy;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { start: min, end: max };
}

function buildOriginalCharacterAdvanceSeries(line) {
  const originalChars = Array.isArray(line && line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : [];
  if (!originalChars.length) return null;
  const { ux, uy } = getBaselineUnitVectorForRebuild(line);
  const projections = originalChars.map((item) => projectRectBoundsToBaseline(item && item.rect, ux, uy));
  const advances = [];
  for (let i = 0; i < projections.length; i++) {
    const current = projections[i];
    const next = i + 1 < projections.length ? projections[i + 1] : null;
    let advance = null;
    if (current && next) {
      advance = next.start - current.start;
    }
    if (!(Number.isFinite(advance) && advance > 0) && current) {
      advance = current.end - current.start;
    }
    if (!(Number.isFinite(advance) && advance > 0) && i > 0) {
      advance = advances[i - 1];
    }
    advances.push(Number.isFinite(advance) && advance > 0 ? advance : null);
  }
  return advances.some((value) => Number.isFinite(value) && value > 0) ? advances : null;
}

function getMappedSourceCharIndex(sourceChars, editedChars, targetIndex) {
  const sourceLen = Array.isArray(sourceChars) ? sourceChars.length : 0;
  const editedLen = Array.isArray(editedChars) ? editedChars.length : 0;
  if (!(sourceLen > 0) || !(editedLen > 0)) return 0;
  let prefix = 0;
  while (prefix < sourceLen && prefix < editedLen && sourceChars[prefix] === editedChars[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < (sourceLen - prefix) &&
    suffix < (editedLen - prefix) &&
    sourceChars[sourceLen - 1 - suffix] === editedChars[editedLen - 1 - suffix]
  ) {
    suffix++;
  }
  if (targetIndex < prefix) return targetIndex;
  if (suffix > 0 && targetIndex >= editedLen - suffix) {
    return sourceLen - (editedLen - targetIndex);
  }
  const sourceMiddleStart = prefix;
  const sourceMiddleLen = Math.max(0, sourceLen - prefix - suffix);
  const editedMiddleStart = prefix;
  const editedMiddleLen = Math.max(1, editedLen - prefix - suffix);
  if (sourceMiddleLen <= 0) {
    return Math.max(0, Math.min(sourceLen - 1, prefix - 1));
  }
  const pos = Math.max(0, targetIndex - editedMiddleStart);
  const mapped = sourceMiddleStart + Math.round((pos / editedMiddleLen) * Math.max(0, sourceMiddleLen - 1));
  return Math.max(0, Math.min(sourceLen - 1, mapped));
}

function isSimpleSingleBytePdfFontForRebuild(line) {
  const pdfFont = getLinePdfFontForRebuild(line);
  if (!pdfFont || pdfFont.isComposite) return false;
  const encoding = String(pdfFont.encoding || '');
  return /WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding) || getPdfBytesPerCharForLine(line) === 1;
}

function lineUsesExplicitTjSpacingForRebuild(line) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  if (!Array.isArray(groups) || !groups.length) return false;
  return groups.some((block) => {
    const text = String(block || '').trim();
    if (!/\bTJ\s*$/.test(text)) return false;
    const bodyMatch = text.match(/\[(.*)\]\s*TJ\s*$/);
    if (!bodyMatch) return false;
    return /(^|[\s\]])-?\d+\.?\d*(?:[eE][+-]?\d+)?(?=\s*(?:\(|<))/m.test(bodyMatch[1]);
  });
}

function buildRebuiltAdvanceHintsFromOriginalLine(outputContainer, line, editedText) {
  if (!outputContainer || !line || typeof editedText !== 'string' || !editedText.length) return null;
  ensureLineRebuildSourceSnapshot(outputContainer, line);
  const originalChars = Array.isArray(line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : [];
  if (!originalChars.length) return null;
  const sourceAdvances = buildOriginalCharacterAdvanceSeries(line);
  const sourceWidths = originalChars.map((item, index) => {
    const advance = Array.isArray(sourceAdvances) ? sourceAdvances[index] : null;
    if (Number.isFinite(advance) && advance > 0) return advance;
    const width = Number(item && item.rect && item.rect.width);
    return Number.isFinite(width) && width > 0 ? width : null;
  });
  const validWidths = sourceWidths.filter((width) => Number.isFinite(width) && width > 0);
  if (!validWidths.length) return null;
  const fallbackWidth = validWidths.reduce((sum, width) => sum + width, 0) / validWidths.length;
  // Redaction: the rebuilt line text replaces each redacted glyph with a space
  // but stays 1:1 with the original glyph stream (and therefore with the
  // per-glyph width series). Map advances straight across by index so the
  // spaces keep the redacted glyphs' widths and the surviving text doesn't
  // reflow. The generic getMappedSourceCharIndex path below assumes the edited
  // text aligns with the (space-injected) extracted text, which is false for
  // kerning-spaced fonts whose glyph stream has no space characters.
  if (line && line.__pdfRedactedGlyphIndexes instanceof Set && line.__pdfRedactedGlyphIndexes.size) {
    const editedArr = Array.from(String(editedText || ''));
    if (editedArr.length === sourceWidths.length) {
      const redactionHints = sourceWidths.map((width) => (
        (Number.isFinite(width) && width > 0) ? width : (fallbackWidth > 0 ? fallbackWidth : null)
      ));
      if (redactionHints.some((value) => Number.isFinite(value) && value > 0)) return redactionHints;
    }
  }
  const explicitSpaceWidth = Number(line && line.__rebuiltSpaceWidthOverride);
  const sourceText = Array.from(String(line.__originalTextForRebuild || line.text || ''));
  const editedChars = Array.from(String(editedText || ''));
  if (!editedChars.length) return null;
  const originalText = sourceText.join('');
  const useRecomputedSpacing = lineUsesExplicitTjSpacingForRebuild(line) && originalText && editedText !== originalText;
  if (useRecomputedSpacing) {
    const defaultSpaceWidth = (Number.isFinite(explicitSpaceWidth) && explicitSpaceWidth > 0)
      ? explicitSpaceWidth
      : (fallbackWidth > 0 ? fallbackWidth * 0.64 : null);
    const recomputedHints = editedChars.map((ch) => {
      if (ch !== ' ') return null;
      return Number.isFinite(defaultSpaceWidth) && defaultSpaceWidth > 0 ? defaultSpaceWidth : null;
    });
    return recomputedHints.some((value) => Number.isFinite(value) && value > 0) ? recomputedHints : null;
  }
  const hints = [];
  const sourceLen = Math.max(1, sourceText.length);
  const editedLen = editedChars.length;
  for (let i = 0; i < editedLen; i++) {
    const mapped = getMappedSourceCharIndex(sourceText, editedChars, i);
    const sourceChar = sourceText[mapped] || '';
    let width = sourceWidths[mapped];
    if (editedChars[i] !== sourceChar && editedChars[i] !== ' ') {
      hints.push(null);
      continue;
    }
    if (!(Number.isFinite(width) && width > 0)) {
      width = fallbackWidth;
    }
    if (!(Number.isFinite(width) && width > 0)) {
      width = Math.max(1, Number(line.width) || 1) / editedLen;
    }
    if (editedChars[i] === ' ') {
      if (Number.isFinite(explicitSpaceWidth) && explicitSpaceWidth > 0) {
        width = explicitSpaceWidth;
      } else if (!(width > 0.01)) {
        width = fallbackWidth * 0.45;
      }
    }
    hints.push(width);
  }
  return hints;
}

function buildTailTrimmedGlyphPlacementsFromOriginalLine(line, editedText) {
  if (!line || typeof editedText !== 'string') return null;
  if (String(line && line.__pdfTextAlign || '').toLowerCase() === 'justify') return null;
  const originalText = String(line.__originalTextForRebuild || line.text || '');
  if (!originalText || editedText === originalText) return null;
  if (!originalText.startsWith(editedText)) return null;
  const trimmedSuffix = originalText.slice(editedText.length);
  if (!trimmedSuffix.length) return null;
  const visibleTrimCount = Array.from(trimmedSuffix).filter((ch) => !/\s/.test(ch)).length;
  const originalGlyphs = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? cloneGlyphPlacementsForRebuild(line.__originalGlyphPlacementsForRebuild)
    : [];
  if (!originalGlyphs.length) return null;
  if (!(visibleTrimCount > 0) || visibleTrimCount > originalGlyphs.length) return null;
  return originalGlyphs.slice(0, originalGlyphs.length - visibleTrimCount);
}

function buildPrefixPreservedAppendedGlyphPlacements(outputContainer, line, editedText) {
  if (!outputContainer || !line || typeof editedText !== 'string') return null;
  if (String(line && line.__pdfTextAlign || '').toLowerCase() === 'justify') return null;
  const originalText = String(line.__originalTextForRebuild || line.text || '');
  if (!originalText || !editedText.startsWith(originalText) || editedText.length <= originalText.length) return null;
  const suffix = editedText.slice(originalText.length);
  if (!suffix.length) return null;
  const originalGlyphs = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? cloneGlyphPlacementsForRebuild(line.__originalGlyphPlacementsForRebuild)
    : [];
  const lastRun = Array.isArray(line.runs) && line.runs.length ? line.runs[line.runs.length - 1] : null;
  if (!lastRun || typeof window === 'undefined' || typeof window.buildRebuiltGlyphPlacements !== 'function') return null;
  let baseMatrix = null;
  if (originalGlyphs.length) {
    const first = originalGlyphs[0];
    const a = Number(first.matrix && first.matrix[0]) || 0;
    const b = Number(first.matrix && first.matrix[1]) || 0;
    const len = Math.hypot(a, b) || 1;
    baseMatrix = first.matrix.slice(0, 6);
    baseMatrix[4] = (Number(first.matrix[4]) || 0) + (a / len) * (Number(line.width) || 0);
    baseMatrix[5] = (Number(first.matrix[5]) || 0) + (b / len) * (Number(line.width) || 0);
  } else {
    baseMatrix = buildSyntheticBaseGlyphMatrix(outputContainer, line, line.__pdfFontCache || outputContainer.__pdfFontCache || null);
    if (Array.isArray(baseMatrix) && baseMatrix.length >= 6) {
      const a = Number(baseMatrix[0]) || 0;
      const b = Number(baseMatrix[1]) || 0;
      const len = Math.hypot(a, b) || 1;
      baseMatrix[4] += (a / len) * (Number(line.width) || 0);
      baseMatrix[5] += (b / len) * (Number(line.width) || 0);
    }
  }
  if (!Array.isArray(baseMatrix) || baseMatrix.length < 6) return null;
  const suffixGlyphData = window.buildRebuiltGlyphPlacements(
    line.__pdfFontCache || outputContainer.__pdfFontCache || null,
    lastRun.font,
    suffix,
    {
      baseMatrix,
      fontSize: Number(lastRun.fontSize) || 12,
      color: lastRun.color || '#000000',
      charSpacing: Number(lastRun.charSpacing) || 0,
      wordSpacing: Number(lastRun.wordSpacing) || 0
    }
  );
  const suffixGlyphs = suffixGlyphData && Array.isArray(suffixGlyphData.glyphPlacements)
    ? suffixGlyphData.glyphPlacements
    : [];
  if (!suffixGlyphs.length) return null;
  return originalGlyphs.concat(suffixGlyphs);
}

function getOriginalOperatorGroupsForRebuild(line) {
  if (Array.isArray(line && line.__originalOperatorGroupsForRebuild) && line.__originalOperatorGroupsForRebuild.length) {
    return line.__originalOperatorGroupsForRebuild.slice();
  }
  return Array.isArray(line && line.operatorGroups) ? line.operatorGroups.slice() : [];
}

function getOriginalTextDrawingOpsForRebuild(line) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  const ops = [];
  const seen = new Set();
  for (const group of groups) {
    const parts = String(group || '').split('\n').map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (/^-?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tr$/.test(part)
        || /^[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+RG$/.test(part)) {
        if (!seen.has(part)) {
          seen.add(part);
          ops.push(part);
        }
      }
    }
    if (ops.some(op => /\sTr$/.test(op))) break;
  }
  return ops;
}

function lookupFontEntryAcrossCaches(key) {
  if (!key) return null;
  const normalize = (value) => String(value || '')
    .replace(/^[A-Z]{6}\+/, '')
    .replace(/^\//, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
  const target = normalize(key);
  const sources = [];
  if (typeof window !== 'undefined') {
    if (window.fontCache) sources.push(window.fontCache);
    if (window.__pdfFontCachesByPage instanceof Map) {
      for (const c of window.__pdfFontCachesByPage.values()) {
        if (c && !sources.includes(c)) sources.push(c);
      }
    }
  }
  for (const cache of sources) {
    const entry = cache instanceof Map ? cache.get(key) : cache[key];
    if (entry) return { key: String(key), entry };
    const entries = cache instanceof Map ? Array.from(cache.entries()) : Object.entries(cache);
    for (const [candidateKey, candidateEntry] of entries) {
      if (!candidateEntry) continue;
      const names = [
        candidateKey,
        candidateEntry.name,
        candidateEntry.baseFont,
        candidateEntry.fontName
      ].filter(Boolean);
      if (names.some((name) => normalize(name) === target)) {
        return { key: String(candidateKey), entry: candidateEntry };
      }
    }
  }
  if (typeof window !== 'undefined' && window.fontManager && typeof window.fontManager.getFontData === 'function') {
    try {
      const fontData = window.fontManager.getFontData(key);
      if (fontData && fontData.bytes) return { key: String(key), entry: fontData };
    } catch (_) {}
  }
  return null;
}

function ensureLineFontCacheHasEntry(line, outputContainer, key, entry) {
  const current = line.__pdfFontCache || (outputContainer && outputContainer.__pdfFontCache) || null;
  if (current instanceof Map) {
    if (current.has(key)) return current;
    const next = new Map(current);
    next.set(key, entry);
    return next;
  }
  if (current && typeof current === 'object') {
    if (current[key]) return current;
    return Object.assign({}, current, { [key]: entry });
  }
  return { [key]: entry };
}

function applyRunOverridesToLine(outputContainer, line, runOverrides) {
  if (!line || !Array.isArray(runOverrides) || !runOverrides.length) return;
  const originalRuns = Array.isArray(line.runs) ? line.runs.slice() : [];
  const resolveOverrideFont = (override, fallbackRun) => {
    const requested = String(
      (override && override.font)
      || (override && override.fontDisplayName)
      || (fallbackRun && fallbackRun.font)
      || ''
    );
    if (!requested) return {
      key: String(fallbackRun && fallbackRun.font || ''),
      entry: null,
      cssFamily: override && override.fontFamily,
      visualOnly: false
    };
    const resolved = lookupFontEntryAcrossCaches(requested);
    return {
      key: resolved && resolved.key ? String(resolved.key) : requested,
      entry: resolved && resolved.entry ? resolved.entry : null,
      cssFamily: override && override.fontFamily,
      visualOnly: !!(override && override.fontChanged) && !(resolved && resolved.entry)
    };
  };
  const buildOverrideRun = (override, index) => {
    const fallbackRun = originalRuns[Math.min(index, Math.max(0, originalRuns.length - 1))] || originalRuns[0] || {};
    const resolvedFont = resolveOverrideFont(override, fallbackRun);
    const nextRun = {
      ...fallbackRun,
      id: Number.isFinite(Number(fallbackRun.id)) ? fallbackRun.id : `override-${index}`,
      sourceRunId: Number.isFinite(Number(fallbackRun.sourceRunId)) ? fallbackRun.sourceRunId : fallbackRun.id,
      text: String(override && override.text || ''),
      font: resolvedFont.key || String(fallbackRun.font || ''),
      fontDisplayName: String((override && override.fontDisplayName) || fallbackRun.fontDisplayName || resolvedFont.key || ''),
      fontSize: Number(override && override.fontSize) || Number(fallbackRun.fontSize) || 12,
      color: String((override && override.color) || fallbackRun.color || ''),
      charSpacing: (override && override.charSpacing != null) ? Number(override.charSpacing) : Number(fallbackRun.charSpacing || 0),
      wordSpacing: (override && override.wordSpacing != null) ? Number(override.wordSpacing) : Number(fallbackRun.wordSpacing || 0),
      __pdfRunOverride: true
    };
    if (resolvedFont.cssFamily) nextRun.__rebuiltCssFontFamily = resolvedFont.cssFamily;
    if (resolvedFont.visualOnly) nextRun.__rebuiltFontVisualOnly = true;
    if (resolvedFont.entry && resolvedFont.key) {
      line.__pdfFontCache = ensureLineFontCacheHasEntry(line, outputContainer, resolvedFont.key, resolvedFont.entry);
    }
    return nextRun;
  };
  const overrideRuns = runOverrides
    .filter((r) => r && String(r.text || '').length)
    .map((r, index) => buildOverrideRun(r, index));
  if (overrideRuns.length) {
    line.runs = overrideRuns;
    line.text = overrideRuns.map((run) => String(run.text || '')).join('');
    line.__pdfRunOverrides = runOverrides.map((r) => ({ ...r }));
    line.__rebuiltCssFontFamily = '';
    line.__rebuiltFontVisualOnly = overrideRuns.some((run) => !!run.__rebuiltFontVisualOnly);
    return;
  }
  const fontChange = runOverrides.find((r) => r && r.fontChanged && r.font);
  if (!fontChange) return;
  const requestedKey = String(fontChange.font);
  const resolved = lookupFontEntryAcrossCaches(requestedKey);
  const newKey = resolved && resolved.key ? String(resolved.key) : requestedKey;
  const currentKey = (Array.isArray(line.runs) && line.runs[0] && line.runs[0].font) || '';
  const applyBasicStyle = () => {
    if (!Array.isArray(line.runs) || !line.runs.length) {
      line.runs = [{ text: line.text || '', font: currentKey || newKey || requestedKey }];
    }
    for (const run of line.runs) {
      if (!run) continue;
      run.font = newKey || requestedKey;
      if (fontChange.fontDisplayName) run.fontDisplayName = fontChange.fontDisplayName;
      if (fontChange.fontFamily) run.__rebuiltCssFontFamily = fontChange.fontFamily;
      if (fontChange.fontSize) run.fontSize = fontChange.fontSize;
      if (fontChange.color) run.color = fontChange.color;
      run.__pdfRunOverride = true;
    }
    line.__pdfRunOverrides = [{
      ...fontChange,
      text: String(line.text || line.runs.map((run) => String(run && run.text || '')).join(''))
    }];
  };
  if (newKey === currentKey && !line.__rebuiltCssFontFamily) {
    applyBasicStyle();
    return;
  }
  const entry = resolved && resolved.entry;
  if (!entry) {
    applyBasicStyle();
    line.__rebuiltCssFontFamily = fontChange.fontFamily || fontChange.fontDisplayName || requestedKey;
    line.__rebuiltFontVisualOnly = true;
    return;
  }
  line.__rebuiltCssFontFamily = '';
  line.__rebuiltFontVisualOnly = false;
  line.__pdfFontCache = ensureLineFontCacheHasEntry(line, outputContainer, newKey, entry);
  if (!Array.isArray(line.runs) || !line.runs.length) {
    line.runs = [{ text: line.text || '', font: newKey }];
  } else {
    applyBasicStyle();
  }
}

function ensureLineRebuildSourceSnapshot(outputContainer, line) {
  if (!line) return;
  if (typeof line.__originalTextForRebuild !== 'string') {
    line.__originalTextForRebuild = typeof line.text === 'string' ? line.text : '';
  }
  if (!Array.isArray(line.__originalRunsForRebuild)) {
    line.__originalRunsForRebuild = Array.isArray(line.runs)
      ? line.runs.map((run) => ({
          text: typeof (run && run.text) === 'string' ? run.text : ''
        }))
      : [];
  }
  if (!Array.isArray(line.__originalGlyphPlacementsForRebuild)) {
    line.__originalGlyphPlacementsForRebuild = cloneGlyphPlacementsForRebuild(line.glyphPlacements);
  }
  if (!Array.isArray(line.__originalOperatorGroupsForRebuild)) {
    line.__originalOperatorGroupsForRebuild = Array.isArray(line.operatorGroups)
      ? line.operatorGroups.slice()
      : [];
  }
  if (!Array.isArray(line.__originalSelectionCharsForRebuild)) {
    line.__originalSelectionCharsForRebuild = cloneSelectionCharsForRebuild(getSelectionCharsForTextLine(outputContainer, line));
  }
}

function projectPointToLine(x, y, originX, originY, ux, uy) {
  return ((Number(x) || 0) - originX) * ux + ((Number(y) || 0) - originY) * uy;
}

function buildFallbackGlyphPlacementsFromOriginalLine(outputContainer, line, editedText) {
  if (!outputContainer || !line || typeof editedText !== 'string' || !editedText.length) return [];
  ensureLineRebuildSourceSnapshot(outputContainer, line);
  const sourcePlacements = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? line.__originalGlyphPlacementsForRebuild.filter((glyph) => glyph && glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6)
    : [];
  if (!sourcePlacements.length) return [];
  const selectionChars = Array.isArray(line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : getSelectionCharsForTextLine(outputContainer, line);
  if (!selectionChars.length) return [];
  const basePlacement = sourcePlacements[0];
  const baseMatrix = Array.isArray(basePlacement.matrix) ? basePlacement.matrix.slice(0, 6) : null;
  if (!baseMatrix) return [];
  const baselineX = Number(baseMatrix[0]) || 0;
  const baselineY = Number(baseMatrix[1]) || 0;
  const baselineLen = Math.hypot(baselineX, baselineY) || 1;
  const ux = baselineX / baselineLen;
  const uy = baselineY / baselineLen;
  const originX = Number(baseMatrix[4]) || 0;
  const originY = Number(baseMatrix[5]) || 0;
  const sourceChars = Array.from(String(line.__originalTextForRebuild || line.text || ''));
  if (!sourceChars.length) return [];

  const sourceItems = sourceChars.map((ch) => ({
    ch,
    placement: null,
    advance: 0
  }));
  let placementIndex = 0;
  for (let i = 0; i < sourceItems.length; i++) {
    if (!/\s/.test(sourceItems[i].ch) && placementIndex < sourcePlacements.length) {
      sourceItems[i].placement = sourcePlacements[placementIndex++];
    }
  }

  const widthWeights = sourceItems.map((_item, index) => {
    const rect = selectionChars[index] && selectionChars[index].rect;
    const width = Number(rect && rect.width);
    return Number.isFinite(width) && width > 0 ? width : 1;
  });
  const visibleIndexes = sourceItems
    .map((item, index) => (item.placement ? index : -1))
    .filter((index) => index >= 0);

  for (let vi = 0; vi < visibleIndexes.length; vi++) {
    const currentIndex = visibleIndexes[vi];
    const nextIndex = vi + 1 < visibleIndexes.length ? visibleIndexes[vi + 1] : -1;
    const currentPlacement = sourceItems[currentIndex].placement;
    const currentStart = projectPointToLine(
      currentPlacement.matrix[4],
      currentPlacement.matrix[5],
      originX,
      originY,
      ux,
      uy
    );
    let segmentAdvance = 0;
    if (nextIndex >= 0) {
      const nextPlacement = sourceItems[nextIndex].placement;
      const nextStart = projectPointToLine(
        nextPlacement.matrix[4],
        nextPlacement.matrix[5],
        originX,
        originY,
        ux,
        uy
      );
      segmentAdvance = Math.max(0, nextStart - currentStart);
    } else {
      const rect = selectionChars[currentIndex] && selectionChars[currentIndex].rect;
      segmentAdvance = Math.max(1, Number(rect && rect.width) || baselineLen * 0.6);
    }
    const endExclusive = nextIndex >= 0 ? nextIndex : (currentIndex + 1);
    let weightTotal = 0;
    for (let i = currentIndex; i < endExclusive; i++) {
      weightTotal += widthWeights[i] || 1;
    }
    if (!(weightTotal > 0)) weightTotal = Math.max(1, endExclusive - currentIndex);
    for (let i = currentIndex; i < endExclusive; i++) {
      const weight = widthWeights[i] || 1;
      sourceItems[i].advance = segmentAdvance * (weight / weightTotal);
    }
  }

  const glyphPools = new Map();
  let fallbackSpaceAdvance = 0;
  let visibleAdvanceTotal = 0;
  let visibleAdvanceCount = 0;
  for (const item of sourceItems) {
    if (/\s/.test(item.ch)) {
      if (item.advance > 0) fallbackSpaceAdvance = Math.max(fallbackSpaceAdvance, item.advance);
      continue;
    }
    if (!(item.advance > 0) || !item.placement || !item.placement.charId) continue;
    visibleAdvanceTotal += item.advance;
    visibleAdvanceCount++;
    const list = glyphPools.get(item.ch) || [];
    list.push({
      charId: item.placement.charId,
      advance: item.advance,
      color: item.placement.color || ((line.runs && line.runs[0] && line.runs[0].color) || '#000000')
    });
    glyphPools.set(item.ch, list);
  }

  if (!(fallbackSpaceAdvance > 0)) {
    fallbackSpaceAdvance = visibleAdvanceCount > 0
      ? (visibleAdvanceTotal / visibleAdvanceCount) * 0.5
      : Math.max(1, baselineLen * 0.25);
  }
  const averageAdvance = visibleAdvanceCount > 0
    ? (visibleAdvanceTotal / visibleAdvanceCount)
    : Math.max(1, fallbackSpaceAdvance);

  const placements = [];
  const poolIndexes = new Map();
  let cursor = 0;
  for (const ch of Array.from(editedText)) {
    if (/\s/.test(ch)) {
      cursor += fallbackSpaceAdvance;
      continue;
    }
    const pool = glyphPools.get(ch) || null;
    if (!pool || !pool.length) {
      cursor += averageAdvance;
      continue;
    }
    const nextPoolIndex = poolIndexes.get(ch) || 0;
    const sample = pool[nextPoolIndex % pool.length];
    poolIndexes.set(ch, nextPoolIndex + 1);
    placements.push({
      charId: sample.charId,
      matrix: [
        baseMatrix[0],
        baseMatrix[1],
        baseMatrix[2],
        baseMatrix[3],
        originX + ux * cursor,
        originY + uy * cursor
      ],
      color: sample.color || '#000000'
    });
    cursor += sample.advance || averageAdvance;
  }
  return placements;
}

function canvasHasVisiblePixels(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function' || !(canvas.width > 0) || !(canvas.height > 0)) return false;
  const ctx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
  if (!ctx) return false;
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = image && image.data;
  if (!data) return false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 0) return true;
  }
  return false;
}

function downsampleCanvas2xAverage(sourceCanvas, targetCanvas, targetCtx, targetWidth, targetHeight) {
  if (!sourceCanvas || !targetCanvas || !targetCtx) return false;
  if (sourceCanvas.width !== targetWidth * 2 || sourceCanvas.height !== targetHeight * 2) return false;
  const sourceCtx = sourceCanvas.getContext('2d', { alpha: true }) || sourceCanvas.getContext('2d');
  if (!sourceCtx) return false;
  const src = sourceCtx.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
  const out = targetCtx.createImageData(targetWidth, targetHeight);
  const s = src.data;
  const d = out.data;
  const sw = sourceCanvas.width;
  for (let y = 0; y < targetHeight; y++) {
    const sy = y * 2;
    for (let x = 0; x < targetWidth; x++) {
      const sx = x * 2;
      const i0 = (sy * sw + sx) * 4;
      const i1 = i0 + 4;
      const i2 = i0 + sw * 4;
      const i3 = i2 + 4;
      const o = (y * targetWidth + x) * 4;
      d[o] = (s[i0] + s[i1] + s[i2] + s[i3] + 2) >> 2;
      d[o + 1] = (s[i0 + 1] + s[i1 + 1] + s[i2 + 1] + s[i3 + 1] + 2) >> 2;
      d[o + 2] = (s[i0 + 2] + s[i1 + 2] + s[i2 + 2] + s[i3 + 2] + 2) >> 2;
      d[o + 3] = (s[i0 + 3] + s[i1 + 3] + s[i2 + 3] + s[i3 + 3] + 2) >> 2;
    }
  }
  targetCtx.putImageData(out, 0, 0);
  return true;
}

async function renderRebuiltTextboxCanvasLayer(outputContainer, line) {
  if (!outputContainer || !line || !Array.isArray(line.rebuiltOperatorGroups) || !line.rebuiltOperatorGroups.length) return null;
  if (typeof window === 'undefined' || typeof window.tokenize !== 'function' || typeof processCommands !== 'function' || typeof buildFontMapFromCache !== 'function') {
    return null;
  }
  const textLayerState = outputContainer.__pdfTextLayerState || null;
  const pageData = textLayerState && textLayerState.pageData ? textLayerState.pageData : null;
  if (!pageData || !(pageData.fontCache)) return null;
  const selectionModel = outputContainer.__pdfTextSelectionModel || null;
  const pageWidth = Number(selectionModel && selectionModel.pageWidth) || Number(pageData && pageData.width) || 0;
  const pageHeight = Number(selectionModel && selectionModel.pageHeight) || Number(pageData && pageData.height) || 0;
  const logicalHeight = Number(textLayerState && textLayerState.logicalHeight) || 0;
  const offsetX = Number(textLayerState && textLayerState.offsetX) || 0;
  const offsetY = Number(textLayerState && textLayerState.offsetY) || 0;
  const pageCanvas = outputContainer.querySelector('canvas.pdf-main-canvas');
  const scaleX = (pageCanvas && pageWidth > 0) ? ((Number(pageCanvas.width) || 0) / pageWidth) : 1;
  const scaleY = (pageCanvas && pageHeight > 0) ? ((Number(pageCanvas.height) || 0) / pageHeight) : 1;
  const left = Number(line.left) || 0;
  const top = Number(line.top) || 0;
  const width = Math.max(1, Number(line.width) || 1);
  const height = Math.max(1, Number(line.height) || 1);
  const widthPx = Math.max(1, Math.ceil(width * scaleX));
  const heightPx = Math.max(1, Math.ceil(height * scaleY));
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const rebuiltBlocks = Array.isArray(line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups.slice() : [];
  if (!hasTextboxTextPositioningOperator(rebuiltBlocks) && primaryRun) {
    const pdfX = (Number(primaryRun.x) || 0) + offsetX;
    const pdfY = logicalHeight + offsetY - (Number(primaryRun.y) || 0);
    rebuiltBlocks.splice(0, 0, `1 0 0 1 ${formatPdfNumber(pdfX)} ${formatPdfNumber(pdfY)} Tm`);
  }
  const hasExplicitBt = rebuiltBlocks.some((block) => String(block || '').trim() === 'BT');
  const hasExplicitEt = rebuiltBlocks.some((block) => String(block || '').trim() === 'ET');
  const source = hasExplicitBt && hasExplicitEt
    ? rebuiltBlocks.join('\n')
    : hasExplicitBt
      ? `${rebuiltBlocks.join('\n')}\nET`
      : `BT\n${rebuiltBlocks.join('\n')}\nET`;
  const tokens = window.tokenize(source);
  if (!Array.isArray(tokens) || !tokens.length) return null;
  const fonts = buildFontMapFromCache(line.__pdfFontCache || outputContainer.__pdfFontCache || pageData.fontCache || null);
  const seededFontName = primaryRun && typeof primaryRun.font === 'string' ? primaryRun.font : '';
  const seededFont = (seededFontName && fonts && fonts[seededFontName]) ? fonts[seededFontName] : null;
  const seededFontSize = Number(primaryRun && primaryRun.fontSize) || 0;
  const stageWidth = Math.max(widthPx, Math.ceil(Math.max(1, pageWidth) * scaleX));
  const stageHeight = Math.max(heightPx, Math.ceil(Math.max(1, pageHeight) * scaleY));
  const stageCanvas = document.createElement('canvas');
  stageCanvas.width = stageWidth;
  stageCanvas.height = stageHeight;
  const stageCtx = stageCanvas.getContext('2d', { alpha: true }) || stageCanvas.getContext('2d');
  if (!stageCtx) return null;
  const paintResources = (typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, stageCtx)
    : null;
  stageCtx.clearRect(0, 0, stageWidth, stageHeight);
  stageCtx.save();
  stageCtx.translate(0, stageCanvas.height);
  stageCtx.scale(scaleX, -scaleY);
  stageCtx.translate(-offsetX, -offsetY);
  try {
    await processCommands(
      tokens,
      stageCtx,
      stageCanvas,
      fonts,
      paintResources,
      [],
      {
        currentFont: seededFont,
        currentFontName: seededFontName,
        currentFontSize: seededFontSize
      },
      source,
      { layerMode: 'text' }
    );
  } finally {
    stageCtx.restore();
  }
  if (!canvasHasVisiblePixels(stageCanvas)) return null;

  // For center/right aligned text the rebuilt content may start to the left of
  // line.left (wider new text) or extend to the right beyond line.width (word-
  // spacing for justify, or shorter text shifted right for center/right). Use
  // the full column span so the crop always covers the rendered glyphs.
  const lineTextAlign = String(line && line.__pdfTextAlign || line && line.alignment || '').toLowerCase();
  const pdfFitWidth = Math.max(0, Number(line && line.__pdfFitWidth) || 0);
  let canvasLeft = left;
  let canvasWidth = width;
  if (pdfFitWidth > 0 && lineTextAlign && lineTextAlign !== 'left') {
    // Derive the column left edge from the original ink position + alignment.
    // For center: line.left = colLeft + (fitWidth - origInkW) / 2
    // For right:  line.left = colLeft + fitWidth - origInkW
    // For justify: line.left = colLeft (text already starts at column left)
    if (lineTextAlign === 'center') canvasLeft = left - (pdfFitWidth - width) / 2;
    else if (lineTextAlign === 'right') canvasLeft = left - pdfFitWidth + width;
    // else justify: canvasLeft = left
    canvasLeft = Math.max(0, canvasLeft);
    canvasWidth = pdfFitWidth;
  }
  // Crop with a small pixel gutter. Exact line bounds can clip antialiased
  // glyph edges, accents, descenders, or wider edited text after PDF operators
  // are replayed onto the stage canvas.
  const cropPadPx = Math.max(2, Math.ceil(Math.max(scaleX, scaleY) * 2));
  const rawCropX = Math.floor(canvasLeft * scaleX) - cropPadPx;
  const rawCropY = Math.floor(top * scaleY) - cropPadPx;
  const rawCropW = Math.ceil(canvasWidth * scaleX) + cropPadPx * 2;
  const rawCropH = heightPx + cropPadPx * 2;
  const cropX = Math.max(0, rawCropX);
  const cropY = Math.max(0, rawCropY);
  const cropW = Math.min(stageCanvas.width - cropX, rawCropW - (cropX - rawCropX));
  const cropH = Math.min(stageCanvas.height - cropY, rawCropH - (cropY - rawCropY));
  if (!(cropW > 0 && cropH > 0)) return null;
  const cssPadLeft = (cropX - Math.floor(canvasLeft * scaleX)) / Math.max(1, scaleX);
  const cssPadTop = (cropY - Math.floor(top * scaleY)) / Math.max(1, scaleY);
  const cssLeft = canvasLeft + cssPadLeft;
  const cssTop = top + cssPadTop;
  const cssWidth = cropW / Math.max(1, scaleX);
  const cssHeight = cropH / Math.max(1, scaleY);
  const canvas = document.createElement('canvas');
  canvas.className = 'custom-rebuilt-textbox-layer';
  canvas.dataset.lineId = String(line.id);
  canvas.style.position = 'absolute';
  canvas.style.left = `${cssLeft}px`;
  canvas.style.top = `${cssTop}px`;
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  canvas.style.pointerEvents = 'none';
  canvas.style.zIndex = '7';
  canvas.width = cropW;
  canvas.height = cropH;
  const ctx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, cropW, cropH);
  ctx.drawImage(stageCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
  return canvasHasVisiblePixels(canvas) ? canvas : null;
}

function renderCssRebuiltTextboxLayer(line) {
  if (!line || !line.id || typeof document === 'undefined') return null;
  const text = typeof line.rebuiltText === 'string' ? line.rebuiltText : '';
  if (!text.length) return null;
  const cssFontFamily = String(line.__rebuiltCssFontFamily || '').trim();
  if (!cssFontFamily) return null;
  const left = Number(line.left) || 0;
  const top = Number(line.top) || 0;
  const width = Math.max(1, Number(line.width) || 1);
  const height = Math.max(1, Number(line.height) || 1);
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Math.max(12, height * 0.82));
  const color = (primaryRun && primaryRun.color) || '#000000';

  const layer = document.createElement('div');
  layer.className = 'custom-rebuilt-textbox-layer';
  layer.dataset.lineId = String(line.id);
  layer.style.position = 'absolute';
  layer.style.left = `${left}px`;
  layer.style.top = `${top}px`;
  layer.style.width = `${width}px`;
  layer.style.minHeight = `${height}px`;
  layer.style.pointerEvents = 'none';
  layer.style.zIndex = '7';
  layer.style.overflow = 'visible';
  layer.style.whiteSpace = 'pre';
  layer.style.fontFamily = cssFontFamily;
  layer.style.fontSize = `${fontSize}px`;
  layer.style.lineHeight = String(Math.max(0.95, height / fontSize));
  layer.style.color = color;
  const align = String(line.__pdfTextAlign || line.alignment || '').toLowerCase();
  if (align && align !== 'left' && align !== 'justify') layer.style.textAlign = align;
  layer.textContent = text;
  return layer;
}

function renderJustifiedWordPositionLayer(line) {
  if (!line || !line.id || typeof document === 'undefined') return null;
  const text = typeof line.rebuiltText === 'string' ? line.rebuiltText : '';
  const words = text.trim().split(/\s+/).filter(Boolean);
  const runs = Array.isArray(line.runs) ? line.runs.filter((run) => run && String(run.text || '').trim()) : [];
  if (words.length < 2) return null;
  const left = Number(line.left) || 0;
  const top = Number(line.top) || 0;
  const width = Math.max(1, Number(line.__pdfFitWidth) || Number(line.width) || 1);
  const height = Math.max(1, Number(line.height) || 1);
  const primaryRun = runs[0] || (Array.isArray(line.runs) && line.runs[0]) || null;
  const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Math.max(12, height * 0.82));
  const fontFamily = (primaryRun && (primaryRun.fontDisplayName || primaryRun.fontFamily || primaryRun.font)) || 'Arial, sans-serif';
  const color = (primaryRun && primaryRun.color) || '#000000';
  const layer = document.createElement('div');
  layer.className = 'custom-rebuilt-textbox-layer';
  layer.dataset.lineId = String(line.id);
  layer.style.position = 'absolute';
  layer.style.left = `${left}px`;
  layer.style.top = `${top}px`;
  layer.style.width = `${width}px`;
  layer.style.height = `${height}px`;
  layer.style.pointerEvents = 'none';
  layer.style.zIndex = '7';
  layer.style.overflow = 'visible';
  layer.style.fontFamily = fontFamily;
  layer.style.fontSize = `${fontSize}px`;
  layer.style.lineHeight = `${Math.max(1, height)}px`;
  layer.style.color = color;
  layer.style.display = 'flex';
  layer.style.justifyContent = 'space-between';
  layer.style.alignItems = 'flex-start';
  layer.style.whiteSpace = 'pre';

  for (let i = 0; i < words.length; i++) {
    const span = document.createElement('span');
    span.textContent = words[i];
    span.style.whiteSpace = 'pre';
    layer.appendChild(span);
  }
  return layer;
}

async function renderRebuiltTextboxOverlay(outputContainer, line) {
  if (!outputContainer || !line || !line.id || typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return null;
  const text = typeof line.rebuiltText === 'string' ? line.rebuiltText : '';
  const existing = outputContainer.querySelector(`.custom-rebuilt-textbox-layer[data-line-id="${CSS.escape(String(line.id))}"]`);
  if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  if (!text.length) return null;
  if (Array.isArray(line.rebuiltOperatorGroups)
      && line.rebuiltOperatorGroups.length
      && String(line && (line.__pdfTextAlign || line.alignment) || '').toLowerCase() === 'justify') {
    const wordLayer = renderJustifiedWordPositionLayer(line);
    if (wordLayer) {
      line.rebuiltGlyphPlacements = [];
      outputContainer.appendChild(wordLayer);
      return wordLayer;
    }
  }
  if (line.__rebuiltCssFontFamily) {
    const cssLayer = renderCssRebuiltTextboxLayer(line);
    if (cssLayer) {
      line.rebuiltGlyphPlacements = [];
      outputContainer.appendChild(cssLayer);
      return cssLayer;
    }
  }
  ensureLineRebuildSourceSnapshot(outputContainer, line);
  const left = Number(line.left) || 0;
  const top = Number(line.top) || 0;
  const width = Math.max(1, Number(line.width) || 1);
  const height = Math.max(1, Number(line.height) || 1);
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Math.max(12, height * 0.82));
  const color = (primaryRun && primaryRun.color) || '#000000';
  const baseGlyphPlacement = Array.isArray(line.glyphPlacements) && line.glyphPlacements.length
    ? line.glyphPlacements.find((glyph) => glyph && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6)
    : null;
  const syntheticBaseMatrix = !baseGlyphPlacement
    ? buildSyntheticBaseGlyphMatrix(outputContainer, line, line.__pdfFontCache || outputContainer.__pdfFontCache || null)
    : null;
  const rebuiltGlyphData = typeof window !== 'undefined' && typeof window.buildRebuiltGlyphPlacements === 'function'
    ? window.buildRebuiltGlyphPlacements(
        line.__pdfFontCache || outputContainer.__pdfFontCache || null,
        primaryRun && primaryRun.font,
        text,
        {
          baseMatrix: baseGlyphPlacement && Array.isArray(baseGlyphPlacement.matrix)
            ? baseGlyphPlacement.matrix
            : syntheticBaseMatrix,
          fontSize,
          color,
          charSpacing: primaryRun && Number.isFinite(Number(primaryRun.charSpacing)) ? Number(primaryRun.charSpacing) : 0,
          wordSpacing: primaryRun && Number.isFinite(Number(primaryRun.wordSpacing)) ? Number(primaryRun.wordSpacing) : 0,
          advanceHints: buildRebuiltAdvanceHintsFromOriginalLine(outputContainer, line, text)
        }
      )
    : null;
  const rebuiltGlyphPlacements = rebuiltGlyphData && Array.isArray(rebuiltGlyphData.glyphPlacements)
    ? rebuiltGlyphData.glyphPlacements
    : [];
  const fallbackGlyphPlacements = buildFallbackGlyphPlacementsFromOriginalLine(outputContainer, line, text);
  const originalTextForRebuild = typeof line.__originalTextForRebuild === 'string' ? line.__originalTextForRebuild : '';
  const originalGlyphPlacements = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? cloneGlyphPlacementsForRebuild(line.__originalGlyphPlacementsForRebuild)
    : [];
  const tailTrimmedGlyphPlacements = buildTailTrimmedGlyphPlacementsFromOriginalLine(line, text);
  const prefixPreservedAppendedGlyphPlacements = buildPrefixPreservedAppendedGlyphPlacements(outputContainer, line, text);
  const hasSpaceWidthOverride = Number.isFinite(Number(line && line.__rebuiltSpaceWidthOverride))
    && Number(line.__rebuiltSpaceWidthOverride) > 0;
  const visibleEditedChars = Array.from(text).filter((ch) => !/\s/.test(ch)).length;
  let finalGlyphPlacements = [];
  if (!hasSpaceWidthOverride && originalTextForRebuild && text === originalTextForRebuild && originalGlyphPlacements.length) {
    finalGlyphPlacements = originalGlyphPlacements;
  } else if (!hasSpaceWidthOverride && prefixPreservedAppendedGlyphPlacements && prefixPreservedAppendedGlyphPlacements.length) {
    finalGlyphPlacements = prefixPreservedAppendedGlyphPlacements;
  } else if (!hasSpaceWidthOverride && tailTrimmedGlyphPlacements && tailTrimmedGlyphPlacements.length) {
    finalGlyphPlacements = tailTrimmedGlyphPlacements;
  } else if (
    rebuiltGlyphPlacements.length
    && (
      rebuiltGlyphPlacements.length >= visibleEditedChars
      || rebuiltGlyphPlacements.length >= fallbackGlyphPlacements.length
    )
  ) {
    finalGlyphPlacements = rebuiltGlyphPlacements;
  } else if (fallbackGlyphPlacements.length) {
    finalGlyphPlacements = fallbackGlyphPlacements;
  } else {
    finalGlyphPlacements = rebuiltGlyphPlacements;
  }
  line.rebuiltGlyphPlacements = finalGlyphPlacements.slice();
  line.rebuiltAdvance = rebuiltGlyphData && Number.isFinite(Number(rebuiltGlyphData.totalAdvance))
    ? Number(rebuiltGlyphData.totalAdvance)
    : 0;
  const textLayerState = outputContainer.__pdfTextLayerState || null;
  const logicalHeight = Number(textLayerState && textLayerState.logicalHeight) || 0;
  const offsetX = Number(textLayerState && textLayerState.offsetX) || 0;
  const offsetY = Number(textLayerState && textLayerState.offsetY) || 0;
  let layer = null;
  const rebuiltAlignMode = String(line && (line.__pdfTextAlign || line.alignment) || '').toLowerCase();
  const preferCanvasRebuiltLayer = Array.isArray(line.rebuiltOperatorGroups)
    && line.rebuiltOperatorGroups.length
    && rebuiltAlignMode
    && rebuiltAlignMode !== 'left';
  if (preferCanvasRebuiltLayer) {
    layer = await renderRebuiltTextboxCanvasLayer(outputContainer, line);
  }
  if (finalGlyphPlacements.length) {
    layer = layer || (typeof window !== 'undefined'
      && window.__pdfEditDom
      && typeof window.__pdfEditDom.createEditedTextboxDomLayer === 'function'
        ? window.__pdfEditDom.createEditedTextboxDomLayer(line, {
            logicalHeight,
            offsetX,
            offsetY,
            zIndex: 7
          })
        : null);
  }
  if (!layer && !finalGlyphPlacements.length) {
    layer = await renderRebuiltTextboxCanvasLayer(outputContainer, line);
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'custom-rebuilt-textbox-layer';
    layer.dataset.lineId = String(line.id);
    layer.style.position = 'absolute';
    layer.style.left = `${left}px`;
    layer.style.top = `${top}px`;
    layer.style.width = `${width}px`;
    layer.style.height = `${height}px`;
    layer.style.pointerEvents = 'none';
    layer.style.zIndex = '7';
    layer.style.overflow = 'visible';
    if (finalGlyphPlacements.length) {
      const svgLayer = renderTextboxRunsSvgLayer(
        {
          left,
          top,
          width,
          height,
          glyphPlacements: finalGlyphPlacements
        },
        {
          logicalHeight,
          offsetX,
          offsetY
        }
      );
      if (svgLayer) {
        svgLayer.style.left = '0';
        svgLayer.style.top = '0';
        svgLayer.style.width = `${width}px`;
        svgLayer.style.height = `${height}px`;
        svgLayer.style.zIndex = '0';
        svgLayer.style.pointerEvents = 'none';
        layer.appendChild(svgLayer);
      }
    }
  }
  if (!layer) return null;
  outputContainer.appendChild(layer);
  if (outputContainer.__committedOverlayLineIds && outputContainer.__committedOverlayLineIds.has(String(line.id))) {
    layer.style.visibility = 'hidden';
  }
  return layer;
}

function syncRebuiltTextboxOverlays(outputContainer) {
  if (!outputContainer) return;
  clearRebuiltTextboxOverlays(outputContainer);
  const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
  const committedIds = outputContainer.__committedOverlayLineIds;
  for (const line of lines) {
    if (!line || typeof line.rebuiltText !== 'string') continue;
    renderRebuiltTextboxOverlay(outputContainer, line);
    syncTextboxCanvasVisibility(outputContainer, line.id, true);
    if (line.rebuiltText.length) {
      const isCommittedOverlay = !!(committedIds && committedIds.has(String(line.id)));
      syncRebuiltTextboxVisibility(outputContainer, line.id, isCommittedOverlay || !!line.hidden);
    }
  }
  // Hide original textbox layers for all committed-overlay lines (including
  // unchanged lines in a multi-line group that have no rebuiltText).
  if (committedIds && committedIds.size) {
    for (const id of committedIds) {
      syncTextboxCanvasVisibility(outputContainer, id, true);
    }
  }
}

async function renderTextRunsStageCanvas(stageCanvas, pageData, viewportWrapper, renderState, onlyRunIds = null, textCollector = null) {
  if (!stageCanvas) return null;
  const stageCtx = stageCanvas.getContext('2d', { alpha: true }) || stageCanvas.getContext('2d');
  if (!stageCtx) return null;
  const {
    width,
    height,
    logicalWidth,
    logicalHeight,
    pageRotation,
    originalWidth,
    scaleX,
    scaleY,
    offsetX,
    offsetY,
    tokens,
    fonts,
    tokenSource
  } = renderState || {};
  if (!(width > 0) || !(height > 0)) return null;
  stageCanvas.width = width;
  stageCanvas.height = height;
  const stagePaintResources = (typeof window !== 'undefined' && typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, stageCtx)
    : null;
  stageCtx.imageSmoothingEnabled = true;
  if (stageCtx.imageSmoothingQuality) stageCtx.imageSmoothingQuality = 'high';
  stageCtx.setTransform(1, 0, 0, 1, 0, 0);
  stageCtx.clearRect(0, 0, stageCanvas.width, stageCanvas.height);
  const operatorGroupsByRunId = textCollector && Array.isArray(textCollector) ? new Map() : null;
  stageCtx.save();
  // Same direct-affine mapping as the main render path: content is in unrotated
  // user space and /Rotate is applied here (canvas already dimension-swapped).
  if (pageRotation === 90) {
    stageCtx.setTransform(0, scaleY, scaleX, 0, 0, 0);
  } else if (pageRotation === 180) {
    stageCtx.setTransform(-scaleX, 0, 0, scaleY, stageCanvas.width, 0);
  } else if (pageRotation === 270) {
    stageCtx.setTransform(0, -scaleY, -scaleX, 0, stageCanvas.width, stageCanvas.height);
  } else {
    stageCtx.translate(0, stageCanvas.height);
    stageCtx.scale(scaleX, -scaleY);
  }
  if (offsetX !== 0 || offsetY !== 0) {
    stageCtx.translate(-offsetX, -offsetY);
  }
  try {
    await processCommands(
      tokens,
      stageCtx,
      stageCanvas,
      fonts,
      stagePaintResources,
      textCollector,
      null,
      tokenSource,
      {
        layerMode: 'text',
        onlyRunIds: onlyRunIds && onlyRunIds.size ? onlyRunIds : null,
        operatorGroupsByRunId
      }
    );
  } finally {
    stageCtx.restore();
  }
  if (operatorGroupsByRunId && Array.isArray(textCollector) && textCollector.length) {
    for (const run of textCollector) {
      if (!run || !Number.isFinite(Number(run.sourceRunId))) continue;
      const groups = operatorGroupsByRunId.get(Number(run.sourceRunId));
      if (!groups || !groups.length) continue;
      run.operatorGroups = groups.slice();
    }
  }
  return stageCanvas;
}

async function renderTextboxRunsCanvas(targetCanvas, pageData, renderState, rect) {
  if (!targetCanvas || !rect || !renderState) return false;
  const {
    logicalHeight,
    pageRotation,
    scaleX,
    scaleY,
    offsetX,
    offsetY,
    tokens,
    fonts,
    tokenSource
  } = renderState;
  const onlyRunIds = new Set(Array.isArray(rect.sourceRunIds) ? rect.sourceRunIds : []);
  if (!onlyRunIds.size) return false;
  const widthPx = Math.max(1, Math.ceil((Number(rect.width) || 0) * scaleX));
  const heightPx = Math.max(1, Math.ceil((Number(rect.height) || 0) * scaleY));
  if (!(widthPx > 0) || !(heightPx > 0)) return false;
  const ctx = targetCanvas.getContext('2d', { alpha: true }) || targetCanvas.getContext('2d');
  if (!ctx) return false;
  targetCanvas.width = widthPx;
  targetCanvas.height = heightPx;
  ctx.clearRect(0, 0, widthPx, heightPx);
  if (pageRotation !== 0) {
    return false;
  }
  const paintResources = (typeof window !== 'undefined' && typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, ctx)
    : null;
  ctx.imageSmoothingEnabled = true;
  if (ctx.imageSmoothingQuality) ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, widthPx, heightPx);
  ctx.save();
  const left = Number(rect.left) || 0;
  const top = Number(rect.top) || 0;
  const height = Number(rect.height) || 0;
  const bottomPdf = logicalHeight - top - height;
  ctx.translate(0, targetCanvas.height);
  ctx.scale(scaleX, -scaleY);
  ctx.translate(-(offsetX + left), -(offsetY + bottomPdf));
  try {
    await processCommands(
      tokens,
      ctx,
      targetCanvas,
      fonts,
      paintResources,
      [],
      null,
      tokenSource,
      {
        layerMode: 'text',
        onlyRunIds
      }
    );
  } finally {
    ctx.restore();
  }
  return true;
}

function setTextboxCanvasHiddenState(layer, hidden) {
  if (!layer) return;
  const isHidden = !!hidden;
  layer.dataset.hidden = isHidden ? 'true' : 'false';
  layer.style.visibility = isHidden ? 'hidden' : 'visible';
}

function syncTextboxCanvasVisibility(outputContainer, lineId, hidden) {
  if (!outputContainer || lineId == null || typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return false;
  const layers = outputContainer.querySelectorAll(`${getTextboxLayerSelector()}[data-line-id="${CSS.escape(String(lineId))}"]`);
  for (const layer of layers) setTextboxCanvasHiddenState(layer, hidden);
  // Don't try to selectively hide individual lines in multi-line canvases (data-line-ids)
  // because we can't partially hide/show parts of a canvas. Only single-line canvases are supported.
  return layers.length > 0;
}

async function renderTextboxLayerCanvases(outputContainer, sourceCanvas, textboxRects, scaleX, scaleY, isolatedRenderFactory = null, renderState = null) {
  if (!outputContainer || !Array.isArray(textboxRects) || !textboxRects.length) return [];
  const created = [];
  // Vector-only rendering: a line without glyph data produces no new layer, so
  // we must keep its prior layer alive across re-renders. Always preserve
  // unmatched layers to avoid silently dropping text after partial refreshes
  // (e.g. selection-triggered text-layer rerenders).
  const preserveUnmatched = true;
  for (let i = 0; i < textboxRects.length; i++) {
    const rect = textboxRects[i];
    const left = Math.max(0, Number(rect && rect.left) || 0);
    const top = Math.max(0, Number(rect && rect.top) || 0);
    const width = Math.max(0, Number(rect && rect.width) || 0);
    const height = Math.max(0, Number(rect && rect.height) || 0);
    if (!(width > 0.5 && height > 0.5)) continue;
    let hidden = !!(rect && rect.hidden);
    if (!hidden && typeof window !== 'undefined' && typeof window.__pdfIsLineEditingHidden === 'function') {
      const probeIds = (rect && Array.isArray(rect.lineIds) && rect.lineIds.length)
        ? rect.lineIds
        : (rect && rect.lineId != null ? [rect.lineId] : []);
      if (probeIds.length && window.__pdfIsLineEditingHidden(probeIds)) hidden = true;
    }
    let layer = renderTextboxRunsSvgLayer(rect, renderState);
    if (!layer) {
      // No vector glyph data — fall back to the PDF's own canvas pipeline via
      // isolatedRenderFactory. This renders with the PDF's real fonts (never
      // a system-font fallback). Skip if the factory isn't supplied or fails.
      if (typeof isolatedRenderFactory !== 'function') continue;
      const sw = Math.max(1, Math.ceil(width * scaleX));
      const sh = Math.max(1, Math.ceil(height * scaleY));
      const canvas = document.createElement('canvas');
      canvas.style.position = 'absolute';
      canvas.style.left = `${left}px`;
      canvas.style.top = `${top}px`;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      canvas.style.pointerEvents = 'none';
      canvas.style.zIndex = '4';
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
      if (!ctx) continue;
      ctx.clearRect(0, 0, sw, sh);
      let renderedDirectly = false;
      try {
        renderedDirectly = !!(await isolatedRenderFactory(canvas, rect));
      } catch (_) {
        renderedDirectly = false;
      }
      if (!renderedDirectly) continue;
      canvas.style.imageRendering = 'auto';
      layer = canvas;
    }
    layer.classList.add('custom-textbox-layer');
    layer.dataset.renderRole = 'textbox';
    layer.dataset.textboxIndex = String(i);
    if (rect && rect.lineId != null) {
      layer.dataset.lineId = String(rect.lineId);
    }
    if (rect && Array.isArray(rect.lineIds) && rect.lineIds.length) {
      layer.dataset.lineIds = JSON.stringify(rect.lineIds.map((id) => String(id)));
    }
    if (rect && typeof rect.text === 'string' && rect.text) {
      layer.dataset.text = rect.text;
    }
    setTextboxCanvasHiddenState(layer, hidden);
    created.push(layer);
  }
  return swapTextboxLayerCanvases(outputContainer, created, { preserveUnmatched });
}

function buildStableTextLineObjects(model) {
  const empty = [];
  if (!model || !Array.isArray(model.runs) || !model.runs.length) return empty;
  const chars = Array.isArray(model.chars) ? model.chars : [];
  const LN = (typeof window !== 'undefined' && window.__pdfLineNormalize) || null;
  const filteredRuns = model.runs
    .filter((run) => run && !run.__editorHidden && typeof run.text === 'string' && run.text.trim().length);
  if (!filteredRuns.length) return empty;
  const heights = filteredRuns
    .map((run) => Number(run.fontSize))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const medianHeight = heights.length
    ? (heights[Math.floor((heights.length - 1) / 2)] + heights[Math.floor(heights.length / 2)]) * 0.5
    : 12;
  // Engine-invariant baseline tolerance (shared with the converter + edit
  // recognizers). Used both as the same-line clustering tolerance and the
  // sort tie-break so reading order and line grouping agree.
  const lineTol = LN ? LN.baselineTolerance(medianHeight) : Math.max(1.5, medianHeight * 0.4);
  const runs = filteredRuns
    .slice()
    .sort((a, b) => {
      const dy = (Number(a.y) || 0) - (Number(b.y) || 0);
      if (Math.abs(dy) > lineTol) return dy;
      return (Number(a.x) || 0) - (Number(b.x) || 0);
    });
	  const lines = [];
	  let current = null;
	  const runRightById = new Map();
	  const runCharsById = new Map();
	  for (const ch of chars) {
	    if (!ch || !ch.rect) continue;
	    const right = Number(ch.rect.right);
	    const ids = [Number(ch.runId), Number(ch.sourceRunId)].filter(Number.isFinite);
	    for (const id of ids) {
	      if (Number.isFinite(right)) {
	        runRightById.set(id, Math.max(runRightById.get(id) || -Infinity, right));
	      }
	      if (!runCharsById.has(id)) runCharsById.set(id, []);
	      runCharsById.get(id).push(ch);
	    }
	  }
  const getRunX = (run) => Number(run && run.x) || 0;
  const getRunRight = (run) => {
    const x = getRunX(run);
    const width = Number(run && run.width);
    if (Number.isFinite(width) && width > 0) return x + width;
    const bounds = run && run.bounds;
    if (bounds && Number.isFinite(Number(bounds.right))) return Number(bounds.right);
    const runId = Number(run && run.id);
    if (Number.isFinite(runId) && Number.isFinite(runRightById.get(runId))) return runRightById.get(runId);
    const sourceRunId = Number(run && run.sourceRunId);
    if (Number.isFinite(sourceRunId) && Number.isFinite(runRightById.get(sourceRunId))) return runRightById.get(sourceRunId);
    const text = String(run && run.text || '');
    const fontSize = Number(run && run.fontSize) || medianHeight || 12;
	    if (text) return x + Math.max(fontSize * 0.25, text.length * fontSize * 0.45);
	    return x;
	  };
	  const getRunIds = (run) => {
	    const ids = [Number(run && run.id), Number(run && run.sourceRunId)].filter(Number.isFinite);
	    return Array.from(new Set(ids));
	  };
	  const getRunChars = (run) => {
	    const out = [];
	    const seen = new Set();
	    for (const id of getRunIds(run)) {
	      const list = runCharsById.get(id) || [];
	      for (const ch of list) {
	        const key = `${Number(ch.runId)}:${Number(ch.index)}:${Number(ch.order)}`;
	        if (seen.has(key)) continue;
	        seen.add(key);
	        out.push(ch);
	      }
	    }
	    return out;
	  };
	  const estimateWordSpacing = (prevRun, run) => {
	    const values = [];
	    for (const source of [getRunChars(prevRun), getRunChars(run)]) {
	      for (const ch of source) {
	        if (String(ch && ch.ch || '') !== ' ' || !ch.rect) continue;
	        const width = Number(ch.rect.width);
	        if (Number.isFinite(width) && width > 0) values.push(width);
	      }
	    }
	    if (values.length) {
	      values.sort((a, b) => a - b);
	      const mid = Math.floor(values.length / 2);
	      return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) * 0.5;
	    }
	    const pdfSpacing = Math.max(
	      Number(prevRun && prevRun.wordSpacing) || 0,
	      Number(run && run.wordSpacing) || 0
	    );
	    if (pdfSpacing > 0) return pdfSpacing;
	    const charWidths = [];
	    for (const source of [getRunChars(prevRun), getRunChars(run)]) {
	      for (const ch of source) {
	        if (!ch || !ch.rect || String(ch.ch || '') === ' ') continue;
	        const width = Number(ch.rect.width);
	        if (Number.isFinite(width) && width > 0) charWidths.push(width);
	      }
	    }
	    if (!charWidths.length) return 0;
	    charWidths.sort((a, b) => a - b);
	    const mid = Math.floor(charWidths.length / 2);
	    const medianChar = charWidths.length % 2 ? charWidths[mid] : (charWidths[mid - 1] + charWidths[mid]) * 0.5;
	    return medianChar * 0.55;
	  };
	  const shouldSplitSameBaselineRun = (prevRun, run) => {
	    if (!prevRun || !run) return false;
	    const fontA = Number(prevRun.fontSize) || medianHeight;
	    const fontB = Number(run.fontSize) || medianHeight;
	    const maxFont = Math.max(fontA, fontB, medianHeight, 1);
	    const gap = getRunX(run) - getRunRight(prevRun);
	    if (!Number.isFinite(gap) || gap <= 0) return false;
	    return gap > (LN ? LN.sameBaselineSplitGap(maxFont) : maxFont * 10.0);
	  };
  const finalize = () => {
    if (!current || !current.runs.length) return;
    current.runs.sort((a, b) => (Number(a.x) || 0) - (Number(b.x) || 0));
    current.text = composeTextFromCharRuns(current.runs);
    if (!current.text.trim().length) {
      current = null;
      return;
    }
    current.runIds = current.runs
      .map((run) => Number(run.id))
      .filter((v) => Number.isFinite(v));
    current.sourceRunIds = current.runs
      .map((run) => Number(run.sourceRunId))
      .filter((v) => Number.isFinite(v));
    current.primarySourceRunId = current.sourceRunIds.length ? current.sourceRunIds[0] : null;
    current.hidden = false;
    current.charIds = current.runs.flatMap((run) => Array.isArray(run.charIds) ? run.charIds : []);
    current.glyphPlacements = current.runs.flatMap((run) => Array.isArray(run.glyphPlacements) ? run.glyphPlacements : []);
    current.operatorGroups = current.runs.flatMap((run) => {
      const g = Array.isArray(run.operatorGroups) ? run.operatorGroups : [];
      return g.length ? ['BT', ...g, 'ET'] : [];
    });
    const directionRuns = current.runs.filter((run) => Number.isFinite(Number(run.ux)) && Number.isFinite(Number(run.uy)));
    if (directionRuns.length) {
      const ux = directionRuns.reduce((sum, run) => sum + Number(run.ux || 0), 0) / directionRuns.length;
      const uy = directionRuns.reduce((sum, run) => sum + Number(run.uy || 0), 0) / directionRuns.length;
      current.rotationDeg = Math.atan2(uy, ux) * (180 / Math.PI);
    } else {
      current.rotationDeg = 0;
    }
    const lineChars = chars.filter((ch) => current.runIds.includes(Number(ch && ch.runId)) && ch && ch.rect);
    if (lineChars.length) {
      const inkChars = lineChars.filter((ch) => /\S/.test(String(ch && ch.ch || '')));
      const boundsChars = inkChars.length ? inkChars : lineChars;
      const left = Math.min(...boundsChars.map((ch) => Number(ch.rect.left) || 0));
      const top = Math.min(...boundsChars.map((ch) => Number(ch.rect.top) || 0));
      const right = Math.max(...boundsChars.map((ch) => Number(ch.rect.right) || 0));
      const bottom = Math.max(...boundsChars.map((ch) => Number(ch.rect.bottom) || 0));
      current.left = left;
      current.top = top;
      current.width = Math.max(0, right - left);
      current.height = Math.max(0, bottom - top);
      // Per-char source streams (Skia etc.) contain no space glyphs — words
      // are separated purely by glyph positioning, so the run-joined text
      // reads "Dateofissue:". Saves that re-encode line.text into fresh glyph
      // runs then lose the word gaps both visually and for extraction. When
      // the char rects reveal gaps the run text doesn't show, prefer the
      // gap-inferred composition (same glyphs, with spaces).
      if (current.text && !/\s/.test(current.text)) {
        const orderedChars = lineChars.slice().sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
        const charText = composeTextFromSelectedChars(orderedChars).replace(/\n+/g, ' ');
        if (charText && /\S\s+\S/.test(charText)
            && charText.replace(/\s+/g, '') === current.text.replace(/\s+/g, '')) {
          current.text = charText;
        }
      }
    } else {
      current.left = current.x;
      current.top = current.y - 12;
      current.width = 1;
      current.height = 16;
    }
    lines.push(current);
    current = null;
  };
  for (const run of runs) {
    const y = Number(run.y) || 0;
    const prevRun = current && current.runs.length ? current.runs[current.runs.length - 1] : null;
    const screenTop = run && run.rect && Number.isFinite(Number(run.rect.top)) ? Number(run.rect.top) : null;
    const prevScreenTop = prevRun && prevRun.rect && Number.isFinite(Number(prevRun.rect.top)) ? Number(prevRun.rect.top) : null;
    const screenSplit = screenTop != null && prevScreenTop != null
      && Math.abs(screenTop - prevScreenTop) > Math.max(medianHeight * 0.5, 4);
    if (!current || Math.abs(y - current.y) > lineTol || shouldSplitSameBaselineRun(prevRun, run) || screenSplit) {
      finalize();
      current = {
        id: `line-${lines.length}`,
        y,
        x: Number(run.x) || 0,
        runs: [run]
      };
    } else {
      current.runs.push(run);
      current.y = ((current.y * (current.runs.length - 1)) + y) / current.runs.length;
      current.x = Math.min(current.x, Number(run.x) || 0);
    }
  }
  finalize();
  const splitByShowOps = splitLinesAtOverlappingShowOperators(lines, chars);
  const splitLines = splitLinesAtColumnGaps(splitByShowOps, chars, medianHeight);
  applyStableLineAlignment(splitLines, Number(model.pageWidth) || 0);
  return splitLines;
}

function showOperatorSignatureForRun(run) {
  const groups = Array.isArray(run && run.operatorGroups) ? run.operatorGroups : [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const text = String(groups[i] || '').trim();
    if (/\b(?:Tj|TJ|'|")\s*$/.test(text)) return text;
  }
  return '';
}

function splitLinesAtOverlappingShowOperators(lines, chars) {
  if (!Array.isArray(lines) || !lines.length) return lines || [];
  const charsByRunId = new Map();
  if (Array.isArray(chars)) {
    for (const ch of chars) {
      if (!ch || !ch.rect) continue;
      const id = Number(ch.runId);
      if (!Number.isFinite(id)) continue;
      if (!charsByRunId.has(id)) charsByRunId.set(id, []);
      charsByRunId.get(id).push(ch);
    }
  }
  const uniqueCharsForRuns = (runs) => {
    const out = [];
    const seen = new Set();
    for (const run of runs) {
      const id = Number(run && run.id);
      if (!Number.isFinite(id)) continue;
      const list = charsByRunId.get(id) || [];
      for (const ch of list) {
        const key = `${Number(ch.runId)}:${Number(ch.index)}:${Number(ch.order)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(ch);
      }
    }
    return out;
  };
  const rangeForRuns = (runs) => {
    const runChars = uniqueCharsForRuns(runs);
    if (runChars.length) {
      return {
        left: Math.min(...runChars.map((ch) => Number(ch.rect.left) || 0)),
        top: Math.min(...runChars.map((ch) => Number(ch.rect.top) || 0)),
        right: Math.max(...runChars.map((ch) => Number(ch.rect.right) || 0)),
        bottom: Math.max(...runChars.map((ch) => Number(ch.rect.bottom) || 0)),
        chars: runChars
      };
    }
    const left = Math.min(...runs.map((run) => Number(run && run.x)).filter(Number.isFinite));
    const right = Math.max(...runs.map((run) => {
      const x = Number(run && run.x);
      const w = Number(run && run.width);
      return Number.isFinite(x) ? x + (Number.isFinite(w) && w > 0 ? w : 0) : NaN;
    }).filter(Number.isFinite));
    return {
      left,
      top: NaN,
      right,
      bottom: NaN,
      chars: []
    };
  };
  const out = [];
  for (const line of lines) {
    const runs = Array.isArray(line && line.runs) ? line.runs : [];
    if (runs.length < 2) { out.push(line); continue; }
    const groups = [];
    const bySig = new Map();
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      const sig = showOperatorSignatureForRun(run);
      if (!sig) continue;
      let group = bySig.get(sig);
      if (!group) {
        group = { sig, firstIndex: i, runs: [] };
        bySig.set(sig, group);
        groups.push(group);
      }
      group.runs.push(run);
    }
    const lineText = String(line && line.text || '').trim();
    if (groups.length < 2 || groups.length > 6 || (!/\s/.test(lineText) && lineText.length <= 24)) { out.push(line); continue; }
    for (const group of groups) group.range = rangeForRuns(group.runs);
    let hasOverlappingShowOps = false;
    for (let i = 0; i < groups.length && !hasOverlappingShowOps; i++) {
      const a = groups[i].range;
      if (!a || !Number.isFinite(a.left) || !Number.isFinite(a.right)) continue;
      for (let j = i + 1; j < groups.length; j++) {
        const b = groups[j].range;
        if (!b || !Number.isFinite(b.left) || !Number.isFinite(b.right)) continue;
        // A genuine overprint (fake-bold double draw) paints the SAME text at
        // virtually the same spot — both edges coincide. A plain range-overlap
        // test also fires for per-char lines whose repeated glyphs ('0', '1',
        // ':' in "05-01 00:00  06-01 00:00") share a show-op signature: their
        // signature groups interleave across the row and "overlap" while
        // being completely different text — splitting them shreds the line.
        const minWidth = Math.min(Math.max(1, a.right - a.left), Math.max(1, b.right - b.left));
        const edgeTol = Math.max(2.5, minWidth * 0.08);
        if (Math.abs(a.left - b.left) <= edgeTol && Math.abs(a.right - b.right) <= edgeTol) {
          hasOverlappingShowOps = true;
          break;
        }
      }
    }
    if (!hasOverlappingShowOps) { out.push(line); continue; }
    groups.sort((a, b) => {
      const ax = Number(a.range && a.range.left);
      const bx = Number(b.range && b.range.left);
      if (Number.isFinite(ax) && Number.isFinite(bx) && Math.abs(ax - bx) > 0.5) return ax - bx;
      return a.firstIndex - b.firstIndex;
    });
    for (const group of groups) {
      const r = group.range || {};
      const groupRuns = group.runs.slice().sort((a, b) => (Number(a.x) || 0) - (Number(b.x) || 0));
      const runIds = groupRuns.map((run) => Number(run.id)).filter(Number.isFinite);
      const sourceRunIds = groupRuns.map((run) => Number(run.sourceRunId)).filter(Number.isFinite);
      const idSet = new Set(runIds.concat(sourceRunIds));
      const placements = Array.isArray(line.glyphPlacements)
        ? line.glyphPlacements.filter((p) => {
          const rid = Number(p && p.runId);
          const src = Number(p && p.sourceRunId);
          return (Number.isFinite(rid) && idSet.has(rid)) || (Number.isFinite(src) && idSet.has(src));
        })
        : [];
      out.push({
        ...line,
        id: `${line.id}-op${group.firstIndex}`,
        runs: groupRuns,
        runIds,
        sourceRunIds,
        primarySourceRunId: sourceRunIds.length ? sourceRunIds[0] : null,
        text: composeTextFromCharRuns(groupRuns),
        left: Number.isFinite(r.left) ? r.left : line.left,
        top: Number.isFinite(r.top) ? r.top : line.top,
        width: Number.isFinite(r.left) && Number.isFinite(r.right) ? Math.max(0, r.right - r.left) : line.width,
        height: Number.isFinite(r.top) && Number.isFinite(r.bottom) ? Math.max(0, r.bottom - r.top) : line.height,
        x: Number.isFinite(r.left) ? r.left : line.x,
        glyphPlacements: placements,
        operatorGroups: groupRuns.flatMap((run) => {
          const g = Array.isArray(run.operatorGroups) ? run.operatorGroups : [];
          return g.length ? ['BT', ...g, 'ET'] : [];
        })
      });
    }
  }
  return out;
}

// Some PDFs emit a single text-run (or BT/ET block) that writes to both
// columns of a two-column layout (typically via a big Tm jump mid-line).
// Run-level splitting in buildStableTextLineObjects can't detect this —
// a single run holds chars at both x~70 and x~320. Here we post-process
// each line, look at char rects, and if the biggest inter-char X gap
// exceeds the column-gap threshold, we split the line in two.
// Page-level column gutter detection. A per-line gap threshold alone cannot
// recognize narrow gutters (~20px on letter-size two-column layouts) without
// also splitting ordinary wide word gaps. But narrow gaps become safe to act
// on when the whole page agrees: a vertical whitespace channel that nearly no
// line puts ink into, with several lines living entirely on each side, is a
// column gutter — any line whose own internal whitespace covers that channel
// is a bridged line that should be split there.
function detectPageColumnGutters(lineExtents, medianHeight) {
  const rows = lineExtents.filter((r) => r && r.chars.length
    && Number.isFinite(r.left) && Number.isFinite(r.right) && r.right - r.left > 1);
  if (rows.length < 8) return [];
  const binSize = 2;
  let minLeft = Infinity;
  let maxRight = -Infinity;
  for (const row of rows) {
    if (row.left < minLeft) minLeft = row.left;
    if (row.right > maxRight) maxRight = row.right;
  }
  const span = maxRight - minLeft;
  // Corrupt glyph coordinates can blow the span up to millions of px;
  // a histogram over that range would hang the render. Bail out instead —
  // no gutters just means no extra splitting.
  if (!Number.isFinite(span) || span < 120 || span > 20000) return [];
  const binCount = Math.max(1, Math.ceil(span / binSize) + 1);
  const occCount = new Uint16Array(binCount);
  const stamp = new Int32Array(binCount);
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const token = rowIndex + 1;
    for (const ch of rows[rowIndex].chars) {
      const l = Number(ch.rect.left);
      const r = Number(ch.rect.right);
      if (!Number.isFinite(l)) continue;
      const right = Number.isFinite(r) ? r : l;
      const b0 = Math.max(0, Math.floor((l - minLeft) / binSize));
      const b1 = Math.min(binCount - 1, Math.floor((right - minLeft) / binSize));
      for (let b = b0; b <= b1; b++) {
        if (stamp[b] !== token) { stamp[b] = token; occCount[b]++; }
      }
    }
  }
  const occTol = Math.max(1, Math.round(rows.length * 0.05));
  const minGutterWidth = Math.max(7, (Number(medianHeight) || 10) * 0.5);
  const minSideWidth = Math.max(50, (Number(medianHeight) || 10) * 3);
  const gutters = [];
  let runLen = 0;
  let runStart = -1;
  const flushRun = (endBin) => {
    if (runLen <= 0) return;
    const start = minLeft + runStart * binSize;
    const end = minLeft + endBin * binSize;
    runLen = 0;
    if (end - start < minGutterWidth) return;
    if (start - minLeft < minSideWidth || maxRight - end < minSideWidth) return;
    let fullyLeft = 0;
    let fullyRight = 0;
    let crossing = 0;
    for (const row of rows) {
      if (row.right <= start + 2) fullyLeft++;
      else if (row.left >= end - 2) fullyRight++;
      else if (row.left < start - 2 && row.right > end + 2) crossing++;
    }
    // Either several lines live entirely on each side of the channel, or —
    // when every baseline is shared so no line stays on one side — many
    // lines cross it cleanly (ink on both sides, none inside) and the
    // channel sits deep inside the text span rather than near an edge.
    const sideEvidence = fullyLeft >= 3 && fullyRight >= 3;
    const crossEvidence = crossing >= Math.max(4, Math.round(rows.length * 0.15))
      && start - minLeft >= Math.max(minSideWidth, span * 0.18)
      && maxRight - end >= Math.max(minSideWidth, span * 0.18);
    if (!sideEvidence && !crossEvidence) return;
    gutters.push({ start, end });
  };
  for (let b = 0; b < binCount; b++) {
    if (occCount[b] <= occTol) {
      if (runLen === 0) runStart = b;
      runLen++;
    } else {
      flushRun(b);
    }
  }
  flushRun(binCount);
  return gutters;
}

function splitLinesAtColumnGaps(lines, chars, medianHeight, pageGutters = null) {
  if (!Array.isArray(lines) || !lines.length) return lines || [];
  const charsByRunId = new Map();
  if (Array.isArray(chars)) {
    for (const ch of chars) {
      if (!ch || !ch.rect) continue;
      const id = Number(ch.runId);
      if (!Number.isFinite(id)) continue;
      if (!charsByRunId.has(id)) charsByRunId.set(id, []);
      charsByRunId.get(id).push(ch);
    }
  }
  const lineCharsFor = (line) => {
    const lineChars = [];
    if (!line || !Array.isArray(line.runs)) return lineChars;
    const seen = new Set();
    for (const run of line.runs) {
      const id = Number(run && run.id);
      if (!Number.isFinite(id)) continue;
      const list = charsByRunId.get(id);
      if (!list) continue;
      for (const ch of list) {
        const key = `${Number(ch.runId)}:${Number(ch.index)}:${Number(ch.order)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lineChars.push(ch);
      }
    }
    return lineChars;
  };
  const lineCharsList = lines.map(lineCharsFor);
  const gutters = Array.isArray(pageGutters) ? pageGutters : detectPageColumnGutters(
    lines.map((line, index) => {
      const lineChars = lineCharsList[index];
      if (!lineChars.length) return null;
      let left = Infinity;
      let right = -Infinity;
      for (const ch of lineChars) {
        const l = Number(ch.rect.left);
        const r = Number(ch.rect.right);
        if (Number.isFinite(l) && l < left) left = l;
        if (Number.isFinite(r) && r > right) right = r;
      }
      if (!Number.isFinite(left) || !Number.isFinite(right)) return null;
      return { left, right, chars: lineChars };
    }).filter(Boolean),
    medianHeight
  );
  const out = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    if (!line || !Array.isArray(line.runs) || !line.runs.length) { out.push(line); continue; }
    const lineChars = lineCharsList[lineIndex];
    if (lineChars.length < 4) { out.push(line); continue; }
    const fontSize = Number(medianHeight) || 10;
    const gapThreshold = Math.max(18, fontSize * 1.8);
    // Column-gap detection via horizontal occupancy histogram. Sorting
    // chars by X misses the gap when overlapping glyphs (common in
    // outlined/filled text pairs, underlay artifacts, etc.) bridge the
    // column gutter. A histogram of "any char occupies this bin" over
    // narrow x-bins exposes empty gutter regions even when individual
    // adjacent char rects overlap.
    const lineLeft = Number(line.left) || Math.min(...lineChars.map((ch) => Number(ch.rect.left) || 0));
    const lineRight = Number(line.left) + Number(line.width) || Math.max(...lineChars.map((ch) => Number(ch.rect.right) || 0));
    const binSize = 2;
    const binCount = Math.max(1, Math.ceil((lineRight - lineLeft) / binSize) + 1);
    const occ = new Uint8Array(binCount);
    for (const ch of lineChars) {
      const l = Number(ch.rect.left) || 0;
      const r = Number(ch.rect.right) || l;
      const b0 = Math.max(0, Math.floor((l - lineLeft) / binSize));
      const b1 = Math.min(binCount - 1, Math.floor((r - lineLeft) / binSize));
      for (let b = b0; b <= b1; b++) occ[b] = 1;
    }
    const emptyRuns = [];
    let runLen = 0, runStart = -1;
    for (let b = 0; b < binCount; b++) {
      if (!occ[b]) { if (runLen === 0) runStart = b; runLen++; }
      else if (runLen > 0) { emptyRuns.push({ start: runStart, len: runLen }); runLen = 0; }
    }
    if (runLen > 0) emptyRuns.push({ start: runStart, len: runLen });
    // Interior gaps only — a gap at the very start or end of the line is just
    // leading/trailing whitespace, not a column boundary.
    const interiorRuns = emptyRuns.filter((r) => r.start > 0 && r.start + r.len < binCount - 1);
    let chosen = null;
    for (const r of interiorRuns) {
      if (r.len * binSize >= gapThreshold && (!chosen || r.len > chosen.len)) chosen = r;
    }
    if (!chosen && gutters.length) {
      // Gap too narrow to split on its own; split anyway when it covers a
      // page-level column gutter (see detectPageColumnGutters above).
      for (const r of interiorRuns) {
        const gx0 = lineLeft + r.start * binSize;
        const gx1 = lineLeft + (r.start + r.len) * binSize;
        const coversGutter = gutters.some((g) => gx0 <= g.start + binSize && gx1 >= g.end - binSize);
        if (coversGutter && (!chosen || r.len > chosen.len)) chosen = r;
      }
    }
    if (!chosen) { out.push(line); continue; }
    const gapSpan = chosen.len * binSize;
    const boundary = lineLeft + (chosen.start + chosen.len) * binSize;
    const leftChars = lineChars.filter((ch) => (Number(ch.rect.right) || 0) <= boundary + 0.5);
    const rightChars = lineChars.filter((ch) => (Number(ch.rect.left) || 0) >= boundary - 0.5);
    if (!leftChars.length || !rightChars.length) { out.push(line); continue; }
    const leftRunIds = new Set();
    const rightRunIds = new Set();
    for (const ch of leftChars) {
      const ids = [Number(ch.runId), Number(ch.sourceRunId)].filter(Number.isFinite);
      for (const id of ids) leftRunIds.add(id);
    }
    for (const ch of rightChars) {
      const ids = [Number(ch.runId), Number(ch.sourceRunId)].filter(Number.isFinite);
      for (const id of ids) rightRunIds.add(id);
    }
    // Glyph placements use PDF-space X (placement.matrix[4]), which is
    // offset from page-pixel X by a constant. We can't compare them to
    // the page-space `boundary` directly, so re-run the same gap-histogram
    // on the placement X-values to find the column boundary in glyph space.
    const linePlacements = Array.isArray(line.glyphPlacements) ? line.glyphPlacements : [];
    let glyphSplitX = null;
    if (linePlacements.length >= 4) {
      const glyphXs = linePlacements
        .map((p) => (p && Array.isArray(p.matrix) ? Number(p.matrix[4]) : NaN))
        .filter((v) => Number.isFinite(v));
      if (glyphXs.length >= 4) {
        const gMin = Math.min(...glyphXs);
        const gMax = Math.max(...glyphXs);
        const gBinCount = Math.max(1, Math.ceil((gMax - gMin) / binSize) + 1);
        const gOcc = new Uint8Array(gBinCount);
        for (const v of glyphXs) {
          const b = Math.max(0, Math.min(gBinCount - 1, Math.floor((v - gMin) / binSize)));
          gOcc[b] = 1;
        }
        let gBest = 0, gStart = -1, gRun = 0, gRunStart = -1;
        for (let b = 0; b < gBinCount; b++) {
          if (!gOcc[b]) { if (gRun === 0) gRunStart = b; gRun++; }
          else { if (gRun > gBest) { gBest = gRun; gStart = gRunStart; } gRun = 0; }
        }
        if (gRun > gBest) { gBest = gRun; gStart = gRunStart; }
        // When splitting on a narrow page gutter, the glyph-space gap is
        // correspondingly narrow — match the threshold to the actual gap.
        const glyphGapThreshold = Math.min(gapThreshold, Math.max(6, gapSpan * 0.7));
        if (gBest * binSize >= glyphGapThreshold && gStart > 0 && gStart + gBest < gBinCount - 1) {
          glyphSplitX = gMin + (gStart + gBest * 0.5) * binSize;
        }
      }
    }
    const buildHalf = (halfChars, halfRunIds, suffix) => {
      const left = Math.min(...halfChars.map((ch) => Number(ch.rect.left) || 0));
      const top = Math.min(...halfChars.map((ch) => Number(ch.rect.top) || 0));
      const right = Math.max(...halfChars.map((ch) => Number(ch.rect.right) || 0));
      const bottom = Math.max(...halfChars.map((ch) => Number(ch.rect.bottom) || 0));
      // Runs that live purely within this half's x-range. Runs that
      // straddle the gap (i.e. a single run whose chars cross both
      // columns) are dropped from both halves rather than aliased —
      // otherwise a click in one column would steal editing focus to
      // the other column's text.
      const halfRuns = line.runs.filter((run) => {
        const rid = Number(run.id);
        const src = Number(run.sourceRunId);
        if (!halfRunIds.has(rid) && !halfRunIds.has(src)) return false;
        const runCharList = (Number.isFinite(rid) ? charsByRunId.get(rid) : null)
          || (Number.isFinite(src) ? charsByRunId.get(src) : null)
          || [];
        if (!runCharList.length) return true;
        let inHalf = 0;
        let outHalf = 0;
        for (const ch of runCharList) {
          const cx = Number(ch.rect.left) || 0;
          const cr = Number(ch.rect.right) || cx;
          const charLeft = cx, charRight = cr;
          if (charRight <= right + 0.5 && charLeft >= left - 0.5) inHalf++;
          else outHalf++;
        }
        return inHalf > 0 && inHalf >= outHalf;
      });
      const text = composeTextFromSelectedChars(halfChars);
      const halfRunIdArr = halfRuns.map((r) => Number(r.id)).filter(Number.isFinite);
      const halfSourceRunIdArr = halfRuns.map((r) => Number(r.sourceRunId)).filter(Number.isFinite);
      const halfPlacements = linePlacements.filter((p) => {
        if (!p || !Array.isArray(p.matrix)) return false;
        if (glyphSplitX == null) {
          const rid = Number(p.runId);
          const src = Number(p.sourceRunId);
          if (Number.isFinite(rid) && halfRunIds.has(rid)) return true;
          if (Number.isFinite(src) && halfRunIds.has(src)) return true;
          return false;
        }
        const x = Number(p.matrix[4]);
        if (!Number.isFinite(x)) return false;
        return suffix === 'L' ? x < glyphSplitX : x >= glyphSplitX;
      });
      return {
        ...line,
        id: `${line.id}-${suffix}`,
        runs: halfRuns,
        runIds: halfRunIdArr,
        sourceRunIds: halfSourceRunIdArr,
        primarySourceRunId: halfSourceRunIdArr.length ? halfSourceRunIdArr[0] : null,
        text,
        left,
        top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
        x: left,
        y: line.y,
        glyphPlacements: halfPlacements,
        operatorGroups: halfRuns.flatMap((run) => {
          const g = Array.isArray(run.operatorGroups) ? run.operatorGroups : [];
          return g.length ? ['BT', ...g, 'ET'] : [];
        })
      };
    };
    for (const piece of [
      buildHalf(leftChars, leftRunIds, 'L'),
      buildHalf(rightChars, rightRunIds, 'R')
    ]) {
      const nested = splitLinesAtColumnGaps([piece], chars, medianHeight, gutters);
      out.push(...(nested && nested.length ? nested : [piece]));
    }
  }
  return out;
}

function applyStableLineAlignment(lines, pageWidth) {
  if (!Array.isArray(lines) || !lines.length) return;
  const pageW = Number(pageWidth) || 0;
  const widths = lines.map((line) => Number(line && line.width)).filter((value) => Number.isFinite(value) && value > 0);
  const heights = lines.map((line) => Number(line && line.height)).filter((value) => Number.isFinite(value) && value > 0);
  const median = (values) => {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
  };
  const medianHeight = median(heights) || 12;
  const getEdges = (line) => {
    const left = Number(line && line.left) || 0;
    const width = Math.max(0, Number(line && line.width) || 0);
    return { left, right: left + width, width, center: left + width * 0.5 };
  };
  const repeatedLeftAnchors = (() => {
    const anchorTol = Math.max(2, medianHeight * 0.35);
    const sortedLefts = lines
      .map((line) => getEdges(line).left)
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    const clusters = [];
    for (const left of sortedLefts) {
      const last = clusters[clusters.length - 1];
      if (last && Math.abs(left - last.value) <= anchorTol) {
        last.sum += left;
        last.count += 1;
        last.value = last.sum / last.count;
      } else {
        clusters.push({ value: left, sum: left, count: 1 });
      }
    }
    return clusters.filter((cluster) => cluster.count >= 3).map((cluster) => cluster.value);
  })();
  const isOnRepeatedLeftAnchor = (line) => {
    if (!repeatedLeftAnchors.length) return false;
    const left = getEdges(line).left;
    const anchorTol = Math.max(2, medianHeight * 0.35);
    return repeatedLeftAnchors.some((anchor) => Math.abs(left - anchor) <= anchorTol);
  };
  const horizontalOverlapRatio = (a, b) => {
    const left = Math.max(a.left, b.left);
    const right = Math.min(a.right, b.right);
    const overlap = Math.max(0, right - left);
    return overlap / Math.max(1, Math.min(a.width || 1, b.width || 1));
  };
  const partitionLinesByColumn = (sourceLines) => {
    const columns = [];
    const byLeft = sourceLines.slice().sort((a, b) => {
      const ae = getEdges(a);
      const be = getEdges(b);
      return ae.left - be.left || (Number(a.top) || 0) - (Number(b.top) || 0);
    });
    for (const line of byLeft) {
      const edges = getEdges(line);
      let best = null;
      let bestScore = -Infinity;
      for (const column of columns) {
        const columnEdges = {
          left: column.left,
          right: column.right,
          width: Math.max(1, column.right - column.left),
          center: (column.left + column.right) * 0.5
        };
        const overlap = horizontalOverlapRatio(edges, columnEdges);
        const leftClose = Math.abs(edges.left - column.anchorLeft) <= Math.max(36, medianHeight * 3.5);
        const centerInside = edges.center >= column.left - Math.max(12, medianHeight)
          && edges.center <= column.right + Math.max(12, medianHeight);
        if (overlap >= 0.25 || leftClose || centerInside) {
          const score = overlap * 100 - Math.abs(edges.left - column.anchorLeft) * 0.01;
          if (score > bestScore) {
            best = column;
            bestScore = score;
          }
        }
      }
      if (!best) {
        columns.push({ left: edges.left, right: edges.right, anchorLeft: edges.left, lines: [line] });
      } else {
        best.lines.push(line);
        best.left = Math.min(best.left, edges.left);
        best.right = Math.max(best.right, edges.right);
        const sortedLefts = best.lines.map((item) => getEdges(item).left).sort((a, b) => a - b);
        best.anchorLeft = sortedLefts[Math.floor(sortedLefts.length / 2)];
      }
    }
    return columns
      .sort((a, b) => a.left - b.left)
      .map((column) => column.lines);
  };
  const groups = [];
  for (const columnLines of partitionLinesByColumn(lines)) {
    const sorted = columnLines.slice().sort((a, b) => (Number(a.top) || 0) - (Number(b.top) || 0) || (Number(a.left) || 0) - (Number(b.left) || 0));
    let current = [];
    const flush = () => {
      if (current.length) groups.push(current);
      current = [];
    };
    for (const line of sorted) {
      if (!line) continue;
      if (!current.length) {
        current.push(line);
        continue;
      }
      const prev = current[current.length - 1];
      const prevBottom = (Number(prev.top) || 0) + (Number(prev.height) || medianHeight);
      const vGap = (Number(line.top) || 0) - prevBottom;
      const fontA = Number((prev.runs && prev.runs[0] && prev.runs[0].fontSize) || prev.height) || medianHeight;
      const fontB = Number((line.runs && line.runs[0] && line.runs[0].fontSize) || line.height) || medianHeight;
      const sizeOk = Math.min(fontA, fontB) / Math.max(fontA, fontB) >= 0.75;
      const left = Number(line.left) || 0;
      const right = left + (Number(line.width) || 0);
      const prevLeft = Number(prev.left) || 0;
      const prevRight = prevLeft + (Number(prev.width) || 0);
      const center = left + ((Number(line.width) || 0) * 0.5);
      const prevCenter = prevLeft + ((Number(prev.width) || 0) * 0.5);
      const related = Math.abs(left - prevLeft) <= Math.max(80, pageW * 0.16)
        || Math.abs(right - prevRight) <= Math.max(80, pageW * 0.16)
        || Math.abs(center - prevCenter) <= Math.max(40, pageW * 0.08);
      if (vGap >= -2 && vGap <= Math.max(28, medianHeight * 2.4) && sizeOk && related) {
        current.push(line);
      } else {
        flush();
        current.push(line);
      }
    }
    flush();
  }

  const inferGroupAlignment = (group) => __pdfInferGroupAlignmentImpl(group, {
    pageW: pageW,
    medianHeight: medianHeight,
    isOnRepeatedLeftAnchor: isOnRepeatedLeftAnchor
  });

  for (const group of groups) {
    const alignment = inferGroupAlignment(group);
    for (const line of group) line.alignment = alignment;
  }
}

// Canonical alignment detector. Single source of truth shared by extraction
// (applyStableLineAlignment), the editor textbox builder (json-page-editor's
// inferGroupLineAlignments) and exposed on window for any other caller, so the
// alignment shown on load, in edit mode and in export all agree.
function __pdfInferGroupAlignmentImpl(group, ctx) {
    const pageW = Number(ctx && ctx.pageW) || 0;
    const medianHeight = Number(ctx && ctx.medianHeight) || 12;
    const isOnRepeatedLeftAnchor = (ctx && typeof ctx.isOnRepeatedLeftAnchor === 'function')
      ? ctx.isOnRepeatedLeftAnchor
      : function () { return false; };
    if (!Array.isArray(group) || !group.length) return 'left';
    const maxRawWidth = Math.max(...group.map((line) => Number(line && line.width) || 0), 1);
    const alignmentLines = (() => {
      if (group.length < 3) return group;
      const filtered = group.filter((line) => {
        const text = String(line && line.text || '').trim();
        const width = Number(line && line.width) || 0;
        return /[A-Za-z0-9]/.test(text) || width >= maxRawWidth * 0.15;
      });
      return filtered.length >= 2 ? filtered : group;
    })();
    const n = alignmentLines.length;
    const lefts = alignmentLines.map((line) => Number(line.left) || 0);
    const widthsA = alignmentLines.map((line) => Number(line.width) || 0);
    const rights = alignmentLines.map((line, index) => lefts[index] + widthsA[index]);
    const centers = alignmentLines.map((line, index) => lefts[index] + widthsA[index] * 0.5);
    const maxWidth = Math.max(...widthsA, 1);
    const avgWidth = widthsA.reduce((sum, value) => sum + value, 0) / Math.max(1, n);
    const leftSpread = Math.max(...lefts) - Math.min(...lefts);
    const rightSpread = Math.max(...rights) - Math.min(...rights);
    const centerSpread = Math.max(...centers) - Math.min(...centers);
    const edgeTol = Math.max(10, medianHeight * 1.2, maxWidth * 0.035);
    const centerTol = Math.max(10, medianHeight * 1.4, maxWidth * 0.025);
    const avgLeft = lefts.reduce((sum, value) => sum + value, 0) / Math.max(1, n);
    const avgRight = rights.reduce((sum, value) => sum + value, 0) / Math.max(1, n);
    const avgCenter = centers.reduce((sum, value) => sum + value, 0) / Math.max(1, n);

    if (n === 1 && pageW > 0) {
      const leftMargin = avgLeft;
      const rightMargin = Math.max(0, pageW - avgRight);
      const nearRightEdge = rightMargin <= Math.max(40, pageW * 0.15);
      const nearLeftEdge = leftMargin <= Math.max(40, pageW * 0.15);
      if (nearRightEdge && leftMargin >= rightMargin + Math.max(24, pageW * 0.06)) return 'right';
      if (isOnRepeatedLeftAnchor(alignmentLines[0])) return 'left';
      const centered = Math.abs(avgCenter - pageW * 0.5) <= Math.max(12, pageW * 0.03)
        && Math.abs(leftMargin - rightMargin) <= Math.max(12, pageW * 0.04)
        && avgWidth <= pageW * 0.72;
      if (centered && !nearLeftEdge && !nearRightEdge) return 'center';
      return 'left';
    }

    const leftStable = leftSpread <= edgeTol;
    if (leftStable && n >= 2) {
      const bodyIndexes = [];
      for (let i = 0; i < n; i++) {
        const text = String(alignmentLines[i] && alignmentLines[i].text || '').trim();
        const hasWords = /\s/.test(text) && text.length > 20;
        const wideEnough = widthsA[i] >= maxWidth * 0.72;
        if (hasWords && wideEnough) bodyIndexes.push(i);
      }
      const bodyLefts = bodyIndexes.map((index) => lefts[index]);
      const bodyRights = bodyIndexes.map((index) => rights[index]);
      const bodyLeftSpread = bodyLefts.length ? Math.max(...bodyLefts) - Math.min(...bodyLefts) : Infinity;
      // Justify: body lines have stable left AND most reach the same right
      // edge. Paragraph/section-ending lines are naturally shorter, so count
      // body lines within edgeTol of the max right edge rather than using
      // full spread (which would disqualify any group with a short-enders).
      // Require >=3 body lines AND >=70% at the dominant right edge.
      if (bodyIndexes.length >= 3 && bodyLeftSpread <= edgeTol) {
        const maxRight = Math.max(...bodyRights);
        const atMaxRight = bodyRights.filter((r) => maxRight - r <= edgeTol).length;
        if (atMaxRight >= Math.max(3, Math.ceil(bodyIndexes.length * 0.7))) {
          return 'justify';
        }
      }
      return 'left';
    }

    const rightStable = rightSpread <= edgeTol;
    const centerStable = centerSpread <= centerTol;
    // centerClearlyBetter: centers must be distinctly more stable than left edges.
    // Without this, slightly-indented left-aligned text (leftSpread just over edgeTol)
    // returns 'center' whenever line lengths vary — because in the !leftStable branch
    // leftSpread > edgeTol*0.6 is always true, making raggedSides purely a rightSpread check.
    const centerClearlyBetter = centerSpread < leftSpread * 0.65;
    const raggedSides = leftSpread > edgeTol * 0.6 && rightSpread > edgeTol * 0.6;
    if (centerStable && raggedSides && centerClearlyBetter) return 'center';
    if (pageW > 0 && centerStable && centerClearlyBetter && Math.abs(avgCenter - pageW * 0.5) <= Math.max(15, pageW * 0.04) && avgWidth <= pageW * 0.82) return 'center';

    if (rightStable && !leftStable) {
      const clearlyRaggedLeft = leftSpread >= Math.max(edgeTol * 1.5, rightSpread * 2 + 1);
      if (clearlyRaggedLeft) return 'right';
    }
    return 'left';
}

if (typeof window !== 'undefined') {
  // group: [{ left, width, top, height, text }], pageWidth: number.
  // medianHeight derived from the group when not supplied by the caller.
  window.__pdfInferGroupAlignment = function (group, pageWidth, opts) {
    if (!Array.isArray(group) || !group.length) return 'left';
    opts = opts || {};
    let medianHeight = Number(opts.medianHeight);
    if (!(medianHeight > 0)) {
      const heights = group
        .map((line) => Number(line && line.height))
        .filter((value) => Number.isFinite(value) && value > 0)
        .sort((a, b) => a - b);
      medianHeight = heights.length ? heights[Math.floor(heights.length / 2)] : 12;
    }
    return __pdfInferGroupAlignmentImpl(group, {
      pageW: Number(pageWidth) || 0,
      medianHeight: medianHeight || 12,
      isOnRepeatedLeftAnchor: typeof opts.isOnRepeatedLeftAnchor === 'function'
        ? opts.isOnRepeatedLeftAnchor
        : null
    });
  };
}

function cloneFontCacheForTextLines(fontCache) {
  if (!fontCache || typeof fontCache !== 'object') return null;
  if (fontCache instanceof Map) {
    return new Map(fontCache);
  }
  return { ...fontCache };
}

function getTextboxRectsFromStableLines(lines) {
  if (!Array.isArray(lines)) return [];
  const sourceLines = lines.filter((line) => line);
  const lineBox = (line) => {
      const textboxBounds = line && line.__pdfTextboxBounds ? line.__pdfTextboxBounds : null;
      return {
        left: Number(textboxBounds && textboxBounds.left) || Number(line.left) || 0,
        top: Number(textboxBounds && textboxBounds.top) || Number(line.top) || 0,
        width: Number(textboxBounds && textboxBounds.width) || Number(line.width) || 0,
        height: Number(textboxBounds && textboxBounds.height) || Number(line.height) || 0,
      };
  };
  const rectFromGroup = (group) => {
    const members = (Array.isArray(group) ? group : []).filter(Boolean);
    const boxes = members.map(lineBox).filter((box) => box.width > 0.5 && box.height > 0.5);
    if (!boxes.length) return null;
    const left = Math.min(...boxes.map((box) => box.left));
    const top = Math.min(...boxes.map((box) => box.top));
    const right = Math.max(...boxes.map((box) => box.left + box.width));
    const bottom = Math.max(...boxes.map((box) => box.top + box.height));
    return {
      left,
      top,
      width: right - left,
      height: bottom - top,
      text: members.map((line) => String(line.text || '')).join('\n'),
      hidden: members.every((line) => !!line.hidden),
      runIds: members.flatMap((line) => Array.isArray(line.runIds) ? line.runIds : []),
      sourceRunIds: members.flatMap((line) => Array.isArray(line.sourceRunIds) ? line.sourceRunIds : []),
      glyphPlacements: members.flatMap((line) => Array.isArray(line.glyphPlacements) ? line.glyphPlacements.map((glyph) => ({
        charId: glyph.charId,
        matrix: Array.isArray(glyph.matrix) ? glyph.matrix.slice(0, 6) : null,
        color: glyph.color || null
      })).filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) : []),
      operatorGroups: members.flatMap((line) => Array.isArray(line.operatorGroups) ? line.operatorGroups : []),
      lineId: members[0] && members[0].id,
      lineIds: members.map((line) => line && line.id).filter((id) => id != null),
      subLines: members.map((line) => {
        const box = lineBox(line);
        if (!(box.width > 0.5 && box.height > 0.5)) return null;
        return {
          lineId: line && line.id,
          left: box.left,
          top: box.top,
          width: box.width,
          height: box.height,
          text: String(line.text || ''),
          hidden: !!line.hidden,
          runIds: Array.isArray(line.runIds) ? line.runIds.slice() : [],
          sourceRunIds: Array.isArray(line.sourceRunIds) ? line.sourceRunIds.slice() : [],
          glyphPlacements: Array.isArray(line.glyphPlacements) ? line.glyphPlacements.map((glyph) => ({
            charId: glyph.charId,
            matrix: Array.isArray(glyph.matrix) ? glyph.matrix.slice(0, 6) : null,
            color: glyph.color || null
          })).filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) : [],
          operatorGroups: Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : []
        };
      }).filter(Boolean)
    };
  };
  // Passive edit-mode text layers are only for faithful display. Keep them
  // line-scoped so broad editor grouping cannot make the isolated renderer
  // redraw unrelated brochure/body sections into one oversized SVG.
  const explicit = new Map();
  const free = [];
  for (const line of sourceLines) {
    const bounds = line && line.__pdfTextboxBounds;
    const groupKey = line && line.__textboxEditGroupId
      ? `group:${line.__textboxEditGroupId}`
      : (bounds && bounds.width > 0 && bounds.height > 0
        ? `bounds:${Math.round((Number(bounds.left) || 0) * 10) / 10}:${Math.round((Number(bounds.top) || 0) * 10) / 10}:${Math.round((Number(bounds.width) || 0) * 10) / 10}:${Math.round((Number(bounds.height) || 0) * 10) / 10}`
        : '');
    if (groupKey) {
      if (!explicit.has(groupKey)) explicit.set(groupKey, []);
      explicit.get(groupKey).push(line);
    } else {
      free.push(line);
    }
  }
  const groups = Array.from(explicit.values());
  for (const line of free) {
    groups.push([line]);
  }
  return groups
    .map(rectFromGroup)
    .filter(Boolean)
    .filter((rect) => rect.width > 0.5 && rect.height > 0.5);
}

function escapePdfLiteralString(value) {
  const text = String(value == null ? '' : value);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i) & 0xFF;
    if (code === 0x28) out += '\\(';
    else if (code === 0x29) out += '\\)';
    else if (code === 0x5C) out += '\\\\';
    else if (code >= 0x20 && code <= 0x7E) out += String.fromCharCode(code);
    else out += `\\${code.toString(8).padStart(3, '0')}`;
  }
  return out;
}

function unescapePdfLiteralString(value) {
  const text = String(value == null ? '' : value);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i++;
    if (i >= text.length) break;
    const next = text[i];
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (i + 1 < text.length && oct.length < 3 && /[0-7]/.test(text[i + 1])) {
        i++;
        oct += text[i];
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xFF);
      continue;
    }
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else out += next;
  }
  return out;
}

function decodePdfLiteralStringToBytes(value) {
  const text = String(value == null ? '' : value);
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') {
      bytes.push(text.charCodeAt(i) & 0xFF);
      continue;
    }
    i++;
    if (i >= text.length) break;
    const next = text[i];
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (i + 1 < text.length && oct.length < 3 && /[0-7]/.test(text[i + 1])) {
        i++;
        oct += text[i];
      }
      bytes.push(parseInt(oct, 8) & 0xFF);
      continue;
    }
    if (next === 'n') bytes.push(0x0A);
    else if (next === 'r') bytes.push(0x0D);
    else if (next === 't') bytes.push(0x09);
    else if (next === 'b') bytes.push(0x08);
    else if (next === 'f') bytes.push(0x0C);
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && text[i + 1] === '\n') i++;
    } else {
      bytes.push(next.charCodeAt(0) & 0xFF);
    }
  }
  return bytes;
}

function escapePdfLiteralBytes(bytes) {
  let out = '';
  const src = Array.isArray(bytes) ? bytes : [];
  for (let i = 0; i < src.length; i++) {
    const code = Number(src[i]) & 0xFF;
    if (code === 0x28) out += '\\(';
    else if (code === 0x29) out += '\\)';
    else if (code === 0x5C) out += '\\\\';
    else if (code >= 0x20 && code <= 0x7E) out += String.fromCharCode(code);
    else out += `\\${code.toString(8).padStart(3, '0')}`;
  }
  return out;
}

function getLinePdfFontForRebuild(line) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const fontName = primaryRun && primaryRun.font;
  const fontCache = line && line.__pdfFontCache;
  if (!fontName || !fontCache || typeof fontCache !== 'object') return null;
  // Return the cache entry (has isComposite, encoding, bytesPerChar) not entry.pdf
  // (entry.pdf is a browser FontFace/opentype object that lacks PDF properties)
  const readFont = (name) => {
    if (!name) return null;
    if (fontCache instanceof Map) {
      return fontCache.get(name) || null;
    }
    return fontCache[name] || null;
  };
  const direct = readFont(fontName);
  if (direct) return direct;
  const groups = []
    .concat(Array.isArray(primaryRun && primaryRun.operatorGroups) ? primaryRun.operatorGroups : [])
    .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : []);
  for (const block of groups) {
    const m = String(block || '').match(/\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
    if (!m) continue;
    const byResource = readFont(m[1]);
    if (byResource) return byResource;
  }
  if (fontCache instanceof Map) {
    for (const entry of fontCache.values()) {
      const names = [entry && entry.name, entry && entry.baseFont, entry && entry.fontName].filter(Boolean);
      if (names.includes(fontName)) return entry;
    }
    return null;
  }
  for (const key of Object.keys(fontCache)) {
    const entry = fontCache[key];
    const names = [entry && entry.name, entry && entry.baseFont, entry && entry.fontName].filter(Boolean);
    if (names.includes(fontName)) return entry;
  }
  return null;
}

function formatPdfTextCodeToken(code, bytesPerChar) {
  const bpc = Math.max(1, Number(bytesPerChar) || 1);
  const n = Math.max(0, Number(code) || 0);
  const bytes = [];
  for (let shift = (bpc - 1) * 8; shift >= 0; shift -= 8) {
    bytes.push((n >> shift) & 0xFF);
  }
  return bpc === 1
    ? `(${escapePdfLiteralBytes(bytes)})`
    : `<${bytes.map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join('')}>`;
}

function buildFontEncodedTokenMapForLine(line) {
  const pdfFont = getLinePdfFontForRebuild(line);
  if (!pdfFont) return null;
  const bytesPerChar = getPdfBytesPerCharForLine(line);
  const reverse = new Map();
  const add = (mapped, code) => {
    if (mapped == null) return;
    const text = typeof mapped === 'number' ? String.fromCodePoint(mapped) : String(mapped);
    const chars = Array.from(text);
    if (chars.length !== 1) return;
    if (!reverse.has(chars[0])) {
      reverse.set(chars[0], formatPdfTextCodeToken(code, bytesPerChar));
    }
  };
  const toUnicode = pdfFont.toUnicode && (pdfFont.toUnicode.map || pdfFont.toUnicode);
  if (toUnicode && typeof toUnicode === 'object') {
    for (const [code, mapped] of Object.entries(toUnicode)) {
      if (!/^\d+$/.test(String(code))) continue;
      add(mapped, Number(code));
    }
  }
  const encodingMap = pdfFont.encodingMap;
  if (encodingMap && typeof encodingMap === 'object') {
    const entries = Array.isArray(encodingMap)
      ? encodingMap.map((value, index) => [index, value])
      : Object.entries(encodingMap);
    for (const [code, mapped] of entries) {
      if (!Number.isFinite(Number(code))) continue;
      add(mapped, Number(code));
    }
  }
  // Composite fonts whose ToUnicode CMap was incomplete: include the CID->Unicode
  // pairs recovered from the embedded font so edited CID-font text re-encodes to
  // the original CIDs (decodeWithPdfFont uses the same map for display).
  const cidToUnicode = pdfFont.__cidToUnicode;
  if (cidToUnicode instanceof Map) {
    for (const [code, mapped] of cidToUnicode) {
      add(mapped, Number(code));
    }
  }
  if (!pdfFont.isComposite && bytesPerChar === 1) {
    const encoding = String(pdfFont.encoding || '');
    if (/WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding) || !reverse.size) {
      for (let code = 0x20; code <= 0x7E; code++) {
        const ch = String.fromCharCode(code);
        if (!reverse.has(ch)) {
          reverse.set(ch, formatPdfTextCodeToken(code, 1));
        }
      }
      if (!reverse.has('\n')) reverse.set('\n', formatPdfTextCodeToken(0x0A, 1));
      if (!reverse.has('\r')) reverse.set('\r', formatPdfTextCodeToken(0x0D, 1));
      if (!reverse.has('\t')) reverse.set('\t', formatPdfTextCodeToken(0x09, 1));
    }
  }
  return reverse.size ? reverse : null;
}

function splitSerializedTextToken(tokenText, bytesPerChar) {
  const token = String(tokenText || '').trim();
  const bpc = Math.max(1, Number(bytesPerChar) || 1);
  if (!token) return [];
  if (token.startsWith('<') && token.endsWith('>')) {
    let hex = token.slice(1, -1).replace(/\s+/g, '');
    if (hex.length % 2 === 1) hex += '0';
    const bytes = [];
    for (let i = 0; i < hex.length; i += 2) {
      bytes.push(parseInt(hex.slice(i, i + 2), 16) & 0xFF);
    }
    const parts = [];
    for (let i = 0; i < bytes.length; i += bpc) {
      const chunk = bytes.slice(i, i + bpc);
      if (!chunk.length) continue;
      parts.push(`<${chunk.map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join('')}>`);
    }
    return parts;
  }
  if (token.startsWith('(') && token.endsWith(')')) {
    const bytes = decodePdfLiteralStringToBytes(token.slice(1, -1));
    const parts = [];
    for (let i = 0; i < bytes.length; i += bpc) {
      const chunk = bytes.slice(i, i + bpc);
      if (!chunk.length) continue;
      parts.push(`(${escapePdfLiteralBytes(chunk)})`);
    }
    return parts;
  }
  return [];
}

function extractSerializedTextTokensFromShowBlock(block) {
  const text = String(block || '').trim();
  if (!text) return [];
  if (text.endsWith('Tj') || text.endsWith("'") || text.endsWith('"')) {
    const m = text.match(/(\((?:\\.|[^\\)])*\)|<[\dA-Fa-f\s]+>)/);
    return m ? [m[1]] : [];
  }
  if (!text.endsWith('TJ')) return [];
  const bracketStart = text.indexOf('[');
  const bracketEnd = text.lastIndexOf(']');
  if (bracketStart < 0 || bracketEnd <= bracketStart) return [];
  const body = text.slice(bracketStart + 1, bracketEnd);
  const tokens = [];
  const re = /\((?:\\.|[^\\)])*\)|<[\dA-Fa-f\s]+>/g;
  let match;
  while ((match = re.exec(body))) {
    tokens.push(match[0]);
  }
  return tokens;
}

function buildEncodedTokenPoolsForLine(line) {
  const originalText = String((line && line.__originalTextForRebuild) || (line && line.text) || '');
  const groups = getOriginalOperatorGroupsForRebuild(line);
  if (!originalText || !groups.length) return null;
  const pdfFont = getLinePdfFontForRebuild(line);
  const bytesPerChar = Math.max(1,
    (typeof window !== 'undefined' && typeof window.bytesPerCharForFont === 'function' && pdfFont)
      ? Number(window.bytesPerCharForFont(pdfFont)) || 1
      : Number(pdfFont && pdfFont.bytesPerChar) || 1
  );
  const encodedTokens = [];
  for (const block of groups) {
    if (!isTextboxTextShowOperatorBlock(block)) continue;
    const rawTokens = extractSerializedTextTokensFromShowBlock(block);
    for (const rawToken of rawTokens) {
      const pieces = splitSerializedTextToken(rawToken, bytesPerChar);
      for (const piece of pieces) {
        encodedTokens.push(piece);
      }
    }
  }
  if (!encodedTokens.length) return null;
  const pools = new Map();
  const chars = Array.from(originalText);
  let tokenIndex = 0;
  for (const ch of chars) {
    if (tokenIndex >= encodedTokens.length) break;
    const token = encodedTokens[tokenIndex++];
    const list = pools.get(ch) || [];
    list.push(token);
    pools.set(ch, list);
  }
  return pools.size ? pools : null;
}

function buildEncodedTokenSequenceForLine(line) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  if (!groups.length) return [];
  const pdfFont = getLinePdfFontForRebuild(line);
  const bytesPerChar = Math.max(1,
    (typeof window !== 'undefined' && typeof window.bytesPerCharForFont === 'function' && pdfFont)
      ? Number(window.bytesPerCharForFont(pdfFont)) || 1
      : Number(pdfFont && pdfFont.bytesPerChar) || 1
  );
  const encodedTokens = [];
  for (const block of groups) {
    if (!isTextboxTextShowOperatorBlock(block)) continue;
    const rawTokens = extractSerializedTextTokensFromShowBlock(block);
    for (const rawToken of rawTokens) {
      const pieces = splitSerializedTextToken(rawToken, bytesPerChar);
      for (const piece of pieces) {
        encodedTokens.push(piece);
      }
    }
  }
  return encodedTokens;
}

function getPdfBytesPerCharForLine(line) {
  const pdfFont = getLinePdfFontForRebuild(line);
  return Math.max(1,
    (typeof window !== 'undefined' && typeof window.bytesPerCharForFont === 'function' && pdfFont)
      ? Number(window.bytesPerCharForFont(pdfFont)) || 1
      : Number(pdfFont && pdfFont.bytesPerChar) || 1
  );
}

function trimLastSerializedTextTokenInBlock(block, bytesPerChar) {
  const text = String(block || '');
  const matches = [];
  const re = /\((?:\\.|[^\\)])*\)|<[\dA-Fa-f\s]+>/g;
  let match;
  while ((match = re.exec(text))) {
    matches.push({
      token: match[0],
      index: match.index
    });
  }
  if (!matches.length) return text;
  const last = matches[matches.length - 1];
  const pieces = splitSerializedTextToken(last.token, bytesPerChar);
  if (!pieces.length) return text;
  const trimmed = mergeSerializedTextTokens(pieces.slice(0, -1)) || '';
  return text.slice(0, last.index) + trimmed + text.slice(last.index + last.token.length);
}

function mergeSerializedTextTokens(tokens) {
  const parts = Array.isArray(tokens) ? tokens.filter((token) => typeof token === 'string' && token.trim()) : [];
  if (!parts.length) return null;
  const allHex = parts.every((token) => token.startsWith('<') && token.endsWith('>'));
  if (allHex) {
    return `<${parts.map((token) => token.slice(1, -1).replace(/\s+/g, '')).join('')}>`;
  }
  const allLiteral = parts.every((token) => token.startsWith('(') && token.endsWith(')'));
  if (allLiteral) {
    const mergedBytes = [];
    for (const token of parts) {
      mergedBytes.push(...decodePdfLiteralStringToBytes(token.slice(1, -1)));
    }
    return `(${escapePdfLiteralBytes(mergedBytes)})`;
  }
  return null;
}

function extractTextboxTextFromOperatorGroups(groups) {
  if (!Array.isArray(groups) || !groups.length) return '';
  let out = '';
  const appendText = (segment, needsLeadingSpace = false) => {
    const text = String(segment || '');
    if (!text) return;
    if (needsLeadingSpace && out && !/\s$/.test(out) && !/^\s/.test(text)) {
      out += ' ';
    }
    out += text;
  };
  const literalRe = /\(((?:\\.|[^\\)])*)\)|<([0-9A-Fa-f\s]+)>|(-?\d*\.?\d+(?:[eE][+-]?\d+)?)/g;
  for (const block of groups) {
    if (typeof block !== 'string' || !isTextboxTextShowOperatorBlock(block)) continue;
    let pendingGapSpace = false;
    let match;
    while ((match = literalRe.exec(block))) {
      if (match[1] != null) {
        appendText(unescapePdfLiteralString(match[1] || ''), pendingGapSpace);
        pendingGapSpace = false;
        continue;
      }
      if (match[2] != null) {
        // Hex strings often represent encoded glyph bytes. Do not decode them here,
        // but preserve a pending word-gap before the next decodable segment.
        if (pendingGapSpace && out && !/\s$/.test(out)) {
          out += ' ';
        }
        pendingGapSpace = false;
        continue;
      }
      const adjust = Number(match[3]);
      if (Number.isFinite(adjust) && adjust <= -120) {
        pendingGapSpace = true;
      }
    }
  }
  return out;
}

if (typeof window !== 'undefined') {
  window.__pdfExtractTextboxTextFromOperators = extractTextboxTextFromOperatorGroups;
}

function shouldPreferOperatorExtractedText(extractedText, fallbackText) {
  const extracted = String(extractedText || '');
  const fallback = String(fallbackText || '');
  if (!extracted) return false;
  if (!fallback) return true;
  const controlChars = extracted.match(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g) || [];
  if (controlChars.length > 0) return false;
  const extractedSpaces = (extracted.match(/\s/g) || []).length;
  const fallbackSpaces = (fallback.match(/\s/g) || []).length;
  if (fallbackSpaces > extractedSpaces + 1) return false;
  const extractedWordCount = extracted.trim() ? extracted.trim().split(/\s+/).length : 0;
  const fallbackWordCount = fallback.trim() ? fallback.trim().split(/\s+/).length : 0;
  if (fallbackWordCount > extractedWordCount + 1) return false;
  return true;
}

if (typeof window !== 'undefined') {
  window.__pdfShouldPreferOperatorExtractedText = shouldPreferOperatorExtractedText;
}

function normalizeTextboxEditableText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/g, '');
}

if (typeof window !== 'undefined') {
  window.__pdfNormalizeTextboxEditableText = normalizeTextboxEditableText;
}

function parseCssColorToPdfRgb(color) {
  if (typeof color !== 'string' || !color.trim()) return null;
  const value = color.trim();
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1];
    return [
      parseInt(raw.slice(0, 2), 16) / 255,
      parseInt(raw.slice(2, 4), 16) / 255,
      parseInt(raw.slice(4, 6), 16) / 255
    ];
  }
  const rgb = value.match(/^rgba?\(([^)]+)\)$/i);
  if (rgb) {
    const parts = rgb[1].split(',').map((part) => Number(part.trim()));
    if (parts.length >= 3 && parts.slice(0, 3).every((v) => Number.isFinite(v))) {
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
    }
  }
  return null;
}

function formatPdfNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function escapePdfNameToken(value) {
  const raw = String(value || '').replace(/^\//, '') || 'F1';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = raw[i];
    if (code < 33 || code > 126 || '()<>[]{}/%#'.includes(ch)) {
      out += `#${code.toString(16).padStart(2, '0').toUpperCase()}`;
    } else {
      out += ch;
    }
  }
  return out || 'F1';
}

function getOriginalTfResourceNameForLine(line) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  for (const block of groups) {
    const match = String(block || '').match(/\/([^\s\/()<>\[\]%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
    if (match) return match[1];
  }
  return '';
}

function getOriginalTfFontSizeForLine(line) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  for (const block of groups) {
    const match = String(block || '').match(/\/[^\s\/()<>\[\]%]+\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tf\b/);
    if (match && Number.isFinite(Number(match[1]))) return Number(match[1]);
  }
  return 0;
}

function extractFirstTmEFromOps(operatorGroups) {
  if (!Array.isArray(operatorGroups)) return null;
  const tmPat = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Tm\s*$/;
  for (const op of operatorGroups) {
    const m = String(op || '').trim().match(tmPat);
    if (m) return Number(m[5]);
  }
  return null;
}

// Return the first Td (tx, ty) values found after a Tm in operatorGroups.
// Used to back-calculate the Tm origin from the first glyph's page position.
function extractFirstTdFromOps(operatorGroups) {
  const tdPat = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+[Tt][dD]\s*$/;
  for (const op of operatorGroups) {
    const m = String(op || '').trim().match(tdPat);
    if (m) return { tx: Number(m[1]) || 0, ty: Number(m[2]) || 0 };
  }
  return { tx: 0, ty: 0 };
}

// Compute the page-level Tm matrix for a line, suitable for use in a flat
// BT/ET block without any surrounding q/cm CTM context.
//
// The glyph placement matrix encodes: CTM × Tm × (Tf/unitsPerEm).
// Dividing by (Tf/upm) gives CTM × Tm — a page-level Tm with CTM scale
// and direction embedded. The translation components (e, f) of the glyph
// matrix are the page position of the FIRST GLYPH (after any Td), so we
// back-calculate to the Tm ORIGIN using the first Td from the original ops.
// This ensures subsequent Td advances (for multi-word lines) remain correct.
function getPageLevelTmFromGlyphPlacement(outputContainer, line) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  if (!primaryRun) return null;
  const fontName = typeof primaryRun.font === 'string' ? primaryRun.font : null;
  if (!fontName) return null;
  const textLayerState = outputContainer && outputContainer.__pdfTextLayerState;
  const pageData = textLayerState && textLayerState.pageData;
  const fontCache = line.__pdfFontCache || (pageData && pageData.fontCache) || null;
  const fonts = (typeof window !== 'undefined' && typeof window.buildFontMapFromCache === 'function')
    ? window.buildFontMapFromCache(fontCache) : null;
  const fontEntry = fonts && (fonts[fontName] || fonts[String(fontName).replace(/^\//, '')] || null);
  const upm = Math.max(1,
    Number(fontEntry && fontEntry.ttf && fontEntry.ttf.unitsPerEm)
    || Number(fontEntry && fontEntry.cff && fontEntry.cff.unitsPerEm)
    || Number(fontEntry && fontEntry.type1 && fontEntry.type1.unitsPerEm)
    || 1000
  );
  // Tf may be inherited from page-level state outside this line's BT/ET.
  // Default to 1 when absent — the Tm we emit will carry the page-space scale.
  const originalTf = getOriginalTfFontSizeForLine(line) || 1;
  const fontScale = originalTf / upm;
  const glyphs = Array.isArray(line.glyphPlacements) && line.glyphPlacements.length
    ? line.glyphPlacements
    : (Array.isArray(primaryRun.glyphPlacements) ? primaryRun.glyphPlacements : []);
  const firstGlyph = glyphs.find(g => g && Array.isArray(g.matrix) && g.matrix.length >= 6
    && (Math.abs(Number(g.matrix[0])) > 1e-8 || Math.abs(Number(g.matrix[3])) > 1e-8));
  if (!firstGlyph) return null;
  const gm = firstGlyph.matrix;
  // Divide out font scale to get the CTM×Tm matrix (page-level scale/direction).
  const tmA = Number(gm[0]) / fontScale;
  const tmB = Number(gm[1]) / fontScale;
  const tmC = Number(gm[2]) / fontScale;
  const tmD = Number(gm[3]) / fontScale;
  // glyph.matrix[4:5] is the first glyph's page position (after any Td).
  // Back-calculate the Tm ORIGIN: tmE = glyphX - tmA*Td.tx - tmC*Td.ty, etc.
  const origOps = Array.isArray(line.operatorGroups) ? line.operatorGroups : [];
  const firstTd = extractFirstTdFromOps(origOps);
  const tmE = Number(gm[4]) - tmA * firstTd.tx - tmC * firstTd.ty;
  const tmF = Number(gm[5]) - tmB * firstTd.tx - tmD * firstTd.ty;
  return [tmA, tmB, tmC, tmD, tmE, tmF];
}

// Replace every Tm operator in operatorGroups with pageLevelTm, and convert
// any subsequent Td operators from absolute-from-Tm (Google Docs per-word BT/ET
// style) to relative-from-previous-line-matrix (required for a merged flat BT).
//
// Google Docs PDFs place each word in its own BT/ET block with a fresh Tm, so
// the Td values within a line's operatorGroups are absolute (each is an offset
// from the shared Tm).  In a merged BT block the Td values accumulate, shifting
// every word further off the baseline.  We fix this by tracking the accumulated
// line-matrix position and converting each Td to the incremental delta.
function substituteAllTmsInOps(operatorGroups, pageLevelTm) {
  const tmStr = pageLevelTm.map(n => formatPdfNumber(Number(n))).join(' ') + ' Tm';
  const tmPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s+){5}[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s+Tm\s*$/;
  const tdPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Td\s*$/;
  // Flatten any multi-line BT/ET block strings before processing so Tm patterns
  // inside them can be matched and substituted.
  const flat = [];
  for (const op of operatorGroups) {
    const s = String(op || '');
    if (s.indexOf('\n') >= 0) flat.push(...s.split(/\r?\n/).filter(t => t.trim()));
    else flat.push(s);
  }
  operatorGroups = flat;

  const distinctTms = new Set();
  for (const op of operatorGroups) {
    const t = String(op || '').trim();
    if (tmPattern.test(t)) {
      distinctTms.add(t.replace(/\s+/g, ' '));
      if (distinctTms.size > 1) return operatorGroups.slice();
    }
  }

  let accTx = 0, accTy = 0, sawTm = false, firstTd = true;

  return operatorGroups.map(op => {
    const trimmed = String(op || '').trim();

    if (tmPattern.test(trimmed)) {
      accTx = 0; accTy = 0; sawTm = true; firstTd = true;
      return tmStr;
    }

    if (sawTm) {
      const m = trimmed.match(tdPattern);
      if (m) {
        const txAbs = Number(m[1]);
        const tyAbs = Number(m[2]);
        if (firstTd) {
          // First Td after Tm: keep as-is; it is the line's baseline position.
          firstTd = false;
          accTx = txAbs; accTy = tyAbs;
          return op;
        }
        // Subsequent Td: convert from absolute (relative to Tm origin) to
        // relative (incremental from current line-matrix position).
        const txRel = txAbs - accTx;
        const tyRel = tyAbs - accTy;
        accTx = txAbs; accTy = tyAbs;
        return formatPdfNumber(txRel) + ' ' + formatPdfNumber(tyRel) + ' Td';
      }
    }

    return op;
  });
}

// Count the number of encoded characters in a serialized PDF text token.
function countHexStringChars(hexStr, bytesPerChar) {
  const inner = String(hexStr).trim().replace(/^<|>$/g, '').replace(/\s/g, '');
  const bpc = Math.max(1, Number(bytesPerChar) || 1);
  return Math.max(0, Math.floor(inner.length / (bpc * 2)));
}

function countLiteralStringChars(literalStr, bytesPerChar) {
  const raw = String(literalStr || '').trim();
  const inner = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1, -1) : raw;
  const bpc = Math.max(1, Number(bytesPerChar) || 1);
  return Math.max(0, Math.floor(decodePdfLiteralStringToBytes(inner).length / bpc));
}

function countSerializedTextTokenChars(token, bytesPerChar) {
  const raw = String(token || '').trim();
  if (!raw) return 0;
  if (raw.startsWith('<') && raw.endsWith('>')) return countHexStringChars(raw, bytesPerChar);
  if (raw.startsWith('(') && raw.endsWith(')')) return countLiteralStringChars(raw, bytesPerChar);
  return 0;
}

// Count characters in a Tj or TJ show operator.
function countShowOpChars(op, bytesPerChar) {
  const t = String(op || '').trim();
  const tjMatch = t.match(/^(\((?:\\.|[^\\)])*\)|<[^>]*>)\s+(?:Tj|'|")\s*$/);
  if (tjMatch) return countSerializedTextTokenChars(tjMatch[1], bytesPerChar);
  const tjArrayMatch = t.match(/^\[([^\]]*)\]\s+TJ\s*$/);
  if (tjArrayMatch) {
    let total = 0;
    for (const token of tjArrayMatch[1].match(/\((?:\\.|[^\\)])*\)|<[^>]*>/g) || []) {
      total += countSerializedTextTokenChars(token, bytesPerChar);
    }
    return total;
  }
  return 1;
}

// Build per-word BT/ET blocks for an UNEDITED line, giving each word its own
// independent placement.
//
// Google Docs PDFs place each word in its own BT/ET block inside its own q/cm
// context, so each word's Td is an ABSOLUTE position in that local CTM — not
// relative to adjacent words.  When we flatten everything into one BT block the
// Tds accumulate and words staircase down the page.  Replaying each original Td
// inside its own BT/ET block avoids that, and is more stable than picking word
// anchors by walking glyph indices after neighboring lines have been deleted.
function buildUnEditedPerWordOps(outputContainer, line) {
  const rawOps = Array.isArray(line.operatorGroups) ? line.operatorGroups : [];
  if (!rawOps.length) return null;
  // Flatten multi-line BT/ET block strings (Word PDFs store each word/char as
  // a single string like "BT\n/F1 11 Tf\n...\nTj\nET") into individual tokens
  // so the setup and show-op loops below can parse them correctly.
  const ops = [];
  for (const op of rawOps) {
    const s = String(op || '');
    if (s.indexOf('\n') >= 0) ops.push(...s.split(/\r?\n/).filter(t => t.trim()));
    else ops.push(s);
  }

  // Glyph placements for this line (page-space positions, one per character).
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const allGlyphs = (Array.isArray(line.glyphPlacements) && line.glyphPlacements.length)
    ? line.glyphPlacements
    : (primaryRun && Array.isArray(primaryRun.glyphPlacements) ? primaryRun.glyphPlacements : []);

  // Tf may be set outside this line's BT/ET (page-level state). When absent
  // from the line ops, default to 1; we'll inject `/<fontName> 1 Tf` into
  // setupOps so the per-word block is self-contained.
  const lineHasTf = getOriginalTfFontSizeForLine(line) > 0;
  const originalTf = lineHasTf ? getOriginalTfFontSizeForLine(line) : 1;
  const runsForFallback = Array.isArray(line.runs) ? line.runs : [];
  if (!allGlyphs.length && !runsForFallback.length) return null;

  // Resolve upm for fontScale.
  const fontName = primaryRun && typeof primaryRun.font === 'string' ? primaryRun.font : null;
  if (!lineHasTf && !fontName) return null;
  const textLayerState = outputContainer && outputContainer.__pdfTextLayerState;
  const pageData = textLayerState && textLayerState.pageData;
  const fontCache = line.__pdfFontCache || (pageData && pageData.fontCache) || null;
  const fonts = (typeof window !== 'undefined' && typeof window.buildFontMapFromCache === 'function')
    ? window.buildFontMapFromCache(fontCache) : null;
  // run.font is usually the page's font RESOURCE tag (/F4), but some parser
  // paths store the basefont name instead ("AAAAAA+DejaVuSans"). Emitting a
  // Tf with a name that isn't in the page's /Font dict makes viewers drop
  // every following show op ("No font in show") — chunks of untouched text
  // silently vanished from redaction saves. The RAW font cache is keyed by
  // the true resource tags (buildFontMapFromCache adds basefont/family alias
  // keys on top), so resolve through it.
  let resolvedFontName = fontName;
  if (fontName && fontCache) {
    const rawEntries = fontCache instanceof Map
      ? Array.from(fontCache.entries())
      : Object.entries(fontCache);
    const stripped = String(fontName).replace(/^\//, '');
    const isRawKey = rawEntries.some(([key]) => {
      const k = String(key).replace(/^\//, '');
      return k === stripped;
    });
    if (!isRawKey) {
      const wanted = stripped.replace(/^[A-Z]{6}\+/, '');
      for (const [key, entry] of rawEntries) {
        const base = String(
          (entry && (entry.baseFont || entry.name || entry.fontName)) || ''
        ).replace(/^\//, '').replace(/^[A-Z]{6}\+/, '');
        if (base && base === wanted) {
          resolvedFontName = String(key).replace(/^\//, '');
          break;
        }
      }
    }
  }
  const fontEntry = fonts && resolvedFontName && (fonts[resolvedFontName] || fonts[String(resolvedFontName).replace(/^\//, '')] || null);
  const upm = Math.max(1,
    Number(fontEntry && fontEntry.ttf && fontEntry.ttf.unitsPerEm)
    || Number(fontEntry && fontEntry.cff && fontEntry.cff.unitsPerEm)
    || Number(fontEntry && fontEntry.type1 && fontEntry.type1.unitsPerEm)
    || 1000
  );
  const fontScale = originalTf / upm;

  const tmPat = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s+){5}[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s+Tm\s*$/;
  const tdPat = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Td\s*$/;
  const showPat = /(?:Tj|TJ|'|")\s*$/;

  // Collect setup ops (color, font, etc.) — everything before the first Td/show op.
  const setupOps = [];
  let oi = 0;
  while (oi < ops.length) {
    const t = String(ops[oi] || '').trim();
    if (t === 'BT' || t === 'ET') { oi++; continue; }
    if (tdPat.test(t) || showPat.test(t)) break;
    if (!tmPat.test(t)) setupOps.push(t); // exclude original (CTM-relative) Tm
    oi++;
  }
  // When the line's BT/ET inherits Tf from page-level state, inject an explicit
  // Tf so the rebuilt per-word block doesn't fall back to /KP1 + run.fontSize
  // (which is page-space-scaled and produces e.g. 90.25 instead of 9.5).
  if (!lineHasTf && (resolvedFontName || fontName)) {
    const hasTfInSetup = setupOps.some((op) => /\bTf\b/.test(String(op || '')));
    if (!hasTfInSetup) {
      const resName = String(resolvedFontName || fontName).replace(/^\//, '');
      setupOps.push(`/${resName} 1 Tf`);
    }
  }

  // Parse into (Td + show-op) groups, one per word.
  const wordRecords = [];
  let pendingTd = '';
  while (oi < ops.length) {
    const t = String(ops[oi] || '').trim();
    if (t === 'BT' || t === 'ET') { oi++; continue; }
    if (tdPat.test(t)) {
      pendingTd = t;
      oi++;
      while (oi < ops.length) {
        const s = String(ops[oi] || '').trim();
        if (s === 'BT' || s === 'ET') { oi++; continue; }
        if (tdPat.test(s)) break;
        if (showPat.test(s)) { wordRecords.push({ td: pendingTd, showOp: s }); oi++; break; }
        oi++;
      }
    } else if (showPat.test(t)) {
      wordRecords.push({ td: pendingTd, showOp: t }); oi++;
    } else {
      oi++;
    }
  }
  if (!wordRecords.length) return null;

  const blocks = [];
  const lineTm = getPageLevelTmFromGlyphPlacement(outputContainer, line);
  if (lineTm && wordRecords.every((record) => tdPat.test(String(record && record.td || '').trim()))) {
    const lineTmStr = lineTm.map(n => formatPdfNumber(Number(n))).join(' ') + ' Tm';
    for (const record of wordRecords) {
      blocks.push('BT\n' + [...setupOps, lineTmStr, record.td, record.showOp].join('\n') + '\nET');
    }
    return blocks.length ? blocks : null;
  }

  // Fallback for lines without reusable Td records: compute page-level Tm from
  // the first glyph/run of each word.
  const bytesPerChar = getPdfBytesPerCharForLine(line);
  let glyphIdx = 0;
  let runIdx = 0;
  for (const record of wordRecords) {
    const showOp = record.showOp;
    const glyph = allGlyphs.length ? allGlyphs[Math.min(glyphIdx, allGlyphs.length - 1)] : null;
    let tmStr;
    if (glyph && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6
        && (Math.abs(Number(glyph.matrix[0])) > 1e-8 || Math.abs(Number(glyph.matrix[3])) > 1e-8)) {
      const gm = glyph.matrix;
      const tmA = Number(gm[0]) / fontScale;
      const tmB = Number(gm[1]) / fontScale;
      const tmC = Number(gm[2]) / fontScale;
      const tmD = Number(gm[3]) / fontScale;
      const tmE = Number(gm[4]);
      const tmF = Number(gm[5]);
      tmStr = [tmA, tmB, tmC, tmD, tmE, tmF].map(n => formatPdfNumber(n)).join(' ') + ' Tm';
    } else if (runsForFallback.length) {
      // run.matrix = CTM × textStateMatrix (no font scale), use directly as Tm.
      const run = runsForFallback[Math.min(runIdx, runsForFallback.length - 1)];
      if (run && Array.isArray(run.matrix) && run.matrix.length >= 6
          && (Math.abs(Number(run.matrix[0])) > 1e-8 || Math.abs(Number(run.matrix[3])) > 1e-8)) {
        const m = run.matrix;
        tmStr = [m[0], m[1], m[2], m[3], m[4], m[5]].map(n => formatPdfNumber(Number(n))).join(' ') + ' Tm';
      } else {
        blocks.push('BT\n' + [...setupOps, showOp].join('\n') + '\nET');
        runIdx++;
        continue;
      }
    } else {
      // Fallback: use line-level Tm from first glyph.
      if (!lineTm) { blocks.push('BT\n' + [...setupOps, showOp].join('\n') + '\nET'); continue; }
      tmStr = lineTm.map(n => formatPdfNumber(n)).join(' ') + ' Tm';
    }
    blocks.push('BT\n' + [...setupOps, tmStr, showOp].join('\n') + '\nET');
    glyphIdx += Math.max(1, countShowOpChars(showOp, bytesPerChar));
    runIdx++;
  }

  return blocks.length ? blocks : null;
}

function getOriginalTextPlacementBlocksForLine(line) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  const placement = [];
  for (const block of groups) {
    const trimmed = String(block || '').trim();
    if (!trimmed) continue;
    if (isTextboxTextShowOperatorBlock(trimmed)) break;
    if (/\b(?:Tm|Td|TD|T\*)\s*$/.test(trimmed)) {
      placement.push(trimmed);
    }
  }
  return placement;
}

function getLinePositionDeltaCss(line, extraDelta) {
  const delta = line && line.__pdfPositionDeltaCss;
  const dx = (delta && typeof delta === 'object' ? Number(delta.dx) || 0 : 0)
    + (extraDelta && typeof extraDelta === 'object' ? Number(extraDelta.dx) || 0 : 0);
  const dy = (delta && typeof delta === 'object' ? Number(delta.dy) || 0 : 0)
    + (extraDelta && typeof extraDelta === 'object' ? Number(extraDelta.dy) || 0 : 0);
  return { dx, dy };
}

function getLineLocalScale(line) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const cssSize = Number(primaryRun && primaryRun.fontSize) || 0;
  const pdfSize = getOriginalTfFontSizeForLine(line);
  if (cssSize > 0 && pdfSize > 0) return Math.max(0.0001, cssSize / pdfSize);
  return 1;
}

function applyPositionDeltaToPlacementBlocks(line, placementBlocks, extraDelta) {
  const blocks = Array.isArray(placementBlocks) ? placementBlocks.slice() : [];
  const delta = getLinePositionDeltaCss(line, extraDelta);
  if (Math.abs(delta.dx) < 0.001 && Math.abs(delta.dy) < 0.001) return blocks;
  const scale = getLineLocalScale(line);
  const localDx = delta.dx / scale;
  const localDy = -delta.dy / scale;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const text = String(blocks[i] || '').trim();
    const td = text.match(/^([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(Td|TD)$/);
    if (td) {
      blocks[i] = `${formatPdfNumber(Number(td[1]) + localDx)} ${formatPdfNumber(Number(td[2]) + localDy)} ${td[3]}`;
      return blocks;
    }
    const tm = text.match(/^([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tm$/);
    if (tm) {
      blocks[i] = `${formatPdfNumber(tm[1])} ${formatPdfNumber(tm[2])} ${formatPdfNumber(tm[3])} ${formatPdfNumber(tm[4])} ${formatPdfNumber(Number(tm[5]) + localDx)} ${formatPdfNumber(Number(tm[6]) + localDy)} Tm`;
      return blocks;
    }
  }
  return blocks;
}

function getFlowFontResourceName(line) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const originalResource = getOriginalTfResourceNameForLine(line);
  const requested = String((primaryRun && primaryRun.font) || '').replace(/^\//, '');
  const requestedLooksLikeResource = requested && (
    requested === originalResource
    || /^F\d+$/i.test(requested)
    || /^TT\d+$/i.test(requested)
  );
  return escapePdfNameToken(
    requestedLooksLikeResource
      ? requested
      : (originalResource || requested || 'F1')
  );
}

// writer.html-style identity Tm. The PDF Tm is always [1 0 0 1 x y]; rotation
// support was removed because stale primaryRun.ux/uy was producing skewed text
// on edited lines.
function getFlowTextMatrix(outputContainer, line) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const state = (outputContainer && outputContainer.__pdfTextLayerState) || {};
  const logicalHeight = Number(state.logicalHeight)
    || Number(outputContainer && outputContainer.dataset && outputContainer.dataset.pageHeight)
    || 0;
  const offsetX = Number(state.offsetX) || 0;
  const offsetY = Number(state.offsetY) || 0;
  const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Math.max(12, Number(line && line.height) || 12));
  let cssX = Number(primaryRun && primaryRun.x);
  let cssY = Number(primaryRun && primaryRun.y);
  if (!Number.isFinite(cssX)) cssX = Number(line && line.left) || 0;
  if (!Number.isFinite(cssY)) cssY = (Number(line && line.top) || 0) + fontSize * 0.78;
  return [1, 0, 0, 1, cssX + offsetX, logicalHeight + offsetY - cssY];
}

function serializeCodePointAsHexToken(codePoint, bytesPerChar) {
  const bpc = Math.max(2, Number(bytesPerChar) || 2);
  const code = Math.max(0, Number(codePoint) || 0);
  if (code <= 0xFFFF) {
    return `<${code.toString(16).padStart(bpc * 2, '0').toUpperCase()}>`;
  }
  const cp = code - 0x10000;
  const hi = 0xD800 + (cp >> 10);
  const lo = 0xDC00 + (cp & 0x3FF);
  return `<${hi.toString(16).padStart(4, '0').toUpperCase()}${lo.toString(16).padStart(4, '0').toUpperCase()}>`;
}

function buildEncodedTokenMapForPdfFont(pdfFont) {
  if (!pdfFont) return null;
  const bytesPerChar = Math.max(1,
    (typeof window !== 'undefined' && typeof window.bytesPerCharForFont === 'function')
      ? Number(window.bytesPerCharForFont(pdfFont)) || 1
      : Number(pdfFont && pdfFont.bytesPerChar) || 1
  );
  const reverse = new Map();
  const add = (mapped, code) => {
    if (mapped == null) return;
    const text = typeof mapped === 'number' ? String.fromCodePoint(mapped) : String(mapped);
    const chars = Array.from(text);
    if (chars.length !== 1) return;
    if (!reverse.has(chars[0])) reverse.set(chars[0], formatPdfTextCodeToken(code, bytesPerChar));
  };
  const toUnicode = pdfFont.toUnicode && (pdfFont.toUnicode.map || pdfFont.toUnicode);
  if (toUnicode && typeof toUnicode === 'object') {
    for (const [code, mapped] of Object.entries(toUnicode)) {
      if (!/^\d+$/.test(String(code))) continue;
      add(mapped, Number(code));
    }
  }
  const encodingMap = pdfFont.encodingMap;
  if (encodingMap && typeof encodingMap === 'object') {
    const entries = Array.isArray(encodingMap)
      ? encodingMap.map((value, index) => [index, value])
      : Object.entries(encodingMap);
    for (const [code, mapped] of entries) {
      if (!Number.isFinite(Number(code))) continue;
      add(mapped, Number(code));
    }
  }
  const isSimple = !pdfFont.isComposite && bytesPerChar === 1;
  if (isSimple) {
    const encoding = String(pdfFont.encoding || '');
    if (/WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding) || !reverse.size) {
      for (let code = 0x20; code <= 0x7E; code++) {
        const ch = String.fromCharCode(code);
        if (!reverse.has(ch)) reverse.set(ch, formatPdfTextCodeToken(code, 1));
      }
      if (!reverse.has('\n')) reverse.set('\n', formatPdfTextCodeToken(0x0A, 1));
      if (!reverse.has('\r')) reverse.set('\r', formatPdfTextCodeToken(0x0D, 1));
      if (!reverse.has('\t')) reverse.set('\t', formatPdfTextCodeToken(0x09, 1));
    }
  }
  return { map: reverse.size ? reverse : null, bytesPerChar, isSimple };
}

function getFlowFontResourceNameForRun(line, run) {
  const originalResource = getOriginalTfResourceNameForLine(line);
  const requested = String((run && run.font) || '').replace(/^\//, '');
  const requestedLooksLikeResource = requested && (
    requested === originalResource
    || /^F\d+$/i.test(requested)
    || /^TT\d+$/i.test(requested)
  );
  return escapePdfNameToken(
    requestedLooksLikeResource ? requested : (originalResource || requested || 'F1')
  );
}

function resolvePdfFontForRun(line, run) {
  const fontCache = line && line.__pdfFontCache;
  const fontName = run && run.font;
  if (!fontCache) return null;
  const readFont = (name) => {
    if (!name) return null;
    if (fontCache instanceof Map) return fontCache.get(name) || null;
    return fontCache[name] || null;
  };
  if (fontName) {
    const direct = readFont(fontName);
    if (direct) return direct;
  }
  // Try Tf resource name in this run's / line's operator groups (e.g. "/F4 ... Tf")
  const groups = []
    .concat(Array.isArray(run && run.operatorGroups) ? run.operatorGroups : [])
    .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : []);
  for (const block of groups) {
    const m = String(block || '').match(/\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
    if (!m) continue;
    const byResource = readFont(m[1]);
    if (byResource) return byResource;
  }
  // Last resort: scan cache for an entry whose name fields match the BaseFont
  if (fontName) {
    const matchByName = (entry) => {
      const names = [entry && entry.name, entry && entry.baseFont, entry && entry.fontName].filter(Boolean);
      return names.includes(fontName);
    };
    if (fontCache instanceof Map) {
      for (const entry of fontCache.values()) if (matchByName(entry)) return entry;
    } else {
      for (const key of Object.keys(fontCache)) {
        const entry = fontCache[key];
        if (matchByName(entry)) return entry;
      }
    }
  }
  return null;
}

function resolveFontResourceNameForRun(line, run, pdfFont) {
  // Prefer the resource name actually used in the original Tf operator —
  // that's what the PDF page's resource dictionary will recognize.
  const groups = []
    .concat(Array.isArray(run && run.operatorGroups) ? run.operatorGroups : [])
    .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : []);
  for (const block of groups) {
    const m = String(block || '').match(/\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
    if (m) return escapePdfNameToken(m[1]);
  }
  // Fallback: find which fontCache key holds this entry
  const fontCache = line && line.__pdfFontCache;
  if (fontCache && pdfFont) {
    const entries = fontCache instanceof Map
      ? Array.from(fontCache.entries())
      : Object.entries(fontCache);
    for (const [key, entry] of entries) {
      if (entry === pdfFont) return escapePdfNameToken(key);
    }
  }
  return getFlowFontResourceNameForRun(line, run);
}

function getLineFontCandidatesForFlow(line) {
  const runs = Array.isArray(line && line.runs) ? line.runs : [];
  if (!runs.length) return [];
  const candidates = [];
  const seenFonts = new Set();
  for (const run of runs) {
    const pdfFont = resolvePdfFontForRun(line, run);
    if (!pdfFont || seenFonts.has(pdfFont)) continue;
    seenFonts.add(pdfFont);
    const enc = buildEncodedTokenMapForPdfFont(pdfFont);
    if (!enc || !enc.map) continue;
    candidates.push({
      run,
      fontResourceName: resolveFontResourceNameForRun(line, run, pdfFont),
      pdfFont,
      enc,
      cssFontSize: Number(run && run.fontSize) || 0,
      cssFamily: (run && (run.fontDisplayName || run.font)) || 'sans-serif',
    });
  }
  return candidates;
}

function measureFlowTextWidth(line, text, fontSize, charSpacing, cssFamilyOverride) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const source = String(text || '');
  const fs = Math.max(1, Number(fontSize) || 12);
  let width = 0;

  // Prefer PDF font width tables over CSS canvas measurement — they match what
  // the PDF viewer (and the save-path TJ/Td layout) actually uses.
  const pdfMetrics = primaryRun && primaryRun.sourcePdfFontMetrics;
  const pdfWidths = pdfMetrics && pdfMetrics.widths;
  const firstChar = pdfMetrics && Number.isFinite(Number(pdfMetrics.firstChar)) ? Number(pdfMetrics.firstChar) : null;
  const missingWidth = pdfMetrics && Number.isFinite(Number(pdfMetrics.missingWidth)) ? Number(pdfMetrics.missingWidth) : null;
  if (pdfWidths && firstChar !== null) {
    // PDF widths are in units of 1/1000 of a text unit. Scale to CSS px.
    const scale = fs / 1000;
    width = Array.from(source).reduce((sum, ch) => {
      const code = ch.codePointAt(0);
      let w;
      if (Array.isArray(pdfWidths)) {
        const idx = code - firstChar;
        w = (idx >= 0 && idx < pdfWidths.length) ? Number(pdfWidths[idx]) : (missingWidth != null ? missingWidth : 500);
      } else if (pdfWidths && typeof pdfWidths === 'object') {
        w = Number(pdfWidths[code] != null ? pdfWidths[code] : (pdfWidths[ch] != null ? pdfWidths[ch] : (missingWidth != null ? missingWidth : 500)));
      } else {
        w = missingWidth != null ? missingWidth : 500;
      }
      return sum + w * scale;
    }, 0);
  }

  // Fall back to CSS canvas measurement when no PDF metrics available.
  if (!(width > 0) && typeof document !== 'undefined') {
    try {
      const canvas = measureFlowTextWidth._canvas || (measureFlowTextWidth._canvas = document.createElement('canvas'));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const cssFamily = cssFamilyOverride
          || (primaryRun && (primaryRun.fontDisplayName || primaryRun.font))
          || 'sans-serif';
        ctx.font = `${fs}px ${cssFamily}`;
        width = ctx.measureText(source).width || 0;
      }
    } catch (_) {}
  }
  if (!(width > 0)) width = Array.from(source).reduce((sum, ch) => sum + (ch === ' ' ? 0.35 : 0.55) * fs, 0);
  width += Math.max(0, Array.from(source).length - 1) * (Number(charSpacing) || 0);
  return width;
}

function buildFlowTextboxOperatorBlocks(outputContainer, line, editedText) {
  let text = normalizeTextboxEditableText(editedText);
  if (!text.length) return [];
  // Multi-line text (from synthetic overflow lines saved with \n separators).
  // Keep the saved visual lines intact. Flattening them into one paragraph and
  // re-wrapping later changes word spacing and breaks justified documents.
  if (text.includes('\n')) {
    const chunks = text.split('\n');
    if (chunks.length < 2) {
      text = chunks.join('').trim();
      if (!text) return [];
      // fall through to normal single-chunk processing below
    } else {
      const lhMult = Number(line && line.__pdfLineHeightMultiplier);
      const baseFontSizeForLh = Number(line && line.runs && line.runs[0] && line.runs[0].fontSize) || Number(line && line.height) || 12;
      const lineHeight = Number.isFinite(lhMult) && lhMult > 0
        ? Math.max(1, lhMult * baseFontSizeForLh)
        : Math.max(1, Number(line && line.height) || baseFontSizeForLh);
      // Build the first chunk fully, then append subsequent chunks inside the
      // same BT/ET by removing the trailing ET, adding a Td advance, and
      // appending the inner content (everything between BT and ET of each
      // subsequent chunk, but skipping the initial placement Tm/Td).
      const chunkLine = (chunkIndex) => {
        const baseDelta = line && line.__pdfPositionDeltaCss && typeof line.__pdfPositionDeltaCss === 'object'
          ? line.__pdfPositionDeltaCss
          : null;
        const keepExplicitJustify = String(line && line.__pdfTextAlign || '').toLowerCase() === 'justify';
        return Object.assign({}, line, {
          __pdfPositionDeltaCss: {
            dx: Number(baseDelta && baseDelta.dx) || 0,
            dy: (Number(baseDelta && baseDelta.dy) || 0) + chunkIndex * lineHeight
          },
          __pdfHasHardLineBreaks: false,
          __pdfIsLastLineInParagraph: keepExplicitJustify
            ? false
            : chunkIndex === chunks.length - 1
            ? true
            : !!(line && line.__pdfIsLastLineInParagraph && chunks.length === 1),
          __pdfSkipJustify: keepExplicitJustify
            ? false
            : chunkIndex === chunks.length - 1
            ? true
            : !!(line && line.__pdfSkipJustify && chunks.length === 1)
        });
      };
      let firstIndex = 0;
      while (firstIndex < chunks.length && !chunks[firstIndex].length) firstIndex += 1;
      if (firstIndex >= chunks.length) return [];
      const firstBlocks = buildFlowTextboxOperatorBlocks(outputContainer, chunkLine(firstIndex), chunks[firstIndex]);
      // Ensure first block ends with ET; if not (empty result), bail.
      if (!firstBlocks.length || firstBlocks[firstBlocks.length - 1] !== 'ET') return firstBlocks;
      const allBlocks = firstBlocks.slice(0, -1); // remove trailing ET
      for (let ci = firstIndex + 1; ci < chunks.length; ci++) {
        allBlocks.push(`0 ${formatPdfNumber(-lineHeight)} Td`);
        if (!chunks[ci].length) continue;
        const inner = buildFlowTextboxOperatorBlocks(outputContainer, chunkLine(ci), chunks[ci]);
        // Extract interior: find BT, skip past initial placement ops (Tm/Td immediately
        // after BT), then take everything up to (but not including) the closing ET.
        const btIdx = inner.indexOf('BT');
        const etIdx = inner.lastIndexOf('ET');
        if (btIdx >= 0 && etIdx > btIdx) {
          const content = [];
          let sawShow = false;
          for (let ii = btIdx + 1; ii < etIdx; ii++) {
            const block = String(inner[ii] || '');
            const trimmed = block.trim();
            if (!sawShow && /\b(?:Tm|Td|TD|T\*)\s*$/.test(trimmed)) {
              continue;
            }
            content.push(inner[ii]);
            if (/(?:Tj|TJ|'|")\s*$/.test(trimmed)) sawShow = true;
          }
          allBlocks.push(...content);
        }
      }
      allBlocks.push('ET');
      return allBlocks;
    }
  }
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const originalFontSize = getOriginalTfFontSizeForLine(line);
  // When the line's BT/ET has no Tf (page-level Tf state) AND we re-use the
  // original placement Tm (which carries the page-space scale), the emitted
  // Tf must be 1 to avoid double-scaling — using primaryRun.fontSize here
  // produces e.g. /KP1 90.25 Tf with a 9.5×9.5 Tm.
  const placementBlocksForTm = getOriginalTextPlacementBlocksForLine(line);
  const placementTm = placementBlocksForTm.find((b) => /\bTm\s*$/.test(String(b || '').trim())) || '';
  const placementTmHasScale = (() => {
    const m = placementTm.trim().match(/^([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+/);
    if (!m) return false;
    const sx = Math.hypot(Number(m[1]) || 0, Number(m[2]) || 0);
    const sy = Math.hypot(Number(m[3]) || 0, Number(m[4]) || 0);
    return sx > 1.001 || sy > 1.001;
  })();
  const fontSize = Math.max(1, originalFontSize
    || (placementTmHasScale ? 1 : 0)
    || Number(primaryRun && primaryRun.fontSize)
    || Math.max(12, Number(line && line.height) || 12));
  const matrix = getFlowTextMatrix(outputContainer, line);
  const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '#000000') || [0, 0, 0];
  const charSpacing = Number(primaryRun && primaryRun.charSpacing) || 0;
  const charSpacingCss = Number(primaryRun && (primaryRun.charSpacingCss != null ? primaryRun.charSpacingCss : primaryRun.charSpacing)) || 0;
  let wordSpacing = Number(primaryRun && primaryRun.wordSpacing) || 0;
  const textAlign = String(line && line.__pdfTextAlign || line && line.alignment || '').toLowerCase();
  const originalTextForFlow = typeof (line && line.__originalTextForRebuild) === 'string'
    ? normalizeTextboxEditableText(line.__originalTextForRebuild)
    : normalizeTextboxEditableText(line && line.text || '');
  const originalWordsForFlow = originalTextForFlow.trim().split(/\s+/).filter(Boolean);
  const editedWordsForFlow = String(text || '').trim().split(/\s+/).filter(Boolean);
  const editedWordsAreOriginalPrefix = editedWordsForFlow.length > 0
    && editedWordsForFlow.length <= originalWordsForFlow.length
    && editedWordsForFlow.every((word, index) => word === originalWordsForFlow[index]);
  const justifySequenceChangedForFlow = textAlign === 'justify'
    && originalWordsForFlow.length > 1
    && editedWordsForFlow.length > 0
    && !editedWordsAreOriginalPrefix;
  const skipJustifyForLastLine = textAlign === 'justify'
    && (line && (line.__pdfIsLastLineInParagraph === true || line.__pdfSkipJustify === true));
  const effectiveTextAlign = textAlign;
  const fitWidth = Math.max(0, Number(line && line.__pdfFitWidth) || Number(line && line.width) || 0);
  const cssFontSize = Number(primaryRun && primaryRun.fontSize) || fontSize;

  let alignmentDx = 0;
  if ((effectiveTextAlign === 'center' || effectiveTextAlign === 'right') && fitWidth > 0) {
    // Compute box-relative anchors so user-initiated alignment changes
    // (e.g. left → center) actually re-position within the textbox, instead of
    // only shifting by ink-width delta (which is ~0 when text is unchanged).
    const origAlign = String(line && line.alignment || '').toLowerCase() || 'left';
    const originalText = typeof (line && line.__originalTextForRebuild) === 'string'
      ? line.__originalTextForRebuild
      : String(line && line.text || '');
    const sameText = normalizeTextboxEditableText(text) === normalizeTextboxEditableText(originalText);
    if (!(sameText && effectiveTextAlign === origAlign)) {
      const textWidth = measureFlowTextWidth(line, text, cssFontSize, charSpacingCss);
      const origInkWidth = Math.max(0, Number(line && line.width) || 0) || fitWidth;
      const startOffset = (align, w) => {
        if (align === 'center') return Math.max(0, (fitWidth - w) / 2);
        if (align === 'right')  return Math.max(0, fitWidth - w);
        return 0;
      };
      alignmentDx = startOffset(effectiveTextAlign, textWidth) - startOffset(origAlign, origInkWidth);
    }
  }
  if (effectiveTextAlign === 'justify' && fitWidth > 0 && /\S+\s+\S+/.test(text)) {
    const justifiedText = text.trim().replace(/\s+/g, ' ');
    const spaceCount = (justifiedText.match(/ /g) || []).length;
    if (spaceCount > 0) {
      const textWidth = measureFlowTextWidth(line, justifiedText, cssFontSize, charSpacingCss);
      wordSpacing = Math.max(0, (fitWidth - textWidth) / spaceCount);
      text = justifiedText;
    }
  }

  // wordSpacing for justify was computed from CSS px widths (fitWidth, measureFlowTextWidth).
  // Tw expects text-space units where 1 unit = cssFontSize CSS px (the em of the displayed font).
  // So Tw = wordSpacing_css / cssFontSize. TJ kern = -Tw * 1000 (thousandths of a text-space unit).
  // For non-justify, wordSpacing comes from primaryRun.wordSpacing which is already in text-space units
  // (directly from the PDF Tw operator).
  const wordSpacingPdf = effectiveTextAlign === 'justify' && cssFontSize > 0
    ? wordSpacing / cssFontSize
    : wordSpacing;

  // Per-font segmentation (writer.html-style): pick the run whose font can
  // encode each char, prefer primary font when multiple match. Chars no font
  // can encode fall back to a literal under the primary resource name.
  const candidates = getLineFontCandidatesForFlow(line);
  const primaryName = getFlowFontResourceName(line);
  candidates.sort((a, b) => {
    if (a.fontResourceName === primaryName) return -1;
    if (b.fontResourceName === primaryName) return 1;
    return 0;
  });
  const primaryCandidate = candidates[0] || null;
  const fallbackBpc = (primaryCandidate && primaryCandidate.enc && primaryCandidate.enc.bytesPerChar)
    || getPdfBytesPerCharForLine(line);
  const allowFallbackLiteral = isSimpleSingleBytePdfFontForRebuild(line);

  // KP fallback font name based on the line's primary font style
  const kpFallbackName = (() => {
    const fn = String((primaryRun && (primaryRun.fontDisplayName || primaryRun.font)) || '').toLowerCase();
    const bold = /bold|black|heavy|semibold|demibold|medium/.test(fn);
    const italic = /italic|oblique/.test(fn);
    return bold && italic ? 'KP4' : bold ? 'KP2' : italic ? 'KP3' : 'KP1';
  })();

  const tokenForChar = (ch) => {
    for (const cand of candidates) {
      const m = cand.enc && cand.enc.map;
      if (m && m.has(ch)) return { token: m.get(ch), fontKey: cand.fontResourceName, cand };
    }
    // If we have candidates but char isn't found in any subset → use KP fallback (correct glyph)
    if (candidates.length > 0) {
      return { token: `(${escapePdfLiteralString(ch)})`, fontKey: kpFallbackName, cand: null };
    }
    // No candidates (font not in cache) → use original font with best-effort literal to preserve widths
    const token = allowFallbackLiteral
      ? `(${escapePdfLiteralString(ch)})`
      : `<${ch.codePointAt(0).toString(16).padStart(2, '0').toUpperCase()}>`;
    return { token, fontKey: primaryName, cand: primaryCandidate };
  };

  // Per-char colors from line.runs (chars stay aligned to runs while the
  // edited text is a prefix of the original; otherwise extra chars inherit
  // the last seen color).
  const charColors = [];
  if (Array.isArray(line.runs)) {
    for (const r of line.runs) {
      const cc = r && r.color || null;
      const rt = String(r && r.text || '');
      for (let i = 0; i < rt.length; i++) charColors.push(cc);
    }
  }
  const colorRgbCache = new Map();
  const colorRgbFor = (idx) => {
    const key = charColors[idx] || (charColors.length ? charColors[charColors.length - 1] : null);
    if (!key) return rgb;
    if (colorRgbCache.has(key)) return colorRgbCache.get(key);
    const parsed = parseCssColorToPdfRgb(key) || rgb;
    colorRgbCache.set(key, parsed);
    return parsed;
  };
  const sameRgb = (a, b) => a && b && Math.abs(a[0]-b[0])<1e-4 && Math.abs(a[1]-b[1])<1e-4 && Math.abs(a[2]-b[2])<1e-4;

  const chars = Array.from(text);
  const segments = [];
  for (let idx = 0; idx < chars.length; idx++) {
    const ch = chars[idx];
    const picked = tokenForChar(ch);
    if (!picked || !picked.token) continue;
    const segColor = colorRgbFor(idx);
    const last = segments[segments.length - 1];
    if (last && last.fontKey === picked.fontKey && sameRgb(last.color, segColor)) {
      last.tokens.push(picked.token);
      last.text += ch;
    } else {
      segments.push({ fontKey: picked.fontKey, tokens: [picked.token], text: ch, cand: picked.cand, color: segColor });
    }
  }
  if (!segments.length) return [];

  const localScale = (cssFontSize > 0 && fontSize > 0) ? (cssFontSize / fontSize) : 1;
  const cssToTextSpace = localScale > 0 ? (1 / localScale) : 1;

  const encodeTextAsShow = (sourceText) => {
    const tokens = Array.from(String(sourceText || ''))
      .map((ch) => {
        const picked = tokenForChar(ch);
        return picked && picked.token ? picked.token : '';
      })
      .filter(Boolean);
    if (!tokens.length) return '';
    const merged = mergeSerializedTextTokens(tokens);
    return merged ? `${merged} Tj` : `[${tokens.join(' ')}] TJ`;
  };

  if (effectiveTextAlign === 'justify') {
    const originalGroups = getOriginalOperatorGroupsForRebuild(line);
    const placementBlocks = originalGroups
      .map((block) => String(block || '').trim())
      .filter((block) => /\b(?:Td|TD|T\*)\s*$/.test(block));
    const originalShowCount = originalGroups.reduce((count, block) => count + (isTextboxTextShowOperatorBlock(block) ? 1 : 0), 0);
    const words = text.trim().split(/\s+/).filter(Boolean);
    const originalTextForPlacement = typeof (line && line.__originalTextForRebuild) === 'string'
      ? line.__originalTextForRebuild
      : String(line && line.text || '');
    const originalWordsForPlacement = originalTextForPlacement.trim().split(/\s+/).filter(Boolean);
    const canReuseOriginalWordPlacements = words.length > 1
      && words.every((word, index) => word === originalWordsForPlacement[index]);
    if (canReuseOriginalWordPlacements && placementBlocks.length > 1 && words.length > 1 && placementBlocks.length >= originalShowCount) {
      const originalTm = getOriginalTextPlacementBlocksForLine(line).find((block) => /\bTm\s*$/.test(block)) || '';
      const blocks = [`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`];
      const placementY = (() => {
        const firstPlacement = String(placementBlocks[0] || '').match(/([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(?:Td|TD)\s*$/);
        return firstPlacement ? Number(firstPlacement[2]) || 0 : 0;
      })();
      let nextExtraX = (() => {
        const runs = Array.isArray(line && line.runs) ? line.runs.filter((run) => run && String(run.text || '').trim()) : [];
        const lastRun = runs[runs.length - 1] || null;
        if (!lastRun) return 0;
        const lineLeft = Number(line && line.left) || 0;
        const cssX = (Number(lastRun.x) || lineLeft) - lineLeft;
        const cssW = Math.max(0, Number(lastRun.width) || 0);
        return (cssX + cssW + fontSize * 0.35) * cssToTextSpace;
      })();
      for (let i = 0; i < words.length; i++) {
        blocks.push('BT', `/${primaryName} ${formatPdfNumber(fontSize)} Tf`);
        if (i < placementBlocks.length) {
          if (originalTm) blocks.push(originalTm);
          blocks.push(placementBlocks[i]);
        } else {
          if (originalTm) blocks.push(originalTm);
          blocks.push(`${formatPdfNumber(nextExtraX)} ${formatPdfNumber(placementY)} Td`);
        }
        const show = encodeTextAsShow(words[i]);
        if (show) blocks.push(show);
        blocks.push('ET');
        if (i >= placementBlocks.length) {
          const advanceCss = measureFlowTextWidth(line, `${words[i]} `, cssFontSize, charSpacingCss);
          nextExtraX += advanceCss * cssToTextSpace;
        }
      }
      return blocks;
    }
  }

  // Positioning strategy: prefer the original PDF placement operators (Tm/Td)
  // because they encode any page CTM context (Y-flip, scale) the new identity
  // Tm cannot reproduce. Fall back to identity Tm only when the original
  // placement is unavailable. The first segment uses the placement; subsequent
  // segments advance with relative Td (in text-space units).
  const placementBlocks = applyPositionDeltaToPlacementBlocks(line, getOriginalTextPlacementBlocksForLine(line), { dx: alignmentDx, dy: 0 });
  const usePlacement = placementBlocks.length > 0;

  // Tw only applies to a literal 0x20 byte in a *simple* font. Composite (CID)
  // fonts ignore Tw entirely — for those we have to inject kern adjustments
  // into a TJ array instead. Decide per-segment.
  const segIsComposite = (seg) => !!(seg && seg.cand && seg.cand.enc && !seg.cand.enc.isSimple);
  const anySimpleSegment = segments.some((s) => !segIsComposite(s));
  const emitTw = Math.abs(wordSpacingPdf) > 0.0001 && anySimpleSegment;

  const blocks = [
    `${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`,
    'BT',
  ];
  if (Math.abs(charSpacing) > 0.0001) blocks.push(`${formatPdfNumber(charSpacing)} Tc`);
  if (emitTw) blocks.push(`${formatPdfNumber(wordSpacingPdf)} Tw`);

  if (usePlacement) {
    blocks.push(...placementBlocks);
  } else {
    const startX = matrix[4] + alignmentDx;
    const startY = matrix[5];
    blocks.push(`1 0 0 1 ${formatPdfNumber(startX)} ${formatPdfNumber(startY)} Tm`);
  }
  if (primaryName) {
    const hasFontOperator = blocks.some((block) => /\/[^\s/()[\]<>%]+\s+[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s+Tf\b/.test(String(block || '')));
    if (!hasFontOperator) {
      blocks.splice(2, 0, `/${primaryName} ${formatPdfNumber(fontSize)} Tf`);
    }
  }
  const drawingOps = getOriginalTextDrawingOpsForRebuild(line);
  if (drawingOps.length) blocks.push(...drawingOps);

  const originalTextForShowReuse = typeof (line && line.__originalTextForRebuild) === 'string'
    ? line.__originalTextForRebuild
    : String(line && line.text || '');
  if (originalTextForShowReuse && text === originalTextForShowReuse.slice(0, -1)) {
    const originalShowBlocks = getOriginalOperatorGroupsForRebuild(line)
      .filter((block) => isTextboxTextShowOperatorBlock(block));
    // Only safe when the original line emits a single show block — otherwise
    // prior blocks contain chars that we'd silently drop by emitting only the
    // trimmed last block.
    if (originalShowBlocks.length === 1) {
      const trimmedOriginalShow = trimLastSerializedTextTokenInBlock(originalShowBlocks[0], getPdfBytesPerCharForLine(line));
      if (trimmedOriginalShow && isTextboxTextShowOperatorBlock(trimmedOriginalShow)) {
        blocks.push(trimmedOriginalShow);
        blocks.push('ET');
        if (emitTw) blocks.push('0 Tw');
        return blocks;
      }
    }
  }

  // TJ kern adjustment for composite-font justify: kern numbers are in thousandths of a
  // text-space unit. wordSpacingPdf is already in text-space units, so kern = -wordSpacingPdf*1000.
  const kernForCompositeJustify = Math.abs(wordSpacingPdf) > 0.0001
    ? -wordSpacingPdf * 1000
    : 0;

  const buildShowForSegment = (seg) => {
    const useKern = segIsComposite(seg) && kernForCompositeJustify !== 0;
    if (!useKern) {
      const merged = mergeSerializedTextTokens(seg.tokens);
      return merged ? `${merged} Tj` : `[${seg.tokens.join(' ')}] TJ`;
    }
    const chars = Array.from(seg.text);
    const parts = [];
    let buf = [];
    const flush = () => {
      if (!buf.length) return;
      const merged = mergeSerializedTextTokens(buf);
      parts.push(merged || buf.join(' '));
      buf = [];
    };
    for (let i = 0; i < chars.length; i++) {
      buf.push(seg.tokens[i]);
      if (chars[i] === ' ' && i < chars.length - 1) {
        flush();
        parts.push(formatPdfNumber(kernForCompositeJustify));
      }
    }
    flush();
    return `[${parts.join(' ')}] TJ`;
  };

  let currentFontKey = null;
  let currentColor = rgb;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (i > 0) {
      const prev = segments[i - 1];
      const prevCssSize = (prev.cand && prev.cand.cssFontSize) || cssFontSize;
      const prevFamily = (prev.cand && prev.cand.cssFamily) || undefined;
      const widthCss = measureFlowTextWidth(line, prev.text, prevCssSize, charSpacingCss, prevFamily);
      const spaceCount = (prev.text.match(/ /g) || []).length;
      const advanceCss = widthCss + spaceCount * wordSpacing;
      const dx = advanceCss * cssToTextSpace;
      blocks.push(`${formatPdfNumber(dx)} 0 Td`);
    }
    if (seg.fontKey !== currentFontKey) {
      blocks.push(`/${seg.fontKey} ${formatPdfNumber(fontSize)} Tf`);
      currentFontKey = seg.fontKey;
    }
    if (seg.color && !sameRgb(seg.color, currentColor)) {
      blocks.push(`${formatPdfNumber(seg.color[0])} ${formatPdfNumber(seg.color[1])} ${formatPdfNumber(seg.color[2])} rg`);
      currentColor = seg.color;
    }
    blocks.push(buildShowForSegment(seg));
  }

  if (Math.abs(charSpacing) > 0.0001) blocks.push('0 Tc');
  if (emitTw) blocks.push('0 Tw');
  blocks.push('ET');

  return blocks;
}

function isTextboxTextShowOperatorBlock(block) {
  if (typeof block !== 'string') return false;
  const trimmed = block.trim();
  return /\b(?:Tj|TJ)\s*$/.test(trimmed) || /(?:'|")\s*$/.test(trimmed);
}

function hasTextboxTextPositioningOperator(groups) {
  if (!Array.isArray(groups) || !groups.length) return false;
  return groups.some((block) => {
    const trimmed = String(block || '').trim();
    return /\b(?:Tm|Td|TD|T\*)\s*$/.test(trimmed);
  });
}

function getTextboxTextShowOperatorKind(block) {
  const trimmed = String(block || '').trim();
  if (/\bTj\s*$/.test(trimmed)) return 'Tj';
  if (/\bTJ\s*$/.test(trimmed)) return 'TJ';
  if (/'\s*$/.test(trimmed)) return "'";
  if (/"\s*$/.test(trimmed)) return '"';
  return 'TJ';
}

const __overflowShiftMeasureCanvas = (typeof document !== 'undefined') ? document.createElement('canvas') : null;
const __overflowShiftMeasureCtx = __overflowShiftMeasureCanvas ? __overflowShiftMeasureCanvas.getContext('2d') : null;

function applyOverflowShiftToRebuiltGroups(line, groups) {
  if (!Array.isArray(groups) || !groups.length) return groups;
  const numRe = /^\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+(Td|TD)\s*$/;
  const tmRe = /^\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Tm\s*$/;
  const tfRe = /^\s*\/[^\s/()[\]<>%]+\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Tf\s*$/;
  const showRe = /(?:Tj|TJ|'|")\s*$/;
  const segments = [];
  let i = 0;
  while (i < groups.length) {
    const tok = String(groups[i] || '').trim();
    if (tok === 'BT') {
      const start = i;
      let end = i + 1;
      while (end < groups.length && String(groups[end] || '').trim() !== 'ET') end++;
      let tmHorizontal = true;
      let tmY = 0;
      let tmFound = false;
      let tdIdx = -1;
      let tdX = 0;
      let tdY = 0;
      let tdOp = 'Td';
      let fontSize = 0;
      let hasShow = false;
      let lastShowOp = '';
      const segOps = [];
      for (let j = start + 1; j < end; j++) {
        const s = String(groups[j] || '');
        const tm = s.match(tmRe);
        if (tm) {
          tmFound = true;
          const a = +tm[1], b = +tm[2], c = +tm[3], d = +tm[4];
          if (b !== 0 || c !== 0 || (a !== 1 && a !== -1) || (d !== 1 && d !== -1)) tmHorizontal = false;
          tmY = +tm[6];
          continue;
        }
        const td = s.match(numRe);
        if (td) {
          if (tdIdx < 0) { tdIdx = j; tdX = +td[1]; tdY = +td[2]; tdOp = td[3]; }
          else { segOps.push({ kind: 'td', tx: +td[1] }); }
          continue;
        }
        const tf = s.match(tfRe);
        if (tf) { fontSize = +tf[1]; continue; }
        if (showRe.test(s.trim())) { hasShow = true; lastShowOp = s; segOps.push({ kind: 'show', op: s }); }
      }
      if (tmFound && tmHorizontal && tdIdx >= 0 && hasShow) {
        segments.push({ start, end, tdIdx, tdX, tdY, tdOp, anchorY: tmY + tdY, fontSize, segIndex: segments.length, lastShowOp, segOps: segOps.slice() });
      }
      i = end + 1;
      continue;
    }
    i++;
  }
  if (segments.length < 2) return groups;
  const allRuns = Array.isArray(line && line.runs) ? line.runs : [];
  const runs = allRuns.filter((r) => r && Array.isArray(r.operatorGroups) && r.operatorGroups.length > 0);
  const charToCodeCache = new WeakMap();
  const buildCharToCode = (pdfFont) => {
    if (!pdfFont) return null;
    let map = charToCodeCache.get(pdfFont);
    if (map) return map;
    map = new Map();
    const addEntry = (code, mapped) => {
      if (mapped == null) return;
      const text = typeof mapped === 'number' ? String.fromCodePoint(mapped) : String(mapped);
      const chars = Array.from(text);
      if (chars.length !== 1) return;
      if (!map.has(chars[0])) map.set(chars[0], Number(code));
    };
    const tu = pdfFont.toUnicode && (pdfFont.toUnicode.map || pdfFont.toUnicode);
    if (tu && typeof tu === 'object') {
      for (const [code, mapped] of Object.entries(tu)) {
        if (/^\d+$/.test(String(code))) addEntry(Number(code), mapped);
      }
    }
    const enc = pdfFont.encodingMap;
    if (enc && typeof enc === 'object') {
      const entries = Array.isArray(enc) ? enc.map((v, i) => [i, v]) : Object.entries(enc);
      for (const [code, mapped] of entries) {
        if (Number.isFinite(Number(code))) addEntry(Number(code), mapped);
      }
    }
    // Include CID->Unicode pairs recovered from the embedded font (Identity-H
    // subsets with missing/partial ToUnicode) so char width lookups resolve.
    const cidToUnicode = pdfFont.__cidToUnicode;
    if (cidToUnicode instanceof Map) {
      for (const [code, mapped] of cidToUnicode) addEntry(Number(code), mapped);
    }
    if (!pdfFont.isComposite && Number(pdfFont.bytesPerChar || 1) === 1) {
      for (let code = 0x20; code <= 0x7E; code++) {
        const ch = String.fromCharCode(code);
        if (!map.has(ch)) map.set(ch, code);
      }
    }
    charToCodeCache.set(pdfFont, map);
    return map;
  };
  const widthForCode = (pdfFont, code) => {
    const w = pdfFont && pdfFont.widths;
    if (w) {
      let v;
      if (w instanceof Map) v = w.get(code);
      else v = w[code];
      if (Number.isFinite(Number(v)) && Number(v) > 0) return Number(v);
    }
    const mw = pdfFont && Number(pdfFont.missingWidth);
    if (Number.isFinite(mw) && mw > 0) return mw;
    return 500;
  };
  const measureWithCanvas = (run, text, fontSize) => {
    if (!__overflowShiftMeasureCtx) return 0;
    const fam = (run && run.__rebuiltCssFontFamily) || (run && run.fontDisplayName) || (run && run.font) || 'serif';
    __overflowShiftMeasureCtx.font = `${fontSize}px ${fam}`;
    return __overflowShiftMeasureCtx.measureText(text).width || 0;
  };
  const measureWidth = (segIdx, fontSize) => {
    const run = runs[segIdx];
    const text = String(run && run.text || '');
    if (!text.length || !(fontSize > 0)) return 0;
    const pdfFont = resolvePdfFontForRun(line, run);
    if (!pdfFont || !(pdfFont.widths || pdfFont.missingWidth != null)) {
      return measureWithCanvas(run, text, fontSize);
    }
    const c2c = buildCharToCode(pdfFont);
    let total = 0;
    let resolved = 0;
    for (const ch of text) {
      const code = c2c && c2c.get(ch);
      if (code == null) {
        total += widthForCode(pdfFont, -1) * fontSize / 1000;
        continue;
      }
      total += widthForCode(pdfFont, code) * fontSize / 1000;
      resolved++;
    }
    if (!(total > 0) || !Number.isFinite(total)) return measureWithCanvas(run, text, fontSize);
    if (resolved === 0) return measureWithCanvas(run, text, fontSize);
    return total;
  };
    const measureShowOpOperand = (run, block, fontSize) => {
    if (!block || !(fontSize > 0)) return 0;
    const trimmed = String(block).trim();
    const opMatch = trimmed.match(/(Tj|TJ|'|")\s*$/);
    if (!opMatch) return 0;
    const op = opMatch[1];
    const body = trimmed.slice(0, trimmed.length - opMatch[0].length).trim();
    const pdfFont = resolvePdfFontForRun(line, run);
    const bytesPerChar = pdfFont && Number(pdfFont.bytesPerChar || (pdfFont.isComposite ? 2 : 1)) || 1;
    const measureHexLiteral = (hex) => {
      const clean = hex.replace(/\s+/g, '');
      if (!clean.length) return 0;
      const padded = clean.length % 2 === 1 ? clean + '0' : clean;
      const step = bytesPerChar === 2 ? 4 : 2;
      let total = 0;
      for (let p = 0; p + step <= padded.length; p += step) {
        const code = parseInt(padded.slice(p, p + step), 16);
        if (!Number.isFinite(code)) continue;
        total += widthForCode(pdfFont, code) * fontSize / 1000;
      }
      return total;
    };
    const measureLiteral = (lit) => {
      const bytes = [];
      for (let p = 0; p < lit.length; p++) {
        const ch = lit[p];
        if (ch === '\\' && p + 1 < lit.length) {
          const nxt = lit[p + 1];
          if (nxt >= '0' && nxt <= '7') {
            let oct = '';
            let q = p + 1;
            while (q < lit.length && oct.length < 3 && lit[q] >= '0' && lit[q] <= '7') { oct += lit[q]; q++; }
            bytes.push(parseInt(oct, 8) & 0xFF);
            p = q - 1;
            continue;
          }
          const esc = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 }[nxt];
          bytes.push(esc != null ? esc : nxt.charCodeAt(0));
          p++;
          continue;
        }
        bytes.push(ch.charCodeAt(0) & 0xFF);
      }
      let total = 0;
      const step = bytesPerChar === 2 ? 2 : 1;
      for (let p = 0; p + step <= bytes.length; p += step) {
        const code = step === 2 ? (bytes[p] << 8) | bytes[p + 1] : bytes[p];
        total += widthForCode(pdfFont, code) * fontSize / 1000;
      }
      return total;
    };
    const measureOperandToken = (token) => {
      const t = token.trim();
      if (!t.length) return 0;
      if (t[0] === '<' && t[t.length - 1] === '>') return measureHexLiteral(t.slice(1, -1));
      if (t[0] === '(' && t[t.length - 1] === ')') return measureLiteral(t.slice(1, -1));
      return 0;
    };
    if (!pdfFont || !(pdfFont.widths || pdfFont.missingWidth != null)) return 0;
    if (op === 'TJ') {
      const arrMatch = body.match(/^\[([\s\S]*)\]$/);
      if (!arrMatch) return 0;
      const inner = arrMatch[1];
      let total = 0;
      let p = 0;
      while (p < inner.length) {
        const ch = inner[p];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { p++; continue; }
        if (ch === '<') {
          const e = inner.indexOf('>', p);
          if (e < 0) break;
          total += measureHexLiteral(inner.slice(p + 1, e));
          p = e + 1;
          continue;
        }
        if (ch === '(') {
          let depth = 1, e = p + 1;
          while (e < inner.length && depth > 0) {
            if (inner[e] === '\\') { e += 2; continue; }
            if (inner[e] === '(') depth++;
            else if (inner[e] === ')') { depth--; if (!depth) break; }
            e++;
          }
          if (e >= inner.length) break;
          total += measureLiteral(inner.slice(p + 1, e));
          p = e + 1;
          continue;
        }
        const numMatch = inner.slice(p).match(/^[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/);
        if (numMatch) {
          const kern = parseFloat(numMatch[0]);
          if (Number.isFinite(kern)) total -= kern * fontSize / 1000;
          p += numMatch[0].length;
          continue;
        }
        p++;
      }
      return total;
    }
    return measureOperandToken(body);
  };
  const byLine = new Map();
  for (const seg of segments) {
    const run = runs[seg.segIndex];
    const screenY = run && (run.rect && Number.isFinite(Number(run.rect.top)) ? Number(run.rect.top) : (Number.isFinite(Number(run.y)) ? Number(run.y) : null));
    const key = screenY != null ? `${seg.anchorY.toFixed(3)}|${screenY.toFixed(1)}` : seg.anchorY.toFixed(3);
    if (!byLine.has(key)) byLine.set(key, []);
    byLine.get(key).push(seg);
  }
  const out = groups.slice();
  for (const list of byLine.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.tdX - b.tdX);
    let cumDelta = 0;
    for (let k = 0; k < list.length; k++) {
      const seg = list[k];
      const newX = seg.tdX + cumDelta;
      if (cumDelta !== 0) {
        out[seg.tdIdx] = `${formatPdfNumber(newX)} ${formatPdfNumber(seg.tdY)} ${seg.tdOp}`;
      }
      if (k < list.length - 1) {
        const next = list[k + 1];
        const slot = next.tdX - seg.tdX;
        let needed;
        const ops = Array.isArray(seg.segOps) ? seg.segOps : [];
        const hasInlineTd = ops.some((o) => o.kind === 'td');
        if (hasInlineTd && ops.length) {
          const run = runs[seg.segIndex];
          let X_lm = 0, X_tm = 0, extent = 0;
          let ok = true;
          for (const op of ops) {
            if (op.kind === 'td') { X_lm += op.tx; X_tm = X_lm; }
            else {
              const w = measureShowOpOperand(run, op.op, seg.fontSize);
              if (!(w > 0)) { ok = false; break; }
              if (X_tm + w > extent) extent = X_tm + w;
              X_tm += w;
            }
          }
          needed = ok ? extent : measureWidth(seg.segIndex, seg.fontSize);
        } else {
          needed = measureWidth(seg.segIndex, seg.fontSize);
        }
        if (needed > slot) cumDelta += (needed - slot);
      }
    }
  }
  return out;
}

function rebuildTextboxOperatorBlocks(line, editedText) {
  let groups = getOriginalOperatorGroupsForRebuild(line);
  const originalText = String((line && line.__originalTextForRebuild) || (line && line.text) || '');
  // Detect font replacement by comparing the current primary run's font key
  // against the original Tf operator's resource name. When they differ, swap
  // Tf to the new key and force the show-op rebuild path so character bytes
  // are re-encoded with the new font's encoding map.
  const currentRunFont = (Array.isArray(line && line.runs) && line.runs[0] && line.runs[0].font) || '';
  let fontReplaced = false;
  if (currentRunFont) {
    let origTfRes = null;
    for (const b of groups) {
      if (typeof b !== 'string') continue;
      const m = b.match(/\/([^\s\/()<>\[\]%]+)\s+-?\d*\.?\d+\s+Tf\b/);
      if (m) { origTfRes = m[1]; break; }
    }
    if (origTfRes && origTfRes !== currentRunFont) {
      fontReplaced = true;
      groups = groups.map((b) => (typeof b === 'string'
        ? b.replace(/\/[^\s\/()<>\[\]%]+(\s+-?\d*\.?\d+\s+Tf)/g, `/${currentRunFont}$1`)
        : b));
    }
  }
  if (!String(editedText || '').length) {
    return groups.filter((block) => !isTextboxTextShowOperatorBlock(block));
  }
  if (!fontReplaced && groups.length && originalText && String(editedText || '').startsWith(originalText) && String(editedText || '').length > originalText.length) {
    const suffix = String(editedText || '').slice(originalText.length);
    const rebuilt = groups.slice();
    const lastShowBlock = groups.filter((block) => isTextboxTextShowOperatorBlock(block)).slice(-1)[0] || '';
    const encodedTokenPools = buildEncodedTokenPoolsForLine(line);
    const fontEncodedTokenMap = buildFontEncodedTokenMapForLine(line);
    const allowSimpleLiteralFallback = isSimpleSingleBytePdfFontForRebuild(line);
    const encodedTokenIndexes = new Map();
    const buildSuffixShowOp = (text, templateBlock = '') => {
      const chars = Array.from(String(text || ''));
      if (!chars.length) return null;
      const operatorKind = getTextboxTextShowOperatorKind(templateBlock);
      const serialized = chars.map((ch) => {
        if (fontEncodedTokenMap && fontEncodedTokenMap.has(ch)) {
          return fontEncodedTokenMap.get(ch);
        }
        if (allowSimpleLiteralFallback && ch.codePointAt(0) <= 0xFF) {
          return `(${escapePdfLiteralBytes([ch.codePointAt(0)])})`;
        }
        if (encodedTokenPools && encodedTokenPools.has(ch)) {
          const pool = encodedTokenPools.get(ch);
          const nextIndex = encodedTokenIndexes.get(ch) || 0;
          const token = pool[nextIndex % pool.length];
          encodedTokenIndexes.set(ch, nextIndex + 1);
          return token;
        }
        return `(${escapePdfLiteralString(ch)})`;
      });
      const merged = mergeSerializedTextTokens(serialized);
      if (operatorKind === 'Tj' || operatorKind === "'" || operatorKind === '"') {
        return `${merged || serialized.join('')} ${operatorKind}`;
      }
      return merged ? `[${merged}] TJ` : `[${serialized.join(' ')}] TJ`;
    };
    const suffixOp = buildSuffixShowOp(suffix, lastShowBlock);
    if (suffixOp) {
      rebuilt.push(suffixOp);
    }
    const hasColorSetup = rebuilt.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
    if (!hasColorSetup) {
      const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
      const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
      if (rgb) {
        rebuilt.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
      }
    }
    return rebuilt;
  }
  if (!fontReplaced && groups.length && originalText && String(editedText || '') === originalText.slice(0, -1)) {
    const showIndexes = groups
      .map((block, index) => isTextboxTextShowOperatorBlock(block) ? index : -1)
      .filter((index) => index >= 0);
    if (showIndexes.length) {
      const rebuilt = groups.slice();
      const lastShowIndex = showIndexes[showIndexes.length - 1];
      rebuilt[lastShowIndex] = trimLastSerializedTextTokenInBlock(rebuilt[lastShowIndex], getPdfBytesPerCharForLine(line));
      const hasColorSetup = rebuilt.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
      if (!hasColorSetup) {
        const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
        const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
        if (rgb) {
          rebuilt.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
        }
      }
      return rebuilt;
    }
  }
  const encodedTokenPools = fontReplaced ? null : buildEncodedTokenPoolsForLine(line);
  const fontEncodedTokenMap = buildFontEncodedTokenMapForLine(line);
  const encodedTokenSequence = fontReplaced ? [] : buildEncodedTokenSequenceForLine(line);
  const encodedTokenIndexes = new Map();
  let encodedTokenCursor = 0;
  const sourceCharsForTokenReuse = fontReplaced ? [] : Array.from(originalText);
  const editedCharsForTokenReuse = Array.from(String(editedText || ''));
  const allowSimpleLiteralFallback = isSimpleSingleBytePdfFontForRebuild(line);
  const buildRebuiltShowOp = (text, templateBlock = '') => {
    const nextSerializedToken = (ch) => {
      if (fontEncodedTokenMap && fontEncodedTokenMap.has(ch)) {
        encodedTokenCursor++;
        return fontEncodedTokenMap.get(ch);
      }
      if (allowSimpleLiteralFallback && ch.codePointAt(0) <= 0xFF) {
        encodedTokenCursor++;
        return `(${escapePdfLiteralBytes([ch.codePointAt(0)])})`;
      }
      if (encodedTokenPools && encodedTokenPools.has(ch)) {
        const pool = encodedTokenPools.get(ch);
        const nextIndex = encodedTokenIndexes.get(ch) || 0;
        const token = pool[nextIndex % pool.length];
        encodedTokenIndexes.set(ch, nextIndex + 1);
        return token;
      }
      const sourceIndex = getMappedSourceCharIndex(sourceCharsForTokenReuse, editedCharsForTokenReuse, encodedTokenCursor);
      const sourceChar = sourceCharsForTokenReuse[sourceIndex] || '';
      if (allowSimpleLiteralFallback && ch !== sourceChar) {
        encodedTokenCursor++;
        return `(${escapePdfLiteralString(ch)})`;
      }
      const tokenCursor = encodedTokenCursor++;
      if (ch === sourceChar && tokenCursor < encodedTokenSequence.length) {
        const token = encodedTokenSequence[tokenCursor];
        if (typeof token === 'string' && token.trim()) {
          return token;
        }
      }
      return `(${escapePdfLiteralString(ch)})`;
    };
    const chars = Array.from(String(text || ''));
    if (!chars.length) return null;
    const operatorKind = getTextboxTextShowOperatorKind(templateBlock);
    // For edited TJ text, keep normal spaces in the text payload. Do not
    // synthesize justification numbers such as -250; those create huge word
    // gaps and make edited justified lines look broken in the saved PDF.
    if (operatorKind === 'TJ') {
      const serialized = chars.map((ch) => nextSerializedToken(ch));
      const merged = mergeSerializedTextTokens(serialized);
      return merged ? `[${merged}] TJ` : `[${serialized.join(' ')}] TJ`;
    }
    // For Tj, ', " — encode all characters without spacing adjustments
    const serialized = chars.map((ch) => nextSerializedToken(ch));
    const merged = mergeSerializedTextTokens(serialized);
    if (operatorKind === 'Tj' || operatorKind === "'" || operatorKind === '"') {
      const payload = merged || serialized.join('');
      return `${payload} ${operatorKind}`;
    }
    return merged ? `[${merged}] TJ` : `[${serialized.join(' ')}] TJ`;
  };

  const firstShowBlock = groups.find((block) => isTextboxTextShowOperatorBlock(block)) || '';

  if (line && line.__pdfPreserveOriginalTextOperators && Array.isArray(line.runs) && line.runs.length) {
    const runTexts = line.runs
      .map((run) => String(run && run.text || ''))
      .filter((text) => text.length > 0);
    const showCount = groups.filter((block) => isTextboxTextShowOperatorBlock(block)).length;
    if (runTexts.length && showCount > 1) {
      const rebuiltByRun = [];
      let runCursor = 0;
      let insertedByRun = false;
      for (const block of groups) {
        if (isTextboxTextShowOperatorBlock(block)) {
          const replacementText = runCursor < runTexts.length ? runTexts[runCursor] : '';
          runCursor++;
          const replacement = replacementText ? buildRebuiltShowOp(replacementText, block) : null;
          if (replacement) {
            rebuiltByRun.push(replacement);
            insertedByRun = true;
          }
          continue;
        }
        rebuiltByRun.push(block);
      }
      for (; runCursor < runTexts.length; runCursor++) {
        const replacement = buildRebuiltShowOp(runTexts[runCursor], firstShowBlock);
        if (replacement) {
          rebuiltByRun.push(replacement);
          insertedByRun = true;
        }
      }
      if (insertedByRun) {
        const hasColorSetup = rebuiltByRun.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
        if (!hasColorSetup) {
          const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
          const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
          if (rgb) {
            rebuiltByRun.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
          }
        }
        return rebuiltByRun;
      }
    }
  }

  const rebuiltShowOp = buildRebuiltShowOp(editedText, firstShowBlock);
  if (!groups.length) return [rebuiltShowOp];
  if (rebuiltShowOp && String(editedText || '') !== originalText) {
    let insertedSingleEditedLine = false;
    const rebuiltSingleLine = [];
    for (const block of groups) {
      if (isTextboxTextShowOperatorBlock(block)) {
        if (!insertedSingleEditedLine) {
          rebuiltSingleLine.push(rebuiltShowOp);
          insertedSingleEditedLine = true;
        }
        continue;
      }
      rebuiltSingleLine.push(block);
    }
    const hasSingleLineColorSetup = rebuiltSingleLine.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
    if (!hasSingleLineColorSetup) {
      const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
      const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
      if (rgb) {
        rebuiltSingleLine.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
      }
    }
    return rebuiltSingleLine;
  }
  const originalRuns = Array.isArray(line && line.__originalRunsForRebuild)
    ? line.__originalRunsForRebuild
    : (Array.isArray(line && line.runs) ? line.runs : []);
  const segmentLengths = originalRuns
    .map((run) => Array.from(String((run && run.text) || '')).length)
    .filter((len) => len > 0);
  const showIndexes = groups
    .map((block, index) => isTextboxTextShowOperatorBlock(block) ? index : -1)
    .filter((index) => index >= 0);
  const editedChars = Array.from(String(editedText || ''));
  const rebuiltSegments = [];
  if (showIndexes.length > 1 && segmentLengths.length) {
    let cursor = 0;
    for (let i = 0; i < showIndexes.length; i++) {
      const remainingChars = editedChars.length - cursor;
      const remainingSlots = showIndexes.length - i;
      if (remainingChars <= 0) {
        rebuiltSegments.push(null);
        continue;
      }
      const targetLen = i < segmentLengths.length - 1
        ? Math.min(segmentLengths[i], remainingChars)
        : remainingChars;
      const safeLen = remainingSlots === 1
        ? remainingChars
        : Math.max(0, Math.min(targetLen, remainingChars));
      rebuiltSegments.push(editedChars.slice(cursor, cursor + safeLen).join(''));
      cursor += safeLen;
    }
  }
  const rebuilt = [];
  let inserted = false;
  let showCursor = 0;
  for (const block of groups) {
    if (isTextboxTextShowOperatorBlock(block)) {
      const replacement = rebuiltSegments.length
        ? (rebuiltSegments[showCursor] ? buildRebuiltShowOp(rebuiltSegments[showCursor], block) : null)
        : (!inserted ? rebuiltShowOp : null);
      showCursor++;
      if (replacement) {
        rebuilt.push(replacement);
        inserted = true;
      }
      continue;
    }
    rebuilt.push(block);
  }
  const hasColorSetup = rebuilt.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
  if (!hasColorSetup) {
    const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
    if (rgb) {
      rebuilt.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
    }
  }
  if (!inserted) rebuilt.push(rebuiltShowOp);
  return rebuilt;
}

function getLineDirection(line) {
  const runs = Array.isArray(line && line.runs) ? line.runs : [];
  const directional = runs.filter((run) => Number.isFinite(Number(run && run.ux)) && Number.isFinite(Number(run && run.uy)));
  if (directional.length) {
    const ux = directional.reduce((sum, run) => sum + Number(run.ux || 0), 0) / directional.length;
    const uy = directional.reduce((sum, run) => sum + Number(run.uy || 0), 0) / directional.length;
    const len = Math.hypot(ux, uy) || 1;
    return { ux: ux / len, uy: uy / len };
  }
  const rotationDeg = Number.isFinite(Number(line && line.rotationDeg)) ? Number(line.rotationDeg) : 0;
  const rad = rotationDeg * (Math.PI / 180);
  return { ux: Math.cos(rad), uy: Math.sin(rad) };
}

function getRebuiltLineSelectionChars(container, line, text) {
  if (!line || typeof text !== 'string' || !text.length) return [];
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Math.max(12, Number(line.height) || 12));
  const ascentRatio = Number(primaryRun && primaryRun.ascentRatio);
  const descentRatio = Number(primaryRun && primaryRun.descentRatio);
  const ascent = fontSize * (Number.isFinite(ascentRatio) && ascentRatio > 0 ? ascentRatio : 0.8);
  const descent = fontSize * (Number.isFinite(descentRatio) && descentRatio > 0 ? descentRatio : 0.2);
  const { ux, uy } = getLineDirection(line);
  const nx = -uy;
  const ny = ux;
  const state = (container && container.__pdfTextLayerState) || {};
  const logicalHeight = Number(state.logicalHeight)
    || Number(container && container.dataset && container.dataset.pageHeight)
    || 0;
  const offsetX = Number(state.offsetX) || 0;
  const offsetY = Number(state.offsetY) || 0;
  const placements = Array.isArray(line.rebuiltGlyphPlacements) && line.rebuiltGlyphPlacements.length
    ? line.rebuiltGlyphPlacements
    : (Array.isArray(line.glyphPlacements) ? line.glyphPlacements : []);
  const firstPlacement = placements.find((glyph) => glyph && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) || null;
  const startX = firstPlacement ? ((Number(firstPlacement.matrix[4]) || 0) - offsetX) : (Number(line.left) || 0);
  const startY = firstPlacement
    ? (logicalHeight + offsetY - (Number(firstPlacement.matrix[5]) || 0))
    : ((Number(line.top) || 0) + (Number(line.height) || fontSize) * 0.75);
  const editedChars = Array.from(text);
  const advanceTotal = Math.max(1, Number(line.rebuiltAdvance) || 0, Math.abs(Number(line.width) || 0));
  const weightForChar = (ch) => {
    if (ch === ' ') return 0.45;
    if (/[ilI\.,:;!'`|]/.test(ch)) return 0.35;
    if (/[mwMW@#%&QBODHNU]/.test(ch)) return 1.2;
    return 1;
  };
  const weights = editedChars.map(weightForChar);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0) || editedChars.length || 1;
  const chars = [];
  let cursor = 0;
  for (let i = 0; i < editedChars.length; i++) {
    const ch = editedChars[i];
    const adv = advanceTotal * (weights[i] / totalWeight);
    const a0 = cursor;
    const a1 = cursor + adv;
    cursor = a1;
    const sx0 = startX + ux * a0;
    const sy0 = startY + uy * a0;
    const sx1 = startX + ux * a1;
    const sy1 = startY + uy * a1;
    const p1 = { x: sx0 - nx * ascent, y: sy0 - ny * ascent };
    const p2 = { x: sx1 - nx * ascent, y: sy1 - ny * ascent };
    const p3 = { x: sx1 + nx * descent, y: sy1 + ny * descent };
    const p4 = { x: sx0 + nx * descent, y: sy0 + ny * descent };
    let left = Math.min(p1.x, p2.x, p3.x, p4.x);
    let right = Math.max(p1.x, p2.x, p3.x, p4.x);
    let top = Math.min(p1.y, p2.y, p3.y, p4.y);
    let bottom = Math.max(p1.y, p2.y, p3.y, p4.y);
    const minW = Math.max(0.5, Math.min(8, fontSize * 0.08));
    const minH = Math.max(1.5, Math.min(24, fontSize * 0.9));
    if ((right - left) < minW) {
      const cx = (left + right) * 0.5;
      left = cx - minW * 0.5;
      right = cx + minW * 0.5;
    }
    if ((bottom - top) < minH) {
      const cy = (top + bottom) * 0.5;
      top = cy - minH * 0.5;
      bottom = cy + minH * 0.5;
    }
    chars.push({
      index: i,
      ch,
      rect: {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top
      }
    });
  }
  return chars;
}

function applyRebuiltTextboxSelectionPatch(container, line, editedText) {
  if (!container || !line || !line.id) return false;
  if (!(container.__editorV2SelectionPatches instanceof Map)) {
    container.__editorV2SelectionPatches = new Map();
  }
  const patch = {
    targetRunIds: Array.isArray(line.runIds) ? line.runIds.slice() : [],
    targetSourceRunIds: Array.isArray(line.sourceRunIds) ? line.sourceRunIds.slice() : [],
    primaryRunId: Array.isArray(line.runIds) && line.runIds.length ? Number(line.runIds[0]) : null,
    primarySourceRunId: Number.isFinite(Number(line.primarySourceRunId)) ? Number(line.primarySourceRunId) : null,
    text: String(editedText || ''),
    chars: getRebuiltLineSelectionChars(container, line, String(editedText || ''))
  };
  container.__editorV2SelectionPatches.set(String(line.id), patch);
  if (container.__pdfTextSelectionModel) {
    applyEditorSelectionPatches(container, container.__pdfTextSelectionModel);
  }
  return true;
}

async function rerenderDedicatedTextLayer(container, options) {
  if (!container || typeof window === 'undefined' || typeof window.renderPage !== 'function') return null;
  const state = container.__pdfTextLayerState;
  if (!state || !state.pageData) return null;
  const stageCanvas = document.createElement('canvas');
  const pageData = {
    ...state.pageData,
    layerMode: 'text'
  };
  // Fast path for zoom-only re-renders on non-rotated pages: skip the full
  // renderPage pipeline (which blocks the main thread for hundreds of ms on
  // complex PDFs like tracemonkey) and just size stageCanvas directly. The
  // stageCanvas is only consumed by renderTextboxLayerCanvases as a fallback
  // source when the per-textbox isolated renderer fails. For non-rotated
  // pages, renderTextboxRunsCanvas always succeeds, so the stageCanvas
  // pixel content is never read — only its width/height (for scaleX/scaleY).
  const fast = !!(options && options.fast);
  const pageRotation = Number(pageData && pageData.pageRotation) || 0;
  let result = null;
  if (fast && pageRotation === 0) {
    const model = container.__pdfTextSelectionModel || null;
    const pageWidthHint = Number(model && model.pageWidth) || Number(container.dataset.pageWidth) || 0;
    const pageHeightHint = Number(model && model.pageHeight) || Number(container.dataset.pageHeight) || 0;
    const viewScale = Number(window.__PDF_LAST_VIEW_SCALE) || 1;
    const dpr = Number(window.devicePixelRatio) || 1;
    const scale = Math.max(0.1, viewScale * dpr);
    stageCanvas.width = Math.max(1, Math.floor(pageWidthHint * scale));
    stageCanvas.height = Math.max(1, Math.floor(pageHeightHint * scale));
  } else {
    result = await window.renderPage(pageData, stageCanvas, state.viewportWrapper || null);
  }
  const model = container.__pdfTextSelectionModel || null;
  const pageWidth = Number(model && model.pageWidth) || Number(container.dataset.pageWidth) || 0;
  const pageHeight = Number(model && model.pageHeight) || Number(container.dataset.pageHeight) || 0;
  const textboxRects = getTextboxRectsFromStableLines(container.__pdfTextLines);
  const visiblePageRect = fast ? getVisiblePageRect(container, state.viewportWrapper || null, pageWidth, pageHeight) : null;
  const visibleTextboxRects = visiblePageRect
    ? textboxRects.filter((rect) => rectIntersects(rect, visiblePageRect))
    : textboxRects;
  if (pageWidth > 0 && pageHeight > 0 && stageCanvas.width > 0 && stageCanvas.height > 0) {
    const pageData = {
      ...state.pageData,
      layerMode: 'text'
    };
    const pageRotation = Number(pageData && pageData.pageRotation) || 0;
    const originalWidth = Number(pageData && pageData.originalWidth) || pageWidth;
    const tokenize = typeof window !== 'undefined' && typeof window.tokenize === 'function' ? window.tokenize : null;
    const tokenSource = typeof pageData.content === 'string' ? pageData.content : (pageData && pageData.contentText) || '';
    const renderState = {
      width: stageCanvas.width,
      height: stageCanvas.height,
      logicalWidth: pageWidth,
      logicalHeight: pageHeight,
      pageRotation,
      originalWidth,
      scaleX: stageCanvas.width / pageWidth,
      scaleY: stageCanvas.height / pageHeight,
      offsetX: Number((pageData && pageData.pageBox && pageData.pageBox[0]) || 0),
      offsetY: Number((pageData && pageData.pageBox && pageData.pageBox[1]) || 0),
      tokens: tokenize ? tokenize(tokenSource, pageData && pageData.contentBytes) : [],
      fonts: buildFontMapFromCache(pageData.fontCache),
      tokenSource
    };
    await renderTextboxLayerCanvases(
      container,
      stageCanvas,
      visibleTextboxRects,
      stageCanvas.width / pageWidth,
      stageCanvas.height / pageHeight,
      async (layer, rect) => {
        return renderTextboxRunsCanvas(layer, pageData, renderState, rect);
      },
      {
        logicalHeight: pageHeight,
        offsetX: renderState.offsetX,
        offsetY: renderState.offsetY,
        preserveUnmatchedTextboxLayers: !!visiblePageRect
      }
    );
    syncRebuiltTextboxOverlays(container);
    if (typeof window.__pdfRefreshLoadedAnnotationLayer === 'function') {
      await window.__pdfRefreshLoadedAnnotationLayer(container);
    }
  }
  return result;
}

function renderCustomSelection(layer, selectionData) {
  if (!layer) return;
  const overlay = ensureCustomSelectionOverlay(layer);
  if (!overlay) return;
  overlay.innerHTML = '';
  const rectsIn = selectionData && Array.isArray(selectionData.rects) ? selectionData.rects : [];
  const selectedSpans = selectionData && Array.isArray(selectionData.spans) ? selectionData.spans : [];
  const selectedText = selectionData && typeof selectionData.text === 'string' ? selectionData.text : '';
  if (rectsIn.length === 0) {
    overlay.style.display = 'none';
    if (typeof window !== 'undefined') {
      window.__pdfCustomSelection = null;
    }
    return;
  }

  const layerRect = layer.getBoundingClientRect();
  const sx = (layer.offsetWidth > 0) ? (layerRect.width / layer.offsetWidth) : 1;
  const sy = (layer.offsetHeight > 0) ? (layerRect.height / layer.offsetHeight) : 1;
  const invSx = (Number.isFinite(sx) && sx > 0) ? (1 / sx) : 1;
  const invSy = (Number.isFinite(sy) && sy > 0) ? (1 / sy) : 1;
  // Fuse per-word rects on the same line into one contiguous band. Without this
  // Ctrl+A (and drag) paint a chip per span, so the selection looks like a
  // "barcode" of blue slivers with a gap at every inter-word space. Reject
  // column-gutter-sized gaps so multi-column pages don't bridge across columns.
  const mergedRectsIn = (() => {
    const src = rectsIn.filter(r => r && r.width > 0 && r.height > 0)
      .map(r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }));
    if (src.length < 2) return src;
    src.sort((a, b) => (a.top - b.top) || (a.left - b.left));
    const merged = [];
    for (const r of src) {
      const last = merged[merged.length - 1];
      if (last) {
        const lh = Math.max(last.height, r.height) || 1;
        const sameLine = Math.abs((last.top + last.height / 2) - (r.top + r.height / 2)) <= lh * 0.6;
        const gap = r.left - last.right;
        if (sameLine && gap <= lh * 1.5 && gap >= -lh) {
          last.left = Math.min(last.left, r.left);
          last.top = Math.min(last.top, r.top);
          last.right = Math.max(last.right, r.right);
          last.bottom = Math.max(last.bottom, r.bottom);
          last.width = last.right - last.left;
          last.height = last.bottom - last.top;
          continue;
        }
      }
      merged.push({ ...r });
    }
    return merged;
  })();
  const rects = [];
  for (const r of mergedRectsIn) {
    if (r.width <= 0 || r.height <= 0) continue;
    const box = document.createElement('div');
    box.style.position = 'absolute';
    // Convert screen-space deltas to layer-local coordinates so highlights stay
    // aligned when the page container is zoom-scaled.
    box.style.left = `${(r.left - layerRect.left) * invSx}px`;
    box.style.top = `${(r.top - layerRect.top) * invSy}px`;
    box.style.width = `${r.width * invSx}px`;
    box.style.height = `${r.height * invSy}px`;
    box.style.background = 'rgba(59, 130, 246, 0.35)';
    box.style.borderRadius = '2px';
    box.style.pointerEvents = 'none';
    overlay.appendChild(box);
    rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
  }
  overlay.style.display = rects.length > 0 ? 'block' : 'none';

  if (typeof window !== 'undefined') {
    window.__pdfCustomSelection = {
      text: selectedText,
      rects,
      textLayer: layer
    };
  }

  if (layer.__customSelectionState) {
    layer.__customSelectionState.selectedSpans = selectedSpans.slice();
    layer.__customSelectionState.selectedRects = rects;
    layer.__customSelectionState.selectedText = selectedText;
  }
}

function installCustomSelectionEngine(layer) {
  if (!layer || layer.__customSelectionInstalled) return;
  layer.__customSelectionInstalled = true;
  layer.tabIndex = 0;

  const state = {
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    selectedSpans: [],
    selectedRects: [],
    selectedText: '',
    dragRect: null
  };
  layer.__customSelectionState = state;
  state.charBoxCache = new WeakMap();
  state.jsTextBySpan = new WeakMap();
  state.measureCanvas = null;
  state.measureCtx = null;

  const getSelectableSpans = () => {
    const all = Array.from(layer.querySelectorAll('span')).filter(s => {
      const t = (typeof s.__pdfSourceText === 'string' ? s.__pdfSourceText : (s.textContent || ''));
      if (!t) return false;
      // Keep space-only spans selectable so drag selection does not look
      // "ripped" between words. Still ignore pure line-break/control spans.
      return !/^[\r\n]+$/.test(t);
    });
    // Sort by VISUAL reading order (top → bottom, then left → right within a
    // line). PDF content streams often emit text in arbitrary order (titles
    // after body, etc.), so DOM order is unreliable. Group spans into rows by
    // Y proximity, then order rows top-down and spans within a row left-to-
    // right. This mirrors what a sighted reader would do.
    const decorated = all.map(span => {
      const r = span.getBoundingClientRect();
      return { span, top: r.top, left: r.left, height: r.height || 1 };
    }).filter(d => d.height > 0);
    if (decorated.length <= 1) return decorated.map(d => d.span);
    decorated.sort((a, b) => a.top - b.top);
    // Cluster into rows using a tolerance derived from typical line height.
    const heights = decorated.map(d => d.height).slice().sort((a, b) => a - b);
    const medianH = heights[Math.floor(heights.length / 2)] || 12;
    const rowTol = Math.max(3, medianH * 0.6);
    const rows = [];
    for (const d of decorated) {
      const row = rows[rows.length - 1];
      if (row && Math.abs(d.top - row.top) <= rowTol) {
        row.items.push(d);
        // Keep row.top as the min top of items, so a tall char doesn't shift
        // the row anchor below subsequent shorter chars on the same line.
        row.top = Math.min(row.top, d.top);
      } else {
        rows.push({ top: d.top, items: [d] });
      }
    }
    const ordered = [];
    for (const row of rows) {
      row.items.sort((a, b) => a.left - b.left);
      for (const it of row.items) ordered.push(it.span);
    }
    return ordered;
  };

  const intersects = (a, b) => !(a.right < b.left || a.left > b.right || a.bottom < b.top || a.top > b.bottom);
  const getSpanCharBoxes = (span) => {
    if (!span) return [];
    const text = (typeof span.__pdfSourceText === 'string') ? span.__pdfSourceText : (span.textContent || '');
    if (!text) return [];
    const cached = state.charBoxCache.get(span);
    if (cached && cached.text === text && Array.isArray(cached.boxes) && cached.boxes.length > 0) {
      return cached.boxes;
    }
    const node = span.firstChild;
    const boxes = [];
    if (node && node.nodeType === Node.TEXT_NODE) {
      const range = document.createRange();
      for (let i = 0; i < text.length; i++) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const rect = range.getBoundingClientRect();
        boxes.push({
          index: i,
          ch: text[i],
          rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height
          }
        });
      }
      range.detach && range.detach();
    } else {
      // Fallback for strict no-DOM-text mode: approximate per-char boxes from
      // rendered span metrics using canvas text measurement.
      if (!state.measureCtx) {
        state.measureCanvas = document.createElement('canvas');
        state.measureCtx = state.measureCanvas.getContext('2d');
      }
      const cs = window.getComputedStyle(span);
      const fontStyle = cs.fontStyle || 'normal';
      const fontWeight = cs.fontWeight || '400';
      const fontSize = cs.fontSize || '12px';
      const fontFamily = cs.fontFamily || 'sans-serif';
      state.measureCtx.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
      const rect = span.getBoundingClientRect();
      const rawWidths = [];
      let rawTotal = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        let w = state.measureCtx.measureText(ch).width;
        if (!Number.isFinite(w) || w <= 0) {
          w = state.measureCtx.measureText(' ').width || 1;
        }
        rawWidths.push(w);
        rawTotal += w;
      }
      if (!Number.isFinite(rawTotal) || rawTotal <= 0) rawTotal = text.length;
      const scale = rect.width / rawTotal;
      let cursor = rect.left;
      for (let i = 0; i < text.length; i++) {
        const w = Math.max(0, rawWidths[i] * scale);
        boxes.push({
          index: i,
          ch: text[i],
          rect: {
            left: cursor,
            top: rect.top,
            right: cursor + w,
            bottom: rect.bottom,
            width: w,
            height: rect.height
          }
        });
        cursor += w;
      }
    }
    state.charBoxCache.set(span, { text, boxes });
    return boxes;
  };

  // Find the (span, charIndex) closest to a point. Strongly prefers chars
  // whose vertical range contains py (same visual line), then nearest by X.
  // `affinity` is +1 if the point is past the char's horizontal midpoint
  // (caret falls AFTER the char), otherwise 0 (caret falls BEFORE the char).
  const findCharAtPoint = (spans, px, py) => {
    let best = null;
    let bestDist = Infinity;
    for (let si = 0; si < spans.length; si++) {
      const span = spans[si];
      const boxes = getSpanCharBoxes(span);
      for (let i = 0; i < boxes.length; i++) {
        const r = boxes[i].rect;
        if (!(r.width > 0) || !(r.height > 0)) continue;
        const inY = py >= r.top && py <= r.bottom;
        const dx = px < r.left ? r.left - px : (px > r.right ? px - r.right : 0);
        const dy = py < r.top ? r.top - py : (py > r.bottom ? py - r.bottom : 0);
        // Penalize off-line distance heavily so the closest line wins first.
        const dist = (inY ? 0 : dy * 1000) + dx;
        if (dist < bestDist) {
          bestDist = dist;
          const mid = (r.left + r.right) * 0.5;
          best = {
            span,
            spanIndex: si,
            charIndex: i,
            affinity: px > mid ? 1 : 0
          };
        }
      }
    }
    return best;
  };

  const compareCaret = (a, b) => {
    if (a.spanIndex !== b.spanIndex) return a.spanIndex - b.spanIndex;
    const ai = a.charIndex + (a.affinity || 0);
    const bi = b.charIndex + (b.affinity || 0);
    return ai - bi;
  };

  const buildFlowSelection = (startX, startY, endX, endY) => {
    const spans = getSelectableSpans();
    if (!spans.length) return { spans: [], rects: [], text: '' };
    const anchor = findCharAtPoint(spans, startX, startY);
    const focus = findCharAtPoint(spans, endX, endY);
    if (!anchor || !focus) return { spans: [], rects: [], text: '' };

    const [first, last] = compareCaret(anchor, focus) <= 0 ? [anchor, focus] : [focus, anchor];
    // Convert caret positions to inclusive char index range per span.
    // A caret with affinity=1 sits after its char (so that char is excluded
    // when it's the leading edge, included when it's the trailing edge).
    const startCharIdx = first.charIndex + (first.affinity || 0);
    const endCharIdx = last.charIndex + (last.affinity || 0) - 1;

    const selectedRuns = [];
    const selectedRects = [];
    const selectedSpanSet = new Set();

    for (let si = first.spanIndex; si <= last.spanIndex; si++) {
      const span = spans[si];
      const boxes = getSpanCharBoxes(span);
      if (!boxes.length) continue;
      const lo = si === first.spanIndex ? startCharIdx : 0;
      const hi = si === last.spanIndex ? endCharIdx : boxes.length - 1;
      if (lo > hi) continue;
      const part = [];
      for (let i = lo; i <= hi; i++) {
        const b = boxes[i];
        if (b && b.rect.width > 0 && b.rect.height > 0) part.push(b);
      }
      if (!part.length) continue;
      selectedSpanSet.add(span);
      const sourceText = (typeof span.__pdfSourceText === 'string') ? span.__pdfSourceText : (span.textContent || '');
      const text = sourceText.slice(lo, hi + 1);
      const union = {
        left: Math.min(...part.map(p => p.rect.left)),
        top: Math.min(...part.map(p => p.rect.top)),
        right: Math.max(...part.map(p => p.rect.right)),
        bottom: Math.max(...part.map(p => p.rect.bottom))
      };
      union.width = union.right - union.left;
      union.height = union.bottom - union.top;
      selectedRuns.push({ span, text, rect: union });
      selectedRects.push(union);
    }

    return {
      spans: Array.from(selectedSpanSet),
      rects: selectedRects,
      text: composeTextFromCharRuns(selectedRuns)
    };
  };

  const updateFromRect = (x0, y0, x1, y1) => {
    state.dragRect = {
      left: Math.min(x0, x1),
      right: Math.max(x0, x1),
      top: Math.min(y0, y1),
      bottom: Math.max(y0, y1)
    };
    const selectionData = buildFlowSelection(x0, y0, x1, y1);
    renderCustomSelection(layer, selectionData);
  };

  layer.__pdfSelectRect = (x0, y0, x1, y1) => {
    updateFromRect(x0, y0, x1, y1);
    return layer.__customSelectionState
      ? {
        rects: layer.__customSelectionState.selectedRects.length,
        text: layer.__customSelectionState.selectedText
      }
      : { rects: 0, text: '' };
  };

  const selectSingleAtPoint = (_x, _y) => {
    // Browsers don't make a selection on a plain click — they just place a
    // caret. Mirror that by clearing any existing highlight.
    clearCustomSelectionOverlay(layer);
  };

  const inEditMode = () => isPdfTextEditModeActive();

  window.addEventListener('pointerdown', (e) => {
    if (inEditMode()) return;
    if (e.button !== 0) return;

    // Check if the click is on the text layer or its children
    const target = e.target;
    if (!layer.contains(target)) return;

    const lr = layer.getBoundingClientRect();
    if (e.clientX < lr.left || e.clientX > lr.right || e.clientY < lr.top || e.clientY > lr.bottom) return;

    e.preventDefault();
    layer.focus({ preventScroll: true });
    state.dragging = true;
    state.pointerId = e.pointerId;
    state.startX = e.clientX;
    state.startY = e.clientY;
    if (layer.setPointerCapture) {
      try { layer.setPointerCapture(e.pointerId); } catch (_) {}
    }
    clearCustomSelectionOverlay(layer);
  }, true);

  window.addEventListener('pointermove', (e) => {
    if (inEditMode()) return;
    if (!state.dragging || e.pointerId !== state.pointerId) return;
    e.preventDefault();
    updateFromRect(state.startX, state.startY, e.clientX, e.clientY);
  }, true);

  const finishDrag = (e) => {
    if (inEditMode()) return;
    if (!state.dragging) return;
    if (e && state.pointerId != null && e.pointerId !== state.pointerId) return;
    const endX = e ? e.clientX : state.startX;
    const endY = e ? e.clientY : state.startY;
    const moved = Math.hypot(endX - state.startX, endY - state.startY);
    if (moved < 3) {
      selectSingleAtPoint(endX, endY);
    } else {
      if (typeof layer.__pdfSelectRect === 'function') {
        layer.__pdfSelectRect(state.startX, state.startY, endX, endY);
      } else {
        updateFromRect(state.startX, state.startY, endX, endY);
      }
    }
    state.dragging = false;
    if (state.pointerId != null && layer.releasePointerCapture) {
      try { layer.releasePointerCapture(state.pointerId); } catch (_) {}
    }
    state.pointerId = null;
  };

  window.addEventListener('pointerup', finishDrag, true);
  window.addEventListener('pointercancel', finishDrag, true);

  // Mouse fallback for environments/layers where pointer events are intercepted.
  window.addEventListener('mousedown', (e) => {
    if (inEditMode()) return;
    if (e.button !== 0) return;

    // Check if the click is on the text layer or its children
    const target = e.target;
    if (!layer.contains(target)) return;

    const lr = layer.getBoundingClientRect();
    if (e.clientX < lr.left || e.clientX > lr.right || e.clientY < lr.top || e.clientY > lr.bottom) return;

    e.preventDefault();
    layer.focus({ preventScroll: true });
    state.dragging = true;
    state.pointerId = 'mouse';
    state.startX = e.clientX;
    state.startY = e.clientY;
    clearCustomSelectionOverlay(layer);
  }, true);

  window.addEventListener('mousemove', (e) => {
    if (inEditMode()) return;
    if (!state.dragging || state.pointerId !== 'mouse') return;
    e.preventDefault();
    updateFromRect(state.startX, state.startY, e.clientX, e.clientY);
  }, true);

  window.addEventListener('mouseup', (e) => {
    if (inEditMode()) return;
    if (!state.dragging || state.pointerId !== 'mouse') return;
    finishDrag({ pointerId: 'mouse', clientX: e.clientX, clientY: e.clientY });
  }, true);

  layer.addEventListener('keydown', async (e) => {
    const isEditMode = inEditMode();
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const key = (e.key || '').toLowerCase();
    if (key === 'a') {
      if (isEditMode) {
        // Preserve native Ctrl+A behavior in edit mode so browser drag/range
        // selection semantics stay intact while text is editable.
        return;
      }
      // Use custom selection for non-edit mode only.
      e.preventDefault();
      const spans = getSelectableSpans();
      const rects = spans
        .map(span => span.getBoundingClientRect())
        .filter(r => r.width > 0 && r.height > 0)
        .map(r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }));
      renderCustomSelection(layer, {
        spans,
        rects,
        text: spans.map(s => (typeof s.__pdfSourceText === 'string' ? s.__pdfSourceText : (s.textContent || ''))).join('\n')
      });
      return;
    }

    // Handle Escape key to clear selection in both edit and normal modes
    if (e.key === 'Escape' || key === 'escape') {
      e.preventDefault();
      clearCustomSelectionOverlay(layer);
      return;
    }

    if (key === 'c') {
      const text = layer.__customSelectionState && layer.__customSelectionState.selectedText
        ? layer.__customSelectionState.selectedText
        : '';
      if (!text) return;
      e.preventDefault();
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
        }
      } catch (_) {
        // Fallback to copy event path below.
        try { document.execCommand('copy'); } catch (_ignored) {}
      }
    }
  });

  layer.addEventListener('copy', (e) => {
    const text = layer.__customSelectionState && layer.__customSelectionState.selectedText
      ? layer.__customSelectionState.selectedText
      : '';
    if (!text) return;
    e.preventDefault();
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', text);
    }
  });
}

function buildModelSelectionData(runs, width, height, offsetX, offsetY, pageRotation = 0) {
  const model = {
    pageWidth: width,
    pageHeight: height,
    chars: [],
    runs: []
  };
  if (!Array.isArray(runs) || runs.length === 0) {
    return model;
  }

  // Run matrices are in the page's UNROTATED user space. /Rotate is applied to
  // the display (the canvas/logical box is dimension-swapped for 90/270), so map
  // each user-space point onto the swapped logical box here, otherwise selection
  // boxes and edit textboxes land off-canvas (negative/clipped) on rotated pages.
  const rot = (((Number(pageRotation) || 0) % 360) + 360) % 360;
  const rotSwap = rot === 90 || rot === 270;
  // Mediabox (original, pre-swap) dimensions.
  const mediaW = rotSwap ? height : width;
  const mediaH = rotSwap ? width : height;
  const pagePointToCss = (pt) => {
    const ux = pt[0] - offsetX;
    const uy = pt[1] - offsetY;
    switch (rot) {
      case 90:  return { x: uy, y: ux };
      case 180: return { x: mediaW - ux, y: uy };
      case 270: return { x: mediaH - uy, y: mediaW - ux };
      default:  return { x: ux, y: mediaH - uy };
    }
  };

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const pendingRuns = [];
  for (const run of runs) {
    if (!run || typeof run.text !== 'string' || run.text.length === 0) continue;
    const text = run.text;
    const visEnd = run.endVisible != null && run.endVisible > run.start ? run.endVisible : run.end;
    const startPt = transformPoint(run.start || 0, 0, run.matrix);
    const endPt = transformPoint(visEnd || run.start || 0, 0, run.matrix);
    const startCss = pagePointToCss(startPt);
    const endCss = pagePointToCss(endPt);
    const dx = endCss.x - startCss.x;
    const dy = endCss.y - startCss.y;
    const advance = Math.hypot(dx, dy);
    if (!(advance > 0.01)) continue;

    const ux = dx / advance;
    const uy = dy / advance;
    const nx = -uy;
    const ny = ux;
    const rawFontSize = Math.max(1, Number(run.fontSize) || 12);
    // The matrix transforms text-space to page-space. The perpendicular (height)
    // direction in text-space is the y-axis (0,1), which maps to (m[2], m[3]) in
    // page-space. Scale fontSize by this factor so selection height matches the
    // visually rendered text size (advance width is already correct because
    // start/end positions go through transformPoint with the full matrix).
    const m = run.matrix;
    const vertScale = Math.hypot(m[2] || 0, m[3] || 0);
    let fontSize = rawFontSize;
    if (vertScale > 0.001) {
      if (rawFontSize <= 2 && vertScale > 2 && vertScale < 200) {
        fontSize = vertScale;
      } else if (vertScale <= 3) {
        fontSize = rawFontSize * vertScale;
      }
    }
    fontSize = Math.max(1, Math.min(fontSize, Math.max(rawFontSize * 3, 72)));
    const ascentRatio = Number(run.ascentRatio);
    const descentRatio = Number(run.descentRatio);
    const hasAscentRatio = Number.isFinite(ascentRatio) && ascentRatio > 0;
    const hasDescentRatio = Number.isFinite(descentRatio) && descentRatio > 0;
    let ascent = fontSize * (hasAscentRatio ? ascentRatio : 0.8);
    let descent = hasDescentRatio ? (fontSize * descentRatio) : (fontSize - ascent);
    if (!(descent > 0)) descent = Math.max(1, fontSize * 0.2);

    if (measureCtx) {
      const fontSizePx = `${fontSize}px`;
      const fallbackFamily = 'sans-serif';
      measureCtx.font = `${fontSizePx} ${fallbackFamily}`;
    }
    const raw = [];
    let rawTotal = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      let w = measureCtx ? measureCtx.measureText(ch).width : 0;
      if (!Number.isFinite(w) || w <= 0) w = 1;
      raw.push(w);
      rawTotal += w;
    }
    if (!(rawTotal > 0)) rawTotal = text.length || 1;
    const widthScale = advance / rawTotal;
    pendingRuns.push({
      text,
      sourceRunId: Number.isFinite(run.sourceRunId) ? Number(run.sourceRunId) : null,
      startCss,
      endCss,
      fontSize,
      ux,
      uy,
      nx,
      ny,
      ascent,
      descent,
      raw,
      widthScale,
      font: run.font || null,
      fontDisplayName: run.fontDisplayName || null,
      charIds: Array.isArray(run.charIds) ? run.charIds.slice() : (run.charId ? [run.charId] : []),
      operatorGroups: Array.isArray(run.operatorGroups) ? run.operatorGroups.slice() : [],
      glyphPlacements: Array.isArray(run.glyphPlacements) ? run.glyphPlacements.map((glyph) => ({
        charId: glyph && glyph.charId ? String(glyph.charId) : '',
        matrix: Array.isArray(glyph && glyph.matrix) ? glyph.matrix.slice(0, 6) : null,
        color: glyph && glyph.color ? glyph.color : (run.color || null)
      })).filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) : [],
      ascentRatio: hasAscentRatio ? ascentRatio : 0.8,
      descentRatio: hasDescentRatio ? descentRatio : (descent / Math.max(1, fontSize)),
      color: run.color || null,
      charSpacing: run.charSpacing || 0,
      charSpacingCss: (run.charSpacing || 0) * Math.max(0.1, Math.hypot(m[0] || 0, m[1] || 0)),
      wordSpacing: run.wordSpacing || 0
    });
  }

  if (!pendingRuns.length) {
    return model;
  }

  const fontSizes = pendingRuns
    .map(r => r.fontSize)
    .filter(v => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const medianFont = fontSizes.length
    ? (fontSizes[Math.floor((fontSizes.length - 1) / 2)] + fontSizes[Math.floor(fontSizes.length / 2)]) * 0.5
    : 12;
  const lineTol = Math.max(3, Math.min(20, medianFont * 0.55));

  const detectColumnBounds = (runsIn) => {
    if (!Array.isArray(runsIn) || runsIn.length < 16) return [];
    const byY = runsIn.slice().sort((a, b) => {
      const dy = a.startCss.y - b.startCss.y;
      if (Math.abs(dy) > lineTol) return dy;
      return a.startCss.x - b.startCss.x;
    });
    const lineAnchors = [];
    let line = [];
    let lineY = null;
    const flushLine = () => {
      if (!line.length) return;
      lineAnchors.push(Math.min(...line.map(r => r.startCss.x)));
      line = [];
      lineY = null;
    };
    for (const r of byY) {
      const y = r.startCss.y;
      if (lineY == null || Math.abs(y - lineY) <= lineTol) {
        line.push(r);
        lineY = lineY == null ? y : ((lineY * (line.length - 1) + y) / line.length);
      } else {
        flushLine();
        line.push(r);
        lineY = y;
      }
    }
    flushLine();
    if (lineAnchors.length < 8) return [];
    const starts = lineAnchors.slice().sort((a, b) => a - b);
    const threshold = Math.max(48, width * 0.12);
    const minBucket = Math.max(3, Math.floor(starts.length * 0.2));
    const bounds = [];
    let bucketStart = 0;
    for (let i = 1; i < starts.length; i++) {
      const gap = starts[i] - starts[i - 1];
      const leftSize = i - bucketStart;
      const rightSize = starts.length - i;
      if (gap > threshold && leftSize >= minBucket && rightSize >= minBucket) {
        bounds.push((starts[i - 1] + starts[i]) * 0.5);
        bucketStart = i;
      }
    }
    return bounds;
  };

  const columnBounds = detectColumnBounds(pendingRuns);
  const columnIndexOf = (x) => {
    let idx = 0;
    for (const b of columnBounds) {
      if (x > b) idx++;
    }
    return idx;
  };

  // A PDF may emit a single visible line as many adjacent text operations.
  // Do not classify a continuation operation as a new column merely because
  // its x-position crosses a detected column boundary.
  if (columnBounds.length) {
    const rowRuns = pendingRuns.slice().sort((a, b) => {
      const dy = a.startCss.y - b.startCss.y;
      if (Math.abs(dy) > lineTol) return dy;
      return a.startCss.x - b.startCss.x;
    });
    const rows = [];
    for (const run of rowRuns) {
      const row = rows[rows.length - 1];
      if (row && Math.abs(run.startCss.y - row.y) <= lineTol) {
        row.items.push(run);
        row.y = ((row.y * (row.items.length - 1)) + run.startCss.y) / row.items.length;
      } else {
        rows.push({ y: run.startCss.y, items: [run] });
      }
    }
    const segmentGap = Math.max(12, medianFont * 1.5);
    for (const row of rows) {
      row.items.sort((a, b) => a.startCss.x - b.startCss.x);
      let segmentColumn = null;
      let segmentRight = -Infinity;
      for (const run of row.items) {
        const left = Math.min(run.startCss.x, run.endCss.x);
        const right = Math.max(run.startCss.x, run.endCss.x);
        if (segmentColumn == null || left - segmentRight > segmentGap) {
          segmentColumn = columnIndexOf(left);
        }
        run.flowColumn = segmentColumn;
        segmentRight = Math.max(segmentRight, right);
      }
    }
  }

  pendingRuns.sort((a, b) => {
    if (columnBounds.length) {
      const ac = Number.isFinite(a.flowColumn) ? a.flowColumn : columnIndexOf(a.startCss.x);
      const bc = Number.isFinite(b.flowColumn) ? b.flowColumn : columnIndexOf(b.startCss.x);
      if (ac !== bc) return ac - bc;
    }
    const dy = a.startCss.y - b.startCss.y;
    if (Math.abs(dy) > lineTol) return dy;
    return a.startCss.x - b.startCss.x;
  });

  let globalOrder = 0;
  for (let runId = 0; runId < pendingRuns.length; runId++) {
    const r = pendingRuns[runId];
    const sourceRunId = Number.isFinite(r.sourceRunId) ? Number(r.sourceRunId) : runId;
    // Compute bounding rect for gap detection in composeTextFromCharRuns
    const rp1x = r.startCss.x - r.nx * r.ascent;
    const rp1y = r.startCss.y - r.ny * r.ascent;
    const rp2x = r.endCss.x - r.nx * r.ascent;
    const rp2y = r.endCss.y - r.ny * r.ascent;
    const rp3x = r.endCss.x + r.nx * r.descent;
    const rp3y = r.endCss.y + r.ny * r.descent;
    const rp4x = r.startCss.x + r.nx * r.descent;
    const rp4y = r.startCss.y + r.ny * r.descent;
    const rleft = Math.min(rp1x, rp2x, rp3x, rp4x);
    const rright = Math.max(rp1x, rp2x, rp3x, rp4x);
    const rtop = Math.min(rp1y, rp2y, rp3y, rp4y);
    const rbottom = Math.max(rp1y, rp2y, rp3y, rp4y);
    const isStandaloneSpace = r.text === ' '
      && Array.isArray(r.charIds) && r.charIds.length === 1
      && Array.isArray(r.operatorGroups) && r.operatorGroups.length > 0;
    model.runs.push({
      id: runId,
      sourceRunId,
      __pdfStandaloneSpace: isStandaloneSpace,
      text: r.text,
      y: r.startCss.y,
      x: r.startCss.x,
      ux: r.ux,
      uy: r.uy,
      column: Number.isFinite(r.flowColumn) ? r.flowColumn : columnIndexOf(r.startCss.x),
      font: r.font,
      fontDisplayName: r.fontDisplayName || null,
      charIds: Array.isArray(r.charIds) ? r.charIds.slice() : [],
      operatorGroups: Array.isArray(r.operatorGroups) ? r.operatorGroups.slice() : [],
      glyphPlacements: Array.isArray(r.glyphPlacements) ? r.glyphPlacements.map((glyph) => ({
        charId: glyph.charId,
        matrix: Array.isArray(glyph.matrix) ? glyph.matrix.slice(0, 6) : null,
        color: glyph.color || r.color || null
      })).filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) : [],
      fontSize: r.fontSize,
      ascentRatio: r.ascentRatio,
      descentRatio: r.descentRatio,
      color: r.color,
      charSpacing: r.charSpacing,
      charSpacingCss: r.charSpacingCss,
      wordSpacing: r.wordSpacing,
      rect: { left: rleft, top: rtop, right: rright, bottom: rbottom, width: rright - rleft, height: rbottom - rtop }
    });
    let cursor = 0;
    for (let i = 0; i < r.text.length; i++) {
      const w = Math.max(0.0001, r.raw[i] * r.widthScale);
      const a0 = cursor;
      const a1 = cursor + w;
      cursor += w;
      const sx0 = r.startCss.x + r.ux * a0;
      const sy0 = r.startCss.y + r.uy * a0;
      const sx1 = r.startCss.x + r.ux * a1;
      const sy1 = r.startCss.y + r.uy * a1;

      const p1 = { x: sx0 - r.nx * r.ascent, y: sy0 - r.ny * r.ascent };
      const p2 = { x: sx1 - r.nx * r.ascent, y: sy1 - r.ny * r.ascent };
      const p3 = { x: sx1 + r.nx * r.descent, y: sy1 + r.ny * r.descent };
      const p4 = { x: sx0 + r.nx * r.descent, y: sy0 + r.ny * r.descent };

      let left = Math.min(p1.x, p2.x, p3.x, p4.x);
      let right = Math.max(p1.x, p2.x, p3.x, p4.x);
      let top = Math.min(p1.y, p2.y, p3.y, p4.y);
      let bottom = Math.max(p1.y, p2.y, p3.y, p4.y);
      const minW = Math.max(0.5, Math.min(8, r.fontSize * 0.08));
      const minH = Math.max(1.5, Math.min(24, r.fontSize * 0.9));
      if ((right - left) < minW) {
        const cx = (left + right) * 0.5;
        left = cx - minW * 0.5;
        right = cx + minW * 0.5;
      }
      if ((bottom - top) < minH) {
        const cy = (top + bottom) * 0.5;
        top = cy - minH * 0.5;
        bottom = cy + minH * 0.5;
      }
      model.chars.push({
        runId,
        sourceRunId,
        index: i,
        order: globalOrder++,
        ch: r.text[i],
        rect: {
          left,
          top,
          right,
          bottom,
          width: right - left,
          height: bottom - top
        }
      });
    }
  }
  model.chars.sort((a, b) => a.order - b.order);
  model.charByOrder = model.chars.slice();
  return model;
}

function applyEditorSelectionPatches(container, model) {
  if (!container || !model || !Array.isArray(model.runs) || !Array.isArray(model.chars)) return model;
  const patchMap = container.__editorV2SelectionPatches;
  if (!(patchMap instanceof Map) || patchMap.size === 0) return model;

  const applySinglePatch = (patch) => {
    if (!patch || typeof patch !== 'object') return;
    const targetRunIds = new Set(
      Array.from(patch.targetRunIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id))
    );
    const targetSourceRunIds = new Set(
      Array.from(patch.targetSourceRunIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id))
    );
    if (!targetRunIds.size && !targetSourceRunIds.size) return;

    const matchesTarget = (item) => {
      if (!item) return false;
      const runId = Number(item.runId != null ? item.runId : item.id);
      const sourceRunId = Number(item.sourceRunId);
      if (targetRunIds.has(runId)) return true;
      if (targetSourceRunIds.size && targetSourceRunIds.has(sourceRunId)) {
        if (!targetRunIds.size || targetRunIds.has(runId)) return true;
      }
      return false;
    };

    const orderedChars = model.chars
      .slice()
      .sort((a, b) => (Number(a && a.order) || 0) - (Number(b && b.order) || 0));
    const firstTargetIndex = orderedChars.findIndex((ch) => matchesTarget(ch));
    if (firstTargetIndex < 0 && !model.runs.some((run) => matchesTarget(run))) return;

    let primaryRun = null;
    for (const run of model.runs) {
      if (!matchesTarget(run)) continue;
      const runId = Number(run.id);
      const sourceRunId = Number(run.sourceRunId);
      const isPrimary = runId === Number(patch.primaryRunId)
        || (Number.isFinite(Number(patch.primarySourceRunId)) && sourceRunId === Number(patch.primarySourceRunId));
      if (isPrimary && !primaryRun) {
        primaryRun = run;
      }
    }
    if (!primaryRun) {
      primaryRun = model.runs.find((run) => matchesTarget(run)) || null;
    }
    if (!primaryRun) return;

    const remainingChars = orderedChars.filter((ch) => !matchesTarget(ch));
    const insertedChars = Array.isArray(patch.chars)
      ? patch.chars.map((ch) => ({
          ...ch,
          runId: Number(primaryRun.id),
          sourceRunId: Number.isFinite(Number(primaryRun.sourceRunId))
            ? Number(primaryRun.sourceRunId)
            : (Number.isFinite(Number(patch.primarySourceRunId))
              ? Number(patch.primarySourceRunId)
              : Number(primaryRun.id)),
          index: Number.isFinite(Number(ch && ch.index)) ? Number(ch.index) : 0,
          ch: typeof (ch && ch.ch) === 'string' ? ch.ch : '',
          rect: ch && ch.rect ? { ...ch.rect } : null
        }))
      : [];
    const insertAt = firstTargetIndex >= 0 ? firstTargetIndex : remainingChars.length;
    remainingChars.splice(insertAt, 0, ...insertedChars);
    model.chars = remainingChars.map((ch, idx) => ({
      ...ch,
      order: idx
    }));
    model.charByOrder = model.chars.slice();

    for (const run of model.runs) {
      if (!matchesTarget(run)) continue;
      const runId = Number(run.id);
      const sourceRunId = Number(run.sourceRunId);
      const isPrimary = runId === Number(primaryRun.id)
        || (Number.isFinite(Number(primaryRun.sourceRunId)) && sourceRunId === Number(primaryRun.sourceRunId));
      if (isPrimary) {
        run.text = String(patch.text || '');
        run.__editorHidden = false;
      } else {
        run.text = '';
        run.__editorHidden = true;
      }
    }

    if (insertedChars.length && insertedChars[0] && insertedChars[0].rect) {
      primaryRun.x = Number(insertedChars[0].rect.left) || primaryRun.x;
      primaryRun.y = Number(insertedChars[0].rect.bottom) || primaryRun.y;
    }
  };

  for (const patch of patchMap.values()) {
    applySinglePatch(patch);
  }
  return model;
}

function installModelSelectionEngine(container) {
  if (!container || container.__modelSelectionInstalled) return;
  container.__modelSelectionInstalled = true;
  container.tabIndex = 0;

  const state = {
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    startClientX: 0,
    startClientY: 0,
    hasDragged: false,
    anchorOrder: null,
    focusOrder: null,
    selectedOrderSet: null,
    selectionStartAnchor: null,
    selectionEndAnchor: null,
    lastClick: null,
    doubleClickCandidate: null
  };
  container.__modelSelectionState = state;

  // Helper: Get or create CoordinateTransform for this container
  const getCoordTransform = () => {
    if (container.__pdfCoordTransform) {
      // Update zoom on each access
      container.__pdfCoordTransform.detectZoom();
      return container.__pdfCoordTransform;
    }

    // Create new CoordinateTransform if available
    if (typeof window !== 'undefined' && window.CoordinateTransform) {
      const base = getBaseSize();
      const pageBox = container.__pdfPageBox || null;
      const offsetX = pageBox ? (pageBox[0] || 0) : 0;
      const offsetY = pageBox ? (pageBox[1] || 0) : 0;

      container.__pdfCoordTransform = new window.CoordinateTransform(
        base.width || 800,
        base.height || 600,
        1.0,
        offsetX,
        offsetY,
        container
      );
      return container.__pdfCoordTransform;
    }

    return null;
  };

  // Listen to browser selection changes in edit mode to sync highlight boxes
  if (typeof document !== 'undefined') {
    const syncEditModeSelection = () => {
      const isEditMode = container.__pdfTextSelectionEditMode;
      if (!isEditMode) return;

      const sel = window.getSelection();
      const selectionNodeInEditor = (node) => {
        const el = node && node.nodeType === 1 ? node : node && node.parentElement;
        return !!(el && typeof el.closest === 'function' && el.closest('.txt-edit-wrap'));
      };
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        clearSelection();
        return;
      }
      if (selectionNodeInEditor(sel.anchorNode) || selectionNodeInEditor(sel.focusNode)) {
        clearSelection();
        return;
      }

      // Extract text from selection
      const text = sel.toString();

      // Get bounding rectangles from actual browser selection
      const rectsLocal = [];
      const coordTransform = getCoordTransform();

      for (let i = 0; i < sel.rangeCount; i++) {
        const range = sel.getRangeAt(i);
        const clientRects = range.getClientRects();
        for (let j = 0; j < clientRects.length; j++) {
          const rect = clientRects[j];

          let localRect;
          if (coordTransform) {
            // Use CoordinateTransform for consistent coordinate conversion
            localRect = coordTransform.screenRectToLocal(rect);
          } else {
            // Fallback to manual conversion
            const containerRect = container.getBoundingClientRect();
            const base = getBaseSize();
            const zoomX = base.width > 0 ? (containerRect.width / base.width) : 1;
            const zoomY = base.height > 0 ? (containerRect.height / base.height) : 1;
            const invZoomX = zoomX > 0 ? (1 / zoomX) : 1;
            const invZoomY = zoomY > 0 ? (1 / zoomY) : 1;

            const left = (rect.left - containerRect.left) * invZoomX;
            const top = (rect.top - containerRect.top) * invZoomY;
            const right = (rect.right - containerRect.left) * invZoomX;
            const bottom = (rect.bottom - containerRect.top) * invZoomY;

            localRect = {
              left,
              top,
              right,
              bottom,
              width: right - left,
              height: bottom - top
            };
          }

          if (localRect.width > 0.5 && localRect.height > 0.5) {
            rectsLocal.push(localRect);
          }
        }
      }

      if (rectsLocal.length > 0) {
        renderSelection(text, rectsLocal);
      }
    };

    // Debounce selection changes to avoid excessive updates
    let selectionTimeout = null;
    const onSelectionChange = () => {
      if (selectionTimeout) clearTimeout(selectionTimeout);
      selectionTimeout = setTimeout(syncEditModeSelection, 10);
    };

    document.addEventListener('selectionchange', onSelectionChange);
    container.__editModeSelectionListener = () => {
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }

  const ensureOverlay = () => {
    let overlay = container.querySelector('.custom-selection-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'custom-selection-overlay';
      overlay.style.position = 'absolute';
      overlay.style.left = '0';
      overlay.style.top = '0';
      overlay.style.width = '100%';
      overlay.style.height = '100%';
      overlay.style.pointerEvents = 'none';
      overlay.style.zIndex = '24';
      // 'multiply' made the translucent-blue selection vanish over coloured text
      // and show only in the cream gaps between words — it looked like just the
      // spaces were selected. 'normal' paints a uniform band over the whole
      // selection (text stays readable through the 0.35 alpha).
      overlay.style.mixBlendMode = 'normal';
      overlay.style.display = 'none';
      container.appendChild(overlay);
    }
    const model = container.__pdfTextSelectionModel || {};
    const baseW = (Number.isFinite(model.pageWidth) && model.pageWidth > 0)
      ? model.pageWidth
      : (parseFloat(container.dataset.pageWidth) || container.offsetWidth || 0);
    const baseH = (Number.isFinite(model.pageHeight) && model.pageHeight > 0)
      ? model.pageHeight
      : (parseFloat(container.dataset.pageHeight) || container.offsetHeight || 0);
    if (baseW > 0) overlay.style.width = `${baseW}px`;
    if (baseH > 0) overlay.style.height = `${baseH}px`;

    // Ensure overlay is in logical coordinates (no additional transform needed,
    // as it inherits container's zoom transform as a child element)
    overlay.style.transformOrigin = '0 0';

    return overlay;
  };

  const getBaseSize = () => {
    const model = container.__pdfTextSelectionModel || {};
    const width = (Number.isFinite(model.pageWidth) && model.pageWidth > 0)
      ? model.pageWidth
      : (parseFloat(container.dataset.pageWidth) || container.offsetWidth || 1);
    const height = (Number.isFinite(model.pageHeight) && model.pageHeight > 0)
      ? model.pageHeight
      : (parseFloat(container.dataset.pageHeight) || container.offsetHeight || 1);
    return { width, height };
  };

  const clearSelection = () => {
    const overlay = ensureOverlay();
    overlay.innerHTML = '';
    overlay.style.display = 'none';
    if (typeof window !== 'undefined') window.__pdfCustomSelection = null;
    state.anchorOrder = null;
    state.focusOrder = null;
    state.selectedOrderSet = null;
    state.selectionStartAnchor = null;
    state.selectionEndAnchor = null;
  };

  const applyCurrentSelectionHighlight = () => {
    if (typeof window === 'undefined') return false;
    const selection = window.__pdfCustomSelection;
    if (!selection || selection.container !== container || !selection.start || !selection.end) {
      return false;
    }
    // Prefer the annotation-system highlight (a real /Highlight object that
    // the save path embeds). The view-layer overlay below is display-only.
    if (typeof window.__pdfCreateAnnotationHighlightFromSelection === 'function') {
      try {
        if (window.__pdfCreateAnnotationHighlightFromSelection()) {
          clearSelection();
          hideContextMenu();
          return true;
        }
      } catch (_) { /* fall through to the view-layer overlay */ }
    }
    const applied = addPdfHighlight(container, selection);
    if (applied) {
      clearSelection();
      hideContextMenu();
    }
    return applied;
  };

  const hideContextMenu = () => {
    const menu = document.querySelector('.pdf-selection-context-menu');
    if (menu && menu.parentNode) menu.parentNode.removeChild(menu);
  };

  const copyTextToClipboard = async (text) => {
    const value = typeof text === 'string' ? text : '';
    if (!value) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (_) {
      return false;
    }
  };

  const showContextMenu = (x, y) => {
    hideContextMenu();
    const menu = document.createElement('div');
    menu.className = 'pdf-selection-context-menu';
    menu.style.position = 'fixed';
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.style.background = '#1f2937';
    menu.style.color = '#fff';
    menu.style.border = '1px solid rgba(255,255,255,0.18)';
    menu.style.borderRadius = '6px';
    menu.style.padding = '6px 0';
    menu.style.zIndex = '99999';
    menu.style.minWidth = '120px';
    menu.style.boxShadow = '0 10px 24px rgba(0,0,0,0.25)';

    const copyItem = document.createElement('button');
    copyItem.type = 'button';
    copyItem.textContent = 'Copy';
    copyItem.style.display = 'block';
    copyItem.style.width = '100%';
    copyItem.style.border = '0';
    copyItem.style.background = 'transparent';
    copyItem.style.color = '#fff';
    copyItem.style.textAlign = 'left';
    copyItem.style.padding = '8px 12px';
    copyItem.style.cursor = 'pointer';
    copyItem.addEventListener('mouseenter', () => { copyItem.style.background = 'rgba(255,255,255,0.12)'; });
    copyItem.addEventListener('mouseleave', () => { copyItem.style.background = 'transparent'; });
    copyItem.addEventListener('click', async () => {
      const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
      if (text) {
        await copyTextToClipboard(text);
      }
      hideContextMenu();
    });
    menu.appendChild(copyItem);
    document.body.appendChild(menu);
  };

  const toLocal = (clientX, clientY) => {
    const coordTransform = getCoordTransform();

    if (coordTransform) {
      // Use CoordinateTransform for consistent coordinate conversion
      return coordTransform.screenToLocal(clientX, clientY);
    }

    // Fallback to manual conversion
    const cr = container.getBoundingClientRect();
    const base = getBaseSize();
    const sx = base.width > 0 ? (cr.width / base.width) : 1;
    const sy = base.height > 0 ? (cr.height / base.height) : 1;
    const invSx = (Number.isFinite(sx) && sx > 0) ? (1 / sx) : 1;
    const invSy = (Number.isFinite(sy) && sy > 0) ? (1 / sy) : 1;
    return {
      x: (clientX - cr.left) * invSx,
      y: (clientY - cr.top) * invSy
    };
  };

  const normalizeLocalRect = (r) => {
    if (!r) return null;
    let left = Number(r.left);
    let top = Number(r.top);
    let right = Number(r.right);
    let bottom = Number(r.bottom);
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom)) {
      return null;
    }
    if (right < left) { const t = left; left = right; right = t; }
    if (bottom < top) { const t = top; top = bottom; bottom = t; }
    const minW = 0.6;
    const minH = 1.5;
    if ((right - left) < minW) {
      const cx = (left + right) * 0.5;
      left = cx - minW * 0.5;
      right = cx + minW * 0.5;
    }
    if ((bottom - top) < minH) {
      const cy = (top + bottom) * 0.5;
      top = cy - minH * 0.5;
      bottom = cy + minH * 0.5;
    }
    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top
    };
  };

  // Selection is built as one rect per word, which draws a choppy row of
  // separate blue chips with unhighlighted gaps between words (and thin slivers
  // for one/two-char tokens). Merge rects that sit on the same visual line and
  // are only a word-space apart into one contiguous band — the solid line
  // selection a normal PDF viewer / text editor shows. A genuinely large gap
  // (column gutter, table cell) exceeds the threshold and stays split.
  const mergeSelectionLineRects = (rects) => {
    if (!Array.isArray(rects) || rects.length < 2) return rects;
    const sorted = rects.slice().sort((a, b) => (a.top - b.top) || (a.left - b.left));
    const merged = [];
    for (const r of sorted) {
      const last = merged[merged.length - 1];
      if (last) {
        const lh = Math.max(last.height, r.height) || 1;
        const sameLine = Math.abs((last.top + last.height / 2) - (r.top + r.height / 2)) <= lh * 0.6;
        const gap = r.left - last.right;
        // Allow a normal inter-word space (up to ~1.2 line-heights) and small
        // overlaps; reject column-gutter-sized gaps.
        if (sameLine && gap <= lh * 1.2 && gap >= -lh) {
          last.left = Math.min(last.left, r.left);
          last.top = Math.min(last.top, r.top);
          last.right = Math.max(last.right, r.right);
          last.bottom = Math.max(last.bottom, r.bottom);
          last.width = last.right - last.left;
          last.height = last.bottom - last.top;
          continue;
        }
      }
      merged.push({ ...r });
    }
    return merged;
  };

  const renderSelection = (text, rectsLocal) => {
    const overlay = ensureOverlay();
    overlay.innerHTML = '';
    const localRects = mergeSelectionLineRects(
      (Array.isArray(rectsLocal) ? rectsLocal : [])
        .map(normalizeLocalRect)
        .filter(r => !!r)
    );
    if (localRects.length === 0) {
      overlay.style.display = 'none';
      if (typeof window !== 'undefined') window.__pdfCustomSelection = null;
      return;
    }
    for (const r of localRects) {
      const box = document.createElement('div');
      box.style.position = 'absolute';
      // Round to pixel boundaries for crisp rendering
      box.style.left = `${Math.round(r.left * 100) / 100}px`;
      box.style.top = `${Math.round(r.top * 100) / 100}px`;
      box.style.width = `${Math.round(r.width * 100) / 100}px`;
      box.style.height = `${Math.round(r.height * 100) / 100}px`;
      box.style.background = 'rgba(59, 130, 246, 0.35)';
      box.style.borderRadius = '2px';
      box.style.pointerEvents = 'none';
      overlay.appendChild(box);
    }
    // Touch: native-style draggable handles at both selection ends so the
    // range can be adjusted after the long-press word selection.
    if (typeof window !== 'undefined' && window.__pdfLastPointerTouch && localRects.length) {
      const firstR = localRects[0];
      const lastR = localRects[localRects.length - 1];
      const mkHandle = (isStart) => {
        const r = isStart ? firstR : lastR;
        const hx = isStart ? r.left : r.left + r.width;
        const hy = r.top + r.height;
        const h = document.createElement('div');
        h.className = 'pdf-sel-handle';
        h.style.cssText = 'position:absolute;width:20px;height:20px;background:#3b82f6;' +
          'border:2px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.35);pointer-events:auto;' +
          'touch-action:none;cursor:grab;border-radius:' +
          (isStart ? '50% 0 50% 50%' : '0 50% 50% 50%') + ';';
        h.style.left = (hx - (isStart ? 18 : 2)) + 'px';
        h.style.top = (hy + 1) + 'px';
        h.addEventListener('pointerdown', (de) => {
          de.preventDefault();
          de.stopPropagation();
          // The opposite end stays fixed while this handle moves.
          const fr = isStart ? lastR : firstR;
          const fixedChar = findNearestChar(
            isStart ? (fr.left + fr.width - 2) : (fr.left + 2),
            fr.top + fr.height / 2
          );
          if (!fixedChar) return;
          const blockScroll = (te) => { te.preventDefault(); };
          const move = (me) => {
            me.preventDefault();
            const lp = toLocal(me.clientX, me.clientY);
            const n = findNearestChar(lp.x, lp.y);
            if (n) buildSelectionFromOrders(fixedChar.order, n.order);
          };
          const up = () => {
            window.removeEventListener('pointermove', move, true);
            window.removeEventListener('pointerup', up, true);
            window.removeEventListener('pointercancel', up, true);
            window.removeEventListener('touchmove', blockScroll, { capture: true });
          };
          window.addEventListener('pointermove', move, true);
          window.addEventListener('pointerup', up, true);
          window.addEventListener('pointercancel', up, true);
          window.addEventListener('touchmove', blockScroll, { passive: false, capture: true });
        });
        overlay.appendChild(h);
      };
      mkHandle(true);
      mkHandle(false);
    }
    overlay.style.display = 'block';

    const coordTransform = getCoordTransform();
    const rects = localRects.map(r => {
      let screenRect;

      if (coordTransform) {
        // Use CoordinateTransform for consistent coordinate conversion
        screenRect = coordTransform.localRectToScreen(r);
      } else {
        // Fallback to manual conversion
        const cr = container.getBoundingClientRect();
        const base = getBaseSize();
        const sx = base.width > 0 ? (cr.width / base.width) : 1;
        const sy = base.height > 0 ? (cr.height / base.height) : 1;

        screenRect = {
          left: cr.left + r.left * sx,
          top: cr.top + r.top * sy,
          right: cr.left + r.right * sx,
          bottom: cr.top + r.bottom * sy
        };
        screenRect.width = screenRect.right - screenRect.left;
        screenRect.height = screenRect.bottom - screenRect.top;
      }

      // Apply minimum size for screen coordinates
      let { left, top, right, bottom } = screenRect;
      const minScreenW = 1.0;
      const minScreenH = 1.5;
      if ((right - left) < minScreenW) {
        const cx = (left + right) * 0.5;
        left = cx - minScreenW * 0.5;
        right = cx + minScreenW * 0.5;
      }
      if ((bottom - top) < minScreenH) {
        const cy = (top + bottom) * 0.5;
        top = cy - minScreenH * 0.5;
        bottom = cy + minScreenH * 0.5;
      }

      return {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top
      };
    });

    if (typeof window !== 'undefined') {
      const model = container.__pdfTextSelectionModel || {};
      const lo = Math.min(Number.isFinite(state.anchorOrder) ? state.anchorOrder : 0, Number.isFinite(state.focusOrder) ? state.focusOrder : 0);
      const hi = Math.max(Number.isFinite(state.anchorOrder) ? state.anchorOrder : 0, Number.isFinite(state.focusOrder) ? state.focusOrder : 0);
      // Use the same textbox-aware sequencing as buildSelectionFromOrders so
      // run ids match the chars the user actually sees selected.
      const seqIndex = model.__boxSelIndex || null;
      const inRange = (c) => {
        if (!Number.isFinite(c.order)) return false;
        if (state.selectedOrderSet instanceof Set) return state.selectedOrderSet.has(c.order);
        if (seqIndex && seqIndex.seqByOrder.has(state.anchorOrder) && seqIndex.seqByOrder.has(state.focusOrder) && seqIndex.seqByOrder.has(c.order)) {
          const sLo = Math.min(seqIndex.seqByOrder.get(state.anchorOrder), seqIndex.seqByOrder.get(state.focusOrder));
          const sHi = Math.max(seqIndex.seqByOrder.get(state.anchorOrder), seqIndex.seqByOrder.get(state.focusOrder));
          const seq = seqIndex.seqByOrder.get(c.order);
          return seq >= sLo && seq <= sHi;
        }
        return c.order >= lo && c.order <= hi;
      };
      const selRunIds = Number.isFinite(state.anchorOrder) && Number.isFinite(state.focusOrder)
        ? [...new Set((model.chars || []).filter(c => inRange(c) && c.runId != null).map(c => c.runId))]
        : [];
      // Per-character selection detail so consumers (redaction) can act on
      // exactly the selected glyphs instead of whole runs/lines.
      const selChars = Number.isFinite(state.anchorOrder) && Number.isFinite(state.focusOrder)
        ? (model.chars || []).filter(c => inRange(c)).map(c => ({
          runId: c.runId,
          sourceRunId: c.sourceRunId,
          index: c.index,
          ch: c.ch,
          rect: c.rect ? {
            left: c.rect.left,
            top: c.rect.top,
            right: c.rect.right,
            bottom: c.rect.bottom
          } : null
        }))
        : [];
      window.__pdfCustomSelection = {
        text: text || '',
        rects,
        rectsLocal: localRects,
        start: state.selectionStartAnchor ? { ...state.selectionStartAnchor } : null,
        end: state.selectionEndAnchor ? { ...state.selectionEndAnchor } : null,
        container,
        pageWidth: model.pageWidth || container.offsetWidth || 612,
        pageHeight: model.pageHeight || container.offsetHeight || 792,
        selectedRunIds: selRunIds,
        selectedChars: selChars
      };
    }
  };

  const pointRectDistanceSq = (x, y, r) => {
    const dx = x < r.left ? (r.left - x) : (x > r.right ? (x - r.right) : 0);
    const dy = y < r.top ? (r.top - y) : (y > r.bottom ? (y - r.bottom) : 0);
    return dx * dx + dy * dy;
  };

  const isSelectableChar = (c) => {
    if (!c || !c.rect || c.rect.width <= 0 || c.rect.height <= 0) return false;
    const ch = typeof c.ch === 'string' ? c.ch : '';
    // Include spaces/tabs in selection; exclude only explicit line breaks/control chars.
    return ch !== '\n' && ch !== '\r' && ch !== '\u0000';
  };

  const getSelectableChars = () => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !Array.isArray(model.chars) || model.chars.length === 0) return [];
    return model.chars.filter(isSelectableChar);
  };

  const findNearestChar = (x, y) => {
    const chars = getSelectableChars();
    if (!chars.length) return null;
    let best = null;
    let bestDist = Infinity;
    for (const c of chars) {
      const d = pointRectDistanceSq(x, y, c.rect);
      if (d < bestDist) {
        bestDist = d;
        best = c;
      }
    }
    return best;
  };

  // A drag may begin a few pixels outside a glyph, but blank page/image areas
  // must not silently anchor to text hundreds of points away. That behavior was
  // the main cause of apparently random page-wide selections.
  const findNearbyChar = (x, y) => {
    const nearest = findNearestChar(x, y);
    if (!nearest || !nearest.rect) return null;
    const allowance = Math.max(4, Math.min(10, nearest.rect.height * 0.45));
    return pointRectDistanceSq(x, y, nearest.rect) <= allowance * allowance ? nearest : null;
  };

  // Drag-extend focus resolution. A plain nearest-char pick (above) grabs the
  // globally closest glyph, so dragging into empty space (the right margin, the
  // gap below a line, an image) snapped the focus to a glyph on a FAR line and
  // the order-range swept in whole extra lines and inter-word gaps. Instead:
  // pick the nearest LINE to the point's Y, then the nearest char on that line,
  // clamped to the line's first/last char when the point is past its ends —
  // standard text-selection semantics that keep the selection to what was
  // visually dragged over.
  const findDragFocusChar = (x, y) => {
    // Anchor only to VISIBLE glyphs. PDFs scatter trailing spaces / blank-line
    // whitespace across the empty page; snapping the drag focus to one of those
    // stray whitespace chars made the order-range sweep in the whole tail of
    // the page ("capturing spacings and some other parts of text"). Whitespace
    // still selects when it falls BETWEEN two visible endpoints — it just can't
    // be the endpoint itself.
    const allChars = getSelectableChars();
    const chars = allChars.filter((c) => /\S/.test(typeof c.ch === 'string' ? c.ch : ''));
    if (!chars.length) return findNearestChar(x, y);
    // Group chars into visual lines by vertical-center proximity.
    const withCy = chars.map((c) => ({ c, cy: c.rect.top + c.rect.height / 2, h: c.rect.height }))
      .sort((a, b) => a.cy - b.cy);
    const heights = withCy.map((o) => o.h).filter((v) => v > 0).sort((a, b) => a - b);
    const medH = heights.length ? heights[Math.floor(heights.length / 2)] : 12;
    const tol = Math.max(2, medH * 0.6);
    const lines = [];
    for (const o of withCy) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(o.cy - last.cy) <= tol) {
        last.items.push(o.c);
        last.cy = (last.cy * (last.items.length - 1) + o.cy) / last.items.length;
      } else {
        lines.push({ cy: o.cy, items: [o.c] });
      }
    }
    // Nearest line by vertical distance (0 when y is within the line's band).
    let bestLine = null, bestVGap = Infinity;
    for (const ln of lines) {
      let top = Infinity, bot = -Infinity;
      for (const c of ln.items) { top = Math.min(top, c.rect.top); bot = Math.max(bot, c.rect.bottom); }
      const vgap = y < top ? top - y : (y > bot ? y - bot : 0);
      if (vgap < bestVGap) { bestVGap = vgap; bestLine = ln; }
    }
    if (!bestLine) return findNearestChar(x, y);
    // On that line: clamp to the ends, else nearest char center in X.
    const items = bestLine.items.slice().sort((a, b) => a.rect.left - b.rect.left);
    const first = items[0], last = items[items.length - 1];
    if (x <= first.rect.left) return first;
    if (x >= last.rect.right) return last;
    let best = first, bestDx = Infinity;
    for (const c of items) {
      const dx = Math.abs(x - (c.rect.left + c.rect.width / 2));
      if (dx < bestDx) { bestDx = dx; best = c; }
    }
    return best;
  };

  const isOverText = (x, y) => {
    const chars = getSelectableChars();
    if (!chars.length) return false;
    const threshold = 2; // pixels - very small threshold to detect actual text hover
    for (const c of chars) {
      const d = pointRectDistanceSq(x, y, c.rect);
      if (d <= threshold * threshold) return true;
    }
    return false;
  };

  const emitFontInfo = (charObj) => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !charObj) {
      window.dispatchEvent(new CustomEvent('pdffontinfo', { detail: null }));
      return;
    }
    const run = Array.isArray(model.runs) ? model.runs.find(r => r.id === charObj.runId) : null;
    if (!run) {
      window.dispatchEvent(new CustomEvent('pdffontinfo', { detail: null }));
      return;
    }
    window.dispatchEvent(new CustomEvent('pdffontinfo', { detail: {
      font: run.font || '(unknown)',
      fontSize: run.fontSize || 0,
      color: run.color || '#000000',
      charSpacing: run.charSpacing || 0,
      wordSpacing: run.wordSpacing || 0
    }}));
  };

  // Raw char order follows the content stream, which interleaves columns and
  // unrelated boxes — a drag inside one column used to sweep horizontal strips
  // of the whole page. Re-sequence chars by detected textbox (box by box,
  // lines within a box, chars within a line) so a selection flows through one
  // box before entering the next.
  const buildTextboxSelectionIndex = () => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !Array.isArray(model.chars)) return null;
    if (model.__boxSelIndex !== undefined) return model.__boxSelIndex;
    let index = null;
    try {
      let lines = Array.isArray(container.__pdfTextLines) ? container.__pdfTextLines : [];
      if (!lines.length) {
        // Plain-viewer containers never populate __pdfTextLines (that's the
        // edit/redact render path). Without lines no textbox index could be
        // built and selection silently fell back to raw painting order —
        // content drawn out of visual order selected in the wrong sequence.
        // Build the stable line objects from the selection model on demand
        // (cached via model.__boxSelIndex, so this runs once per page).
        lines = buildStableTextLineObjects(model) || [];
      }
      const groupsFn = typeof window !== 'undefined' ? window.__pdfGroupAdjacentTextLines : null;
      const visible = lines.filter(l => l && !l.hidden);
      if (visible.length && typeof groupsFn === 'function') {
        const groups = groupsFn(visible);
        if (Array.isArray(groups) && groups.length > 1) {
          const rectOf = (g) => ({
            top: Math.min(...g.map(l => Number(l.top) || 0)),
            left: Math.min(...g.map(l => Number(l.left) || 0)),
            right: Math.max(...g.map(l => (Number(l.left) || 0) + (Number(l.width) || 0)))
          });
          // Reading order must flow down each COLUMN before crossing to the
          // next one — sorting boxes by (top, left) alone interleaves the
          // columns line-block by line-block. Cluster boxes into columns by
          // horizontal overlap, then read columns left→right, top→bottom.
          const boxes = groups.map((g) => ({ group: g, rect: rectOf(g) }));
          const columns = [];
          boxes.slice().sort((a, b) => a.rect.left - b.rect.left).forEach((box) => {
            const home = columns.find((col) => {
              const overlap = Math.min(col.right, box.rect.right) - Math.max(col.left, box.rect.left);
              return overlap > 0.5 * Math.min(col.right - col.left, box.rect.right - box.rect.left);
            });
            if (home) {
              home.left = Math.min(home.left, box.rect.left);
              home.right = Math.max(home.right, box.rect.right);
              home.boxes.push(box);
            } else {
              columns.push({ left: box.rect.left, right: box.rect.right, boxes: [box] });
            }
          });
          columns.sort((a, b) => a.left - b.left);
          const ordered = [];
          columns.forEach((col) => {
            col.boxes.sort((a, b) => a.rect.top - b.rect.top).forEach((box) => ordered.push(box.group));
          });
          // runIds and sourceRunIds are DIFFERENT id namespaces — mixing them
          // in one map lets numeric collisions assign chars to the wrong box.
          const runToBox = new Map();
          const srcToBox = new Map();
          ordered.forEach((g, boxIndex) => {
            g.forEach((line) => {
              (line.runIds || []).forEach((id) => {
                const n = Number(id);
                if (Number.isFinite(n) && !runToBox.has(n)) runToBox.set(n, boxIndex);
              });
              (line.sourceRunIds || []).forEach((id) => {
                const n = Number(id);
                if (Number.isFinite(n) && !srcToBox.has(n)) srcToBox.set(n, boxIndex);
              });
            });
          });
          if (runToBox.size || srcToBox.size) {
            const entries = model.chars
              .filter(c => c && Number.isFinite(c.order))
              .map((c) => {
                let box = runToBox.get(Number(c.runId));
                if (box === undefined) box = srcToBox.get(Number(c.sourceRunId));
                if (box === undefined) box = Number.MAX_SAFE_INTEGER;
                return { order: c.order, box };
              })
              .sort((a, b) => (a.box - b.box) || (a.order - b.order));
            const seqByOrder = new Map();
            entries.forEach((entry, i) => seqByOrder.set(entry.order, i));
            index = { seqByOrder };
          }
        }
      }
    } catch (_) { index = null; }
    // When textbox detection cannot provide a reading order, never fall back to
    // raw content-stream order. Build a complete visual line order from glyph
    // geometry instead; raw order routinely interleaves unrelated runs.
    if (!index) {
      const glyphs = model.chars.filter(c => c && c.rect && Number.isFinite(c.order));
      if (glyphs.length) {
        const heights = glyphs.map(c => Number(c.rect.height)).filter(h => h > 0).sort((a, b) => a - b);
        const medH = heights.length ? heights[Math.floor(heights.length / 2)] : 12;
        const tolerance = Math.max(2, Math.min(18, medH * 0.55));
        const lines = [];
        glyphs.slice().sort((a, b) => {
          const ay = a.rect.top + a.rect.height * 0.5;
          const by = b.rect.top + b.rect.height * 0.5;
          return ay - by || a.rect.left - b.rect.left;
        }).forEach((char) => {
          const cy = char.rect.top + char.rect.height * 0.5;
          let line = lines.find(candidate => Math.abs(candidate.cy - cy) <= tolerance);
          if (!line) { line = { cy, chars: [] }; lines.push(line); }
          line.chars.push(char);
          line.cy = (line.cy * (line.chars.length - 1) + cy) / line.chars.length;
        });
        lines.sort((a, b) => a.cy - b.cy);
        const seqByOrder = new Map();
        let seq = 0;
        lines.forEach(line => {
          line.chars.sort((a, b) => a.rect.left - b.rect.left || a.order - b.order)
            .forEach(char => seqByOrder.set(char.order, seq++));
        });
        if (seqByOrder.size) index = { seqByOrder };
      }
    }
    model.__boxSelIndex = index || null;
    return model.__boxSelIndex;
  };

  const buildSelectionFromOrders = (orderA, orderB) => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !Array.isArray(model.chars) || model.chars.length === 0) {
      renderSelection('', []);
      return;
    }
    if (!Number.isFinite(orderA) || !Number.isFinite(orderB)) {
      renderSelection('', []);
      return;
    }
    state.anchorOrder = orderA;
    state.focusOrder = orderB;
    state.selectedOrderSet = null;
    const lo = Math.min(orderA, orderB);
    const hi = Math.max(orderA, orderB);
    const anchorChar = model.chars.find(c => c && c.order === orderA);
    const focusChar = model.chars.find(c => c && c.order === orderB);
    const endpointSameLine = anchorChar && focusChar && anchorChar.rect && focusChar.rect &&
      Math.abs((anchorChar.rect.top + anchorChar.rect.height * 0.5) -
        (focusChar.rect.top + focusChar.rect.height * 0.5)) <=
      Math.max(2, Math.min(anchorChar.rect.height, focusChar.rect.height) * 0.55);
    const boxIndex = buildTextboxSelectionIndex();
    let rangeChars;
    if (endpointSameLine) {
      const left = Math.min(anchorChar.rect.left + anchorChar.rect.width * 0.5, focusChar.rect.left + focusChar.rect.width * 0.5);
      const right = Math.max(anchorChar.rect.left + anchorChar.rect.width * 0.5, focusChar.rect.left + focusChar.rect.width * 0.5);
      rangeChars = model.chars.filter(c => {
        if (!c || !c.rect || !Number.isFinite(c.order)) return false;
        const cy = c.rect.top + c.rect.height * 0.5;
        const acy = anchorChar.rect.top + anchorChar.rect.height * 0.5;
        const cx = c.rect.left + c.rect.width * 0.5;
        return Math.abs(cy - acy) <= Math.max(2, Math.min(anchorChar.rect.height, c.rect.height) * 0.55) && cx >= left && cx <= right;
      }).sort((a, b) => a.rect.left - b.rect.left || a.order - b.order);
    } else if (boxIndex && boxIndex.seqByOrder.has(orderA) && boxIndex.seqByOrder.has(orderB)) {
      const seqLo = Math.min(boxIndex.seqByOrder.get(orderA), boxIndex.seqByOrder.get(orderB));
      const seqHi = Math.max(boxIndex.seqByOrder.get(orderA), boxIndex.seqByOrder.get(orderB));
      rangeChars = model.chars
        .filter(c => Number.isFinite(c.order) && boxIndex.seqByOrder.has(c.order)
          && boxIndex.seqByOrder.get(c.order) >= seqLo && boxIndex.seqByOrder.get(c.order) <= seqHi)
        .sort((a, b) => boxIndex.seqByOrder.get(a.order) - boxIndex.seqByOrder.get(b.order));
    } else {
      rangeChars = model.chars
        .filter(c => Number.isFinite(c.order) && c.order >= lo && c.order <= hi)
        .sort((a, b) => a.order - b.order);
    }
    if (!rangeChars.length) {
      state.selectionStartAnchor = null;
      state.selectionEndAnchor = null;
      renderSelection('', []);
      return;
    }
    const hasSelectable = rangeChars.some(isSelectableChar);
    if (!hasSelectable) {
      state.selectionStartAnchor = null;
      state.selectionEndAnchor = null;
      renderSelection('', []);
      return;
    }
    const selectableRangeChars = rangeChars.filter(isSelectableChar);
    state.selectedOrderSet = new Set(rangeChars.map(c => c.order).filter(Number.isFinite));
    state.selectionStartAnchor = pdfHighlightCharAnchor(selectableRangeChars[0]);
    state.selectionEndAnchor = pdfHighlightCharAnchor(selectableRangeChars[selectableRangeChars.length - 1]);
    const selectedText = composeTextFromSelectedChars(rangeChars);
    let rectsLocal = [];
    let group = [];
    const lineTol = (() => {
      const hs = rangeChars.map(c => Number(c && c.rect && c.rect.height)).filter(v => Number.isFinite(v) && v > 0);
      if (!hs.length) return 3;
      const s = hs.slice().sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      const med = s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
      return Math.max(2, Math.min(18, med * 0.55));
    })();
    const sameVisualLine = (a, b) => {
      if (!a || !b || !a.rect || !b.rect) return false;
      const acy = a.rect.top + a.rect.height * 0.5;
      const bcy = b.rect.top + b.rect.height * 0.5;
      return Math.abs(acy - bcy) <= lineTol;
    };
    const flushGroup = () => {
      if (!group.length) return;
      const union = {
        left: Math.min(...group.map(p => p.rect.left)),
        top: Math.min(...group.map(p => p.rect.top)),
        right: Math.max(...group.map(p => p.rect.right)),
        bottom: Math.max(...group.map(p => p.rect.bottom))
      };
      union.width = union.right - union.left;
      union.height = union.bottom - union.top;
      rectsLocal.push(union);
      group = [];
    };

    for (const cur of rangeChars) {
      // Include every char with real vertical extent — glyphs AND spaces, even a
      // glyph whose WIDTH failed to compute (some CID/ToUnicode fonts report a
      // zero advance). isSelectableChar rejects zero-width rects, so on those
      // docs the band collapsed to a "barcode" of slivers over just the spaces
      // (the only chars with width) — the reported broken Ctrl+A. Only true line
      // breaks / degenerate rects break the band; rowGap below bridges spaces.
      var curCh = typeof cur.ch === 'string' ? cur.ch : '';
      if (!cur || !cur.rect || !(cur.rect.height > 0)
        || curCh === '\n' || curCh === '\r' || curCh === ' ') {
        continue;
      }
      if (!group.length) {
        group = [cur];
        continue;
      }
      const prev = group[group.length - 1];
      const sameLine = sameVisualLine(prev, cur);
      // Chars rendered far apart on the same baseline (table cells, the gap
      // between two columns) must not be unioned into one band — the highlight
      // would paint the empty gutter as selected. But a NORMAL inter-word space
      // (even a stretched one in justified text) must be bridged. Order
      // contiguity is intentionally NOT required: intervening spaces legitimately
      // break it, and rangeChars is already the contiguous selected range.
      const rowGap = cur.rect.left - prev.rect.right;
      const maxRowGap = Math.max(14, Math.max(prev.rect.height, cur.rect.height) * 1.8);
      if (sameLine && rowGap <= maxRowGap) {
        group.push(cur);
        continue;
      }
      flushGroup();
      group = [cur];
    }
    flushGroup();

    // If in edit mode with synthetic text layer, use actual browser selection rectangles
    // for pixel-perfect alignment instead of calculated model rectangles
    const isEditMode = container.__pdfTextSelectionEditMode;
    if (isEditMode && typeof window !== 'undefined' && window.getSelection) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const extractedRects = [];
        for (let i = 0; i < sel.rangeCount; i++) {
          const range = sel.getRangeAt(i);
          const clientRects = range.getClientRects();
          for (let j = 0; j < clientRects.length; j++) {
            const rect = clientRects[j];
            // Convert screen coordinates to logical container coordinates
            const containerRect = container.getBoundingClientRect();
            const base = getBaseSize();
            const zoomX = base.width > 0 ? (containerRect.width / base.width) : 1;
            const zoomY = base.height > 0 ? (containerRect.height / base.height) : 1;
            const invZoomX = zoomX > 0 ? (1 / zoomX) : 1;
            const invZoomY = zoomY > 0 ? (1 / zoomY) : 1;

            const left = (rect.left - containerRect.left) * invZoomX;
            const top = (rect.top - containerRect.top) * invZoomY;
            const right = (rect.right - containerRect.left) * invZoomX;
            const bottom = (rect.bottom - containerRect.top) * invZoomY;

            extractedRects.push({
              left,
              top,
              right,
              bottom,
              width: right - left,
              height: bottom - top
            });
          }
        }
        if (extractedRects.length > 0) {
          rectsLocal = extractedRects;
        }
      }
    }

    renderSelection(selectedText, rectsLocal);
    const firstSelectable = rangeChars.find(isSelectableChar) || null;
    if (firstSelectable) emitFontInfo(firstSelectable);
  };

  const buildWordSelectionFromChar = (anchorChar) => {
    const model = container.__pdfTextSelectionModel;
    const chars = model && Array.isArray(model.charByOrder) ? model.charByOrder : [];
    if (!model || !anchorChar || !chars.length) {
      renderSelection('', []);
      return;
    }
    const isWordChar = (ch) => /[0-9A-Za-z_\u00C0-\u024F\u0400-\u04FF]/.test(ch);
    const sameLine = (a, b) => {
      if (!a || !b || !a.rect || !b.rect) return false;
      const acy = a.rect.top + a.rect.height * 0.5;
      const bcy = b.rect.top + b.rect.height * 0.5;
      return Math.abs(acy - bcy) <= Math.max(2, Math.min(a.rect.height, b.rect.height) * 0.55);
    };
    let anchorIndex = chars.findIndex((char) => char.order === anchorChar.order);
    if (anchorIndex < 0) {
      renderSelection('', []);
      return;
    }
    if (!isWordChar(chars[anchorIndex].ch)) {
      let left = anchorIndex - 1;
      let right = anchorIndex + 1;
      while (left >= 0 || right < chars.length) {
        if (left >= 0 && sameLine(chars[left], anchorChar) && isWordChar(chars[left].ch)) {
          anchorIndex = left;
          break;
        }
        if (right < chars.length && sameLine(chars[right], anchorChar) && isWordChar(chars[right].ch)) {
          anchorIndex = right;
          break;
        }
        if (left >= 0 && !sameLine(chars[left], anchorChar) &&
            right < chars.length && !sameLine(chars[right], anchorChar)) break;
        left--;
        right++;
      }
    }
    if (!isWordChar(chars[anchorIndex].ch)) {
      renderSelection('', []);
      return;
    }
    let start = anchorIndex;
    let end = anchorIndex;
    while (start > 0 && sameLine(chars[start - 1], chars[start]) && isWordChar(chars[start - 1].ch)) start--;
    while (end < chars.length - 1 && sameLine(chars[end], chars[end + 1]) && isWordChar(chars[end + 1].ch)) end++;
    buildSelectionFromOrders(chars[start].order, chars[end].order);
  };

  const buildSentenceSelectionFromChar = (anchorChar) => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !anchorChar || !Array.isArray(model.charByOrder) || !model.charByOrder.length) {
      renderSelection('', []);
      return;
    }
    const chars = model.charByOrder;
    let idx = chars.findIndex(c => c.order === anchorChar.order);
    if (idx < 0) idx = 0;
    const stopPunct = /[.!?]/;
    let left = idx;
    while (left > 0) {
      const prev = chars[left - 1];
      if (!prev || !prev.ch) break;
      if (stopPunct.test(prev.ch)) break;
      left--;
    }
    let right = idx;
    while (right < chars.length - 1) {
      const cur = chars[right];
      if (cur && cur.ch && stopPunct.test(cur.ch) && right > idx) break;
      right++;
      const now = chars[right];
      if (now && now.ch && stopPunct.test(now.ch)) break;
    }
    const first = chars[left];
    const last = chars[right] || chars[chars.length - 1];
    if (!first || !last) {
      renderSelection('', []);
      return;
    }
    buildSelectionFromOrders(first.order, last.order);
  };

  const onDown = (e) => {
    if (typeof window !== 'undefined') window.__pdfLastPointerTouch = (e.pointerType === 'touch');
    // An annotation drawing tool (rect/ellipse/line/draw/textbox/comment) owns the
    // pointer: stand down so we don't preventDefault() the mousedown it needs.
    if (typeof window !== 'undefined' && window.__pdfAnnotationDrawActive === true) return;
    const targetEl = e && e.target;
    if (targetEl && typeof targetEl.closest === 'function') {
      if (targetEl.closest('input, textarea, select, button, option, label, [contenteditable="true"], .form-field-overlay, .pdf-form-field-wrapper, .pdf-form-widget, .pdf-link-overlay')) {
        return;
      }
    }
    const isEditMode = isPdfTextEditModeActive();
    const isRedactMode = typeof window !== 'undefined' && window.__PDF_REDACT_MODE_ENABLED === true;
    if ((isEditMode && !isRedactMode) || e.button !== 0) return;
    const cr = container.getBoundingClientRect();
    if (e.clientX < cr.left || e.clientX > cr.right || e.clientY < cr.top || e.clientY > cr.bottom) return;
    if (e.pointerType === 'touch') {
      // Touch: a tap or single-finger drag must PAN, never select (the old
      // unconditional preventDefault hijacked scrolling). Selection starts on
      // long-press (450ms hold), like the platform convention: select the
      // word under the finger and let a continued drag extend it.
      clearTimeout(state.touchHoldTimer);
      const sx = e.clientX, sy = e.clientY, pid = e.pointerId;
      state.touchHoldStart = { x: sx, y: sy, id: pid };
      state.touchHoldTimer = setTimeout(() => {
        const hs = state.touchHoldStart;
        if (!hs || hs.id !== pid) return;
        state.touchHoldStart = null;
        container.focus({ preventScroll: true });
        state.dragging = true;
        state.pointerId = pid;
        const lp = toLocal(sx, sy);
        state.startX = lp.x;
        state.startY = lp.y;
        state.startClientX = sx;
        state.startClientY = sy;
        state.hasDragged = false;
        clearSelection();
        hideContextMenu();
        const nearestLp = findNearbyChar(lp.x, lp.y);
        state.anchorOrder = nearestLp ? nearestLp.order : null;
        state.focusOrder = state.anchorOrder;
        if (nearestLp) buildWordSelectionFromChar(nearestLp);
        // Lift-in-place must KEEP the word: route onUp through its
        // double-click branch (which re-selects the word) instead of the
        // tap branch (which clears) or the drag branch (which rebuilds a
        // single-char selection from anchor==focus).
        state.doubleClickCandidate = nearestLp || null;
        if (container.setPointerCapture) {
          try { container.setPointerCapture(pid); } catch (_) {}
        }
      }, 450);
      return;
    }
    e.preventDefault();
    container.focus({ preventScroll: true });
    state.dragging = true;
    state.pointerId = e.pointerId;
    const p = toLocal(e.clientX, e.clientY);
    state.startX = p.x;
    state.startY = p.y;
    state.startClientX = e.clientX;
    state.startClientY = e.clientY;
    state.hasDragged = false;
    const nearest = findNearbyChar(p.x, p.y);
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const last = state.lastClick;
    state.doubleClickCandidate = (nearest && last &&
      (now - last.time) <= 500 &&
      Math.hypot(p.x - last.x, p.y - last.y) <= 10)
      ? nearest
      : null;
    clearSelection();
    state.anchorOrder = nearest ? nearest.order : null;
    state.focusOrder = state.anchorOrder;
    hideContextMenu();
    if (container.setPointerCapture) {
      try { container.setPointerCapture(e.pointerId); } catch (_) {}
    }
  };

  const onMove = (e) => {
    // A finger that moves before the long-press fires is a pan: cancel it.
    if (state.touchHoldStart && e.pointerId === state.touchHoldStart.id) {
      if (Math.hypot(e.clientX - state.touchHoldStart.x, e.clientY - state.touchHoldStart.y) > 10) {
        clearTimeout(state.touchHoldTimer);
        state.touchHoldStart = null;
      }
    }
    if (!state.dragging || e.pointerId !== state.pointerId) return;
    e.preventDefault();
    const p = toLocal(e.clientX, e.clientY);
    if (!state.hasDragged) {
      const moved = Math.hypot(e.clientX - state.startClientX, e.clientY - state.startClientY);
      if (moved >= 4) state.hasDragged = true;
    }
    if (!state.hasDragged) return;
    const nearest = findDragFocusChar(p.x, p.y);
    if (!nearest || !Number.isFinite(state.anchorOrder)) return;
    state.focusOrder = nearest.order;
    buildSelectionFromOrders(state.anchorOrder, state.focusOrder);
  };

  const onUp = (e) => {
    if (!state.dragging || e.pointerId !== state.pointerId) return;
    const p = toLocal(e.clientX, e.clientY);
    const doubleClickMoved = state.doubleClickCandidate
      ? Math.hypot(p.x - state.startX, p.y - state.startY)
      : Infinity;
    if (state.doubleClickCandidate && doubleClickMoved <= 12) {
      const nearest = findNearestChar(p.x, p.y) || state.doubleClickCandidate;
      state.lastClick = null;
      state.doubleClickCandidate = null;
      hideContextMenu();
      buildWordSelectionFromChar(nearest);
    } else if (state.hasDragged) {
      state.lastClick = null;
      state.doubleClickCandidate = null;
      const nearest = findDragFocusChar(p.x, p.y);
      if (nearest && Number.isFinite(state.anchorOrder)) {
        state.focusOrder = nearest.order;
        buildSelectionFromOrders(state.anchorOrder, state.focusOrder);
      }
    } else {
      const nearest = findNearestChar(p.x, p.y);
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const last = state.lastClick;
      const isDoubleClick = !!(nearest && last &&
        (now - last.time) <= 500 &&
        Math.hypot(p.x - last.x, p.y - last.y) <= 6);
      if (isDoubleClick) {
        state.lastClick = null;
        state.doubleClickCandidate = null;
        hideContextMenu();
        buildWordSelectionFromChar(nearest);
      } else {
        // Click/tap should not create a selection.
        clearSelection();
        state.lastClick = nearest ? { time: now, x: p.x, y: p.y } : null;
        state.doubleClickCandidate = null;
      }
      // Still show font info for the clicked character.
      if (nearest && !isDoubleClick) {
        const dx = p.x - (nearest.rect.left + nearest.rect.width * 0.5);
        const dy = p.y - (nearest.rect.top + nearest.rect.height * 0.5);
        const dist = Math.hypot(dx, dy);
        if (dist < Math.max(nearest.rect.height, 20)) {
          emitFontInfo(nearest);
        } else {
          emitFontInfo(null);
        }
      } else {
        emitFontInfo(null);
      }
    }
    state.dragging = false;
    if (container.releasePointerCapture) {
      try { container.releasePointerCapture(e.pointerId); } catch (_) {}
    }
    state.pointerId = null;
    if (typeof window !== 'undefined' && window.__pdfHighlightToolActive === true && state.hasDragged) {
      applyCurrentSelectionHighlight();
    }
    if (typeof window !== 'undefined' && window.__PDF_REDACT_MODE_ENABLED === true && state.hasDragged) {
      if (typeof window.__pdfRedactFromSelection === 'function') {
        window.__pdfRedactFromSelection(container);
      }
    }
  };

  container.addEventListener('pointerdown', onDown, true);
  container.addEventListener('pointermove', onMove, true);
  container.addEventListener('pointerup', onUp, true);
  container.addEventListener('pointercancel', (e) => {
    if (e.pointerType === 'touch') {
      // The browser took over the gesture (scroll). Keep whatever selection
      // is on screen; finalizing from anchor/focus orders here built a giant
      // selection to wherever the scroll happened to land.
      if (state.pointerId === e.pointerId) { state.dragging = false; state.pointerId = null; }
      return;
    }
    onUp(e);
  }, true);
  // While a touch selection drag is live, moves must select — not pan.
  container.addEventListener('touchmove', (e) => {
    if (state.dragging) e.preventDefault();
  }, { passive: false });
  // Lift/cancel before the long-press fires: plain tap, no selection.
  const cancelTouchHold = (e) => {
    if (state.touchHoldStart && e.pointerId === state.touchHoldStart.id) {
      clearTimeout(state.touchHoldTimer);
      state.touchHoldStart = null;
    }
  };
  container.addEventListener('pointerup', cancelTouchHold, true);
  container.addEventListener('pointercancel', cancelTouchHold, true);

  // Update cursor based on whether hovering over text. When the highlight tool
  // is armed, show a highlighter-marker cursor so the mode is obvious and the
  // user can just drag over text to highlight (no select-then-click).
  container.addEventListener('pointermove', (e) => {
    if (state.dragging) return; // Don't update cursor while dragging
    const p = toLocal(e.clientX, e.clientY);
    const overText = isOverText(p.x, p.y);
    if (typeof window !== 'undefined' && window.__pdfHighlightToolActive === true) {
      container.style.cursor = HIGHLIGHTER_CURSOR;
    } else {
      container.style.cursor = overText ? 'text' : 'default';
    }
  }, true);

  container.addEventListener('keydown', async (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = (e.key || '').toLowerCase();

    if (!mod && e.shiftKey && (key === 'arrowright' || key === 'arrowleft')) {
      const model = container.__pdfTextSelectionModel;
      if (!model || !Array.isArray(model.charByOrder) || model.charByOrder.length === 0) return;
      const selectable = getSelectableChars().sort((a, b) => a.order - b.order);
      if (!selectable.length) return;
      e.preventDefault();
      let anchor = state.anchorOrder;
      let focus = state.focusOrder;
      if (!Number.isFinite(anchor) || !Number.isFinite(focus)) {
        if (key === 'arrowright') {
          anchor = selectable[0].order;
          focus = selectable[0].order;
        } else {
          anchor = selectable[selectable.length - 1].order;
          focus = selectable[selectable.length - 1].order;
        }
      }
      let focusIdx = selectable.findIndex(c => c.order === focus);
      if (focusIdx < 0) {
        focusIdx = selectable.findIndex(c => c.order > focus);
        if (focusIdx < 0) focusIdx = selectable.length - 1;
      }
      focusIdx += (key === 'arrowright') ? 1 : -1;
      if (focusIdx < 0) focusIdx = 0;
      if (focusIdx >= selectable.length) focusIdx = selectable.length - 1;
      focus = selectable[focusIdx].order;
      buildSelectionFromOrders(anchor, focus);
      return;
    }

    if (!mod) return;
    if (key === 'a') {
      // In edit mode the JSON page editor owns Ctrl+A (it selects the active
      // textbox). This viewer layer must NOT also select the text behind edit
      // mode — that left a highlight the user couldn't clear ("broken" Ctrl+A).
      if (isPdfTextEditModeActive()) return;
      const selectable = getSelectableChars().sort((a, b) => a.order - b.order);
      if (!selectable.length) return;
      e.preventDefault();
      const first = selectable[0];
      const last = selectable[selectable.length - 1];
      if (first && last && Number.isFinite(first.order) && Number.isFinite(last.order)) {
        buildSelectionFromOrders(first.order, last.order);
      }
      return;
    }
    if (key === 'c') {
      const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
      if (!text) return;
      e.preventDefault();
      await copyTextToClipboard(text);
    }
  });

  container.addEventListener('copy', (e) => {
    const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
    if (!text) return;
    e.preventDefault();
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', text);
    }
  });

  container.addEventListener('contextmenu', (e) => {
    const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
    if (!text) return;
    e.preventDefault();
    showContextMenu(e.clientX, e.clientY);
  });

  container.addEventListener('dblclick', (e) => {
    const isEditMode = isPdfTextEditModeActive();
    if (isEditMode) return;
    const p = toLocal(e.clientX, e.clientY);
    const nearest = findNearestChar(p.x, p.y);
    if (!nearest) return;
    e.preventDefault();
    hideContextMenu();
    buildWordSelectionFromChar(nearest);
    state.lastClick = null;
  }, true);

  container.addEventListener('click', (e) => {
    // Triple-click selects sentence.
    if (e.detail !== 3) return;
    const isEditMode = isPdfTextEditModeActive();
    if (isEditMode) return;
    const p = toLocal(e.clientX, e.clientY);
    const nearest = findNearestChar(p.x, p.y);
    if (!nearest) return;
    e.preventDefault();
    hideContextMenu();
    buildSentenceSelectionFromChar(nearest);
  }, true);

  window.addEventListener('pointerdown', (e) => {
    const target = e && e.target;
    if (target && typeof target.closest === 'function' && target.closest('.pdf-selection-context-menu')) {
      return;
    }
    hideContextMenu();
  }, true);
  window.addEventListener('resize', () => hideContextMenu(), true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideContextMenu();
  }, true);
}

function renderTextSelectionLayer(outCont, width, height, runs, pageBoxX, pageBoxY) {
  const offsetX = pageBoxX || 0;
  const offsetY = pageBoxY || 0;
  if (!outCont)
    return;
  const outContStyle = (typeof window !== 'undefined' && outCont instanceof HTMLElement)
    ? window.getComputedStyle(outCont)
    : null;
  if (!outContStyle || outContStyle.position === 'static') {
    outCont.style.position = 'relative';
  }
  const isEditMode = typeof window !== 'undefined' && (
    !!window.__PDF_FORCE_EDIT_TEXT_LAYER ||
    isPdfTextEditModeActive()
  );
  outCont.dataset.pageWidth = String(width);
  outCont.dataset.pageHeight = String(height);

  // Remove old edit-layer if it exists (legacy)
  const oldEditLayer = outCont.querySelector('.edit-layer');
  if (oldEditLayer && oldEditLayer.parentNode) oldEditLayer.parentNode.removeChild(oldEditLayer);

  // ALWAYS use model-based custom selection for both view and edit modes
  // This ensures consistent positioning regardless of zoom transforms
  const oldTextLayer = outCont.querySelector('.text-layer');
  if (oldTextLayer && oldTextLayer.parentNode) oldTextLayer.parentNode.removeChild(oldTextLayer);
  const model = buildModelSelectionData(runs, width, height, offsetX, offsetY);
  applyEditorSelectionPatches(outCont, model);
  outCont.__pdfTextSelectionModel = model;
  installModelSelectionEngine(outCont);
  clearCustomSelectionOverlay(outCont);

  // Store edit mode state for selection behavior
  if (isEditMode) {
    outCont.__pdfTextSelectionEditMode = true;
  } else {
    delete outCont.__pdfTextSelectionEditMode;
  }
  return;
}

if (typeof window !== 'undefined') {
  window.multiplyMatrix = multiplyMatrix;
  window.translationMatrix = translationMatrix;
  window.transformPoint = transformPoint;
  window.identity = identity;
  window.clamp01 = clamp01;
  window.rgbToCss = rgbToCss;
  window.cmykToRgb = cmykToRgb;
  window.componentsToRGB = componentsToRGB;
  window.decodeUtf16BeHexString = decodeUtf16BeHexString;
  window.renderPage = renderPage;
  window.__pdfApplyHighlightFromSelection = () => {
    const selection = window.__pdfCustomSelection;
    if (!selection || !selection.container || !Array.isArray(selection.rectsLocal) || selection.rectsLocal.length === 0) {
      return false;
    }
    const applied = addPdfHighlight(selection.container, selection);
    if (applied && typeof window.__pdfClearSelectionForContainer === 'function') {
      window.__pdfClearSelectionForContainer(selection.container);
    }
    return applied;
  };
  window.__pdfSetHighlightToolActive = (active) => {
    window.__pdfHighlightToolActive = active === true;
    syncPdfHighlightToolButtons();
    // Immediate cursor feedback (before the first pointermove) on every text
    // container and the page surface, and reset it when disarming.
    try {
      const cur = window.__pdfHighlightToolActive ? HIGHLIGHTER_CURSOR : '';
      document.querySelectorAll('#outputContainer, #outputContainer .text-layer, #outputContainer .pdf-page, .json-edit-page')
        .forEach((el) => { el.style.cursor = cur; });
    } catch (_) {}
    return window.__pdfHighlightToolActive;
  };
  window.__pdfToggleHighlightTool = () => {
    if (window.__pdfApplyHighlightFromSelection()) {
      return window.__pdfSetHighlightToolActive(false);
    }
    return window.__pdfSetHighlightToolActive(window.__pdfHighlightToolActive !== true);
  };
  window.__pdfClearSelectionForContainer = (container) => {
    if (!container || !(container instanceof HTMLElement)) return false;

    try {
      clearCustomSelectionOverlay(container);
    } catch (_) {}

    const overlay = container.querySelector('.custom-selection-overlay');
    if (overlay) {
      overlay.innerHTML = '';
      overlay.style.display = 'none';
    }

    const state = container.__modelSelectionState;
    if (state) {
      state.dragging = false;
      state.pointerId = null;
      state.hasDragged = false;
      state.anchorOrder = null;
      state.focusOrder = null;
      state.selectionStartAnchor = null;
      state.selectionEndAnchor = null;
    }

    const menu = document.querySelector('.pdf-selection-context-menu');
    if (menu && menu.parentNode) menu.parentNode.removeChild(menu);

    try {
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.rangeCount > 0 && typeof sel.removeAllRanges === 'function') {
        let touchesContainer = false;
        for (let i = 0; i < sel.rangeCount; i++) {
          const r = sel.getRangeAt(i);
          const node = r && r.commonAncestorContainer;
          const el = node && node.nodeType === 1 ? node : (node && node.parentElement);
          if (el && container.contains(el)) {
            touchesContainer = true;
            break;
          }
        }
        if (touchesContainer) sel.removeAllRanges();
      }
    } catch (_) {}

    if (typeof window !== 'undefined') window.__pdfCustomSelection = null;
    return true;
  };
  window.__pdfHasDoInterpreter = true;
  window.getLastRenderedCanvas = () => lastRenderedCanvas;
  window.setTextRenderDebug = (flag = true) => { window.PDF_TEXT_DEBUG = !!flag; textRenderDebug = !!flag; };
  window.saveRenderedPageAsImage = (type = 'image/png', quality) => {
    if (!lastRenderedCanvas)
      return null;
    try {
      return lastRenderedCanvas.toDataURL(type, quality);
    } catch (err) {
      console.error('[renderPage] Failed to export canvas:', err);
      return null;
    }
  };
}

if (typeof window !== 'undefined' && typeof window.setOperatorDependencies === 'function') {
  window.setOperatorDependencies({ tokenize: window.tokenize, VectorRenderer: window.VectorRenderer });
}
