const { chromium } = require('playwright');
(async()=>{
 const b=await chromium.launch({headless:true}); const p=await b.newPage(); const errs=[];
 p.on('pageerror', e=>errs.push('pageerror: '+e.message)); p.on('console',m=>{if(m.type()==='error') errs.push('console: '+m.text())});
 const r=await p.goto('http://127.0.0.1:7778/',{waitUntil:'networkidle',timeout:30000});
 console.log('body', (await p.locator('body').innerText()).slice(0,400)); console.log('errors',errs);
 await b.close();
})().catch(e=>{console.error(e);process.exit(1)});
