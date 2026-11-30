const { chromium } = require('playwright');
(async()=>{
 const b=await chromium.launch({headless:true}); const p=await b.newPage(); const errs=[];
 p.on('pageerror', e=>errs.push('pageerror: '+e.message)); p.on('console',m=>{if(m.type()==='error') errs.push('console: '+m.text())});
 await p.goto('http://127.0.0.1:7778/',{waitUntil:'networkidle',timeout:30000});
 const buttons=p.getByRole('button',{name:'设置',exact:true}); await buttons.click(); await p.waitForTimeout(800);
 console.log('hasRemoteCard', await p.getByText('远程仓库与凭据',{exact:true}).count());
 console.log('bodyTail', (await p.locator('body').innerText()).slice(-2500));
 console.log('errors',errs);
 await b.close();
})().catch(e=>{console.error(e);process.exit(1)});
