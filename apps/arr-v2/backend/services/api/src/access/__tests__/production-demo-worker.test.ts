import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createDemoShiftRunner, demoWorkerRunKind, demoWorkerShiftKind, type DemoShiftApproval, type DemoWorkerShift,
} from '../workspace/production-demo-worker.js';
import { WorkspaceStore } from '../workspace/store.js';

// Friday PDT: Swing opens at 22:00Z and closes Saturday at 09:00Z.
const friday = '2026-10-09';
const at = (time: string, date = friday) => `${date}T${time}:00.000Z`;
const day: DemoShiftApproval = {
  scope: 'local_fictional_fixture', workDate: friday, shift: 'day', activatedAt: at('11:00'),
  roster: [{ operatorId: 'person-1', productId: 'fictional-widget' }],
  products: [{ productId: 'fictional-widget', route: [
    { stage: 'Fixture intake', station: 'FIX-1', baseUnitsPerHour: 20 },
    { stage: 'Fixture packing', station: 'FIX-2', baseUnitsPerHour: 30 },
  ] }],
};
const swing: DemoShiftApproval = { ...day, shift: 'swing',
  roster: [{ operatorId: 'person-2', productId: 'fictional-widget' }] };
const dayId = `${friday}:day:person-1`;
const swingId = `${friday}:swing:person-2`;
let db: PGlite, store: WorkspaceStore, now: string;

beforeEach(() => {
  db = new PGlite();
  const query = async (sql: string, args?: unknown[]) => {
    if (sql.includes('CREATE TABLE') && !args) { await db.exec(sql); return { rows: [] }; }
    return db.query(sql, args);
  };
  store = new WorkspaceStore({ query, connect: async () => ({ query, release() {} }) } as unknown as Pool);
  now = at('12:00');
});
afterEach(async () => { await db.close(); });

const runner = (approval = day) => createDemoShiftRunner(store, approval, () => new Date(now));
const saved = (id = dayId) => store.transaction(tx => tx.get<DemoWorkerShift>(demoWorkerShiftKind, id));
const workers = (approval = day, first = 1): DemoShiftApproval => ({ ...approval,
  roster: Array.from({ length: 10 }, (_, i) => ({ operatorId: `person-${i + first}`, productId: 'fictional-widget' })) });
const readLedger = (shift = 'day') => store.transaction(tx => tx.get(demoWorkerRunKind, `${friday}:${shift}`));

it('opens only the approved fictional roster in its own document kind, with a separate audit instant', async () => {
  const ordinary = { id: dayId, revision: 77, operator: 'person-1', status: 'closed' };
  await store.transaction(tx => tx.put('production-shift', dayId, ordinary));
  now = at('12:02');
  expect(await runner().tick()).toMatchObject({ opened: 1 });
  expect(await saved()).toMatchObject({
    id: dayId, workDate: friday, shift: 'day', operator: 'person-1', revision: 1, status: 'in_progress',
    segments: [{ kind: 'production', start: at('12:00'), end: null,
      assignment: { stage: 'Fixture intake', station: 'FIX-1', productId: 'fictional-widget' } }],
    audit: [{ event: 'open', scheduledAt: at('12:00'), effectiveAt: at('12:00'), auditedAt: at('12:02'),
      actor: 'arr-demo-shift-automation', source: 'fictional_demo_automation' }],
  });
  expect(await store.transaction(tx => tx.get('production-shift', dayId))).toEqual(ordinary);
  expect(await store.transaction(tx => tx.list(demoWorkerShiftKind))).toHaveLength(1);
});

it('rejects non-fictional or unapproved assignments, weekend, late activation and missed opening', async () => {
  expect(() => runner({ ...day, roster: [{ operatorId: 'staff-1', productId: 'fictional-widget' }] })).toThrow(/approval/i);
  expect(() => runner({ ...day, roster: [{ operatorId: 'person-1', productId: 'unapproved' }] })).toThrow(/approval/i);
  expect(await runner({ ...day, activatedAt: at('12:01') }).tick()).toMatchObject({ opened: 0 });
  now = at('11:59');
  expect(await runner().tick()).toMatchObject({ opened: 0 });
  now = at('12:06');
  expect(await runner().tick()).toMatchObject({ opened: 0 });
  const saturday = '2026-10-10';
  now = at('12:00', saturday);
  expect(await runner({ ...day, workDate: saturday }).tick()).toMatchObject({ opened: 0 });
  expect(await store.transaction(tx => tx.list(demoWorkerShiftKind))).toEqual([]);
});

