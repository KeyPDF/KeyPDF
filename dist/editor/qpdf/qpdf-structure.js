"use strict";

(function () {
  let modulePromise = null;

  function getBaseUrl() {
    const scripts = typeof document !== "undefined" ? document.getElementsByTagName("script") : [];
    for (let i = scripts.length - 1; i >= 0; i--) {
      const src = scripts[i] && scripts[i].src;
      if (src && /\/qpdf-structure\.js(?:[?#].*)?$/.test(src)) {
        return src.replace(/qpdf-structure\.js(?:[?#].*)?$/, "");
      }
    }
    return "./dist/editor/qpdf/";
  }

  async function loadModule() {
    if (modulePromise) {
      return modulePromise;
    }
    modulePromise = (async () => {
      if (typeof createQPDFModule !== "function") {
        throw new Error("qpdf-merger.js did not define createQPDFModule");
      }
      const baseUrl = getBaseUrl();
      return createQPDFModule({
        locateFile(path) {
          if (path === "qpdf-merger.wasm") {
            return baseUrl + path;
          }
          return path;
        }
      });
    })();
    return modulePromise;
  }

  function readOutput(Module, outputPtrPtr, outputSizePtr) {
    const outputDataPtr = Module.getValue(outputPtrPtr, "*");
    const outputSize = Module.getValue(outputSizePtr, "i32");
    const out = new Uint8Array(outputSize);
    if (outputSize > 0) {
      out.set(Module.HEAPU8.subarray(outputDataPtr, outputDataPtr + outputSize));
      Module._free(outputDataPtr);
    }
    return out;
  }

  function allocCString(Module, text) {
    const value = String(text || "");
    const len = Module.lengthBytesUTF8(value) + 1;
    const ptr = Module._malloc(len);
    Module.stringToUTF8(value, ptr, len);
    return ptr;
  }

  async function parseStructure(pdfData) {
    const Module = await loadModule();
    const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData || 0);
    const pdfPtr = Module._malloc(bytes.length || 1);
    const outputPtrPtr = Module._malloc(4);
    const outputSizePtr = Module._malloc(4);
    try {
      Module.HEAPU8.set(bytes, pdfPtr);
      const fn = Module.cwrap("get_pdf_structure_json", "number", ["number", "number", "number", "number"]);
      const result = fn(pdfPtr, bytes.length, outputPtrPtr, outputSizePtr);
      if (result !== 0) {
        const errors = {
          "-1": "invalid input",
          "-2": "qpdf could not read the PDF",
          "-3": "qpdf could not write structure JSON",
          "-4": "out of memory",
          "-5": "qpdf could not read ordered page list"
        };
        throw new Error(errors[String(result)] || `qpdf structure parse failed: ${result}`);
      }
      const jsonBytes = readOutput(Module, outputPtrPtr, outputSizePtr);
      const jsonText = new TextDecoder("utf-8").decode(jsonBytes);
      return JSON.parse(jsonText);
    } finally {
      Module._free(pdfPtr);
      Module._free(outputPtrPtr);
      Module._free(outputSizePtr);
    }
  }

  async function parsePageOrder(pdfData) {
    const Module = await loadModule();
    const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData || 0);
    const pdfPtr = Module._malloc(bytes.length || 1);
    const outputPtrPtr = Module._malloc(4);
    const outputSizePtr = Module._malloc(4);
    try {
      Module.HEAPU8.set(bytes, pdfPtr);
      const fn = Module.cwrap("get_pdf_page_order_json", "number", ["number", "number", "number", "number"]);
      const result = fn(pdfPtr, bytes.length, outputPtrPtr, outputSizePtr);
      if (result !== 0) {
        const errors = {
          "-1": "invalid input",
          "-2": "qpdf could not read the PDF",
          "-3": "qpdf could not read ordered page list",
          "-4": "out of memory"
        };
        throw new Error(errors[String(result)] || `qpdf page order parse failed: ${result}`);
      }
      const jsonBytes = readOutput(Module, outputPtrPtr, outputSizePtr);
      const jsonText = new TextDecoder("utf-8").decode(jsonBytes);
      return JSON.parse(jsonText);
    } finally {
      Module._free(pdfPtr);
      Module._free(outputPtrPtr);
      Module._free(outputSizePtr);
    }
  }

  async function getPageCount(pdfData) {
    const Module = await loadModule();
    const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData || 0);
    const pdfPtr = Module._malloc(bytes.length || 1);
    try {
      Module.HEAPU8.set(bytes, pdfPtr);
      const fn = Module.cwrap("get_page_count", "number", ["number", "number"]);
      const result = fn(pdfPtr, bytes.length);
      if (result < 0) {
        throw new Error(result === -1 ? "qpdf could not read the PDF" : "qpdf could not count pages");
      }
      return result;
    } finally {
      Module._free(pdfPtr);
    }
  }

  async function mergePdfs(pdfA, pdfB) {
    const Module = await loadModule();
    const a = pdfA instanceof Uint8Array ? pdfA : new Uint8Array(pdfA || 0);
    const b = pdfB instanceof Uint8Array ? pdfB : new Uint8Array(pdfB || 0);
    const aPtr = Module._malloc(a.length || 1);
    const bPtr = Module._malloc(b.length || 1);
    const outputPtrPtr = Module._malloc(4);
    const outputSizePtr = Module._malloc(4);
    try {
      Module.HEAPU8.set(a, aPtr);
      Module.HEAPU8.set(b, bPtr);
      const fn = Module.cwrap("merge_pdfs", "number", ["number", "number", "number", "number", "number", "number"]);
      const result = fn(aPtr, a.length, bPtr, b.length, outputPtrPtr, outputSizePtr);
      if (result !== 0) {
        throw new Error(`qpdf merge failed: ${result}`);
      }
      return readOutput(Module, outputPtrPtr, outputSizePtr);
    } finally {
      Module._free(aPtr);
      Module._free(bPtr);
      Module._free(outputPtrPtr);
      Module._free(outputSizePtr);
    }
  }

  async function buildCustomPdf(sources, pagePlan) {
    const Module = await loadModule();
    const pdfs = (Array.isArray(sources) ? sources : [])
      .map((src) => src instanceof Uint8Array ? src : new Uint8Array(src || 0));
    const plan = Array.isArray(pagePlan) ? pagePlan : [];
    if (!pdfs.length) throw new Error("No source PDFs supplied");

    const pdfPtrs = [];
    const ptrArray = Module._malloc(4 * pdfs.length);
    const sizeArray = Module._malloc(4 * pdfs.length);
    const pagePdfIndices = Module._malloc(4 * Math.max(1, plan.length));
    const pageNumbers = Module._malloc(4 * Math.max(1, plan.length));
    const outputPtrPtr = Module._malloc(4);
    const outputSizePtr = Module._malloc(4);

    try {
      for (let i = 0; i < pdfs.length; i++) {
        const bytes = pdfs[i];
        const ptr = Module._malloc(bytes.length || 1);
        pdfPtrs.push(ptr);
        Module.HEAPU8.set(bytes, ptr);
        Module.setValue(ptrArray + i * 4, ptr, "*");
        Module.setValue(sizeArray + i * 4, bytes.length, "i32");
      }
      for (let i = 0; i < plan.length; i++) {
        const item = plan[i] || {};
        Module.setValue(pagePdfIndices + i * 4, Number(item.pdfIndex) || 0, "i32");
        Module.setValue(pageNumbers + i * 4, Number(item.pageNumber) || 0, "i32");
      }

      const fn = Module.cwrap("build_custom_pdf", "number", [
        "number", "number", "number", "number", "number", "number", "number", "number"
      ]);
      const result = fn(
        pdfs.length,
        ptrArray,
        sizeArray,
        plan.length,
        pagePdfIndices,
        pageNumbers,
        outputPtrPtr,
        outputSizePtr
      );
      if (result !== 0) {
        const errors = {
          "-1": "invalid qpdf page operation parameters",
          "-2": "qpdf ran out of memory",
          "-3": "qpdf could not read a source PDF",
          "-4": "qpdf could not create the output PDF",
          "-5": "qpdf could not read a requested page",
          "-6": "qpdf could not add a requested page",
          "-7": "qpdf could not initialize output writing",
          "-8": "qpdf could not write the output PDF"
        };
        throw new Error(errors[String(result)] || `qpdf page operation failed: ${result}`);
      }
      return readOutput(Module, outputPtrPtr, outputSizePtr);
    } finally {
      for (const ptr of pdfPtrs) Module._free(ptr);
      Module._free(ptrArray);
      Module._free(sizeArray);
      Module._free(pagePdfIndices);
      Module._free(pageNumbers);
      Module._free(outputPtrPtr);
      Module._free(outputSizePtr);
    }
  }

  async function decryptPdf(pdfData, password = "") {
    const Module = await loadModule();
    const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData || 0);
    const pdfPtr = Module._malloc(bytes.length || 1);
    const passwordPtr = allocCString(Module, password);
    const outputPtrPtr = Module._malloc(4);
    const outputSizePtr = Module._malloc(4);
    try {
      Module.HEAPU8.set(bytes, pdfPtr);
      const fn = Module.cwrap("decrypt_pdf", "number", ["number", "number", "number", "number", "number"]);
      const result = fn(pdfPtr, bytes.length, passwordPtr, outputPtrPtr, outputSizePtr);
      if (result !== 0) {
        const errors = {
          "-1": "qpdf could not read the encrypted PDF",
          "-2": "qpdf could not decrypt the PDF; the password may be incorrect",
          "-3": "qpdf could not read decrypted output",
          "-4": "qpdf ran out of memory"
        };
        throw new Error(errors[String(result)] || `qpdf decrypt failed: ${result}`);
      }
      return readOutput(Module, outputPtrPtr, outputSizePtr);
    } finally {
      Module._free(pdfPtr);
      Module._free(passwordPtr);
      Module._free(outputPtrPtr);
      Module._free(outputSizePtr);
    }
  }

  async function encryptPdf(pdfData, userPassword = "", ownerPassword = "") {
    const Module = await loadModule();
    const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData || 0);
    const pdfPtr = Module._malloc(bytes.length || 1);
    const userPtr = allocCString(Module, userPassword);
    const ownerPtr = allocCString(Module, ownerPassword || userPassword);
    const outputPtrPtr = Module._malloc(4);
    const outputSizePtr = Module._malloc(4);
    try {
      Module.HEAPU8.set(bytes, pdfPtr);
      const fn = Module.cwrap("encrypt_pdf", "number", ["number", "number", "number", "number", "number", "number"]);
      const result = fn(pdfPtr, bytes.length, userPtr, ownerPtr, outputPtrPtr, outputSizePtr);
      if (result !== 0) {
        const errors = {
          "-1": "qpdf could not read the PDF",
          "-2": "qpdf could not encrypt the PDF",
          "-3": "qpdf could not read encrypted output",
          "-4": "qpdf ran out of memory"
        };
        throw new Error(errors[String(result)] || `qpdf encrypt failed: ${result}`);
      }
      return readOutput(Module, outputPtrPtr, outputSizePtr);
    } finally {
      Module._free(pdfPtr);
      Module._free(userPtr);
      Module._free(ownerPtr);
      Module._free(outputPtrPtr);
      Module._free(outputSizePtr);
    }
  }

  async function repairPdf(pdfData) {
    const Module = await loadModule();
    const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData || 0);
    const pdfPtr = Module._malloc(bytes.length || 1);
    const outputPtrPtr = Module._malloc(4);
    const outputSizePtr = Module._malloc(4);
    try {
      Module.HEAPU8.set(bytes, pdfPtr);
      const fn = Module.cwrap("repair_pdf", "number", ["number", "number", "number", "number"]);
      const result = fn(pdfPtr, bytes.length, outputPtrPtr, outputSizePtr);
      if (result !== 0) {
        const errors = {
          "-1": "qpdf could not read the damaged PDF",
          "-2": "qpdf could not repair the PDF",
          "-3": "qpdf could not read repaired output",
          "-4": "qpdf ran out of memory"
        };
        throw new Error(errors[String(result)] || `qpdf repair failed: ${result}`);
      }
      return readOutput(Module, outputPtrPtr, outputSizePtr);
    } finally {
      Module._free(pdfPtr);
      Module._free(outputPtrPtr);
      Module._free(outputSizePtr);
    }
  }

  const api = { loadModule, parseStructure, parsePageOrder, getPageCount, mergePdfs, buildCustomPdf, decryptPdf, encryptPdf, repairPdf };
  if (typeof window !== "undefined") {
    window.__qpdfStructure = api;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.__qpdfStructure = api;
  }
})();
