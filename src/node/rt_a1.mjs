import puppeteer from 'puppeteer';
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
const PDF='/home/tim/Documents/pdf tools/issues to fix/works/a1_removed_merged.pdf';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']});
const p=await b.newPage(); p.on('pageerror',()=>{});
await p.goto('http://127.0.0.1:8000/',{waitUntil:'networkidle2'});
await p.waitForFunction(()=>typeof window.__pdfToPostScript==='function'&&typeof window.__pdfPostscriptToPdf==='function');
const bytes=Array.from(readFileSync(PDF));
const res=await p.evaluate(async(bb)=>{
  window.__KP_PS_RGBA=true;
  await window.__pdfLoadBytes(new Uint8Array(bb),'x.pdf');
  let t=Date.now();while(!document.querySelector('.pdf-page canvas')&&Date.now()-t<30000)await new Promise(r=>setTimeout(r,200));
  await new Promise(r=>setTimeout(r,700));
  const psU8=await window.__pdfToPostScript();
  let ps='';const CH=0x8000;for(let i=0;i<psU8.length;i+=CH)ps+=String.fromCharCode.apply(null,psU8.subarray(i,i+CH));
  const imp=await window.__pdfPostscriptToPdf(ps);
  let ib='';for(let i=0;i<imp.length;i+=CH)ib+=String.fromCharCode.apply(null,imp.subarray(i,i+CH));
  return {ps64:btoa(ps), pdf64:btoa(ib)};
},bytes);
writeFileSync('/tmp/a1d.ps',Buffer.from(res.ps64,'base64'));
writeFileSync('/tmp/a1_rt.pdf',Buffer.from(res.pdf64,'base64'));
await b.close();
// per-page pixel diff: original PDF vs round-tripped PDF via gs
function pages(f){try{return parseInt(execSync(`gs -q -dNODISPLAY -dNOSAFER -c "(${f}) (r) file runpdfbegin pdfpagecount = quit" 2>/dev/null`).toString().trim()||'0');}catch(e){return parseInt(execSync(`pdfinfo "${f}" 2>/dev/null | grep -i '^Pages:' | awk '{print $2}'`).toString().trim()||'0');}}
const NP=Math.min(pages(PDF),pages('/tmp/a1_rt.pdf'));
console.log('orig pages',pages(PDF),'rt pages',pages('/tmp/a1_rt.pdf'));
let worst=[];
for(let i=1;i<=NP;i++){
  execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=${i} -dLastPage=${i} -o /tmp/A_${i}.png "${PDF}" 2>/dev/null`);
  execSync(`gs -q -dNOPAUSE -dBATCH -dSAFER -r72 -sDEVICE=png16m -dFirstPage=${i} -dLastPage=${i} -o /tmp/B_${i}.png /tmp/a1_rt.pdf 2>/dev/null`);
  let d=execSync(`python3 -c "from PIL import Image;import numpy as np;a=np.asarray(Image.open('/tmp/A_${i}.png').convert('RGB')).astype(int);b=np.asarray(Image.open('/tmp/B_${i}.png').convert('RGB'));b=np.asarray(Image.fromarray(b).resize((a.shape[1],a.shape[0]))).astype(int);print('%.2f'%(100*(np.abs(a-b).max(2)>40).mean()))"`).toString().trim();
  worst.push([i,parseFloat(d)]);
}
worst.sort((a,b)=>b[1]-a[1]);
console.log('WORST pages:',worst.slice(0,12).map(x=>`p${x[0]}=${x[1]}%`).join(' '));
const vals=worst.map(x=>x[1]);
console.log('mean',(vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(2)+'%','median',vals.sort((a,b)=>a-b)[Math.floor(vals.length/2)].toFixed(2)+'%');
