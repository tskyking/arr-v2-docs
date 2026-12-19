import {simulatedStationBreaks} from './production-demo-break-timeline.js';
import {check,id,now,text,type User} from './model.js';
import {validDate,workToday,dayOffset,productionConfig,pacificShiftStart,pacificShiftEnd} from './production-model.js';
import type {WorkspaceTx} from './store.js';
import {definitionAnswers,initialDefinition} from './production-forms.js';
import {resolveProduct} from './production-catalog.js';

type Operator={id:string;username:string};
export type ShiftSegment={id:string;kind:'production'|'training'|'waiting';start:string;end:string|null;stage:string;station:string;product:string;productId?:string;reportedMoves:number|null;countSource?:'simulated';sopReadySource?:'associate'|'demo_preselected'|'legacy_score';extras?:{countType:string;unit:string;rejected?:number;rework?:number;lot?:string;exception?:string;interruptionMinutes?:number}};
export type ProductionShift={id:string;operator:string;username:string;workDate:string;shift:string;team:string;status:'in_progress'|'submitted'|'needs_attention'|'closed';revision:number;segments:ShiftSegment[];data:Record<string,any>;formSnapshot:any;createdAt:string;updatedAt:string;shares:Record<string,{assignedAt:string;allowCorrections:boolean;retractedAt?:string}>;readiness:any;history:any[];queueInitialOrderKey?:string};
type QuickStartItem={operator:string;username:string;team:string;kind:ShiftSegment['kind'];stage:string;station:string;product:string;productId?:string;sourceId:string;sourceRevision:number};
type QuickStartLock={token:string;managerId:string;managerUsername:string;workDate:string;shift:'day'|'swing';starts:QuickStartItem[];expiresAt:string;createdAt:string};
type QuickStartExcludedItem={operator:string;username:string;team:string;queueInitialOrderKey:string};
type QuickStartExclusion={managerId:string;workDate:string;shift:'day'|'swing';items:QuickStartExcludedItem[];createdAt:string};
type LateStartLock={token:string;actorId:string;operator:string;username:string;team:string;workDate:string;shift:'day'|'swing';startTime:string;sourceDate:string;item:QuickStartItem;expiresAt:string;createdAt:string};
type QuickCloseItem={id:string;revision:number;operator:string;username:string;team:string;status:'in_progress'|'submitted';kind:ShiftSegment['kind'];stage:string;product:string;start:string;end:string|null};
type QuickCloseLock={token:string;managerId:string;managerUsername:string;throughDate:string;workDate:string;shift:'day'|'swing';endTime:string;closes:QuickCloseItem[];expiresAt:string;createdAt:string};
type TestCBulkItem={id:string;revision:number;operator:string;username:string;fromStage:string;toStage:string;product:string;boundary:string};
type TestCBulkLock={token:string;requestId?:string;managerId:string;managerUsername:string;hours:number;advances:TestCBulkItem[];expiresAt:string;createdAt:string};
const testCBulkLifetime=15*60_000;
const testCBulkCancellation='production-shift-test-c-bulk-cancellation';
function testCBulkRequest(value:unknown,managerId:string){
 check(typeof value==='string'&&/^[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)&&value.length===50,'Invalid Test C review request.');
 const issued=Number(value.slice(0,13));
 check(issued<=Date.now()+5*60_000,'Test C review request is ahead of server time. Check your device clock.',409);
 return{requestId:value,key:JSON.stringify([managerId,value]),deadline:issued+testCBulkLifetime};
}
type ShiftOrder={managerId:string;workDate:string;shift:string;operators:string[];updatedAt:string};
const fictionalAssociate=/^person-(?:[1-9]|[12]\d|30)$/;
const movableAssociate=/^person-(?:[1-9]|[12]\d|30)$/;
const TEST_C_REASON='This is a +2hour shift of steps for this associate for data collection during testing of other functions - not actual time worked on this station by this employee';
const testCBulkReason=(hours:number)=>`This is a +${hours}hour bulk shift of steps for data collection during testing of other functions - not actual time worked on these stations by these employees`;
const stamp=(v:any)=>{check(typeof v==='string'&&/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(v)&&Number.isFinite(Date.parse(v)),'Enter an actual date and time including time zone.');check(Date.parse(v)<=Date.now()+300000,'Actual work time cannot be in the future.');validDate(v.slice(0,10));return new Date(v).toISOString();};
export const count=(v:any,label='Gate Passes'):number|null=>{if(v===undefined||v===null||v==='')return null;check(typeof v==='number'&&Number.isSafeInteger(v)&&v>=0,`${label} must be a nonnegative whole number or left blank.`);return v;};
export function shiftWorkDate(at:string,cutoff=3){const d=new Date(at);const date=workToday(d);const hour=Number(new Intl.DateTimeFormat('en-US',{timeZone:productionConfig.timezone,hour:'2-digit',hourCycle:'h23'}).format(d));return hour<cutoff?dayOffset(date,-1):date;}
const assignment=(a:any)=>{check(a&&typeof a==='object','Choose an assignment.');const product=text(a.product,600),stage=text(a.stage,120);check(product&&stage,'Product and operation are required.');check(productionConfig.stages.includes(stage),'Choose a valid production operation.');return {product,stage,station:text(a.station||'',120),...(a.productId?{productId:text(a.productId,100)}:{})};};

const quickCloseWorkDate=(throughDate:string,shift:'day'|'swing')=>shift==='swing'?dayOffset(throughDate,-1):throughDate;
export function extras(value:any,moves:number|null){
 const d=value||{};check(typeof d==='object'&&!Array.isArray(d),'Invalid optional segment details.');
 const countType=d.countType|| (moves===null?'not_counted':'estimated');check(['exact','estimated','not_counted','not_applicable'].includes(countType),'Choose a count type.');
 check(!['exact','estimated'].includes(countType)||moves!==null,'Enter moves for a counted quantity, or choose Not counted.');check(!['not_counted','not_applicable'].includes(countType)||moves===null,'Leave moves blank when not counted or not applicable.');
 const out:any={countType,unit:text(d.unit||'units',40)};
 for(const key of ['rejected','rework','interruptionMinutes'])if(d[key]!==undefined&&d[key]!==null&&d[key]!==''){const n=typeof d[key]==='string'?Number(d[key]):d[key];check(typeof n==='number'&&Number.isFinite(n)&&n>=0&&(key==='interruptionMinutes'||Number.isSafeInteger(n)),`Invalid ${key}.`);out[key]=n;}
 for(const key of ['lot','exception'])if(d[key]!==undefined&&d[key]!=='')out[key]=text(d[key],1000);
 return out;
}
export function timeline(segments:ShiftSegment[],complete=false){check(segments.length>0&&segments.length<=250,'A shift needs between 1 and 250 segments.');const keys=new Set<string>();for(let i=0;i<segments.length;i++){const s=segments[i];check(!keys.has(s.id),'Duplicate segment.');keys.add(s.id);check(s.end===null?i===segments.length-1&&!complete:Date.parse(s.end)>=Date.parse(s.start),'Segment end must follow its start; only the last segment may remain open.');if(s.end&&s.extras?.interruptionMinutes!==undefined)check(s.extras.interruptionMinutes<=(Date.parse(s.end)-Date.parse(s.start))/60000,'Interruption minutes cannot exceed segment duration.');if(i)check(segments[i-1].end===s.start,'Segments must meet at a shared boundary. Correct the previous end and next start together; overlaps and gaps are not allowed.');}}
export async function allocationSourcesForDates(tx:WorkspaceTx,from:string,to:string,family:string,operation:string){
 const catalog=await tx.list<any>('production-product'),shifts=await tx.list<ProductionShift>('production-shift');
 return collectAllocationSources(catalog,shifts,family,[{operation,from,to}],'legacy').get(operation)!;
}
type AllocationSourceWindow={operation:string;from:string;to:string};
export async function allocationSourcesForWindows(tx:WorkspaceTx,family:string,windows:AllocationSourceWindow[]):Promise<ReturnType<typeof collectAllocationSources>>{
 if(!windows.length)return new Map();
 // Fetch the enclosing date window once; the collector still enforces each operation's window.
 const from=windows.map(w=>w.from).sort()[0],to=windows.map(w=>w.to).sort().at(-1)!;
 const catalog=await tx.list<any>('production-product'),shifts=await tx.productionShiftsForDates<ProductionShift>(from,to);
 return collectAllocationSources(catalog,shifts,family,windows,'attribution');
}
type AllocationSource={sourceId:string;sourceRevision:number;sourceDate:string;sourceStart:string;operator:string;username:string;minutes:number;grossMinutes:number;downtimeMinutes:number;reportedMoves:number|null;simGatePasses?:number|null};
function collectAllocationSources(catalog:any[],shifts:ProductionShift[],family:string,windows:AllocationSourceWindow[],mode:'legacy'|'attribution'){
 const byOperation=new Map(windows.map(w=>[w.operation,{...w,rows:[] as AllocationSource[]}]));
 const operationWindows=[...byOperation.values()];
 const withinWindow=(date:string,window:AllocationSourceWindow)=>date>=window.from&&date<=window.to;
 const norm=(v:string)=>v.trim().toLowerCase();
 for(const r of shifts){
  // The enclosing range can contain gaps; do not inspect segments on irrelevant dates.
  if(!operationWindows.some(window=>withinWindow(r.workDate,window)))continue;
  for(const s of r.segments){
   const window=byOperation.get(s.stage);
   if(!window||!withinWindow(r.workDate,window)||s.kind!=='production'||!s.end)continue;
   // Only the lag-adjusted FGI board uses simulated segments. Legacy reported-first
   // weighting and WIP work context keep their original source set and row shape.
   const simulated=s.countSource==='simulated';
   if(simulated&&mode==='legacy')continue;
   const product=catalog.find(p=>p.id===s.productId)||catalog.find(p=>norm(p.name)===norm(s.product)||p.aliases?.some((a:string)=>norm(a)===norm(s.product)));
   if(product?.name===family||product?.id===family||(!product&&(s.productId||s.product)===family)){
    const grossMinutes=(Date.parse(s.end)-Date.parse(s.start))/60000,downtimeMinutes=s.extras?.interruptionMinutes||0,minutes=Math.max(0,grossMinutes-downtimeMinutes);
    if(mode==='attribution'&&!(minutes>0))continue;
    window.rows.push({sourceId:`${r.id}:${s.id}`,sourceRevision:r.revision,sourceDate:r.workDate,sourceStart:s.start,operator:r.operator,username:r.username,minutes,grossMinutes,downtimeMinutes,reportedMoves:simulated?null:s.reportedMoves,...(simulated?{simGatePasses:s.reportedMoves??null}:{})});
   }
  }
 }
 return new Map([...byOperation].map(([operation,{rows}])=>[operation,rows.sort((a,b)=>a.sourceDate.localeCompare(b.sourceDate)||a.sourceStart.localeCompare(b.sourceStart)||a.sourceId.localeCompare(b.sourceId)).map(({sourceStart,...row})=>row)]));
}
export async function allocationSources(tx:WorkspaceTx,date:string,family:string,operation:string){
 return allocationSourcesForDates(tx,date,date,family,operation);
}
// Read-only view for internal automation; human previews keep their own tokens and expiry cleanup.
export async function productionShiftPreviewGuards(tx: WorkspaceTx, at: number) {
 const active = <T extends {expiresAt:string}>(locks: T[]) => locks.filter(lock => Date.parse(lock.expiresAt) > at);
 const opening = active(await tx.list<QuickStartLock>('production-shift-quick-lock'));
 const closing = active(await tx.list<QuickCloseLock>('production-shift-quick-close-lock'));
 const late = active(await tx.list<LateStartLock>('production-shift-late-start-lock'));
 const changes = active(await tx.list<TestCBulkLock>('production-shift-test-c-bulk-lock'));
 const group = (workDate: string, shift: string) => [...opening, ...closing, ...late].some(l => l.workDate === workDate && l.shift === shift);
 const start = (workDate: string, shift: string, operators: ReadonlySet<string>) => group(workDate, shift) ||
  opening.some(lock => lock.workDate === workDate && lock.starts.some(item => operators.has(item.operator))) ||
  late.some(lock => lock.workDate === workDate && operators.has(lock.operator));
 return { start, row: (r: ProductionShift) => group(r.workDate, r.shift) || changes.some(l => l.advances.some(item => item.id === r.id)) };
}

