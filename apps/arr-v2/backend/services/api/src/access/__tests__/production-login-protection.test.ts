import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {createServer,type Server} from 'node:http';
import {PGlite} from '@electric-sql/pglite';
import type {Pool} from 'pg';
import {WorkspaceStore} from '../workspace/store.js';
import {email,hashPassword} from '../workspace/model.js';
import * as workspaceModel from '../workspace/model.js';
import {AccessStore} from '../store.js';
import {createAccessHandler} from '../handler.js';
import {AccessError,sha256} from '../domain.js';
import {protectProductionLogin,ProductionLoginRejected} from '../workspace/production-login-protection.js';
import {canonicalProductionLoginIdentifier} from '../workspace/production.js';

it('failure windows expire without extension, success resets current windows, and service errors are not credential failures',async()=>{
 const rows=new Map<string,any>();const tx:any={get:async(k:string,id:string)=>structuredClone(rows.get(id)),put:async(k:string,id:string,v:any)=>rows.set(id,structuredClone(v)),remove:async(k:string,id:string)=>rows.delete(id)};
 const fail=async()=>{throw new AccessError(401,'Invalid credentials');};
 for(let i=0;i<8;i++)expect(await protectProductionLogin(tx,canonicalProductionLoginIdentifier(' Person-1 '),'ip',fail,1000)).toBeInstanceOf(ProductionLoginRejected);
 expect((await protectProductionLogin(tx,'person-1','ip',async()=>({ok:true}),1001)).error.status).toBe(429);
 expect(await protectProductionLogin(tx,'person-1','ip',async()=>({ok:true}),901001)).toEqual({ok:true});expect(rows.size).toBe(0);
 await protectProductionLogin(tx,'person-1','ip',fail,902000);expect(rows.size).toBe(2);await protectProductionLogin(tx,canonicalProductionLoginIdentifier('PERSON-1'),'ip',async()=>({ok:true}),902001);expect(rows.size).toBe(0);
 await expect(protectProductionLogin(tx,'person-1','ip',async()=>{throw new Error('DB unavailable');},903000)).rejects.toThrow('DB unavailable');expect(rows.size).toBe(0);
});

