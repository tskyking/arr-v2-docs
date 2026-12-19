/** Local-only Chromium regression. From backend: node --import tsx services/api/src/access/workspace/production-allocation-browser-check.mjs */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import {productionAllocations,DEFAULT_ALLOCATION_PROFILE} from './production-allocations.js';
const pub = new URL('../public/', import.meta.url);
const stages = ['Receiving and Sorting','Cleaning / Decontamination','Inspection','Functional Testing','Repair / Reassembly','Final Quality Review','Packaging'];
const products=['Product One','Product Two'].map((name,i)=>({id:`p${i}`,name,active:true,common:true,aliases:[]}));
const operators=Array.from({length:30},(_,i)=>({id:`op${i}`,username:`op${i}`,displayName:`Associate ${i+1}`}));
const range={from:'2026-12-08',to:'2026-12-18'};
const fgi=family=>family===products[0].name?8000:6000;
function preview({family,from,to,profileOverrides},omitFirst=false){
 const prior=saved.get(key({family,from,to}));
 return {family,from,to,fgi:fgi(family),revision:prior?.revision??0,fingerprint:`fingerprint-${family}`,operations:stages.map((operation,j)=>{
  const previous=prior?.operations.find(v=>v.operation===operation),profile=profileOverrides?.find(v=>v.operation===operation),priorAllocations=previous?.allocations??[],eligible=omitFirst&&operation==='Packaging'?operators.slice(1):operators;
  return {operation,lagDays:profile?.lagDays??j,localScrapRateBps:profile?.localScrapRateBps??0,sourceWindow:{from,to},target:fgi(family),canAllocate:true,priorAllocations,associates:eligible.map((op,i)=>({operator:op.id,username:op.username,hours:10,gatePasses:null,priorAllocated:priorAllocations.find(row=>row.operator===op.id)?.allocated??null,proposed:Math.floor(fgi(family)/eligible.length)+(i<fgi(family)%eligible.length?1:0)}))};
 })};
}
let mode='ok', hold, lastRequest, httpRequests=[], errors=[], saved=new Map();
const manager={id:'manager',username:'manager',role:'manager',forms:['arr'],active:true};
let docs, unorderedCalculation;
const tx={
 async get(kind,id){return structuredClone(docs.get(`${kind}:${id}`));},
 async list(kind){return [...docs].filter(([key])=>key.startsWith(`${kind}:`)).map(([,value])=>structuredClone(value));},
 async productionShiftsForDates(from,to){return (await this.list('production-shift')).filter(shift=>shift.workDate>=from&&shift.workDate<=to);},
 async put(kind,id,value){docs.set(`${kind}:${id}`,structuredClone(value));}
};
const service=(route,input)=>productionAllocations(tx,manager,`production-${route}`,input);
const boardRange={from:'2026-12-09',to:range.to};
async function seedReal({secondQuantity=100,missingPackaging=false}={}){
 docs=new Map();
 await service('fgi-save',{workDate:'2026-12-12',revision:0,provenance:'manual_demo',rows:[{family:products[0].name,quantity:200},{family:products[1].name,quantity:secondQuantity}]});
 for(const product of products)await tx.put('production-product',product.id,product);
 for(const [i,product] of products.entries())for(const operator of operators.slice(0,2)){
  const id=`${product.id}-${operator.id}`;
  await tx.put('production-shift',id,{id,revision:1,workDate:'2026-12-12',operator:operator.id,username:operator.username,
   segments:DEFAULT_ALLOCATION_PROFILE.filter(({operation})=>!(i===1&&missingPackaging&&operation==='Packaging')).map(({operation},j)=>({
    id:`${id}-${j}`,kind:'production',product:product.name,stage:operation,start:`2026-12-12T0${j+1}:00:00Z`,end:`2026-12-12T0${j+2}:00:00Z`
   }))});
 }
}
const key=({family,from,to})=>JSON.stringify([family,from,to]);
const server=createServer(async (req,res)=>{
 try{
 const pathname=new URL(req.url,'http://localhost').pathname;
 if(!pathname.startsWith('/v2/')){
   const filename=pathname.slice(1);
   if(!['production.html','production.css','production.js','station-qr.js'].includes(filename)){res.writeHead(404).end();return;}
   const mime=filename.endsWith('.js')?'application/javascript':filename.endsWith('.css')?'text/css':'text/html';
   res.writeHead(200,{'Content-Type':mime}).end(await readFile(new URL(filename,pub)));return;
 }
 let body='';for await(const chunk of req) body+=chunk;
 const input=JSON.parse(body||'{}'), route=pathname.replace('/v2/production-','');
 const send=(value,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
 httpRequests.push({route,input});
 if(docs&&['allocation-board','allocation-expand','allocation-calculate','allocation-run-save'].includes(route)){
   let result;
   try{result=await service(route,input);}catch(error){return send({error:error.message},error.status||400);}
   if(mode==='range-pending'&&route==='allocation-board'){hold=()=>send(result);return;}
   if(mode==='reverse-operations'&&route==='allocation-calculate'){
     unorderedCalculation={...result,operations:[...result.operations].reverse()};return send(unorderedCalculation);
   }
   return send(result);
 }
 switch(route){
   case 'catalog': return send({user:{id:'manager',username:'manager',role:'manager',forms:['arr'],active:true},operators,products,forms:[],config:{teams:['Team A'],crewAssignments:{}},capabilities:{operationalManager:true}});
   case 'product-list': return send({products});
   case 'shift-presence': return send({shifts:[]});
   case 'shift-list': return send({shifts:[],readiness:[],canManage:true,productHours:{}});
   case 'fgi-list': return send({fgi:[{workDate:input.from,revision:1,provenance:'manual_demo',rows:products.map(p=>({family:p.name,quantity:fgi(p.name)}))}]});
   case 'fgi-rate-profile-get': return send({profile:{revision:1,defaultUnitsPerHour:4.667,rates:[]}});
   case 'fgi-work-context-summary': return send({products:[]});
   case 'allocation-list': return send({allocations:[]});
   case 'allocation-board': return send({from:input.from,to:input.to,products:products.map(p=>({family:p.name,fgi:fgi(p.name),allocatedOperations:0,totalOperations:7,remainingOperations:7}))});
   case 'allocation-expand': return send(preview(input));
   case 'allocation-run-save': {
     const reply=()=>{const run={revision:input.revision+1,fingerprint:input.fingerprint,operations:input.operations};saved.set(key(input),run);return send({run});};
     if(mode==='save-pending'){hold=reply;return;}return reply();
   }
   case 'allocation-calculate': {
     lastRequest=input;
     if(mode==='headers-pending') {hold=()=>send({...preview(input),fgi:9000});return;}
     if(mode==='valid-pending') {hold=()=>send(preview(input));return;}
     if(mode==='matching-proposals') {
       const result=preview(input),[first,second]=result.operations.at(-1).associates;
       first.proposed=202;second.proposed=198;return send(result);
     }
     if(mode==='changed-eligibility') return send(preview(input,true));
     if(mode==='body-pending') {const json=JSON.stringify({...preview(input),fgi:9000});res.writeHead(200,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(json)}).write(json.slice(0,40));hold=()=>res.end(json.slice(40));return;}
     if(mode==='503-json') return send({error:'Fixture service unavailable'},503);
     if(mode==='502-html') return res.writeHead(502,{'Content-Type':'text/html'}).end('<h1>Bad Gateway</h1>');
     if(mode==='200-bad-shape') return send({});
     if(mode==='200-bad-row') {const result=preview(input);delete result.operations[0].associates;return send(result);}
     if(mode==='200-wrong-family') return send({...preview(input),family:'Product One'});
     if(mode==='200-wrong-range') return send({...preview(input),to:'2026-12-19'});
     if(mode==='socket-closed') {res.writeHead(200,{'Content-Type':'application/json'}).write('{');setTimeout(()=>res.destroy(),50);return;}
     return send(preview(input));
   }
   default: return send({});
 }
 }catch(e){errors.push(String(e));res.destroy();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHROMIUM_CHANNEL||'chrome'});
const ctx=await browser.newContext({viewport:{width:1400,height:900},reducedMotion:'reduce'});
await ctx.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
const page=await ctx.newPage();page.setDefaultTimeout(6000);
const pageErrors=[];page.on('pageerror',e=>pageErrors.push(e.message));
let responses=[],finished=[],failures=[];
page.on('response',r=>{if(r.url().endsWith('allocation-calculate'))responses.push(r.status());});
page.on('requestfinished',r=>{if(r.url().endsWith('allocation-calculate'))finished.push(r.url());});
page.on('requestfailed',r=>{if(r.url().endsWith('allocation-calculate'))failures.push(r.failure()?.errorText);});
const state=()=>page.evaluate(()=>({busy:S.busy,dirty:[...allocationDirty()],scopeDirty:X.dirty,notice:$('#notice').textContent}));
const idle=()=>page.waitForFunction(()=>!S.busy);
const calc=(i)=>page.locator(`[data-allocation-detail="${i}"] [data-calculate-allocation]`);
const save=(i)=>page.locator(`[data-allocation-detail="${i}"] [data-save-allocation-run]`);
const reason=(i)=>page.locator(`[data-allocation-detail="${i}"] [name=allocationReason]`);
const amounts=(i)=>page.locator(`[data-allocation-detail="${i}"] [data-allocation-input]`);
const lags=(i)=>page.locator(`[data-allocation-detail="${i}"] [data-lag-days]`);
const opened=(i)=>page.locator(`[data-expand-allocation="${i}"]`);
const calcCount=()=>httpRequests.filter(r=>r.route==='allocation-calculate').length;
const tick=ms=>new Promise(r=>setTimeout(r,ms));
async function until(cond){for(let i=0;i<150;i++){if(cond())return;await tick(20);}throw Error('fixture timed out');}
async function assertDraft(value,expectedAmount){assert.equal(await reason(1).inputValue(),value);assert.equal(await amounts(1).first().inputValue(),expectedAmount);assert((await state()).dirty.includes(products[1].name));}
async function openBoard(){
 await page.goto(origin+'/production.html');await idle();
 await page.getByRole('button',{name:'FGI & allocations'}).click();await idle();
 await page.locator('#allocation-range [name=from]').fill(range.from);await page.locator('#allocation-range [name=to]').fill(range.to);await page.getByRole('button',{name:'Apply range'}).click();await idle();
}
async function fresh(){
 saved.clear();await openBoard();
 await opened(0).click();await idle();await calc(0).click();await idle();await reason(0).fill('Product One reviewed');
 await opened(1).click();await idle();await reason(1).fill('Product Two draft');await lags(1).first().fill('8');
 assert.equal(await amounts(1).count(),210);assert.equal(await page.locator('[data-allocation-detail="1"] .allocation-operation-card.revealed').count()>0,true);
}
const status=i=>page.locator(`[data-allocation-detail="${i}"] [role=status]`);
async function heldSave() {
 await fresh();
 mode='save-pending';hold=undefined;
 await save(0).click();await until(()=>!!hold);
 const count=calcCount();
 assert.equal(await calc(1).isDisabled(),true,'Calculate must not look clickable while a sibling Save owns the workspace');
 await expect(status(1)).toContainText(/Saving.*Product One/);
 await expect(reason(0)).toBeDisabled({timeout:1500});
 await calc(1).click({force:true});
 assert.equal(calcCount(),count);
 await assertDraft('Product Two draft','');
 hold();await idle();
 await expect(calc(1)).toBeEnabled();
 await expect(page.locator('[data-allocation-product="0"] .allocation-product-summary')).toContainText('7 / 7');
 await assertDraft('Product Two draft','');
 mode='ok';await calc(1).click();await idle();
 assert.equal(calcCount(),count+1);
 await assertDraft('Product Two draft','200');
}
async function deadline(scenario,ignoreAbort=false) {
 await fresh();await page.clock.install();
 if(ignoreAbort)await page.evaluate(()=>{
  // Let the real HTTP response finish despite the abort, to exercise the late-result guard.
  const original=window.fetch;
  window.fetch=(url,options)=>{
   if(url==='v2/production-allocation-calculate'){
    window.fetch=original;
    return original(url,{...options,signal:undefined});
   }
   return original(url,options);
  };
 });
 mode=scenario;hold=undefined;responses=[];finished=[];failures=[];
 const count=calcCount();
 try {
  await calc(1).click();await until(()=>!!hold);
  if(scenario==='body-pending')await until(()=>responses.length===1);
  assert.deepEqual(responses,scenario==='body-pending'?[200]:[]);
  assert.equal(finished.length,0);
  await expect(status(1)).toContainText(/Calculating.*Product Two/);
  await expect(calc(1)).toBeDisabled();
  await assertDraft('Product Two draft','');
  const late=hold;
  await page.clock.fastForward(31000);
  await expect(status(1)).toContainText(/timed out.*Calculate/i,{timeout:1500});
  await expect(calc(1)).toBeEnabled();await expect(save(1)).toBeDisabled();
  if(!ignoreAbort)await until(()=>failures.length===1);
  assert.equal(calcCount(),count+1,'a timeout never retries automatically');
  await assertDraft('Product Two draft','');
  mode='ok';await calc(1).click();await idle();
  assert.equal(calcCount(),count+2);
  await assertDraft('Product Two draft','200');
  late();
  if(ignoreAbort)await until(()=>finished.length===2);
  await page.clock.runFor(100);
  await assertDraft('Product Two draft','200');
  await expect(page.locator('[data-allocation-detail="1"] .allocation-run-summary')).toContainText('6,000');
  await expect(save(1)).toBeEnabled();
 } finally {await page.clock.resume();}
}
async function invalidReplies() {
 await fresh();await calc(1).click();await idle();
 await amounts(1).first().fill('201');await lags(1).first().fill('9');
 for(const scenario of ['200-wrong-family','200-wrong-range','200-bad-shape','200-bad-row','503-json','502-html','socket-closed']){
  mode=scenario;
  const before=calcCount();await calc(1).click();await idle();
  assert.equal(calcCount(),before+1);
  await expect(status(1)).toContainText(scenario.startsWith('200')?/invalid.*Calculate/i:/Calculate/i);
  await assertDraft('Product Two draft','201');
  assert.equal(await lags(1).first().inputValue(),'9');
  await expect(save(1)).toBeDisabled();await expect(calc(1)).toBeEnabled();
 }
}
async function draftRecalculation(){
 await fresh();await calc(1).click();await idle();
 await amounts(1).first().fill('201');await amounts(1).nth(1).fill('199');
 mode='valid-pending';hold=undefined;await calc(1).click();await until(()=>!!hold);
 await reason(1).fill('Newer reason');await amounts(1).first().fill('202');await amounts(1).nth(1).fill('198');
 hold();await idle();
 await assertDraft('Newer reason','202');
 assert.equal(await amounts(1).nth(1).inputValue(),'198');await expect(save(1)).toBeEnabled();
 hold=undefined;await calc(1).click();await until(()=>!!hold);
 await lags(1).first().fill('9');hold();await idle();
 await expect(status(1)).toContainText(/assumptions changed.*Calculate/i);
 await assertDraft('Newer reason','202');assert.equal(await lags(1).first().inputValue(),'9');
 await expect(save(1)).toBeDisabled();
 mode='ok';await calc(1).click();await idle();
 assert.deepEqual({family:lastRequest.family,from:lastRequest.from,to:lastRequest.to}, {family:'Product Two',...range});
 assert.equal(lastRequest.profileOverrides.find(v=>v.operation==='Packaging').lagDays,9);
 await assertDraft('Newer reason','202');await expect(save(1)).toBeEnabled();
 mode='matching-proposals';await calc(1).click();await idle();
 mode='ok';await calc(1).click();await idle();
 await assertDraft('Newer reason','202');
 mode='changed-eligibility';await calc(1).click();await idle();
 await expect(status(1)).toContainText(/no longer eligible.*draft was kept/i);
 await assertDraft('Newer reason','202');await expect(save(1)).toBeDisabled();
 mode='ok';await calc(1).click();await idle();await expect(save(1)).toBeEnabled();
 await save(1).click();await idle();
 assert.equal(saved.get(key({...range,family:'Product Two'})).operations.at(-1).allocations[0].allocated,202);
}
async function savedAttribution(){
 await fresh();await calc(1).click();await idle();
 await amounts(1).first().fill('201');await amounts(1).nth(1).fill('199');
 await save(1).click();await idle();
 const record=structuredClone(saved.get(key({...range,family:'Product Two'}))),writes=()=>httpRequests.filter(r=>r.route==='allocation-run-save').length,before=writes();
 page.once('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:'Apply range'}).click();await idle();await opened(1).click();await idle();
 await calc(1).click();await idle();
 assert.equal(await amounts(1).first().inputValue(),'201');
 assert.equal(await amounts(1).nth(1).inputValue(),'199');
 mode='changed-eligibility';await calc(1).click();await idle();
 await expect(status(1)).toContainText(/previously attributed.*no longer eligible/i);
 await expect(save(1)).toBeDisabled();
 await reason(1).fill('Reviewed the changed eligibility');
 await amounts(1).first().fill('400');
 await expect(save(1)).toBeEnabled();
 let confirmation;
 page.once('dialog',dialog=>{confirmation=dialog.message();return dialog.dismiss();});
 await save(1).click();await idle();
 assert.match(confirmation,/previously attributed associate/i);
 assert.equal(writes(),before);
 assert.deepEqual(saved.get(key({...range,family:'Product Two'})),record);
}
async function rangeKeepsNewEdits(){
 await seedReal();await openBoard();
 await opened(0).click();await idle();await calc(0).click();await idle();
 await opened(1).click();await idle();await reason(1).fill('Draft before discard consent');
 const apply=page.getByRole('button',{name:'Apply range'});
 await page.locator('#allocation-range [name=from]').fill(boardRange.from);
 const before=httpRequests.length;
 page.once('dialog',dialog=>dialog.dismiss());await apply.click();await idle();
 assert.equal(httpRequests.length,before,'declining discard must send no range request');
 mode='range-pending';hold=undefined;
 page.once('dialog',dialog=>dialog.accept());await apply.click();await until(()=>!!hold);
 assert.deepEqual(httpRequests.at(-1),{route:'allocation-board',input:boardRange});
 await reason(1).fill('Edited again after confirming');
 const amount=await amounts(0).first().inputValue();
 await amounts(0).first().fill(String(Number(amount)+1));
 hold();await idle();
 await expect(reason(1)).toHaveValue('Edited again after confirming',{timeout:1500});
 await expect(amounts(0).first()).toHaveValue(String(Number(amount)+1));
 assert.deepEqual((await state()).dirty.sort(),products.map(p=>p.name).sort());
 assert.equal(await page.evaluate(()=>X.allocationBoard.from),range.from);
 await expect(page.locator('#notice')).toContainText(/edited.*range/i);
 mode='ok';page.once('dialog',dialog=>dialog.accept());await apply.click();await idle();
 assert.equal(await page.evaluate(()=>X.allocationBoard.from),boardRange.from);
 assert.deepEqual((await state()).dirty,[]);
 await expect(reason(1)).toHaveCount(0);
}
async function validatesAssumptions(){
 await seedReal();await openBoard();await opened(1).click();await idle();
 await calc(1).click();await idle();await reason(1).fill('Verified assumptions');
 const amount=await amounts(1).first().inputValue();
 const lag=lags(1).first(),scrap=page.locator('[data-allocation-detail="1"] [data-scrap-rate]').first();
 const before=calcCount();
 for(const [field,values,feedback] of [[lag,['','0.5','-1','366'],/lag days/i],[scrap,['','0.001','-0.01','100'],/scrap/i]]){
  for(const value of values){
   await field.fill(value);await calc(1).click();await idle();
   assert.equal(calcCount(),before,`invalid assumption ${JSON.stringify(value)} sent a calculation`);
   await expect(status(1)).toContainText(feedback);
   await expect(field).toHaveValue(value);
   await assertDraft('Verified assumptions',amount);
   await expect(save(1)).toBeDisabled();
  }
  await field.fill('0');
 }
 await calc(1).click();await idle();
 assert.equal(calcCount(),before+1);
 assert.deepEqual(httpRequests.at(-1).input.profileOverrides.find(op=>op.operation==='Packaging'),{operation:'Packaging',lagDays:0,localScrapRateBps:0});
 await expect(save(1)).toBeEnabled();
 await save(1).click();await idle();
 const [run]=await tx.list('production-allocation-run');
 assert.equal(run.adjustmentReason,'Verified assumptions');
 assert.equal(run.operations.at(-1).lagDays,0);
 assert.equal(run.operations.at(-1).localScrapRateBps,0);
}
const finalOperations=preview=>preview.operations.map(({operation,target,associates})=>({
 operation,target,allocations:associates.map(({operator,proposed})=>({operator,allocated:proposed}))
}));
async function zeroTargetNeedsLabor(){
 await seedReal({secondQuantity:0,missingPackaging:true});await openBoard();await opened(1).click();await idle();
 await calc(1).click();await idle();await reason(1).fill('Zero FGI reviewed');
 const input=httpRequests.at(-1).input,preview=await service('allocation-calculate',input);
 assert.equal(preview.operations.filter(op=>!op.canAllocate).length,1);
 assert.equal(preview.operations.at(-1).target,0);
 assert.deepEqual(preview.operations.at(-1).associates,[]);
 await assert.rejects(service('allocation-run-save',{...input,revision:preview.revision,fingerprint:preview.fingerprint,
  operations:finalOperations(preview),adjustmentReason:'Zero FGI reviewed'}),/positive eligible production time/);
 await expect(page.locator('[data-allocation-detail="1"] [data-allocation-operation="Packaging"]')).toContainText(/No completed production hours/);
 await expect(save(1)).toBeDisabled({timeout:1200});
 const writes=()=>httpRequests.filter(r=>r.route==='allocation-run-save').length,before=writes();
 await save(1).click({force:true});await idle();
 assert.equal(writes(),before);
 assert.deepEqual(await tx.list('production-allocation-run'),[]);
 // Explicit zero remains saveable when all operations have eligible labor.
 await seedReal({secondQuantity:0});
 await calc(1).click();await idle();await expect(save(1)).toBeEnabled();
 await save(1).click();await idle();
 assert.equal(writes(),before+1);
 const [run]=await tx.list('production-allocation-run');
 assert.equal(run.fgi,0);
 assert(run.operations.every(op=>op.target===0&&op.allocations.length===2&&op.allocations.every(row=>row.allocated===0)));
}
async function rejectsReversedOperations(){
 await seedReal();await openBoard();await opened(1).click();await idle();await calc(1).click();await idle();
 await reason(1).fill('Reviewed in correct order');
 await amounts(1).first().fill('51');await amounts(1).nth(1).fill('49');await lags(1).first().fill('1');
 const cards=page.locator('[data-allocation-detail="1"] [data-allocation-operation]');
 const order=()=>cards.evaluateAll(elements=>elements.map(el=>el.dataset.allocationOperation));
 const processOrder=DEFAULT_ALLOCATION_PROFILE.map(op=>op.operation),displayOrder=[...processOrder].reverse();
 assert.deepEqual(await order(),displayOrder);
 mode='reverse-operations';unorderedCalculation=undefined;
 await calc(1).click();await idle();
 const input=httpRequests.at(-1).input,genuine=await service('allocation-calculate',input);
 assert.deepEqual(unorderedCalculation,{...genuine,operations:[...genuine.operations].reverse()});
 assert.deepEqual(genuine.operations.map(op=>op.operation),processOrder);
 await assert.rejects(service('allocation-run-save',{...input,revision:genuine.revision,fingerprint:genuine.fingerprint,
  operations:finalOperations(unorderedCalculation),adjustmentReason:'Wrong order'}),/approved process order/);
 await expect(status(1)).toContainText(/invalid result.*Calculate/i,{timeout:1200});
 assert.deepEqual(await order(),displayOrder);
 await assertDraft('Reviewed in correct order','51');await expect(amounts(1).nth(1)).toHaveValue('49');
 await expect(lags(1).first()).toHaveValue('1');await expect(save(1)).toBeDisabled();
 mode='ok';await calc(1).click();await idle();
 assert.deepEqual(await order(),displayOrder);
 await expect(save(1)).toBeEnabled();await save(1).click();await idle();
 const {route,input:submitted}=httpRequests.at(-1);
 assert.equal(route,'allocation-run-save');
 assert.deepEqual(submitted.operations.map(op=>op.operation),processOrder);
 const [run]=await tx.list('production-allocation-run');
 assert.deepEqual(run.operations.map(op=>op.operation),processOrder);
 assert.deepEqual(run.operations.at(-1).allocations.map(row=>row.allocated),[51,49]);
}
async function mixedGateColumns(){
 await seedReal();
 for(const [i,operator] of operators.slice(0,2).entries()){
  const id=`${products[1].id}-${operator.id}`,shift=await tx.get('production-shift',id),pack=shift.segments.at(-1);
  pack.reportedMoves=i===0?0:null;
  shift.segments.push({...pack,id:`${id}-sim`,start:pack.end,end:'2026-12-12T09:30:00Z',countSource:'simulated',reportedMoves:i===0?83:0,extras:{interruptionMinutes:30}});
  await tx.put('production-shift',id,shift);
 }
 const card=page.locator('[data-allocation-detail="1"] [data-allocation-operation="Packaging"]');
 const writes=()=>httpRequests.filter(r=>r.route==='allocation-run-save').length,before=writes();
 await openBoard();await opened(1).click();await idle();
 await expect(card.locator('th')).toHaveText(['Mfg. Associate','Eligible hours','Gate Passes','Sim Gate Passes','Prior Manager Allocation','Manager allocation']);
 const cells=()=>card.locator('tbody tr').evaluateAll(rows=>rows.map(row=>Array.from(row.cells).slice(1,5).map(cell=>cell.textContent)));
 const unsaved=[['2.00','0','83','—'],['2.00','Not counted','0','—']];
 assert.deepEqual(await cells(),unsaved);
 await calc(1).click();await idle();assert.deepEqual(await cells(),unsaved);
 const [first,second]=await card.locator('[data-allocation-input]').all();
 await expect(first).toHaveValue('50');await expect(second).toHaveValue('50');
 await first.fill('49');await second.fill('51');await reason(1).fill('Review the separate gate context');
 await expect(save(1)).toBeEnabled();assert.equal(writes(),before);assert.deepEqual(await tx.list('production-allocation-run'),[]);
 await save(1).click();await idle();assert.equal(writes(),before+1);
 const [run]=await tx.list('production-allocation-run');
 assert.deepEqual(run.operations.at(-1).allocations.map(row=>row.allocated),[49,51]);
 assert.deepEqual((await service('allocation-expand',{...range,family:products[1].name})).operations.at(-1).associates.map(row=>[row.gatePasses,row.simGatePasses,row.priorAllocated]),[[0,83,49],[null,0,51]]);
}
const cases={heldSave,headers:()=>deadline('headers-pending'),body:()=>deadline('body-pending'),late:()=>deadline('headers-pending',true),invalidReplies,draftRecalculation,savedAttribution,rangeKeepsNewEdits,validatesAssumptions,zeroTargetNeedsLabor,rejectsReversedOperations,mixedGateColumns};
try {
 const selected=process.argv.slice(2);
 for(const name of selected.length?selected:Object.keys(cases)) {
  mode='ok';docs=undefined;await cases[name]();console.log(`PASS ${name}`);
 }
 assert.deepEqual(pageErrors,[]);assert.deepEqual(errors,[]);
} finally {await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