export function finishProductionShiftAt(r: ProductionShift, endTime: string, auditedAt: string) {
 if (r.status === 'in_progress') {
  const last = r.segments.at(-1);
  check(last && !last.end && Date.parse(last.start) <= Date.parse(endTime), 'The active assignment cannot be ended at the configured shift time.', 409);
  last.end = endTime;
  if (last.kind === 'waiting') { last.reportedMoves = null; last.extras = undefined; }
  else if (!last.extras) last.extras = extras({}, last.reportedMoves);
  if (r.readiness && r.readiness.status !== 'confirmed') r.readiness = {...r.readiness, status:'cancelled', cancelledAt:auditedAt};
 }
 r.status = 'closed';
 timeline(r.segments, true);
}

export const productionShiftSnapshot = (r: ProductionShift) => structuredClone({
 status: r.status, segments: r.segments, readiness: r.readiness, data: r.data, workDate: r.workDate, shift: r.shift,
});
export type ShiftAutomationAudit = { source: 'fictional_demo_automation'; scheduledAt: string; effectiveAt: string };
export function reviseProductionShift(r: ProductionShift, action: string, before: ReturnType<typeof productionShiftSnapshot> | null,
 reason: string, actor: { by: string; role: string; at: string; actorId?: string; automation?: ShiftAutomationAudit }) {
 r.revision++;
 r.updatedAt = actor.at;
 r.history.push({ ...actor, action, reason,
  recognitionChanged: JSON.stringify([before?.data?.recognition, before?.data?.recognitionPeople]) !== JSON.stringify([r.data.recognition,r.data.recognitionPeople]),
  before, after: productionShiftSnapshot(r),
 });
}
export async function persistProductionShift(tx: WorkspaceTx, r: ProductionShift, before: ReturnType<typeof productionShiftSnapshot> | null) {
 await tx.put('production-shift', r.id, r);
 const groupChanged=before&&(before.workDate!==r.workDate||before.shift!==r.shift);if(r.status!=='in_progress'||groupChanged){const groups=new Set<string>();if(r.status!=='in_progress')groups.add(`${r.workDate}:${r.shift}`);if(before&&(r.status!=='in_progress'||groupChanged))groups.add(`${before.workDate}:${before.shift||r.shift}`);for(const order of await tx.list<ShiftOrder>('production-shift-order'))if(order.operators.includes(r.operator)&&groups.has(`${order.workDate}:${order.shift}`)){order.operators=order.operators.filter(value=>value!==r.operator);if(order.operators.length)await tx.put('production-shift-order',`${order.managerId}:${order.workDate}:${order.shift}`,order);else await tx.remove('production-shift-order',`${order.managerId}:${order.workDate}:${order.shift}`);}}
}
export function productionFormSnapshot(form: any) {
 return structuredClone({identity:form?.identity||'production-demo-arr',version:form?.version||'0.1.0',definition:form?.definition||initialDefinition('arr')});
}

