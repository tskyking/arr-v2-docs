import { isDeepStrictEqual } from 'node:util';
import { id, type User } from './model.js';
import type { Product } from './production-catalog.js';
import { demoProductionMilliseconds, demoRotationRounds, demoShiftWindow, planDemoCloseout, planDemoRotation,
  simulateDemoGateCount, type DemoShift, type DemoShiftWindow, type DemoCrewAssignment, type DemoManualProtection,
  type DemoScheduleDays } from './production-demo-planning.js';
import { demoRefresherCohort, demoRefresherCompletion, demoRefresherFinishValid, demoRefresherStartEnd } from './production-demo-refresher.js';
import { pacificShiftEnd, pacificShiftStart, productionConfig } from './production-model.js';
import {
  count, extras, finishProductionShiftAt, persistProductionShift, productionFormSnapshot, productionShiftPreviewGuards,
  productionShiftSnapshot, reviseProductionShift, timeline,
  type ProductionShift, type ShiftSegment,
} from './production-shifts.js';
import type { WorkspaceStore } from './store.js';

import { defaultDemoBreakSchedule, productionDemoRunKind, readDemoBreakSchedule, type DemoBreakSchedule } from './production-demo-breaks.js';
export { productionDemoRunKind } from './production-demo-breaks.js';
export const productionDemoService = 'arr-demo-shift-automation';
const service = productionDemoService;
const source = 'fictional_demo_automation' as const;
const minute = 60_000;
const fictional = /^person-(?:[1-9]|[12]\d|30)$/;
const instant = (value: string) => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
const pinToken = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
export const productionDemoStartupDate = '2026-12-16';
export const productionDemoStaleDate = '2026-12-15';
const startupWindow = demoShiftWindow(productionDemoStartupDate, 'day')!;
export const productionDemoHandoffDate = '2026-12-17';
const handoffWindow = demoShiftWindow(productionDemoHandoffDate, 'day')!;
const handoffCutoff = instant(demoRotationRounds(handoffWindow)[0].dueAt);

type ProductApproval = Readonly<{ productId: string; productRevision: number; initialStage: string; rates: Readonly<Record<string, number>> }>;
export type ProductionDemoApproval = Readonly<{
  scope: 'approved_fictional_arr'; workDate: string; shift: DemoShift; activatedAt: string; managerId: string;
  roster: readonly Readonly<{ operatorId: string; productId: string; reassignmentProductIds?: readonly string[] }>[];
  products: readonly ProductApproval[];
  startup?: Readonly<{ deadline: string; close: readonly Readonly<{ id: string; revision: number; segmentId: string;
    operatorId: string; workDate: string; shift: DemoShift }>[] }>;
  handoff?: Readonly<{ deadline: string; records: readonly Readonly<{ id: string; revision: number; segmentId: string;
    operatorId: string; productId: string; stage: string }>[] }>;
}>;
export type ProductionDemoOptions = Readonly<{ enabled?: boolean; mode?: 'apply' | 'preview'; scheduleDays?: DemoScheduleDays;
  weekendReserved?: (now: number) => boolean }>;
type Account = { id: string; username: string; active: boolean; role: string; profile?: { firstName?: string; lastName?: string } };
type Cursor = { id: string; revision: number; segmentId: string; productId: string; stage: string;
  round: number | null; openedAt: string; manualProtection?: DemoManualProtection };
type Run = { approval: ProductionDemoApproval; managerId: string; owned: Record<string, Cursor>;
  breakSchedule?: DemoBreakSchedule;
  weekend?: Record<string, string>;
  refreshers?: Record<string, { start: string; end: string; completedAt?: string }> };

export function validProductionDemoStartup(startup: NonNullable<ProductionDemoApproval['startup']>, activatedAt: string,
  roster: ProductionDemoApproval['roster']) {
  const activation = instant(activatedAt), deadline = instant(startup.deadline);
  return activation >= instant(startupWindow.start) && deadline >= activation && deadline <= activation + 5 * minute &&
    deadline < instant(startupWindow.end) && startup.close.length > 0 && startup.close.length <= roster.length &&
    new Set(startup.close.map(c => c.id)).size === startup.close.length &&
    new Set(startup.close.map(c => c.operatorId)).size === startup.close.length &&
    startup.close.every(c => pinToken(c.id) && pinToken(c.segmentId) && Number.isSafeInteger(c.revision) && c.revision > 0 &&
      c.workDate === productionDemoStaleDate && ['day', 'swing'].includes(c.shift) && roster.some(r => r.operatorId === c.operatorId));
}

