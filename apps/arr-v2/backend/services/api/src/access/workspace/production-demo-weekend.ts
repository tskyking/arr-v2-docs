import { isDeepStrictEqual } from 'node:util';
import { id, type User } from './model.js';
import type { Product } from './production-catalog.js';
import { completeDemoTraining, finishAssignment, nextSegment, simulationAudit, validateApproval,
  type ProductionDemoApproval } from './production-demo-adapter.js';
import { productionDemoRunKind, readDemoBreakSchedule, type DemoBreakSchedule } from './production-demo-breaks.js';
import { demoRotationRounds, planDemoCloseout, planDemoRotation } from './production-demo-planning.js';
import { demoRefresherCohort, demoRefresherFinishValid, demoRefresherStartEnd } from './production-demo-refresher.js';
import { productionDemoWeekendWindow, weekendShifts, weekendWorkDates } from './production-demo-weekend-window.js';
import { persistProductionShift, productionFormSnapshot, productionShiftPreviewGuards, productionShiftSnapshot,
  reviseProductionShift, timeline, type ProductionShift } from './production-shifts.js';
import type { WorkspaceStore } from './store.js';

type Target = Pick<ProductionDemoApproval, 'workDate' | 'shift' | 'roster' | 'products'>;
export const productionDemoWeekendScope = 'approved_fictional_arr_weekend_2026_12_19_20';
const scope = productionDemoWeekendScope;
const ledgerKind = 'arr-demo-production-weekend-approval';
const minute = 60_000;
const notBefore = Date.parse('2026-12-20T18:24:00.000Z');
const sundaySwingKey = '2026-12-20:swing';
const sundayEnd = Date.parse(productionDemoWeekendWindow('2026-12-20', 'swing')!.end);
export type ProductionDemoWeekendApproval = Readonly<{
  scope: typeof scope; managerId: string; deadline: string; targets: readonly Target[];
}>;
type Account = { id: string; username: string; active: boolean; role: string; profile?: { firstName?: string; lastName?: string } };
type Cursor = { id: string; revision: number; segmentId: string; productId: string; stage: string; round: number | null; openedAt: string };
type Refresher = { start: string; end: string; completedAt?: string };
type Run = { approval: ProductionDemoApproval; managerId: string; owned: Record<string, Cursor>;
  weekend: Record<string, string>; breakSchedule: DemoBreakSchedule; refreshers: Record<string, Refresher> };
type PriorRun = Omit<Run, 'refreshers' | 'weekend'> & { refreshers?: Run['refreshers']; weekend?: Run['weekend'] };
type Ledger = { approval: ProductionDemoWeekendApproval; teams: Record<string, string>; began: string; keys: string[] };
type Counts = ReturnType<typeof counts>;
const counts = () => ({ opened: 0, rotated: 0, trainingStarted: 0, trainingCompleted: 0, cleanup: 0, closed: 0 });
const keyOf = ({ workDate, shift }: Target) => `${workDate}:${shift}`;
const orderedKeys = weekendWorkDates.flatMap(workDate => weekendShifts.map(shift => `${workDate}:${shift}`));
const iso = (ms: number) => new Date(ms).toISOString();

export function productionDemoWeekendInTime(approval: ProductionDemoWeekendApproval, now: number) {
  return now >= notBefore && now <= Date.parse(approval.deadline);
}

export function validateProductionDemoWeekendApproval(approval: ProductionDemoWeekendApproval) {
  const deadline = Date.parse(approval.deadline);
  const invalid = () => new Error('Invalid fictional ARR December 19–20 weekend approval');
  if (approval.scope !== scope || !(deadline >= notBefore && deadline <= sundayEnd + 15 * minute) ||
      iso(deadline) !== approval.deadline || approval.targets.length !== orderedKeys.length) throw invalid();
  const byKey = new Map(approval.targets.map(t => [keyOf(t), t]));
  const targets = orderedKeys.map(key => {
    const target = byKey.get(key);
    if (!target) throw invalid();
    const { workDate, shift, roster, products } = target;
    const window = productionDemoWeekendWindow(workDate, shift)!;
    if (roster.some(r => r.reassignmentProductIds !== undefined) || !products.every(p => roster.some(r => r.productId === p.productId))) throw invalid();
    const pinned: ProductionDemoApproval = { scope: 'approved_fictional_arr', workDate, shift, roster, products,
      activatedAt: window.start, managerId: approval.managerId };
    validateApproval(pinned);
    return { pinned, window, key };
  });
  // ARR never permits a second shift on the same work date for an associate. Day and Swing also overlap.
  for (let i = 0; i < targets.length; i += 2) {
    const day = targets[i].pinned.roster, swing = targets[i + 1].pinned.roster;
    if (day.some(a => swing.some(b => a.operatorId === b.operatorId))) throw invalid();
  }
  return targets;
}

