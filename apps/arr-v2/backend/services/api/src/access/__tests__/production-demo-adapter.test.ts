import { PGlite } from '@electric-sql/pglite';
import pg, { type Pool } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProductionDemoSchedule, readProductionDemoConfig } from '../production-demo-scheduler.js';
import * as adapter from '../workspace/production-demo-adapter.js';
import { productionConfig } from '../workspace/production-model.js';
import { shiftRoutes, type ProductionShift } from '../workspace/production-shifts.js';
import { production } from '../workspace/production.js';
import { WorkspaceStore } from '../workspace/store.js';

const date = '2026-12-16';
const at = (hhmm: string) => `${date}T${hhmm}:00.000Z`;
const approval = {
  scope: 'approved_fictional_arr', shift: 'day', workDate: date, activatedAt: at('12:59'), managerId: 'manager-id',
  roster: [1, 2, 3].map(n => ({ operatorId: `person-${n}`, productId: 'family-5' })),
  products: [{ productId: 'family-5', productRevision: 1, initialStage: productionConfig.stages[0],
    rates: Object.fromEntries(productionConfig.stages.map(stage => [stage, 20])) }],
} as const;
// Optional second run against an explicitly provisioned, disposable Unix-socket-only PostgreSQL.
const socket = process.env.ARR_DEMO_TEST_PG_SOCKET;
if (socket && !socket.startsWith(`${process.env.TMPDIR?.replace(/\/$/, '')}/arrpg.`)) throw new Error('Use a disposable socket under TMPDIR.');
let db: PGlite, pool: Pool | undefined, store: WorkspaceStore, time: string;
const sql = (text: string) => pool ? pool.query(text) : db.exec(text);
const runner = (options: adapter.ProductionDemoOptions = { enabled: true, mode: 'apply' } as const, input: adapter.ProductionDemoApproval = approval) =>
  adapter.createProductionDemoAdapter(store, input, options, () => new Date(time));
const rows = () => store.transaction(tx => tx.list<ProductionShift>('production-shift'));

beforeEach(async () => {
  if (socket) {
    pool = new pg.Pool({ host: socket, database: 'arr_demo_adapter_test', port: 5432 });
    await sql('DROP TABLE IF EXISTS tschutes_v2_documents, tschutes_v2_lock CASCADE; DROP FUNCTION IF EXISTS block_ledger() CASCADE;');
    store = new WorkspaceStore(pool);
  } else {
    db = new PGlite();
    const query = async (sql: string, args?: unknown[]) => {
      if (sql.includes('CREATE TABLE') && !args) { await db.exec(sql); return { rows: [] }; }
      return db.query(sql, args);
    };
    store = new WorkspaceStore({ query, connect: async () => ({ query, release() {} }) } as unknown as Pool);
  }
  time = at('13:02');
  await store.transaction(async tx => {
    await tx.put('user', 'manager-id', { id: 'manager-id', username: 'tim-mgr', role: 'manager', active: true, forms: ['arr'] });
    await tx.put('production-settings', 'main', { teams: ['Team A'], crewAssignments: {
      'person-1': { team: 'Team A', managerIds: ['manager-id'] }, 'person-2': { team: 'Team A', managerId: 'other' },
      'person-3': { team: 'Team A', managerId: 'manager-id' }, 'person-4': { team: 'Team A', managerId: 'manager-id' },
    } });
    for (let n = 1; n <= 4; n++) {
      const id = `person-${n}`;
      await tx.put('production-operator', id, { id, username: id, role: 'operator', active: n !== 3 });
    }
    await tx.put('production-product', 'family-5', { id: 'family-5', name: 'Air-transfer products', active: true, revision: 1, aliases: [] });
  });
});
afterEach(async () => { if (pool) { await pool.end(); pool = undefined; } else await db.close(); });

it('cold preview fails closed without provisioning any workspace tables', async () => {
  await sql('DROP TABLE tschutes_v2_documents, tschutes_v2_lock');
  store = new WorkspaceStore(store.pool);
  await expect(runner({ enabled: true, mode: 'preview' }).tick()).rejects.toThrow(/does not exist/);
  await expect(sql('SELECT id FROM tschutes_v2_lock')).rejects.toThrow(/does not exist/);
  await expect(sql('SELECT id FROM tschutes_v2_documents')).rejects.toThrow(/does not exist/);
});

