import { demoBreakRanges, demoShiftWindow, type DemoShift, type DemoShiftWindow, type DemoScheduleDays } from './production-demo-planning.js';
import type { WorkspaceStore } from './store.js';

// Local fixture documents only. Do not read or write Production shifts, operators, or readiness.
export const demoRefresherShiftKind = 'arr-demo-refresher-fixture-shift';
export const demoRefresherKind = 'arr-demo-refresher-run';
const automation = { actor: 'arr-demo-refresher-automation', source: 'fictional_demo_automation' } as const;
export const demoRefresherDurationMs = 30 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const fictional = /^person-(?:[1-9]|[12]\d|30)$/;

type Assignment = Readonly<{ product: string; productId?: string; stage: string; station: string }>;
type Segment = { id: string; start: string; end: string | null; assignment: Assignment } & (
  { kind: 'production'; gatePasses?: number | null } | { kind: 'training' }
);
export type DemoRefresherShift = {
  id: string; source: 'fictional_fixture'; operator: string; workDate: string; shift: DemoShift;
  revision: number; status: 'in_progress' | 'closed' | 'paused'; segments: Segment[];
};
type Trainee = {
  operator: string; shiftId: string; revision: number; segmentId: string; segmentStart: string; assignment: Assignment;
  scheduledStartAt: string; scheduledEndAt: string;
  status: 'scheduled' | 'training' | 'completed' | 'superseded' | 'missed' | 'interrupted';
  actualStartedAt?: string; effectiveEndAt?: string; actualCompletedAt?: string; actualStoppedAt?: string;
  completion?: ReturnType<typeof demoRefresherCompletion>;
};
type Run = typeof automation & {
  workDate: string; shift: DemoShift; actualScheduledAt: string; trainees: Trainee[];
};

function active(row: DemoRefresherShift | undefined, window: DemoShiftWindow) {
  if (!row || row.source !== 'fictional_fixture' || !fictional.test(row.operator) ||
      row.workDate !== window.workDate || row.shift !== window.shift || row.status !== 'in_progress') return null;
  const segment = row.segments.at(-1);
  if (!segment || segment.end !== null || !(Date.parse(segment.start) >= Date.parse(window.start) &&
      Date.parse(segment.start) < Date.parse(window.end))) return null;
  return segment;
}

function sameAssignment(a: Assignment, b: Assignment) {
  return a.product === b.product && a.productId === b.productId && a.stage === b.stage && a.station === b.station;
}

// Require a positive return interval before the next break or shift close; never open a zero-length return.
function returnBefore(window: DemoShiftWindow, start: number) {
  if (!(start >= Date.parse(window.start) && start < Date.parse(window.end))) return start;
  for (const rest of demoBreakRanges(window)) {
    if (start < Date.parse(rest.start)) return Date.parse(rest.start);
    if (start < Date.parse(rest.end)) return start;
  }
  return Date.parse(window.end);
}

export function demoRefresherStartEnd(window: DemoShiftWindow, scheduledStart: number, now: number) {
  return now >= scheduledStart && now < scheduledStart + demoRefresherDurationMs &&
    now + demoRefresherDurationMs < returnBefore(window, scheduledStart)
    ? iso(now + demoRefresherDurationMs) : null;
}

export function demoRefresherFinishValid(window: DemoShiftWindow, start: string, end: string) {
  const from = Date.parse(start), to = Date.parse(end);
  return to === from + demoRefresherDurationMs && to < returnBefore(window, from);
}

export const demoRefresherCompletion = () => ({ ...automation, kind: 'simulated_supervisor_sign_off', simulated: true,
  note: 'Simulated 30-minute station refresher complete; original assignment resumed.' } as const);

export function demoRefresherCohort<T extends { operator: string }>(candidates: readonly T[], lastScheduled: ReadonlyMap<string, string>) {
  return [...candidates].sort((a, b) =>
    (lastScheduled.get(a.operator) ?? '').localeCompare(lastScheduled.get(b.operator) ?? '') ||
    Number(a.operator.slice(7)) - Number(b.operator.slice(7)))
    .slice(0, Math.floor(candidates.length / 10));
}

const runKey = (workDate: string, shift: DemoShift) => `${workDate}:${shift}`;

