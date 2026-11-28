import http from 'node:http'; import path from 'node:path'; import fs from 'node:fs';
import { fileURLToPath } from 'node:url'; import puppeteer from 'puppeteer';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pdfPath = process.argv[2]; const targets=[1200,1500,300];
function ct(f){return ({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.wasm':'application/wasm','.ttf':'font/ttf','.woff2':'font/woff2'})[path.extname(f).toLowerCase()]||'application/octet-stream';}
const server=http.createServer((req,res)=>{const u=new URL(req.url,'http://127.0.0.1');const rel=decodeURIComponent(u.pathname==='/'?'/debug.html':u.pathname).replace(/^[/\\]+/,'');const file=path.resolve(repoRoot,rel);if(!file.startsWith(repoRoot+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end('NF');return;}res.writeHead(200,{'Content-Type':ct(file),'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await puppeteer.launch({headless:'new',protocolTimeout:600000,args:['--no-sandbox','--disable-setuid-sandbox']});
try{
 const page=await browser.newPage(); await page.setViewport({width:1400,height:1000});
 await page.goto(`http://127.0.0.1:${server.address().port}/debug.html`,{waitUntil:'domcontentloaded',timeout:180000});
 await page.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:180000});
 const cdp=await page.createCDPSession();
 await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval',{interval:500});
 await (await page.$('#file')).uploadFile(pdfPath);
 await page.waitForFunction(()=>(window.__pdfGetPageCount?window.__pdfGetPageCount():0)>0,{timeout:600000,polling:2000});
 await new Promise(r=>setTimeout(r,6000)); // let load-time work settle
 for(const p of targets){
  await cdp.send('Profiler.start');
  const tj=Date.now();
  await page.evaluate((n)=>window.__pdfGoToPageNumber(n),p);
  await page.waitForFunction((n)=>{const el=document.querySelector(`.pdf-page[data-page-index="${n-1}"]`);return el&&el.querySelector('canvas.pdf-main-canvas')&&el.querySelector('canvas.pdf-main-canvas').width>1;},{timeout:120000},p).catch(()=>{});
  const ms=Date.now()-tj;
  const {profile}=await cdp.send('Profiler.stop');
  const byFn=new Map(); let tot=0;
  for(const n of profile.nodes){ if(!n.hitCount) continue; tot+=n.hitCount;
    const cf=n.callFrame; const key=`${cf.functionName||'(anon)'} @ ${(cf.url||'').split('/').slice(-1)[0].split('?')[0]}:${cf.lineNumber+1}`;
    byFn.set(key,(byFn.get(key)||0)+n.hitCount); }
  console.log(`\n=== cold render p${p}: ${ms}ms (${tot} samples) ===`);
  [...byFn.entries()].sort((a,b)=>b[1]-a[1]).slice(0,14).forEach(([k,v])=>console.log(`${String(Math.round(v/tot*100)).padStart(3)}%  ${k}`));
 }
}finally{await browser.close();server.close();}
