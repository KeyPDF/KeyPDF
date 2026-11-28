"use strict";

// Keep structural PDF parsing/writing off the browser UI thread. The pure-JS
// implementation is intentionally reusable in a worker through globalThis.
importScripts("../../../fflate.js");
try { importScripts("../../../fast-flate.js"); } catch (_) { /* plain fflate still works */ }
importScripts("./pdf-page-ops.js?v=20260906-stream-serializer-5");

self.onmessage = async function (event) {
  const message = event.data || {};
  const id = message.id;
  try {
    if (message.operation === "ping") {
      self.postMessage({ id, ok: true, value: true });
      return;
    }
    const api = self.__pdfPageOps;
    if (!api || (message.operation !== "mergePdfsToFile" && typeof api[message.operation] !== "function")) {
      throw new Error("Unknown PDF operation: " + message.operation);
    }
    if (message.operation === "mergePdfsToFile") {
      const args = message.args || [];
      const handle = args[2];
      if (!handle || typeof handle.createWritable !== "function") {
        throw new Error("Large-PDF output handle is unavailable");
      }
      const result = await api.mergePdfsToFile(args[0], args[1], handle);
      self.postMessage({ id, ok: true, value: result });
      return;
    }
    const value = await api[message.operation].apply(api, message.args || []);
    const transfers = value instanceof Uint8Array ? [value.buffer] : [];
    if (value && value.keypdf) {
      for (const field of ["xrefTypes", "xrefA", "xrefB", "pageBoxes", "pageRotations"]) {
        const typed = value.keypdf[field];
        if (typed && typed.buffer instanceof ArrayBuffer) transfers.push(typed.buffer);
      }
    }
    self.postMessage({ id, ok: true, value }, transfers);
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error && error.message ? error.message : String(error)
    });
  }
};
