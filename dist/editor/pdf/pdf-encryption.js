"use strict";

(function () {
  function getQpdfApi() {
    const api = window.__qpdfStructure;
    if (!api || typeof api.decryptPdf !== "function" || typeof api.encryptPdf !== "function") {
      throw new Error("qpdf encryption support is not available");
    }
    return api;
  }

  function getCurrentBytes() {
    const bytes = window.__pdfFileBytes;
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new Error("No PDF is loaded");
    }
    return bytes;
  }

  function currentName(suffix) {
    const base = (window.__currentPdfFileName__ || "document.pdf").replace(/\.pdf$/i, "");
    return `${base}${suffix}.pdf`;
  }

  async function reloadBytes(bytes, name) {
    if (typeof window.__pdfLoadBytes !== "function") {
      throw new Error("PDF reload hook is not available");
    }
    await window.__pdfLoadBytes(bytes, name);
  }

  function downloadBytes(bytes, filename) {
    const blob = new Blob([bytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function decryptForOpen(bytes, fileName = "document.pdf") {
    const qpdf = getQpdfApi();
    const displayName = String(fileName || "document.pdf");
    try {
      const decrypted = await qpdf.decryptPdf(bytes, "");
      return { ok: true, bytes: decrypted, password: "", name: fileName.replace(/\.pdf$/i, "-decrypted.pdf") };
    } catch (_) {
      // Continue to password prompt.
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const password = window.prompt(attempt === 0
        ? `The PDF “${displayName}” is encrypted. Enter its password, or Cancel to skip/replace it:`
        : `That password did not unlock “${displayName}”. Try again, or Cancel to skip/replace it:`);
      if (password == null) {
        return { ok: false, cancelled: true, message: "PDF is encrypted and password entry was cancelled." };
      }
      try {
        const decrypted = await qpdf.decryptPdf(bytes, password);
        return { ok: true, bytes: decrypted, password, name: fileName.replace(/\.pdf$/i, "-decrypted.pdf") };
      } catch (err) {
        if (attempt === 2) {
          return {
            ok: false,
            message: err && err.message ? err.message : "qpdf could not decrypt the PDF."
          };
        }
      }
    }
    return { ok: false, message: "qpdf could not decrypt the PDF." };
  }

  async function decryptCurrentPdf() {
    const bytes = getCurrentBytes();
    const password = window.prompt("Enter the PDF password to remove encryption:", "");
    if (password == null) return;
    const out = await getQpdfApi().decryptPdf(bytes, password);
    await reloadBytes(out, currentName("-decrypted"));
  }

  async function encryptCurrentPdf() {
    getCurrentBytes(); // validate PDF is loaded
    if (window.__pendingEncryption) {
      const action = window.confirm("Encryption is already pending on save.\nOK = update passwords  |  Cancel = clear pending encryption");
      if (!action) {
        window.__pendingEncryption = null;
        document.querySelectorAll('[data-pdf-action="encrypt-pdf"]').forEach(el => {
          el.classList.remove('active');
          el.title = 'Encrypt PDF';
        });
        return;
      }
    }
    const userPassword = window.prompt("User password for opening the PDF (leave blank for no open password):", "");
    if (userPassword == null) return;
    const ownerPassword = window.prompt("Owner password for permissions:", userPassword || "");
    if (ownerPassword == null) return;
    if (!ownerPassword) {
      alert("qpdf encryption requires an owner password.");
      return;
    }
    window.__pendingEncryption = { userPassword, ownerPassword };
    document.querySelectorAll('[data-pdf-action="encrypt-pdf"]').forEach(el => {
      el.classList.add('active');
      el.title = 'Encryption pending — click to update or cancel';
    });
    alert('Encryption will be applied when you save the PDF.');
  }

  async function runEncryptionAction(action) {
    try {
      if (action === "encrypt-pdf") await encryptCurrentPdf();
      else if (action === "decrypt-pdf") await decryptCurrentPdf();
    } catch (err) {
      console.error("[qpdf-encryption]", err);
      alert(err && err.message ? err.message : String(err));
    }
  }

  function bindEncryptionControls() {
    document.querySelectorAll("[data-pdf-action]").forEach((control) => {
      const action = control.dataset.pdfAction;
      if (!/^(encrypt-pdf|decrypt-pdf)$/.test(action || "")) return;
      if (control.dataset.qpdfEncryptionBound === "1") return;
      control.dataset.qpdfEncryptionBound = "1";
      control.addEventListener("click", (event) => {
        event.preventDefault();
        runEncryptionAction(action);
      });
    });
  }

  const api = { decryptForOpen, decryptCurrentPdf, encryptCurrentPdf, runEncryptionAction, bindEncryptionControls };
  window.__qpdfEncryption = api;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindEncryptionControls, { once: true });
  } else {
    bindEncryptionControls();
  }
})();
