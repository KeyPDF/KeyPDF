import puppeteer from 'puppeteer';
const BASE = 'https://keystock.keypdf.net';
const browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', args: ['--no-sandbox','--disable-setuid-sandbox'] });
const page = await browser.newPage();
await page.goto(BASE + '/login', { waitUntil: 'networkidle2', timeout: 60000 });
await page.type('#user','admin'); await page.type('#password','KeyPDFdemo2026');
await Promise.all([ page.waitForNavigation({waitUntil:'networkidle2',timeout:60000}), page.click('button[type=submit], #submit-wrapper button') ]);
await page.goto(BASE + '/apps/keypdf/edit?file=/keypdf-demo.pdf', { waitUntil:'domcontentloaded', timeout:60000 });
await page.waitForSelector('keypdf-editor#ed',{timeout:20000});
for(let i=0;i<40;i++){const s=await page.$eval('#kp-status',e=>e.textContent).catch(()=> '');if(/Ready — edit/.test(s))break;await new Promise(r=>setTimeout(r,1000));}
const methods = await page.evaluate(() => {
  const kp = document.getElementById('ed');
  const names = new Set();
  let o = kp;
  while (o && o !== HTMLElement.prototype) {
    Object.getOwnPropertyNames(o).forEach(n => { try { if (typeof kp[n] === 'function') names.add(n); } catch(_){} });
    o = Object.getPrototypeOf(o);
  }
  const documented = ['ready','load','save','applyConfig','setTool','goToPage','getPageCount','getCurrentPage','getState','undo','redo','exportText','renderPage','removePages','extractPages','reorderPages','merge','encrypt','decrypt'];
  const present = {}; documented.forEach(d => present[d] = (typeof kp[d] === 'function'));
  return { allFns: [...names].filter(n => !n.startsWith('__')).sort(), documentedPresent: present };
});
console.log('=== documented methods present? ===');
console.log(JSON.stringify(methods.documentedPresent, null, 2));
console.log('=== all callable (non-internal) names on element ===');
console.log(methods.allFns.join(', '));
await browser.close();