it('rejects rates that can overflow before creating any shift or ledger', async () => {
  const excessive = { ...day, products: day.products.map(product => ({ ...product,
    route: product.route.map(stop => ({ ...stop, baseUnitsPerHour: Number.MAX_VALUE })),
  })) };
  expect(() => runner(excessive)).toThrow(/approval/i);
  expect(await saved()).toBeUndefined();
  expect(await readLedger()).toBeUndefined();
});

it('rehearses an approved Saturday Swing through the Sunday DST cutoff in fixture documents only', async () => {
  const workDate = '2026-03-07';
  const weekend = { ...swing, workDate, activatedAt: at('22:59', workDate) };
  now = at('23:00', workDate);
  const run = createDemoShiftRunner(store, weekend, () => new Date(now), 'seven-day');
  expect(await run.tick()).toMatchObject({ opened: 1 });
  now = '2026-03-08T09:59:59.999Z';
  expect(await run.tick()).toMatchObject({ closed: 0 });
  now = '2026-03-08T10:00:00.000Z'; // 02:00 is skipped; ARR closes at 03:00 PDT.
  expect(await run.tick()).toMatchObject({ closed: 1 });
  const row = await saved(`${workDate}:swing:person-2`);
  expect(row).toMatchObject({ workDate, shift: 'swing', status: 'closed' });
  expect(row?.segments.at(-1)?.end).toBe(now);
  expect(await store.readOnlyTransaction(tx => tx.list('production-shift'))).toEqual([]);
});

it('opens Swing during Day overlap and does not reopen the same fixture on retry', async () => {
  expect(await runner().tick()).toMatchObject({ opened: 1 });
  now = at('22:00');
  const swingRunner = runner(swing);
  expect(await swingRunner.tick()).toMatchObject({ opened: 1 });
  expect(await swingRunner.tick()).toMatchObject({ opened: 0 });
  expect(await saved(swingId)).toMatchObject({ shift: 'swing', workDate: friday, revision: 1 });
  expect(await saved()).toMatchObject({ shift: 'day', status: 'in_progress' });
});

it('rotates Day and Swing, catches up at cutoff, and persists net-time simulated counts once', async () => {
  const next = '2026-10-10';
  const dayRunner = runner(), swingRunner = runner(swing);
  await dayRunner.tick();
  for (const time of ['15:01', '18:01', '21:01']) {
    now = at(time);
    expect(await dayRunner.tick()).toMatchObject({ rotated: 1 });
    const persisted = await saved();
    expect(await dayRunner.tick()).toMatchObject({ rotated: 0 });
    expect(await saved()).toEqual(persisted);
  }
  now = at('22:00');
  await swingRunner.tick();
  now = at('22:30');
  expect(await dayRunner.tick()).toMatchObject({ cleanup: 2, closed: 1 });
  for (const time of ['01:00', '04:00', '07:00']) {
    now = at(time, next);
    expect(await swingRunner.tick()).toMatchObject({ rotated: 1 });
  }
  now = at('09:02', next);
  expect(await swingRunner.tick()).toMatchObject({ cleanup: 1, closed: 1 });

  const dayRow = (await saved())!, swingRow = (await saved(swingId))!;
  const checkCycle = (row: DemoWorkerShift, ends: string[], minutes: number) => {
    expect(row.status).toBe('closed');
    expect(row.segments.map(s => s.end)).toEqual(ends);
    expect(row.segments.slice(1).map(s => s.start)).toEqual(ends.slice(0, -1));
    expect(row.segments.map(s => s.assignment.station)).toEqual(ends.map((_, n) => n % 2 ? 'FIX-2' : 'FIX-1'));
    expect(row.segments.reduce((sum, s) => sum + s.productionMilliseconds!, 0)).toBe(minutes * 60_000);
    for (const segment of row.segments) {
      expect(segment).toMatchObject({ gatePasses: expect.any(Number), countSource: 'simulated' });
      expect(Number.isSafeInteger(segment.gatePasses)).toBe(true);
      expect(segment.gatePasses).toBeGreaterThan(0);
    }
  };
  checkCycle(dayRow, ['14:00', '16:30', '18:00', '20:00', '22:00', '22:30'].map(t => at(t)), 555);
  checkCycle(swingRow, ['00:30', '02:00', '05:00', '07:00', '09:00'].map(t => at(t, next)), 585);
  expect(dayRow.audit[1]).toMatchObject({ event: 'rotate', scheduledAt: at('15:00'), effectiveAt: at('14:00'), auditedAt: at('15:01') });
  expect(dayRow.audit[4]).toMatchObject({ event: 'cleanup', scheduledAt: at('22:30'), effectiveAt: at('20:00') });
  expect(swingRow.audit.at(-1)).toMatchObject({ event: 'close', scheduledAt: at('09:00', next),
    effectiveAt: at('09:00', next), auditedAt: at('09:02', next), actor: 'arr-demo-shift-automation' });
  expect(await swingRunner.tick()).toMatchObject({ closed: 0 });
  expect(await saved(swingId)).toEqual(swingRow);
});

