import { expect, it } from 'vitest';
import * as planning from '../workspace/production-demo-planning.js';

it('uses Pacific work dates for fixed Day and overnight Friday Swing windows across DST', () => {
  expect(planning.demoShiftWindow('2026-03-06', 'swing')).toEqual({
    workDate: '2026-03-06', shift: 'swing', start: '2026-03-06T23:00:00.000Z', end: '2026-03-07T10:00:00.000Z',
  });
  expect(planning.demoShiftWindow('2026-03-09', 'day')).toEqual({
    workDate: '2026-03-09', shift: 'day', start: '2026-03-09T12:00:00.000Z', end: '2026-03-09T22:30:00.000Z',
  });
  expect(planning.demoShiftWindow('2026-11-02', 'swing')?.end).toBe('2026-11-03T10:00:00.000Z');
  expect(planning.demoShiftWindow('2026-03-07', 'swing')).toBeNull();
  expect(planning.demoShiftWindow('2026-03-08', 'day')).toBeNull();
  expect(planning.demoShiftWindow('2026-02-30', 'day')).toBeNull();
});

it('finds Pacific shifts by instant, including Friday on Saturday and overlapping Day/Swing windows', () => {
  expect(planning.demoShiftsAt('2026-03-07T09:59:59.999Z').map(w => [w.workDate, w.shift]))
    .toEqual([['2026-03-06', 'swing']]);
  expect(planning.demoShiftsAt('2026-03-07T10:00:00.000Z')).toEqual([]);
  expect(planning.demoShiftsAt('2026-03-09T15:10:00-07:00').map(w => [w.workDate, w.shift]))
    .toEqual([['2026-03-09', 'day'], ['2026-03-09', 'swing']]);
  expect(planning.demoShiftsAt('2026-03-09T22:10:00')).toEqual([]);
});

it('chooses one reproducible duration per three-hour round from the four allowed increments', () => {
  const shift = planning.demoShiftWindow('2026-03-06', 'swing')!;
  const rounds = planning.demoRotationRounds(shift);
  expect(rounds.map(({ round, dueAt }) => [round, dueAt])).toEqual([
    [1, '2026-03-07T02:00:00.000Z'], [2, '2026-03-07T05:00:00.000Z'], [3, '2026-03-07T08:00:00.000Z'],
  ]);
  expect(new Set(rounds.map(({ minutes }) => minutes)).size).toBe(3);
  expect(planning.demoRotationRounds({ ...shift })).toEqual(rounds);
  const sampled = ['2026-03-06', '2026-03-09', '2026-03-10', '2026-03-11']
    .flatMap(date => planning.demoRotationRounds(planning.demoShiftWindow(date, 'swing')!).map(round => round.minutes));
  expect([...new Set(sampled)].sort((a, b) => a - b)).toEqual([90, 120, 150, 180]);
});

it('collects the prior Saturday Swing through the repeated fall hour and uses Sunday Pacific shift boundaries', () => {
  expect(planning.demoShiftWindow('2026-10-31', 'swing', 'seven-day')).toMatchObject({
    start: '2026-10-31T22:00:00.000Z', end: '2026-11-01T10:00:00.000Z',
  });
  for (const instant of ['2026-11-01T01:30:00-07:00', '2026-11-01T01:30:00-08:00']) {
    expect(planning.demoShiftsAt(instant, 'seven-day')).toMatchObject([{ workDate: '2026-10-31', shift: 'swing' }]);
  }
  expect(planning.demoShiftsAt('2026-11-01T10:00:00.000Z', 'seven-day')).toEqual([]);
  expect(planning.demoShiftWindow('2026-11-01', 'day', 'seven-day')).toMatchObject({
    start: '2026-11-01T13:00:00.000Z', end: '2026-11-01T23:30:00.000Z',
  });
  expect(planning.demoShiftWindow('2026-02-30', 'day', 'seven-day')).toBeNull();
});

const monday = () => planning.demoShiftWindow('2026-03-09', 'day')!;
const active = (start: string, window = monday()) => ({ id: 'shift-id', operator: 'person-1', revision: 7, status: 'in_progress',
  workDate: window.workDate, shift: window.shift,
  segments: [{ id: 'previous', kind: 'production', start: window.start, end: start },
             { id: 'latest', kind: 'production', start, end: null }],
});