export async function shiftRoutes(tx:WorkspaceTx,u:User|undefined,o:Operator|undefined,route:string,input:any):Promise<any>{
 if(!route.startsWith('production-shift-'))return undefined;
 check(u||o,'Please sign in.',401);
 const p=u?await tx.get('production-permission',u.id):null;
 const formAccess=!!u&&(u.role==='owner'||u.forms.includes('arr'));
 const manager=formAccess&&(u!.role==='manager'||u!.role==='owner'&&p?.operationalManager===true);
 const fullShiftView=!!u&&(u.role==='owner'||u.role==='admin');
 const recognition=formAccess&&(u!.role==='manager'||u!.role==='owner'||u!.role==='admin'&&p?.recognition===true);
 const settings=await tx.get('production-settings','main')||{};
 const actor=u?.username||o!.username;
 // Fixed close only depends on date/shift; bulk previews and response projections reuse it.
 const fixedEnds=new Map<string,string>();
 const fixedEnd=(date:string,shift:'day'|'swing')=>{const key=`${date}:${shift}`;let end=fixedEnds.get(key);if(end===undefined){end=pacificShiftEnd(date,shift);fixedEnds.set(key,end);}return end;};
 const crewAssignment=(operator:string)=>settings.crewAssignments?.[operator]||{};
 const assignedIds=(operator:string,plural:'managerIds'|'leadIds',singular:'managerId'|'leadId')=>{const value=crewAssignment(operator);return[...new Set([...(Array.isArray(value[plural])?value[plural]:[]),...(value[singular]?[value[singular]]:[])])];};
 const assignedSupervisor=(operator:string)=>!!u&&u.role==='manager'&&assignedIds(operator,'managerIds','managerId').includes(u.id);
 const assignedLead=(operator:string)=>!!u&&formAccess&&['lead','reviewer'].includes(u.role)&&assignedIds(operator,'leadIds','leadId').includes(u.id);
 const supervisorAccess=(operator:string)=>manager&&(u!.role==='owner'||assignedSupervisor(operator));
 const waitingAssignment=()=>({stage:'Waiting for assignment',station:'',product:'',productId:undefined});
 const resolvedAssignment=async(a:any)=>({...assignment(a),productId:undefined,...await resolveProduct(tx,text(a.product,600),actor)});
 const answers=(r:ProductionShift,d:any,phase:string,waiting=false)=>{
  const original=r.formSnapshot?.definition||initialDefinition('arr');
  const definition=waiting?{...original,fields:original.fields.filter((f:any)=>!['stage','product','sopClarity','readiness'].includes(f.key))}:original;
  // Enforce required questions for this action, then retain explicitly supplied
  // optional feedback shown in the shared changeover/End Shift form.
  const values=definitionAnswers(definition,d||{},phase);
  const optional=definition.fields.filter((f:any)=>!f.required&&f.phase!=='bod').map((f:any)=>({...f,phase:'all'}));
  Object.assign(values,definitionAnswers({...definition,fields:optional},d||{}));
  if(u?.role==='reviewer'){delete values.recognition;delete values.recognitionPeople;}return values;
 };
 const finalFeedbackAnswers=(r:ProductionShift,d:any)=>{
  check(d&&typeof d==='object'&&!Array.isArray(d),'Invalid final feedback.');
  const definition=r.formSnapshot?.definition||initialDefinition('arr');
  const excluded=new Set(['workDate','shift','stage','product','team','entryType','segmentStart','segmentEnd','newStage','newProduct','helpNeeded','helpDetail','qualityStatus','sopClarity','units','reportedMoves','rejected','rejects','rework','lot','downtimeMinutes','interruptionMinutes','countType','unit','exception','workException']);
  const fields=definition.fields.filter((f:any)=>f.active!==false&&!excluded.has(f.key)&&(!f.phase||f.phase==='all'||f.phase==='eod'));
  const allowed=new Set(fields.map((f:any)=>f.key));for(const key of Object.keys(d))check(allowed.has(key),'Only the displayed End-of-Day feedback fields may be saved.');
  return definitionAnswers({...definition,fields},d,'eod');
 };
 const correctedAnswers=(r:ProductionShift,d:any)=>{
  check(d&&typeof d==='object'&&!Array.isArray(d),'Invalid shift answers.');
  if(u?.role==='reviewer')check(d.recognition===undefined&&d.recognitionPeople===undefined,'Recognition information is restricted.');
  const definition=r.formSnapshot?.definition||initialDefinition('arr');
  const fields=definition.fields.filter((f:any)=>Object.prototype.hasOwnProperty.call(d,f.key));
  const values=definitionAnswers({...definition,fields:fields.map((f:any)=>({...f,phase:'all'}))},d);
  const result={...r.data};for(const f of fields)if(f.active){if(values[f.key]===undefined)delete result[f.key];else result[f.key]=values[f.key];}return result;
 };
 const share=(r:ProductionShift)=>!!u&&formAccess&&r.shares[u.id]&&!r.shares[u.id].retractedAt;
 const own=(r:ProductionShift)=>!u&&o?.id===r.operator;
 const visible=(r:ProductionShift)=>own(r)||fullShiftView||supervisorAccess(r.operator)||assignedLead(r.operator);
 const correct=(r:ProductionShift)=>supervisorAccess(r.operator);
 const confirm=(r:ProductionShift)=>supervisorAccess(r.operator)||assignedLead(r.operator);
 const narrow=(r:ProductionShift)=>({id:r.id,revision:r.revision,operator:r.operator,username:r.username,workDate:r.workDate,shift:r.shift,team:r.team,readiness:structuredClone(r.readiness),assignment:(()=>{const s=r.segments.at(-1)!;return{stage:s.stage,station:s.station,product:s.product,start:s.start,kind:s.kind};})(),canConfirmReadiness:confirm(r)});
 const safe=(r:ProductionShift)=>{const c=structuredClone(r) as any;delete c.queueInitialOrderKey;for(const h of c.history)delete h.actorId;if(u&&!recognition){delete c.data.recognition;delete c.data.recognitionPeople;c.history=c.history.map((h:any)=>({at:h.at,by:h.by,role:h.role,action:h.action,reason:h.recognitionChanged?'Restricted recognition details':h.reason}));}if(!u)delete c.shares;if(u&&['lead','reviewer'].includes(u.role))c.shares={[u.id]:c.shares[u.id]};c.canCorrect=correct(r)||own(r)&&['in_progress','needs_attention'].includes(r.status);c.canAddFeedback=own(r)&&r.status==='submitted'&&!r.history.some((h:any)=>h.action==='feedback');c.canManage=supervisorAccess(r.operator);c.canComment=supervisorAccess(r.operator)||assignedLead(r.operator)&&!!share(r);c.canReview=supervisorAccess(r.operator)||assignedLead(r.operator)&&!!share(r);c.canConfirmReadiness=confirm(r);if(c.canManage&&['day','swing'].includes(r.shift))c.testCPlusTwoCutoff=fixedEnd(r.workDate,r.shift==='swing'?'swing':'day');return c;};
 const productHours=(records:ProductionShift[])=>{
  const totals:Record<string,Map<string,number>>={};
  for(const r of records)for(const s of r.segments){if(s.kind!=='production'||!s.product)continue;const end=s.end?Date.parse(s.end):Date.now(),start=Date.parse(s.start);if(!Number.isFinite(start)||!Number.isFinite(end)||end<start)continue;const minutes=Math.max(0,(end-start)/60000-(s.extras?.interruptionMinutes||0));const byProduct=totals[r.operator]??=new Map<string,number>();byProduct.set(s.product,(byProduct.get(s.product)||0)+minutes);}
  return Object.fromEntries(Object.entries(totals).map(([operator,byProduct])=>{const all=[...byProduct].map(([product,minutes])=>({product,minutes})).sort((a,b)=>b.minutes-a.minutes||a.product.localeCompare(b.product));return[operator,{items:all.slice(0,10).map(v=>({...v,minutes:Math.round(v.minutes)})),hasMore:all.length>10}];}));
 };
 const record=async()=>{const r=await tx.get<ProductionShift>('production-shift',text(input.id,100));check(r&&(visible(r)||confirm(r)),'Shift unavailable.',404);return r;};
 const revise=(r:ProductionShift,action:string,before:any,reason:string)=>reviseProductionShift(r,action,before,reason,{at:now(),by:actor,role:manager?'manager':u?.role||'operator',...(u?{actorId:u.id}:{})});
 const saveBatch=async(prepared:{r:ProductionShift;before:any}[],action:string,reason:string)=>{
  for(const {r,before} of prepared)revise(r,action,before,reason);
  await tx.putMany('production-shift',prepared.map(({r})=>({id:r.id,data:r})));
  return prepared.map(({r})=>safe(r));
 };
 const save=async(r:ProductionShift,action:string,before:any,reason='')=>{revise(r,action,before,reason);await persistProductionShift(tx,r,before);return visible(r)?{shift:safe(r)}:{readiness:narrow(r)};};
 const newReadiness=(operatorId:string)=>{const managerIds=assignedIds(operatorId,'managerIds','managerId'),leadIds=assignedIds(operatorId,'leadIds','leadId');return{status:'waiting_associate',requestedAt:now(),leadIds,managerIds,leadId:leadIds[0]||null,managerId:managerIds[0]||null};};
 const lateStartActorId=()=>u?.id||o!.id;
 const canLateStart=(operator:string)=>supervisorAccess(operator)||!u&&o?.id===operator;
 const activeLateStartLocks=async()=>{const locks=await tx.list<LateStartLock>('production-shift-late-start-lock'),active:LateStartLock[]=[];for(const lock of locks)if(Date.parse(lock.expiresAt)>Date.now())active.push(lock);else await tx.remove('production-shift-late-start-lock',`${lock.operator}:${lock.workDate}`);return active;};
 const hasQuickStartExclusion=async(operator:string,workDate:string,shift:'day'|'swing')=>(await tx.list<QuickStartExclusion>('production-shift-quick-exclusion')).some(record=>record.workDate===workDate&&record.shift===shift&&record.items?.some(item=>item.operator===operator));
 const lateStartSource=async(operator:string,workDate:string,shift:'day'|'swing')=>{const source=(await tx.list<ProductionShift>('production-shift')).filter(r=>r.operator===operator&&r.workDate<workDate&&r.shift===shift&&r.status==='closed').sort((a,b)=>b.workDate.localeCompare(a.workDate)||(b.updatedAt||'').localeCompare(a.updatedAt||'')||b.id.localeCompare(a.id))[0];if(!source)return null;const final=source.segments.at(-1),validWaiting=final?.kind==='waiting'&&final.stage==='Waiting for assignment'&&!final.station&&!final.product&&!final.productId,validAssigned=final?.kind!=='waiting'&&!!final?.product&&productionConfig.stages.includes(final.stage);if(!final||!validWaiting&&!validAssigned)return{sourceDate:source.workDate,item:null};return{sourceDate:source.workDate,item:{operator:source.operator,username:source.username,team:crewAssignment(operator).team||source.team,kind:final.kind,stage:final.stage,station:final.station,product:final.product,productId:final.productId,sourceId:source.id,sourceRevision:source.revision} satisfies QuickStartItem};};
 const lateStartWindow=(workDate:string,shift:'day'|'swing')=>{const start=pacificShiftStart(workDate,shift),end=pacificShiftEnd(workDate,shift),before=Date.now()<Date.parse(start),after=Date.now()>=Date.parse(end);return{start,end,enabled:!before&&!after,reason:before?`Available after the configured ${shift==='day'?'5:00am':'3:00pm'} Pacific shift start.`:after?'The fixed shift window has ended.':''};};
 const activeQuickOperators=async()=>new Set((await tx.list<Operator & {active?:boolean}>('production-operator')).filter(v=>v.active!==false&&fictionalAssociate.test(v.username)).map(v=>v.id));
 const quickPlan=(workDate:string,shift:'day'|'swing',records:ProductionShift[],active:Set<string>,lateLocks:LateStartLock[])=>{
  const eligibleSources=records.filter(r=>r.workDate<workDate&&r.shift===shift&&r.status==='closed'&&active.has(r.operator)&&supervisorAccess(r.operator)),sourceDate=eligibleSources.reduce((latest,r)=>r.workDate>latest?r.workDate:latest,''),byOperator=new Map<string,ProductionShift>();
  for(const r of eligibleSources)if(r.workDate===sourceDate){const prior=byOperator.get(r.operator);if(!prior||(r.updatedAt||'').localeCompare(prior.updatedAt||'')>0)byOperator.set(r.operator,r);}
  const starts:QuickStartItem[]=[],skips:any[]=[],planTime=Date.now();
  for(const source of [...byOperator.values()].sort((a,b)=>a.username.localeCompare(b.username,undefined,{numeric:true}))){
   const final=source.segments.at(-1),existing=records.find(r=>r.operator===source.operator&&r.workDate===workDate),open=records.find(r=>r.operator===source.operator&&r.segments.some(s=>!s.end));
   if(existing){skips.push({username:source.username,reason:'A shift already exists for this work date.'});continue;}if(open){skips.push({username:source.username,reason:'Another shift is still open.'});continue;}if(lateLocks.some(lock=>lock.operator===source.operator&&lock.workDate===workDate&&Date.parse(lock.expiresAt)>planTime)){skips.push({username:source.username,reason:'A late-start confirmation is already open.'});continue;}
   const validWaiting=final?.kind==='waiting'&&final.stage==='Waiting for assignment'&&!final.station&&!final.product&&!final.productId,validAssigned=final?.kind!=='waiting'&&!!final?.product&&productionConfig.stages.includes(final.stage);if(!final||!validWaiting&&!validAssigned){skips.push({username:source.username,reason:'The prior final segment cannot be resumed safely.'});continue;}
   starts.push({operator:source.operator,username:source.username,team:source.team,kind:final.kind,stage:final.stage,station:final.station,product:final.product,productId:final.productId,sourceId:source.id,sourceRevision:source.revision});
  }
  return{sourceDate,starts,skips};
  };
  const activeQuickLocks=async()=>{const locks=await tx.list<QuickStartLock>('production-shift-quick-lock'),active:QuickStartLock[]=[];for(const lock of locks)if(Date.parse(lock.expiresAt)>Date.now())active.push(lock);else await tx.remove('production-shift-quick-lock',`${lock.workDate}:${lock.shift}`);return active;};
  const quickClosePlan=(workDate:string,shift:'day'|'swing',records:ProductionShift[])=>{const endTime=fixedEnd(workDate,shift),closes:QuickCloseItem[]=[],skips:any[]=[];for(const r of records)if(r.workDate===workDate&&r.shift===shift&&fictionalAssociate.test(r.username)&&supervisorAccess(r.operator)&&['in_progress','submitted'].includes(r.status)){const last=r.segments.at(-1);if(!last){skips.push({username:r.username,reason:'The shift has no timeline.'});continue;}if(r.status==='in_progress'&&(last.end||Date.parse(last.start)>Date.parse(endTime))){skips.push({username:r.username,reason:'The active assignment cannot be ended at the configured shift time.'});continue;}if(r.status==='submitted'&&r.segments.some(s=>!s.end)){skips.push({username:r.username,reason:'The submitted shift is incomplete.'});continue;}closes.push({id:r.id,revision:r.revision,operator:r.operator,username:r.username,team:r.team,status:r.status as 'in_progress'|'submitted',kind:last.kind,stage:last.stage,product:last.product,start:last.start,end:last.end});}closes.sort((a,b)=>a.username.localeCompare(b.username,undefined,{numeric:true}));return{endTime,closes,skips};};
  const activeQuickCloseLocks=async()=>{const locks=await tx.list<QuickCloseLock>('production-shift-quick-close-lock'),active:QuickCloseLock[]=[];for(const lock of locks)if(Date.parse(lock.expiresAt)>Date.now())active.push(lock);else await tx.remove('production-shift-quick-close-lock',`${lock.workDate}:${lock.shift}`);return active;};
  const activeTestCBulkLocks=async()=>{const locks=await tx.list<TestCBulkLock>('production-shift-test-c-bulk-lock'),active:TestCBulkLock[]=[];for(const lock of locks)if(Date.parse(lock.expiresAt)>Date.now())active.push(lock);else await tx.remove('production-shift-test-c-bulk-lock',lock.token);return active;};
  const exclusions=(value:any,allowed:string[])=>{check(value===undefined||Array.isArray(value),'Invalid exclusion list.');const list=(value||[]).map((v:any)=>text(v,100));check(list.length<=allowed.length&&new Set(list).size===list.length&&list.every((v:string)=>allowed.includes(v)),'Invalid exclusion list.');return new Set<string>(list);};
 const shiftGroup=(r:any)=>`${r.workDate}:${r.shift}`;
 const queueStart=(r:any)=>Date.parse(r.queueStart||r.segments?.[0]?.start||r.createdAt||'')||0;
 const defaultQueueCompare=(a:any,b:any)=>queueStart(b)-queueStart(a)||(a.queueInitialOrderKey&&b.queueInitialOrderKey?String(b.queueInitialOrderKey).localeCompare(String(a.queueInitialOrderKey),undefined,{numeric:true,sensitivity:'base'}):0)||String(b.createdAt||'').localeCompare(String(a.createdAt||''))||String(a.id).localeCompare(String(b.id));
 const orderedForManager=(records:any[],orders:ShiftOrder[])=>{const output=[...records],byGroup=new Map<string,{positions:number[];rows:any[]}>();records.forEach((r,index)=>{const key=shiftGroup(r),group=byGroup.get(key)||{positions:[],rows:[]};group.positions.push(index);group.rows.push(r);byGroup.set(key,group);});for(const [key,group] of byGroup){const defaults=[...group.rows].sort(defaultQueueCompare),order=orders.find(v=>`${v.workDate}:${v.shift}`===key),ranked=new Map((order?.operators||[]).map((operator,index)=>[operator,index])),movable=(v:any)=>v.status==='in_progress'&&movableAssociate.test(v.operator),activeDefaults=defaults.filter(movable),unranked=activeDefaults.filter(v=>!ranked.has(v.operator)),rankedActive=activeDefaults.filter(v=>ranked.has(v.operator)).sort((a,b)=>ranked.get(a.operator)!-ranked.get(b.operator)!),active=[...unranked,...rankedActive];let cursor=0;const arranged=defaults.map(v=>movable(v)?active[cursor++]:v);group.positions.forEach((position,index)=>output[position]=arranged[index]);}return output;};
 const managerOrders=async()=>manager&&u?(await tx.list<ShiftOrder>('production-shift-order')).filter(v=>v.managerId===u.id):[];
 if(route==='production-shift-test-c-bulk-preview'){
  check(manager&&u,'Supervisor role required.',403);const hours=input.hours;check(typeof hours==='number'&&Number.isFinite(hours)&&hours>=0.5&&hours<=9.5&&Number.isInteger(hours*2),'Choose hours in half-hour steps from 0.5 through 9.5.');check(Array.isArray(input.visibleShifts)&&input.visibleShifts.length>0&&input.visibleShifts.length<=250,'Choose the visible In-progress shifts.');
  const review=input.requestId===undefined?undefined:testCBulkRequest(input.requestId,u.id);
  // Both routes hold the same workspace transaction lock. A cancellation that
  // arrives before Review must prevent that exact request from acquiring a lock.
  if(review){check(review.deadline>Date.now(),'This Test C review request has expired. Review again.',409);check(!await tx.get(testCBulkCancellation,review.key),'This Test C review request was cancelled. Review again.',409);}
  const requested:{id:string;revision:number}[]=input.visibleShifts.map((item:any)=>({id:text(item?.id,100),revision:item?.revision})),requestedIds=new Set(requested.map(item=>item.id));check(requestedIds.size===requested.length&&requested.every(item=>Number.isSafeInteger(item.revision)&&item.revision>=0),'Invalid visible shift selection.');const records:ProductionShift[]=[];
  const byId=await tx.getMany<ProductionShift>('production-shift',[...requestedIds]);
  for(const item of requested){const r=byId.get(item.id);check(r&&r.revision===item.revision&&r.status==='in_progress'&&visible(r)&&supervisorAccess(r.operator),'Only current visible In-progress shifts may be included.',409);records.push(r);}
  const active=await activeTestCBulkLocks();check(!review||!active.some(lock=>lock.managerId===u.id&&lock.requestId===review.requestId),'This Test C review already has an open preview.',409);check(!active.some(lock=>lock.advances.some(item=>requestedIds.has(item.id))),'Another Manager already has a Test C bulk preview open for one of these shifts.',409);const advances:TestCBulkItem[]=[],skips:any[]=[];
  for(const r of records){const last=r.segments.at(-1);if(!last||last.end||last.kind!=='production'||!last.product||!productionConfig.stages.includes(last.stage)){skips.push({id:r.id,operator:r.operator,username:r.username,reason:'The current assignment is not an active production station.'});continue;}const boundary=new Date(Date.parse(last.start)+hours*60*60*1000),cutoff=fixedEnd(r.workDate,r.shift==='swing'?'swing':'day');if(!Number.isFinite(boundary.getTime())||Date.now()<boundary.getTime()){skips.push({id:r.id,operator:r.operator,username:r.username,reason:`The current station has not reached ${hours} hours.`});continue;}if(boundary.getTime()>Date.parse(cutoff)){skips.push({id:r.id,operator:r.operator,username:r.username,reason:'The changeover would pass the fixed shift close.'});continue;}const index=productionConfig.stages.indexOf(last.stage),toStage=productionConfig.stages[(index+1)%productionConfig.stages.length];advances.push({id:r.id,revision:r.revision,operator:r.operator,username:r.username,fromStage:last.stage,toStage,product:last.product,boundary:boundary.toISOString()});}
  check(advances.length>0,'No visible In-progress associates are eligible for this Test C changeover.',409);const lock:TestCBulkLock={token:id(),...(review?{requestId:review.requestId}:{}),managerId:u.id,managerUsername:actor,hours,advances:structuredClone(advances),createdAt:now(),expiresAt:new Date(Date.now()+testCBulkLifetime).toISOString()};await tx.put('production-shift-test-c-bulk-lock',lock.token,lock);return{token:lock.token,hours,expiresAt:lock.expiresAt,advances:advances.map(({revision,boundary,...item})=>item),skips};
 }
 if(route==='production-shift-test-c-bulk-cancel'){
  check(manager&&u,'Supervisor role required.',403);
  if(input.requestId!==undefined){
   const review=testCBulkRequest(input.requestId,u.id),token=input.token===undefined?undefined:text(input.token,100);
   const lock=(await activeTestCBulkLocks()).find(value=>value.managerId===u.id&&(token===undefined?value.requestId===review.requestId:value.token===token&&(value.requestId===undefined||value.requestId===review.requestId)));
   // A response token means the preview already exists. Require both IDs to
   // match when correlated; a preview created by the old API has only a token.
   if(token!==undefined&&!lock)return{cancelled:false};
   if(lock)await tx.remove('production-shift-test-c-bulk-lock',lock.token);
   // Expire the marker when this ID can no longer create a preview. An existing
   // preview can outlive its request ID and still be cancelled above.
   const mayStillArrive=(token===undefined||lock?.requestId===review.requestId)&&review.deadline>Date.now();
   if(mayStillArrive)await tx.put(testCBulkCancellation,review.key,{expires:new Date(review.deadline).toISOString()});
   return{cancelled:!!lock||mayStillArrive};
  }
  const token=text(input.token,100),lock=(await activeTestCBulkLocks()).find(value=>value.token===token&&value.managerId===u.id);if(lock)await tx.remove('production-shift-test-c-bulk-lock',lock.token);return{cancelled:!!lock};
 }
 if(route==='production-shift-test-c-bulk-confirm'){
  check(manager&&u,'Supervisor role required.',403);const token=text(input.token,100),lock=(await activeTestCBulkLocks()).find(value=>value.token===token);check(lock&&lock.managerId===u.id,'This Test C bulk preview is unavailable or expired. Create a new preview.',409);const excludedSet=exclusions(input.excludedOperators,lock.advances.map(item=>item.operator)),included=lock.advances.filter(item=>!excludedSet.has(item.operator)),records:ProductionShift[]=[];
  const byId=await tx.getMany<ProductionShift>('production-shift',included.map(item=>item.id));
  for(const item of included){const r=byId.get(item.id),last=r?.segments.at(-1);check(r&&r.revision===item.revision&&r.status==='in_progress'&&supervisorAccess(r.operator)&&last&&!last.end&&last.kind==='production'&&last.stage===item.fromStage&&last.product===item.product&&new Date(Date.parse(last.start)+lock.hours*60*60*1000).toISOString()===item.boundary,'A shift changed after the preview. Cancel and create a new preview.',409);records.push(r);}
  const prepared=records.map((current,index)=>{const item=included[index],r=structuredClone(current),before={status:r.status,segments:structuredClone(r.segments),readiness:structuredClone(r.readiness),data:structuredClone(r.data),workDate:r.workDate,shift:r.shift},last=r.segments.at(-1)!;check(Date.now()>=Date.parse(item.boundary)&&Date.parse(item.boundary)<=Date.parse(fixedEnd(r.workDate,r.shift==='swing'?'swing':'day')),'A shift changed after the preview. Cancel and create a new preview.',409);last.end=item.boundary;r.segments.push({id:id(),kind:'production',start:item.boundary,end:null,stage:item.toStage,station:item.toStage,product:last.product,...(last.productId?{productId:last.productId}:{}),reportedMoves:null,sopReadySource:'demo_preselected'});r.readiness=null;timeline(r.segments,false);return{r,before};});
  const advanced=await saveBatch(prepared,'test-c-plus-n-bulk',testCBulkReason(lock.hours));await tx.remove('production-shift-test-c-bulk-lock',lock.token);return{advanced,excluded:lock.advances.filter(item=>excludedSet.has(item.operator)).map(({id,revision,fromStage,toStage,product,boundary,...item})=>item)};
 }
 if(route==='production-shift-order-move'){
  check(manager&&u,'Supervisor role required.',403);const workDate=validDate(input.workDate);check(input.shift==='day'||input.shift==='swing','Choose Day or Swing shift.');check(input.direction==='up'||input.direction==='down','Choose Up or Down.');const shift: 'day'|'swing'=input.shift,operator=text(input.operator,100),direction: 'up'|'down'=input.direction;check(Array.isArray(input.visibleOperators)&&input.visibleOperators.length>0&&input.visibleOperators.length<=250,'Choose the visible in-progress associates.');const requested=input.visibleOperators.map((v:any)=>text(v,100));check(new Set(requested).size===requested.length&&requested.includes(operator),'Invalid visible associate order.');
  const records=(await tx.list<ProductionShift>('production-shift')).filter(r=>r.workDate===workDate&&r.shift===shift&&visible(r)),orders=await managerOrders(),current=orderedForManager(records,orders).filter(r=>r.status==='in_progress'&&movableAssociate.test(r.operator)),byOperator=new Map(current.map(r=>[r.operator,r]));check(requested.every((value:string)=>byOperator.has(value))&&byOperator.has(operator),'Only visible In-progress associates can be reordered.',409);const visibleOrder=current.filter(r=>requested.includes(r.operator)).map(r=>r.operator);check(visibleOrder.length===requested.length,'The visible shift list changed. Refresh before reordering.',409);const at=visibleOrder.indexOf(operator),next=direction==='up'?at-1:at+1;check(next>=0&&next<visibleOrder.length,'This associate is already at that edge.');[visibleOrder[at],visibleOrder[next]]=[visibleOrder[next],visibleOrder[at]];let cursor=0;const visibleSet=new Set(visibleOrder),fullOrder=current.map(r=>visibleSet.has(r.operator)?visibleOrder[cursor++]:r.operator),record:ShiftOrder={managerId:u.id,workDate,shift,operators:fullOrder,updatedAt:now()};await tx.put('production-shift-order',`${u.id}:${workDate}:${shift}`,record);return{orderedOperators:visibleOrder};
 }
 if(route==='production-shift-order-set'){
  check(manager&&u,'Supervisor role required.',403);const workDate=validDate(input.workDate);check(input.shift==='day'||input.shift==='swing','Choose Day or Swing shift.');const shift: 'day'|'swing'=input.shift;check(Array.isArray(input.visibleOperators)&&input.visibleOperators.length>0&&input.visibleOperators.length<=250&&Array.isArray(input.orderedOperators)&&input.orderedOperators.length===input.visibleOperators.length,'Choose the visible in-progress associates.');const requested=input.visibleOperators.map((v:any)=>text(v,100)),ordered=input.orderedOperators.map((v:any)=>text(v,100));check(new Set(requested).size===requested.length&&new Set(ordered).size===ordered.length&&ordered.every((value:string)=>requested.includes(value)),'Invalid visible associate order.');
  const records=(await tx.list<ProductionShift>('production-shift')).filter(r=>r.workDate===workDate&&r.shift===shift&&visible(r)),orders=await managerOrders(),current=orderedForManager(records,orders).filter(r=>r.status==='in_progress'&&movableAssociate.test(r.operator)),byOperator=new Map(current.map(r=>[r.operator,r]));check(requested.every((value:string)=>byOperator.has(value)),'Only visible In-progress associates can be reordered.',409);const visibleOrder=current.filter(r=>requested.includes(r.operator)).map(r=>r.operator);check(visibleOrder.length===requested.length&&visibleOrder.every((value,index)=>value===requested[index]),'Queue changed. Refresh before reordering.',409);let cursor=0;const visibleSet=new Set(ordered),fullOrder=current.map(r=>visibleSet.has(r.operator)?ordered[cursor++]:r.operator),record:ShiftOrder={managerId:u.id,workDate,shift,operators:fullOrder,updatedAt:now()};await tx.put('production-shift-order',`${u.id}:${workDate}:${shift}`,record);return{visibleOperators:ordered};
 }
 if(route==='production-shift-quick-status'){
  check(manager,'Supervisor role required.',403);const throughDate=validDate(input.workDate);check(throughDate<=workToday(),'Work date cannot be in the future.');const locks=await activeQuickLocks(),closeLocks=await activeQuickCloseLocks(),lateLocks=await activeLateStartLocks(),records=await tx.list<ProductionShift>('production-shift'),active=await activeQuickOperators(),result:any={};
  for(const shift of ['day','swing'] as const){const closeWorkDate=quickCloseWorkDate(throughDate,shift),plan=quickPlan(throughDate,shift,records,active,lateLocks),closePlan=quickClosePlan(closeWorkDate,shift,records),openLock=locks.find(v=>v.workDate===throughDate&&v.shift===shift&&Date.parse(v.expiresAt)>Date.now()),closeLockForOpen=closeLocks.find(v=>v.workDate===throughDate&&v.shift===shift&&Date.parse(v.expiresAt)>Date.now()),closeLock=closeLocks.find(v=>v.workDate===closeWorkDate&&v.shift===shift&&Date.parse(v.expiresAt)>Date.now()),openLockForClose=locks.find(v=>v.workDate===closeWorkDate&&v.shift===shift&&Date.parse(v.expiresAt)>Date.now()),lateLockForClose=lateLocks.find(v=>v.workDate===closeWorkDate&&v.shift===shift&&Date.parse(v.expiresAt)>Date.now()),closeTimeReached=Date.now()>=Date.parse(closePlan.endTime);result[shift]={eligible:plan.starts.length,skipped:plan.skips.length,enabled:plan.starts.length>0&&!openLock&&!closeLockForOpen,locked:!!openLock||!!closeLockForOpen,closeWorkDate,closeEligible:closePlan.closes.length,closeSkipped:closePlan.skips.length,closeEnabled:closePlan.closes.length>0&&closeTimeReached&&!closeLock&&!openLockForClose&&!lateLockForClose,closeLocked:!!closeLock||!!openLockForClose||!!lateLockForClose,closeTimeReached};}return result;
 }
 if(route==='production-shift-quick-preview'){
  check(manager&&u,'Supervisor role required.',403);const workDate=validDate(input.workDate),shift=input.shift==='swing'?'swing':'day';check(workDate<=workToday(),'Work date cannot be in the future.');const key=`${workDate}:${shift}`,existing=(await activeQuickLocks()).find(v=>v.workDate===workDate&&v.shift===shift),closing=(await activeQuickCloseLocks()).find(v=>v.workDate===workDate&&v.shift===shift);check(!existing&&!closing,'Another Manager already has a bulk preview open for this shift.',409);
  const plan=quickPlan(workDate,shift,await tx.list<ProductionShift>('production-shift'),await activeQuickOperators(),await activeLateStartLocks());check(plan.starts.length>0,'No eligible associates are available for this quick start.',409);const lock:QuickStartLock={token:id(),managerId:u.id,managerUsername:actor,workDate,shift,starts:structuredClone(plan.starts),createdAt:now(),expiresAt:new Date(Date.now()+15*60000).toISOString()};await tx.put('production-shift-quick-lock',key,lock);
  return{token:lock.token,workDate,sourceDate:plan.sourceDate,shift,startTime:shift==='day'?'5:00am':'3:00pm',expiresAt:lock.expiresAt,starts:plan.starts.map(({sourceId,sourceRevision,...v})=>v),skips:plan.skips};
 }
 if(route==='production-shift-quick-cancel'){
  check(manager&&u,'Supervisor role required.',403);const token=text(input.token,100),locks=await activeQuickLocks(),lock=locks.find(v=>v.token===token&&v.managerId===u.id);if(lock)await tx.remove('production-shift-quick-lock',`${lock.workDate}:${lock.shift}`);return{cancelled:!!lock};
 }
 if(route==='production-shift-quick-confirm'){
  check(manager&&u,'Supervisor role required.',403);const token=text(input.token,100),locks=await activeQuickLocks(),lock=locks.find(v=>v.token===token);check(lock&&lock.managerId===u.id,'This quick-start preview is unavailable or expired. Create a new preview.',409);
  const excludedSet=exclusions(input.excludedOperators,lock.starts.map(v=>v.operator)),included=lock.starts.filter(item=>!excludedSet.has(item.operator));
  const sources=await tx.getMany<ProductionShift>('production-shift',included.map(item=>item.sourceId));
  for(const item of included){const source=sources.get(item.sourceId);check(source?.revision===item.sourceRevision&&source.status==='closed','A prior shift changed after the preview. Cancel and create a new preview.',409);}
  const conflicts=await tx.productionShiftStartConflicts(lock.workDate,included.map(item=>item.operator)),operators=await tx.list<any>('production-operator'),activeById=new Map(operators.filter(v=>v.active!==false&&fictionalAssociate.test(v.username)).map(v=>[v.id,v])),form=await tx.get('production-form','arr'),prepared:{r:ProductionShift;before:null}[]=[],skipped:any[]=[],excluded:QuickStartExcludedItem[]=[];const reason=`Quick shift start for all ${lock.shift==='day'?'Day':'Swing'} at ${lock.shift==='day'?'5am':'3pm'} by - ${actor}`,start=pacificShiftStart(lock.workDate,lock.shift);
  for(const item of lock.starts){const operator:any=activeById.get(item.operator),queueInitialOrderKey=[operator?.profile?.firstName,operator?.profile?.lastName].filter(Boolean).join(' ').trim()||item.username;if(excludedSet.has(item.operator)){excluded.push({operator:item.operator,username:item.username,team:item.team,queueInitialOrderKey});continue;}if(!operator){skipped.push({username:item.username,reason:'The associate account is no longer active or eligible.'});continue;}if(!supervisorAccess(item.operator)){skipped.push({username:item.username,reason:'The associate is no longer assigned to this Supervisor.'});continue;}if(conflicts.get(item.operator)===true){skipped.push({username:item.username,reason:'A shift already exists for this work date.'});continue;}if(conflicts.get(item.operator)===false){skipped.push({username:item.username,reason:'Another shift is still open.'});continue;}const readiness=item.kind==='training'?newReadiness(item.operator):null,resumed=item.kind==='waiting'?waitingAssignment():{stage:item.stage,station:item.station,product:item.product,productId:item.productId};const segment:ShiftSegment={id:id(),kind:item.kind,start,end:null,...resumed,reportedMoves:null,...(item.kind==='production'?{sopReadySource:'demo_preselected' as const}:{})};const r:ProductionShift={id:id(),operator:item.operator,username:item.username,workDate:lock.workDate,shift:lock.shift,team:item.team,status:'in_progress',revision:0,segments:[segment],data:{},formSnapshot:productionFormSnapshot(form),createdAt:now(),updatedAt:now(),shares:{},readiness,history:[],queueInitialOrderKey};prepared.push({r,before:null});}
  const created=await saveBatch(prepared,'start',reason);
  const exclusionKey=`${u.id}:${lock.workDate}:${lock.shift}`;if(excluded.length)await tx.put('production-shift-quick-exclusion',exclusionKey,{managerId:u.id,workDate:lock.workDate,shift:lock.shift,items:excluded,createdAt:now()} satisfies QuickStartExclusion);else await tx.remove('production-shift-quick-exclusion',exclusionKey);
  await tx.remove('production-shift-quick-lock',`${lock.workDate}:${lock.shift}`);return{created,skipped,excluded:excluded.map(({queueInitialOrderKey,...v})=>v)};
  }
  if(route==='production-shift-late-start-preview'){
  const operator=text(input.operator,100),workDate=validDate(input.workDate);check(input.shift==='day'||input.shift==='swing','Choose Day or Swing shift.');const shift: 'day'|'swing'=input.shift;check(canLateStart(operator),'Assigned Supervisor or associate access required.',403);check(await hasQuickStartExclusion(operator,workDate,shift),'This Not started row is no longer available.',409);
  const key=`${operator}:${workDate}`,existingLock=(await activeLateStartLocks()).find(lock=>lock.operator===operator&&lock.workDate===workDate);check(!existingLock,'A Get started confirmation is already open for this associate.',409);const openLocks=await activeQuickLocks(),closeLocks=await activeQuickCloseLocks();check(!openLocks.some(lock=>lock.workDate===workDate&&lock.starts.some(item=>item.operator===operator)),'A Manager is preparing this shift start. Try again after that preview is finished.',409);check(!closeLocks.some(lock=>lock.workDate===workDate&&lock.shift===shift),'A Manager is preparing to close this shift group. Try again after that preview is finished.',409);
  const window=lateStartWindow(workDate,shift);check(window.enabled,'Get started is available only during the fixed shift window.',409);const source=await lateStartSource(operator,workDate,shift);check(source,'No prior closed matching shift is available.',409);check(source.item,'The most recent closed matching shift cannot be resumed safely.',409);const operators=await tx.list<any>('production-operator'),account=operators.find(value=>value.id===operator&&value.active!==false&&fictionalAssociate.test(value.username));check(account,'The associate account is no longer active or eligible.',409);const records=await tx.list<ProductionShift>('production-shift');check(!records.some(r=>r.operator===operator&&r.workDate===workDate),'A shift already exists for this work date.',409);check(!records.some(r=>r.operator===operator&&r.segments.some(segment=>!segment.end)),'Another shift is still open.',409);
  const lock:LateStartLock={token:id(),actorId:lateStartActorId(),operator,username:account.username,team:crewAssignment(operator).team||source.item.team,workDate,shift,startTime:now(),sourceDate:source.sourceDate,item:structuredClone(source.item),createdAt:now(),expiresAt:new Date(Date.now()+15*60000).toISOString()};await tx.put('production-shift-late-start-lock',key,lock);return{token:lock.token,operator,username:lock.username,team:lock.team,workDate,shift,startTime:lock.startTime,sourceDate:lock.sourceDate,expiresAt:lock.expiresAt,assignment:{kind:lock.item.kind,stage:lock.item.stage,station:lock.item.station,product:lock.item.product}};
  }
  if(route==='production-shift-late-start-cancel'){
  const token=text(input.token,100),lock=(await activeLateStartLocks()).find(value=>value.token===token&&value.actorId===lateStartActorId());if(lock)await tx.remove('production-shift-late-start-lock',`${lock.operator}:${lock.workDate}`);return{cancelled:!!lock};
  }
  if(route==='production-shift-late-start-confirm'){
  const token=text(input.token,100),lock=(await activeLateStartLocks()).find(value=>value.token===token);check(lock&&lock.actorId===lateStartActorId(),'This Get started confirmation is unavailable or expired. Open it again.',409);check(canLateStart(lock.operator),'Assigned Supervisor or associate access required.',403);check(await hasQuickStartExclusion(lock.operator,lock.workDate,lock.shift),'This Not started row is no longer available.',409);check(!(await activeQuickCloseLocks()).some(value=>value.workDate===lock.workDate&&value.shift===lock.shift),'A Manager is preparing to close this shift group. Try again after that preview is finished.',409);check(lateStartWindow(lock.workDate,lock.shift).enabled,'Get started is available only during the fixed shift window.',409);const source=await lateStartSource(lock.operator,lock.workDate,lock.shift);check(source?.item&&source.item.sourceId===lock.item.sourceId&&source.item.sourceRevision===lock.item.sourceRevision,'The prior shift changed after confirmation opened. Cancel and try again.',409);const sourceRecord=await tx.get<ProductionShift>('production-shift',lock.item.sourceId);check(sourceRecord?.revision===lock.item.sourceRevision&&sourceRecord.status==='closed','The prior shift changed after confirmation opened. Cancel and try again.',409);const operators=await tx.list<any>('production-operator'),account=operators.find(value=>value.id===lock.operator&&value.active!==false&&fictionalAssociate.test(value.username));check(account,'The associate account is no longer active or eligible.',409);const records=await tx.list<ProductionShift>('production-shift');check(!records.some(r=>r.operator===lock.operator&&r.workDate===lock.workDate),'A shift already exists for this work date.',409);check(!records.some(r=>r.operator===lock.operator&&r.segments.some(segment=>!segment.end)),'Another shift is still open.',409);check(!(await activeQuickLocks()).some(value=>value.workDate===lock.workDate&&value.starts.some(item=>item.operator===lock.operator)),'A Manager is preparing this shift start. Try again after that preview is finished.',409);
  const form=await tx.get('production-form','arr'),readiness=lock.item.kind==='training'?newReadiness(lock.operator):null,resumed=lock.item.kind==='waiting'?waitingAssignment():{stage:lock.item.stage,station:lock.item.station,product:lock.item.product,productId:lock.item.productId},segment:ShiftSegment={id:id(),kind:lock.item.kind,start:lock.startTime,end:null,...resumed,reportedMoves:null,...(lock.item.kind==='production'?{sopReadySource:'demo_preselected' as const}:{})},r:ProductionShift={id:id(),operator:lock.operator,username:account.username,workDate:lock.workDate,shift:lock.shift,team:crewAssignment(lock.operator).team||lock.team,status:'in_progress',revision:0,segments:[segment],data:{},formSnapshot:productionFormSnapshot(form),createdAt:now(),updatedAt:now(),shares:{},readiness,history:[]};const result=await save(r,'late-start',null,`Late shift start from Not started row by - ${actor}`);await tx.remove('production-shift-late-start-lock',`${lock.operator}:${lock.workDate}`);return result;
  }
  if(route==='production-shift-quick-close-preview'){
  check(manager&&u,'Supervisor role required.',403);const throughDate=validDate(input.workDate),shift=input.shift==='swing'?'swing':'day',workDate=quickCloseWorkDate(throughDate,shift);check(throughDate<=workToday(),'Work date cannot be in the future.');const key=`${workDate}:${shift}`,existing=(await activeQuickCloseLocks()).find(v=>v.workDate===workDate&&v.shift===shift),opening=(await activeQuickLocks()).find(v=>v.workDate===workDate&&v.shift===shift),lateOpening=(await activeLateStartLocks()).find(v=>v.workDate===workDate&&v.shift===shift);check(!lateOpening,'A Get started confirmation is open for this shift group. Finish or cancel it before creating a bulk-close preview.',409);check(!existing&&!opening,'Another Manager already has a bulk preview open for this shift.',409);const plan=quickClosePlan(workDate,shift,await tx.list<ProductionShift>('production-shift'));check(Date.now()>=Date.parse(plan.endTime),'The configured shift end time has not arrived yet.',409);check(plan.closes.length>0,'No eligible shifts are available for this quick close.',409);const lock:QuickCloseLock={token:id(),managerId:u.id,managerUsername:actor,throughDate,workDate,shift,endTime:plan.endTime,closes:structuredClone(plan.closes),createdAt:now(),expiresAt:new Date(Date.now()+15*60000).toISOString()};await tx.put('production-shift-quick-close-lock',key,lock);return{token:lock.token,throughDate,workDate,shift,endTime:lock.endTime,endLabel:shift==='day'?'3:30pm':'2:00am',expiresAt:lock.expiresAt,closes:lock.closes.map(({id,revision,...v})=>v),skips:plan.skips};
 }
 if(route==='production-shift-quick-close-cancel'){
  check(manager&&u,'Supervisor role required.',403);const token=text(input.token,100),locks=await activeQuickCloseLocks(),lock=locks.find(v=>v.token===token&&v.managerId===u.id);if(lock)await tx.remove('production-shift-quick-close-lock',`${lock.workDate}:${lock.shift}`);return{cancelled:!!lock};
 }
 if(route==='production-shift-quick-close-confirm'){
  check(manager&&u,'Supervisor role required.',403);const token=text(input.token,100),locks=await activeQuickCloseLocks(),lock=locks.find(v=>v.token===token);check(lock&&lock.managerId===u.id,'This quick-close preview is unavailable or expired. Create a new preview.',409);check(Date.now()>=Date.parse(lock.endTime),'The configured shift end time has not arrived yet.',409);const excludedSet=exclusions(input.excludedOperators,lock.closes.map(v=>v.operator)),included=lock.closes.filter(v=>!excludedSet.has(v.operator)),records:ProductionShift[]=[];
  const byId=await tx.getMany<ProductionShift>('production-shift',included.map(item=>item.id));
  for(const item of included){const r=byId.get(item.id);check(r&&r.revision===item.revision&&r.status===item.status&&r.workDate===lock.workDate&&r.shift===lock.shift&&supervisorAccess(r.operator),'A shift changed after the preview. Cancel and create a new preview.',409);records.push(r);}
  const prepared=records.map(current=>{const r=structuredClone(current),before={status:r.status,segments:structuredClone(r.segments),readiness:structuredClone(r.readiness),data:structuredClone(r.data),workDate:r.workDate,shift:r.shift};finishProductionShiftAt(r,lock.endTime,now());return{r,before};}),reason=`Test close of entire ${lock.shift} shift on ${lock.workDate} at ${lock.shift==='day'?'3:30pm':'2:00am'}`;
  const closed=await saveBatch(prepared,'quick-close',reason);
  if(prepared.length){
   // All records were validated against the same date/shift; clean all managers' queues for that group once.
   const closedOperators=new Set(prepared.map(({r})=>r.operator)),changed:{id:string;data:ShiftOrder}[]=[],empty:string[]=[];
   for(const order of await tx.list<ShiftOrder>('production-shift-order'))if(order.workDate===lock.workDate&&order.shift===lock.shift){
    const operators=order.operators.filter(operator=>!closedOperators.has(operator));
    if(operators.length===order.operators.length)continue;
    const key=`${order.managerId}:${order.workDate}:${order.shift}`;
    if(operators.length)changed.push({id:key,data:{...order,operators}});else empty.push(key);
   }
   await tx.putMany('production-shift-order',changed);await tx.removeMany('production-shift-order',empty);
  }
  await tx.remove('production-shift-quick-close-lock',`${lock.workDate}:${lock.shift}`);return{closed,excluded:lock.closes.filter(v=>excludedSet.has(v.operator)).map(({id,revision,...v})=>v)};
 }
 if(route==='production-shift-start'){
  check(!u&&o,'Use your associate account to begin a shift.',403);const actualStart=stamp(input.actualTime),date=input.workDate?validDate(input.workDate):shiftWorkDate(actualStart,settings.cutoffHour??3),key=id(),defaultShift=settings.crewAssignments?.[o.id]?.defaultShift||'day',selectedShift=text(input.shift||defaultShift,30);check(date<=workToday(),'Work date cannot be in the future.');check(productionConfig.shifts.some(s=>s.id===selectedShift),'Choose a valid shift.');const quickLocks=await activeQuickLocks(),quickCloseLocks=await activeQuickCloseLocks(),lateLocks=await activeLateStartLocks();check(!lateLocks.some(v=>v.operator===o.id&&v.workDate===date),'A Get started confirmation is open for this shift. Finish or cancel it before using the full Begin shift form.',409);check(!quickLocks.some(v=>v.workDate===date&&v.starts.some(item=>item.operator===o.id)),'A Manager is preparing this shift start. Please come back shortly; after it opens, update your shift if today’s assignment is different.',409);check(!quickCloseLocks.some(v=>v.workDate===date&&v.shift===selectedShift),'A Manager is preparing to close this shift group. Please come back after that preview is finished.',409);check(input.waitingForAssignment===true||input.needsReadiness===true||input.sopReady===true||typeof input.data?.sopClarity==='number','Select your SOP understanding or request SOP review before starting.');
  check(!(await tx.list<ProductionShift>('production-shift')).some(r=>r.operator===o.id&&r.workDate===date),'A shift already exists for this work date. Open it to continue.',409);
  const open=(await tx.list<ProductionShift>('production-shift')).some(r=>r.operator===o.id&&r.segments.some(s=>!s.end));check(!open,'Finish the existing open shift first.',409);
  const start=actualStart,a=input.waitingForAssignment===true?waitingAssignment():await resolvedAssignment(input.assignment),form=await tx.get('production-form','arr');const crew=settings.crewAssignments?.[o.id];check((settings.teams||productionConfig.teams).includes(crew?.team||input.team||'Team A'),'Choose a configured crew.');
  const r:ProductionShift={id:key,operator:o.id,username:o.username,workDate:date,shift:selectedShift,team:crew?.team||text(input.team||'Team A',100),status:'in_progress',revision:0,segments:[{id:id(),kind:input.waitingForAssignment===true?'waiting':input.needsReadiness?'training':'production',start,end:null,...a,reportedMoves:null,...(input.waitingForAssignment!==true&&!input.needsReadiness&&(input.sopReady===true||typeof input.data?.sopClarity==='number')?{sopReadySource:input.sopReady===true?(input.sopReadySource==='demo_preselected'?'demo_preselected' as const:'associate' as const):'legacy_score' as const}:{})}],data:definitionAnswers(input.waitingForAssignment===true?{...(form?.definition||initialDefinition('arr')),fields:(form?.definition||initialDefinition('arr')).fields.filter((f:any)=>!['stage','product','sopClarity','readiness'].includes(f.key))}:form?.definition||initialDefinition('arr'),input.data||{},'bod'),formSnapshot:productionFormSnapshot(form),createdAt:now(),updatedAt:now(),shares:{},readiness:input.waitingForAssignment!==true&&input.needsReadiness?newReadiness(o.id):null,history:[]};
  return save(r,'start',null);
 }
 if(route==='production-shift-close-many'){
  check(manager,'Supervisor role required.',403);check(Array.isArray(input.shifts)&&input.shifts.length>0&&input.shifts.length<=100,'Select 1 to 100 shifts.');
  const records:ProductionShift[]=[];const seen=new Set<string>();
  for(const item of input.shifts){check(!seen.has(item.id),'Duplicate shift selection.');seen.add(item.id);const r=await tx.get<ProductionShift>('production-shift',text(item.id,100));check(r&&visible(r)&&supervisorAccess(r.operator)&&r.revision===item.revision,'A selected shift changed or is unavailable. Refresh before closeout.',409);check(r.status==='submitted'&&r.segments.every(s=>s.end),'Incomplete or unsubmitted shifts cannot be closed.');records.push(r);}
  const shifts=[];for(const r of records){const before={status:r.status,segments:structuredClone(r.segments),readiness:structuredClone(r.readiness),data:structuredClone(r.data),workDate:r.workDate,shift:r.shift};r.status='closed';shifts.push((await save(r,'close',before)).shift);}return{shifts};
 }
 if(route==='production-shift-presence'){
  check(u&&(fullShiftView||formAccess),'Staff access required.',403);const from=validDate(input.from||dayOffset(workToday(),-14)),to=validDate(input.to||workToday());check(from<=to,'Invalid date range.');const teams=Array.isArray(input.teams)?input.teams.map((v:any)=>text(v,100)):[];
  const shifts=(await tx.productionShiftPresence(from,to,teams,input.hideClosed===true)).filter((r:any)=>visible(r));return{shifts:(manager?orderedForManager(shifts,await managerOrders()):shifts).map((r:any)=>{const c={...r};delete c.queueStart;delete c.queueInitialOrderKey;return c;})};
 }
 if(route==='production-shift-list'){
  const from=validDate(input.from||dayOffset(workToday(),-14)),to=validDate(input.to||workToday());check(from<=to,'Invalid date range.');const readiness=[],visibleRecords:ProductionShift[]=[],allRecords=await tx.list<ProductionShift>('production-shift');
  for(const r of allRecords)if(r.workDate>=from&&r.workDate<=to&&(!input.teams?.length||input.teams.includes(r.team))){if(visible(r))visibleRecords.push(r);if(r.readiness&&['waiting_associate','waiting_confirmation'].includes(r.readiness.status)&&confirm(r))readiness.push(narrow(r));}
  const displayedRecords=input.hideClosed===true?visibleRecords.filter(r=>r.status!=='closed'):visibleRecords,ordered=manager?orderedForManager(displayedRecords,await managerOrders()):displayedRecords,quickStartExcluded:any[]=[];
  if((manager||fullShiftView||!u&&o)&&to){
   const existing=new Set(allRecords.filter(r=>r.workDate===to).map(r=>`${r.operator}:${r.workDate}`)),seen=new Set<string>(),operators=new Map((await tx.list<any>('production-operator')).map(value=>[value.id,value])),lateLocks=await activeLateStartLocks(),bulkOpenLocks=await activeQuickLocks(),bulkCloseLocks=await activeQuickCloseLocks();
   for(const record of await tx.list<QuickStartExclusion>('production-shift-quick-exclusion'))if(record.workDate===to&&record.items)for(const item of record.items){
    const key=`${item.operator}:${record.workDate}:${record.shift}`;if(seen.has(key)||existing.has(`${item.operator}:${record.workDate}`)||!(supervisorAccess(item.operator)||fullShiftView||!u&&o?.id===item.operator)||input.teams?.length&&!input.teams.includes(item.team))continue;seen.add(key);
    const source=await lateStartSource(item.operator,record.workDate,record.shift),sourceItem=source?.item||null,window=lateStartWindow(record.workDate,record.shift),account=operators.get(item.operator),authorized=canLateStart(item.operator),open=allRecords.some(r=>r.operator===item.operator&&r.segments.some(segment=>!segment.end)),locked=lateLocks.some(lock=>lock.operator===item.operator&&lock.workDate===record.workDate),bulkOpenLocked=bulkOpenLocks.some(lock=>lock.workDate===record.workDate&&lock.starts.some(start=>start.operator===item.operator)),bulkCloseLocked=bulkCloseLocks.some(lock=>lock.workDate===record.workDate&&lock.shift===record.shift),lateStartReason=!authorized?'Assigned Manager or associate access required.':!account||account.active===false||!fictionalAssociate.test(account.username)?'The associate account is no longer active or eligible.':open?'Another shift is still open.':locked?'A Get started confirmation is already open.':bulkOpenLocked?'A Manager is preparing this bulk shift start.':bulkCloseLocked?'A Manager is preparing to close this shift group.':!source?'No prior closed matching shift is available.':!sourceItem?'The most recent closed matching shift cannot be resumed safely.':window.reason;
    quickStartExcluded.push({...item,workDate:record.workDate,shift:record.shift,lateStartEnabled:authorized&&!!account&&account.active!==false&&fictionalAssociate.test(account.username)&&!open&&!locked&&!bulkOpenLocked&&!bulkCloseLocked&&!!sourceItem&&window.enabled,lateStartReason,resume:sourceItem?{sourceDate:source!.sourceDate,kind:sourceItem.kind,stage:sourceItem.stage,station:sourceItem.station,product:sourceItem.product}:null});
   }
   quickStartExcluded.sort((a,b)=>String(b.queueInitialOrderKey).localeCompare(String(a.queueInitialOrderKey),undefined,{numeric:true,sensitivity:'base'}));
  }
  return{shifts:ordered.map(safe),readiness,canManage:manager,quickStartExcluded:quickStartExcluded.map(({queueInitialOrderKey,...v})=>v),...(manager?{productHours:productHours(visibleRecords)}:{})};
 }
 if(route==='production-shift-leads'){
  const operator=text(input.operator,100);check(supervisorAccess(operator),'Assigned Supervisor access required.',403);const ids=assignedIds(operator,'leadIds','leadId'),users=await tx.list<User>('user');return{leads:users.filter(v=>ids.includes(v.id)&&v.active&&['lead','reviewer'].includes(v.role)&&v.forms.includes('arr')).map(v=>({id:v.id,username:v.username}))};
 }
 const r=await record();
 if(route==='production-shift-detail'){
  if(!visible(r))return{readiness:narrow(r)};
  const shift=safe(r),simulatedBreaks=await simulatedStationBreaks(tx,r,Date.now());
  if(simulatedBreaks.length)shift.simulatedBreaks=simulatedBreaks;
  return{shift};
 }
 check(route==='production-shift-action','Unknown shift operation.',404);check(input.revision===r.revision,'Shift changed. Refresh before saving.',409);
 const action=text(input.action,60),before={status:r.status,segments:structuredClone(r.segments),readiness:structuredClone(r.readiness),data:structuredClone(r.data),workDate:r.workDate,shift:r.shift};
 if(action==='readiness-confirm'){
  check(confirm(r),'Lead or supervisor confirmation required.',403);check(r.readiness?.status==='waiting_confirmation','Associate must confirm readiness first.');r.readiness={...r.readiness,status:'confirmed',confirmedAt:now(),confirmedBy:actor,note:text(input.note||'',1000)};return save(r,action,before);
 }
 check(visible(r),'Shift unavailable.',404);
 if(action==='share'||action==='retract'){
  check(supervisorAccess(r.operator),'Assigned Supervisor access required.',403);const lead=await tx.get<User>('user',text(input.leadId,100));check(lead?.active&&['lead','reviewer'].includes(lead.role)&&lead.forms.includes('arr')&&assignedIds(r.operator,'leadIds','leadId').includes(lead.id),'Choose a currently assigned ARR Lead.');
  if(action==='share')r.shares[lead.id]={assignedAt:now(),allowCorrections:false};else{check(r.shares[lead.id],'No existing share.');r.shares[lead.id].retractedAt=now();}return save(r,action,before);
 }
 if(action==='comment'){check(supervisorAccess(r.operator)||assignedLead(r.operator)&&share(r),'Assigned shared Lead or Supervisor access required.',403);const note=text(input.note,1500);check(note,'Enter a note.');return save(r,action,before,note);}
 if(action==='reviewed'){check(supervisorAccess(r.operator)||assignedLead(r.operator)&&share(r),'Assigned shared Lead or Supervisor access required.',403);return save(r,action,before);}
 if(action==='feedback'){check(own(r),'Associate access required.',403);check(r.status==='submitted','End the shift before saving final feedback.');check(!r.history.some((h:any)=>h.action==='feedback'),'Final feedback has already been saved.',409);r.data={...r.data,...finalFeedbackAnswers(r,input.data)};return save(r,action,before);}
 if(action==='close'){check(manager,'Supervisor role required.',403);check(r.status==='submitted'&&r.segments.every(s=>s.end),'Only submitted, complete shifts can be closed.');r.status='closed';return save(r,action,before);}
 if(action==='reopen'){check(correct(r),'Correction permission required.',403);check(r.status==='closed'||r.status==='submitted','Shift is already open.');check(text(input.reason,1000),'Enter a correction reason.');r.status='needs_attention';return save(r,action,before,text(input.reason,1000));}
 if(action==='submit'){check(correct(r)||own(r)&&['in_progress','needs_attention'].includes(r.status),'Correction permission required.',403);timeline(r.segments,true);r.status='submitted';return save(r,action,before,text(input.reason||'',1000));}
 if(action==='needs_attention'){check(manager,'Supervisor role required.',403);check(r.status!=='closed','Reopen this shift first.');r.status='needs_attention';return save(r,action,before,text(input.reason||'',1000));}
 if(action==='readiness-ready'){check(own(r),'Associate confirmation required.',403);check(r.readiness?.status==='waiting_associate','No pending preparation.');r.readiness.status='waiting_confirmation';r.readiness.associateConfirmedAt=now();return save(r,action,before);}
 if(action==='test-c-plus-two'){
  check(supervisorAccess(r.operator),'Assigned Supervisor access required.',403);check(r.status==='in_progress','Test C +2 requires an In-progress shift.');const last=r.segments.at(-1);check(last&&!last.end&&last.kind==='production'&&last.product&&productionConfig.stages.includes(last.stage),'Test C +2 requires a current production station.');const boundary=new Date(Date.parse(last.start)+2*60*60*1000),cutoff=fixedEnd(r.workDate,r.shift==='swing'?'swing':'day');check(Number.isFinite(boundary.getTime())&&Date.now()>=boundary.getTime(),'The current station must have at least two hours elapsed.');check(boundary.getTime()<=Date.parse(cutoff),'Test C +2 would pass the fixed shift close. Make this changeover manually.');const index=productionConfig.stages.indexOf(last.stage),nextStage=productionConfig.stages[(index+1)%productionConfig.stages.length],at=boundary.toISOString();last.end=at;r.segments.push({id:id(),kind:'production',start:at,end:null,stage:nextStage,station:nextStage,product:last.product,...(last.productId?{productId:last.productId}:{}),reportedMoves:null,sopReadySource:'demo_preselected'});r.readiness=null;timeline(r.segments,false);return save(r,action,before,TEST_C_REASON);
 }
 check(correct(r)||own(r)&&['in_progress','needs_attention'].includes(r.status),'Correction permission required.',403);check(r.status!=='closed','Reopen this shift before making corrections.',409);
 const reason=text(input.reason||'',1000);if(u||action==='correct')check(reason,'Enter a brief correction reason.');
 if(action==='segment-counts'){
  const segment=r.segments.find(s=>s.id===text(input.segmentId,100));check(segment,'Choose an existing station segment.');check(segment.kind==='production','Gate quantities apply only to production stations.');
  const gatePasses=input.gatePasses===undefined?segment.reportedMoves:count(input.gatePasses,'Gate Passes'),details={...segment.extras};
  if(input.gateHolds!==undefined){const gateHolds=count(input.gateHolds,'Gate Holds');if(gateHolds===null)delete details.rejected;else details.rejected=gateHolds;}
  // Old tabs send both fields. Repeating the stored value is not a manual replacement.
  if(gatePasses!==segment.reportedMoves){
   segment.reportedMoves=gatePasses;delete segment.countSource;
   details.countType=gatePasses===null?'not_counted':details.countType==='exact'?'exact':'estimated';
  }
  segment.extras=extras(details,gatePasses);return save(r,action,before,reason);
 }
 if(action==='correct'){
  if(input.workDate!==undefined){const date=validDate(input.workDate);check(date<=workToday(),'Work date cannot be in the future.');check(!(await tx.list<ProductionShift>('production-shift')).some(v=>v.id!==r.id&&v.operator===r.operator&&v.workDate===date),'A shift already exists for this work date.');r.workDate=date;}
  check(Array.isArray(input.segments)&&input.segments.length===r.segments.length,'Correct the existing segments together.');
  const next:ShiftSegment[]=await Promise.all(input.segments.map(async(s:any,i:number)=>{const old=r.segments[i];check(s.id===old.id,'Segment identities and order cannot change.');return{...old,...(s.reportedMoves===old.reportedMoves?{}:{countSource:undefined}),...(old.kind==='waiting'?waitingAssignment():await resolvedAssignment(s)),start:stamp(s.start),end:s.end===null?null:stamp(s.end),reportedMoves:old.kind==='waiting'?null:count(s.reportedMoves),extras:old.kind==='waiting'?undefined:extras(s.extras??old.extras,count(s.reportedMoves))};}));timeline(next,r.status==='submitted');r.segments=next;if(input.data)r.data=correctedAnswers(r,input.data);return save(r,action,before,reason);
 }
 const last=r.segments.at(-1)!;check(!last.end,'This shift has no active assignment.');const actual=stamp(input.actualTime);check(actual>=last.start,'Actual time cannot be before the current assignment start.');
 if(action==='begin-work'){check(last.kind==='training'&&r.readiness?.status==='confirmed','Lead or supervisor readiness confirmation is required before production begins.');last.end=actual;r.segments.push({...last,id:id(),kind:'production',start:actual,end:null,reportedMoves:null,extras:undefined});}
 else if(action==='changeover'){
  check(last.kind!=='training'||r.readiness?.status==='confirmed'||input.needsReadiness===true||input.waitingForAssignment===true,'Confirm SOP readiness before beginning production.');if(last.kind==='waiting'&&input.waitingForAssignment!==true)check(input.needsReadiness===true||input.sopReady===true||typeof input.data?.sopClarity==='number','Select your SOP understanding or request SOP review for the new assignment.');const a=input.waitingForAssignment===true?waitingAssignment():await resolvedAssignment(input.assignment);last.end=actual;delete last.countSource;last.reportedMoves=last.kind==='waiting'?null:count(input.reportedMoves);last.extras=last.kind==='waiting'?undefined:extras(input.extras||{...input.data,rejected:input.data?.rejects,interruptionMinutes:input.data?.interruptionMinutes??input.data?.downtimeMinutes},last.reportedMoves);r.segments.push({id:id(),kind:input.waitingForAssignment===true?'waiting':input.needsReadiness?'training':'production',start:actual,end:null,...a,reportedMoves:null,...(input.waitingForAssignment!==true&&!input.needsReadiness&&(input.sopReady===true||typeof input.data?.sopClarity==='number')?{sopReadySource:input.sopReady===true?(input.sopReadySource==='demo_preselected'?'demo_preselected' as const:'associate' as const):'legacy_score' as const}:{})});r.readiness=input.waitingForAssignment!==true&&input.needsReadiness?newReadiness(r.operator):null;r.data={...r.data,...answers(r,input.data,'changeover',input.waitingForAssignment===true)};
 }else if(action==='end'){check(input.confirmed===true,'Review the shift timeline and confirm End Shift before submission.');last.end=actual;delete last.countSource;last.reportedMoves=last.kind==='waiting'?null:count(input.reportedMoves);last.extras=last.kind==='waiting'?undefined:extras(input.extras||{...input.data,rejected:input.data?.rejects,interruptionMinutes:input.data?.interruptionMinutes??input.data?.downtimeMinutes},last.reportedMoves);r.status='submitted';if(r.readiness&&r.readiness.status!=='confirmed')r.readiness={...r.readiness,status:'cancelled',cancelledAt:now()};r.data={...r.data,...answers(r,input.data,'eod',last.kind==='waiting')};}
 else check(false,'Unknown shift action.');
 timeline(r.segments,r.status==='submitted');return save(r,action,before,reason);
}
