// KeyPDF viewer wrapper: shows the PDF in the browser's own viewer (iframe)
// with a floating "Edit in KeyPDF" pill overlaid on the page — no extra
// window. Used because extensions cannot inject UI into the built-in PDF
// viewer directly.
const params = new URLSearchParams(location.search);
const pdfUrl = params.get('url');

document.title = (() => {
  try {
    const last = decodeURIComponent(new URL(pdfUrl).pathname.split('/').pop() || '');
    return last || 'PDF';
  } catch (e) { return 'PDF'; }
})();
document.getElementById('pdf').src = pdfUrl;

const pill = document.getElementById('kpPill');
const editBtn = document.getElementById('kpEdit');
const label = document.getElementById('kpLabel');

async function ensureHostPermission() {
  // Host access is OPTIONAL (nothing granted at install, so no broad-host
  // review flag) but requested as <all_urls> ON THE FIRST Edit click:
  // one dialog, once ever — per-site requests re-prompted on every new site,
  // which users found nagging.
  const NEEDED = { origins: ['<all_urls>'] };
  try {
    if (await chrome.permissions.contains(NEEDED)) return true;
    return await chrome.permissions.request(NEEDED);
  } catch (e) {
    return false;
  }
}

editBtn.addEventListener('click', async () => {
  editBtn.disabled = true;
  label.textContent = 'Opening…';
  if (!(await ensureHostPermission())) {
    label.textContent = 'Needs page access';
    editBtn.disabled = false;
    return;
  }
  const tab = await chrome.tabs.getCurrent().catch(() => null);
  chrome.runtime.sendMessage({ cmd: 'edit-url', url: pdfUrl, tabId: tab && tab.id }, (resp) => {
    const le = chrome.runtime.lastError; // reading it also silences the console warning
    if (resp && resp.ok) return; // success path navigates this page away anyway
    label.textContent = resp && resp.error
      ? String(resp.error).slice(0, 70)
      : (le && le.message ? String(le.message).slice(0, 70) : 'Could not open');
    editBtn.disabled = false;
  });
});

document.getElementById('kpClose').addEventListener('click', () => {
  pill.classList.add('hidden');
});
