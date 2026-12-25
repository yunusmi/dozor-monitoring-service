import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const root = new URL('../../../apps/web/', import.meta.url);
const { chromium } = createRequire(new URL('package.json', root))('@playwright/test');
const browser=await chromium.launch({headless:true,channel:process.env.DEMO_BROWSER || undefined});
try{
const page=await browser.newPage();
const requests=[];
page.on('pageerror', e=>console.log(e.message.slice(0,160)));
await page.route('**/*',async r=>{
const u=new URL(r.request().url());
if(u.origin!=='https://demo.test'||/^\/(api|ws|agent)(\/|$)/.test(u.pathname)){requests.push(u.pathname);return r.abort()}
const file=u.pathname.includes('.')?u.pathname:'/index.html';
try {await r.fulfill({path:fileURLToPath(new URL('demo/dist'+file, root))})} catch{await r.abort()}
});
await page.goto('https://demo.test/');
await page.locator('.public-demo-label').waitFor({timeout:8000});
await page.locator('.demo-stack').first().waitFor({timeout:8000});
await page.goto('https://demo.test/incidents');
await page.locator('.public-demo-label').waitFor({timeout:8000});
await page.getByText('INC-142', {exact:false}).first().waitFor({timeout:8000});
console.log('demo rendered',requests.length);
if(requests.length) throw Error('network request');
} finally {await browser.close()}