it.each([0, 2])('rejects a write transaction before its callback when the lock query returns %i rows', async count => {
  if (count === 0) await sql('DELETE FROM tschutes_v2_lock WHERE id=1');
  else await sql('ALTER TABLE tschutes_v2_lock DROP CONSTRAINT tschutes_v2_lock_pkey; INSERT INTO tschutes_v2_lock VALUES (1)');
  const write = vi.fn(async () => {});
  await expect(store.transaction(write)).rejects.toThrow('Workspace unavailable');
  expect(write).not.toHaveBeenCalled();
});

it('the preview transaction rejects writes in the database', async () => {
  await expect(store.readOnlyTransaction(tx => tx.put('user', 'unexpected', {}))).rejects.toThrow(/read-only/);
  expect(await store.transaction(tx => tx.get('user', 'unexpected'))).toBeUndefined();
});

it.skipIf(!socket)('preview reads a consistent database snapshot without locking a writer out', async () => {
  await store.readOnlyTransaction(async tx => {
    const first = await tx.get('user', 'manager-id');
    await store.transaction(inner => inner.put('user', 'manager-id', { ...first, active: false }));
    expect(await tx.get('user', 'manager-id')).toEqual(first);
  });
});

it('defaults off, previews without writes, and opens only the assigned active allowlisted roster with real IDs', async () => {
  expect(await adapter.createProductionDemoAdapter(store, approval, undefined, () => new Date(time)).tick()).toMatchObject({ status: 'inactive' });
  expect(await runner({ enabled: true, mode: 'preview' }).tick()).toMatchObject({ opened: 1 });
  expect(await rows()).toEqual([]);
  expect(await runner().tick()).toMatchObject({ opened: 1, outOfScope: 2 });
  const [row] = await rows();
  expect(row.id).toMatch(/^[\w-]{15,}$/);
  expect(row.segments[0].id).not.toBe(row.id);
  expect(row).toMatchObject({ operator: 'person-1', team: 'Team A', revision: 1, status: 'in_progress',
    segments: [{ start: at('13:00'), productId: 'family-5', product: 'Air-transfer products', reportedMoves: null }],
    history: [{ at: time, by: 'arr-demo-shift-automation', role: 'service', automation: { effectiveAt: at('13:00') } }],
  });
  expect(await runner().tick()).toMatchObject({ opened: 0 });
  expect(await rows()).toEqual([row]);
});


it('rotates an owned assignment and closes at cutoff with simulated gate provenance and queue cleanup', async () => {
  await runner().tick();
  const [opened] = await rows();
  const orderKey = `manager-id:${date}:day`;
  await store.transaction(tx => tx.put('production-shift-order', orderKey,
    { managerId: 'manager-id', workDate: date, shift: 'day', operators: ['person-1', 'person-4'] }));
  time = at('16:00');
  expect(await runner().tick()).toMatchObject({ rotated: 1 });
  const [rotated] = await rows();
  expect(rotated.id).toBe(opened.id);
  expect(rotated.segments[0]).toMatchObject({ id: opened.segments[0].id, countSource: 'simulated', reportedMoves: expect.any(Number) });
  expect(rotated.segments[1]).toMatchObject({ stage: productionConfig.stages[1], productId: 'family-5' });
  expect(rotated.segments[1].start).toBe(rotated.segments[0].end);
  expect(await runner().tick()).toMatchObject({ rotated: 0 });
  time = at('23:31');
  expect(await runner().tick()).toMatchObject({ closed: 1 });
  const [closed] = await rows();
  expect(closed).toMatchObject({ id: opened.id, status: 'closed' });
  expect(closed.segments.at(-1)?.end).toBe(at('23:30'));
  expect(closed.history.at(-1)).toMatchObject({ action: 'quick-close', at: time, automation: { effectiveAt: at('23:30') } });
  expect(await store.transaction(tx => tx.get('production-shift-order', orderKey))).toMatchObject({ operators: ['person-4'] });
});

