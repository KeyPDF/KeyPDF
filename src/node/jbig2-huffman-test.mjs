import { createRequire } from 'node:module';
import { writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
const require = createRequire(import.meta.url);
// The decoder references globalThis.CCITTFaxDecoder for MMR; not needed here but
// harmless to leave undefined (Huffman symbol dict uses uncompressed bitmaps).
const J = require('../../dist/editor/images/jbig2-decoder.js');

function glyph(rows){ const h=rows.length,w=rows[0].length; const b=J.newBitmap(w,h,0); for(let y=0;y<h;y++)for(let x=0;x<w;x++) b[y][x]=rows[y][x]==='#'?1:0; return b; }
function unpack(packed,w,h){ const rb=(w+7)>>3; const o=J.newBitmap(w,h,0); for(let y=0;y<h;y++)for(let x=0;x<w;x++) o[y][x]=(packed[y*rb+(x>>3)]>>(7-(x&7)))&1; return o; }
function eq(a,b){ if(a.length!==b.length)return false; for(let y=0;y<a.length;y++){ if(a[y].length!==b[y].length)return false; for(let x=0;x<a[y].length;x++) if(a[y][x]!==b[y][x]) return false;} return true; }
function show(bm){ for(let y=0;y<bm.length;y++) console.log(Array.from(bm[y]).join('').replace(/0/g,'.').replace(/1/g,'#')); }

let allPass = true;

// ── Part A: standard-table sanity check (T.88 Annex B canonical prefix codes) ──
{
  const b1 = J.stdHuffTable(1).lines.filter(l=>l.prefLen>0).map(l=>l.code.toString(2).padStart(l.prefLen,'0'));
  const okB1 = JSON.stringify(b1) === JSON.stringify(['0','10','110','111']);
  const b14 = J.stdHuffTable(14).lines.map(l=>[l.rangeLow, l.code.toString(2).padStart(l.prefLen,'0')]);
  // value 0 → '0', -2 → '100', -1 → '101', 1 → '110', 2 → '111'
  const map = Object.fromEntries(b14.map(([v,c])=>[v,c]));
  const okB14 = map[0]==='0' && map[-2]==='100' && map[-1]==='101' && map[1]==='110' && map[2]==='111';
  console.log('std table B.1 prefix codes:', okB1?'OK':'FAIL', b1.join(','));
  console.log('std table B.14 prefix codes:', okB14?'OK':'FAIL');
  if(!okB1||!okB14) allPass=false;
}

// ── Part B: Huffman symbol dict + Huffman text region round-trip + jbig2dec ──
{
  const T = glyph(['#######','###.###','...#...','...#...','...#...','...#...','...#...','...#...','...#...']);
  const L = glyph(['#....','#....','#....','#....','#....','#....','#....','#####']);   // 8 tall
  const O = glyph(['.###.','#...#','#...#','#...#','#...#','#...#','.###.']);          // 7 tall
  const symbols=[T,L,O];
  const placements=[{id:0,s:2},{id:1,s:12},{id:2,s:20},{id:0,s:30}];
  const pageW=48,pageH=14;

  const ref=J.newBitmap(pageW,pageH,0);
  for(const p of placements){ const sym=symbols[p.id]; for(let y=0;y<sym.length;y++)for(let x=0;x<sym[0].length;x++) if(sym[y][x]) ref[y][p.s+x]=1; }

  const file=J.encodeHuffmanSymbolTextJbig2(symbols, placements, pageW, pageH);
  writeFileSync('/tmp/huff.jbig2', Buffer.from(file));

  const dec=new J.Jbig2Image(); const packed=dec.parse(file); const mine=unpack(packed,dec.width,dec.height);
  const rt = dec.width===pageW && dec.height===pageH && eq(mine,ref) && !dec._incomplete;
  console.log('huffman symdict+text our round-trip:', rt?'OK':'FAIL', `(${dec.width}x${dec.height}) incomplete=${!!dec._incomplete}`);
  if(!rt){ allPass=false; console.log('--- ours ---'); show(mine); console.log('--- ref ---'); show(ref); }

  let ref2='n/a';
  try {
    execSync('jbig2dec -o /tmp/huff.pbm /tmp/huff.jbig2 2>/tmp/huff.err');
    const pbm=readFileSync('/tmp/huff.pbm'); let hp=0; const line=()=>{let s='';while(pbm[hp]!==0x0a)s+=String.fromCharCode(pbm[hp++]);hp++;return s;};
    line(); const d=line().split(/\s+/).map(Number); const rw=d[0],rh=d[1],off=hp,rb=(rw+7)>>3;
    const jd=J.newBitmap(rw,rh,0); for(let y=0;y<rh;y++)for(let x=0;x<rw;x++) jd[y][x]=(pbm[off+y*rb+(x>>3)]>>(7-(x&7)))&1;
    ref2 = (rw===pageW&&rh===pageH&&eq(jd,ref))?'MATCH':('MISMATCH '+rw+'x'+rh);
    if(ref2!=='MATCH'){ console.log('--- jbig2dec ---'); show(jd); }
  } catch(e){ ref2='jbig2dec err: '+e.message.slice(0,80)+' :: '+(()=>{try{return readFileSync('/tmp/huff.err','utf8').slice(0,200)}catch{return''}})(); }
  console.log('huffman symdict+text vs jbig2dec:', ref2);
  if(ref2!=='MATCH') allPass=false;
}

// ── Part C: custom Huffman table (type 53) parse round-trip ──────────────────
//    Build a custom table covering values 0..7 (3 single-value ranges of len 0
//    at low, then a wider one), encode its segment data, parse it back, and
//    verify decode of a known bit stream reproduces the values. (jbig2dec has no
//    CLI to dump a bare table segment, so this sub-feature is verified by our
//    own encode↔decode round-trip, which exercises the exact §B.2 wire layout.)
{
  // Table over [0,8): value 0 (len0), 1 (len0), 2 (len0), 3 (len0),
  //   then a range [4,8) with rangeLen=2. prefLens chosen distinct.
  const htlow=0, hthigh=8, htps=4, htrs=4;
  const rangeLines=[
    {prefLen:2, rangeLen:0}, // val 0
    {prefLen:2, rangeLen:0}, // val 1
    {prefLen:3, rangeLen:0}, // val 2
    {prefLen:4, rangeLen:0}, // val 3
    {prefLen:4, rangeLen:2}, // vals 4..7
  ];
  const lowerPref=6, upperPref=6, oobPref=5;
  const segData = J.encodeCustomHuffTable(htlow, hthigh, htps, htrs, rangeLines, lowerPref, upperPref, oobPref);
  const bytes = Uint8Array.from(segData);
  const table = J.parseCustomHuffTable(bytes, 0, bytes.length);
  // Encode a sequence of values with the table, then decode it back.
  const seq = [0,1,2,3,5,7,4,null,-1,100];   // includes OOB, lower(-1), upper(100)
  const bw = new J.BitWriter();
  for(const v of seq) J.huffEncode(bw, table, v);
  const enc = Uint8Array.from(bw.finish());
  const br = new J.BitReader(enc, 0, enc.length);
  const got = seq.map(()=>table.decode(br));
  const okCustom = JSON.stringify(got)===JSON.stringify(seq);
  console.log('custom Huffman table (type 53) round-trip:', okCustom?'OK':'FAIL', okCustom?'':JSON.stringify({want:seq,got}));
  if(!okCustom) allPass=false;
}

// ── Part D: custom Huffman table (type 53) IN a symbol dict, end-to-end vs
//    jbig2dec. The DW selector is set to "custom" and a type-53 segment supplies
//    the table. This is the strongest verification of type-53 handling. ────────
{
  const T = glyph(['#######','###.###','...#...','...#...','...#...','...#...','...#...']);
  const L = glyph(['#....','#....','#....','#....','#....','#####']);
  const symbols=[T,L];
  const placements=[{id:0,s:2},{id:1,s:12},{id:0,s:20}];
  const pageW=32,pageH=10;
  const ref=J.newBitmap(pageW,pageH,0);
  for(const p of placements){ const sym=symbols[p.id]; for(let y=0;y<sym.length;y++)for(let x=0;x<sym[0].length;x++) if(sym[y][x]) ref[y][p.s+x]=1; }

  const file=J.encodeHuffmanSymbolTextJbig2(symbols, placements, pageW, pageH, {customDW:true});
  writeFileSync('/tmp/huffct.jbig2', Buffer.from(file));
  const dec=new J.Jbig2Image(); const packed=dec.parse(file); const mine=unpack(packed,dec.width,dec.height);
  const rt = dec.width===pageW && dec.height===pageH && eq(mine,ref) && !dec._incomplete;
  console.log('custom-table symdict our round-trip:', rt?'OK':'FAIL', `incomplete=${!!dec._incomplete}`);
  if(!rt){ allPass=false; console.log('--- ours ---'); show(mine); console.log('--- ref ---'); show(ref); }
  let ref2='n/a';
  try {
    execSync('jbig2dec -o /tmp/huffct.pbm /tmp/huffct.jbig2 2>/tmp/huffct.err');
    const pbm=readFileSync('/tmp/huffct.pbm'); let hp=0; const line=()=>{let s='';while(pbm[hp]!==0x0a)s+=String.fromCharCode(pbm[hp++]);hp++;return s;};
    line(); const d=line().split(/\s+/).map(Number); const rw=d[0],rh=d[1],off=hp,rb=(rw+7)>>3;
    const jd=J.newBitmap(rw,rh,0); for(let y=0;y<rh;y++)for(let x=0;x<rw;x++) jd[y][x]=(pbm[off+y*rb+(x>>3)]>>(7-(x&7)))&1;
    ref2 = (rw===pageW&&rh===pageH&&eq(jd,ref))?'MATCH':('MISMATCH '+rw+'x'+rh);
    if(ref2!=='MATCH'){ console.log('--- jbig2dec ---'); show(jd); }
  } catch(e){ ref2='jbig2dec err: '+(()=>{try{return readFileSync('/tmp/huffct.err','utf8').slice(0,200)}catch{return e.message.slice(0,80)}})(); }
  console.log('custom-table symdict vs jbig2dec:', ref2);
  if(ref2!=='MATCH') allPass=false;
}

console.log(allPass ? '\nHUFFMAN ALL OK ✓' : '\nHUFFMAN FAIL ✗');
process.exit(allPass?0:1);
