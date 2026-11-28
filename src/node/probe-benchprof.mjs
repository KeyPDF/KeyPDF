import http from 'node:http'; import path from 'node:path'; import fs from 'node:fs';
import { fileURLToPath } from 'node:url'; import puppeteer from 'puppeteer';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pdfPath = process.argv[2];
function ct(f){return ({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.wasm':'application/wasm','.ttf':'font/ttf','.woff2':'font/woff2'})[path.extname(f).toLowerCase()]||'application/octet-stream';}
const server=http.createServer((req,res)=>{const u=new URL(req.url,'http://127.0.0.1');const rel=decodeURIComponent(u.pathname==='/'?'/renderspeed/keypdf.html':u.pathname).replace(/^[/\\]+/,'');const file=path.resolve(repoRoot,rel);if(!file.startsWith(repoRoot+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end('NF');return;}res.writeHead(200,{'Content-Type':ct(file),'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await puppeteer.launch({headless:'new',protocolTimeout:600000,args:['--no-sandbox','--disable-setuid-sandbox']});
try{
 const page=await browser.newPage(); await page.setViewport({width:1400,height:1000});
 await page.goto(`http://127.0.0.1:${server.address().port}/renderspeed/keypdf.html`,{waitUntil:'domcontentloaded',timeout:60000});
 await (await page.$('#pdfFile')).uploadFile(pdfPath);
 await page.select('#renderMode','range');
 await page.evaluate(()=>{document.getElementById('startPage').value='3';document.getElementById('endPage').value='10';});
 const cdp=await page.createCDPSession();
 await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval',{interval:500});
 // wait for boot+parse+idle to pass, then profile only the timed render loop:
 await page.click('#renderButton');
 await page.waitForFunction(()=>/Rendering page/.test(document.getElementById('status').textContent),{timeout:300000});
 await cdp.send('Profiler.start');
 await page.waitForFunction(()=>document.getElementById('summary').classList.contains('visible')||document.getElementById('status').classList.contains('error'),{timeout:400000});
 const {profile}=await cdp.send('Profiler.stop');
 const avg=await page.evaluate(()=>document.getElementById('summary').innerText.match(/Average page render time: ([^\n]+)/)?.[1]||'?');
 console.log(`avg/page: ${avg}; samples=${profile.samples.length}`);
 const byFn=new Map(); let tot=0;
 for(const n of profile.nodes){ if(!n.hitCount) continue; tot+=n.hitCount;
   const cf=n.callFrame; const key=`${cf.functionName||'(anon)'} @ ${(cf.url||'').split('/').slice(-1)[0].split('?')[0]}:${cf.lineNumber+1}`;
   byFn.set(key,(byFn.get(key)||0)+n.hitCount); }
 [...byFn.entries()].sort((a,b)=>b[1]-a[1]).slice(0,22).forEach(([k,v])=>console.log(`${String(Math.round(v/tot*100)).padStart(3)}%  ${k}`));
}finally{await browser.close();server.close();}
