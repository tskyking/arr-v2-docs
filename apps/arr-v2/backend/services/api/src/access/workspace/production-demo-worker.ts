import { isDeepStrictEqual } from 'node:util';
import {
  demoProductionMilliseconds, demoRotationRounds, demoShiftWindow, planDemoCloseout, planDemoRotation,
  simulateDemoGateCount, type DemoCrewAssignment, type DemoManualProtection, type DemoShift, type DemoShiftWindow, type DemoScheduleDays,
} from './production-demo-planning.js';
import {
  demoRefresherCohort, demoRefresherCompletion, demoRefresherDurationMs, demoRefresherFinishValid, demoRefresherStartEnd,
} from './production-demo-refresher.js';
import type { WorkspaceStore } from './store.js';

// No Production document, operator account, credentials, or app services are used.
export const demoWorkerShiftKind = 'arr-demo-worker-fixture-shift';
export const demoWorkerRunKind = 'arr-demo-worker-fixture-run';
const automation = { actor: 'arr-demo-shift-automation', source: 'fictional_demo_automation' } as const;
const minute = 60_000;
const openGrace = 5 * minute;
const closeGrace = 15 * minute;
// Bound a full segment (up to 12 hours on fall-back Swing) with room for crew and simulation multipliers.
const maxFixtureRate = Math.floor(Number.MAX_SAFE_INTEGER / (12 * 2));

type RouteStop = Readonly<{ stage: string; station: string; baseUnitsPerHour: number }>;
type Product = Readonly<{ productId: string; route: readonly RouteStop[] }>;
type Assignment = Readonly<{ productId: string; stage: string; station: string }>;
export type DemoShiftApproval = Readonly<{
  scope: 'local_fictional_fixture'; workDate: string; shift: DemoShift; activatedAt: string;
  roster: readonly Readonly<{ operatorId: string; productId: string }>[];
  products: readonly Product[];
}>;
type Audit = typeof automation & {
  event: 'open' | 'rotate' | 'cleanup' | 'close' | 'training_start' | 'training_return';
  scheduledAt: string; effectiveAt: string; auditedAt: string;
};
type FixtureSegment = {
  id: string; kind: 'production' | 'training'; start: string; end: string | null; assignment: Assignment;
  productionMilliseconds?: number; gatePasses?: number | null; countSource?: 'simulated' | 'manual';
};
export type DemoWorkerShift = {
  id: string; source: 'fictional_fixture'; operator: string; workDate: string; shift: DemoShift;
  revision: number; status: 'in_progress' | 'closed'; segments: FixtureSegment[]; audit: Audit[];
  manualEdit?: Omit<DemoManualProtection, 'acknowledgedAt'> & { revision: number };
};
type Cursor = {
  revision: number; segmentId: string; since: string; routeIndex: number; round: number | null; auditedAt: string;
  manualProtection?: DemoManualProtection;
};
type Refresher = {
  operator: string; scheduledStartAt: string; scheduledEndAt: string; actualStartedAt: string; effectiveEndAt: string;
} & ({ status: 'training' } | { status: 'completed'; actualCompletedAt: string; completion: ReturnType<typeof demoRefresherCompletion> }
  | { status: 'superseded'; actualStoppedAt: string });
type FixtureRun = { approval: DemoShiftApproval; cursors: Record<string, Cursor>; refreshers?: Record<string, Refresher> };
type TickResult = {
  status: 'ok' | 'inactive' | 'missed_open' | 'missed_close' | 'approval_changed';
  opened: number; rotated: number; cleanup: number; closed: number; stale: number; conflicts: number; acknowledged: number;
  trainingStarted: number; trainingCompleted: number;
};

const named = (value: string) => typeof value === 'string' && value.trim().length > 0;
function approvedProducts(approval: DemoShiftApproval) {
  const products = new Map(approval.products.map(product => [product.productId, product]));
  if (approval.scope !== 'local_fictional_fixture' || !['day', 'swing'].includes(approval.shift) ||
      !approval.roster.length || new Set(approval.roster.map(a => a.operatorId)).size !== approval.roster.length ||
      products.size !== approval.products.length || approval.roster.some(a =>
        !/^person-(?:[1-9]|[12]\d|30)$/.test(a.operatorId) || !products.has(a.productId)) ||
      approval.products.some(p => !named(p.productId) || p.route.length < 2 ||
        new Set(p.route.map(s => JSON.stringify([s.stage, s.station]))).size !== p.route.length ||
        p.route.some(s => !named(s.stage) || !named(s.station) || !Number.isFinite(s.baseUnitsPerHour) ||
          s.baseUnitsPerHour < 0 || s.baseUnitsPerHour > maxFixtureRate))) {
    throw new Error('Invalid local fictional demo shift approval');
  }
  return products;
}