export function validProductionDemoHandoff(handoff: NonNullable<ProductionDemoApproval['handoff']>, activatedAt: string,
  roster: ProductionDemoApproval['roster']) {
  const activation = instant(activatedAt), deadline = instant(handoff.deadline), pins = handoff.records;
  return activation > instant(handoffWindow.start) && deadline >= activation && deadline < handoffCutoff &&
    pins.length === 20 && pins.length === roster.length && (['id', 'segmentId', 'operatorId'] as const).every(field =>
      new Set(pins.map(pin => pin[field])).size === pins.length) &&
    pins.every(pin => pinToken(pin.id) && pinToken(pin.segmentId) && pin.revision === 1 &&
      roster.some(r => r.operatorId === pin.operatorId && r.productId === pin.productId) && productionConfig.stages.includes(pin.stage));
}

export function validateApproval(approval: ProductionDemoApproval) {
  const products = new Map(approval.products.map(p => [p.productId, p]));
  if (approval.scope !== 'approved_fictional_arr' || !pinToken(approval.managerId) || !['day', 'swing'].includes(approval.shift) ||
      (approval.startup !== undefined && (approval.workDate !== productionDemoStartupDate || approval.shift !== 'day' ||
        !validProductionDemoStartup(approval.startup, approval.activatedAt, approval.roster))) ||
      (approval.handoff !== undefined && (approval.startup || approval.workDate !== productionDemoHandoffDate || approval.shift !== 'day' ||
        !validProductionDemoHandoff(approval.handoff, approval.activatedAt, approval.roster))) ||
      !Number.isFinite(instant(approval.activatedAt)) || !approval.roster.length ||
      new Set(approval.roster.map(a => a.operatorId)).size !== approval.roster.length ||
      products.size !== approval.products.length || approval.roster.some(a => !fictional.test(a.operatorId) || !products.has(a.productId) ||
        (a.reassignmentProductIds && (new Set(a.reassignmentProductIds).size !== a.reassignmentProductIds.length ||
          a.reassignmentProductIds.some(p => p === a.productId || !products.has(p))))) ||
      approval.products.some(p => !p.productId || !Number.isSafeInteger(p.productRevision) || p.productRevision < 1 ||
        !productionConfig.stages.includes(p.initialStage) || Object.keys(p.rates).length !== productionConfig.stages.length ||
        productionConfig.stages.some(stage => !Number.isFinite(p.rates[stage]) || p.rates[stage] < 0 ||
          p.rates[stage] > Number.MAX_SAFE_INTEGER / 24))) throw new Error('Invalid fictional ARR shift approval');
}

export const simulationAudit = (at: string, scheduledAt: string, effectiveAt: string) =>
  ({ by: service, role: 'service', at, automation: { source, scheduledAt, effectiveAt } });

const resumableManagerActions = new Set(['correct', 'segment-counts', 'changeover', 'comment', 'reviewed', 'share', 'retract']);
function auditedManagerProtection(row: ProductionShift, cursor: Cursor, manager: User, at: string, window: DemoShiftWindow,
  approvedStation: (segment: ShiftSegment) => boolean): DemoManualProtection | undefined {
  // Owned shifts begin at revision 1. Each mutation appends an immutable before/after audit event.
  if (row.revision <= cursor.revision || row.history.length !== row.revision || instant(at) >= instant(window.end)) return;
  let prior = row.history[cursor.revision - 1];
  const anchor = prior?.after?.segments?.at(-1);
  if (!anchor || anchor.id !== cursor.segmentId || anchor.productId !== cursor.productId || anchor.stage !== cursor.stage) return;
  const start = instant(window.start);
  for (const edit of row.history.slice(cursor.revision)) {
    const active: ShiftSegment | undefined = edit.after?.segments?.at(-1);
    if (edit.actorId !== manager.id || edit.by !== manager.username || edit.role !== 'manager' || edit.automation ||
        !resumableManagerActions.has(edit.action) || !isDeepStrictEqual(prior.after, edit.before) ||
        !(instant(edit.at) >= instant(prior.at) && instant(edit.at) <= instant(at)) ||
        edit.after?.status !== 'in_progress' || edit.after.workDate !== window.workDate || edit.after.shift !== window.shift ||
        !active || active.kind !== 'production' || active.end !== null || !approvedStation(active) ||
        !(instant(active.start) >= start && instant(active.start) <= instant(edit.at))) return;
    prior = edit;
  }
  if (prior.at !== row.updatedAt || !isDeepStrictEqual(prior.after, productionShiftSnapshot(row))) return;
  return { effectiveAt: row.segments.at(-1)!.start, auditedAt: prior.at, acknowledgedAt: at };
}

