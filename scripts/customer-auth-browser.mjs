// Synthetic browser regression: real customer components, mocked API, no email sends.
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {chromium,expect} from '@playwright/test';

const dir=await mkdtemp(join(tmpdir(),'chatvice-auth-browser-'));
const root=process.cwd();let browser,server;
const timeout=setTimeout(()=>{console.error('Browser regression exceeded 120 seconds');process.exit(1);},120_000);timeout.unref();
try {
  const source=`import React from 'react';import {createRoot} from 'react-dom/client';
    import {QueryClientProvider} from '@tanstack/react-query';import {useLocation} from 'wouter';import {queryClient as client} from './client/src/lib/queryClient';
    import {ThemeProvider} from './client/src/components/theme-provider';
    import Login from './client/src/pages/customer-app/login';import Verify from './client/src/pages/customer-app/verify';
    import Settings from './client/src/pages/customer-app/settings';import Register from './client/src/pages/customer-app/register';
    function App(){const [path]=useLocation();return path.includes('verify')?<Verify/>:path.includes('settings')?<Settings/>:path.includes('register')?<Register/>:<Login/>;}
    createRoot(document.getElementById('root')).render(<ThemeProvider><QueryClientProvider client={client}><App/></QueryClientProvider></ThemeProvider>);`;
  await build({stdin:{contents:source,loader:'tsx',resolveDir:root},outfile:join(dir,'app.js'),bundle:true,platform:'browser',format:'esm',jsx:'automatic',
    alias:{'@':resolve(root,'client/src'),'@assets':resolve(root,'attached_assets'),'@shared':resolve(root,'shared')},loader:{'.png':'dataurl','.jpg':'dataurl','.webp':'dataurl','.mp3':'dataurl'},logLevel:'silent'});
  server=createServer(async(req,res)=>{if(req.url==='/app.js'){res.setHeader('Content-Type','text/javascript');res.end(await readFile(join(dir,'app.js')));return;}
    res.setHeader('Content-Type','text/html');res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:system-ui;margin:0}input,button{padding:12px;margin:5px;max-width:90vw}label{display:block}main{max-width:100%;padding:20px}img{max-width:160px}form{max-width:400px}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>');});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${server.address().port}`;
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||chromium.executablePath(),headless:true,args:['--no-sandbox']});
  for(const width of [1280,390]) {
    const page=await browser.newPage({viewport:{width,height:900}});const calls=[];
    page.setDefaultTimeout(10_000);page.setDefaultNavigationTimeout(15_000);
    page.on('pageerror',error=>console.error(`Browser page error: ${error.message}`));
    const cid='11111111-1111-4111-8111-111111111111';
    await page.route('**/api/**',async route=>{
      const req=route.request(),path=new URL(req.url()).pathname,body=req.method()==='GET'?{}:req.postDataJSON();calls.push({path,body});
      let data={};
      if(path==='/api/customer/auth/config')data={emailEnabled:true,phonePinEnabled:true};
      else if(path==='/api/customer/me')data={id:'synthetic',displayName:'Test',personalId:'P-A01-00001',email:'test@example.test',verifiedEmail:'test@example.test',isProfileCompleted:false,notificationsEnabled:true};
      else if(path==='/api/customer/media/list')data=[];
      else if(path.endsWith('/request-otp')||path.endsWith('/link/request'))data={challengeId:cid,expiresAt:new Date(Date.now()+600000).toISOString()};
      else if(path.endsWith('/verify-otp'))data=body.purpose==='pin_reset'?{success:true,resetReady:true}:{success:true,profileCompleted:false,linked:body.purpose==='link_email'};
      else if(path.endsWith('/login-pin'))data={success:true,profileCompleted:false};
      else if(path.endsWith('/complete'))data={success:true};
      await route.fulfill({status:path.endsWith('request-otp')?202:200,contentType:'application/json',body:JSON.stringify(data)});
    });
    await page.goto(origin+'/chat/login');
    console.log(`Checking ${width}px signup`);
    await page.getByRole('button',{name:'Create account',exact:true}).click();
    await page.getByLabel('Email',{exact:true}).fill('test@example.test');
    await page.getByRole('button',{name:'Send email code',exact:true}).click();
    await page.getByLabel('Verification code').fill('123456');await page.getByRole('button',{name:'Verify email',exact:true}).click();
    await page.waitForURL('**/chat/register');assert.equal(calls.find(c=>c.path.endsWith('request-otp')).body.purpose,'signup');
    await expect(page.getByTestId('input-email')).toHaveValue('test@example.test');assert.equal(await page.getByTestId('input-email').getAttribute('readonly'),'');
    console.log(`Checking ${width}px PIN recovery`);
    await page.goto(origin+'/chat/login');await page.getByRole('button',{name:'Forgot PIN?',exact:true}).click();await page.getByLabel('Email',{exact:true}).fill('test@example.test');await page.getByRole('button',{name:'Send email code',exact:true}).click();
    await page.getByLabel('Verification code').fill('123456');await page.getByRole('button',{name:'Verify email',exact:true}).click();
    await page.getByLabel('New PIN',{exact:true}).fill('654321');await page.getByLabel('Confirm PIN',{exact:true}).fill('654321');await page.getByRole('button',{name:'Save new PIN'}).click();
    await page.getByText('PIN updated',{exact:true}).waitFor();assert.equal(calls.find(c=>c.path.endsWith('/pin-reset/complete')).body.pinCode,'654321');
    console.log(`Checking ${width}px legacy PIN and email enrollment`);
    await page.goto(origin+'/chat/login');await page.getByRole('button',{name:'Existing account? Phone + PIN'}).click();await page.getByLabel('Phone number').fill('+628123456789');await page.getByLabel('PIN',{exact:true}).fill('123456');await page.getByRole('button',{name:'Sign in',exact:true}).first().click();
    await page.waitForURL('**/chat/settings');assert.equal(calls.find(c=>c.path.endsWith('login-pin')).body.identifier,'+628123456789');
    await page.getByLabel('New email',{exact:true}).fill('recovery@example.test');await page.getByLabel('Current PIN',{exact:true}).fill('123456');await page.getByRole('button',{name:'Verify email',exact:true}).click();
    await page.getByLabel('Verification code').waitFor();assert.equal(calls.find(c=>c.path.endsWith('/link/request')).body.email,'recovery@example.test');
    assert.equal(calls.some(c=>c.path==='/api/customer/request-otp'),false);
    await page.close();console.log(`PASS ${width}px: signup, immutable verified email, Forgot PIN completion, legacy PIN, verified-email enrollment`);
  }
} catch(error) {console.error(error);throw error;}
finally {clearTimeout(timeout);await browser?.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await rm(dir,{recursive:true,force:true});}