describe('shared-facility-IP HTTP acceptance with durable failure counters',()=>{
 let db:PGlite,server:Server,base:string,pool:Pool;
 let failAssociateRevocation=false;
 // PGlite has one connection: lease it for each transaction to model PostgreSQL
 // row-lock transaction isolation; standalone queries cannot interleave a transaction.
 let tail=Promise.resolve();
 const acquire=async()=>{let release!:()=>void;const previous=tail;tail=new Promise<void>(r=>release=r);await previous;return release;};
 const call=(name:string,password='abc@123',ip='203.0.113.20',extra={})=>fetch(base+'v2/production-login',{method:'POST',headers:{'Content-Type':'application/json','X-ARR-Request':'1','X-Forwarded-For':ip},body:JSON.stringify({username:name,password,...extra})});
 beforeAll(async()=>{
  db=new PGlite();const raw=async(sql:string,args?:unknown[])=>{if(failAssociateRevocation&&sql.startsWith('DELETE FROM tschutes_v2_documents WHERE kind=$1 AND id=$2')&&args?.[0]==='production-session')throw new Error('test revocation outage');if(sql.includes('CREATE TABLE')&&!args){await db.exec(sql);return{rows:[]};}return db.query(sql,args);};
  pool={query:async(sql:string,args?:unknown[])=>{const release=await acquire();try{return await raw(sql,args);}finally{release();}},connect:async()=>{const release=await acquire();return{query:raw,release};}} as unknown as Pool;
  const store=new AccessStore(pool);await store.init();await new WorkspaceStore(pool).init();
  const handlers=[createAccessHandler(store),createAccessHandler(new AccessStore(pool))];let next=0;
  server=createServer(async(req,res)=>{const path=new URL(req.url!,'http://local').pathname.replace(/^\/api/,'');if(!await handlers[next++%2](req,res,path)){res.writeHead(404);res.end();}});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${(server.address() as any).port}/api/access-demo/`;
  // Old exhausted buckets must not keep legitimate associates locked out on upgrade.
  await pool.query("INSERT INTO tschutes_arr_limits VALUES ($1,999,now()+interval '1 hour'),($2,999,now()+interval '1 hour')",['v2:production-login:'+sha256('203.0.113.20'),'v2:bounded:production-login']);
 },30000);
 afterAll(async()=>{server?.closeAllConnections();if(server)await new Promise<void>(r=>server.close(()=>r()));await db?.close();});
 it('accepts 30 simultaneous associates through one IP and 300 valid logins in the hour, preserving sessions',async()=>{
  for(let wave=0;wave<10;wave++){
   await Promise.all(Array.from({length:30},async()=>{for(const route of ['catalog','logout']){const r=await fetch(base+'v2/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-ARR-Request':'1','X-Forwarded-For':'203.0.113.20'},body:'{}'});expect(r.status).toBe(200);}}));
   const responses=await Promise.all(Array.from({length:30},(_,i)=>call(`person-${i+1}`)));
   expect(responses.map(r=>r.status)).toEqual(Array(30).fill(200));
   for(let i=0;i<30;i++){expect((await responses[i].json()).user.username).toBe(`person-${i+1}`);const cookie=responses[i].headers.get('set-cookie');expect(cookie).toContain('production_operator=');expect(cookie).toContain('HttpOnly');
    if(wave===0){const view=await fetch(base+'v2/production-catalog',{method:'POST',headers:{'Content-Type':'application/json','X-ARR-Request':'1','X-Forwarded-For':'203.0.113.20',Cookie:cookie!.split(';')[0]},body:'{}'});expect(view.status).toBe(200);expect((await view.json()).user.username).toBe(`person-${i+1}`);}
   }
  }
  expect((await pool.query("SELECT count(*)::int n FROM tschutes_v2_documents WHERE kind='production-login-failure'")).rows[0].n).toBe(0);
 },60000);
 it('serializes concurrent failures across handlers and isolates the account-plus-IP lock from other associates',async()=>{
  for(let i=0;i<8;i++)expect((await call(i%2?'Zoe-30@demo.com':'person-30','wrong','203.0.113.30')).status).toBe(401);
  expect((await call('ZOE-30@DEMO.COM','wrong','203.0.113.30')).status).toBe(429);
  const bad=await Promise.all(Array.from({length:20},()=>call('PERSON-1','wrong','203.0.113.21',{productionLoginIpHash:'forged',ip:'forged'})));
  expect(bad.filter(r=>r.status===401)).toHaveLength(8);expect(bad.filter(r=>r.status===429)).toHaveLength(12);
  expect((await call('person-1','abc@123','203.0.113.21')).status).toBe(429);
  expect((await call('person-2','abc@123','203.0.113.21')).status).toBe(200);
  // Rotating IPs cannot escape the account-wide budget.
  for(let i=0;i<22;i++)expect((await call('person-1','wrong',`198.51.100.${i+1}`)).status).toBe(401);
  expect((await call('person-1','wrong','198.51.100.100')).status).toBe(429);
  // Unknown usernames receive the same failure/lock behavior, with no session issued.
  for(let i=0;i<8;i++)expect((await call('unknown-person','wrong','203.0.113.21')).status).toBe(401);
  const locked=await call('unknown-person','wrong','203.0.113.21');expect(locked.status).toBe(429);expect(locked.headers.get('set-cookie')).toBeNull();
  const windows=(await pool.query("SELECT data FROM tschutes_v2_documents WHERE kind='production-login-failure'")).rows;
  expect(windows.some((r:any)=>r.data.count===30)).toBe(true);
 },30000);

 const password='staff-fixture-password';
 const request=(route:string,input:object,ip:string,cookie='',extraHeaders:Record<string,string>={})=>fetch(base+'v2/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-ARR-Request':'1','X-Forwarded-For':ip,Cookie:cookie,...extraHeaders},body:JSON.stringify(input),signal:AbortSignal.timeout(5000)});
 const signIn=(username:string,ip:string,cookie='',attemptPassword=password)=>request('production-workspace-login',{username,password:attemptPassword},ip,cookie);
 const seedStaff=(username:string,state:object={})=>pool.query("INSERT INTO tschutes_v2_documents(kind,id,data) VALUES('user',$1,$2)",[username,JSON.stringify({id:username,username,email:`${username}@example.test`,role:'manager',active:true,generation:1,forms:['arr'],password:hashPassword(password),...state})]);
 const windows=async(username:string,ip:string)=>{
  const account=sha256(username);
  return (await pool.query("SELECT id,data FROM tschutes_v2_documents WHERE kind='production-login-failure' AND id IN ($1,$2) ORDER BY id",['account:'+account,'account-ip:'+sha256(account+':'+sha256(ip))])).rows;
 };
 const staffIpKey=(ip:string)=>'v2:login:'+sha256(ip);
 const limitCount=async(key:string)=>(await pool.query('SELECT count FROM tschutes_arr_limits WHERE key=$1',[key])).rows[0]?.count??0;
 const setLimit=(key:string,count:number)=>pool.query("INSERT INTO tschutes_arr_limits VALUES ($1,$2,now()+interval '1 hour') ON CONFLICT(key) DO UPDATE SET count=EXCLUDED.count,expires_at=EXCLUDED.expires_at",[key,count]);
 const sessionCounts=async()=>(await pool.query("SELECT kind,count(*)::int AS n FROM tschutes_v2_documents WHERE kind IN ('production-session','session') GROUP BY kind ORDER BY kind")).rows;
 it('revokes the presented Associate session on verified Staff fallback and emits only secure realm cookies',async()=>{
  const ip='203.0.113.41',username='fallback-session-staff';await seedStaff(username);
  const associate=await call('person-2');expect(associate.status).toBe(200);
  const oldCookie=associate.headers.getSetCookie()[0].split(';')[0];
  const catalog=(cookie:string)=>request('production-catalog',{},ip,cookie);
  expect((await (await catalog(oldCookie)).json()).user.username).toBe('person-2');
  const rejected=await signIn(username,ip,oldCookie,'wrong');expect(rejected.status).toBe(401);
  expect(rejected.headers.getSetCookie()).toEqual([]);
  expect((await (await catalog(oldCookie)).json()).user.username).toBe('person-2');
  const response=await signIn(username,ip,oldCookie);expect(response.status).toBe(200);
  const cookies=response.headers.getSetCookie();expect(cookies).toHaveLength(2);
  expect(cookies).toContain('production_operator=; HttpOnly; SameSite=Strict; Path=/api/access-demo; Max-Age=0; Secure');
  const staffCookie=cookies.find(cookie=>cookie.startsWith('tschutes_workspace='))!;
  expect(staffCookie).toMatch(/^tschutes_workspace=[^;]+; HttpOnly; SameSite=Lax; Path=\/api\/access-demo; Max-Age=14400; Secure$/);
  const body=await response.json();expect(body.user).toMatchObject({username,role:'manager'});
  expect(body).not.toHaveProperty('token');expect(JSON.stringify(body)).not.toContain(staffCookie.split(';')[0].split('=')[1]);
  expect((await (await catalog(oldCookie)).json()).user).toBeNull();
  expect((await (await catalog(staffCookie.split(';')[0])).json()).user.username).toBe(username);
 });
 const longStaffEmail=`${'a'.repeat(60)}@${'b'.repeat(25)}.example.test`;
 it('accepts a Staff email longer than the Associate limit without relaxing direct Associate login',async()=>{
  const ip='203.0.113.47',username='fallback-long-email-staff';await seedStaff(username,{email:longStaffEmail});
  const direct=await request('login',{username:longStaffEmail,password},ip);expect(direct.status).toBe(200);
  expect((await call(longStaffEmail,password,ip)).status).toBe(400);
  const response=await signIn(longStaffEmail.toUpperCase(),ip);expect(response.status).toBe(200);
  expect((await response.json()).user).toMatchObject({username,role:'manager'});
  expect(response.headers.getSetCookie()).toContainEqual(expect.stringMatching(/^tschutes_workspace=.+Max-Age=14400; Secure$/));
  expect(await limitCount(staffIpKey(ip))).toBe(2);
 });
 it('rejects a wrong password for a long Staff email generically and limits the full identifier',async()=>{
  const ip='203.0.113.48',staffEmail=`c${longStaffEmail.slice(1)}`,otherEmail=staffEmail.replace(/\.test$/,'.invalid');
  await seedStaff('fallback-long-email-rejected',{email:staffEmail});
  const before=await sessionCounts();
  for(const email of [staffEmail,otherEmail,staffEmail.toUpperCase()]){
   const response=await signIn(email,ip,'','wrong');expect(response.status).toBe(401);
   expect(await response.json()).toEqual({error:'Username or password is incorrect.'});
   expect(response.headers.getSetCookie()).toEqual([]);
  }
  expect((await windows(staffEmail,ip)).map(row=>row.data.count)).toEqual([2,2]);
  expect((await windows(otherEmail,ip)).map(row=>row.data.count)).toEqual([1,1]);
  expect(await windows(staffEmail.slice(0,80),ip)).toEqual([]);
  expect(await limitCount(staffIpKey(ip))).toBe(3);
  expect(await sessionCounts()).toEqual(before);
 });
 it.each([
  ['across the Associate limit',40,80],
  ['across the Staff creation limit',100,160],
 ] as const)('accepts Staff email case variants that expand %s and shares their failure bucket',async(_label,repetitions,limit)=>{
  const submitted=`${'İ'.repeat(repetitions)}@example.test`,canonical=email(submitted);
  const ip=limit===80?'203.0.113.49':'203.0.113.50',username=`fallback-unicode-${limit}`;
  expect(submitted.length).toBeLessThanOrEqual(limit);
  expect(canonical.length).toBeGreaterThan(limit);
  await seedStaff(username,{email:canonical});
  for(const variant of [submitted,canonical]){
   const direct=await request('login',{username:variant,password},ip);expect(direct.status).toBe(200);
   expect((await call(variant,password,ip)).status).toBe(400);
   const accepted=await signIn(variant,ip);expect(accepted.status).toBe(200);
   expect((await accepted.json()).user).toMatchObject({username,role:'manager'});
   const denied=await signIn(variant,ip,'','wrong');expect(denied.status).toBe(401);
   expect(await denied.json()).toEqual({error:'Username or password is incorrect.'});
   expect(denied.headers.getSetCookie()).toEqual([]);
  }
  expect((await windows(canonical,ip)).map(row=>row.data.count)).toEqual([2,2]);
  expect(await limitCount(staffIpKey(ip))).toBe(6);
 });
 it('shares the Associate failure key with the Operator’s stored Unicode email',async()=>{
  const ip='203.0.113.51',operator='person-29',entered=`${'İ'.repeat(40)}@operator.test`;
  const canonical=email(entered),owner='fallback-profile-owner';
  await seedStaff(owner,{role:'owner'});
  const login=await request('login',{username:owner,password},ip);expect(login.status).toBe(200);
  const cookie=login.headers.getSetCookie()[0].split(';')[0];
  const saved=await request('production-associate-profile-save',{id:operator,revision:1,profile:{firstName:'Yan',lastName:'Fixture',email:entered}},ip,cookie);
  expect(saved.status).toBe(200);
  expect((await saved.json()).operator.profile.email).toBe(canonical);
  expect((await call(operator,'wrong',ip)).status).toBe(401);
  for(const variant of [entered,canonical]) expect((await signIn(variant,ip,'','wrong')).status).toBe(401);
  expect((await windows(operator,ip)).map(row=>row.data.count)).toEqual([3,3]);
  expect(await windows(canonical,ip)).toEqual([]);
  const accepted=await signIn(entered,ip,'','abc@123');expect(accepted.status).toBe(200);
  expect((await accepted.json()).user.username).toBe(operator);
  expect(await windows(operator,ip)).toEqual([]);
  expect(await limitCount(staffIpKey(ip))).toBe(3);
 });
 const setOperatorEmail=async(operator:string,alias:string)=>{
  // The other HTTP tests exercise the profile editor; seed only the alias here.
  await request('production-catalog',{},'203.0.113.52');
  const result=await pool.query("UPDATE tschutes_v2_documents SET data=jsonb_set(data,'{profile,email}',to_jsonb($2::text)) WHERE kind='production-operator' AND id=$1 RETURNING id",[operator,alias]);
  expect(result.rows).toEqual([{id:operator}]);
 };
 it.each([
  ['production-login','production-workspace-login','person-25','203.0.113.53'],
  ['production-workspace-login','production-login','person-26','203.0.113.54'],
 ])('shares a new lockout from %s with %s across a custom alias and username',async(source,destination,operator,ip)=>{
  const alias=`${operator}@operator.test`;await setOperatorEmail(operator,alias);
  for(let i=0;i<8;i++) expect((await request(source,{username:alias.toUpperCase(),password:'wrong'},ip)).status).toBe(401);
  const before=await sessionCounts();
  for(const username of [operator,alias]){
   const blocked=await request(destination,{username,password:'abc@123'},ip);
   expect(blocked.status).toBe(429);expect(blocked.headers.getSetCookie()).toEqual([]);
  }
  expect((await windows(operator,ip)).map(row=>row.data.count)).toEqual([8,8]);
  expect(await windows(alias,ip)).toEqual([]);
  expect(await limitCount(staffIpKey(ip))).toBe(source==='production-workspace-login'?8:0);
  expect(await sessionCounts()).toEqual(before);
 });
 it.each([
  ['account','person-27','203.0.113.55',30],
  ['account-ip','person-28','203.0.113.56',8],
 ] as const)('honors a live legacy email %s window across routes without verifying credentials or charging Staff',async(scope,operator,ip,threshold)=>{
  const alias=`${operator}@operator.test`;await setOperatorEmail(operator,alias);
  await seedStaff(operator,{email:alias});
  const account=sha256(alias),key=scope==='account'?`account:${account}`:`account-ip:${sha256(account+':'+sha256(ip))}`;
  const expires=new Date(Date.now()+60_000).toISOString();
  await pool.query("INSERT INTO tschutes_v2_documents(kind,id,data) VALUES('production-login-failure',$1,$2)",[key,{count:threshold-1,expires}]);
  // One new failure joins the live legacy count without rewriting its expiry or count.
  expect((await call(alias,'wrong',ip)).status).toBe(401);
  const before=await sessionCounts(),staffKeys=[staffIpKey(ip),'v2:global','v2:bounded:login'];
  const staffBefore=await Promise.all(staffKeys.map(limitCount));
  const verify=vi.spyOn(workspaceModel,'verifyPassword');
  try {
   for(const username of [alias,operator]){
    const direct=await call(username,'abc@123',ip);
    expect(direct.status).toBe(429);expect(direct.headers.getSetCookie()).toEqual([]);
    const unified=await signIn(username,ip);
    expect(unified.status).toBe(429);expect(unified.headers.getSetCookie()).toEqual([]);
   }
   expect(verify).not.toHaveBeenCalled();
   expect(await sessionCounts()).toEqual(before);
   expect(await Promise.all(staffKeys.map(limitCount))).toEqual(staffBefore);
   expect(await windows(alias,ip)).toEqual([{id:key,data:{count:threshold-1,expires}}]);
   expect((await windows(operator,ip)).map(row=>row.data.count)).toEqual([1,1]);
   await pool.query("UPDATE tschutes_v2_documents SET data=jsonb_set(data,'{expires}',to_jsonb($2::text)) WHERE kind='production-login-failure' AND id=$1",[key,'2000-01-01T00:00:00.000Z']);
   const accepted=await signIn(operator,ip,'','abc@123');expect(accepted.status).toBe(200);
   expect((await accepted.json()).user.username).toBe(operator);
   expect(verify).toHaveBeenCalledTimes(1);
   expect(await windows(operator,ip)).toEqual([]);expect(await windows(alias,ip)).toEqual([]);
   expect(await Promise.all(staffKeys.map(limitCount))).toEqual(staffBefore);
  } finally {verify.mockRestore();}
 });
 it('leaves both preexisting Associate windows untouched across successful Staff fallbacks',async()=>{
  const ip='203.0.113.42',username='person-3',alias='fallback-neutral@operator.test';await seedStaff(username);
  await setOperatorEmail(username,alias);
  expect((await call(username,'wrong',ip)).status).toBe(401);
  const account=sha256(alias),expires=new Date(Date.now()+60_000).toISOString();
  await pool.query("INSERT INTO tschutes_v2_documents(kind,id,data) VALUES('production-login-failure',$1,$3),('production-login-failure',$2,$3)",
   [`account:${account}`,`account-ip:${sha256(account+':'+sha256(ip))}`,{count:1,expires}]);
  const original=await windows(username,ip);expect(original.map(r=>r.data.count)).toEqual([1,1]);
  const legacy=await windows(alias,ip);expect(legacy.map(r=>r.data.count)).toEqual([1,1]);
  for(let i=0;i<10;i++)expect((await signIn(username,ip)).status).toBe(200);
  expect(await windows(username,ip)).toEqual(original);expect(await windows(alias,ip)).toEqual(legacy);
  expect(await limitCount(staffIpKey(ip))).toBe(10);
  const associate=await signIn(username,ip,'','abc@123');expect(associate.status).toBe(200);
  expect((await associate.json()).user.role).toBe('operator');expect(associate.headers.getSetCookie()).toHaveLength(1);
  expect(associate.headers.getSetCookie()[0]).toMatch(/^production_operator=.+Max-Age=14400; Secure$/);
  expect(await windows(username,ip)).toEqual([]);expect(await windows(alias,ip)).toEqual([]);
  expect(await limitCount(staffIpKey(ip))).toBe(10);
 });
 it('checks Associate throttles first and shares all existing Staff budgets with direct login',async()=>{
  const ip='203.0.113.43',username='fallback-throttle-staff';await seedStaff(username);
  for(let i=0;i<8;i++)expect((await call(username,'wrong',ip)).status).toBe(401);
  const original=await windows(username,ip);expect(original.map(r=>r.data.count)).toEqual([8,8]);
  const before=await sessionCounts();
  const locked=await signIn(username,ip);expect(locked.status).toBe(429);expect(locked.headers.getSetCookie()).toEqual([]);
  expect(await limitCount(staffIpKey(ip))).toBe(0);expect(await windows(username,ip)).toEqual(original);
  const staffIp='203.0.113.44',keys=[staffIpKey(staffIp),'v2:global','v2:bounded:login'];
  const ceilings=[12,3000,200];
  for(const [i,key] of keys.entries()){
   await setLimit(key,ceilings[i]);
   const blocked=await signIn(username,staffIp);expect(blocked.status).toBe(429);expect(blocked.headers.getSetCookie()).toEqual([]);
   expect((await blocked.json()).error).toBe('Too many attempts. Please try again later.');
   expect(await limitCount(key)).toBe(ceilings[i]+1);
   const direct=await request('login',{username,password},staffIp);expect(direct.status).toBe(429);
   expect(await limitCount(key)).toBe(ceilings[i]+2);
   await setLimit(key,0);
  }
  expect(await windows(username,ip)).toEqual(original);expect(await windows(username,staffIp)).toEqual(original.filter(row=>row.id.startsWith('account:')));
  expect(await sessionCounts()).toEqual(before);
 });
 it('counts each dual rejection once without creating sessions and leaves the direct realms independent',async()=>{
  const ip='203.0.113.45',username='fallback-inactive-staff';await seedStaff(username,{active:false});
  const suspended='fallback-suspended-staff';await seedStaff(suspended,{suspendedAt:'2026-01-01T00:00:00Z'});
  const before=await sessionCounts(),generic={error:'Username or password is incorrect.'};
  for(const name of [username,suspended,'fallback-unknown']){
   const r=await signIn(name,ip);expect(r.status).toBe(401);expect(await r.json()).toEqual(generic);expect(r.headers.getSetCookie()).toEqual([]);
   expect((await windows(name,ip)).map(row=>row.data.count)).toEqual([1,1]);
  }
  const repeat=await signIn(username,ip);expect(repeat.status).toBe(401);expect((await windows(username,ip)).map(row=>row.data.count)).toEqual([2,2]);
  expect(await limitCount(staffIpKey(ip))).toBe(4);
  const badge=await request('production-login?username=person-2',{username:suspended,password},ip);expect(badge.status).toBe(401);expect(badge.headers.getSetCookie()).toEqual([]);
  const direct=await request('login',{username:suspended,password},ip);expect(direct.status).toBe(403);expect((await direct.json()).error).toContain('Suspended Role');
  expect((await request('login',{username:'person-2',password:'abc@123'},ip)).status).toBe(401);
  const crossOrigin=await request('production-workspace-login',{username:suspended,password},ip,'',{Origin:'https://foreign.test'});expect(crossOrigin.status).toBe(403);
  expect(await limitCount(staffIpKey(ip))).toBe(6);expect(await sessionCounts()).toEqual(before);
  const directBadge=await request('production-login?username=person-2',{username:'person-2',password:'abc@123'},ip);
  expect(directBadge.status).toBe(200);expect((await directBadge.json()).user.role).toBe('operator');
  expect(directBadge.headers.getSetCookie()).toEqual([expect.stringMatching(/^production_operator=.+Max-Age=14400; Secure$/)]);
  expect(await limitCount(staffIpKey(ip))).toBe(6);
  const active='direct-only-staff';await seedStaff(active);
  const explicit=await request('login',{username:active,password},ip);
  expect(explicit.status).toBe(200);expect((await explicit.json()).user.username).toBe(active);
  expect(explicit.headers.getSetCookie()).toEqual([expect.stringMatching(/^tschutes_workspace=.+Max-Age=14400; Secure$/)]);
  expect(await limitCount(staffIpKey(ip))).toBe(7);
 });
 it('rolls back Staff issuance and reports service failure if Associate revocation fails',async()=>{
  const ip='203.0.113.46',username='fallback-infrastructure';await seedStaff(username);
  const associate=await call('person-4');expect(associate.status).toBe(200);
  const oldCookie=associate.headers.getSetCookie()[0].split(';')[0],before=await sessionCounts();
  const log=vi.spyOn(console,'error').mockImplementation(()=>{});
  failAssociateRevocation=true;
  try {
   const response=await signIn(username,ip,oldCookie);
   expect(response.status).toBe(503);expect(response.headers.getSetCookie()).toEqual([]);
   expect((await response.json()).error).toContain('Service temporarily unavailable.');
  } finally {failAssociateRevocation=false;log.mockRestore();}
  expect(await sessionCounts()).toEqual(before);expect(await windows(username,ip)).toEqual([]);
  const catalog=await request('production-catalog',{},ip,oldCookie);
  expect((await catalog.json()).user.username).toBe('person-4');
 });
});