type FinishAction = 'demo-rotate' | 'demo-cleanup' | 'quick-close' | 'demo-training-start';
export function nextSegment(kind: ShiftSegment['kind'], start: string, stage: string, product: Product): ShiftSegment {
  return { id: id(), kind, start, end: null, stage, station: stage, product: product.name, productId: product.id,
    reportedMoves: null, ...(kind === 'production' ? { sopReadySource: 'demo_preselected' } : {}) };
}

export function finishAssignment(row: ProductionShift, window: DemoShiftWindow, product: Product, plan: ProductApproval,
  crew: readonly DemoCrewAssignment[], action: FinishAction, at: string, scheduledAt: string, boundary: string, openedAt: string,
  preserveManualCount = false) {
  const before = productionShiftSnapshot(row), last = row.segments.at(-1)!;
  if (!preserveManualCount && last.reportedMoves === null && !last.extras && !last.countSource) {
    const productionMilliseconds = demoProductionMilliseconds(window, { ...last, end: boundary }, instant(openedAt) > instant(window.start) ? [{ start: window.start, end: openedAt }] : []);
    last.reportedMoves = count(simulateDemoGateCount({
      segmentKey: `${row.workDate}:${row.shift}:${row.operator}:${last.start}:${last.stage}`, operatorId: row.operator,
      productId: product.id, baseUnitsPerHour: plan.rates[last.stage], productionMilliseconds, currentAssignments: crew,
    }));
    last.extras = extras({ interruptionMinutes: (instant(boundary) - instant(last.start) - productionMilliseconds) / minute }, last.reportedMoves);
    if (last.reportedMoves !== null) last.countSource = 'simulated';
  }
  if (action === 'quick-close') finishProductionShiftAt(row, boundary, at);
  else {
    last.end = boundary;
    const index = productionConfig.stages.indexOf(last.stage);
    const training = action === 'demo-training-start';
    const stage = training ? last.stage : productionConfig.stages[(index + 1) % productionConfig.stages.length];
    row.segments.push(nextSegment(training ? 'training' : 'production', boundary, stage, product));
    row.readiness = null;
  }
  timeline(row.segments, row.status === 'closed');
  reviseProductionShift(row, action, before, 'Fictional demo automation: simulated production and gate quantities.', simulationAudit(at, scheduledAt, boundary));
}

export function completeDemoTraining(row: ProductionShift, product: Product, at: string, end: string) {
  const before = productionShiftSnapshot(row), active = row.segments.at(-1)!;
  active.end = end;
  row.segments.push(nextSegment('production', end, active.stage, product));
  const completion = demoRefresherCompletion();
  row.readiness = { status: 'confirmed', confirmedBy: service, confirmedAt: at, effectiveAt: end, ...completion };
  timeline(row.segments);
  reviseProductionShift(row, 'demo-training-return', before, completion.note, simulationAudit(at, end, end));
}

