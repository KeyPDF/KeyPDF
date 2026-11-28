import { createRequire } from 'node:module';
import { writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const J = require('../../dist/editor/images/jbig2-decoder.js');

function unpack(packed,w,h){ const rb=(w+7)>>3; const o=J.newBitmap(w,h,0); for(let y=0;y<h;y++)for(let x=0;x<w;x++) o[y][x]=(packed[y*rb+(x>>3)]>>(7-(x&7)))&1; return o; }
function eq(a,b){ if(a.length!==b.length)return false; for(let y=0;y<a.length;y++){ if(a[y].length!==b[y].length)return false; for(let x=0;x<a[y].length;x++) if(a[y][x]!==b[y][x]) return false;} return true; }
function show(bm){ for(let y=0;y<bm.length;y++) console.log(Array.from(bm[y]).join('').replace(/0/g,'.').replace(/1/g,'#')); }

let allPass = true;

// 4 patterns (indices 0..3), each 4x4, with distinct fill densities.
function pat(rows){ const h=rows.length,w=rows[0].length; const b=J.newBitmap(w,h,0); for(let y=0;y<h;y++)for(let x=0;x<w;x++) b[y][x]=rows[y][x]==='#'?1:0; return b; }
const patterns=[
  pat(['....','....','....','....']),  // 0: empty
  pat(['#...','....','..#.','....']),  // 1: light
  pat(['#.#.','.#.#','#.#.','.#.#']),  // 2: checker
  pat(['####','####','####','####']),  // 3: full
];
// 3x3 grid of gray values 0..3
const grayImg=[
  [0,1,2],
  [3,2,1],
  [1,0,3],
];
const patW=4, patH=4;
const hgw=3, hgh=3;
const pageW=hgw*patW, pageH=hgh*patH;  // 12x12, non-overlapping tiling

// Reference: tile pattern grayImg[m][n] at (n*patW, m*patH).
const ref=J.newBitmap(pageW,pageH,0);
for(let m=0;m<hgh;m++)for(let n=0;n<hgw;n++){ const pt=patterns[grayImg[m][n]]; for(let y=0;y<patH;y++)for(let x=0;x<patW;x++) if(pt[y][x]) ref[m*patH+y][n*patW+x]=1; }

const file=J.encodeHalftoneJbig2(patterns, grayImg, pageW, pageH);
writeFileSync('/tmp/ht.jbig2', Buffer.from(file));

const dec=new J.Jbig2Image(); const packed=dec.parse(file); const mine=unpack(packed,dec.width,dec.height);
const rt = dec.width===pageW && dec.height===pageH && eq(mine,ref) && !dec._incomplete;
console.log('pattern-dict+halftone our round-trip:', rt?'OK':'FAIL', `(${dec.width}x${dec.height}) incomplete=${!!dec._incomplete}`);
if(!rt){ allPass=false; console.log('--- ours ---'); show(mine); console.log('--- ref ---'); show(ref); }

let ref2='n/a';
try {
  execSync('jbig2dec -o /tmp/ht.pbm /tmp/ht.jbig2 2>/tmp/ht.err');
  const pbm=readFileSync('/tmp/ht.pbm'); let hp=0; const line=()=>{let s='';while(pbm[hp]!==0x0a)s+=String.fromCharCode(pbm[hp++]);hp++;return s;};
  line(); const d=line().split(/\s+/).map(Number); const rw=d[0],rh=d[1],off=hp,rb=(rw+7)>>3;
  const jd=J.newBitmap(rw,rh,0); for(let y=0;y<rh;y++)for(let x=0;x<rw;x++) jd[y][x]=(pbm[off+y*rb+(x>>3)]>>(7-(x&7)))&1;
  ref2 = (rw===pageW&&rh===pageH&&eq(jd,ref))?'MATCH':('MISMATCH '+rw+'x'+rh);
  if(ref2!=='MATCH'){ console.log('--- jbig2dec ---'); show(jd); }
} catch(e){ ref2='jbig2dec err: '+e.message.slice(0,80)+' :: '+(()=>{try{return readFileSync('/tmp/ht.err','utf8').slice(0,200)}catch{return''}})(); }
console.log('pattern-dict+halftone vs jbig2dec:', ref2);
if(ref2!=='MATCH') allPass=false;

// ── Part 2: non-square patterns + more gray levels — verify our decode is
//    byte-identical to jbig2dec (the authoritative reference). We don't hand-
//    compute the sheared grid placement here; jbig2dec is the oracle. ──────────
{
  const P=[
    pat(['......','......','......']),                 // 0 empty 6x3
    pat(['#.....','..#...','....#.']),                 // 1
    pat(['#.#.#.','.#.#.#','#.#.#.']),                 // 2
    pat(['######','######','######']),                 // 3
    pat(['#....#','.####.','#....#']),                 // 4
  ];
  const gray=[[0,1,4,2],[3,4,1,0],[2,3,0,1],[4,1,2,3]];
  const gw=4, gh=4;
  const pageW=48, pageH=48;
  const file=J.encodeHalftoneJbig2(P, gray, pageW, pageH);
  writeFileSync('/tmp/ht2.jbig2', Buffer.from(file));
  const dec=new J.Jbig2Image(); const packed=dec.parse(file); const mine=unpack(packed,dec.width,dec.height);
  const okDim = dec.width===pageW && dec.height===pageH && !dec._incomplete;
  let ref2='n/a';
  try {
    execSync('jbig2dec -o /tmp/ht2.pbm /tmp/ht2.jbig2 2>/tmp/ht2.err');
    const pbm=readFileSync('/tmp/ht2.pbm'); let hp=0; const line=()=>{let s='';while(pbm[hp]!==0x0a)s+=String.fromCharCode(pbm[hp++]);hp++;return s;};
    line(); const d=line().split(/\s+/).map(Number); const rw=d[0],rh=d[1],off=hp,rb=(rw+7)>>3;
    const jd=J.newBitmap(rw,rh,0); for(let y=0;y<rh;y++)for(let x=0;x<rw;x++) jd[y][x]=(pbm[off+y*rb+(x>>3)]>>(7-(x&7)))&1;
    ref2 = (rw===pageW&&rh===pageH&&eq(jd,mine))?'MATCH':('MISMATCH '+rw+'x'+rh);
    if(ref2!=='MATCH'){ console.log('--- ours ---'); show(mine); console.log('--- jbig2dec ---'); show(jd); }
  } catch(e){ ref2='jbig2dec err: '+e.message.slice(0,80); }
  console.log('non-square halftone vs jbig2dec:', okDim ? ref2 : 'DIM FAIL');
  if(ref2!=='MATCH'||!okDim) allPass=false;
}

console.log(allPass ? '\nHALFTONE ALL OK ✓' : '\nHALFTONE FAIL ✗');
process.exit(allPass?0:1);