it.each(['revision only', 'assignment only'])('skips a fixture changed outside the runner (%s)', async changed => {
  const dayRunner = runner();
  await dayRunner.tick();
  const edited = (await saved())!;
  if (changed === 'revision only') edited.revision++;
  else edited.segments[0].assignment = { ...edited.segments[0].assignment, station: 'MANUAL-01' };
  edited.segments[0].gatePasses = 51;
  await store.transaction(tx => tx.put(demoWorkerShiftKind, dayId, edited));
  now = at('15:00');
  expect(await dayRunner.tick()).toMatchObject({ stale: 1, rotated: 0 });
  expect(await saved()).toEqual(edited);
  edited.revision++;
  edited.status = 'closed';
  edited.segments[0].end = at('15:00');
  await store.transaction(tx => tx.put(demoWorkerShiftKind, dayId, edited));
  now = at('22:30');
  expect(await dayRunner.tick()).toMatchObject({ stale: 1, closed: 0 });
  expect(await saved()).toEqual(edited);
});

it.each(['future round', 'close cleanup', 'after cutoff'])(
  'acknowledges committed manual provenance without rewriting it: %s', async scenario => {
    const dayRunner = runner();
    await dayRunner.tick();
    const edited = (await saved())!;
    edited.revision++;
    const effectiveAt = at('12:10');
    const auditedAt = at(scenario === 'future round' ? '15:05' : scenario === 'close cleanup' ? '22:00' : '22:31');
    const manualSegment = { ...edited.segments[0], id: `${dayId}:manual`, start: effectiveAt,
      gatePasses: 77, countSource: 'manual' as const, productionMilliseconds: 123,
      assignment: { productId: 'fictional-widget', stage: 'Fixture packing', station: 'FIX-2' } };
    Object.assign(edited.segments[0], { end: effectiveAt, gatePasses: 5 });
    edited.segments.push(manualSegment);
    await store.transaction(tx => tx.put(demoWorkerShiftKind, dayId, { ...edited,
      manualEdit: { revision: edited.revision, effectiveAt, auditedAt } }));
    const original = await saved();
    now = at(scenario === 'future round' ? '15:10' : scenario === 'close cleanup' ? '22:05' : '22:32');
    const floor = now;
    expect(await dayRunner.tick()).toMatchObject({ acknowledged: 1, rotated: 0, closed: 0 });
    expect(await saved()).toEqual(original);
    now = at(scenario === 'future round' ? '18:00' : scenario === 'close cleanup' ? '22:30' : '22:33');
    const result = await runner().tick();
    if (scenario === 'after cutoff') {
      expect(result).toMatchObject({ closed: 0, cleanup: 0 });
      expect(await saved()).toEqual(original);
      return;
    }
    expect(result).toMatchObject(scenario === 'future round' ? { rotated: 1 } : { closed: 1, cleanup: 1 });
    const row = (await saved())!;
    expect(row.segments[0]).toEqual(edited.segments[0]);
    expect(row.segments[1]).toEqual({ ...manualSegment, end: floor });
    expect(row.segments[2]).toMatchObject({ start: floor, assignment: { station: 'FIX-1' } });
  },
);

it('resumes after a committed historical count correction earlier than the active assignment', async () => {
  const run = runner();
  await run.tick();
  now = at('15:00');
  await run.tick();
  const edited = (await saved())!;
  edited.revision++;
  edited.segments[0].gatePasses = 0;
  edited.segments[0].countSource = 'manual';
  edited.manualEdit = { revision: edited.revision, effectiveAt: at('12:30'), auditedAt: at('15:10') };
  await store.transaction(tx => tx.put(demoWorkerShiftKind, dayId, edited));
  now = at('15:11');
  expect(await run.tick()).toMatchObject({ acknowledged: 1, rotated: 0 });
  now = at('18:00');
  expect(await run.tick()).toMatchObject({ rotated: 1 });
  expect((await saved())?.segments[0]).toEqual(edited.segments[0]);
});

