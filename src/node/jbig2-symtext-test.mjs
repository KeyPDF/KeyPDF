import { createRequire } from 'node:module';
import { writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const J = require('../../dist/editor/images/jbig2-decoder.js');

// Two symbols (a "T" glyph and an "L" glyph), 7x9, placed on a page.
function glyph(rows){ const h=rows.length,w=rows[0].length; const b=J.newBitmap(w,h,0); for(let y=0;y<h;y++)for(let x=0;x<w;x++) b[y][x]=rows[y][x]==='#'?1:0; return b; }
const T = glyph(['#######','###.###','...#...','...#...','...#...','...#...','...#...','...#...','...#...']);
const L = glyph(['#....','#....','#....','#....','#....','#....','#....','#....','#####']);
const symbols=[T,L];
// page 60x14; place T at s=2, L at s=12, T at s=22
const placements=[{id:0,s:2},{id:1,s:12},{id:0,s:22}];
const pageW=60,pageH=14;

// Reference page = compose symbols onto a blank page at (s,0) TOPLEFT.
const ref=J.newBitmap(pageW,pageH,0);
for(const p of placements){ const sym=symbols[p.id]; for(let y=0;y<sym.length;y++)for(let x=0;x<sym[0].length;x++) if(sym[y][x]) ref[y][p.s+x]=1; }

const file=J.encodeSymbolTextJbig2(symbols, placements, pageW, pageH);
function unpack(packed,w,h){ const rb=(w+7)>>3; const o=J.newBitmap(w,h,0); for(let y=0;y<h;y++)for(let x=0;x<w;x++) o[y][x]=(packed[y*rb+(x>>3)]>>(7-(x&7)))&1; return o; }
function eq(a,b){ if(a.length!==b.length)return false; for(let y=0;y<a.length;y++)for(let x=0;x<a[0].length;x++) if(a[y][x]!==b[y][x]) return false; return true; }

const dec=new J.Jbig2Image(); const packed=dec.parse(file); const mine=unpack(packed,dec.width,dec.height);
const rt = dec.width===pageW && dec.height===pageH && eq(mine,ref);
console.log('our decode round-trip:', rt?'OK':'FAIL', `(${dec.width}x${dec.height})`);

writeFileSync('/tmp/st.jbig2', Buffer.from(file));
let ref2='n/a';
try {
  execSync('jbig2dec -o /tmp/st.pbm /tmp/st.jbig2 2>/dev/null');
  const pbm=readFileSync('/tmp/st.pbm'); let hp=0; const line=()=>{let s='';while(pbm[hp]!==0x0a)s+=String.fromCharCode(pbm[hp++]);hp++;return s;};
  line(); const d=line().split(/\s+/).map(Number); const rw=d[0],rh=d[1],off=hp,rb=(rw+7)>>3;
  const jd=J.newBitmap(rw,rh,0); for(let y=0;y<rh;y++)for(let x=0;x<rw;x++) jd[y][x]=(pbm[off+y*rb+(x>>3)]>>(7-(x&7)))&1;
  ref2 = (rw===pageW&&rh===pageH&&eq(jd,ref))?'MATCH':('MISMATCH '+rw+'x'+rh);
} catch(e){ ref2='jbig2dec err: '+e.message.slice(0,60); }
console.log('jbig2dec reference:', ref2);
// show a visual of our decode
if(!rt || ref2!=='MATCH'){ console.log('--- our decode ---'); for(let y=0;y<dec.height;y++) console.log(mine[y].join('').replace(/0/g,'.').replace(/1/g,'#')); console.log('--- ref ---'); for(let y=0;y<pageH;y++) console.log(ref[y].join('').replace(/0/g,'.').replace(/1/g,'#')); }
