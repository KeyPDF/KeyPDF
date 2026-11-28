// patchworker.js — runs PatchMatch fills off the main thread.
import { patchMatchFill } from './patchmatch.js';

self.onmessage = (e) => {
  const { id, w, h, data, hole, exclude, seed } = e.data;
  const out = patchMatchFill(new ImageData(new Uint8ClampedArray(data), w, h), hole, exclude, { seed });
  self.postMessage({ id, data: out.data.buffer }, [out.data.buffer]);
};