it('acknowledges a real manager correction and resumes later on the new approved assignment without rewriting manual history', async () => {
  const product = { id: 'family-6', name: 'Approved second product', active: true, revision: 1, aliases: [] };
  await store.transaction(tx => tx.put('production-product', product.id, product));
  const input = { ...approval, products: [...approval.products, { ...approval.products[0], productId: product.id }],
    roster: approval.roster.map(a => a.operatorId === 'person-1' ? { ...a, reassignmentProductIds: [product.id] } : a) };
  const config = readProductionDemoConfig({ ARR_PRODUCTION_DEMO_MODE: 'apply', ARR_PRODUCTION_DEMO_DATASET: input.scope,
    ARR_PRODUCTION_DEMO_APPROVAL: JSON.stringify({ activatedAt: input.activatedAt, managerId: input.managerId,
      database: { host: 'unused.example.test', port: 5432, name: 'fixture' }, day: { roster: input.roster, products: input.products } }),
    DATABASE_URL: 'postgresql://fixture:fixture@unused.example.test/fixture' })!;
  const schedule = createProductionDemoSchedule(store, config, () => new Date(time));
  const tick = async () => (await schedule.tick())[0]?.result;
  await tick();
  time = at('16:00');
  expect(await tick()).toMatchObject({ rotated: 1 });
  const [row] = await rows();
  time = at('17:15');
  vi.setSystemTime(new Date(time));
  try {
    const stage = productionConfig.stages[3];
    const response = await store.transaction(async tx => shiftRoutes(tx, await tx.get('user', 'manager-id'), undefined, 'production-shift-action',
      { id: row.id, revision: row.revision, action: 'correct', reason: 'Manual approved product correction with zero',
        segments: [row.segments[0], { ...row.segments[1], product: product.name, stage, station: stage, reportedMoves: 0 }] }));
    expect(response.shift.history.at(-1)).not.toHaveProperty('actorId');
  } finally { vi.useRealTimers(); }
  const [manual] = await rows();
  expect(manual.segments[1]).toMatchObject({ productId: product.id, reportedMoves: 0 });
  await store.transaction(tx => tx.put('production-shift-test-c-bulk-lock', 'manual-preview',
    { expiresAt: at('18:45'), advances: [{ id: row.id }] }));
  time = at('18:30');
  expect(await tick()).toMatchObject({ acknowledged: 0, rotated: 0 });
  time = at('18:45');
  expect(await tick()).toMatchObject({ acknowledged: 1, stale: 0, rotated: 0 });
  expect(await rows()).toEqual([manual]);
  time = at('19:00');
  expect(await tick()).toMatchObject({ rotated: 1 });
  const [resumed] = await rows();
  expect(resumed.segments[0]).toEqual(manual.segments[0]);
  expect(resumed.history.slice(0, -1)).toEqual(manual.history);
  expect(resumed.segments[1]).toEqual({ ...manual.segments[1], end: at('19:00') });
  expect(resumed.segments[2]).toMatchObject({ productId: product.id, stage: productionConfig.stages[4], start: at('19:00') });
});

it('does not adopt a newer revision without a trusted audit or a product approved for that operator', async () => {
  const product = { id: 'family-6', name: 'Different operator’s product', active: true, revision: 1, aliases: [] };
  await store.transaction(tx => tx.put('production-product', product.id, product));
  const schedule = runner(undefined, { ...approval, products: [...approval.products, { ...approval.products[0], productId: product.id }],
    roster: approval.roster.map(a => a.operatorId === 'person-2' ? { ...a, productId: product.id } : a) });
  await schedule.tick();
  const [row] = await rows();
  await store.transaction(tx => tx.put('production-shift', row.id, { ...row, revision: row.revision + 1 }));
  time = at('15:00');
  expect(await schedule.tick()).toMatchObject({ acknowledged: 0, stale: 1 });
  await store.transaction(tx => tx.put('production-shift', row.id, row));
  vi.setSystemTime(new Date(time));
  try {
    await store.transaction(async tx => shiftRoutes(tx, await tx.get('user', 'manager-id'), undefined, 'production-shift-action',
      { id: row.id, revision: row.revision, action: 'correct', reason: 'Assign a legitimate but automation-unapproved product',
        segments: [{ ...row.segments[0], product: product.name }] }));
  } finally { vi.useRealTimers(); }
  const manual = await rows();
  time = at('16:00');
  expect(await schedule.tick()).toMatchObject({ acknowledged: 0, rotated: 0, stale: 1 });
  time = at('23:30');
  expect(await schedule.tick()).toMatchObject({ acknowledged: 0, closed: 0, stale: 1 });
  expect(await rows()).toEqual(manual);
});