const assignment = (productId: string, { stage, station }: RouteStop): Assignment => ({ productId, stage, station });
const audit = (event: Audit['event'], scheduledAt: string, effectiveAt: string, auditedAt: string): Audit =>
  ({ ...automation, event, scheduledAt, effectiveAt, auditedAt });
const instant = (at: string) => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(at) ? Date.parse(at) : NaN;

function record(row: DemoWorkerShift, cursor: Cursor, entry: Audit) {
  row.audit.push(entry);
  cursor.revision = ++row.revision;
  cursor.auditedAt = entry.auditedAt;
}

function appendSegment(row: DemoWorkerShift, cursor: Cursor, kind: FixtureSegment['kind'], station: Assignment, entry: Audit) {
  cursor.segmentId = `${row.id}:${entry.event}:${entry.effectiveAt}`;
  cursor.since = entry.effectiveAt;
  row.segments.push({ id: cursor.segmentId, kind, start: cursor.since, end: null, assignment: station });
}

function finishSegment(
  window: DemoShiftWindow, row: DemoWorkerShift, cursor: Cursor, product: Product,
  entry: Audit, crew: readonly DemoCrewAssignment[],
) {
  const segment = row.segments.at(-1)!;
  segment.end = entry.effectiveAt;
  if (!cursor.manualProtection) segment.productionMilliseconds = demoProductionMilliseconds(window, segment);
  if (!cursor.manualProtection && segment.gatePasses == null && segment.countSource == null) {
    segment.gatePasses = simulateDemoGateCount({
      segmentKey: segment.id, operatorId: row.operator, productId: product.productId,
      baseUnitsPerHour: product.route[cursor.routeIndex].baseUnitsPerHour,
      productionMilliseconds: segment.productionMilliseconds!, currentAssignments: crew,
    })!;
    segment.countSource = 'simulated';
  }
  record(row, cursor, entry);
  delete cursor.manualProtection;
  if (entry.event === 'close') {
    row.status = 'closed';
    return;
  }
  if (entry.event === 'training_start') {
    appendSegment(row, cursor, 'training', segment.assignment, entry);
    return;
  }
  cursor.routeIndex = (cursor.routeIndex + 1) % product.route.length;
  appendSegment(row, cursor, 'production', assignment(product.productId, product.route[cursor.routeIndex]), entry);
}

