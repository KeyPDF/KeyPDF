// Auto-rebuild for-host/ + for-host.zip whenever the main sources change.
// Watches dist/ and final.html; debounced so a burst of saves = one build.
import { watch } from 'node:fs';
import { spawnSync } from 'node:child_process';

let timer = null, building = false, queued = false;
function build(reason) {
  if (building) { queued = true; return; }
  building = true;
  console.log(`\n[watch-host] ${new Date().toLocaleTimeString()} rebuilding (${reason})...`);
  const r = spawnSync('node', ['src/build/make-bundles.mjs'], { stdio: 'inherit' });
  if (r.status !== 0) console.error('[watch-host] BUILD FAILED - for-host may be stale');
  building = false;
  if (queued) { queued = false; build('queued changes'); }
}
for (const p of ['dist', 'final.html']) {
  watch(p, { recursive: true }, (ev, file) => {
    clearTimeout(timer);
    timer = setTimeout(() => build(file || p), 1500);
  });
}
console.log('[watch-host] watching dist/ + final.html - Ctrl+C to stop');
build('initial');