/** Internal entry point only. Does not seed, authenticate a human, or start a schedule. */
export function createProductionDemoAdapter(store: WorkspaceStore, input: ProductionDemoApproval,
  options: ProductionDemoOptions = {}, clock = () => new Date()) {
  const approval = structuredClone(input);
  const { enabled, mode = 'preview' } = options;
  validateApproval(approval);
  const { workDate, shift, activatedAt } = approval;
  const baseWindow = demoShiftWindow(workDate, shift, options.scheduleDays);
  const key = `${workDate}:${shift}`;
  const activation = instant(activatedAt);
  return {
    async tick() {
      const result = { status: 'ok', mode, opened: 0, outOfScope: 0, conflicts: 0, stale: 0, acknowledged: 0, rotated: 0, cleanup: 0, closed: 0, locked: 0, startupClosed: 0, trainingStarted: 0, trainingCompleted: 0 };
      if (enabled !== true || !baseWindow || (!approval.startup && !approval.handoff && activation > instant(baseWindow.start))) return { ...result, status: 'inactive' };
      return store[mode === 'apply' ? 'transaction' : 'readOnlyTransaction'](async tx => {
        const now = clock().getTime(), start = instant(baseWindow.start);
        if (!(now >= Math.max(start, activation))) return { ...result, status: 'inactive' };
        const at = new Date(now).toISOString();
        const staff = (await tx.entries('user')).filter(({ data }) => data.username === 'tim-mgr');
        const manager: User | undefined = staff[0]?.data;
        if (staff.length !== 1 || staff[0].key !== approval.managerId || manager?.id !== approval.managerId ||
            manager.active !== true || manager.role !== 'manager' || !manager.forms.includes('arr')) {
          return { ...result, status: 'scope_unavailable' };
        }
        const existing = await tx.get<Run>(productionDemoRunKind, key);
        if (existing && (existing.weekend || existing.managerId !== manager.id || !isDeepStrictEqual(existing.approval, approval))) {
          return { ...result, status: 'approval_changed' };
        }
        if (!existing && options.weekendReserved?.(now)) return { ...result, status: 'weekend_reserved' };
        const exception = approval.handoff ?? approval.startup;
        const breakSchedule = existing ? existing.breakSchedule ?? defaultDemoBreakSchedule
          : approval.handoff ? defaultDemoBreakSchedule : await readDemoBreakSchedule(tx, shift);
        const window: DemoShiftWindow = { ...baseWindow, breakSchedule };
        const openDeadline = exception ? instant(exception.deadline) : start + 5 * minute;
        if (!existing && (now >= instant(window.end) || now > openDeadline)) {
          return { ...result, status: approval.handoff ? 'handoff_expired' : 'missed_open' };
        }
        const end = instant(window.end);
        if (existing && !Object.keys(existing.owned).length) return result;
        if (existing && now > end + 15 * minute) return { ...result, status: 'missed_close' };
        const settings = await tx.get('production-settings', 'main');
        const accounts = await tx.getMany<Account>('production-operator', approval.roster.map(a => a.operatorId));
        const catalog = await tx.getMany<Product>('production-product', approval.products.map(p => p.productId));
        if (approval.products.some(p => {
          const product = catalog.get(p.productId);
          return product?.id !== p.productId || product.active !== true || product.revision !== p.productRevision || !product.name;
        })) return { ...result, status: 'catalog_changed' };
        const eligibleAccounts = new Map(approval.roster.flatMap(({ operatorId }) => {
          const account = accounts.get(operatorId), assignment = settings?.crewAssignments?.[operatorId];
          return account?.id === operatorId && account.username === operatorId && account.active === true &&
            account.role === 'operator' && typeof assignment?.team === 'string' && settings?.teams?.includes(assignment.team) &&
            (assignment.managerId === manager.id || Array.isArray(assignment.managerIds) && assignment.managerIds.includes(manager.id))
            ? [[operatorId, { account, team: assignment.team as string }] as const] : [];
        }));
        result.outOfScope = approval.roster.length - eligibleAccounts.size;
        const products = new Map(approval.products.map(p => [p.productId, p]));
        const guards = await productionShiftPreviewGuards(tx, now);
        if (!existing && approval.handoff) {
          const pins = approval.handoff.records;
          const conflict = { ...result, status: 'handoff_conflict', conflicts: 1 };
          if (result.outOfScope) return conflict;
          if (guards.start(workDate, shift, new Set(eligibleAccounts.keys()))) return { ...result, status: 'preview_locked' };
          const records = await tx.productionShiftStartupCandidates<ProductionShift>(pins.map(pin => pin.id), [...eligibleAccounts.keys()], workDate);
          if (records.length !== pins.length) return conflict;
          if ((await tx.list<{ workDate: string; shift: string; items: { operator: string }[] }>('production-shift-quick-exclusion'))
              .some(r => r.workDate === workDate && r.shift === shift && r.items.some(item => eligibleAccounts.has(item.operator)))) return conflict;
          const keyed = new Map(records.map(({ key, data }) => [key, data]));
          const run: Run = { approval, managerId: manager.id, owned: {}, breakSchedule };
          for (const pin of pins) {
            const row = keyed.get(pin.id), segment = row?.segments[0], audit = row?.history[0];
            if (!row || row.id !== pin.id || row.operator !== pin.operatorId || row.username !== pin.operatorId ||
                row.team !== eligibleAccounts.get(pin.operatorId)?.team || row.workDate !== workDate || row.shift !== shift ||
                row.status !== 'in_progress' || row.revision !== pin.revision || row.segments.length !== 1 ||
                !segment || segment.id !== pin.segmentId || segment.kind !== 'production' || segment.end !== null ||
                segment.start !== window.start || segment.productId !== pin.productId || segment.stage !== pin.stage ||
                segment.station !== pin.stage || segment.product !== catalog.get(pin.productId)?.name ||
                row.history.length !== 1 || !audit || audit.action !== 'start' || audit.before !== null || audit.automation ||
                audit.actorId !== manager.id || audit.by !== manager.username || audit.role !== 'manager' ||
                audit.at !== row.updatedAt || !(instant(audit.at) >= start && instant(audit.at) <= now) ||
                !isDeepStrictEqual(audit.after, productionShiftSnapshot(row))) return conflict;
            if (guards.row(row)) return { ...result, status: 'preview_locked' };
            run.owned[pin.operatorId] = { id: pin.id, revision: pin.revision, segmentId: pin.segmentId,
              productId: pin.productId, stage: pin.stage, round: null, openedAt: window.start };
          }
          // Recheck after database reads and pin validation, under the same lock as manual writes.
          const claimTime = clock().getTime();
          if (!(claimTime >= activation && claimTime <= openDeadline)) return { ...result, status: 'handoff_expired' };
          if (mode === 'apply') await tx.put(productionDemoRunKind, key, run);
          return { ...result, adopted: pins.length };
        }
        if (existing) {
          const snapshots = await tx.getMany<ProductionShift>('production-shift', Object.values(existing.owned).map(c => c.id));
          const eligible = approval.roster.flatMap(({ operatorId, productId, reassignmentProductIds }) => {
            const cursor = existing.owned[operatorId], account = eligibleAccounts.get(operatorId);
            const row = cursor && snapshots.get(cursor.id), segment = row?.segments.at(-1);
            const approvedStation = (s: ShiftSegment) => !!s.productId &&
              (s.productId === productId || reassignmentProductIds?.includes(s.productId) === true) &&
              catalog.get(s.productId)?.name === s.product && s.stage === s.station && productionConfig.stages.includes(s.stage);
            if (!row || !account || row.id !== cursor.id || row.operator !== operatorId ||
                row.username !== account.account.username || row.team !== account.team || row.workDate !== workDate || row.shift !== shift ||
                !(instant(row.updatedAt) <= now) || row.status !== 'in_progress' || !segment || segment.end !== null || !approvedStation(segment)) return [];
            const training = existing.refreshers?.[operatorId] && !existing.refreshers[operatorId].completedAt;
            if (segment.kind !== (training ? 'training' : 'production')) return [];
            const acknowledged = row.revision !== cursor.revision;
            if (acknowledged) {
              if (training || guards.row(row)) return [];
              const protection = auditedManagerProtection(row, cursor, manager, at, window, approvedStation);
              if (!protection) return [];
              Object.assign(cursor, { revision: row.revision, segmentId: segment.id, productId: segment.productId,
                stage: segment.stage, manualProtection: protection });
              result.acknowledged++;
            } else if (segment.id !== cursor.segmentId || segment.productId !== cursor.productId || segment.stage !== cursor.stage ||
                !isDeepStrictEqual(row.history.at(-1)?.after, productionShiftSnapshot(row))) return [];
            return [{ row, cursor, product: catalog.get(segment.productId!)!, plan: products.get(segment.productId!)!, acknowledged }];
          });
          result.stale = Object.keys(existing.owned).length - eligible.length;
          const crew = eligible.map(({ row, product }) => ({ operatorId: row.operator, productId: product.id }));
          const round = demoRotationRounds(window).filter(r => instant(r.dueAt) <= now).at(-1);
          const unlocked = eligible.filter(({ row }) => !guards.row(row));
          result.locked = eligible.length - unlocked.length;
          const writable = unlocked.filter(({ acknowledged }) => !acknowledged);
          const beforeById = new Map(writable.map(({ row }) => [row.id, productionShiftSnapshot(row)]));
          const changed = new Set<string>();
          const updateCursor = (row: ProductionShift, cursor: Cursor) => {
            const active = row.segments.at(-1)!;
            Object.assign(cursor, { revision: row.revision, segmentId: active.id, productId: active.productId, stage: active.stage });
            delete cursor.manualProtection;
            changed.add(row.id);
          };
          for (const { row, cursor, product, plan } of writable) {
            const refresher = existing.refreshers?.[row.operator];
            const active = row.segments.at(-1)!;
            if (active.kind === 'training') {
              if (!refresher || refresher.start !== active.start || !demoRefresherFinishValid(window, active.start, refresher.end) ||
                  now < instant(refresher.end)) continue;
              completeDemoTraining(row, product, at, refresher.end);
              refresher.completedAt = at;
              updateCursor(row, cursor);
              result.trainingCompleted++;
            }
            const protection = cursor.manualProtection ?? (instant(cursor.openedAt) > start ? {
              effectiveAt: cursor.openedAt, auditedAt: cursor.openedAt, acknowledgedAt: cursor.openedAt,
            } : undefined);
            const snapshot = { ...row, manualProtection: protection };
            if (now >= end) {
              const close = planDemoCloseout(window, snapshot, at);
              if (!close) continue;
              for (const boundary of cursor.manualProtection ? [] : close.boundaries) {
                finishAssignment(row, window, product, plan, crew, 'demo-cleanup', at, close.closeAt, boundary, cursor.openedAt);
                result.cleanup++;
              }
              finishAssignment(row, window, product, plan, crew, 'quick-close', at, close.closeAt, close.closeAt, cursor.openedAt, !!cursor.manualProtection);
              delete existing.owned[row.operator];
              changed.add(row.id);
              result.closed++;
            } else if (round) {
              const rotation = planDemoRotation(window, round.round, snapshot, at, cursor.round);
              if (!rotation) continue;
              // The usual effective boundary may be retroactive. Never use it before a new due tick on a human-edited segment.
              const boundary = cursor.manualProtection && instant(rotation.boundary) < instant(round.dueAt) ? round.dueAt : rotation.boundary;
              finishAssignment(row, window, product, plan, crew, 'demo-rotate', at, round.dueAt, boundary, cursor.openedAt, !!cursor.manualProtection);
              cursor.round = rotation.round;
              updateCursor(row, cursor);
              result.rotated++;
            }
          }
          const scheduledTraining = start + 210 * minute;
          const returnAt = demoRefresherStartEnd(window, scheduledTraining, now);
          let ledgerChanged = result.acknowledged > 0;
          if (!existing.refreshers && returnAt) {
            existing.refreshers = {};
            ledgerChanged = true;
            const candidates = writable.filter(({ row, cursor }) => !cursor.manualProtection && row.segments.at(-1)?.kind === 'production' &&
              instant(row.segments.at(-1)!.start) < now && instant(cursor.openedAt) < now);
            if (candidates.length >= 10) {
              const lastScheduled = new Map<string, string>();
              for (const prior of await tx.list<Run>(productionDemoRunKind)) {
                if (prior.approval.shift !== shift || prior.approval.workDate >= workDate) continue;
                for (const operator of Object.keys(prior.refreshers ?? {})) {
                  if ((lastScheduled.get(operator) ?? '') < prior.approval.workDate) lastScheduled.set(operator, prior.approval.workDate);
                }
              }
              for (const { row, cursor, product, plan } of demoRefresherCohort(candidates.map(entry => ({ ...entry, operator: entry.row.operator })), lastScheduled)) {
                finishAssignment(row, window, product, plan, crew, 'demo-training-start', at,
                  new Date(scheduledTraining).toISOString(), at, cursor.openedAt);
                existing.refreshers[row.operator] = { start: at, end: returnAt };
                updateCursor(row, cursor);
                result.trainingStarted++;
              }
            }
          }
          if (mode === 'apply') {
            for (const { row } of writable) if (changed.has(row.id)) await persistProductionShift(tx, row, beforeById.get(row.id)!);
            if (changed.size || ledgerChanged) await tx.put(productionDemoRunKind, key, existing);
          }
          return result;
        }
        if (guards.start(workDate, shift, new Set(eligibleAccounts.keys()))) return { ...result, status: 'preview_locked' };
        const run: Run = { approval, managerId: manager.id, owned: {}, breakSchedule };
        const conflicts = await tx.productionShiftStartConflicts(workDate, [...eligibleAccounts.keys()]);
        const excluded = new Set((await tx.list<{ workDate: string; shift: string; items: { operator: string }[] }>('production-shift-quick-exclusion'))
          .filter(r => r.workDate === workDate && r.shift === shift).flatMap(r => r.items.map(item => item.operator)));
        if (approval.startup) {
          const records = await tx.productionShiftStartupCandidates<ProductionShift>(approval.startup.close.map(pin => pin.id), [...eligibleAccounts.keys()]);
          const keyed = new Map(records.map(({ key, data }) => [key, data]));
          const reviewed = new Set(approval.startup.close.map(pin => pin.operatorId));
          if (records.some(({ data }) => data.workDate !== workDate && eligibleAccounts.has(data.operator) &&
              !reviewed.has(data.operator) && data.segments.some(s => !s.end))) {
            return { ...result, status: 'startup_conflict' };
          }
          const stale: { row: ProductionShift; endAt: string }[] = [];
          for (const expected of approval.startup.close) {
            const row = keyed.get(expected.id), last = row?.segments.at(-1);
            if (!row || !last || row.id !== expected.id || row.operator !== expected.operatorId ||
                eligibleAccounts.get(row.operator)?.team !== row.team || row.username !== row.operator || excluded.has(row.operator) ||
                conflicts.get(row.operator) !== false || row.workDate !== expected.workDate || row.shift !== expected.shift ||
                row.status !== 'in_progress' || row.revision !== expected.revision || last.id !== expected.segmentId || last.end !== null ||
                records.some(({ key, data }) => key !== expected.id && (data.id === expected.id ||
                  data.operator === row.operator && data.segments.some(s => !s.end)))) {
              return { ...result, status: 'startup_conflict' };
            }
            if (guards.row(row)) return { ...result, status: 'preview_locked' };
            const endAt = pacificShiftEnd(expected.workDate, expected.shift);
            if (!(instant(endAt) <= start && instant(last.start) >= instant(pacificShiftStart(expected.workDate, expected.shift)) &&
                instant(last.start) <= instant(endAt) && instant(row.updatedAt) <= now)) {
              return { ...result, status: 'startup_conflict' };
            }
            stale.push({ row, endAt });
          }
          for (const { row, endAt } of stale) {
            const before = productionShiftSnapshot(row);
            finishProductionShiftAt(row, endAt, at);
            reviseProductionShift(row, 'quick-close', before, 'Fictional demo automation: explicitly approved startup close; no simulated counts.',
              simulationAudit(at, window.start, endAt));
            if (mode === 'apply') await persistProductionShift(tx, row, before);
            conflicts.delete(row.operator);
            result.startupClosed++;
          }
        }
        const form = await tx.get('production-form', 'arr');
        for (const { operatorId, productId } of approval.roster) {
          const eligible = eligibleAccounts.get(operatorId);
          if (!eligible) continue;
          const { account, team } = eligible;
          if (conflicts.has(operatorId) || excluded.has(operatorId)) { result.conflicts++; continue; }
          const segment = nextSegment('production', window.start, products.get(productId)!.initialStage, catalog.get(productId)!);
          const row: ProductionShift = { id: id(), operator: operatorId, username: account.username, workDate, shift,
            team, status: 'in_progress', revision: 0, segments: [segment],
            data: {}, formSnapshot: productionFormSnapshot(form), createdAt: at, updatedAt: at, shares: {}, readiness: null, history: [],
            queueInitialOrderKey: [account.profile?.firstName, account.profile?.lastName].filter(Boolean).join(' ').trim() || account.username };
          timeline(row.segments);
          reviseProductionShift(row, 'start', null, 'Fictional demo automation: scheduled shift start.', simulationAudit(at, window.start, window.start));
          if (mode === 'apply') await persistProductionShift(tx, row, null);
          run.owned[operatorId] = { id: row.id, revision: row.revision, segmentId: segment.id, productId, stage: segment.stage,
            round: null, openedAt: approval.startup && now > start ? at : window.start };
          result.opened++;
        }
        if (mode === 'apply') await tx.put(productionDemoRunKind, key, run);
        return result;
      });
    },
  };
}
