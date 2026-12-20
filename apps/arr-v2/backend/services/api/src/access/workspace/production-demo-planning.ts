import { createHash } from 'node:crypto';
import { dayOffset, pacificShiftEnd, pacificShiftStart, workToday } from './production-model.js';

import { defaultDemoBreakSchedule, demoBreakKinds, type DemoBreakSchedule, type DemoBreakShift } from './production-demo-breaks.js';

export type DemoShift = DemoBreakShift;
export type DemoScheduleDays = 'weekdays' | 'seven-day';
export type DemoTimeRange = Readonly<{ start: string; end: string }>;
export type DemoShiftWindow = DemoTimeRange & Readonly<{ workDate: string; shift: DemoShift; breakSchedule?: DemoBreakSchedule }>;

/** `workDate` is the Pacific date the shift starts, including overnight Swing. */
export function demoShiftWindow(workDate: string, shift: DemoShift, scheduleDays: DemoScheduleDays = 'weekdays'): DemoShiftWindow | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) return null;
  const date = new Date(`${workDate}T12:00:00Z`);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== workDate) return null;
  const weekday = date.getUTCDay(); // Day of week of the calendar label, not an instant in Pacific time.
  if (scheduleDays !== 'seven-day' && (weekday === 0 || weekday === 6)) return null;
  return { workDate, shift, start: pacificShiftStart(workDate, shift), end: pacificShiftEnd(workDate, shift) };
}

const MINUTE = 60_000;
const ROUND_MS = 180 * MINUTE;
const iso = (at: number) => new Date(at).toISOString();
const instant = (value: string) => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
const fictionalOperator = /^person-(?:[1-9]|[12]\d|30)$/;

/** Open windows at an explicit instant; windows are half-open and Day/Swing may overlap. */
export function demoShiftsAt(asOf: string, scheduleDays: DemoScheduleDays = 'weekdays'): DemoShiftWindow[] {
  const at = instant(asOf);
  if (!Number.isFinite(at)) return [];
  const date = workToday(new Date(at));
  return [demoShiftWindow(dayOffset(date, -1), 'swing', scheduleDays), demoShiftWindow(date, 'day', scheduleDays),
    demoShiftWindow(date, 'swing', scheduleDays)]
    .filter((window): window is DemoShiftWindow => window !== null && at >= Date.parse(window.start) && at < Date.parse(window.end));
}
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest();
const rotationMinutes = [90, 120, 150, 180] as const;
export type DemoRotationRound = Readonly<{
  round: number; dueAt: string; minutes: (typeof rotationMinutes)[number];
}>;

/** Choose one shared increment for each scheduled round, without replacement within a shift. */
export function demoRotationRounds(window: DemoShiftWindow): DemoRotationRound[] {
  const start = Date.parse(window.start), end = Date.parse(window.end);
  const choices = [...rotationMinutes];
  const seed = digest('rotation', window.workDate, window.shift);
  const rounds: DemoRotationRound[] = [];
  for (let round = 1; round <= rotationMinutes.length && start + round * ROUND_MS < end; round++) {
    const [minutes] = choices.splice(seed.readUInt32BE((round - 1) * 4) % choices.length, 1);
    rounds.push({ round, dueAt: iso(start + round * ROUND_MS), minutes });
  }
  return rounds;
}

type DemoSegment = Readonly<{ id: string; kind: string; start: string; end: string | null }>;
export type DemoManualProtection = Readonly<{ effectiveAt: string; auditedAt: string; acknowledgedAt: string }>;
export type DemoShiftSnapshot = Readonly<{
  id: string; operator: string; revision: number; workDate: string; shift: string; status: string;
  segments: readonly DemoSegment[];
  manualProtection?: DemoManualProtection;
}>;
type DemoPlanGuard = Readonly<{ shiftId: string; expectedRevision: number; expectedSegmentId: string }>;

function activeProduction(window: DemoShiftWindow, row: DemoShiftSnapshot) {
  if (!fictionalOperator.test(row.operator) || row.workDate !== window.workDate ||
      row.shift !== window.shift || row.status !== 'in_progress') return null;
  const active = row.segments.at(-1);
  if (!active || active.kind !== 'production' || active.end !== null) return null;
  const start = instant(active.start);
  if (!(start >= Date.parse(window.start) && start < Date.parse(window.end))) return null;
  const protection = row.manualProtection;
  const floor = protection ? Math.max(start, instant(protection.effectiveAt), instant(protection.auditedAt),
    instant(protection.acknowledgedAt)) : -Infinity;
  if (Number.isNaN(floor)) return null;
  const guard: DemoPlanGuard = { shiftId: row.id, expectedRevision: row.revision, expectedSegmentId: active.id };
  return { start, floor, guard };
}

export type DemoRotationPlan = DemoPlanGuard & Readonly<{ round: number; boundary: string }>;

/** Apply only against the returned revision/segment, recording the round atomically with the change. */
export function planDemoRotation(
  window: DemoShiftWindow, round: number, row: DemoShiftSnapshot, asOf: string, lastAppliedRound: number | null,
): DemoRotationPlan | null {
  if (lastAppliedRound !== null && round <= lastAppliedRound) return null;
  const scheduled = demoRotationRounds(window).find(candidate => candidate.round === round);
  const active = activeProduction(window, row);
  if (!scheduled || !active) return null;
  const due = Date.parse(scheduled.dueAt), now = instant(asOf), end = Date.parse(window.end);
  const boundary = Math.max(active.start + scheduled.minutes * MINUTE, active.floor);
  // Do not replay expired rounds, cut a new manual segment, or leave a zero-length tail at close.
  if (!(now >= due && now < Math.min(due + ROUND_MS, end) && active.start < due && active.floor < due && boundary <= now)) return null;
  return { ...active.guard, round, boundary: iso(boundary) };
}