it('plans a regular split only from the latest eligible active segment and never replays an applied round', () => {
  const window = monday(), round = planning.demoRotationRounds(window)[0];
  const row = active('2026-03-09T12:10:00.000Z');
  const boundary = new Date(Date.parse(row.segments[1].start) + round.minutes * 60_000).toISOString();
  const asOf = '2026-03-09T15:10:00.000Z';
  const plan = planning.planDemoRotation(window, 1, row, asOf, null);
  expect(plan).toEqual({ shiftId: row.id, expectedRevision: 7, expectedSegmentId: 'latest', round: 1, boundary });
  expect(planning.planDemoRotation(window, 1, row, asOf, null)).toEqual(plan);
  expect(planning.planDemoRotation(window, 1, row, '2026-03-09T15:10:00', null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, active(boundary), asOf, 1)).toBeNull();
  expect(planning.planDemoRotation(window, 2, row, asOf, null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, row, window.end, null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, row, '2026-03-09T18:00:00.000Z', null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, active(round.dueAt), asOf, null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, active('2026-03-09T14:59:00.000Z'), asOf, null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, { ...row, status: 'closed' }, asOf, null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, { ...row, operator: 'employee-1' }, asOf, null)).toBeNull();
  expect(planning.planDemoRotation(window, 1, { ...row, segments: [{ ...row.segments[1], kind: 'training' }] }, asOf, null)).toBeNull();
});

it('catches up from the active segment by two hours up to a strictly positive final tail at Friday Swing close', () => {
  const window = planning.demoShiftWindow('2026-03-06', 'swing')!;
  const row = active('2026-03-07T03:45:00.000Z', window);
  expect(planning.planDemoCloseout(window, row, '2026-03-07T09:59:59.999Z')).toBeNull();
  const plan = planning.planDemoCloseout(window, row, window.end);
  expect(plan).toEqual({
    shiftId: row.id, expectedRevision: 7, expectedSegmentId: 'latest', closeAt: window.end,
    boundaries: ['2026-03-07T05:45:00.000Z', '2026-03-07T07:45:00.000Z', '2026-03-07T09:45:00.000Z'],
  });
  expect(planning.planDemoCloseout(window, row, '2026-03-08T20:00:00.000Z')).toEqual(plan);
  expect(planning.planDemoCloseout(window, active('2026-03-07T08:00:00.000Z', window), window.end)?.boundaries).toEqual([]);
  expect(planning.planDemoCloseout(window, active(window.end, window), window.end)).toBeNull();
  expect(planning.planDemoCloseout(window, { ...row, shift: 'day' }, window.end)).toBeNull();
  expect(planning.planDemoCloseout(window, { ...row, status: 'closed' }, window.end)).toBeNull();
});

it('protects a committed manual edit through audit and waits for a future due tick', () => {
  const window = monday();
  const row = { ...active('2026-03-09T12:10:00.000Z'), manualProtection: {
    effectiveAt: '2026-03-09T12:10:00.000Z', auditedAt: '2026-03-09T15:05:00.000Z',
    acknowledgedAt: '2026-03-09T15:10:00.000Z',
  } };
  expect(planning.planDemoRotation(window, 1, row, '2026-03-09T15:10:00.000Z', null)).toBeNull();
  expect(planning.planDemoRotation(window, 2, row, '2026-03-09T18:00:00.000Z', null)?.boundary)
    .toBe('2026-03-09T15:10:00.000Z');
  const late = { ...row, manualProtection: { ...row.manualProtection,
    auditedAt: '2026-03-09T22:00:00.000Z', acknowledgedAt: '2026-03-09T22:05:00.000Z' } };
  expect(planning.planDemoCloseout(window, late, window.end)?.boundaries).toEqual(['2026-03-09T22:05:00.000Z']);
  expect(planning.planDemoCloseout(window, { ...late, manualProtection: {
    ...late.manualProtection, auditedAt: '2026-03-09T22:31:00.000Z', acknowledgedAt: '2026-03-09T22:32:00.000Z',
  } }, '2026-03-09T22:33:00.000Z')).toBeNull();
});

it('places all break ranges at fixed elapsed offsets from shift start', () => {
  const swing = planning.demoShiftWindow('2026-03-06', 'swing')!;
  expect(planning.demoBreakRanges(swing)).toEqual([
    { kind: 'rest', start: '2026-03-07T01:00:00.000Z', end: '2026-03-07T01:15:00.000Z' },
    { kind: 'meal', start: '2026-03-07T03:30:00.000Z', end: '2026-03-07T04:00:00.000Z' },
    { kind: 'rest', start: '2026-03-07T06:00:00.000Z', end: '2026-03-07T06:15:00.000Z' },
    { kind: 'rest', start: '2026-03-07T08:00:00.000Z', end: '2026-03-07T08:15:00.000Z' },
  ]);
});

