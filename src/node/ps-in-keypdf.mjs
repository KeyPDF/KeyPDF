import puppeteer from 'puppeteer';
const PS='/tmp/table_uni.ps';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']});
const page=await b.newPage();
await page.setViewport({width:1000,height:1200,deviceScaleFactor:2});
page.on('pageerror',e=>console.log('[pageerror]',String(e).slice(0,200)));
page.on('console',m=>{const t=m.text();if(/error|fail|postscript|unsupported/i.test(t))console.log('[page]',t.slice(0,160));});
await page.goto('http://127.0.0.1:8000/',{waitUntil:'networkidle2'});
await page.waitForFunction(()=>document.querySelector('#file'));
// Real path: upload .ps into the file input → loadAnyFile → PostScript importer
const input=await page.$('#file');
await input.uploadFile(PS);
await page.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:40000}).catch(()=>console.log('no canvas'));
await new Promise(r=>setTimeout(r,3000));
const info=await page.evaluate(()=>({canvases:document.querySelectorAll('.pdf-page canvas').length,out:(document.getElementById('out')||{}).textContent,ver:(document.querySelector('script[src*="postscript.js"]')||{}).src}));
console.log('info:',JSON.stringify(info));
await page.screenshot({path:'/tmp/ps_in_keypdf.png'});
console.log('shot saved');
await b.close();
