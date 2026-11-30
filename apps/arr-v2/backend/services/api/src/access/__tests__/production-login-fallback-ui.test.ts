import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {chromium} from '@playwright/test';
import {describe,expect,it} from 'vitest';

const executable=[process.env.CHROME_PATH,chromium.executablePath(),'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome'].find(p=>p&&existsSync(p));
const browserIt=executable?it:it.skip;
const invalid='Username or password is incorrect.';
const staff={id:'staff',username:'staff-test',role:'manager',forms:['arr'],active:true};
const associate={id:'person-1',username:'person-1',role:'operator',active:true};
const scenarios=[
 {name:'signs valid Staff in from Associate with one submission',endpoint:'production-workspace-login',status:200,identity:staff},
 {name:'opens the Associate workspace for valid Associate credentials',endpoint:'production-workspace-login',status:200,identity:associate},
 {name:'shows one generic credential rejection',endpoint:'production-workspace-login',status:401,error:invalid},
 {name:'displays throttling without resubmitting credentials',endpoint:'production-workspace-login',status:429,error:'Too many unsuccessful sign-in attempts.'},
 {name:'displays service failure without resubmitting credentials',endpoint:'production-workspace-login',status:503,error:'Temporarily unavailable.'},
 {name:'keeps explicit Staff sign-in Staff-only',mode:'staff',endpoint:'login',status:401,error:invalid},
 {name:'keeps badge sign-in Associate-only',mode:'badge',endpoint:'production-login',status:401,error:invalid},
];

describe('ARR login fallback',()=>{
 for(const scenario of scenarios)browserIt(scenario.name,async()=>{
  const file=(name:string)=>readFile(new URL(`../public/${name}`,import.meta.url),'utf8');
  const [html,stationQr,source]=await Promise.all([file('production.html'),file('station-qr.js'),file('production.js')]);
  const browser=await chromium.launch({headless:true,executablePath:executable});
  try{
   const page=await browser.newPage();
   const credentials={username:scenario.mode==='badge'?'person-1':scenario.identity?.username??'staff-test',password:'synthetic-test-password'};
   const attempts:{endpoint:string,input:unknown}[]=[];
   let user:typeof staff|typeof associate|null=null;
   await page.route('https://arr.test/v2/*',async route=>{
    const endpoint=route.request().url().split('/').at(-1)!;
    if(endpoint==='production-catalog')return route.fulfill({json:{user,operators:[],forms:[],products:[],config:{teams:[],crewAssignments:{}},capabilities:{operationalManager:user?.role==='manager'}}});
    if(['login','production-login','production-workspace-login'].includes(endpoint)){
     attempts.push({endpoint,input:route.request().postDataJSON()});
     if(endpoint!==scenario.endpoint)return route.fulfill({status:418,json:{error:'Unexpected sign-in endpoint'}});
     if(scenario.status===200){user=scenario.identity!;return route.fulfill({json:{user}});}
     return route.fulfill({status:scenario.status,json:{error:scenario.error}});
    }
    if(endpoint==='production-shift-list')return route.fulfill({json:{shifts:[],readiness:[],canManage:true,productHours:{}}});
    return route.fulfill({json:{}});
   });
   await page.route(url=>url.origin==='https://arr.test'&&url.pathname==='/',route=>route.fulfill({contentType:'text/html',body:html.match(/<body>([\s\S]*)<\/body>/)?.[1]||''}));
   await page.goto('https://arr.test/'+(scenario.mode==='badge'?'?username=person-1':''));
   await page.addScriptTag({content:stationQr});
   await page.addScriptTag({content:source});
   if(scenario.mode==='staff')await page.getByRole('button',{name:'Staff workspace'}).click();
   await page.locator('#login-form [name="username"]').fill(credentials.username);
   await page.locator('#login-form [name="password"]').fill(credentials.password);
   await page.locator('#login-form').getByRole('button',{name:'Sign in'}).click();
   if(scenario.error){
    await expect.poll(()=>page.locator('#login-error').textContent()).toBe(scenario.error);
    expect(await page.getByText(scenario.error,{exact:true}).count()).toBe(1);
   }
   else {
    await expect.poll(()=>page.getByRole('button',{name:'Sign out'}).count()).toBe(1);
    expect(await page.locator('#identity').textContent()).toContain(scenario.identity!.username);
   }
   expect(attempts).toEqual([{endpoint:scenario.endpoint,input:credentials}]);
   expect(user).toEqual(scenario.identity??null);
  }finally{await browser.close();}
 },15000);
});