it('defers to live group and exact-record previews without consuming the run or deleting locks', async () => {
  const key = `${date}:day`, quick = 'production-shift-quick-lock', change = 'production-shift-test-c-bulk-lock';
  await store.transaction(tx => tx.put(quick, key, { workDate: date, shift: 'day', expiresAt: at('13:05'), starts: [] }));
  expect(await runner().tick()).toMatchObject({ status: 'preview_locked', opened: 0 });
  expect(await rows()).toEqual([]);
  expect(await store.transaction(tx => tx.get(quick, key))).toBeDefined();
  time = at('13:05');
  expect(await runner().tick()).toMatchObject({ opened: 1 });
  const [row] = await rows();
  await store.transaction(tx => tx.put(change, 'preview', { expiresAt: at('16:12'), advances: [{ id: row.id }] }));
  time = at('16:00');
  expect(await runner().tick()).toMatchObject({ locked: 1, rotated: 0 });
  expect(await rows()).toEqual([row]);
  time = at('16:12');
  expect(await runner().tick()).toMatchObject({ rotated: 1 });
});

it('consumes an exact startup exception once, closing only named stale shifts without synthesizing old counts', async () => {
  const priorDate = '2026-12-15', old = (id: string, operator: string): ProductionShift => ({
    id, operator, username: operator, workDate: priorDate, shift: 'day', team: 'Team A', status: 'in_progress',
    revision: 3, segments: [{ id: `${id}-segment`, kind: 'production', start: at('13:00').replace(date, priorDate), end: null,
      stage: productionConfig.stages[0], station: productionConfig.stages[0], product: 'Air-transfer products', productId: 'family-5', reportedMoves: 0 }],
    data: {}, formSnapshot: {}, createdAt: at('13:00').replace(date, priorDate), updatedAt: at('13:00').replace(date, priorDate),
    shares: {}, readiness: null, history: [],
  });
  const one = old('stale-1', 'person-1'), other = old('stale-4', 'person-4');
  await store.transaction(async tx => { for (const row of [one, other]) await tx.put('production-shift', row.id, row); });
  time = at('18:00');
  expect(await runner().tick()).toMatchObject({ status: 'missed_open' });
  const startup = { ...approval, activatedAt: time, startup: { deadline: at('18:03'), close: [{ id: one.id, revision: one.revision,
    segmentId: one.segments[0].id, operatorId: one.operator, workDate: priorDate, shift: 'day' as const }] } };
  await store.transaction(tx => tx.put('production-shift', 'duplicate-key', one));
  expect(await runner({ enabled: true, mode: 'apply' }, startup).tick()).toMatchObject({ status: 'startup_conflict', startupClosed: 0, opened: 0 });
  await store.transaction(tx => tx.remove('production-shift', one.id));
  expect(await runner({ enabled: true, mode: 'apply' }, startup).tick()).toMatchObject({ status: 'startup_conflict', startupClosed: 0, opened: 0 });
  await store.transaction(async tx => {
    await tx.remove('production-shift', 'duplicate-key');
    await tx.put('production-shift', one.id, { ...one, workDate: '2026-12-01' });
  });
  expect(await runner({ enabled: true, mode: 'apply' }, startup).tick()).toMatchObject({ status: 'startup_conflict', startupClosed: 0, opened: 0 });
  await store.transaction(tx => tx.put('production-shift', one.id, one));
  expect(() => runner({ enabled: true, mode: 'apply' }, { ...startup, startup: { ...startup.startup, close: [] } })).toThrow();
  time = at('18:04');
  expect(await runner({ enabled: true, mode: 'apply' }, startup).tick()).toMatchObject({ status: 'missed_open' });
  time = at('18:01');
  const staleRevision = { ...startup, startup: { ...startup.startup, close: [{ ...startup.startup.close[0], revision: 2 }] } };
  expect(await runner({ enabled: true, mode: 'apply' }, staleRevision).tick()).toMatchObject({ status: 'startup_conflict', startupClosed: 0 });
  const existingToday = { ...other, id: 'already-opened-manually', workDate: date, status: 'closed' };
  await store.transaction(tx => tx.put('production-shift', existingToday.id, existingToday));
  const widerRoster = { ...startup, roster: [...startup.roster, { operatorId: other.operator, productId: 'family-5' }] };
  expect(await runner({ enabled: true, mode: 'apply' }, widerRoster).tick()).toMatchObject({ status: 'startup_conflict', startupClosed: 0, opened: 0 });
  await store.transaction(tx => tx.remove('production-shift', existingToday.id));
  expect(await runner({ enabled: true, mode: 'preview' }, startup).tick()).toMatchObject({ startupClosed: 1, opened: 1 });
  expect((await rows()).sort((a, b) => a.id.localeCompare(b.id))).toEqual([one, other]);
  await sql(`CREATE FUNCTION block_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.kind='arr-demo-production-run' THEN RAISE EXCEPTION 'startup ledger blocked'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_ledger BEFORE INSERT ON tschutes_v2_documents FOR EACH ROW EXECUTE FUNCTION block_ledger();`);
  await expect(runner({ enabled: true, mode: 'apply' }, startup).tick()).rejects.toThrow('startup ledger blocked');
  expect((await rows()).sort((a, b) => a.id.localeCompare(b.id))).toEqual([one, other]);
  expect(await store.transaction(tx => tx.list(adapter.productionDemoRunKind))).toEqual([]);
  await sql('DROP TRIGGER fail_ledger ON tschutes_v2_documents');
  expect(await runner({ enabled: true, mode: 'apply' }, startup).tick()).toMatchObject({ startupClosed: 1, opened: 1 });
  const all = await rows(), closed = all.find(r => r.id === one.id), opened = all.find(r => r.workDate === date);
  expect(closed).toMatchObject({ status: 'closed', segments: [{ reportedMoves: 0, end: at('23:30').replace(date, priorDate) }],
    history: [{ by: 'arr-demo-shift-automation', at: time }] });
  expect(all.find(r => r.id === other.id)).toEqual(other);
  expect(opened?.segments[0].start).toBe(at('13:00'));
  expect(await runner({ enabled: true, mode: 'apply' }, startup).tick()).toMatchObject({ startupClosed: 0, opened: 0, rotated: 0 });
  expect(await rows()).toEqual(all);
});