/** Trusted local entry point. Call schedule once per fixture shift, then advance with the local clock. */
export function createDemoRefresher(store: WorkspaceStore, clock: () => Date = () => new Date(),
  scheduleDays: DemoScheduleDays = 'weekdays') {
  return {
    schedule(workDate: string, shift: DemoShift, scheduledStart: Date) {
      const start = scheduledStart.valueOf();
      return store.transaction(async tx => {
        const window = demoShiftWindow(workDate, shift, scheduleDays);
        if (!window) return null;
        const key = runKey(workDate, shift);
        const existing = await tx.get<Run>(demoRefresherKind, key);
        if (existing) return existing;
        const now = clock().valueOf();
        if (!(now <= start && demoRefresherStartEnd(window, start, start))) return null;

        const candidates = new Map<string, Trainee>();
        const duplicates = new Set<string>();
        for (const { key: id, data } of await tx.entries(demoRefresherShiftKind)) {
          const row: DemoRefresherShift = data;
          const segment = active(row, window);
          if (row.id !== id || segment?.kind !== 'production' || !segment.assignment.station ||
              !segment.assignment.product || !segment.assignment.stage || Date.parse(segment.start) >= start) continue;
          if (candidates.has(row.operator)) duplicates.add(row.operator);
          candidates.set(row.operator, {
            operator: row.operator, shiftId: id, revision: row.revision, segmentId: segment.id,
            segmentStart: segment.start, assignment: segment.assignment,
            scheduledStartAt: iso(start), scheduledEndAt: iso(start + demoRefresherDurationMs), status: 'scheduled',
          });
        }
        for (const duplicate of duplicates) candidates.delete(duplicate);
        // Prefer the least recently scheduled members of this shift, even when workdays are not consecutive.
        const lastScheduled = new Map<string, string>();
        for (const prior of await tx.list<Run>(demoRefresherKind)) {
          if (prior.shift !== shift || prior.workDate >= workDate) continue;
          for (const { operator } of prior.trainees) {
            if ((lastScheduled.get(operator) ?? '') < prior.workDate) lastScheduled.set(operator, prior.workDate);
          }
        }
        const trainees = demoRefresherCohort([...candidates.values()], lastScheduled);
        if (!trainees.length) return null;
        const run: Run = { ...automation, workDate, shift, actualScheduledAt: iso(now), trainees };
        await tx.put(demoRefresherKind, key, run);
        return run;
      });
    },

    advance(workDate: string, shift: DemoShift) {
      return store.transaction(async tx => {
        const window = demoShiftWindow(workDate, shift, scheduleDays);
        if (!window) return null;
        const key = runKey(workDate, shift);
        const run = await tx.get<Run>(demoRefresherKind, key);
        if (!run) return null;
        const now = clock().valueOf();
        let changed = false;
        for (const trainee of run.trainees) {
          const starting = trainee.status === 'scheduled';
          if ((!starting && trainee.status !== 'training') ||
              !(now >= Date.parse(starting ? trainee.scheduledStartAt : trainee.effectiveEndAt!))) continue;
          changed = true;
          const row = await tx.get<DemoRefresherShift>(demoRefresherShiftKind, trainee.shiftId);
          const segment = active(row, window);
          if (!row || row.id !== trainee.shiftId || row.operator !== trainee.operator ||
              row.revision !== trainee.revision + (starting ? 0 : 1) ||
              segment?.kind !== (starting ? 'production' : 'training') ||
              segment.id !== (starting ? trainee.segmentId : `${key}:${trainee.operator}:training`) ||
              segment.start !== (starting ? trainee.segmentStart : trainee.actualStartedAt) ||
              !sameAssignment(segment.assignment, trainee.assignment)) {
            Object.assign(trainee, { status: 'superseded', actualStoppedAt: iso(now) });
            continue;
          }

          if (starting) {
            const effectiveEndAt = demoRefresherStartEnd(window, Date.parse(trainee.scheduledStartAt), now);
            if (!effectiveEndAt) {
              Object.assign(trainee, { status: 'missed', actualStoppedAt: iso(now) });
              continue;
            }
            const start = iso(now);
            segment.end = start;
            row.segments.push({ id: `${key}:${trainee.operator}:training`, kind: 'training',
              start, end: null, assignment: trainee.assignment });
            Object.assign(trainee, { status: 'training', actualStartedAt: start, effectiveEndAt });
          } else {
            const end = trainee.effectiveEndAt!;
            segment.end = end;
            if (!demoRefresherFinishValid(window, trainee.actualStartedAt!, end) || now >= Date.parse(window.end)) {
              // A valid effective return can precede the current break. This standalone fixture
              // cannot, however, close the resumed assignment atomically after shift end.
              row.status = 'paused';
              Object.assign(trainee, { status: 'interrupted', actualStoppedAt: iso(now) });
            } else {
              row.segments.push({ id: `${key}:${trainee.operator}:return`, kind: 'production',
                start: end, end: null, assignment: trainee.assignment });
              Object.assign(trainee, {
                status: 'completed', actualCompletedAt: iso(now),
                completion: demoRefresherCompletion(),
              });
            }
          }
          row.revision++;
          await tx.put(demoRefresherShiftKind, row.id, row);
        }
        // Completion note and assignment return commit (or roll back) together.
        if (changed) await tx.put(demoRefresherKind, key, run);
        return run;
      });
    },
  };
}