it('preserves an existing zero count without relabeling it as simulated', async () => {
  const dayRunner = runner();
  await dayRunner.tick();
  const edited = (await saved())!;
  edited.segments[0].gatePasses = 0;
  await store.transaction(tx => tx.put(demoWorkerShiftKind, dayId, edited));
  now = at('15:00');
  expect(await dayRunner.tick()).toMatchObject({ rotated: 1 });
  const segment = (await saved())!.segments[0];
  expect(segment.gatePasses).toBe(0);
  expect(segment).not.toHaveProperty('countSource');
});

it('refuses changes to the bound approval and leaves a missed close untouched', async () => {
  const dayRunner = runner();
  await dayRunner.tick();
  const opened = await saved();
  now = at('15:00');
  expect(await runner({ ...day, activatedAt: at('10:00') }).tick()).toMatchObject({ status: 'approval_changed' });
  expect(await saved()).toEqual(opened);
  now = at('22:46');
  expect(await dayRunner.tick()).toMatchObject({ status: 'missed_close' });
  expect(await saved()).toEqual(opened);
});

it('runs Day and overnight Swing refreshers in the worker, excluding training and breaks from gate time', async () => {
  const next = '2026-10-10';
  const dayRunner = runner(workers()), swingRunner = runner(workers(swing, 11));
  await dayRunner.tick();
  // An eligible-looking, unowned operator must not join the cohort.
  const outside = { ...(await saved())!, id: `${friday}:day:person-30`, operator: 'person-30' };
  await store.transaction(tx => tx.put(demoWorkerShiftKind, outside.id, outside));
  const tick = async (run: ReturnType<typeof runner>, time: string, date = friday) => {
    now = at(time, date);
    return run.tick();
  };
  await tick(dayRunner, '15:00');
  expect(await tick(dayRunner, '15:30')).toMatchObject({ trainingStarted: 1 });
  expect((await saved())?.segments.slice(-2)).toMatchObject([
    { kind: 'production', end: at('15:30'), productionMilliseconds: 75 * 60_000, countSource: 'simulated' },
    { kind: 'training', start: at('15:30'), end: null, assignment: { station: 'FIX-2' } },
  ]);
  expect(await tick(dayRunner, '16:40')).toMatchObject({ trainingCompleted: 1 });
  expect(await tick(dayRunner, '16:40')).toMatchObject({ trainingCompleted: 0 });
  expect(await readLedger()).toMatchObject({ refreshers: { [dayId]: {
    status: 'completed', effectiveEndAt: at('16:00'), actualCompletedAt: at('16:40'),
    completion: { simulated: true, kind: 'simulated_supervisor_sign_off', note: expect.stringMatching(/simulated/i),
      actor: 'arr-demo-refresher-automation' },
  } } });
  expect((await saved())?.segments.slice(-2)).toMatchObject([
    { kind: 'training', end: at('16:00') },
    { kind: 'production', start: at('16:00'), assignment: { station: 'FIX-2' } },
  ]);
  await tick(dayRunner, '18:30');
  await tick(dayRunner, '21:00');
  await tick(swingRunner, '22:00');
  expect(await tick(dayRunner, '22:30')).toMatchObject({ closed: 10 });
  for (const time of ['01:00', '01:30', '02:00', '04:00', '07:00']) await tick(swingRunner, time, next);
  expect(await tick(swingRunner, '09:02', next)).toMatchObject({ closed: 10 });
  for (const [id, minutes] of [[dayId, 525], [`${friday}:swing:person-11`, 555]] as const) {
    const row = (await saved(id))!;
    expect(row.status).toBe('closed');
    expect(row.segments.slice(1).map(s => s.start)).toEqual(row.segments.slice(0, -1).map(s => s.end));
    expect(row.segments.filter(s => s.kind === 'training')).toHaveLength(1);
    for (const segment of row.segments.filter(s => s.kind === 'training')) expect(segment).not.toHaveProperty('gatePasses');
    expect(row.segments.reduce((sum, s) => sum + (s.productionMilliseconds ?? 0), 0)).toBe(minutes * 60_000);
  }
  expect(await saved(outside.id)).toEqual(outside);
});

