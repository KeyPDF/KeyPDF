import puppeteer from 'puppeteer';
const [family, out] = process.argv.slice(2);
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
const para = `When the pandemic started in early 2020, few people thought it would be as expansive or long-lasting as it has been. Whatever role technology played in the world up to that point became further magnified as physical venues shut down for long periods of time and people spent their days at home. Hundreds of millions of people relied on online services for food, clothing, and various other items that helped them navigate this unprecedented time. Businesses and governments also had to shift, practically overnight, from working with colleagues in person to working remotely.`;
await page.setContent(`<html><body style="font-family:'${family}';font-size:12pt;line-height:1.45;margin:60px;color:#111;">
  <p>Dear shareholders:</p>
  <p>${para}</p><p>${para}</p><p>${para}</p></body></html>`);
await page.pdf({ path: out, format: 'A4' });
await browser.close();
console.log('wrote', out);
