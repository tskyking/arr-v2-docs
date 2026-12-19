import {describe,it,expect,beforeEach,vi} from 'vitest';
import {settingsRoutes} from '../workspace/production-settings.js';
import {initialDefinition} from '../workspace/production-forms.js';
import {shiftRoutes,allocationSources,allocationSourcesForDates,allocationSourcesForWindows,shiftWorkDate} from '../workspace/production-shifts.js';
import type {WorkspaceTx} from '../workspace/store.js';
import type {User} from '../workspace/model.js';
// Clone-on-read models transaction isolation: rejected actions never mutate persisted state.
class MemoryTx { rows=new Map<string,any>();presenceCalls:any[]=[]; async get(k:string,id:string){return structuredClone(this.rows.get(k+':'+id));} async getMany(k:string,ids:string[]){return new Map(ids.flatMap(id=>this.rows.has(k+':'+id)?[[id,structuredClone(this.rows.get(k+':'+id))]]:[]));} async put(k:string,id:string,v:any){this.rows.set(k+':'+id,structuredClone(v));} async putMany(k:string,docs:{id:string;data:unknown}[]){for(const {id,data} of docs)await this.put(k,id,data);} async removeMany(k:string,ids:string[]){for(const id of ids)await this.remove(k,id);} async remove(k:string,id:string){this.rows.delete(k+':'+id);} async list(k:string){return [...this.rows].filter(([key])=>key.startsWith(k+':')).map(([,v])=>structuredClone(v));} async productionShiftStartConflicts(workDate:string,operators:string[]){const conflicts=new Map<string,boolean>();for(const r of await this.list('production-shift'))if(operators.includes(r.operator)){if(r.workDate===workDate)conflicts.set(r.operator,true);else if(!conflicts.has(r.operator)&&r.segments.some((s:any)=>!s.end))conflicts.set(r.operator,false);}return conflicts;} async productionShiftPresence(from:string,to:string,teams:string[],hideClosed:boolean){this.presenceCalls.push({from,to,teams,hideClosed});return (await this.list('production-shift')).filter((r:any)=>r.workDate>=from&&r.workDate<=to&&(!teams.length||teams.includes(r.team))&&(!hideClosed||r.status!=='closed')).map((r:any)=>({id:r.id,revision:r.revision,operator:r.operator,username:r.username,workDate:r.workDate,shift:r.shift,team:r.team,status:r.status}));}}
class BoundedMemoryTx extends MemoryTx {
 async productionShiftsForDates(from:string,to:string){return (await this.list('production-shift')).filter(r=>r.workDate>=from&&r.workDate<=to);}
}
const user=(id:string,role:string,forms=['arr'])=>({id,username:id,role,forms,active:true} as User);
const manager=user('manager','manager'),managerTwo=user('manager-two','manager'),lead=user('lead','reviewer'),otherLead=user('other','reviewer'),owner=user('owner','owner'),admin=user('admin','admin');
const op={id:'person-1',username:'person-1'},other={id:'person-2',username:'person-2'};
const at=(h:number)=>`2026-10-01T${String(h).padStart(2,'0')}:00:00Z`;
const assigned={stage:'Cleaning / Decontamination',station:'W1',product:'Sleeves',productId:'sleeves'};
describe('continuous production shifts',()=>{
 let tx:BoundedMemoryTx;
 const call=(route:string,input:any={},u:User|undefined=undefined,o:any=op)=>shiftRoutes(tx as unknown as WorkspaceTx,u,o,route,input);
 const start=(extra:any={})=>call('production-shift-start',{workDate:'2026-10-01',shift:'day',team:'Team A',actualTime:at(8),assignment:assigned,...extra,data:{sopClarity:10,...extra.data}}).then(r=>r.shift);
 const action=async(r:any,a:string,extra:any={},u?:User,o:any=op)=>call('production-shift-action',{id:r.id,revision:r.revision,action:a,...(a==='end'?{confirmed:true}:{}),...extra},u,o);
 beforeEach(async()=>{tx=new BoundedMemoryTx();await tx.put('production-settings','main',{crewAssignments:{'person-1':{team:'Team A',leadIds:['lead'],managerIds:['manager','manager-two']},'person-2':{team:'Team A',leadIds:['other'],managerIds:['manager']}}});for(const u of [manager,managerTwo,lead,otherLead,owner,admin])await tx.put('user',u.id,u);await tx.put('production-product','sleeves',{id:'sleeves',name:'Sleeves',active:true,aliases:[]});await tx.put('production-form','arr',{identity:'production-demo-arr',version:'0.1.0',definition:initialDefinition('arr')});});
 it('preserves and validates default shift through crew settings saves',async()=>{
  await tx.put('production-operator','person-1',{...op,active:true});
  const input={revision:1,settings:{teams:['Team A','Team C'],cutoffHour:3,crewAssignments:{'person-1':{team:'Team C',defaultShift:'swing'}}}};
  const result=await settingsRoutes(tx as any,owner,'production-settings-save',input);
  expect(result).toBeDefined();
  if(!result)throw new Error('Expected production-settings-save result.');
  expect(result.settings.crewAssignments['person-1'].defaultShift).toBe('swing');
  input.revision=result.settings.revision;input.settings.crewAssignments['person-1'].defaultShift='invalid';await expect(settingsRoutes(tx as any,owner,'production-settings-save',input)).rejects.toThrow('Day or Swing');
 });
 it('defaults new shifts from configured crew but preserves a chosen shift override',async()=>{
  await tx.put('production-settings','main',{crewAssignments:{'person-1':{team:'Team C',defaultShift:'swing'}}});
  let s=await start({shift:undefined});expect(s.team).toBe('Team C');expect(s.shift).toBe('swing');s=(await action(s,'end',{actualTime:at(9)})).shift;
  const next=await start({workDate:'2026-10-02',actualTime:'2026-10-02T08:00:00Z',shift:'day'});expect(next.shift).toBe('day');expect((await call('production-shift-detail',{id:s.id})).shift.shift).toBe('swing');
 });
 it.each(['associate','demo_preselected'])('accepts %s readiness without inventing an SOP score',async(source)=>{
  const s=await start({sopReady:true,sopReadySource:source,data:{sopClarity:undefined}});
  expect(s.segments[0]).toMatchObject({kind:'production',sopReadySource:source});expect(s.data.sopClarity).toBeUndefined();expect(s.history[0].after.segments[0].sopReadySource).toBe(source);
 });
 it('accepts help without a score and still blocks production until approval',async()=>{
  const s=await start({needsReadiness:true,sopReady:false,data:{sopClarity:undefined}});expect(s.segments[0].kind).toBe('training');expect(s.data.sopClarity).toBeUndefined();await expect(action(s,'begin-work',{actualTime:at(9)})).rejects.toThrow('confirmation');
 });
 it('rejects false or string readiness without a score',async()=>{
  for(const sopReady of [false,'true',null])await expect(start({sopReady,data:{sopClarity:undefined}})).rejects.toThrow('Select your SOP');expect(await tx.list('production-shift')).toHaveLength(0);
 });
 it('allows waiting to production with explicit readiness and no score',async()=>{
  let s=await start({waitingForAssignment:true,data:{sopClarity:undefined}});s=(await action(s,'changeover',{actualTime:at(9),assignment:assigned,sopReady:true,sopReadySource:'associate',data:{}})).shift;expect(s.segments[1]).toMatchObject({kind:'production',sopReadySource:'associate'});expect(s.data.sopClarity).toBeUndefined();
 });
 it('preserves optional feedback typed at changeover without requiring end-phase answers or clearing earlier notes',async()=>{
  let s=await start({data:{note:'Keep earlier note'}});
  s=(await action(s,'changeover',{actualTime:at(10),assignment:{...assigned,stage:'Packaging'},data:{quality:8,experience:7,workedWell:'Shared feedback'}})).shift;
  expect(s.data).toMatchObject({note:'Keep earlier note',quality:8,experience:7,workedWell:'Shared feedback'});
  await expect(action(s,'end',{actualTime:at(12),data:{quality:99}})).rejects.toThrow('Invalid');
  s=(await action(s,'end',{actualTime:at(12),data:{}})).shift;expect(s.data.note).toBe('Keep earlier note');expect(s.data.quality).toBe(8);
  });
  it('lets an assigned Supervisor advance Test C in exact two-hour slices while preserving the product',async()=>{vi.useFakeTimers();vi.setSystemTime(new Date(at(13)));const exact=(hour:number)=>new Date(at(hour)).toISOString();try{let s=await start();s=(await action(s,'test-c-plus-two',{},manager)).shift;expect(s.segments).toHaveLength(2);expect(s.segments[0]).toMatchObject({stage:'Cleaning / Decontamination',product:'Sleeves',end:exact(10)});expect(s.segments[1]).toMatchObject({stage:'Inspection',product:'Sleeves',start:exact(10),end:null,sopReadySource:'demo_preselected'});expect(s.history.at(-1)).toMatchObject({by:'manager',action:'test-c-plus-two',reason:'This is a +2hour shift of steps for this associate for data collection during testing of other functions - not actual time worked on this station by this employee'});s=(await action(s,'test-c-plus-two',{},manager)).shift;expect(s.segments[1].end).toBe(exact(12));expect(s.segments[2]).toMatchObject({stage:'Functional Testing',product:'Sleeves',start:exact(12),end:null});await expect(action(s,'test-c-plus-two',{},manager)).rejects.toThrow('two hours');const current={...structuredClone(s),segments:[{...structuredClone(s.segments[0]),end:exact(10)},{...structuredClone(s.segments[1]),stage:'Packaging',station:'Packaging',start:exact(10),end:null}]};await tx.put('production-shift',current.id,current);const wrapped=(await action(current,'test-c-plus-two',{},manager)).shift;expect(wrapped.segments.at(-1)).toMatchObject({stage:'Receiving and Sorting',product:'Sleeves',start:exact(12)});}finally{vi.useRealTimers();}});
  it.each([
   ['day','2026-10-01T21:00:00Z','2026-10-02T00:00:00Z'],
   ['swing','2026-10-02T08:00:00Z','2026-10-02T11:00:00Z'],
  ] as const)('blocks Test C +2 when the two-hour boundary would pass the %s fixed close',async(shift:'day'|'swing',actualTime:string,currentTime:string)=>{vi.useFakeTimers();vi.setSystemTime(new Date(currentTime));try{const s=await start({shift,actualTime});await expect(action(s,'test-c-plus-two',{},manager)).rejects.toThrow('fixed shift close');expect((await tx.get('production-shift',s.id)).segments).toHaveLength(1);}finally{vi.useRealTimers();}});
  it('allows Test C +2 when its two-hour boundary lands exactly on the Day close',async()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-01T23:00:00Z'));try{const s=await start({actualTime:'2026-10-01T20:30:00Z'}),advanced=(await action(s,'test-c-plus-two',{},manager)).shift;expect(advanced.segments[0].end).toBe('2026-10-01T22:30:00.000Z');}finally{vi.useRealTimers();}});
  it('previews and confirms a manager-scoped Test C +n changeover for the visible in-progress shifts',async()=>{
   vi.useFakeTimers();vi.setSystemTime(new Date(at(13)));
   try{
    const first=await start(),second=(await call('production-shift-start',{workDate:'2026-10-01',shift:'day',team:'Team A',actualTime:at(8),assignment:assigned,data:{sopClarity:10}},undefined,other)).shift;
    const preview=await call('production-shift-test-c-bulk-preview',{hours:1.5,visibleShifts:[{id:first.id,revision:first.revision},{id:second.id,revision:second.revision}]},manager);
    expect(preview).toMatchObject({hours:1.5,advances:[{id:first.id,operator:'person-1',fromStage:'Cleaning / Decontamination',toStage:'Inspection'},{id:second.id,operator:'person-2',fromStage:'Cleaning / Decontamination',toStage:'Inspection'}],skips:[]});
    expect(Date.parse(preview.expiresAt)).toBeGreaterThan(Date.now());
    const result=await call('production-shift-test-c-bulk-confirm',{token:preview.token,excludedOperators:['person-2']},manager);
    expect(result.excluded).toEqual([{operator:'person-2',username:'person-2'}]);
    expect(result.advanced).toHaveLength(1);expect(result.advanced[0].operator).toBe('person-1');
    expect(result.advanced[0].segments[0].end).toBe('2026-10-01T09:30:00.000Z');
    expect(result.advanced[0].segments[1]).toMatchObject({stage:'Inspection',product:'Sleeves',start:'2026-10-01T09:30:00.000Z',end:null,sopReadySource:'demo_preselected'});
    expect(result.advanced[0].history.at(-1)).toMatchObject({action:'test-c-plus-n-bulk',by:'manager'});
    expect((await tx.get('production-shift',second.id)).segments).toHaveLength(1);
   }finally{vi.useRealTimers();}
  });
  it('opts visible associates out when +n has not elapsed or would pass the fixed close',async()=>{
   vi.useFakeTimers();vi.setSystemTime(new Date(at(13)));
   try{
    const first=await start(),second=(await call('production-shift-start',{workDate:'2026-10-01',shift:'day',team:'Team A',actualTime:at(12),assignment:assigned,data:{sopClarity:10}},undefined,other)).shift;
    let preview=await call('production-shift-test-c-bulk-preview',{hours:2,visibleShifts:[{id:first.id,revision:first.revision},{id:second.id,revision:second.revision}]},manager);
    expect(preview.advances.map((item:any)=>item.operator)).toEqual(['person-1']);expect(preview.skips).toEqual([{id:second.id,operator:'person-2',username:'person-2',reason:'The current station has not reached 2 hours.'}]);
    await call('production-shift-test-c-bulk-cancel',{token:preview.token},manager);
    const nearClose=structuredClone(await tx.get('production-shift',second.id));nearClose.segments[0].start='2026-10-01T21:00:00.000Z';await tx.put('production-shift',second.id,nearClose);vi.setSystemTime(new Date('2026-10-01T23:00:00.000Z'));
    preview=await call('production-shift-test-c-bulk-preview',{hours:2,visibleShifts:[{id:first.id,revision:first.revision},{id:second.id,revision:second.revision}]},manager);
    expect(preview.advances.map((item:any)=>item.operator)).toEqual(['person-1']);expect(preview.skips).toEqual([{id:second.id,operator:'person-2',username:'person-2',reason:'The changeover would pass the fixed shift close.'}]);
   }finally{vi.useRealTimers();}
  });
  it('rejects invalid or stale Test C +n bulk selections before changing any shift',async()=>{
   vi.useFakeTimers();vi.setSystemTime(new Date(at(13)));
   try{
    const first=await start(),second=(await call('production-shift-start',{workDate:'2026-10-01',shift:'day',team:'Team A',actualTime:at(8),assignment:assigned,data:{sopClarity:10}},undefined,other)).shift;
    for(const hours of [0,0.25,10,12.5,'2'])await expect(call('production-shift-test-c-bulk-preview',{hours,visibleShifts:[{id:first.id,revision:first.revision}]},manager)).rejects.toThrow('half-hour');
    await expect(call('production-shift-test-c-bulk-preview',{hours:1,visibleShifts:[{id:second.id,revision:second.revision}]},managerTwo)).rejects.toThrow('visible');
    const preview=await call('production-shift-test-c-bulk-preview',{hours:1,visibleShifts:[{id:first.id,revision:first.revision},{id:second.id,revision:second.revision}]},manager);
    const changed=structuredClone(await tx.get('production-shift',second.id));changed.revision+=1;await tx.put('production-shift',second.id,changed);
    await expect(call('production-shift-test-c-bulk-confirm',{token:preview.token,excludedOperators:[]},manager)).rejects.toThrow('changed after the preview');
    expect((await tx.get('production-shift',first.id)).segments).toHaveLength(1);
   }finally{vi.useRealTimers();}
  });
  it('lets the associate save one final feedback update after ending without changing the submitted timeline',async()=>{
  let s=await start();await expect(action(s,'feedback',{data:{workedWell:'Too soon'}})).rejects.toThrow('End the shift');s=(await action(s,'end',{actualTime:at(12)})).shift;expect(s.canAddFeedback).toBe(true);expect((await call('production-shift-detail',{id:s.id},manager)).shift.canAddFeedback).toBe(false);const timeline=structuredClone(s.segments);
  await expect(action(s,'feedback',{data:{reportedMoves:999}})).rejects.toThrow('Only the displayed End-of-Day feedback fields');
  s=(await action(s,'feedback',{data:{workedWell:'Team solved a fixture issue',recognition:'Thanks for the careful handoff'}})).shift;
  expect(s.status).toBe('submitted');expect(s.canAddFeedback).toBe(false);expect(s.segments).toEqual(timeline);expect(s.data).toMatchObject({workedWell:'Team solved a fixture issue',recognition:'Thanks for the careful handoff'});expect(s.data.reportedMoves).toBeUndefined();expect(s.history.at(-1).action).toBe('feedback');
  await expect(action(s,'feedback',{data:{workedWell:'Second update'}})).rejects.toThrow('already been saved');
  await expect(action(s,'feedback',{data:{workedWell:'Unauthorized'}},undefined,other)).rejects.toThrow('unavailable');
 });
 it('preserves actual and recorded timestamps, exact form snapshot, and one shift per work date',async()=>{const s=await start();expect(s.createdAt).not.toBe(at(8));expect(s.segments[0].start).toBe('2026-10-01T08:00:00.000Z');await tx.put('production-form','arr',{version:'0.1.1'});expect((await call('production-shift-detail',{id:s.id})).shift.formSnapshot.definition.fields[0].key).toBe('workDate');await expect(start()).rejects.toThrow('already exists');await expect(start({workDate:'2026-10-02'})).rejects.toThrow('existing open');});
 it('atomically moves boundaries and rejects overlaps, gaps, stale revisions, negative counts',async()=>{let s=await start();s=(await action(s,'changeover',{actualTime:at(10),assignment:{...assigned,stage:'Packaging'},reportedMoves:0})).shift;expect(s.segments[0].end).toBe(s.segments[1].start);expect(s.segments[0].reportedMoves).toBe(0);const bad=structuredClone(s.segments);bad[1].start=at(9);await expect(action(s,'correct',{segments:bad,reason:'fix'})).rejects.toThrow('shared boundary');expect((await call('production-shift-detail',{id:s.id})).shift.revision).toBe(s.revision);const good=structuredClone(s.segments);good[0].end=at(9);good[1].start=at(9);const next=(await action(s,'correct',{segments:good,reason:'Actual changeover'})).shift;expect(next.history.at(-1).before.segments[0].end).not.toBe(next.segments[0].end);await expect(action(s,'end',{actualTime:at(11)})).rejects.toThrow('changed');await expect(action(next,'end',{actualTime:at(11),reportedMoves:-1})).rejects.toThrow('nonnegative');});
 it('returns a fast non-closed presence projection and ranked net product hours for the applied window',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
  try{
   const base=await start();
   const segments=Array.from({length:11},(_,i)=>({
    ...base.segments[0],id:`segment-${i+1}`,product:`Product ${i+1}`,
    start:`2026-10-01T${String(8+Math.floor(i/6)).padStart(2,'0')}:${String((i%6)*10).padStart(2,'0')}:00.000Z`,
    end:i===10?null:`2026-10-01T${String(8+Math.floor((i+1)/6)).padStart(2,'0')}:${String(((i+1)%6)*10).padStart(2,'0')}:00.000Z`,
    extras:i===10?{countType:'not_counted',unit:'units',interruptionMinutes:20}:{countType:'not_counted',unit:'units'},
   }));
   await tx.put('production-shift',base.id,{...base,segments});
   const rankingMinutes=[120,119,118,117,116,115,114,113,112,60.49,60.1],rankingProducts=['Top 1','Top 2','Top 3','Top 4','Top 5','Top 6','Top 7','Top 8','Top 9','Zulu','Alpha'];
   await tx.put('production-shift','ranking-shift',{...base,id:'ranking-shift',operator:'person-2',username:'person-2',status:'closed',segments:rankingMinutes.map((minutes,i)=>{const start=Date.parse('2026-10-01T08:00:00.000Z')+i*1000;return{...base.segments[0],id:`ranking-${i}`,product:rankingProducts[i],start:new Date(start).toISOString(),end:new Date(start+minutes*60000).toISOString(),extras:{countType:'not_counted',unit:'units'}};})});
   await tx.put('production-shift','closed-shift',{...base,id:'closed-shift',status:'closed',segments:[{...segments[0],id:'closed-segment'}]});
   const presence=await call('production-shift-presence',{from:'2026-10-01',to:'2026-10-01',hideClosed:true},manager);
   expect(tx.presenceCalls).toEqual([{from:'2026-10-01',to:'2026-10-01',teams:[],hideClosed:true}]);
   expect(presence.shifts).toEqual([{id:base.id,revision:base.revision,operator:'person-1',username:'person-1',workDate:'2026-10-01',shift:'day',team:'Team A',status:'in_progress'}]);
   expect(JSON.stringify(presence)).not.toContain('segments');expect(JSON.stringify(presence)).not.toContain('formSnapshot');
   const hiddenList=await call('production-shift-list',{from:'2026-10-01',to:'2026-10-01',hideClosed:true},manager);expect(hiddenList.shifts.map((value:any)=>value.status)).toEqual(['in_progress']);expect(hiddenList.productHours['person-2'].items[9]).toEqual({product:'Zulu',minutes:60});
   const list=await call('production-shift-list',{from:'2026-10-01',to:'2026-10-01',hideClosed:false},manager);
   expect(list.productHours['person-1'].items).toHaveLength(10);expect(list.productHours['person-1'].hasMore).toBe(true);
   expect(list.productHours['person-1'].items[0]).toEqual({product:'Product 11',minutes:120});
   expect(list.productHours['person-2'].items[9]).toEqual({product:'Zulu',minutes:60});expect(list.productHours['person-2'].hasMore).toBe(true);
   const associateList=await call('production-shift-list',{from:'2026-10-01',to:'2026-10-01'});
   expect(associateList.productHours).toBeUndefined();
  }finally{vi.useRealTimers();}
 });
 it('assigned leads see shifts read-only and readiness authority follows current assignment',async()=>{let s=await start({needsReadiness:true,data:{recognition:'Private appreciation'}});const list=await call('production-shift-list',{from:'2026-10-01',to:'2026-10-01'},lead);expect(list.shifts).toHaveLength(1);expect(list.readiness).toHaveLength(1);expect(list.shifts[0].canCorrect).toBe(false);expect(JSON.stringify(list)).not.toContain('Private appreciation');const settings=await tx.get('production-settings','main');settings.crewAssignments['person-1'].leadIds=[];await tx.put('production-settings','main',settings);await expect(call('production-shift-detail',{id:s.id},lead)).rejects.toThrow('unavailable');s=(await action(s,'readiness-ready')).shift;await expect(action(s,'readiness-confirm',{},lead)).rejects.toThrow('unavailable');settings.crewAssignments['person-1'].leadIds=['other'];await tx.put('production-settings','main',settings);const confirmed=await action(s,'readiness-confirm',{},otherLead);expect(confirmed.shift.operator).toBe('person-1');s=(await call('production-shift-detail',{id:s.id})).shift;s=(await action(s,'begin-work',{actualTime:at(9)})).shift;s=(await action(s,'end',{actualTime:at(12),reportedMoves:100})).shift;const sources=await allocationSources(tx as any,'2026-10-01','sleeves','Cleaning / Decontamination');expect(sources).toHaveLength(1);expect(sources[0].minutes).toBe(180);expect(s.segments[0].kind).toBe('training');});
 it('revoking ARR form access removes assigned Lead shift and readiness access',async()=>{const s=await start({needsReadiness:true}),revoked={...lead,forms:[]};expect((await call('production-shift-list',{from:'2026-10-01',to:'2026-10-01'},revoked)).shifts).toEqual([]);await expect(call('production-shift-detail',{id:s.id},revoked)).rejects.toThrow('unavailable');await expect(action(s,'readiness-confirm',{},revoked)).rejects.toThrow('unavailable');});
 it('legacy Production shares cannot bypass current assignments or grant Lead correction rights',async()=>{let s=await start({data:{recognition:'Keep private',recognitionPeople:['person-2']}});s.shares={other:{assignedAt:at(8),allowCorrections:true}};await tx.put('production-shift',s.id,s);await expect(call('production-shift-detail',{id:s.id},otherLead)).rejects.toThrow('unavailable');await expect(action(s,'correct',{segments:s.segments,reason:'Legacy share must not authorize'},otherLead)).rejects.toThrow('unavailable');const settings=await tx.get('production-settings','main');await tx.put('user','lead-role',user('lead-role','lead'));settings.crewAssignments['person-1'].leadIds=['other','lead-role'];await tx.put('production-settings','main',settings);expect((await call('production-shift-leads',{operator:'person-1'},manager)).leads.map((v:any)=>v.id).sort()).toEqual(['lead-role','other']);let view=(await call('production-shift-detail',{id:s.id},otherLead)).shift;expect(view.canCorrect).toBe(false);expect(JSON.stringify(view)).not.toContain('Keep private');await expect(action(s,'correct',{segments:s.segments,reason:'Assigned Leads remain read-only'},otherLead)).rejects.toThrow('permission');s=(await action(s,'share',{leadId:'other',allowCorrections:true},manager)).shift;view=(await call('production-shift-detail',{id:s.id},otherLead)).shift;expect(view.canCorrect).toBe(false);s=(await action(s,'comment',{note:'Current assigned Lead consultation'},otherLead)).shift;expect(s.history.at(-1).reason).toBe('Current assigned Lead consultation');settings.crewAssignments['person-1'].leadIds=[];await tx.put('production-settings','main',settings);await expect(call('production-shift-detail',{id:s.id},otherLead)).rejects.toThrow('unavailable');});
 it('enforces assignment-scoped history visibility and attributes Supervisor corrections to the correcting Supervisor',async()=>{const payload={workDate:'2026-10-01',shift:'day',team:'Team A',actualTime:at(8),assignment:assigned,data:{sopClarity:10}};const first=await start(),second=(await call('production-shift-start',payload,undefined,other)).shift,third=(await call('production-shift-start',payload,undefined,{id:'person-3',username:'person-3'})).shift;const ids=async(staff:any)=>(await call('production-shift-list',{from:'2026-10-01',to:'2026-10-01'},staff)).shifts.map((v:any)=>v.operator).sort();expect(await ids(managerTwo)).toEqual(['person-1']);expect(await ids(lead)).toEqual(['person-1']);expect(await ids(otherLead)).toEqual(['person-2']);expect(await ids(admin)).toEqual(['person-1','person-2','person-3']);expect(await ids(owner)).toEqual(['person-1','person-2','person-3']);expect((await call('production-shift-presence',{from:'2026-10-01',to:'2026-10-01'},admin)).shifts.map((v:any)=>v.operator).sort()).toEqual(['person-1','person-2','person-3']);expect((await call('production-shift-presence',{from:'2026-10-01',to:'2026-10-01'},owner)).shifts.map((v:any)=>v.operator).sort()).toEqual(['person-1','person-2','person-3']);await expect(call('production-shift-detail',{id:third.id},managerTwo)).rejects.toThrow('unavailable');const corrected=(await action(first,'correct',{segments:first.segments,reason:'Corrected by assigned Supervisor'},managerTwo)).shift;expect(corrected.history.at(-1)).toMatchObject({by:'manager-two',role:'manager',action:'correct'});await expect(action(second,'correct',{segments:second.segments,reason:'Lead must remain read-only'},otherLead)).rejects.toThrow();});
 it('Owner visibility alone is not operational; assigned manager can correct; completed shift requires reopen',async()=>{let s=await start();expect((await call('production-shift-detail',{id:s.id},owner)).shift.canManage).toBe(false);await expect(action(s,'end',{actualTime:at(12),reason:'Assist'},owner)).rejects.toThrow('permission');await expect(action(s,'end',{actualTime:at(12),reason:'Assist'},admin)).rejects.toThrow('permission');await expect(action(s,'close',{},manager)).rejects.toThrow('complete');await tx.put('production-permission','owner',{operationalManager:true});s=(await action(s,'end',{actualTime:at(12),reason:'On behalf'},owner)).shift;s=(await action(s,'close',{},manager)).shift;await expect(action(s,'correct',{segments:s.segments,reason:'Fix'},manager)).rejects.toThrow('Reopen');s=(await action(s,'reopen',{reason:'Check times'},manager)).shift;expect(s.status).toBe('needs_attention');expect(s.history.at(-1).role).toBe('manager');await expect(call('production-shift-detail',{id:s.id},undefined,other)).rejects.toThrow();});
 it('bulk close validates the entire selection before writing any shifts',async()=>{let s=await start();s=(await action(s,'end',{actualTime:at(12)})).shift;await expect(call('production-shift-close-many',{shifts:[{id:s.id,revision:s.revision},{id:'missing',revision:1}]},manager)).rejects.toThrow('changed');expect((await call('production-shift-detail',{id:s.id})).shift.status).toBe('submitted');const result=await call('production-shift-close-many',{shifts:[{id:s.id,revision:s.revision}]},manager);expect(result.shifts[0].status).toBe('closed');});
 it('ending during preparation does not leave a false readiness waiting queue',async()=>{let s=await start({needsReadiness:true});s=(await action(s,'end',{actualTime:at(9)})).shift;expect(s.readiness.status).toBe('cancelled');expect((await call('production-shift-list',{from:'2026-10-01',to:'2026-10-01'},lead)).readiness).toHaveLength(0);expect(await allocationSources(tx as any,'2026-10-01','Sleeves','Cleaning / Decontamination')).toEqual([]);});
 it('reopened submitted shifts can be corrected and resubmitted without inventing another open segment',async()=>{let s=await start();s=(await action(s,'end',{actualTime:at(12)})).shift;s=(await action(s,'reopen',{reason:'Actual end was earlier'},manager)).shift;const segments=structuredClone(s.segments);segments[0].end=at(11);s=(await action(s,'correct',{segments,reason:'Corrected against operator report'},manager)).shift;s=(await action(s,'submit',{},manager)).shift;expect(s.status).toBe('submitted');expect(s.segments).toHaveLength(1);expect((await allocationSources(tx as any,'2026-10-01','Sleeves','Cleaning / Decontamination'))[0].minutes).toBe(180);});
 it('uses pinned required questions when the live form changes and audits answer corrections',async()=>{const definition=initialDefinition('arr');definition.fields.push({key:'wrapup',label:'Wrap up',type:'text',phase:'eod',required:true,active:true,page:1,options:[]});await tx.put('production-form','arr',{version:'0.1.0',definition});let s=await start();await tx.put('production-form','arr',{version:'0.1.1',definition:initialDefinition('arr')});await expect(action(s,'end',{actualTime:at(12)})).rejects.toThrow('Wrap up');s=(await action(s,'end',{actualTime:at(12),data:{wrapup:'Complete'}})).shift;s=(await action(s,'reopen',{reason:'Edit text'},manager)).shift;s=(await action(s,'correct',{segments:s.segments,data:{wrapup:'Corrected'},reason:'Clarification'},manager)).shift;expect(s.history.at(-1).before.data.wrapup).toBe('Complete');expect(s.history.at(-1).after.data.wrapup).toBe('Corrected');});
 it('unmatched products are not trusted as caller-supplied catalog ids; later alias mapping is reflected in allocation sources',async()=>{let s=await start({assignment:{...assigned,product:'Sleevs',productId:'malicious-existing-id'}});expect(s.segments[0].productId).not.toBe('malicious-existing-id');s=(await action(s,'end',{actualTime:at(9)})).shift;await tx.put('production-product','sleeves',{id:'sleeves',name:'Sleeves',active:true,aliases:['Sleevs']});expect((await allocationSources(tx as any,'2026-10-01','Sleeves','Cleaning / Decontamination'))[0].minutes).toBe(60);});

 it('hides restricted recognition changes and unpublished form drafts from shared leads and ungranted Admins',async()=>{const form=await tx.get('production-form','arr');form.draft={definition:{secret:'Unpublished sensitive draft'}};form.versions=[{notes:'Old internal wording'}];await tx.put('production-form','arr',form);let s=await start({data:{recognition:'Initial private'}});expect(JSON.stringify(s.formSnapshot)).not.toContain('Unpublished');s=(await action(s,'share',{leadId:'lead'},manager)).shift;s=(await action(s,'correct',{segments:s.segments,data:{recognition:'Private changed'},reason:'Private changed'},manager)).shift;for(const u of [lead,admin]){const result=await call('production-shift-detail',{id:s.id},u);expect(JSON.stringify(result)).not.toContain('Initial private');expect(JSON.stringify(result)).not.toContain('Private changed');expect(JSON.stringify(result)).not.toContain('Unpublished');}expect(JSON.stringify((await call('production-shift-detail',{id:s.id},owner)))).toContain('Private changed');});
 it('edits Gate Passes and Gate Holds for one production segment without changing its timeline',async()=>{
  let s=await start();
  s=(await action(s,'changeover',{actualTime:at(10),assignment:{...assigned,stage:'Packaging'},reportedMoves:4,extras:{rejected:1}})).shift;
  const first=s.segments[0],second=structuredClone(s.segments[1]);
  s=(await action(s,'segment-counts',{segmentId:first.id,gatePasses:12,gateHolds:3})).shift;
  expect(s.segments[0]).toMatchObject({id:first.id,start:first.start,end:first.end,reportedMoves:12,extras:{rejected:3}});
  expect(s.segments[1]).toEqual(second);
  s=(await action(s,'segment-counts',{segmentId:first.id,gatePasses:'',gateHolds:''})).shift;
  expect(s.segments[0].reportedMoves).toBeNull();expect(s.segments[0].extras.rejected).toBeUndefined();
  await expect(action(s,'segment-counts',{segmentId:first.id,gatePasses:-1,gateHolds:0})).rejects.toThrow('Gate Passes');
 });
 it.each([{gatePasses:50,gateHolds:2},{gateHolds:2}])('keeps simulated Passes out of allocations after a Hold correction (%j)',async(input)=>{
  let s=await start();
  s=(await action(s,'changeover',{actualTime:at(10),assignment:{...assigned,stage:'Packaging'},reportedMoves:50,extras:{rejected:1,countType:'exact'}})).shift;
  const segment=s.segments[0];segment.countSource='simulated';await tx.put('production-shift',s.id,s);
  const saveCounts=(counts:object)=>action(s,'segment-counts',{segmentId:segment.id,...counts}).then(out=>out.shift);
  const sources=()=>allocationSources(tx as unknown as WorkspaceTx,s.workDate,'Sleeves',assigned.stage);
  const attributionSources=async()=>(await allocationSourcesForWindows(tx as unknown as WorkspaceTx,'Sleeves',[{operation:assigned.stage,from:s.workDate,to:s.workDate}])).get(assigned.stage)!;
  s=await saveCounts(input);
  const saved=(await call('production-shift-detail',{id:s.id})).shift;
  expect(saved.segments[0]).toMatchObject({reportedMoves:50,countSource:'simulated',extras:{rejected:2,countType:'exact'}});
  expect(saved.history.at(-1).after.segments[0].countSource).toBe('simulated');
  expect(await sources()).toEqual([]);
  expect(await attributionSources()).toMatchObject([{reportedMoves:null,simGatePasses:50,minutes:120}]);
  s=await saveCounts({gatePasses:0});
  expect(s.segments[0]).toMatchObject({reportedMoves:0,extras:{rejected:2,countType:'exact'}});
  expect(s.segments[0].countSource).toBeUndefined();
  expect(await sources()).toMatchObject([{reportedMoves:0}]);
  expect(await attributionSources()).toMatchObject([{reportedMoves:0,minutes:120}]);
  expect((await attributionSources())[0]).not.toHaveProperty('simGatePasses');
  s=await saveCounts({gateHolds:0});
  expect(s.segments[0]).toMatchObject({reportedMoves:0,extras:{rejected:0}});
  s=await saveCounts({gatePasses:''});
  expect(s.segments[0]).toMatchObject({reportedMoves:null,extras:{rejected:0,countType:'not_counted'}});
  expect(await attributionSources()).toMatchObject([{reportedMoves:null,minutes:120}]);
  s=await saveCounts({gateHolds:''});
  expect(s.segments[0].reportedMoves).toBeNull();
  expect(s.segments[0].extras.rejected).toBeUndefined();
 });
 it('records optional segment counts and downtime without treating missing as zero or double subtracting training',async()=>{let s=await start({needsReadiness:true});s=(await action(s,'readiness-ready')).shift;await action(s,'readiness-confirm',{},lead);s=(await call('production-shift-detail',{id:s.id})).shift;s=(await action(s,'begin-work',{actualTime:at(9)})).shift;s=(await action(s,'end',{actualTime:at(12),reportedMoves:0,extras:{countType:'exact',rejected:2,rework:3,lot:'Fictional lot',exception:'Short stoppage',interruptionMinutes:30}})).shift;const rows=await allocationSources(tx as any,'2026-10-01','Sleeves','Cleaning / Decontamination');expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({grossMinutes:180,downtimeMinutes:30,minutes:150,reportedMoves:0});expect(s.segments[1].extras.lot).toBe('Fictional lot');});
 it('validates future dates, explicit SOP choice, and workdate corrections; reopened associates can correct their own shift',async()=>{await expect(start({workDate:'2099-01-01'})).rejects.toThrow('future');await expect(start({data:{sopClarity:undefined}})).rejects.toThrow('Select your SOP');let s=await start();s=(await action(s,'end',{actualTime:at(12)})).shift;await expect(action(s,'correct',{segments:s.segments,reason:'Not reopened'})).rejects.toThrow('permission');s=(await action(s,'reopen',{reason:'Please fix'},manager)).shift;expect((await call('production-shift-detail',{id:s.id})).shift.canCorrect).toBe(true);s=(await action(s,'correct',{segments:s.segments,workDate:'2026-09-30',reason:'Wrong date'})).shift;expect(s.workDate).toBe('2026-09-30');s=(await action(s,'submit')).shift;expect(s.status).toBe('submitted');});

 it('keeps original workdate across midnight and defaults before the configured Pacific cutoff',async()=>{expect(shiftWorkDate('2026-10-02T07:30:00Z',3)).toBe('2026-10-01');expect(shiftWorkDate('2026-10-02T10:00:00Z',3)).toBe('2026-10-02');expect(shiftWorkDate('2026-10-02T10:00:00Z',4)).toBe('2026-10-01');let s=await start({workDate:undefined,shift:'swing',actualTime:'2026-10-02T07:30:00Z'});expect(s.workDate).toBe('2026-10-01');s=(await action(s,'end',{actualTime:'2026-10-02T09:00:00Z'})).shift;expect(s.workDate).toBe('2026-10-01');expect((await allocationSources(tx as any,s.workDate,'Sleeves','Cleaning / Decontamination'))[0].minutes).toBe(90);});
 it('requires explicit end confirmation and rejects interruption longer than elapsed production',async()=>{let s=await start();await expect(action(s,'end',{actualTime:at(9),confirmed:false})).rejects.toThrow('confirm End Shift');await expect(action(s,'end',{actualTime:at(9),extras:{interruptionMinutes:61}})).rejects.toThrow('exceed');expect((await call('production-shift-detail',{id:s.id})).shift.segments[0].end).toBeNull();s=(await action(s,'end',{actualTime:at(9),extras:{interruptionMinutes:60}})).shift;expect((await allocationSources(tx as any,s.workDate,'Sleeves','Cleaning / Decontamination'))[0].minutes).toBe(0);});
 it('cannot convert pending SOP training to production through a correction payload or forged false flag',async()=>{let s=await start({needsReadiness:true});const changed=structuredClone(s.segments);changed[0].kind='production';s=(await action(s,'correct',{segments:changed,needsReadiness:false,reason:'Attempted kind edit'})).shift;expect(s.segments[0].kind).toBe('training');await expect(action(s,'changeover',{actualTime:at(9),assignment:assigned,needsReadiness:false})).rejects.toThrow('readiness');await expect(action(s,'begin-work',{actualTime:at(9),needsReadiness:false})).rejects.toThrow('confirmation');});

 it('rejects impossible actual dates and beyond-tolerance future clock edits',async()=>{await expect(start({actualTime:'2026-02-30T08:00:00Z'})).rejects.toThrow('valid work date');await expect(start({actualTime:new Date(Date.now()+600000).toISOString()})).rejects.toThrow('future');});
 it('preserves not-counted versus an explicit zero and rejects contradictory count descriptors',async()=>{let s=await start();await expect(action(s,'end',{actualTime:at(9),reportedMoves:0,extras:{countType:'not_counted'}})).rejects.toThrow('Leave moves blank');await expect(action(s,'end',{actualTime:at(9),extras:{countType:'exact'}})).rejects.toThrow('Enter moves');s=(await action(s,'changeover',{actualTime:at(9),assignment:assigned,extras:{countType:'not_counted'}})).shift;s=(await action(s,'end',{actualTime:at(10),reportedMoves:0,extras:{countType:'exact'}})).shift;const rows=await allocationSources(tx as any,s.workDate,'Sleeves','Cleaning / Decontamination');expect(rows.map(r=>r.reportedMoves)).toEqual([null,0]);});

 it('collects completed production across an inclusive source window while preserving blank versus zero Gate Passes',async()=>{
  let first=await start();first=(await action(first,'end',{actualTime:at(9),reportedMoves:undefined,extras:{countType:'not_counted'}})).shift;
  let second=await start({workDate:'2026-10-02',actualTime:'2026-10-02T08:00:00Z'});second=(await action(second,'end',{actualTime:'2026-10-02T09:00:00Z',reportedMoves:0,extras:{countType:'exact'}})).shift;
  await tx.put('production-shift','open-outside',{...second,id:'open-outside',workDate:'2026-10-03',segments:[{...second.segments[0],id:'open',end:null,reportedMoves:99}]});
  const rows=await allocationSourcesForDates(tx as any,'2026-10-01','2026-10-02','Sleeves','Cleaning / Decontamination');
  expect(rows.map(r=>[r.sourceDate,r.reportedMoves,r.minutes])).toEqual([['2026-10-01',null,60],['2026-10-02',0,60]]);
 });

 it('collects only the requested legacy labor dates when older history has no segments',async()=>{
  const opened=await start();
  const {shift}=await action(opened,'end',{actualTime:at(9),reportedMoves:0});
  await tx.put('production-shift','legacy-history',{id:'legacy-history',workDate:'2026-09-30'});
  const rows=await allocationSourcesForDates(tx as unknown as WorkspaceTx,shift.workDate,shift.workDate,'Sleeves',assigned.stage);
  expect(rows.map(r=>[r.sourceId,r.minutes,r.reportedMoves])).toEqual([[`${shift.id}:${shift.segments[0].id}`,60,0]]);
 });

 it('skips rows with no segments in the gap between batched labor windows and keeps each operation scoped',async()=>{
  const firstDate='2026-10-01',secondDate='2026-10-03',secondStage='Packaging';
  const segment=(stage:string,workDate:string)=>({id:stage,kind:'production',stage,product:'Sleeves',start:`${workDate}T08:00:00Z`,end:`${workDate}T09:00:00Z`,reportedMoves:0});
  for(const [id,workDate] of [['first',firstDate],['second',secondDate]]){
   await tx.put('production-shift',id,{id,workDate,segments:[segment(assigned.stage,workDate),segment(secondStage,workDate)]});
  }
  await tx.put('production-shift','gap',{id:'gap',workDate:'2026-10-02'});
  const rows=await allocationSourcesForWindows(tx as unknown as WorkspaceTx,'Sleeves',[
   {operation:assigned.stage,from:firstDate,to:firstDate},{operation:secondStage,from:secondDate,to:secondDate},
  ]);
  expect([...rows].map(([stage,sources])=>[stage,sources.map(r=>[r.sourceId,r.minutes])])).toEqual([
   [assigned.stage,[[`first:${assigned.stage}`,60]]],[secondStage,[[`second:${secondStage}`,60]]],
  ]);
 });

 it('validates corrections against historical questions across phases and permits clearing optional answers',async()=>{let s=await start({data:{mood:7,note:'Temporary note'}});s=(await action(s,'correct',{segments:s.segments,data:{mood:8,note:''},reason:'Correct initial response'})).shift;expect(s.data.mood).toBe(8);expect(s.data.note).toBeUndefined();await expect(action(s,'correct',{segments:s.segments,data:{mood:99},reason:'Invalid scale'})).rejects.toThrow('Invalid');s=(await action(s,'share',{leadId:'lead'},manager)).shift;await expect(action(s,'correct',{segments:s.segments,data:{recognition:'Injected'},reason:'Try'},lead)).rejects.toThrow('permission');});

 it('accepts the full long-catalog product name without truncation or trusting an arbitrary id',async()=>{const name='Fictional specialized device model '.repeat(14);await tx.put('production-product','long-candidate',{id:'long-candidate',name,active:true,aliases:[]});const s=await start({assignment:{...assigned,product:name}});expect(s.segments[0].product).toBe(name);expect(s.segments[0].originalProduct).toBe(name.trim());expect(s.segments[0].productId).toBe('long-candidate');});

 it('preserves UI interruptionMinutes and enforces configured crews rather than arbitrary request values',async()=>{await tx.put('production-settings','main',{teams:['Configured Crew'],crewAssignments:{}});await expect(start({team:'Invented Crew'})).rejects.toThrow('configured crew');let s=await start({team:'Configured Crew'});s=(await action(s,'end',{actualTime:at(9),data:{interruptionMinutes:20}})).shift;expect(s.segments[0].extras.interruptionMinutes).toBe(20);expect((await allocationSources(tx as any,s.workDate,'Sleeves','Cleaning / Decontamination'))[0].minutes).toBe(40);});

 it('read/comment-only assigned Lead can add consultation notes only after an assigned Supervisor shares',async()=>{let s=await start();await expect(action(s,'comment',{note:'Not shared'},lead)).rejects.toThrow('Assigned shared');s=(await action(s,'share',{leadId:'lead',allowCorrections:true},manager)).shift;const view=(await call('production-shift-detail',{id:s.id},lead)).shift;expect(view.canComment).toBe(true);expect(view.canCorrect).toBe(false);s=(await action(s,'comment',{note:'Internal consultation only'},lead)).shift;expect(s.status).toBe('in_progress');expect(s.data.note).toBeUndefined();expect(s.history.at(-1).reason).toBe('Internal consultation only');s=(await action(s,'reviewed',{},lead)).shift;expect(s.history.at(-1).action).toBe('reviewed');await expect(action(s,'comment',{note:'Owner without operational role'},owner)).rejects.toThrow('Supervisor');});

 it('records repeated waiting periods without catalog entries, production minutes, or readiness queues',async()=>{
  let s=await start({waitingForAssignment:true,assignment:null,data:{sopClarity:undefined,note:'Await dispatch'}});
  expect(s.segments[0]).toMatchObject({kind:'waiting',product:'',stage:'Waiting for assignment',reportedMoves:null});expect(s.readiness).toBeNull();
  expect(await tx.list('production-unmatched')).toEqual([]);
  await expect(action(s,'changeover',{actualTime:at(9),assignment:assigned})).rejects.toThrow('SOP understanding');
  s=(await action(s,'changeover',{actualTime:at(9),assignment:assigned,data:{sopClarity:10}})).shift;
  s=(await action(s,'changeover',{actualTime:at(10),waitingForAssignment:true,reportedMoves:50})).shift;
  s=(await action(s,'changeover',{actualTime:at(11),assignment:assigned,needsReadiness:true})).shift;
  expect(s.segments.map((v:any)=>v.kind)).toEqual(['waiting','production','waiting','training']);
  s=(await action(s,'readiness-ready')).shift;await action(s,'readiness-confirm',{},lead);s=(await call('production-shift-detail',{id:s.id})).shift;
  s=(await action(s,'begin-work',{actualTime:at(12)})).shift;s=(await action(s,'end',{actualTime:at(13)})).shift;
  const rows=await allocationSources(tx as any,s.workDate,'Sleeves','Cleaning / Decontamination');expect(rows.map(v=>v.minutes)).toEqual([60,60]);expect(rows[0].reportedMoves).toBe(50);expect(s.data.note).toBe('Await dispatch');
  const correction=structuredClone(s.segments);correction[0].kind='production';correction[0].product='Sleeves';
  s=(await action(s,'reopen',{reason:'Review'},manager)).shift;s=(await action(s,'correct',{segments:correction,reason:'Preserve waiting kind'},manager)).shift;expect(s.segments[0].kind).toBe('waiting');expect(s.segments[0].product).toBe('');
 });
 it('can end while still waiting and abandon preparation for waiting without granting production readiness',async()=>{
  let s=await start({needsReadiness:true});s=(await action(s,'changeover',{actualTime:at(9),waitingForAssignment:true,needsReadiness:true})).shift;expect(s.readiness).toBeNull();
  s=(await action(s,'end',{actualTime:at(10),reportedMoves:999,extras:{rejected:99},data:{recognition:'End reflection'}})).shift;
  expect(s.status).toBe('submitted');expect(s.segments[1].reportedMoves).toBeNull();expect(s.segments[1].extras).toBeUndefined();expect(s.data.recognition).toBe('End reflection');expect(await allocationSources(tx as any,s.workDate,'Sleeves','Cleaning / Decontamination')).toEqual([]);
  expect((await call('production-shift-list',{from:s.workDate,to:s.workDate},lead)).readiness).toEqual([]);
 });
 it('previews, locks, and confirms a 15-minute manager quick start while preserving final segment kind',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
  try{
   await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-1':{team:'Team A',defaultShift:'day',managerIds:['manager']},'person-2':{team:'Team A',defaultShift:'day',managerIds:['manager']},'person-3':{team:'Team A',defaultShift:'day',managerIds:['manager']}}});
   for(const operator of ['person-1','person-2','person-3'])await tx.put('production-operator',operator,{id:operator,username:operator,active:true});
   const form=await tx.get('production-form','arr');
   const source=(operator:string,kind:'production'|'waiting'|'training',stage:string,product:string)=>({id:`source-${operator}`,operator,username:operator,workDate:'2026-10-01',shift:'day',team:'Team A',status:'closed',revision:2,segments:[{id:`segment-${operator}`,kind,start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T20:00:00.000Z',stage,station:kind==='production'?'Station 1':'',product,productId:kind==='production'?'sleeves':undefined,reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T20:00:00.000Z',shares:{},readiness:null,history:[]});
   await tx.put('production-shift','source-person-1',source('person-1','production','Cleaning / Decontamination','Sleeves'));
   await tx.put('production-shift','source-person-2',source('person-2','waiting','Waiting for assignment',''));
   await tx.put('production-shift','source-person-3',source('person-3','training','Packaging','Sleeves'));
   const status=await call('production-shift-quick-status',{workDate:'2026-10-02'},manager);
   expect(status.day).toMatchObject({eligible:3,enabled:true});expect(status.swing.enabled).toBe(false);
   const preview=await call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager);
   expect(preview.expiresAt).toBe('2026-10-02T18:15:00.000Z');expect(preview.starts.map((v:any)=>[v.username,v.kind,v.stage,v.product])).toEqual([['person-1','production','Cleaning / Decontamination','Sleeves'],['person-2','waiting','Waiting for assignment',''],['person-3','training','Packaging','Sleeves']]);
   await expect(call('production-shift-start',{workDate:'2026-10-02',shift:'day',actualTime:'2026-10-02T18:00:00Z',waitingForAssignment:true,data:{}},undefined,op)).rejects.toThrow('Manager is preparing');
   const result=await call('production-shift-quick-confirm',{token:preview.token},manager);
   expect(result.created).toHaveLength(3);expect(result.created.map((v:any)=>v.segments[0].kind)).toEqual(['production','waiting','training']);
   expect(result.created.every((v:any)=>v.segments[0].start==='2026-10-02T12:00:00.000Z')).toBe(true);
   expect(result.created[0].history[0].reason).toBe('Quick shift start for all Day at 5am by - manager');
   expect(await tx.get('production-shift-quick-lock','2026-10-02:day')).toBeUndefined();
  }finally{vi.useRealTimers();}
 });
 it('rejects malformed waiting sources from bulk preview and defensively canonicalizes waiting confirmation',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
 try{
  await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-1':{team:'Team A',managerIds:['manager']}}});await tx.put('production-operator','person-1',{...op,active:true});const form=await tx.get('production-form','arr'),source={id:'malformed-waiting-source',operator:'person-1',username:'person-1',workDate:'2026-10-01',shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:'malformed-waiting',kind:'waiting',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T20:00:00.000Z',stage:'Waiting for assignment',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T20:00:00.000Z',shares:{},readiness:null,history:[]};await tx.put('production-shift',source.id,source);const status=await call('production-shift-quick-status',{workDate:'2026-10-02'},manager);expect(status.day.eligible).toBe(0);expect(status.day.skipped).toBe(1);await expect(call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager)).rejects.toThrow('No eligible associates');
  await tx.put('production-shift-quick-lock','2026-10-02:day',{token:'defensive-waiting',managerId:'manager',managerUsername:'manager',workDate:'2026-10-02',shift:'day',starts:[{operator:'person-1',username:'person-1',team:'Team A',kind:'waiting',stage:'Waiting for assignment',station:'P1',product:'Sleeves',productId:'sleeves',sourceId:source.id,sourceRevision:1}],createdAt:'2026-10-02T18:00:00.000Z',expiresAt:'2026-10-02T18:15:00.000Z'});const created=(await call('production-shift-quick-confirm',{token:'defensive-waiting'},manager)).created[0];expect(created.segments[0]).toMatchObject({kind:'waiting',stage:'Waiting for assignment',station:'',product:'',reportedMoves:null});expect(created.segments[0].productId).toBeUndefined();
 }finally{vi.useRealTimers();}
});
it('limits quick-start preview and confirmation to currently assigned associates',async()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));try{await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-8':{team:'Team A',managerIds:['manager']},'person-9':{team:'Team A',managerIds:['manager-two']}}});const form=await tx.get('production-form','arr'),source=(operator:string)=>({id:`source-${operator}`,operator,username:operator,workDate:'2026-10-01',shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:`segment-${operator}`,kind:'production',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T20:00:00.000Z',stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T20:00:00.000Z',shares:{},readiness:null,history:[]});for(const operator of ['person-8','person-9']){await tx.put('production-operator',operator,{id:operator,username:operator,active:true});await tx.put('production-shift',`source-${operator}`,source(operator));}const preview=await call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager);expect(preview.starts.map((v:any)=>v.username)).toEqual(['person-8']);await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-8':{team:'Team A',managerIds:[]},'person-9':{team:'Team A',managerIds:['manager-two']}}});const result=await call('production-shift-quick-confirm',{token:preview.token},manager);expect(result.created).toEqual([]);expect(result.skipped).toEqual([{username:'person-8',reason:'The associate is no longer assigned to this Supervisor.'}]);}finally{vi.useRealTimers();}});
 it('uses the latest prior worked matching shift when the preceding calendar day has no records',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-02T18:00:00Z'));
 try{
  await tx.put('production-operator','person-1',{...op,active:true});await tx.put('production-operator','person-8',{id:'person-8',username:'person-8',active:true});
  const form=await tx.get('production-form','arr'),source={id:'weekend-source',operator:'person-1',username:'person-1',workDate:'2026-10-31',shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:'weekend-segment',kind:'production',start:'2026-10-31T12:00:00.000Z',end:'2026-10-31T20:00:00.000Z',...assigned,reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-31T12:00:00.000Z',updatedAt:'2026-10-31T20:00:00.000Z',shares:{},readiness:null,history:[]};
  await tx.put('production-shift',source.id,source);
  await tx.put('production-shift','older-day-source',{...source,id:'older-day-source',workDate:'2026-10-30',updatedAt:'2026-10-30T20:00:00.000Z'});
  await tx.put('production-shift','sunday-swing-source',{...source,id:'sunday-swing-source',workDate:'2026-11-01',shift:'swing',updatedAt:'2026-11-01T20:00:00.000Z'});
  await tx.put('production-shift','sunday-unassigned-day-source',{...source,id:'sunday-unassigned-day-source',operator:'person-8',username:'person-8',workDate:'2026-11-01',updatedAt:'2026-11-01T20:00:00.000Z'});
  const status=await call('production-shift-quick-status',{workDate:'2026-11-02'},manager);
  expect(status.day).toMatchObject({enabled:true,eligible:1});
  const preview=await call('production-shift-quick-preview',{workDate:'2026-11-02',shift:'day'},manager);
  expect(preview.sourceDate).toBe('2026-10-31');expect(preview.starts.map((value:any)=>value.username)).toEqual(['person-1']);
  const result=await call('production-shift-quick-confirm',{token:preview.token},manager);
  expect(result.created).toHaveLength(1);expect(result.created[0]).toMatchObject({operator:'person-1',workDate:'2026-11-02',shift:'day',status:'in_progress'});
 }finally{vi.useRealTimers();}
});
it('uses the exact Pacific 5am start across both DST transition dates',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-02T20:00:00Z'));
  try{
   await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-4':{team:'Team A',managerIds:['manager']},'person-5':{team:'Team A',managerIds:['manager']}}});
   const form=await tx.get('production-form','arr');
   for(const [operator,sourceDate] of [['person-4','2026-03-07'],['person-5','2026-10-31']]){await tx.put('production-operator',operator,{id:operator,username:operator,active:true});await tx.put('production-shift',`source-${operator}`,{id:`source-${operator}`,operator,username:operator,workDate:sourceDate,shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:`segment-${operator}`,kind:'production',start:`${sourceDate}T13:00:00.000Z`,end:`${sourceDate}T20:00:00.000Z`,stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:`${sourceDate}T13:00:00.000Z`,updatedAt:`${sourceDate}T20:00:00.000Z`,shares:{},readiness:null,history:[]});}
   const spring=await call('production-shift-quick-preview',{workDate:'2026-03-08',shift:'day'},manager),springResult=await call('production-shift-quick-confirm',{token:spring.token},manager);
   const fall=await call('production-shift-quick-preview',{workDate:'2026-11-01',shift:'day'},manager),fallResult=await call('production-shift-quick-confirm',{token:fall.token},manager);
   expect(springResult.created[0].segments[0].start).toBe('2026-03-08T12:00:00.000Z');expect(fallResult.created[0].segments[0].start).toBe('2026-11-01T13:00:00.000Z');
  }finally{vi.useRealTimers();}
 });
 it('rejects confirmation when a displayed source shift changes after preview',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
  try{
   await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-6':{team:'Team A',managerIds:['manager']}}});await tx.put('production-operator','person-6',{id:'person-6',username:'person-6',active:true});const form=await tx.get('production-form','arr'),source:any={id:'source-person-6',operator:'person-6',username:'person-6',workDate:'2026-10-01',shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:'segment-person-6',kind:'production',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T20:00:00.000Z',stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T20:00:00.000Z',shares:{},readiness:null,history:[]};await tx.put('production-shift',source.id,source);
   const preview=await call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager);source.revision=2;source.segments[0].stage='Cleaning / Decontamination';await tx.put('production-shift',source.id,source);
   await expect(call('production-shift-quick-confirm',{token:preview.token},manager)).rejects.toThrow('changed after the preview');expect((await tx.list('production-shift')).filter((v:any)=>v.workDate==='2026-10-02')).toEqual([]);
  }finally{vi.useRealTimers();}
 });
 it('limits quick starts to active person-1 through person-30 and rechecks activity at confirmation',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
  try{
   await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-7':{team:'Team A',managerIds:['manager']},'person-31':{team:'Team A',managerIds:['manager']}}});const form=await tx.get('production-form','arr'),make=(operator:string)=>({id:`source-${operator}`,operator,username:operator,workDate:'2026-10-01',shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:`segment-${operator}`,kind:'production',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T20:00:00.000Z',stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T20:00:00.000Z',shares:{},readiness:null,history:[]});
   for(const operator of ['person-7','person-31']){await tx.put('production-operator',operator,{id:operator,username:operator,active:true});await tx.put('production-shift',`source-${operator}`,make(operator));}
   const status=await call('production-shift-quick-status',{workDate:'2026-10-02'},manager);expect(status.day.eligible).toBe(1);
   const preview=await call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager);expect(preview.starts.map((v:any)=>v.username)).toEqual(['person-7']);await tx.put('production-operator','person-7',{id:'person-7',username:'person-7',active:false});
   const result=await call('production-shift-quick-confirm',{token:preview.token},manager);expect(result.created).toEqual([]);expect(result.skipped).toEqual([{username:'person-7',reason:'The associate account is no longer active or eligible.'}]);
  }finally{vi.useRealTimers();}
 });
 it('shares excluded placeholders with assigned Managers and the associate, then safely starts each late arrival',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
 try{
  await tx.put('production-settings','main',{teams:['Team A','Team B'],crewAssignments:{'person-1':{team:'Team A',managerIds:['manager','manager-two']},'person-2':{team:'Team A',managerIds:['manager','manager-two']}}});
  const form=await tx.get('production-form','arr');
  for(const operator of ['person-1','person-2']){await tx.put('production-operator',operator,{id:operator,username:operator,active:true,profile:{firstName:operator==='person-1'?'Amy':'Ben',lastName:'Demo'}});await tx.put('production-shift',`source-${operator}`,{id:`source-${operator}`,operator,username:operator,workDate:'2026-10-01',shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:`segment-${operator}`,kind:'production',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T22:30:00.000Z',stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T22:30:00.000Z',shares:{},readiness:null,history:[]});}
  const preview=await call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager);await expect(call('production-shift-quick-close-preview',{workDate:'2026-10-02',shift:'day'},managerTwo)).rejects.toThrow('bulk preview');const result=await call('production-shift-quick-confirm',{token:preview.token,excludedOperators:['person-1','person-2']},manager);
  expect(result.created).toEqual([]);expect(result.excluded.map((v:any)=>v.operator)).toEqual(['person-1','person-2']);
  const blockingOpen=await call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager),blockedOpenView=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},managerTwo);expect(blockedOpenView.quickStartExcluded.every((v:any)=>v.lateStartEnabled===false)).toBe(true);expect(blockedOpenView.quickStartExcluded.every((v:any)=>v.lateStartReason==='A Manager is preparing this bulk shift start.')).toBe(true);await call('production-shift-quick-cancel',{token:blockingOpen.token},manager);
  await tx.put('production-shift-quick-close-lock','2026-10-02:day',{token:'close-lock',managerId:'manager',managerUsername:'manager',throughDate:'2026-10-02',workDate:'2026-10-02',shift:'day',endTime:'2026-10-02T22:30:00.000Z',closes:[],createdAt:'2026-10-02T18:00:00.000Z',expiresAt:'2026-10-02T18:15:00.000Z'});const blockedCloseView=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},managerTwo);expect(blockedCloseView.quickStartExcluded.every((v:any)=>v.lateStartEnabled===false)).toBe(true);expect(blockedCloseView.quickStartExcluded.every((v:any)=>v.lateStartReason==='A Manager is preparing to close this shift group.')).toBe(true);await tx.remove('production-shift-quick-close-lock','2026-10-02:day');
  const own=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},manager),otherView=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},managerTwo),amyView=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},undefined,op);
  expect(own.quickStartExcluded.map((v:any)=>v.operator)).toEqual(['person-2','person-1']);expect(otherView.quickStartExcluded.map((v:any)=>v.operator)).toEqual(['person-2','person-1']);expect(amyView.quickStartExcluded.map((v:any)=>v.operator)).toEqual(['person-1']);
  expect(own.quickStartExcluded[0]).toMatchObject({workDate:'2026-10-02',shift:'day',team:'Team A',lateStartEnabled:true,lateStartReason:'',resume:{sourceDate:'2026-10-01',kind:'production',stage:'Packaging',station:'P1',product:'Sleeves'}});
  const benPreview=await call('production-shift-late-start-preview',{operator:'person-2',workDate:'2026-10-02',shift:'day'},managerTwo);expect(benPreview).toMatchObject({operator:'person-2',workDate:'2026-10-02',shift:'day',startTime:'2026-10-02T18:00:00.000Z',sourceDate:'2026-10-01',assignment:{kind:'production',stage:'Packaging',station:'P1',product:'Sleeves'}});
  const ben=(await call('production-shift-late-start-confirm',{token:benPreview.token},managerTwo)).shift;expect(ben).toMatchObject({operator:'person-2',status:'in_progress',workDate:'2026-10-02',shift:'day',team:'Team A'});expect(ben.segments[0]).toMatchObject({kind:'production',start:'2026-10-02T18:00:00.000Z',end:null,stage:'Packaging',station:'P1',product:'Sleeves',sopReadySource:'demo_preselected'});expect(ben.history.at(-1)).toMatchObject({by:'manager-two',action:'late-start'});
  vi.setSystemTime(new Date('2026-10-02T18:01:00Z'));const amyPreview=await call('production-shift-late-start-preview',{operator:'person-1',workDate:'2026-10-02',shift:'day'},undefined,op),amy=(await call('production-shift-late-start-confirm',{token:amyPreview.token},undefined,op)).shift;expect(amy.segments[0].start).toBe('2026-10-02T18:01:00.000Z');expect(amy.history.at(-1)).toMatchObject({by:'person-1',role:'operator',action:'late-start'});
  const after=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},managerTwo);expect(after.quickStartExcluded).toEqual([]);
  ben.team='Team B';await tx.put('production-shift',ben.id,ben);const teamAView=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02',teams:['Team A']},manager);expect(teamAView.shifts.filter((v:any)=>v.workDate==='2026-10-02').map((v:any)=>v.operator)).toEqual(['person-1']);expect(teamAView.quickStartExcluded).toEqual([]);
 }finally{vi.useRealTimers();}
});
it('late-starts only within the fixed shift window and preserves the newest closed matching-shift segment type',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
 try{
  await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-1':{team:'Team A',managerIds:['manager']}}});await tx.put('production-operator','person-1',{...op,active:true});const form=await tx.get('production-form','arr'),base={operator:'person-1',username:'person-1',team:'Team A',status:'closed',revision:1,data:{},formSnapshot:form,shares:{},readiness:null,history:[]};
  await tx.put('production-shift','older-day',{...base,id:'older-day',workDate:'2026-09-28',shift:'day',segments:[{id:'waiting',kind:'waiting',start:'2026-09-28T12:00:00.000Z',end:'2026-09-28T22:30:00.000Z',stage:'Waiting for assignment',station:'',product:'',reportedMoves:null}],createdAt:'2026-09-28T12:00:00.000Z',updatedAt:'2026-09-28T22:30:00.000Z'});await tx.put('production-shift','newer-swing',{...base,id:'newer-swing',workDate:'2026-10-01',shift:'swing',segments:[{id:'production',kind:'production',start:'2026-10-01T22:00:00.000Z',end:'2026-10-02T09:00:00.000Z',stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],createdAt:'2026-10-01T22:00:00.000Z',updatedAt:'2026-10-02T09:00:00.000Z'});await tx.put('production-shift-quick-exclusion','manager:2026-10-02:day',{managerId:'manager',workDate:'2026-10-02',shift:'day',items:[{operator:'person-1',username:'person-1',team:'Team A',queueInitialOrderKey:'Amy'}],createdAt:'2026-10-02T12:00:00.000Z'});
  const preview=await call('production-shift-late-start-preview',{operator:'person-1',workDate:'2026-10-02',shift:'day'},manager);expect(preview).toMatchObject({sourceDate:'2026-09-28',assignment:{kind:'waiting',stage:'Waiting for assignment',station:'',product:''}});const started=(await call('production-shift-late-start-confirm',{token:preview.token},manager)).shift;expect(started.segments[0]).toMatchObject({kind:'waiting',stage:'Waiting for assignment',station:'',product:'',start:'2026-10-02T18:00:00.000Z'});expect(started.readiness).toBeNull();
  await tx.remove('production-shift',started.id);vi.setSystemTime(new Date('2026-10-02T22:30:00Z'));await expect(call('production-shift-late-start-preview',{operator:'person-1',workDate:'2026-10-02',shift:'day'},manager)).rejects.toThrow('fixed shift window');
 }finally{vi.useRealTimers();}
});
it('does not fall back to an older shift when the newest closed matching shift cannot be resumed safely',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
 try{
  await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-1':{team:'Team A',managerIds:['manager']}}});await tx.put('production-operator','person-1',{...op,active:true});const form=await tx.get('production-form','arr'),base={operator:'person-1',username:'person-1',shift:'day',team:'Team A',status:'closed',revision:1,data:{},formSnapshot:form,shares:{},readiness:null,history:[]};
  await tx.put('production-shift','older-valid',{...base,id:'older-valid',workDate:'2026-09-30',segments:[{id:'waiting',kind:'waiting',start:'2026-09-30T12:00:00.000Z',end:'2026-09-30T22:30:00.000Z',stage:'Waiting for assignment',station:'',product:'',reportedMoves:null}],createdAt:'2026-09-30T12:00:00.000Z',updatedAt:'2026-09-30T22:30:00.000Z'});await tx.put('production-shift','newest-invalid',{...base,id:'newest-invalid',workDate:'2026-10-01',segments:[{id:'invalid',kind:'production',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T22:30:00.000Z',stage:'Retired operation',station:'X',product:'Sleeves',reportedMoves:null}],createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T22:30:00.000Z'});await tx.put('production-shift-quick-exclusion','manager:2026-10-02:day',{managerId:'manager',workDate:'2026-10-02',shift:'day',items:[{operator:'person-1',username:'person-1',team:'Team A',queueInitialOrderKey:'Amy'}],createdAt:'2026-10-02T12:00:00.000Z'});
  const view=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},manager);expect(view.quickStartExcluded[0]).toMatchObject({lateStartEnabled:false,lateStartReason:'The most recent closed matching shift cannot be resumed safely.',resume:null});await expect(call('production-shift-late-start-preview',{operator:'person-1',workDate:'2026-10-02',shift:'day'},manager)).rejects.toThrow('most recent closed matching shift');
  const malformed=await tx.get('production-shift','newest-invalid');malformed.revision=2;malformed.segments=[{id:'invalid-waiting',kind:'waiting',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T22:30:00.000Z',stage:'Waiting for assignment',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}];await tx.put('production-shift',malformed.id,malformed);const malformedView=await call('production-shift-list',{from:'2026-09-20',to:'2026-10-02'},manager);expect(malformedView.quickStartExcluded[0]).toMatchObject({lateStartEnabled:false,lateStartReason:'The most recent closed matching shift cannot be resumed safely.',resume:null});await expect(call('production-shift-late-start-preview',{operator:'person-1',workDate:'2026-10-02',shift:'day'},manager)).rejects.toThrow('most recent closed matching shift');
 }finally{vi.useRealTimers();}
});
it('supports prior-calendar-date Swing late starts, cancellation, direct-start locking, and confirmation revalidation',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-03T08:00:00Z'));
 try{
  await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-1':{team:'Team A',managerIds:['manager']}}});await tx.put('production-operator','person-1',{...op,active:true});const form=await tx.get('production-form','arr'),source={id:'swing-source',operator:'person-1',username:'person-1',workDate:'2026-10-01',shift:'swing',team:'Team A',status:'closed',revision:1,segments:[{id:'swing-segment',kind:'production',start:'2026-10-01T22:00:00.000Z',end:'2026-10-02T09:00:00.000Z',stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T22:00:00.000Z',updatedAt:'2026-10-02T09:00:00.000Z',shares:{},readiness:null,history:[]};await tx.put('production-shift',source.id,source);await tx.put('production-shift-quick-exclusion','manager:2026-10-02:swing',{managerId:'manager',workDate:'2026-10-02',shift:'swing',items:[{operator:'person-1',username:'person-1',team:'Team A',queueInitialOrderKey:'Amy'}],createdAt:'2026-10-02T22:00:00.000Z'});
  const first=await call('production-shift-late-start-preview',{operator:'person-1',workDate:'2026-10-02',shift:'swing'},manager);expect(first.startTime).toBe('2026-10-03T08:00:00.000Z');expect(await call('production-shift-late-start-cancel',{token:first.token},manager)).toEqual({cancelled:true});
  const second=await call('production-shift-late-start-preview',{operator:'person-1',workDate:'2026-10-02',shift:'swing'},manager);await expect(call('production-shift-quick-close-preview',{workDate:'2026-10-03',shift:'swing'},manager)).rejects.toThrow('Get started confirmation');await tx.put('production-shift-quick-close-lock','2026-10-02:swing',{token:'close-race',managerId:'manager',managerUsername:'manager',throughDate:'2026-10-03',workDate:'2026-10-02',shift:'swing',endTime:'2026-10-03T09:00:00.000Z',closes:[],createdAt:'2026-10-03T08:00:00.000Z',expiresAt:'2026-10-03T08:15:00.000Z'});await expect(call('production-shift-late-start-confirm',{token:second.token},manager)).rejects.toThrow('preparing to close');await tx.remove('production-shift-quick-close-lock','2026-10-02:swing');await expect(start({workDate:'2026-10-02',shift:'swing',actualTime:'2026-10-03T08:00:00.000Z'})).rejects.toThrow('Get started confirmation');source.revision=2;source.updatedAt='2026-10-03T08:00:00.000Z';await tx.put('production-shift',source.id,source);await expect(call('production-shift-late-start-confirm',{token:second.token},manager)).rejects.toThrow('changed after confirmation opened');expect(await tx.list('production-shift')).toHaveLength(1);
 }finally{vi.useRealTimers();}
});
it('previews and atomically bulk-closes included Day shifts at 3:30pm while excluded shifts remain open',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
 try{
  await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-1':{team:'Team A',managerIds:['manager']},'person-2':{team:'Team A',managerIds:['manager']},'person-3':{team:'Team A',managerIds:['manager']}}});
  for(const operator of ['person-1','person-2','person-3'])await tx.put('production-operator',operator,{id:operator,username:operator,active:true});
  const first=await start(),second=(await call('production-shift-start',{workDate:'2026-10-01',shift:'day',team:'Team A',actualTime:at(8),assignment:assigned,data:{sopClarity:10}},undefined,other)).shift;
  await tx.put('production-shift','third',{...structuredClone(first),id:'third',operator:'person-3',username:'person-3',segments:[{...structuredClone(first.segments[0]),id:'third-segment'}]});
  const submitted=(await action(second,'end',{actualTime:at(12)},undefined,other)).shift;
  const status=await call('production-shift-quick-status',{workDate:'2026-10-01'},manager);expect(status.day).toMatchObject({closeEligible:3,closeEnabled:true});
  const preview=await call('production-shift-quick-close-preview',{workDate:'2026-10-01',shift:'day'},manager);expect(preview.closes.map((v:any)=>v.username)).toEqual(['person-1','person-2','person-3']);expect(preview.endTime).toBe('2026-10-01T22:30:00.000Z');await expect(call('production-shift-quick-preview',{workDate:'2026-10-01',shift:'day'},managerTwo)).rejects.toThrow('bulk preview');
  const result=await call('production-shift-quick-close-confirm',{token:preview.token,excludedOperators:['person-3']},manager);expect(result.closed.map((v:any)=>v.operator)).toEqual(['person-1','person-2']);expect(result.excluded.map((v:any)=>v.operator)).toEqual(['person-3']);
  const closedFirst=await tx.get('production-shift',first.id),closedSecond=await tx.get('production-shift',submitted.id),openThird=await tx.get('production-shift','third');
  expect(closedFirst.status).toBe('closed');expect(closedFirst.segments.at(-1).end).toBe('2026-10-01T22:30:00.000Z');expect(closedSecond.status).toBe('closed');expect(closedSecond.segments.at(-1).end).toBe(at(12).replace('Z','.000Z'));expect(openThird.status).toBe('in_progress');expect(openThird.segments.at(-1).end).toBeNull();
  expect(closedFirst.history.at(-1)).toMatchObject({by:'manager',action:'quick-close',reason:'Test close of entire day shift on 2026-10-01 at 3:30pm'});
 }finally{vi.useRealTimers();}
});
it('uses today as the Swing close calendar date for yesterday’s work date and rejects stale previews before any write',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-02T09:59:59Z'));
 try{
  await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:{'person-1':{team:'Team A',managerIds:['manager']},'person-2':{team:'Team A',managerIds:['manager']}}});
  let first=await start({workDate:'2026-11-01',shift:'swing',actualTime:'2026-11-01T23:00:00Z'});const second=structuredClone(first);second.id='swing-two';second.operator='person-2';second.username='person-2';second.segments[0].id='swing-two-segment';await tx.put('production-shift',second.id,second);
  expect((await call('production-shift-quick-status',{workDate:'2026-11-02'},manager)).swing).toMatchObject({closeWorkDate:'2026-11-01',closeEligible:2,closeEnabled:false,closeTimeReached:false});await expect(call('production-shift-quick-close-preview',{workDate:'2026-11-02',shift:'swing'},manager)).rejects.toThrow('has not arrived');vi.setSystemTime(new Date('2026-11-02T10:00:00Z'));
  const cancellable=await call('production-shift-quick-close-preview',{workDate:'2026-11-02',shift:'swing'},manager);expect(cancellable).toMatchObject({throughDate:'2026-11-02',workDate:'2026-11-01',endTime:'2026-11-02T10:00:00.000Z'});expect(await call('production-shift-quick-close-cancel',{token:cancellable.token},manager)).toEqual({cancelled:true});const preview=await call('production-shift-quick-close-preview',{workDate:'2026-11-02',shift:'swing'},manager);vi.setSystemTime(new Date('2026-11-02T09:59:59Z'));await expect(call('production-shift-quick-close-confirm',{token:preview.token,excludedOperators:[]},manager)).rejects.toThrow('has not arrived');vi.setSystemTime(new Date('2026-11-02T10:00:00Z'));
  first=(await action(first,'changeover',{actualTime:'2026-11-02T01:00:00Z',assignment:{...assigned,stage:'Packaging'},reason:'Changed after preview'},manager)).shift;
  await expect(call('production-shift-quick-close-confirm',{token:preview.token,excludedOperators:[]},manager)).rejects.toThrow('changed after the preview');expect((await tx.get('production-shift','swing-two')).status).toBe('in_progress');
  expect(await call('production-shift-quick-close-cancel',{token:preview.token},manager)).toEqual({cancelled:true});const finalPreview=await call('production-shift-quick-close-preview',{workDate:'2026-11-02',shift:'swing'},manager),result=await call('production-shift-quick-close-confirm',{token:finalPreview.token,excludedOperators:['person-1']},manager),closed=await tx.get('production-shift','swing-two');expect(result.closed.map((v:any)=>v.operator)).toEqual(['person-2']);expect(closed.status).toBe('closed');expect(closed.segments.at(-1).end).toBe('2026-11-02T10:00:00.000Z');expect(closed.history.at(-1)).toMatchObject({action:'quick-close',reason:'Test close of entire swing shift on 2026-11-01 at 2:00am'});
 }finally{vi.useRealTimers();}
});
it('resolves Pacific Swing close boundaries across spring-forward and fall-back transitions',async()=>{
 vi.useFakeTimers();
 try{
  vi.setSystemTime(new Date('2026-03-08T09:59:59Z'));expect((await call('production-shift-quick-status',{workDate:'2026-03-08'},manager)).swing).toMatchObject({closeWorkDate:'2026-03-07',closeTimeReached:false});vi.setSystemTime(new Date('2026-03-08T10:00:00Z'));expect((await call('production-shift-quick-status',{workDate:'2026-03-08'},manager)).swing.closeTimeReached).toBe(true);
  vi.setSystemTime(new Date('2026-11-01T09:59:59Z'));expect((await call('production-shift-quick-status',{workDate:'2026-11-01'},manager)).swing).toMatchObject({closeWorkDate:'2026-10-31',closeTimeReached:false});vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));expect((await call('production-shift-quick-status',{workDate:'2026-11-01'},manager)).swing.closeTimeReached).toBe(true);
 }finally{vi.useRealTimers();}
});
it('keeps a daily default order and saves a personal Manager-only in-progress sequence',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T18:00:00Z'));
  try{
   await tx.put('production-settings','main',{teams:['Team A'],crewAssignments:Object.fromEntries(['person-1','person-2','person-3','person-20','person-31'].map(operator=>[operator,{team:'Team A',managerIds:['manager','manager-two']}]))});const form=await tx.get('production-form','arr'),source=(operator:string)=>({id:`source-${operator}`,operator,username:operator,workDate:'2026-10-01',shift:'day',team:'Team A',status:'closed',revision:1,segments:[{id:`source-segment-${operator}`,kind:'production',start:'2026-10-01T12:00:00.000Z',end:'2026-10-01T20:00:00.000Z',stage:'Packaging',station:'P1',product:'Sleeves',productId:'sleeves',reportedMoves:null}],data:{},formSnapshot:form,createdAt:'2026-10-01T12:00:00.000Z',updatedAt:'2026-10-01T20:00:00.000Z',shares:{},readiness:null,history:[]});
   for(const [operator,firstName] of [['person-1','Amy'],['person-2','Ben'],['person-3','Cal'],['person-20','Uma'],['person-31','Ali']])await tx.put('production-operator',operator,{id:operator,username:operator,active:true,profile:{firstName,lastName:`-${operator.split('-')[1]}`,email:`${operator}@demo.com`}});
   await tx.put('production-shift','source-person-1',source('person-1'));await tx.put('production-shift','source-person-20',source('person-20'));
   const preview=await call('production-shift-quick-preview',{workDate:'2026-10-02',shift:'day'},manager),quick=await call('production-shift-quick-confirm',{token:preview.token},manager);
   const template=quick.created[0];for(const [operator,startTime] of [['person-2','2026-10-02T13:00:00.000Z'],['person-3','2026-10-02T14:00:00.000Z']]){const shift=structuredClone(template);shift.id=`individual-${operator}`;shift.operator=operator;shift.username=operator;shift.segments[0].id=`segment-${operator}`;shift.segments[0].start=startTime;shift.createdAt=startTime;shift.updatedAt=startTime;delete shift.queueInitialOrderKey;await tx.put('production-shift',shift.id,shift);}const ali=structuredClone(template);ali.id='quick-person-31';ali.operator='person-31';ali.username='person-31';ali.segments[0].id='segment-person-31';ali.queueInitialOrderKey='Ali -31';await tx.put('production-shift',ali.id,ali);
   const names=(u:User)=>call('production-shift-list',{from:'2026-10-02',to:'2026-10-02'},u).then(v=>v.shifts.map((s:any)=>s.operator));
   expect(await names(manager)).toEqual(['person-3','person-2','person-20','person-1','person-31']);await expect(call('production-shift-order-move',{workDate:'2026-10-02',shift:'day',operator:'person-1',direction:'up',visibleOperators:['person-3','person-2','person-20','person-1']},lead)).rejects.toThrow('Supervisor role required.');await expect(call('production-shift-order-move',{workDate:'2026-10-02',shift:'day',operator:'person-31',direction:'up',visibleOperators:['person-3','person-2','person-20','person-1','person-31']},manager)).rejects.toThrow('Only visible In-progress associates can be reordered.');
   let visible=['person-3','person-2','person-20','person-1'];for(let i=0;i<3;i++){await call('production-shift-order-move',{workDate:'2026-10-02',shift:'day',operator:'person-1',direction:'up',visibleOperators:visible},manager);const at=visible.indexOf('person-1');[visible[at-1],visible[at]]=[visible[at],visible[at-1]];}
   expect(await names(manager)).toEqual(['person-1','person-3','person-2','person-20','person-31']);expect(await names(managerTwo)).toEqual(['person-3','person-2','person-20','person-1','person-31']);
   await expect(call('production-shift-order-set',{workDate:'2026-10-02',shift:'day',visibleOperators:['person-3','person-2','person-20','person-1'],orderedOperators:['person-20','person-1','person-3','person-2']},manager)).rejects.toThrow('Queue changed');await expect(call('production-shift-order-set',{workDate:'2026-10-02',shift:'day',visibleOperators:['person-1','person-3','person-2','person-20','person-31'],orderedOperators:['person-1','person-20','person-3','person-2','person-31']},manager)).rejects.toThrow('Only visible In-progress associates can be reordered.');
   const setOrder=await call('production-shift-order-set',{workDate:'2026-10-02',shift:'day',visibleOperators:['person-1','person-3','person-2','person-20'],orderedOperators:['person-1','person-20','person-3','person-2']},manager);expect(setOrder.visibleOperators).toEqual(['person-1','person-20','person-3','person-2']);expect(await names(manager)).toEqual([...setOrder.visibleOperators,'person-31']);expect(await names(managerTwo)).toEqual(['person-3','person-2','person-20','person-1','person-31']);
   const person1=(await tx.list('production-shift')).find((v:any)=>v.workDate==='2026-10-02'&&v.operator==='person-1');person1.segments[0].end='2026-10-02T20:00:00.000Z';await tx.put('production-shift',person1.id,person1);await call('production-shift-action',{id:person1.id,revision:person1.revision,action:'submit',reason:'End test shift'},manager);
   expect(await names(manager)).toEqual(['person-20','person-3','person-2','person-1','person-31']);expect((await tx.get('production-shift-order','manager:2026-10-02:day')).operators).not.toContain('person-1');await expect(call('production-shift-order-move',{workDate:'2026-10-02',shift:'day',operator:'person-1',direction:'up',visibleOperators:['person-20','person-3','person-2','person-31','person-1']},manager)).rejects.toThrow('Only visible In-progress associates can be reordered.');
   const person31=(await tx.list('production-shift')).find((v:any)=>v.workDate==='2026-10-02'&&v.operator==='person-31');await call('production-shift-action',{id:person31.id,revision:person31.revision,action:'correct',workDate:'2026-10-01',segments:structuredClone(person31.segments),reason:'Correct test work date'},manager);expect((await tx.get('production-shift-order','manager:2026-10-02:day')).operators).not.toContain('person-31');
  }finally{vi.useRealTimers();}
 });

});