it('rolls back refresher gate or return if the worker ledger write fails', async () => {
  const run = runner(workers());
  await run.tick();
  now = at('15:00');
  await run.tick();
  await db.exec(`CREATE FUNCTION fail_training_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'training ledger write blocked'; END $$;
    CREATE TRIGGER fail_training_ledger BEFORE UPDATE ON tschutes_v2_documents
    FOR EACH ROW WHEN (OLD.kind = 'arr-demo-worker-fixture-run') EXECUTE FUNCTION fail_training_ledger();`);
  for (const [time, success] of [['15:30', 'trainingStarted'], ['16:40', 'trainingCompleted']]) {
    const before = await saved(), ledger = await readLedger();
    now = at(time);
    await db.exec('ALTER TABLE tschutes_v2_documents ENABLE TRIGGER fail_training_ledger');
    await expect(run.tick()).rejects.toThrow('training ledger write blocked');
    expect(await saved()).toEqual(before);
    expect(await readLedger()).toEqual(ledger);
    await db.exec('ALTER TABLE tschutes_v2_documents DISABLE TRIGGER fail_training_ledger');
    expect(await run.tick()).toMatchObject({ [success]: 1 });
    expect(await run.tick()).toMatchObject({ [success]: 0 });
  }
});

it.each(['owned cutoff', 'missed cutoff', 'missed start', 'unopened shift'])(
  'honors bounded refresher catch-up: %s', async scenario => {
    const run = runner(workers());
    if (scenario !== 'unopened shift') await run.tick();
    if (scenario === 'owned cutoff' || scenario === 'missed cutoff') {
      now = at('15:30');
      expect(await run.tick()).toMatchObject({ trainingStarted: 1 });
      const before = await saved(), ledger = await readLedger();
      now = at(scenario === 'owned cutoff' ? '22:35' : '22:46');
      if (scenario === 'owned cutoff') {
        expect(await run.tick()).toMatchObject({ trainingCompleted: 1, closed: 10 });
        expect(await readLedger()).toMatchObject({ refreshers: { [dayId]: {
          status: 'completed', effectiveEndAt: at('16:00'), actualCompletedAt: at('22:35'),
        } } });
        expect((await saved())?.segments.filter(s => s.kind === 'training')).toMatchObject([{ end: at('16:00') }]);
      } else {
        expect(await run.tick()).toMatchObject({ status: 'missed_close', trainingCompleted: 0 });
        expect(await saved()).toEqual(before);
        expect(await readLedger()).toEqual(ledger);
      }
      return;
    }
    now = at(scenario === 'missed start' ? '16:00' : '15:30');
    expect(await run.tick()).toMatchObject({ status: scenario === 'missed start' ? 'ok' : 'missed_open', trainingStarted: 0 });
    if (scenario === 'missed start') {
      expect((await saved())?.segments.every(s => s.kind === 'production')).toBe(true);
      expect(await readLedger()).not.toHaveProperty('refreshers');
    } else {
      expect(await saved()).toBeUndefined();
      expect(await readLedger()).toBeUndefined();
    }
  },
);

it('does not restore or sign off a manually changed training assignment', async () => {
  const run = runner(workers());
  await run.tick();
  now = at('15:30');
  await run.tick();
  const edited = (await saved())!;
  edited.revision++;
  edited.status = 'closed';
  edited.segments.at(-1)!.end = at('15:45');
  await store.transaction(tx => tx.put(demoWorkerShiftKind, edited.id, edited));
  now = at('16:40');
  expect(await run.tick()).toMatchObject({ trainingCompleted: 0, stale: 1 });
  expect(await saved()).toEqual(edited);
  const ledger = await readLedger();
  expect(ledger).toMatchObject({ refreshers: { [dayId]: { status: 'superseded', actualStoppedAt: now } } });
  expect(ledger.refreshers[dayId]).not.toHaveProperty('completion');
});

it('rolls back assignments, counts, and audit if the final run-ledger write fails', async () => {
  const dayRunner = runner();
  await dayRunner.tick();
  const readRun = () => store.transaction(tx => tx.get(demoWorkerRunKind, `${friday}:day`));
  const before = await saved(), beforeRun = await readRun();
  await db.exec(`CREATE FUNCTION fail_demo_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture ledger write blocked'; END $$;
    CREATE TRIGGER fail_demo_ledger BEFORE UPDATE ON tschutes_v2_documents
    FOR EACH ROW WHEN (OLD.kind = 'arr-demo-worker-fixture-run') EXECUTE FUNCTION fail_demo_ledger();`);
  now = at('15:00');
  await expect(dayRunner.tick()).rejects.toThrow('fixture ledger write blocked');
  expect(await saved()).toEqual(before);
  expect(await readRun()).toEqual(beforeRun);
  await db.exec('DROP TRIGGER fail_demo_ledger ON tschutes_v2_documents;');
  expect(await runner().tick()).toMatchObject({ rotated: 1 });
  const committed = await saved();
  expect(await runner().tick()).toMatchObject({ rotated: 0 });
  expect(await saved()).toEqual(committed);
});
