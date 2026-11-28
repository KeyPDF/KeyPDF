const PDF_URL_RE = /\.pdf($|[?#])/i;
const editBtn = document.getElementById('editCurrent');
const openBtn = document.getElementById('openApp');
const status = document.getElementById('status');

// Host access is OPTIONAL (nothing granted at install) and requested as
// <all_urls> on the first gesture that needs it — one dialog, once ever.
async function ensureHostPermission() {
  const NEEDED = { origins: ['<all_urls>'] };
  try {
    if (await chrome.permissions.contains(NEEDED)) return true;
    return await chrome.permissions.request(NEEDED);
  } catch (e) {
    return false;
  }
}

const autoOpenBox = document.getElementById('autoOpen');
chrome.storage.sync.get({ autoOpen: false }).then((v) => {
  autoOpenBox.checked = v.autoOpen === true;
});
autoOpenBox.addEventListener('change', async () => {
  // Auto-open needs page access up front (the background fetch has no user
  // gesture to piggyback a permission prompt on) — request it right here.
  if (autoOpenBox.checked && !(await ensureHostPermission())) {
    autoOpenBox.checked = false;
    status.textContent = 'Page access is needed to open PDFs automatically.';
    chrome.storage.sync.set({ autoOpen: false });
    return;
  }
  status.textContent = '';
  chrome.storage.sync.set({ autoOpen: autoOpenBox.checked });
});

let currentTab = null;
chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  if (tab && tab.url && /^https?:/i.test(tab.url) && PDF_URL_RE.test(tab.url)) {
    currentTab = tab;
    editBtn.disabled = false;
  }
});

editBtn.addEventListener('click', async () => {
  if (!currentTab) return;
  editBtn.disabled = true;
  status.textContent = 'Opening in KeyPDF…';
  if (!(await ensureHostPermission())) {
    status.textContent = 'KeyPDF needs page access to fetch this PDF.';
    editBtn.disabled = false;
    return;
  }
  chrome.runtime.sendMessage({ cmd: 'edit-url', url: currentTab.url, tabId: currentTab.id }, (resp) => {
    const le = chrome.runtime.lastError;
    if (resp && resp.ok) {
      window.close();
    } else {
      status.textContent = resp && resp.error
        ? String(resp.error).slice(0, 90)
        : (le && le.message ? String(le.message).slice(0, 90) : 'Could not open.');
      editBtn.disabled = false;
    }
  });
});

openBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ cmd: 'open-keypdf' });
  window.close();
});