const CATCH_UP_MS = 120 * MINUTE;
export type DemoCloseoutPlan = DemoPlanGuard & Readonly<{ boundaries: readonly string[]; closeAt: string }>;

/** Apply as one guarded plan; manual or already completed rows stay untouched. */
export function planDemoCloseout(window: DemoShiftWindow, row: DemoShiftSnapshot, asOf: string): DemoCloseoutPlan | null {
  const end = Date.parse(window.end);
  const active = activeProduction(window, row);
  if (!active || !(instant(asOf) >= end && active.floor < end)) return null;
  const boundaries: string[] = [];
  for (let boundary = Math.max(active.start + CATCH_UP_MS, active.floor); boundary < end; boundary += CATCH_UP_MS) {
    boundaries.push(iso(boundary));
  }
  return { ...active.guard, boundaries, closeAt: window.end };
}

export type DemoBreakRange = DemoTimeRange & Readonly<{ kind: 'rest' | 'meal' }>;

export function demoBreakRanges(window: DemoShiftWindow): DemoBreakRange[] {
  const start = Date.parse(window.start);
  return (window.breakSchedule ?? defaultDemoBreakSchedule).slots.map(({ startMinute, endMinute }, index) => ({
    kind: demoBreakKinds[index], start: iso(start + startMinute * MINUTE), end: iso(start + endMinute * MINUTE),
  }));
}

/** Net time in a finished production segment, excluding the union of half-open breaks and blocks. */
export function demoProductionMilliseconds(
  window: DemoShiftWindow, segment: Pick<DemoSegment, 'kind' | 'start' | 'end'>,
  nonProduction: readonly DemoTimeRange[] = [],
): number {
  if (segment.kind !== 'production' || segment.end === null) return 0;
  const start = Math.max(instant(segment.start), Date.parse(window.start));
  const end = Math.min(instant(segment.end), Date.parse(window.end));
  if (!(start < end)) return 0;
  const exclusions = [...demoBreakRanges(window), ...nonProduction]
    .map(range => ({ start: Math.max(start, instant(range.start)), end: Math.min(end, instant(range.end)) }))
    .filter(range => range.start < range.end)
    .sort((a, b) => a.start - b.start);
  let cursor = start, production = 0;
  for (const exclusion of exclusions) {
    production += Math.max(0, exclusion.start - cursor);
    cursor = Math.max(cursor, exclusion.end);
  }
  return production + (end - cursor);
}

export type DemoCrewAssignment = Readonly<{ operatorId: string; productId: string }>;

/** Percentage points from the median of the product's current, active fictional roster. */
export function demoCrewRateModifiers(
  currentAssignments: readonly DemoCrewAssignment[], productId: string,
): ReadonlyMap<string, number> {
  const ids = [...new Set(currentAssignments.filter(a => a.productId === productId && fictionalOperator.test(a.operatorId))
    .map(a => a.operatorId))].sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
  const median = (ids.length - 1) / 2;
  return new Map(ids.map((id, position) => [id, (position - median) * 5]));
}

export type DemoGateCountInput = Readonly<{
  segmentKey: string; operatorId: string; productId: string;
  baseUnitsPerHour: number; productionMilliseconds: number;
  currentAssignments: readonly DemoCrewAssignment[];
}>;

/** For new demo segments only. Reuse a stable key and roster snapshot for retries; retain persisted counts. */
export function simulateDemoGateCount(input: DemoGateCountInput): number | null {
  const { segmentKey, operatorId, productId, baseUnitsPerHour, productionMilliseconds, currentAssignments } = input;
  if (!Number.isFinite(baseUnitsPerHour) || baseUnitsPerHour < 0 ||
      !Number.isSafeInteger(productionMilliseconds) || productionMilliseconds < 0) {
    throw new RangeError('Use a finite nonnegative rate and nonnegative whole production milliseconds.');
  }
  const modifier = demoCrewRateModifiers(currentAssignments, productId).get(operatorId);
  if (modifier === undefined) return null;
  if (productionMilliseconds === 0 || baseUnitsPerHour === 0) return 0;

  const random = digest('gate-count', segmentKey, operatorId, productId);
  // Midpoints over 2^32 bins are symmetric about zero. Use signed number arithmetic, not bitwise subtraction.
  const centered = (2 * random.readUInt32BE(0) + 1 - 2 ** 32) / 2 ** 32;
  const factor = (productionMilliseconds / (60 * MINUTE)) * (1 + modifier / 100) * (1 + 0.1 * centered);
  const expected = baseUnitsPerHour * factor;
  if (!(expected <= Number.MAX_SAFE_INTEGER)) throw new RangeError('Simulated gate count exceeds safe integer range.');

  // Separate 53-bit draw: round up with probability equal to the fraction, not on a fixed tie rule.
  const roll = (random.readUInt32BE(4) * 2 ** 21 + (random.readUInt32BE(8) >>> 11)) / 2 ** 53;
  const whole = Math.floor(expected);
  return whole + (roll < expected - whole ? 1 : 0);
}
