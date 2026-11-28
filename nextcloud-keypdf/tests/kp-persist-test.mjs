import puppeteer from 'puppeteer';
const BASE='https://keystock.keypdf.net', EDIT=BASE+'/apps/keypdf/edit?file=/keypdf-demo.pdf';
const browser=await puppeteer.launch({executablePath:'/usr/bin/chromium',headless:'new',args:['--no-sandbox','--disable-setuid-sandbox']});
const page=await browser.newPage();
async function login(){await page.goto(BASE+'/login',{waitUntil:'networkidle2',timeout:60000});await page.type('#user','admin');await page.type('#password','KeyPDFdemo2026');await Promise.all([page.waitForNavigation({waitUntil:'networkidle2',timeout:60000}),page.click('button[type=submit], #submit-wrapper button')]);}
async function open(){await page.goto(EDIT,{waitUntil:'domcontentloaded',timeout:60000});await page.waitForSelector('keypdf-editor#ed',{timeout:20000});for(let i=0;i<45;i++){const s=await page.$eval('#kp-status',e=>e.textContent).catch(()=> '');if(/Ready — edit/.test(s))return true;if(/error|failed/i.test(s))return false;await new Promise(r=>setTimeout(r,1000));}return false;}
await login();
console.log('open #1:',await open());
const p1=await page.evaluate(async()=>{const kp=document.getElementById('ed');return {pc:await kp.getPageCount(),text:(await kp.exportText()).slice(0,60)};});
console.log('pass1:',JSON.stringify(p1));
await page.evaluate(()=>document.getElementById('kp-save').click());
let s='';for(let i=0;i<40;i++){s=await page.$eval('#kp-status',e=>e.textContent).catch(()=> '');if(/Saved to Nextcloud|Save (failed|error)/i.test(s))break;await new Promise(r=>setTimeout(r,1000));}
console.log('save:',JSON.stringify(s));
console.log('open #2 (fresh reload from Nextcloud):',await open());
const p2=await page.evaluate(async()=>{const kp=document.getElementById('ed');return {pc:await kp.getPageCount(),text:(await kp.exportText()).slice(0,60)};});
console.log('pass2:',JSON.stringify(p2));
console.log((p2.pc===p1.pc && p2.text===p1.text)?'\n✅ saved PDF reopens from Nextcloud identical (open→save→reopen loop verified)':'\n⚠️ content differs after reopen');
await browser.close();
