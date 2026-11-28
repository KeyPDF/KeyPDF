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
   window.__caught=[]; // keep the 6 largest inputs
   api.decodeFlate=(bytes,h)=>{
     if(bytes&&bytes.length>2048){ window.__caught.push(bytes.slice()); window.__caught.sort((a,b)=>b.length-a.length); window.__caught=window.__caught.slice(0,6); }
     return orig(bytes,h);
   };
 });
 await (await page.$('#file')).uploadFile(pdfPath);
 await page.waitForFunction(()=>(window.__pdfGetPageCount?window.__pdfGetPageCount():0)>0,{timeout:600000,polling:2000});
 await new Promise(r=>setTimeout(r,5000));
 const res=await page.evaluate(async()=>{
   const api=globalThis.__pdfWasm; const ff=window.fflate;
   const bench=async(name,fn,input,iters)=>{ let out=null; const t0=performance.now();
     for(let i=0;i<iters;i++) out=await fn(input);
     return {name, ms:(performance.now()-t0)/iters, outLen:out?out.length:0}; };
   const dsInflate=async(input)=>{ // try raw deflate then zlib
     for(const fmt of ['deflate','deflate-raw']){
       try{ const ds=new DecompressionStream(fmt);
         const w=ds.writable.getWriter(); w.write(input); w.close();
         const chunks=[]; const r=ds.readable.getReader();
         for(;;){const {done,value}=await r.read(); if(done)break; chunks.push(value);}
         let n=0; chunks.forEach(c=>n+=c.length); const out=new Uint8Array(n); let o=0; chunks.forEach(c=>{out.set(c,o);o+=c.length;});
         if(out.length) return out;
       }catch(_){}}
     return null; };
   const results=[];
   for(const input of window.__caught.slice(0,4)){
     const row={inKB:Math.round(input.length/1024), runs:[]};
     row.runs.push(await bench('wasm',(b)=>api.decodeFlate(b,false),input,3));
     if(ff&&ff.unzlibSync) row.runs.push(await bench('fflate',(b)=>{try{return ff.unzlibSync(b);}catch(_){return ff.inflateSync(b);}},input,3));
     row.runs.push(await bench('DecompressionStream',dsInflate,input,3));
     results.push(row);
   }
   return results;
 });
 for(const r of res){
   console.log(`\ninput ${r.inKB}KB:`);
   r.runs.forEach(x=>console.log(`  ${x.name.padEnd(20)} ${x.ms.toFixed(1)}ms  out=${(x.outLen/1048576).toFixed(2)}MB  ${x.outLen? (x.outLen/1048576/(x.ms/1000)).toFixed(0)+'MB/s':'FAILED'}`));
 }
}finally{await browser.close();server.close();}
