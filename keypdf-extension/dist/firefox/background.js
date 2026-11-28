// KeyPDF extension — background (Chrome MV3 service worker / Firefox MV3
// event page). Detects PDFs the user navigates to, prompts (small window
// beside the page — content scripts can't run inside the built-in PDF
// viewers) or auto-opens them in KeyPDF, and hands the bytes to the app by
// calling window.__pdfLoadBytes in the KeyPDF tab (MAIN world injection,
// same entry point the site's own handoff uses).

const KEYPDF_URL = 'https://keypdf.net/';
const PDF_URL_RE = /\.pdf($|[?#])/i;

// "tabId|url" we already asked about, so reloads don't re-prompt
const asked = new Set();

function pdfNameFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    const last = decodeURIComponent(path.split('/').pop() || '');
    return last.toLowerCase().endsWith('.pdf') ? last : 'document.pdf';
  } catch (e) {
    return 'document.pdf';
  }
}

function isPdfUrl(url) {
  return typeof url === 'string' && /^https?:/i.test(url) &&
    !url.startsWith(KEYPDF_URL) && PDF_URL_RE.test(url);
}

// ── Detection: prompt (or auto-open) when a tab lands on a PDF ──
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const url = changeInfo.url || (changeInfo.status === 'loading' ? tab.url : null);
  if (!url || !isPdfUrl(url)) return;

  // Badge marks the tab as a PDF KeyPDF can edit (cheap, always on).
  try {
    chrome.action.setBadgeText({ tabId, text: 'PDF' });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f6fe4' });
  } catch (e) { /* badge is cosmetic */ }

  const key = tabId + '|' + url;
  if (asked.has(key)) return;
  asked.add(key);

  const { autoOpen } = await chrome.storage.sync.get({ autoOpen: false });

  if (autoOpen) {
    // Open in KeyPDF automatically — reuse the same tab. Falls back to the
    // floating-button offer if the fetch fails (e.g. host permission not yet
    // granted on Firefox).
    try {
      await openInKeyPDF(url, tabId);
      return;
    } catch (e) {
      console.warn('[KeyPDF] auto-open failed, falling back to the offer:', e);
    }
  }

  // Take the tab to our wrapper page: the SAME PDF shown in the browser's own
  // viewer (iframe) with a floating "Edit in KeyPDF" pill overlaid on the
  // page. Extensions can't inject UI into the built-in PDF viewer directly,
  // so this is how the button floats on the page itself - no extra window.
  try {
    await chrome.tabs.update(tabId, {
      url: chrome.runtime.getURL('viewer.html?url=' + encodeURIComponent(url))
    });
  } catch (e) { /* tab gone or not updatable — skip quietly */ }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const key of asked) if (key.startsWith(tabId + '|')) asked.delete(key);
});

// ── Messages from the popup / ask window ──
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.cmd === 'open-keypdf') {
    chrome.tabs.create({ url: KEYPDF_URL });
  } else if (msg && msg.cmd === 'edit-url' && msg.url) {
    openInKeyPDF(msg.url, msg.tabId).then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: String(err && err.message || err) })
    );
    return true; // async response
  }
});

// ── Core: fetch the PDF, open KeyPDF, inject the bytes ──
// With `reuseTabId` the KeyPDF app replaces the PDF viewer tab; otherwise a
// new tab opens next to it.
async function openInKeyPDF(pdfUrl, reuseTabId) {
  // Step-tagged failures: the offer UI displays this text verbatim, so it
  // must say WHICH stage broke (download / tab / hand-off injection).
  let resp;
  try {
    resp = await fetch(pdfUrl, { credentials: 'include' });
  } catch (e) {
    console.error('[KeyPDF] download failed:', e);
    throw new Error('Download blocked: ' + (e && e.message || 'network error'));
  }
  if (!resp.ok) throw new Error('Download failed: HTTP ' + resp.status);
  const buf = await resp.arrayBuffer();
  const b64 = arrayBufferToBase64(buf);
  const name = pdfNameFromUrl(pdfUrl);

  let tabId = null;
  if (typeof reuseTabId === 'number') {
    try {
      await chrome.tabs.update(reuseTabId, { url: KEYPDF_URL, active: true });
      tabId = reuseTabId;
    } catch (e) { /* tab gone — open a fresh one */ }
  }
  if (tabId === null) {
    const tab = await chrome.tabs.create({ url: KEYPDF_URL });
    tabId = tab.id;
  }
  await waitForComplete(tabId);
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: injectPdfIntoKeyPDF,
      args: [b64, name]
    });
  } catch (e) {
    console.error('[KeyPDF] hand-off injection failed:', e);
    throw new Error('Hand-off failed: ' + (e && e.message || 'injection refused'));
  }
}

function waitForComplete(tabId) {
  return new Promise((resolve) => {
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    // Fallback in case 'complete' was missed
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(); }, 15000);
  });
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// Runs inside the KeyPDF page (MAIN world): decode and load once the app is up.
function injectPdfIntoKeyPDF(b64, name) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const hide = (id) => { const el = document.getElementById(id); if (el) el.classList.add('hidden'); };
  hide('startPage');
  hide('welcomeScreen');
  let tries = 0;
  (function attempt() {
    if (typeof window.__pdfLoadBytes === 'function') {
      window.__pdfLoadBytes(bytes, name);
    } else if (++tries < 300) {
      setTimeout(attempt, 150);
    }
  })();
}