it('returns the selected trainee atomically with service-only sign-off, even when the return tick is late', async () => {
  const roster = Array.from({ length: 10 }, (_, i) => ({ operatorId: `person-${i + 1}`, productId: 'family-5' }));
  const config = { ...approval, roster };
  const options = { enabled: true, mode: 'apply' } as const;
  await store.transaction(async tx => {
    const settings = await tx.get('production-settings', 'main');
    for (const { operatorId: id } of roster) {
      await tx.put('production-operator', id, { id, username: id, active: true, role: 'operator' });
      settings.crewAssignments[id] = { team: 'Team A', managerId: 'manager-id' };
    }
    await tx.put('production-settings', 'main', settings);
  });
  expect(await runner(options, config).tick()).toMatchObject({ opened: 10 });
  time = at('16:30');
  expect(await runner(options, config).tick()).toMatchObject({ trainingStarted: 1 });
  const training = (await rows()).find(r => r.operator === 'person-1')!;
  const assignment = training.segments.at(-1)!;
  expect(assignment).toMatchObject({ kind: 'training', start: at('16:30'), productId: 'family-5', reportedMoves: null });
  expect(training.readiness).toBeNull();
  await sql(`CREATE FUNCTION block_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.kind='arr-demo-production-run' THEN RAISE EXCEPTION 'ledger write blocked'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_ledger BEFORE UPDATE ON tschutes_v2_documents FOR EACH ROW EXECUTE FUNCTION block_ledger();`);
  time = at('17:40');
  await expect(runner(options, config).tick()).rejects.toThrow('ledger write blocked');
  expect((await rows()).find(r => r.id === training.id)).toEqual(training);
  await sql('DROP TRIGGER fail_ledger ON tschutes_v2_documents');
  expect(await runner(options, config).tick()).toMatchObject({ trainingCompleted: 1 });
  const returned = (await rows()).find(r => r.id === training.id)!;
  expect(returned.segments.at(-1)).toMatchObject({ kind: 'production', stage: assignment.stage, start: at('17:00') });
  expect(returned.segments.at(-2)).toMatchObject({ id: assignment.id, end: at('17:00'), reportedMoves: null });
  expect(returned.readiness).toMatchObject({ status: 'confirmed', confirmedBy: 'arr-demo-shift-automation', simulated: true });
  expect(returned.history.at(-1)).toMatchObject({ role: 'service', at: time, reason: expect.stringContaining('Simulated 30-minute') });
  expect(await runner(options, config).tick()).toMatchObject({ trainingCompleted: 0 });
});


