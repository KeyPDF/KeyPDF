"use strict";

// Recompression worker for Reduce File Size: inflates one Flate stream, finds
// its smallest verified re-encoding and returns it. The logic lives in
// pdf-optimize.js (encodeBest) so the main-thread fallback is identical.
importScripts("../../../fflate.js");
try { importScripts("../../../fast-flate.js"); } catch (_) { /* plain fflate still works */ }
importScripts("./pdf-optimize.js?v=20261003-optimize-6");

self.onmessage = async function (event) {
  var job = event.data || {};
  try {
    var o = self.__pdfOptimize._worker;
    var data = job.raw;
    for (var i = 0; i < job.chain.length; i++) {
      data = o.inflate(data);
      if (job.chain[i]) data = o.unpredict(data, job.chain[i]);
    }
    var best = await o.encodeBest({ payload: data, origSize: job.raw.length, hasRest: job.hasRest, img: job.img });
    self.postMessage({ id: job.id, best: best }, best ? [best.raw.buffer] : []);
  } catch (err) {
    self.postMessage({ id: job.id, error: String((err && err.message) || err) });
  }
};
