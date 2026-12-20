import { PGlite } from '@electric-sql/pglite';
import pg, { type Pool } from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createProductionDemoWeekend, type ProductionDemoWeekendApproval } from '../workspace/production-demo-weekend.js';
import { productionDemoRunKind } from '../workspace/production-demo-breaks.js';
import { simulatedStationBreaks } from '../workspace/production-demo-break-timeline.js';
import { productionConfig } from '../workspace/production-model.js';
import type { ProductionShift } from '../workspace/production-shifts.js';
import { WorkspaceStore } from '../workspace/store.js';

const now = '2026-12-20T18:24:00.000Z';
const product = { productId: 'family-5', productRevision: 1, initialStage: productionConfig.stages[0],
  rates: Object.fromEntries(productionConfig.stages.map(stage => [stage, 20])) };
const targets = ['2026-12-19', '2026-12-20'].flatMap(workDate => (['day', 'swing'] as const).map(shift => ({
  workDate, shift, products: [product], roster: Array.from({ length: 10 }, (_, i) => ({
    operatorId: `person-${i + (shift === 'day' ? 1 : 11)}`, productId: product.productId,
  })),
})));
const approval: ProductionDemoWeekendApproval = { scope: 'approved_fictional_arr_weekend_2026_12_19_20', managerId: 'manager-id',
  deadline: '2026-12-21T10:15:00.000Z', targets };
const socket = process.env.ARR_DEMO_WEEKEND_TEST_PG_SOCKET;
if (socket && !socket.startsWith(`${process.env.TMPDIR?.replace(/\/$/, '')}/arrpg.`)) throw new Error('Use a disposable socket under TMPDIR.');
let db: PGlite, pool: Pool | undefined, store: WorkspaceStore, time: string;
const sql = (statement: string) => pool ? pool.query(statement) : db.exec(statement);
const run = (mode: 'preview' | 'apply' = 'apply', input = approval) =>
  createProductionDemoWeekend(store, input, mode, () => new Date(time)).tick();
const rows = () => store.readOnlyTransaction(tx => tx.list<ProductionShift>('production-shift'));

beforeEach(async () => {
  if (socket) {
    pool = new pg.Pool({ host: socket, port: 5432, database: 'arr_demo_weekend_test' });
    await sql('DROP TABLE IF EXISTS tschutes_v2_documents, tschutes_v2_lock CASCADE; DROP FUNCTION IF EXISTS block_weekend() CASCADE;');
    store = new WorkspaceStore(pool);
  } else {
    db = new PGlite();
    const query = async (statement: string, args?: unknown[]) => {
      if (statement.includes('CREATE TABLE') && !args) { await db.exec(statement); return { rows: [] }; }
      return db.query(statement, args);
    };
    store = new WorkspaceStore({ query, connect: async () => ({ query, release() {} }) } as unknown as Pool);
  }
  time = now;
  await store.transaction(async tx => {
    await tx.put('user', 'manager-id', { id: 'manager-id', username: 'tim-mgr', role: 'manager', active: true, forms: ['arr'] });
    await tx.put('production-settings', 'main', { teams: ['Team A'], crewAssignments: Object.fromEntries(targets.slice(0, 2)
      .flatMap(t => t.roster.map(({ operatorId }) => [operatorId, { team: 'Team A', managerId: 'manager-id' }]))), });
    for (const { operatorId } of targets.slice(0, 2).flatMap(t => t.roster)) {
      await tx.put('production-operator', operatorId, { id: operatorId, username: operatorId, role: 'operator', active: true });
    }
    await tx.put('production-product', 'family-5', { id: 'family-5', name: 'Air-transfer products', active: true, revision: 1 });
  });
});
afterEach(async () => { if (pool) { await pool.end(); pool = undefined; } else await db.close(); });

it('previews without writes, closes both Saturday crews, and leaves only elapsed Sunday Day work', async () => {
  const preview = await run('preview');
  expect(preview).toMatchObject({ status: 'ok', opened: 30, closed: 20 });
  expect(await rows()).toEqual([]);
  expect(await run()).toEqual(preview);
  const saved = await rows();
  expect(saved).toHaveLength(30);
  const ends = { day: '2026-12-19T23:30:00.000Z', swing: '2026-12-20T10:00:00.000Z' };
  for (const row of saved) {
    expect(row.createdAt).toBe(now);
    for (const event of row.history) {
      expect(event).toMatchObject({ by: 'arr-demo-shift-automation', role: 'service', at: now,
        automation: { source: 'fictional_demo_automation' } });
      expect(event.automation!.effectiveAt <= now).toBe(true);
    }
    if (row.workDate === '2026-12-19') {
      expect(row.status).toBe('closed');
      expect(row.segments.at(-1)?.end).toBe(row.shift === 'day' ? ends.day : ends.swing);
    } else {
      expect(row.shift).toBe('day');
      expect(row.status).toBe('in_progress');
      expect(row.segments.at(-1)?.end).toBeNull();
    }
  }
  expect(saved.filter(row => row.segments.some(s => s.kind === 'training' && s.end))).toHaveLength(3);
  expect(saved.some(row => row.segments.some(s => s.countSource === 'simulated' && s.extras?.interruptionMinutes))).toBe(true);
  expect(await run()).toMatchObject({ opened: 0, closed: 0, rotated: 0 });
  expect(await rows()).toEqual(saved);
});

