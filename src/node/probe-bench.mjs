import http from 'node:http'; import path from 'node:path'; import fs from 'node:fs';
import { fileURLToPath } from 'node:url'; import puppeteer from 'puppeteer';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pdfPath = process.argv[2]; const mode = process.argv[3]||'single'; const pageN = process.argv[4]||'3';
function ct(f){return ({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.wasm':'application/wasm','.ttf':'font/ttf','.woff2':'font/woff2'})[path.extname(f).toLowerCase()]||'application/octet-stream';}
const server=http.createServer((req,res)=>{const u=new URL(req.url,'http://127.0.0.1');const rel=decodeURIComponent(u.pathname==='/'?'/renderspeed/keypdf.html':u.pathname).replace(/^[/\\]+/,'');const file=path.resolve(repoRoot,rel);if(!file.startsWith(repoRoot+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end('NF');return;}res.writeHead(200,{'Content-Type':ct(file),'Cache-Control':'no-store'});fs.createReadStream(file).pipe(res);});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await puppeteer.launch({headless:'new',protocolTimeout:600000,args:['--no-sandbox','--disable-setuid-sandbox']});
try{
 const page=await browser.newPage(); await page.setViewport({width:1400,height:1000});
 page.on('pageerror',e=>console.error('[pageerror]',e.message.slice(0,140)));
 await page.goto(`http://127.0.0.1:${server.address().port}/renderspeed/keypdf.html`,{waitUntil:'domcontentloaded',timeout:60000});
 await (await page.$('#pdfFile')).uploadFile(pdfPath);
 await page.select('#renderMode', mode);
 if(mode==='single') await page.evaluate((n)=>{document.getElementById('singlePage').value=String(n);},pageN);
 if(mode==='range') await page.evaluate((n)=>{document.getElementById('startPage').value='1';document.getElementById('endPage').value=String(n);},pageN);
 await page.click('#renderButton');
 await page.waitForFunction(()=>document.getElementById('summary').classList.contains('visible')||document.getElementById('status').classList.contains('error'),{timeout:400000});
 const out=await page.evaluate(()=>({summary:document.getElementById('summary').innerText, status:document.getElementById('status').innerText,
   cards:Array.from(document.querySelectorAll('.page-card .page-header')).map(h=>h.innerText.replace(/\n/g,' ')).slice(0,8),
   firstCanvas:(()=>{const c=document.querySelector('.page-card canvas');return c?c.width+'x'+c.height:null;})()}));
 console.log('status:',out.status);
 console.log('summary:',out.summary.replace(/\n/g,' | '));
 console.log('cards:',out.cards.join(' ; '));
 console.log('first canvas:',out.firstCanvas);
 const profs=await page.evaluate(()=>Array.from(document.querySelectorAll('.page-card')).map(c=>({h:c.querySelector('.page-header').innerText.replace(/\n/g,' '),p:c.querySelector('.page-prof')?.innerText||''})));
 for(const pr of profs){ console.log('--- '+pr.h+' ---'); console.log(pr.p); }
}finally{await browser.close();server.close();}
