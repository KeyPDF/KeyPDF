import http from 'node:http'; import path from 'node:path'; import fs from 'node:fs';
import { fileURLToPath } from 'node:url'; import puppeteer from 'puppeteer';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pdfPath = process.argv[2];
function ct(f){return ({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.wasm':'application/wasm','.ttf':'font/ttf','.woff2':'font/woff2'})[path.extname(f).toLowerCase()]||'application/octet-stream';}
const server=http.createServer((req,res)=>{const u=new URL(req.url,'http://127.0.0.1');const rel=decodeURIComponent(u.pathname==='/'?'/debug.html':u.pathname).replace(/^[/\\]+/,'');const file=path.resolve(repoRoot,rel);if(!file.startsWith(repoRoot+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end('NF');return;}res.writeHead(200,{'Content-Type':ct(file),'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await puppeteer.launch({headless:'new',protocolTimeout:600000,args:['--no-sandbox','--disable-setuid-sandbox']});
try{
 const page=await browser.newPage(); await page.setViewport({width:1400,height:1000});
 await page.goto(`http://127.0.0.1:${server.address().port}/debug.html`,{waitUntil:'domcontentloaded',timeout:180000});
 await page.waitForFunction(()=>typeof window.__pdfLoadBytes==='function'&&globalThis.__pdfWasm,{timeout:180000});
 await page.evaluate(()=>{
   const api=globalThis.__pdfWasm; const orig=api.decodeFlate.bind(api);
   window.__inflStats={calls:0,bytesIn:0,bytesOut:0,byCaller:{},ms:0};
   window.__inflSeen={};
   api.decodeFlate=(bytes,h)=>{
     const t0=performance.now();
     const out=orig(bytes,h);
     const s=window.__inflStats;
     s.ms+=performance.now()-t0; s.calls++; s.bytesIn+=bytes?bytes.length:0; s.bytesOut+=out?out.length:0;
     let hsh=bytes?bytes.length+':':'0:';
     if(bytes&&bytes.length>=16){ let a=0; for(let i=0;i<16;i++) a=(a*31+bytes[i])>>>0; hsh+=a; }
     const e=(window.__inflSeen[hsh]=window.__inflSeen[hsh]||{n:0,in:bytes?bytes.length:0,out:out?out.length:0});
     e.n++;
     return out;
   };
 });
 await (await page.$('#file')).uploadFile(pdfPath);
 await page.waitForFunction(()=>(window.__pdfGetPageCount?window.__pdfGetPageCount():0)>0,{timeout:600000,polling:2000});
 await new Promise(r=>setTimeout(r,6000));
 const loadStats=await page.evaluate(()=>{const s={...window.__inflStats,byCaller:undefined};window.__inflStats.calls=0;window.__inflStats.bytesIn=0;window.__inflStats.bytesOut=0;window.__inflStats.ms=0;window.__inflStats.byCaller={};return s;});
 console.log(`LOAD phase: ${loadStats.calls} inflate calls, in=${(loadStats.bytesIn/1048576).toFixed(1)}MB out=${(loadStats.bytesOut/1048576).toFixed(1)}MB, wasm time=${loadStats.ms.toFixed(0)}ms`);
 for(const p of [1200,1500]){
  const tj=Date.now();
  await page.evaluate((n)=>window.__pdfGoToPageNumber(n),p);
  await page.waitForFunction((n)=>{const el=document.querySelector(`.pdf-page[data-page-index="${n-1}"]`);return el&&el.querySelector('canvas.pdf-main-canvas')&&el.querySelector('canvas.pdf-main-canvas').width>1;},{timeout:120000},p).catch(()=>{});
  const ms=Date.now()-tj;
  const s=await page.evaluate(()=>{const r=JSON.parse(JSON.stringify(window.__inflStats));window.__inflStats.calls=0;window.__inflStats.bytesIn=0;window.__inflStats.bytesOut=0;window.__inflStats.ms=0;window.__inflStats.byCaller={};return r;});
  console.log(`\ncold p${p}: render ${ms}ms | inflate: ${s.calls} calls, in=${(s.bytesIn/1024).toFixed(0)}KB out=${(s.bytesOut/1048576).toFixed(1)}MB, wasm ${s.ms.toFixed(0)}ms`);
  const dup=await page.evaluate(()=>{const seen=window.__inflSeen; let uniq=0,dupCalls=0,dupOut=0;
    for(const k in seen){const e=seen[k]; uniq++; if(e.n>1){dupCalls+=e.n-1; dupOut+=(e.n-1)*e.out;}}
    return {uniq,dupCalls,dupOutMB:(dupOut/1048576).toFixed(1)};});
  console.log(`   session so far: ${dup.uniq} unique streams, ${dup.dupCalls} REPEAT decodes wasting ${dup.dupOutMB}MB decompressed`);
 }
}finally{await browser.close();server.close();}
