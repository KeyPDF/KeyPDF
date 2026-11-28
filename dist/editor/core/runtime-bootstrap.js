      const initJsFlate = () => {
        if (!window.fflate) {
          const errMsg = 'fflate fallback script failed to load - PDF decompression will not work';
          console.error(errMsg);
          // Show error to user
          const outEl = document.getElementById('out');
          if (outEl) {
            outEl.textContent = 'ERROR: ' + errMsg + '\n\nPlease reload the page or check your connection.';
            outEl.style.color = '#dc2626';
          }
          throw new Error(errMsg);
        }
        return window.fflate;
      };
      window.flateReady = (async () => {
        console.log('Using JS flate fallback while PDF WASM initializes');
        return initJsFlate();
      })();

      window.__pdfWasmConfig = window.__pdfWasmConfig || {
        wasmUrl: './dist/editor/wasm/pdf_wasm.wasm'
      };