/** Trusted local entry point; the caller supplies an explicit approval for one complete shift. */
export function createDemoShiftRunner(store: WorkspaceStore, input: DemoShiftApproval, clock = () => new Date(),
  scheduleDays: DemoScheduleDays = 'weekdays') {
  const approval = structuredClone(input);
  const products = approvedProducts(approval);
  const { workDate, shift, activatedAt } = approval;
  const key = `${workDate}:${shift}`;
  const window = demoShiftWindow(workDate, shift, scheduleDays);
  const activation = /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(activatedAt) ? Date.parse(activatedAt) : NaN;
  const start = Date.parse(window?.start ?? '');
  const end = Date.parse(window?.end ?? '');
  const refresherStart = start + 210 * minute; // After the first rotation check; leaves time before meal.
  const rounds = window ? demoRotationRounds(window) : [];
  return {
    async tick(): Promise<TickResult> {
      const result: TickResult = { status: 'ok', opened: 0, rotated: 0, cleanup: 0, closed: 0, stale: 0, conflicts: 0,
        acknowledged: 0, trainingStarted: 0, trainingCompleted: 0 };
      if (!window || !(activation <= start)) return { ...result, status: 'inactive' };
      return store.transaction(async tx => {
        const now = clock();
        const time = now.valueOf();
        if (!(time >= start)) return { ...result, status: 'inactive' };
        const auditedAt = now.toISOString();
        const run = await tx.get<FixtureRun>(demoWorkerRunKind, key);
        if (run) {
          if (!isDeepStrictEqual(run.approval, approval)) return { ...result, status: 'approval_changed' };
          const ids = Object.keys(run.cursors);
          if (!ids.length) return result;
          if (time > end + closeGrace) return { ...result, status: 'missed_close' };
          const rows = await tx.getMany<DemoWorkerShift>(demoWorkerShiftKind, ids);
          const eligible = approval.roster.flatMap(({ operatorId, productId }) => {
            const id = `${key}:${operatorId}`;
            const row = rows.get(id), cursor = run.cursors[id], product = products.get(productId)!;
            const segment = row?.segments.at(-1);
            if (!cursor || row?.id !== id || row.source !== 'fictional_fixture' || row.operator !== operatorId ||
                row.workDate !== workDate || row.shift !== shift || row.status !== 'in_progress' ||
                !segment || segment.end !== null || time < Date.parse(cursor.auditedAt)) return [];
            if (row.revision !== cursor.revision) {
              // A revision mismatch is not authority by itself. A trusted fixture writer must commit
              // explicit effective/audit provenance for this exact revision and an approved assignment.
              const edit = row.manualEdit;
              const routeIndex = product.route.findIndex(stop => isDeepStrictEqual(segment.assignment, assignment(productId, stop)));
              const since = instant(segment.start);
              if (segment.kind !== 'production' || !edit || edit.revision !== row.revision ||
                  row.revision <= cursor.revision || routeIndex < 0 ||
                  !(since >= start && since < end && since <= time && instant(edit.effectiveAt) >= start &&
                    instant(edit.effectiveAt) <= time && instant(edit.auditedAt) >= instant(cursor.auditedAt) &&
                    instant(edit.auditedAt) <= time)) return [];
              Object.assign(cursor, { revision: row.revision, segmentId: segment.id, since: segment.start, routeIndex, auditedAt,
                manualProtection: { effectiveAt: edit.effectiveAt, auditedAt: edit.auditedAt, acknowledgedAt: auditedAt } });
              result.acknowledged++;
            } else if (segment.kind !== (run.refreshers?.[id]?.status === 'training' ? 'training' : 'production') ||
                segment.id !== cursor.segmentId || segment.start !== cursor.since ||
                !isDeepStrictEqual(segment.assignment, assignment(productId, product.route[cursor.routeIndex]))) return [];
            return [{ row, cursor, product }];
          });
          result.stale = ids.length - eligible.length;
          const crew = eligible.map(({ row, product }) => ({ operatorId: row.operator, productId: product.productId }));
          const round = rounds.filter(r => Date.parse(r.dueAt) <= time).at(-1);
          const changed = new Map<string, DemoWorkerShift>();
          let ledgerChanged = result.acknowledged > 0;
          const byId = new Map(eligible.map(entry => [entry.row.id, entry]));
          for (const [id, refresher] of Object.entries(run.refreshers ?? {})) {
            if (refresher.status !== 'training' || !(time >= instant(refresher.actualStartedAt))) continue;
            const entry = byId.get(id);
            const segment = entry?.row.segments.at(-1);
            if (!entry || segment?.kind !== 'training' || segment.start !== refresher.actualStartedAt ||
                !demoRefresherFinishValid(window, segment.start, refresher.effectiveEndAt)) {
              run.refreshers![id] = { ...refresher, status: 'superseded', actualStoppedAt: auditedAt };
              ledgerChanged = true;
              continue;
            }
            if (time < instant(refresher.effectiveEndAt)) continue;
            const { row, cursor } = entry;
            segment.end = refresher.effectiveEndAt;
            const event = audit('training_return', refresher.effectiveEndAt, refresher.effectiveEndAt, auditedAt);
            appendSegment(row, cursor, 'production', segment.assignment, event);
            record(row, cursor, event);
            run.refreshers![id] = { ...refresher, status: 'completed', actualCompletedAt: auditedAt,
              completion: demoRefresherCompletion() };
            changed.set(id, row);
            result.trainingCompleted++;
          }
          for (const { row, cursor, product } of eligible) {
            const snapshot = { ...row, manualProtection: cursor.manualProtection };
            if (time >= end) {
              const plan = planDemoCloseout(window, snapshot, auditedAt);
              if (!plan || plan.expectedRevision !== cursor.revision || plan.expectedSegmentId !== cursor.segmentId) continue;
              for (const boundary of plan.boundaries) {
                finishSegment(window, row, cursor, product, audit('cleanup', plan.closeAt, boundary, auditedAt), crew);
                result.cleanup++;
              }
              finishSegment(window, row, cursor, product, audit('close', plan.closeAt, plan.closeAt, auditedAt), crew);
              delete run.cursors[row.id];
              result.closed++;
            } else if (round) {
              const plan = planDemoRotation(window, round.round, snapshot, auditedAt, cursor.round);
              if (!plan || plan.expectedRevision !== cursor.revision || plan.expectedSegmentId !== cursor.segmentId) continue;
              finishSegment(window, row, cursor, product, audit('rotate', round.dueAt, plan.boundary, auditedAt), crew);
              cursor.round = plan.round;
              result.rotated++;
            } else continue;
            changed.set(row.id, row);
          }
          const effectiveEndAt = demoRefresherStartEnd(window, refresherStart, time);
          if (!run.refreshers && effectiveEndAt) {
            run.refreshers = {};
            ledgerChanged = true;
            const candidates = eligible.filter(({ row, cursor }) => !cursor.manualProtection &&
              row.segments.at(-1)?.kind === 'production' && instant(cursor.since) < time);
            if (candidates.length >= 10) {
              const previous = await tx.list<FixtureRun>(demoWorkerRunKind);
              const lastScheduled = new Map<string, string>();
              for (const prior of previous) {
                if (prior.approval.shift !== shift || prior.approval.workDate >= workDate) continue;
                for (const { operator } of Object.values(prior.refreshers ?? {})) {
                  if ((lastScheduled.get(operator) ?? '') < prior.approval.workDate) lastScheduled.set(operator, prior.approval.workDate);
                }
              }
              const scheduledStartAt = new Date(refresherStart).toISOString();
              const scheduledEndAt = new Date(refresherStart + demoRefresherDurationMs).toISOString();
              for (const { row, cursor, product, operator } of demoRefresherCohort(
                candidates.map(entry => ({ ...entry, operator: entry.row.operator })), lastScheduled,
              )) {
                finishSegment(window, row, cursor, product, audit('training_start', scheduledStartAt, auditedAt, auditedAt), crew);
                run.refreshers[row.id] = { status: 'training', operator, scheduledStartAt, scheduledEndAt,
                  actualStartedAt: auditedAt, effectiveEndAt };
                changed.set(row.id, row);
                result.trainingStarted++;
              }
            }
          }
          if (changed.size) await tx.putMany(demoWorkerShiftKind, [...changed].map(([id, data]) => ({ id, data })));
          if (changed.size || ledgerChanged) await tx.put(demoWorkerRunKind, key, run);
          return result;
        }
        if (time > start + openGrace) return { ...result, status: 'missed_open' };
        const fixtureRows = await tx.entries(demoWorkerShiftKind);
        const cursors: Record<string, Cursor> = {};
        for (const { operatorId, productId } of approval.roster) {
          const id = `${key}:${operatorId}`;
          if (fixtureRows.some(({ key: storedId, data }) => storedId === id ||
            (data.operator === operatorId && (data.status === 'in_progress' ||
              (data.workDate === workDate && data.shift === shift))))) {
            result.conflicts++;
            continue;
          }
          const segmentId = `${id}:open`;
          const row: DemoWorkerShift = {
            id, source: 'fictional_fixture', operator: operatorId, workDate, shift, revision: 1, status: 'in_progress',
            segments: [{ id: segmentId, kind: 'production', start: window.start, end: null,
              assignment: assignment(productId, products.get(productId)!.route[0]) }],
            audit: [audit('open', window.start, window.start, auditedAt)],
          };
          await tx.put(demoWorkerShiftKind, id, row);
          cursors[id] = { revision: 1, segmentId, since: window.start, routeIndex: 0, round: null, auditedAt };
          result.opened++;
        }
        await tx.put(demoWorkerRunKind, key, { approval, cursors } satisfies FixtureRun);
        return result;
      });
    },
  };
}
