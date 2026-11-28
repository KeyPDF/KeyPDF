(function () {
  if (typeof window === 'undefined' || window.EditSaver) return;

  class EditSaver {
    static getCurrentPageInfo() {
      const pageSel = document.getElementById('pageSel');
      const pageIndex = Math.max(0, (parseInt(pageSel && pageSel.value, 10) || 1) - 1);
      return {
        pageIndex,
        pageNumber: pageIndex + 1,
        pageKey: window.__currentPageKey || ''
      };
    }

    async saveEdits(pdfBytes) {
      if (!window.PdfSaver || typeof window.PdfSaver.saveTextEdits !== 'function') {
        throw new Error('PdfSaver.saveTextEdits is not available');
      }
      return window.PdfSaver.saveTextEdits(pdfBytes);
    }
  }

  window.EditSaver = EditSaver;
})();