it('subtracts the union of breaks, training and block overlap from the productive segment only', () => {
  const window = monday();
  const span = { kind: 'production', start: '2026-03-09T13:50:00.000Z', end: '2026-03-09T14:40:00.000Z' };
  const exclusions = [
    { start: '2026-03-09T14:25:00.000Z', end: '2026-03-09T15:00:00.000Z' },
    { start: '2026-03-09T14:10:00.000Z', end: '2026-03-09T14:30:00.000Z' },
    { start: '2026-03-09T14:05:00.000Z', end: '2026-03-09T14:12:00.000Z' },
    { start: '2026-03-09T11:00:00.000Z', end: '2026-03-09T13:45:00.000Z' },
  ];
  expect(planning.demoProductionMilliseconds(window, span, exclusions)).toBe(10 * 60_000);
  expect(planning.demoProductionMilliseconds(window, { ...span, start: '2026-03-09T11:00:00.000Z', end: window.start })).toBe(0);
  expect(planning.demoProductionMilliseconds(window, { ...span, end: null })).toBe(0);
  expect(planning.demoProductionMilliseconds(window, { ...span, end: '2026-03-09T14:40:00' })).toBe(0);
  for (const kind of ['training', 'waiting', 'block']) {
    expect(planning.demoProductionMilliseconds(window, { ...span, kind })).toBe(0);
  }
});

it('centers numeric fictional crew positions on the median for the current product roster', () => {
  const assign = (operatorId: string, productId = 'product-a') => ({ operatorId, productId });
  const even = [assign('person-10'), assign('person-1'), assign('person-30'), assign('person-2'),
    assign('person-1'), assign('person-3', 'product-b'), assign('staff'), assign('person-31'), assign('person-02')];
  expect([...planning.demoCrewRateModifiers(even, 'product-a')]).toEqual([
    ['person-1', -7.5], ['person-2', -2.5], ['person-10', 2.5], ['person-30', 7.5],
  ]);
  const changed = even.map(a => a.operatorId === 'person-30' ? assign('person-30', 'product-b') : a);
  expect([...planning.demoCrewRateModifiers(changed, 'product-a')]).toEqual([
    ['person-1', -5], ['person-2', 0], ['person-10', 5],
  ]);
  expect([...planning.demoCrewRateModifiers([assign('person-10')], 'product-a')]).toEqual([['person-10', 0]]);
});

it('simulates retry-stable bounded counts centered on the adjusted rate, including fractional counts below one', () => {
  const currentAssignments = [{ operatorId: 'person-1', productId: 'p' }, { operatorId: 'person-10', productId: 'p' }];
  const value = { currentAssignments, segmentKey: 'shift:segment', productId: 'p', operatorId: 'person-1',
    productionMilliseconds: 3_600_000, baseUnitsPerHour: 100 };
  const count = planning.simulateDemoGateCount(value);
  expect(planning.simulateDemoGateCount({ ...value, currentAssignments: [...currentAssignments].reverse() })).toBe(count);
  expect(planning.simulateDemoGateCount({ ...value, operatorId: 'person-2' })).toBeNull();
  expect(planning.simulateDemoGateCount({ ...value, productionMilliseconds: 0 })).toBe(0);
  expect(planning.simulateDemoGateCount({ ...value, baseUnitsPerHour: 0 })).toBe(0);
  expect(() => planning.simulateDemoGateCount({ ...value, baseUnitsPerHour: Number.MAX_VALUE })).toThrow(RangeError);
  expect(() => planning.simulateDemoGateCount({ ...value, productionMilliseconds: -1 })).toThrow(RangeError);

  const sample = (baseUnitsPerHour: number) => Array.from({ length: 5_000 }, (_, i) =>
    planning.simulateDemoGateCount({ ...value, segmentKey: `simulated-segment-${i}`, baseUnitsPerHour })!);
  const counts = sample(100), fractions = sample(0.4);
  expect(counts.every(n => Number.isSafeInteger(n) && n >= 87 && n <= 108)).toBe(true);
  expect(Math.min(...counts)).toBeLessThan(94);
  expect(Math.max(...counts)).toBeGreaterThan(102);
  const mean = (xs: number[]) => xs.reduce((sum, n) => sum + n, 0) / xs.length;
  expect(mean(counts)).toBeCloseTo(97.5, 0);
  expect(fractions.every(n => n === 0 || n === 1)).toBe(true);
  expect(Math.abs(mean(fractions) - 0.39)).toBeLessThan(0.025);
});