/** Internal only. The caller must verify the demo-only database binding. */
export function createProductionDemoWeekend(store: WorkspaceStore, input: ProductionDemoWeekendApproval,
  mode: 'preview' | 'apply' = 'preview', clock = () => new Date()) {
  if (mode !== 'apply' && mode !== 'preview') throw new Error('Invalid fictional ARR December 19–20 weekend mode');
  const approval = structuredClone(input);
  const targets = validateProductionDemoWeekendApproval(approval);
  const inTime = (now: number) => productionDemoWeekendInTime(approval, now);
  const stop = (status: string, target?: string) => ({ status, ...counts(), shifts: [], ...(target ? { target } : {}) });
  const operators = [...new Set(targets.flatMap(t => t.pinned.roster.map(r => r.operatorId)))];

  return { async tick(signal?: AbortSignal) {
    if (signal?.aborted) return stop('aborted');
    if (!inTime(clock().getTime())) return stop('outside_approval');
    try {
      return await store[mode === 'apply' ? 'transaction' : 'readOnlyTransaction'](async tx => {
        if (signal?.aborted) return stop('aborted');
        const now = clock().getTime();
        if (!inTime(now)) return stop('outside_approval');
        const at = iso(now);
        const ledger = await tx.get<Ledger>(ledgerKind, scope);
        if (ledger && (!isDeepStrictEqual(ledger.approval, approval) || at < ledger.began)) return stop('approval_changed');
        const staff = (await tx.entries('user')).filter(({ data }) => data.username === 'tim-mgr');
        const manager: User | undefined = staff[0]?.data;
        if (staff.length !== 1 || staff[0].key !== approval.managerId || manager?.id !== approval.managerId ||
            manager.active !== true || manager.role !== 'manager' || !Array.isArray(manager.forms) || !manager.forms.includes('arr')) return stop('scope_unavailable');
        const settings = await tx.get('production-settings', 'main');
        const accounts = await tx.getMany<Account>('production-operator', operators);
        const teams: Record<string, string> = {};
        for (const operator of operators) {
          const account = accounts.get(operator), assignment = settings?.crewAssignments?.[operator];
          if (account?.id !== operator || account.username !== operator || account.active !== true || account.role !== 'operator' ||
              typeof assignment?.team !== 'string' || !settings?.teams?.includes(assignment.team) ||
              !(assignment.managerId === manager.id || Array.isArray(assignment.managerIds) && assignment.managerIds.includes(manager.id))) return stop('scope_unavailable');
          teams[operator] = assignment.team;
        }
        if (ledger && !isDeepStrictEqual(ledger.teams, teams)) return stop('scope_unavailable');
        const catalog = await tx.getMany<Product>('production-product', [...new Set(targets.flatMap(t => t.pinned.products.map(p => p.productId)))]);
        const guards = await productionShiftPreviewGuards(tx, now);
        const exclusions = await tx.list<{ workDate: string; shift: string; items: { operator: string }[] }>('production-shift-quick-exclusion');
        const orders = await tx.list<{ workDate: string; shift: string; operators: string[] }>('production-shift-order');
        const form = productionFormSnapshot(await tx.get('production-form', 'arr'));
        const historical = await tx.list<PriorRun>(productionDemoRunKind);
        const planned: { key: string; run: Run; rows: { row: ProductionShift; before: ReturnType<typeof productionShiftSnapshot> | null }[] }[] = [];
        const shifts = [];
        const total = counts();
        for (const { pinned, window: base, key } of targets) {
          const start = Date.parse(base.start), end = Date.parse(base.end);
          const result = counts();
          const summary = (state: string) => ({ workDate: pinned.workDate, shift: pinned.shift, start: base.start, end: base.end, state, ...result });
          const productPlans = new Map(pinned.products.map(p => [p.productId, p]));
          for (const pin of pinned.products) {
            const product = catalog.get(pin.productId);
            if (product?.id !== pin.productId || product.active !== true || product.revision !== pin.productRevision || !product.name) return stop('catalog_changed', key);
          }
          const prior = await tx.get<Run>(productionDemoRunKind, key);
          if (!!prior !== (ledger?.keys.includes(key) ?? false) || prior && (!prior.weekend ||
            prior.managerId !== manager.id || !isDeepStrictEqual(prior.approval, pinned))) return stop('ownership_conflict', key);
          if (prior && !Object.keys(prior.owned).length) { shifts.push(summary('complete')); continue; }

          if (!prior && key === sundaySwingKey && now >= end) return stop('missed_open', key);
          const crew = pinned.roster, crewIds = new Set(crew.map(a => a.operatorId));
          if (guards.start(pinned.workDate, pinned.shift, crewIds)) return stop('preview_locked', key);
          if (exclusions.some(r => r.workDate === pinned.workDate && r.shift === pinned.shift &&
              r.items.some(item => crewIds.has(item.operator)))) return stop('manual_conflict', key);
          const records = await tx.productionShiftStartupCandidates<ProductionShift>(Object.values(prior?.weekend ?? {}), [...crewIds], pinned.workDate);
          const byStorageKey = new Map(records.map(({ key, data }) => [key, data]));
          // Refuse both same-date records and independently open records. Never adopt, even with the same roster.
          if (records.some(({ key, data }) => prior?.owned[data.operator]?.id !== key || data.id !== key) ||
              prior && records.length !== crew.length) return stop('manual_conflict', key);
          // Report current conflicts for every approved crew, but never manufacture future events.
          if (now < start) { shifts.push(summary('waiting')); continue; }
          if (now >= end && orders.some(order => order.workDate === pinned.workDate && order.shift === pinned.shift &&
              order.operators.some(operator => crewIds.has(operator)))) return stop('manual_conflict', key);
          const run: Run = prior ?? { approval: pinned, managerId: manager.id, weekend: {}, owned: {}, refreshers: {},
            breakSchedule: await readDemoBreakSchedule(tx, base.shift) };
          const window = { ...base, breakSchedule: run.breakSchedule };
          const trainingAt = start + 210 * minute;
          const returnAt = demoRefresherStartEnd(window, trainingAt, trainingAt);
          const lastTraining = new Map<string, string>();
          for (const earlier of [...historical, ...planned.map(plan => plan.run)]) {
            if (earlier.approval.shift !== base.shift || earlier.approval.workDate >= base.workDate) continue;
            for (const operator of Object.keys(earlier.refreshers ?? {})) {
              if ((lastTraining.get(operator) ?? '') < earlier.approval.workDate) lastTraining.set(operator, earlier.approval.workDate);
            }
          }
          const trainees = new Set(demoRefresherCohort(crew.map(r => ({ operator: r.operatorId })), lastTraining).map(r => r.operator));
          const rows: (typeof planned)[number]['rows'] = [];
          for (const { operatorId, productId } of crew) {
            const cursor = prior?.owned[operatorId];
            const plan = productPlans.get(productId)!, product = catalog.get(productId)!;
            let row = cursor && byStorageKey.get(cursor.id);
            if (prior && (!cursor || !row || cursor.id !== run.weekend[operatorId] || row.operator !== operatorId ||
                row.username !== operatorId || row.team !== teams[operatorId] || row.workDate !== base.workDate || row.shift !== base.shift ||
                row.status !== 'in_progress' || row.revision !== cursor.revision || row.history.length !== cursor.revision ||
                row.segments.at(-1)?.id !== cursor.segmentId || row.segments.at(-1)?.end !== null || cursor.productId !== productId ||
                row.segments.at(-1)?.productId !== productId || row.segments.at(-1)?.stage !== cursor.stage || row.updatedAt > at ||
                !isDeepStrictEqual(row.history.at(-1)?.after, productionShiftSnapshot(row)))) return stop('manual_conflict', key);
            if (row && guards.row(row)) return stop('preview_locked', key);
            const before = row ? productionShiftSnapshot(row) : null;
            if (!row) {
              const account = accounts.get(operatorId)!;
              const segment = nextSegment('production', window.start, plan.initialStage, product);
              row = { id: id(), operator: operatorId, username: operatorId, workDate: base.workDate, shift: base.shift,
                team: teams[operatorId], status: 'in_progress', revision: 0, segments: [segment], data: {}, formSnapshot: form,
                createdAt: at, updatedAt: at, shares: {}, readiness: null, history: [],
                queueInitialOrderKey: [account.profile?.firstName, account.profile?.lastName].filter(Boolean).join(' ').trim() || operatorId };
              timeline(row.segments);
              reviseProductionShift(row, 'start', null, 'Fictional demo automation: explicitly approved weekend shift.', simulationAudit(at, window.start, window.start));
              run.weekend[operatorId] = row.id;
              result.opened++;
            }
            const beforeRevision = cursor?.revision ?? 0;
            const refresher = run.refreshers[operatorId];
            let latest = cursor?.round ?? null;
            for (const round of demoRotationRounds(window)) {
              const due = Date.parse(round.dueAt);
              if (due > now) break;
              if (due > trainingAt) train();
              // Replay the planner inside that round's original eligibility window, never using a future effective time.
              const asOf = Math.min(now, end - 1, due + 180 * minute - 1);
              const rotation = planDemoRotation(window, round.round, row, iso(asOf), latest);
              if (!rotation) continue;
              finishAssignment(row, window, product, plan, crew, 'demo-rotate', at, round.dueAt, rotation.boundary, window.start);
              latest = rotation.round;
              result.rotated++;
            }
            train();
            if (now >= end) {
              const close = planDemoCloseout(window, row, at);
              if (!close) return stop('timeline_conflict', key);
              for (const boundary of close.boundaries) {
                finishAssignment(row, window, product, plan, crew, 'demo-cleanup', at, close.closeAt, boundary, window.start);
                result.cleanup++;
              }
              finishAssignment(row, window, product, plan, crew, 'quick-close', at, close.closeAt, close.closeAt, window.start);
              delete run.owned[operatorId];
              result.closed++;
            } else {
              const active = row.segments.at(-1)!;
              run.owned[operatorId] = { id: row.id, revision: row.revision, segmentId: active.id, productId, stage: active.stage,
                round: latest, openedAt: window.start };
            }
            if (row.revision !== beforeRevision) rows.push({ row, before });

            function train() {
              if (!row || !returnAt || now < trainingAt) return;
              let entry = run.refreshers[operatorId] ?? refresher;
              const active = row.segments.at(-1)!;
              if (!entry && trainees.has(operatorId) && active.kind === 'production' && Date.parse(active.start) < trainingAt) {
                const scheduled = iso(trainingAt);
                finishAssignment(row, window, product, plan, crew, 'demo-training-start', at, scheduled, scheduled, window.start);
                entry = run.refreshers[operatorId] = { start: scheduled, end: returnAt };
                result.trainingStarted++;
              }
              if (!entry?.completedAt && entry && now >= Date.parse(entry.end) && row.segments.at(-1)?.kind === 'training' &&
                  row.segments.at(-1)?.start === entry.start && demoRefresherFinishValid(window, entry.start, entry.end)) {
                completeDemoTraining(row, product, at, entry.end);
                entry.completedAt = at;
                result.trainingCompleted++;
              }
            }
          }
          if (rows.length) planned.push({ key, run, rows });
          const state = now >= end ? 'complete' : !prior && now > start + 5 * minute ? 'catch_up' : 'active';
          shifts.push(summary(state));
          for (const name of Object.keys(total) as (keyof Counts)[]) total[name] += result[name];
        }
        const openingSundaySwing = !ledger?.keys.includes(sundaySwingKey) && planned.some(({ key }) => key === sundaySwingKey);
        const expired = () => {
          if (signal?.aborted) return 'aborted';
          const fresh = clock().getTime();
          if (!inTime(fresh) || fresh < now) return 'outside_approval';
          return openingSundaySwing && fresh >= sundayEnd ? 'missed_open' : undefined;
        };
        const refusal = (reason: string) => stop(reason, reason === 'missed_open' ? sundaySwingKey : undefined);
        const beforeWrites = expired();
        if (beforeWrites) return refusal(beforeWrites);
        if (mode === 'apply' && planned.length) {
          for (const { key, run, rows } of planned) {
            for (const { row, before } of rows) await persistProductionShift(tx, row, before);
            await tx.put(productionDemoRunKind, key, run);
          }
          await tx.put(ledgerKind, scope, { approval, teams, began: ledger?.began ?? at,
            keys: [...new Set([...(ledger?.keys ?? []), ...planned.map(({ key }) => key)])] } satisfies Ledger);
          const afterWrites = expired();
          if (afterWrites) throw new WeekendWriteStopped(afterWrites);
        }
        return { status: 'ok', ...total, shifts };
      });
    } catch (error) {
      if (error instanceof WeekendWriteStopped) return stop(error.message, error.message === 'missed_open' ? sundaySwingKey : undefined);
      throw error;
    }
  } };
}

class WeekendWriteStopped extends Error {}