it('does not start over a human late-start preview for the associate on a different shift of the same date', async () => {
  await store.transaction(tx => tx.put('production-shift-late-start-lock', `person-1:${date}`,
    { operator: 'person-1', workDate: date, shift: 'swing', expiresAt: at('13:04') }));
  expect(await runner().tick()).toMatchObject({ status: 'preview_locked', opened: 0 });
  expect(await rows()).toEqual([]);
  time = at('13:04');
  expect(await runner().tick()).toMatchObject({ opened: 1 });
});


it.skipIf(!socket)('native PostgreSQL serializes two overlapping ticks and a pending human edit', async () => {
  const [first, second] = await Promise.all([runner().tick(), runner().tick()]);
  expect([first.opened, second.opened].sort()).toEqual([0, 1]);
  const [row] = await rows();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const acquired = new Promise<void>(resolve => { entered = resolve; });
  const edit = store.transaction(async tx => {
    entered();
    await blocked;
    vi.setSystemTime(new Date(at('15:59')));
    try {
      return await shiftRoutes(tx, await tx.get('user', 'manager-id'), undefined, 'production-shift-action',
        { id: row.id, revision: row.revision, action: 'segment-counts', segmentId: row.segments[0].id, gatePasses: 0, reason: 'Manual zero' });
    } finally { vi.useRealTimers(); }
  });
  await acquired;
  time = at('16:00');
  const rotation = runner().tick();
  release();
  await edit;
  expect(await rotation).toMatchObject({ rotated: 0, acknowledged: 1, stale: 0 });
  expect(await rows()).toMatchObject([{ revision: 2, segments: [{ reportedMoves: 0, end: null }] }]);
});


const owner = { id: 'owner-id', username: 'fictional-owner', role: 'owner', active: true, forms: ['arr'] } as const;
const defaults = [{ startMinute: 120, endMinute: 135 }, { startMinute: 270, endMinute: 300 },
  { startMinute: 420, endMinute: 435 }, { startMinute: 540, endMinute: 555 }];
const moved = [{ startMinute: 75, endMinute: 105 }, ...defaults.slice(1)];
const getBreaks = 'production-demo-breaks-get', saveBreaks = 'production-demo-breaks-save';
const control = (route: string, input: unknown = {}, role?: 'admin' | 'manager' | 'reviewer') =>
  store.transaction(tx => production(tx, { ...owner, role: role ?? owner.role, forms: ['arr'] } as any, route, input, ''));
const saveDay = (revision: number, slots = moved) => control(saveBreaks, { shift: 'day', revision, slots });

it('seeds both Pacific demo shifts and isolates revisioned Owner edits with durable audit', async () => {
  const seed = await control(getBreaks);
  expect(seed.schedules).toEqual({ day: { revision: 1, slots: defaults, start: '05:00', end: '15:30' },
    swing: { revision: 1, slots: defaults, start: '15:00', end: '02:00' } });
  for (const role of ['admin', 'manager', 'reviewer'] as const) {
    await expect(control(getBreaks, {}, role)).rejects.toMatchObject({ status: 403 });
    await expect(control(saveBreaks, { shift: 'day', revision: 1, slots: moved }, role)).rejects.toMatchObject({ status: 403 });
  }
  for (const slots of [[], [{ startMinute: 75, endMinute: 75 }, ...defaults.slice(1)],
    [{ startMinute: -1, endMinute: 75 }, ...defaults.slice(1)], [{ startMinute: 75.5, endMinute: 80 }, ...defaults.slice(1)],
    [{ startMinute: 75, endMinute: 280 }, ...defaults.slice(1)], [...defaults.slice(0, 3), { startMinute: 600, endMinute: 631 }],
    [{ startMinute: '75', endMinute: 105 }, ...defaults.slice(1)]]) {
    await expect(control(saveBreaks, { shift: 'day', revision: 1, slots })).rejects.toMatchObject({ status: 400 });
  }
  await expect(control(saveBreaks, { shift: 'weekend', revision: 1, slots: moved })).rejects.toMatchObject({ status: 400 });
  expect(await control(getBreaks)).toEqual(seed);
  expect(await saveDay(1)).toMatchObject({ schedule: { revision: 2, slots: moved } });
  await expect(saveDay(1, defaults)).rejects.toMatchObject({ status: 409 });
  const overnight = [...defaults.slice(0, 3), { startMinute: 640, endMinute: 660 }];
  expect(await control(saveBreaks, { shift: 'swing', revision: 1, slots: overnight })).toMatchObject({ schedule: { revision: 2, slots: overnight } });
  const events = await store.transaction(tx => tx.list('production-event'));
  expect(events.filter(e => e.action === 'demo break schedule changed')).toHaveLength(2);
  expect(events).toContainEqual(expect.objectContaining({ by: owner.username, actorId: owner.id, shift: 'day',
    before: { revision: 1, slots: defaults }, after: { revision: 2, slots: moved } }));
  expect((await control(getBreaks)).schedules.day).toMatchObject({ revision: 2, slots: moved });
});


