"use strict";

(function () {
  function getQpdfApi() {
    const api = window.__qpdfStructure;
    if (!api || typeof api.buildCustomPdf !== "function") {
      throw new Error("qpdf page operations are not available");
    }
    return api;
  }

  async function getCurrentBytes() {
    const jsonEditor = window.__pdfJsonPageEditor;
    if (jsonEditor &&
        typeof jsonEditor.hasModel === "function" &&
        jsonEditor.hasModel() &&
        typeof jsonEditor.generatePdf === "function") {
      const generated = await jsonEditor.generatePdf();
      if (generated instanceof Uint8Array && generated.length) return generated;
    }
    if (typeof window.__pdfAutoSaveEditsIfNeeded === "function") {
      try { await window.__pdfAutoSaveEditsIfNeeded(false); } catch (err) {
        console.warn("[qpdf-page-ops] pending edit autosave failed; using current PDF bytes", err);
      }
    }
    const bytes = window.__pdfFileBytes;
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new Error("No PDF is loaded");
    }
    return bytes;
  }

  function getPageCount() {
    if (typeof window.__pdfGetPageCount === "function") {
      return Math.max(0, Number(window.__pdfGetPageCount()) || 0);
    }
    const pageSel = document.getElementById("pageSel");
    return Math.max(0, Number(pageSel && pageSel.max) || 0);
  }

  function getCurrentPageNumber() {
    if (typeof window.__pdfGetCurrentPageNumber === "function") {
      return Math.max(1, Number(window.__pdfGetCurrentPageNumber()) || 1);
    }
    const pageSel = document.getElementById("pageSel");
    return Math.max(1, Number(pageSel && pageSel.value) || 1);
  }

  function currentName(suffix) {
    const base = (window.__currentPdfFileName__ || "document.pdf").replace(/\.pdf$/i, "");
    return `${base}${suffix}.pdf`;
  }

  function buildPlanForPages(order, pdfIndex = 0) {
    return order.map((pageNumber) => ({
      pdfIndex,
      pageNumber
    }));
  }

  async function loadEditedPdf(bytes, name, targetPage) {
    if (typeof window.__pdfLoadBytes !== "function") {
      throw new Error("PDF reload hook is not available");
    }
    await window.__pdfLoadBytes(bytes, name);
    window.__pdfHasUnsavedStructuralChanges = true;
    const saveBtn = document.getElementById("savePdfBtn");
    if (saveBtn) {
      saveBtn.style.display = "inline-flex";
      saveBtn.disabled = false;
    }
    if (targetPage && typeof window.__pdfGoToPageNumber === "function") {
      requestAnimationFrame(() => window.__pdfGoToPageNumber(targetPage));
    }
  }

  async function applyPagePlan(sources, plan, name, targetPage) {
    const qpdf = getQpdfApi();
    const out = await qpdf.buildCustomPdf(sources, plan);
    await loadEditedPdf(out, name, targetPage);
  }

  // Which page is actually under the reader's eye. The page-number input drifts
  // (it flips to the next page while it's still only peeking into an upper
  // detection band), so between two pages it's ambiguous which one Delete hits.
  // Resolve the page whose box crosses the viewport's vertical center instead.
  function getMostVisiblePageNumber() {
    const wrap = document.getElementById("viewportWrapper") || document.getElementById("outputContainer");
    const pages = document.querySelectorAll(".pdf-page");
    if (!pages.length) return 0;
    const wr = wrap ? wrap.getBoundingClientRect() : null;
    const midY = wr ? (wr.top + wr.height / 2) : (window.innerHeight / 2);
    let bestIdx = -1, bestDist = Infinity;
    pages.forEach((p) => {
      const r = p.getBoundingClientRect();
      if (r.height <= 0) return;
      const dist = (midY < r.top) ? (r.top - midY) : (midY > r.bottom) ? (midY - r.bottom) : 0;
      const idx = parseInt(p.dataset.pageIndex, 10);
      if (Number.isFinite(idx) && dist < bestDist) { bestDist = dist; bestIdx = idx; }
    });
    return bestIdx >= 0 ? bestIdx + 1 : 0;
  }

  async function deleteCurrentPage() {
    const bytes = await getCurrentBytes();
    const count = getPageCount();
    // Prefer the page at the viewport centre; fall back to the page input for
    // the canvas-doc path (no continuous-scroll .pdf-page elements there).
    const page = getMostVisiblePageNumber() || getCurrentPageNumber();
    if (count <= 1) {
      alert("Cannot delete the only page.");
      return;
    }
    // Name the exact page so there's no doubt which one is about to go.
    if (!confirm("Delete page " + page + " of " + count + "?")) return;
    const order = [];
    for (let i = 0; i < count; i++) {
      if (i !== page - 1) order.push(i);
    }
    await applyPagePlan([bytes], buildPlanForPages(order), currentName("-delete-page"), Math.min(page, count - 1));
  }

  async function moveCurrentPage(delta) {
    const bytes = await getCurrentBytes();
    const count = getPageCount();
    const page = getCurrentPageNumber();
    const from = page - 1;
    const to = from + delta;
    if (to < 0 || to >= count) return;
    const order = Array.from({ length: count }, (_, i) => i);
    const [item] = order.splice(from, 1);
    order.splice(to, 0, item);
    await applyPagePlan([bytes], buildPlanForPages(order), currentName("-reordered"), to + 1);
  }

  function choosePdfFile() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = window.__pdfImportAccept || "application/pdf,.pdf";
      input.style.position = "fixed";
      input.style.left = "-9999px";
      input.addEventListener("change", () => {
        const file = input.files && input.files[0] ? input.files[0] : null;
        input.remove();
        resolve(file);
      }, { once: true });
      document.body.appendChild(input);
      input.click();
    });
  }

  async function appendPdf() {
    const current = await getCurrentBytes();
    const file = await choosePdfFile();
    if (!file) return;
    let added = new Uint8Array(await file.arrayBuffer());
    // Not a PDF (Word, EPUB, image, SVG, PostScript, HTML, text…): convert it
    // with the same pipeline the Open dialog uses, then append its pages.
    const head = new TextDecoder("latin1").decode(added.subarray(0, Math.min(added.length, 1024)));
    if (head.indexOf("%PDF") === -1) {
      if (typeof window.__pdfConvertFileToPdfBytes !== "function") throw new Error("File import pipeline is not available");
      added = await window.__pdfConvertFileToPdfBytes(file);
    }
    const qpdf = getQpdfApi();
    const currentCount = getPageCount();
    const addedCount = await qpdf.getPageCount(added);
    const plan = [];
    for (let i = 0; i < currentCount; i++) plan.push({ pdfIndex: 0, pageNumber: i });
    for (let i = 0; i < addedCount; i++) plan.push({ pdfIndex: 1, pageNumber: i });
    await applyPagePlan([current, added], plan, currentName("-appended"), currentCount + 1);
  }

  async function runPageOperation(action) {
    try {
      if (action === "page-delete") await deleteCurrentPage();
      else if (action === "page-move-up") await moveCurrentPage(-1);
      else if (action === "page-move-down") await moveCurrentPage(1);
      else if (action === "append-pdf") await appendPdf();
    } catch (err) {
      console.error("[qpdf-page-ops]", err);
      alert(err && err.message ? err.message : String(err));
    }
  }

  function bindPageOperationControls() {
    document.querySelectorAll("[data-pdf-action]").forEach((control) => {
      const action = control.dataset.pdfAction;
      if (!/^(page-delete|page-move-up|page-move-down|append-pdf)$/.test(action || "")) return;
      if (control.dataset.qpdfPageOpBound === "1") return;
      control.dataset.qpdfPageOpBound = "1";
      control.addEventListener("click", (event) => {
        event.preventDefault();
        runPageOperation(action);
      });
    });
  }

  const api = { deleteCurrentPage, moveCurrentPage, appendPdf, runPageOperation, bindPageOperationControls };
  window.__qpdfPageOps = api;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindPageOperationControls, { once: true });
  } else {
    bindPageOperationControls();
  }
})();
