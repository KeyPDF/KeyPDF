import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
const pdf=process.argv[2], id=process.argv[3]||'one';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']});const page=await b.newPage();
await page.goto('http://127.0.0.1:8000/',{waitUntil:'networkidle2'});
await page.waitForFunction(()=>typeof window.__pdfToPostScript==='function');
const res=await page.evaluate(async(arr)=>{await window.__pdfLoadBytes(new Uint8Array(arr),'x.pdf');await new Promise(r=>setTimeout(r,2500));const u=await window.__pdfToPostScript();let s='';for(let i=0;i<u.length;i+=0x8000)s+=String.fromCharCode.apply(null,u.subarray(i,i+0x8000));return btoa(s);},Array.from(readFileSync(pdf)));
const buf=Buffer.from(res,'base64');writeFileSync('/tmp/one/'+id+'.ps',buf);console.log('exported',(buf.length/1024|0)+'KB');await b.close();