it('projects simulated breaks from the pinned weekend ledger, including already closed records', async () => {
  await run();
  const closed = (await rows()).find(r => r.status === 'closed')!;
  expect(await store.readOnlyTransaction(tx => simulatedStationBreaks(tx, closed, Date.parse(now))))
    .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'meal' })]));
  const key = `${closed.workDate}:${closed.shift}`;
  await store.transaction(async tx => {
    const ledger = await tx.get(productionDemoRunKind, key);
    ledger.weekend[closed.operator] = 'different-pinned-record';
    await tx.put(productionDemoRunKind, key, ledger);
  });
  expect(await store.readOnlyTransaction(tx => simulatedStationBreaks(tx, closed, Date.parse(now)))).toEqual([]);
});

it('opens Swing at the normal start, or reconstructs elapsed Swing work after the opening window', async () => {
  await run();
  time = '2026-12-20T22:59:59.999Z';
  expect((await run()).shifts.at(-1)).toMatchObject({ state: 'waiting', opened: 0 });
  time = '2026-12-20T23:00:00.000Z';
  const preview = await run('preview');
  expect(preview.shifts.at(-1)).toMatchObject({ state: 'active', opened: 10, rotated: 0, closed: 0 });
  time = '2026-12-21T03:01:00.000Z';
  expect((await run()).shifts.at(-1)).toMatchObject({ state: 'catch_up', opened: 10, rotated: 10, trainingCompleted: 1, closed: 0 });
  for (const row of (await rows()).filter(r => r.workDate === '2026-12-20' && r.shift === 'swing')) {
    expect(row.status).toBe('in_progress');
    expect(row.createdAt).toBe(time);
    expect(row.segments[0].start).toBe('2026-12-20T23:00:00.000Z');
    expect(row.history.every(e => e.automation.effectiveAt <= time)).toBe(true);
  }
  time = '2026-12-21T10:00:00.000Z';
  expect((await run()).shifts.at(-1)).toMatchObject({ state: 'complete', opened: 0, closed: 10 });
  time = '2026-12-21T10:15:00.001Z';
  expect(await run()).toMatchObject({ status: 'outside_approval', closed: 0 });
});

it('does not begin an unopened Sunday Swing batch when its cutoff passes under the lock', async () => {
  const before = '2026-12-21T09:59:59.999Z', cutoff = '2026-12-21T10:00:00.000Z';
  let calls = 0;
  const result = await createProductionDemoWeekend(store, approval, 'apply', () => new Date(++calls <= 2 ? before : cutoff)).tick();
  expect(result).toMatchObject({ status: 'missed_open', opened: 0 });
  expect(await rows()).toEqual([]);
});

it('rolls back a Swing opening if the cutoff passes after persistence but before commit', async () => {
  const before = '2026-12-21T09:59:59.999Z', cutoff = '2026-12-21T10:00:00.000Z';
  let calls = 0;
  const result = await createProductionDemoWeekend(store, approval, 'apply', () => new Date(++calls <= 3 ? before : cutoff)).tick();
  expect(result).toMatchObject({ status: 'missed_open', opened: 0 });
  expect(await rows()).toEqual([]);
  expect(await store.readOnlyTransaction(tx => tx.list(productionDemoRunKind))).toEqual([]);
  expect(await store.readOnlyTransaction(tx => tx.list('arr-demo-production-weekend-approval'))).toEqual([]);
});

it('rejects unapproved date/shift combinations and overlapping Day/Swing crews', () => {
  const modified = (changes: Partial<(typeof targets)[number]>) => ({ ...approval, targets: [{ ...targets[0], ...changes }, ...targets.slice(1)] });
  expect(() => createProductionDemoWeekend(store, modified({ workDate: '2026-12-18' }))).toThrow(/weekend approval/);
  expect(() => createProductionDemoWeekend(store, modified({ shift: 'swing' }))).toThrow(/weekend approval/);
  expect(() => createProductionDemoWeekend(store, modified({ roster: targets[1].roster }))).toThrow(/weekend approval/);
});