const detailAt = async (id: string, time: string) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(time));
  try {
    return (await store.readOnlyTransaction(tx => shiftRoutes(tx, { ...owner, forms: ['arr'] } as any, undefined,
      'production-shift-detail', { id }))).shift;
  } finally { clock.mockRestore(); }
};

it('projects only elapsed scheduler breaks, clipped across a real station change and retained after close', async () => {
  await saveDay(1, [{ startMinute: 75, endMinute: 195 }, ...defaults.slice(1)]);
  await runner().tick();
  const [opened] = await rows();
  expect((await detailAt(opened.id, at('14:10'))).simulatedBreaks).toBeUndefined();
  expect((await detailAt(opened.id, at('14:20'))).simulatedBreaks).toBeUndefined();
  time = at('16:00');
  expect(await runner().tick()).toMatchObject({ rotated: 1 });
  const [rotated] = await rows();
  const [first, second] = rotated.segments;
  const firstPart = { segmentId: first.id, kind: 'rest', start: at('14:15'), end: first.end };
  const secondPart = { segmentId: second.id, kind: 'rest', start: first.end, end: at('16:15') };
  expect((await detailAt(opened.id, time)).simulatedBreaks).toEqual([firstPart]);
  expect((await detailAt(opened.id, at('16:15'))).simulatedBreaks).toEqual([firstPart, secondPart]);
  await saveDay(2, defaults);
  time = at('23:31');
  expect(await runner().tick()).toMatchObject({ closed: 1 });
  expect((await detailAt(opened.id, time)).simulatedBreaks.slice(0, 2)).toEqual([firstPart, secondPart]);
  const [closed] = await rows();
  expect(closed.segments.every(s => !Object.hasOwn(s, 'simulatedBreaks'))).toBe(true);
});

it('uses original defaults for legacy runs and omits annotations for matching manual and startup-close-only records', async () => {
  await runner().tick();
  const [opened] = await rows();
  const manualId = 'manual-same-window';
  await store.transaction(async tx => {
    const ledger = await tx.get(adapter.productionDemoRunKind, `${date}:day`);
    delete ledger.breakSchedule;
    await tx.put(adapter.productionDemoRunKind, `${date}:day`, ledger);
    await tx.put('production-shift', manualId, { ...opened, id: manualId, history: [],
      segments: [{ ...opened.segments[0], end: at('18:00') }], status: 'closed' });
  });
  await saveDay(1);
  expect((await detailAt(opened.id, at('16:00'))).simulatedBreaks).toEqual([
    { segmentId: opened.segments[0].id, kind: 'rest', start: at('15:00'), end: at('15:15') },
  ]);
  expect((await detailAt(manualId, at('18:00'))).simulatedBreaks).toBeUndefined();
  time = at('23:31');
  await runner().tick();
  const rowsAfter = await rows();
  const closed = rowsAfter.find(r => r.id === opened.id)!;
  await store.transaction(tx => tx.put('production-shift', manualId, { ...closed, id: manualId, history: closed.history.slice(1) }));
  expect((await detailAt(manualId, time)).simulatedBreaks).toBeUndefined();
  expect((await detailAt(opened.id, time)).simulatedBreaks[0]).toMatchObject({ start: at('15:00') });
});
