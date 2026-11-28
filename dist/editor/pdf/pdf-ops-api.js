/**
 * qpdf-structure.js — thin delegator to the pure-JS pdf-page-ops.js.
 *
 * The qpdf WebAssembly module has been fully replaced by dist/editor/pdf/
 * pdf-page-ops.js (merge, split, page count, page order, encrypt, decrypt,
 * repair — all written directly against ISO 32000, crypto via a compact
 * built-in AES/RC4/MD5 + WebCrypto SHA). This file preserves the historical
 * window.__qpdfStructure API surface so existing callers keep working.
 */
(function () {
  "use strict";

  function ops() {
    var o = (typeof window !== "undefined" && window.__pdfPageOps) ||
            (typeof globalThis !== "undefined" && globalThis.__pdfPageOps);
    if (!o) throw new Error("pdf-page-ops.js not loaded");
    return o;
  }
  function toBytes(d) { return d instanceof Uint8Array ? d : new Uint8Array(d || 0); }
  var worker = null;
  var workerFailed = false;
  var nextWorkerId = 1;
  var pendingWorkerCalls = new Map();
  var workerReadyPromise = null;

  function getWorker() {
    if (worker || workerFailed || typeof Worker === "undefined") return worker;
    try {
      worker = new Worker("./dist/editor/pdf/pdf-page-ops-worker.js?v=20260906-stream-serializer-5");
      worker.onmessage = function (event) {
        var msg = event.data || {};
        var pending = pendingWorkerCalls.get(msg.id);
        if (!pending) return;
        pendingWorkerCalls.delete(msg.id);
        if (msg.ok) pending.resolve(msg.value);
        else {
          var operationError = new Error(msg.error || "PDF worker operation failed");
          operationError.pdfWorkerOperationError = true;
          pending.reject(operationError);
        }
      };
      worker.onerror = function () {
        workerFailed = true;
        var error = new Error("PDF operations worker failed to load");
        pendingWorkerCalls.forEach(function (pending) { pending.reject(error); });
        pendingWorkerCalls.clear();
        try { worker.terminate(); } catch (_) {}
        worker = null;
      };
    } catch (_) {
      workerFailed = true;
      worker = null;
    }
    return worker;
  }

  function copyBytesForWorker(value, transfers) {
    var copy = toBytes(value).slice();
    transfers.push(copy.buffer);
    return copy;
  }

  function runInWorker(operation, args, transfers, fallback) {
    var target = getWorker();
    if (!target) return fallback();
    var id = nextWorkerId++;
    return new Promise(function (resolve, reject) {
      pendingWorkerCalls.set(id, { resolve: resolve, reject: reject });
      try {
        target.postMessage({ id: id, operation: operation, args: args }, transfers || []);
      } catch (error) {
        pendingWorkerCalls.delete(id);
        reject(error);
      }
    }).catch(function (error) {
      if (error && error.pdfWorkerOperationError) throw error;
      // CSP/file:// environments may disallow workers. Preserve functionality
      // with the original in-thread implementation as a compatibility fallback.
      workerFailed = true;
      return fallback();
    });
  }

  // loadModule is a legacy no-op (no wasm to initialize) kept for callers that
  // may still await it.
  function loadModule() { return Promise.resolve(null); }

  function getPageCount(b) {
    var bytes = toBytes(b), transfers = [];
    var copied = copyBytesForWorker(bytes, transfers);
    return runInWorker("getPageCount", [copied], transfers, function () { return ops().getPageCount(bytes); });
  }
  function isEncrypted(b) {
    var bytes = toBytes(b), transfers = [];
    var copied = copyBytesForWorker(bytes, transfers);
    return runInWorker("isEncrypted", [copied], transfers, function () { return ops().isEncrypted(bytes); });
  }
  function mergePdfs(a, b, consumeInputs) {
    var left = toBytes(a), right = toBytes(b), transfers = [];
    // Merge-tree callers can surrender inputs after each pair. Transferring exact
    // backing buffers avoids two file-sized copies per operation; regular callers
    // retain the historical non-consuming behaviour.
    function inputForWorker(value) {
      if (consumeInputs && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength) {
        transfers.push(value.buffer);
        return value;
      }
      return copyBytesForWorker(value, transfers);
    }
    var args = [inputForWorker(left), inputForWorker(right)];
    return runInWorker("mergePdfs", args, transfers, function () { return ops().mergePdfs(left, right); });
  }
  function mergePdfsToFile(a, b, handle) {
    var left = toBytes(a), right = toBytes(b), transfers = [];
    function consumingInput(value) {
      if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength) {
        transfers.push(value.buffer);
        return value;
      }
      return copyBytesForWorker(value, transfers);
    }
    var args = [consumingInput(left), consumingInput(right), handle];
    return runInWorker("mergePdfsToFile", args, transfers, async function () {
      return ops().mergePdfsToFile(left, right, handle);
    });
  }
  function buildCustomPdf(sources, plan) {
    var pdfs = (Array.isArray(sources) ? sources : []).map(toBytes);
    var safePlan = Array.isArray(plan) ? plan : [];
    var transfers = [];
    var copies = pdfs.map(function (pdf) { return copyBytesForWorker(pdf, transfers); });
    return runInWorker("buildCustomPdf", [copies, safePlan], transfers, function () {
      return ops().buildCustomPdf(pdfs, safePlan);
    });
  }
  function encryptPdf(b, userPw, ownerPw) { return ops().encryptPdf(toBytes(b), userPw || "", ownerPw || userPw || ""); }
  function decryptPdf(b, password) { return ops().decryptPdf(toBytes(b), password || ""); }
  function repairPdf(b) {
    var bytes = toBytes(b), transfers = [], copy = copyBytesForWorker(bytes, transfers);
    return runInWorker("repairPdf", [copy], transfers, function () { return ops().repairPdf(bytes); });
  }
  function parseStructure(b) {
    var bytes = toBytes(b), transfers = [], copy = copyBytesForWorker(bytes, transfers);
    return runInWorker("parseStructure", [copy], transfers, function () { return ops().parseStructure(bytes); });
  }
  function parsePageOrder(b) {
    // Initial open needs the xref index immediately. For very large xref tables,
    // copying the input into a worker and transferring the compact index back is
    // substantially slower than the native JS parser itself (~100 ms).
    return ops().parsePageOrder(toBytes(b));
  }

  var api = {
    loadModule, parseStructure, parsePageOrder, isEncrypted, getPageCount, mergePdfs, mergePdfsToFile,
    buildCustomPdf, decryptPdf, encryptPdf, repairPdf
  };
  if (typeof window !== "undefined") window.__qpdfStructure = api;
  if (typeof globalThis !== "undefined") globalThis.__qpdfStructure = api;
  // Start the native page-structure worker while the shell is idle. Its parser
  // source is sizeable; compiling it only after a user chooses a PDF adds more
  // than a second to first-open even though the actual parse takes ~100 ms.
  if (typeof window !== "undefined" && typeof Worker !== "undefined") {
    workerReadyPromise = runInWorker("ping", [], [], function () { return Promise.resolve(true); });
    window.__pdfNativeParserReady = workerReadyPromise;
  }
})();