it('leaves an independent open conflict untouched and makes no partial writes', async () => {
  await store.transaction(tx => tx.put('production-shift', 'other-open', {
    id: 'other-open', operator: 'person-20', workDate: '2026-12-18', status: 'closed', segments: [{ end: null }],
  }));
  const before = await rows();
  expect(await run()).toMatchObject({ status: 'manual_conflict', target: '2026-12-19:swing', opened: 0 });
  expect(await rows()).toEqual(before);
});

it('does not acknowledge or overwrite manual revision changes, including zero counts', async () => {
  await run();
  const [row] = (await rows()).filter(r => r.workDate === '2026-12-20');
  row.revision++;
  row.segments.at(-1)!.reportedMoves = 0;
  await store.transaction(tx => tx.put('production-shift', row.id, row));
  const before = await rows();
  time = '2026-12-20T23:01:00.000Z';
  expect(await run()).toMatchObject({ status: 'manual_conflict', target: '2026-12-20:day', opened: 0 });
  expect(await rows()).toEqual(before);
});

it('reports a waiting Sunday Swing conflict before apply without writing partial weekend data', async () => {
  const operator = 'person-25'; // Unique to the waiting target.
  const swing = { ...targets[3], roster: [{ operatorId: operator, productId: product.productId }] };
  const input = { ...approval, targets: [...targets.slice(0, 3), swing] };
  await store.transaction(async tx => {
    const settings = await tx.get('production-settings', 'main');
    settings.crewAssignments[operator] = { team: 'Team A', managerId: 'manager-id' };
    await tx.put('production-settings', 'main', settings);
    await tx.put('production-operator', operator, { id: operator, username: operator, role: 'operator', active: true });
    await tx.put('production-shift', 'swing-manual-active', {
      id: 'swing-manual-active', operator, workDate: '2026-12-18', status: 'in_progress', segments: [{ end: null }],
    });
  });
  const before = await rows();
  for (const mode of ['preview', 'apply'] as const) {
    expect(await run(mode, input)).toMatchObject({ status: 'manual_conflict', target: '2026-12-20:swing', opened: 0 });
    expect(await rows()).toEqual(before);
  }
});

it('rejects changed approval rates after a successful claim without revising active records', async () => {
  await run();
  const before = await rows();
  const changed = { ...approval, targets: targets.map(t => ({ ...t, products: [{ ...product,
    rates: { ...product.rates, [productionConfig.stages[0]]: 21 } }] })) };
  time = '2026-12-20T23:00:00.000Z';
  expect(await run('apply', changed)).toMatchObject({ status: 'approval_changed', opened: 0, closed: 0 });
  expect(await rows()).toEqual(before);
});

it('honors active human preview locks without deleting them', async () => {
  const lock = { workDate: '2026-12-19', shift: 'swing', expiresAt: '2026-12-20T18:25:00.000Z' };
  await store.transaction(tx => tx.put('production-shift-quick-close-lock', 'lock', lock));
  expect(await run()).toMatchObject({ status: 'preview_locked', target: '2026-12-19:swing', opened: 0 });
  expect(await rows()).toEqual([]);
  expect(await store.readOnlyTransaction(tx => tx.get('production-shift-quick-close-lock', 'lock'))).toEqual(lock);
});

it('rolls back all shift rows and run ledgers when the final approval ledger fails', async () => {
  await sql(`CREATE FUNCTION block_weekend() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.kind = 'arr-demo-production-weekend-approval' THEN RAISE EXCEPTION 'block weekend ledger'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER block_weekend BEFORE INSERT ON tschutes_v2_documents FOR EACH ROW EXECUTE FUNCTION block_weekend();`);
  await expect(run()).rejects.toThrow('block weekend ledger');
  expect(await rows()).toEqual([]);
  expect(await store.readOnlyTransaction(tx => tx.list('arr-demo-production-run'))).toEqual([]);
  await sql('DROP TRIGGER block_weekend ON tschutes_v2_documents');
  expect(await run()).toMatchObject({ opened: 30, closed: 20 });
});

it.skipIf(!socket)('serializes concurrent retries on separately connected native PostgreSQL sessions', async () => {
  const secondPool = new pg.Pool({ host: socket!, port: 5432, database: 'arr_demo_weekend_test' });
  try {
    const replica = new WorkspaceStore(secondPool);
    await replica.init();
    const outcomes = await Promise.all([run(), createProductionDemoWeekend(replica, approval, 'apply', () => new Date(time)).tick()]);
    expect(outcomes.map(value => value.opened).sort((a, b) => a - b)).toEqual([0, 30]);
    expect(await rows()).toHaveLength(30);
  } finally { await secondPool.end(); }
});

it.skipIf(!socket)('previews while another native session holds the workspace write lock', async () => {
  const writer = await pool!.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM tschutes_v2_lock WHERE id=1 FOR UPDATE');
    expect(await run('preview')).toMatchObject({ status: 'ok', opened: 30, closed: 20 });
    expect(await rows()).toEqual([]);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});
