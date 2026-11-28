import { createRequire } from 'node:module';
import { writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const J = require('../../dist/editor/images/jbig2-decoder.js');

// Build a distinctive test bitmap (0/1 rows).
const W=40, H=24;
const bm = J.newBitmap(W, H, 0);
for (let y=0;y<H;y++) for (let x=0;x<W;x++) {
  bm[y][x] = ((x*x + y*3) % 5 === 0 || (x===y) || (x+y===W-1) || (y%7===0 && x>3 && x<W-3)) ? 1 : 0;
}
function eqBitmaps(a,b){ if(a.length!==b.length) return false; for(let y=0;y<a.length;y++){ if(a[y].length!==b[y].length) return false; for(let x=0;x<a[y].length;x++) if(a[y][x]!==b[y][x]) return false; } return true; }
function unpack(packed, w, h){ const rb=(w+7)>>3; const out=J.newBitmap(w,h,0); for(let y=0;y<h;y++) for(let x=0;x<w;x++) out[y][x]=(packed[y*rb+(x>>3)]>>(7-(x&7)))&1; return out; }

for (const template of [0,1,2,3]) {
  const file = J.encodeGenericJbig2(bm, template);
  // (1) our decoder round-trip
  const dec = new J.Jbig2Image();
  const packed = dec.parse(file);
  const mine = unpack(packed, dec.width, dec.height);
  const rt = (dec.width===W && dec.height===H && eqBitmaps(mine, bm));
  // (2) jbig2dec reference
  writeFileSync('/tmp/gen.jbig2', Buffer.from(file));
  let refOk='n/a';
  try {
    execSync('jbig2dec -o /tmp/gen.pbm /tmp/gen.jbig2 2>/dev/null');
    const pbm = readFileSync('/tmp/gen.pbm');
    // parse PBM (P4 binary). header: "P4\n<w> <h>\n"
    let p=0; const rl=()=>{ let s=''; while(pbm[p]!==0x0a){ s+=String.fromCharCode(pbm[p++]); } p++; return s; };
    const magic=rl(); const dims=rl().split(/\s+/).map(Number); p= pbm.indexOf(0x0a, pbm.indexOf(0x0a, pbm.indexOf(0x0a)+1)+1); // crude
    // simpler: recompute header length
    let hp=0; function line(){ let s=''; while(pbm[hp]!==0x0a) s+=String.fromCharCode(pbm[hp++]); hp++; return s; }
    const m2=line(); const d2=line().split(/\s+/).map(Number); const rw=d2[0], rh=d2[1]; const dataOff=hp;
    const rb=(rw+7)>>3; const ref=J.newBitmap(rw,rh,0);
    for(let y=0;y<rh;y++) for(let x=0;x<rw;x++) ref[y][x]=(pbm[dataOff+y*rb+(x>>3)]>>(7-(x&7)))&1;
    refOk = (rw===W && rh===H && eqBitmaps(ref, bm)) ? 'MATCH' : ('MISMATCH '+rw+'x'+rh);
  } catch(e){ refOk='jbig2dec err: '+e.message.slice(0,40); }
  console.log(`template ${template}: our round-trip ${rt?'OK':'FAIL'} (${dec.width}x${dec.height}) | jbig2dec ${refOk}`);
}
